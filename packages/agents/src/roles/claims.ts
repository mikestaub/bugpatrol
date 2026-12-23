import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  type Assertion,
  type AssertionResult,
  type BugCheck,
  type Claim,
  type ClaimBench,
  type ClaimCheckRun,
  type ClaimEvidence,
  type ClaimFinding,
  type ClaimOutput,
  type ClaimReplay,
  type ClaimVerdict,
  InfrastructureError,
  type Platform,
  type PrReview,
  paths,
  type Routine,
  type RoutineStep,
} from '@bugpatrol/core';
import { castGif, type Driver, inlineGif, type Observation } from '@bugpatrol/drivers';
import { captureParts } from '../evidence.js';
import { deadServerReason, type ServerDown } from '../lifecycle.js';
import { compareOutputs, outputOf } from '../outputs.js';
import { judgeClaimVerdictsSystem } from '../prompts.js';
import { assertionWords, bugMisses, checkAssertions, confirmFailure, replaySteps } from '../replay.js';
import { reproRoutine } from '../report.js';
import { issueRef, short, stoppedAt } from '../review-comment.js';
import { AgentSession } from '../session.js';
import type { Tool } from '../types.js';
import { Vars } from '../vars.js';
import { lessonsFor, type Workspace } from '../workspace.js';
import { benchWords, type Measured, overlaps } from './benches.js';
import { claimJudge } from './claim-judge.js';
import { stepWords } from './fixer.js';
import type { ReviewContext } from './review.js';

const schema = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = { type: 'string' };
const response = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const VERDICTS: ClaimVerdict[] = ['proven', 'not-proven', 'partly-proven', 'untested'];

/**
 * How Bugpatrol tests one claim. A `flow` is a claim routine that the
 * explorer saved on the pull request build, and Bugpatrol replays on both
 * builds. A `note` is a claim that the explorer checked, and whose flow
 * cannot be replayed. A `skip` is a claim that the explorer could not test.
 * A `repro` is the committed repro routine of an issue that the pull request
 * closes: its bug check gives the verdict, with no model.
 */
export type ClaimFlow =
  | { kind: 'flow'; did: string; saw: string; routine: Routine; path: string }
  | { kind: 'repro'; issue: number; did: string; routine: Routine; check: BugCheck; path: string }
  | { kind: 'note'; did: string; saw: string; reason: string }
  | { kind: 'skip'; reason: string };

/** A claim whose routine Bugpatrol replays on both builds. */
type Replayed = Extract<ClaimFlow, { kind: 'flow' | 'repro' }>;
const replayed = (flow: ClaimFlow | undefined): flow is Replayed => flow?.kind === 'flow' || flow?.kind === 'repro';

/** The claim routines of a review, and their replays. A new test of the pull request starts it empty. */
const claimRoutinePath = (root: string, pr: number, claim: string, profile?: string) =>
  join(paths.reviewDir(root, pr, profile), 'routines', `${claim}.json`);

/** The steps of a routine with the steps of each routine that it requires before them. */
async function chainSteps(workspace: Workspace, id: string | undefined, seen = new Set<string>()) {
  if (!id || seen.has(id)) return [];
  seen.add(id);
  const routine = await workspace.readRoutine(id);
  if (!routine) return [];
  const before: RoutineStep[] = [];
  for (const required of routine.requires ?? []) before.push(...(await chainSteps(workspace, required, seen)));
  return [...before, ...routine.steps];
}

const checkWords = (check: BugCheck) =>
  [
    check.shows && `shows "${check.shows}"`,
    check.lacks && `lacks "${check.lacks}"`,
    check.error && `logs an error with "${check.error}"`,
  ]
    .filter(Boolean)
    .join(' and ');

/**
 * A claim for each Bugpatrol issue that the pull request closes. The issue
 * body names its repro routine, and the checkout has the routine committed
 * (ADR 0006), so a fresh clone finds it. A routine that is gone, or that has
 * no bug check, gives a claim that cannot be tested, with the reason.
 */
export async function reproClaims(
  ctx: Pick<ReviewContext, 'root' | 'config' | 'workspace' | 'pr'>,
  first: number,
): Promise<{ claims: Claim[]; flows: Map<string, ClaimFlow> }> {
  const claims: Claim[] = [];
  const flows = new Map<string, ClaimFlow>();
  for (const issue of ctx.pr.issues) {
    const repro = reproRoutine(issue.body);
    if (!repro) continue;
    const { id } = repro;
    // A routine of another profile drives another app config, so this review cannot replay it.
    const other = (repro.profile ?? '') !== (ctx.workspace.profile ?? '');
    const routine = other ? undefined : await ctx.workspace.readRoutine(id);
    const claim: Claim = {
      id: `claim-${first + claims.length}`,
      text: `Fixes ${issueRef(issue)}: ${issue.title}`,
      platform: routine?.platform ?? ctx.config.app.platform,
      source: { kind: 'issue', number: issue.number, ...(issue.repo ? { repo: issue.repo } : {}) },
      testable: Boolean(routine?.bug),
    };
    claims.push(claim);
    if (other) {
      claim.untestable = `The repro routine ${id} of issue ${issueRef(issue)} belongs to ${
        repro.profile ? `the ${repro.profile} profile` : 'the default config'
      }. Review with that config to replay it.`;
      continue;
    }
    if (!routine) {
      claim.untestable = `Issue #${issue.number} names the repro routine ${id}, and this checkout has no such routine.`;
      continue;
    }
    if (!routine.bug) {
      claim.untestable = `The repro routine ${id} has no check that tells when the bug shows, so a replay cannot prove the fix.`;
      continue;
    }
    const steps = (await chainSteps(ctx.workspace, id)).map(({ at: _at, ...step }) => step as RoutineStep);
    flows.set(claim.id, {
      kind: 'repro',
      issue: issue.number,
      did: `Replayed the repro routine of #${issue.number}, and checked whether the last screen ${checkWords(routine.bug)}.`,
      routine: { ...routine, steps, requires: undefined },
      check: routine.bug,
      path: relative(ctx.root, paths.routine(ctx.root, id, ctx.workspace.profile)),
    });
  }
  return { claims, flows };
}

/**
 * The exact checks that save_claim takes on a platform: the input that holds
 * a number, then the inputs that hold texts, each with its assertion kind.
 */
type Checks = {
  code: [key: string, kind: 'exit-code' | 'status', example: number];
  texts: [key: string, kind: Extract<Assertion, { value: string }>['kind']][];
  words: string;
  /** What `same` compares on the platform. */
  same: string;
};

const CHECKS: Partial<Record<Platform, Checks>> = {
  cli: {
    code: ['exit_code', 'exit-code', 0],
    texts: [
      ['output_includes', 'output-includes'],
      ['output_excludes', 'output-excludes'],
    ],
    words:
      ' Add the exact checks on the last command that the claim makes: exit_code, output_includes (texts ' +
      'that the output must have), output_excludes (texts that it must not have).',
    same: 'the output and the exit code of each command',
  },
  api: {
    code: ['status', 'status', 404],
    texts: [
      ['body_includes', 'body-includes'],
      ['body_excludes', 'body-excludes'],
    ],
    words:
      ' Add the exact checks on the last response that the claim makes: status (the HTTP status code), ' +
      'body_includes (texts that the body must have), body_excludes (texts that it must not have).',
    same: 'the status, the content type and the body of each response',
  },
};

/** The assertions of save_claim, or what is wrong with them. */
function assertionsOf(
  checks: Checks,
  input: Record<string, unknown>,
  redact: (value: unknown) => string,
): Assertion[] | string {
  const assert: Assertion[] = [];
  const [codeKey, codeKind, example] = checks.code;
  if (input[codeKey] !== undefined) {
    if (!Number.isInteger(input[codeKey])) return `${codeKey} is a whole number, such as ${example}.`;
    assert.push({ kind: codeKind, value: input[codeKey] as number });
  }
  for (const [key, kind] of checks.texts) {
    const values = input[key] ?? [];
    if (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || !value.trim()))
      return `${key} is a list of texts.`;
    for (const value of values) assert.push({ kind, value: redact(value) });
  }
  return assert;
}

const CLAIM_TOOLS = new Set(['start_claim', 'save_claim', 'note_claim', 'skip_claim']);

/**
 * The explorer tools of the claim check. A claim routine holds every step
 * from the start of the app, also the steps of the routines it began with,
 * so it replays on a build that does not have those routines. It goes into
 * the run directory of the review, never into the routines of the patrol.
 *
 * The explorer hunts for bugs in the same session, so only its claim work
 * counts against the limits of the claim check: `meter` counts each tool
 * call of the claim tools or inside a started claim, and the clock runs
 * from start_claim until the claim is saved. `charge` takes the same share
 * of the cost of the session once it ends. With no limit left, start_claim
 * refuses, and the claims left over stay untested.
 *
 * Once `serverDown` says the app's server stopped, the explorer sees the dead
 * server, so each claim that it saves, notes or skips from then on stays
 * untested with that reason.
 */
export function claimTools(
  session: AgentSession,
  ctx: Pick<ReviewContext, 'root' | 'config' | 'pr' | 'budget'>,
  claims: Claim[],
  flows: Map<string, ClaimFlow>,
  serverDown: () => ServerDown | undefined,
): { tools: Tool[]; meter: (tool: Tool) => Tool; charge: (outcome: { steps: number; costUsd: number }) => void } {
  let started: string | undefined;
  let claimSteps = 0;
  const end = () => {
    if (started) ctx.budget.stop();
    started = undefined;
  };
  const checks = CHECKS[session.config.app.platform];
  const redact = (value: unknown) => session.vars.redact(String(value ?? '').trim()) as string;
  const known = (input: Record<string, unknown>) => claims.find((claim) => claim.id === input.claim);
  const dead = (claim: Claim) => {
    const down = serverDown();
    if (!down) return undefined;
    const reason = redact(deadServerReason(down));
    flows.set(claim.id, { kind: 'skip', reason });
    end();
    return response(`${reason} ${claim.id} stays untested.`);
  };
  const unknown = () => ({
    ...response(`Unknown claim. The claims to test: ${claims.map((claim) => claim.id).join(', ')}.`),
    isError: true,
  });
  const tools: Tool[] = [
    {
      name: 'start_claim',
      description:
        'Start the flow of one claim. Then open the page or run the routine where the flow starts, do the flow, ' +
        'and call save_claim.',
      inputSchema: schema({ claim: string }, ['claim']),
      async run(input) {
        const claim = known(input);
        if (!claim) return unknown();
        if (ctx.budget.spent) return { ...response(`${ctx.budget.spent} Start no other claim.`), isError: true };
        end();
        ctx.budget.start();
        started = claim.id;
        session.startFlow();
        return response(`Started ${claim.id}. Each step from now on is in its flow.`);
      },
    },
    {
      name: 'save_claim',
      description:
        'Save the flow since start_claim as the routine of the claim, when the screen shows the result. did: one ' +
        'sentence on what the flow does. saw: what this build shows.' +
        (checks
          ? `${checks.words} They give the verdict on each build with no model, so check only what the claim ` +
            'says, never a value that changes on each run. When the claim says that the pull request keeps a ' +
            'behavior (a refactor, a new pagination that returns the same data), set same to true instead of the ' +
            `checks: Bugpatrol then compares ${checks.same} on both builds, with times and generated ids normalised.`
          : ''),
      inputSchema: schema(
        {
          claim: string,
          did: string,
          saw: string,
          ...(checks
            ? {
                [checks.code[0]]: { type: 'integer' },
                same: { type: 'boolean' },
                ...Object.fromEntries(checks.texts.map(([key]) => [key, { type: 'array', items: string }])),
              }
            : {}),
        },
        ['claim', 'did', 'saw'],
      ),
      async run(input) {
        const claim = known(input);
        if (!claim) return unknown();
        if (started !== claim.id)
          return { ...response(`Call start_claim for ${claim.id} first, before its flow.`), isError: true };
        const stopped = dead(claim);
        if (stopped) return stopped;
        const assert = checks ? assertionsOf(checks, input, redact) : [];
        if (typeof assert === 'string') return { ...response(assert), isError: true };
        if (input.same !== undefined && typeof input.same !== 'boolean')
          return { ...response('same is true or false.'), isError: true };
        const same = input.same === true;
        if (same && assert.length)
          return {
            ...response(
              'A same-behavior claim compares the two builds as a whole. Leave out the exact checks, or set same to false.',
            ),
            isError: true,
          };
        const steps = [
          ...(await chainSteps(session.workspace, session.anchor.routineId)),
          ...session.trail.slice(session.anchor.index),
        ].map(({ at: _at, ...step }) => step as RoutineStep);
        // The checks are on the result of the last step.
        if (assert.length) {
          if (!steps.length) return { ...response('The flow has no step to check. Do the flow first.'), isError: true };
          steps[steps.length - 1] = { ...steps.at(-1)!, assert };
        }
        const now = new Date().toISOString();
        const routine: Routine = {
          version: 1,
          id: claim.id,
          description: redact(input.did),
          platform: session.config.app.platform,
          steps,
          ...(same ? { same } : {}),
          createdAt: now,
          updatedAt: now,
        };
        const file = claimRoutinePath(ctx.root, ctx.pr.number, claim.id, ctx.config.profile);
        await mkdir(join(file, '..'), { recursive: true });
        await writeFile(file, `${JSON.stringify(routine, null, 2)}\n`);
        flows.set(claim.id, {
          kind: 'flow',
          did: routine.description,
          saw: redact(input.saw),
          routine,
          path: relative(ctx.root, file),
        });
        end();
        if (same)
          return response(
            `Saved the flow of ${claim.id} (${steps.length} steps). Bugpatrol compares ${checks!.same} on both builds.`,
          );
        if (!assert.length) return response(`Saved the flow of ${claim.id} (${steps.length} steps).`);
        const screen = session.lastObservation ?? (await session.observe());
        const results = checkAssertions(assert, screen, { raw: session.driver?.lastRaw?.() }).map(
          (result) =>
            `- ${assertionWords(result)}: ${result.ok ? 'passed' : `failed, ${assertionWords(result, true)}`}`,
        );
        return response(`Saved the flow of ${claim.id} (${steps.length} steps). On this build:\n${results.join('\n')}`);
      },
    },
    {
      name: 'note_claim',
      description:
        'Report a claim that you checked, and whose flow a replay cannot repeat (it hangs on timing, or on data ' +
        'that changes). did, saw, and reason: why it cannot be replayed.',
      inputSchema: schema({ claim: string, did: string, saw: string, reason: string }, [
        'claim',
        'did',
        'saw',
        'reason',
      ]),
      async run(input) {
        const claim = known(input);
        if (!claim) return unknown();
        const stopped = dead(claim);
        if (stopped) return stopped;
        flows.set(claim.id, {
          kind: 'note',
          did: redact(input.did),
          saw: redact(input.saw),
          reason: redact(input.reason),
        });
        end();
        return response(`Noted ${claim.id}.`);
      },
    },
    {
      name: 'skip_claim',
      description: 'Give up on a claim that you cannot test on this build, with the reason in one sentence.',
      inputSchema: schema({ claim: string, reason: string }, ['claim', 'reason']),
      async run(input) {
        const claim = known(input);
        if (!claim) return unknown();
        const stopped = dead(claim);
        if (stopped) return stopped;
        const reason = redact(input.reason);
        if (!reason) return { ...response('Say in reason why you cannot test the claim.'), isError: true };
        flows.set(claim.id, { kind: 'skip', reason });
        end();
        return response(`Skipped ${claim.id}.`);
      },
    },
  ];
  return {
    tools,
    meter: (tool) => ({
      ...tool,
      async run(input) {
        const counts = Boolean(started) || CLAIM_TOOLS.has(tool.name);
        try {
          return await tool.run(input);
        } finally {
          if (counts) {
            claimSteps++;
            ctx.budget.spend({ steps: 1 });
          }
        }
      },
    }),
    charge(outcome) {
      end();
      if (outcome.steps) ctx.budget.spend({ costUsd: outcome.costUsd * Math.min(1, claimSteps / outcome.steps) });
    },
  };
}

/** A replay of each build, and `again`: the second replay on the pull request build. */
type ReplayPass = 'head' | 'base' | 'again' | 'againBase';
const SESSION_OF = {
  head: 'headReplay',
  base: 'baseReplay',
  again: 'againReplay',
  againBase: 'againBaseReplay',
} as const;
const WHERE_OF = {
  head: 'the pull request build',
  base: 'the base build',
  again: 'the pull request build a second time',
  againBase: 'the base build a second time',
} as const;

/**
 * Stops the recording of a replay and makes its GIF for the review. A
 * recording that fails costs only the recording: the screenshots stay.
 */
async function saveRecording(
  ctx: ReviewContext,
  driver: Driver,
  name: string,
  what: string,
): Promise<ClaimReplay['recording']> {
  let file: string;
  try {
    file = await driver.stopRecording!(name);
  } catch (error) {
    ctx.log(`Could not record ${what}: ${String(error).split('\n')[0]}`);
    return undefined;
  }
  const recording = { file: relative(ctx.root, file) };
  const gif = file.endsWith('.cast') ? castGif : /\.(mp4|mov|webm)$/.test(file) ? inlineGif : undefined;
  if (!gif) return recording;
  try {
    if (await gif(file, `${name}.gif`)) return { ...recording, gif: relative(ctx.root, `${name}.gif`) };
    ctx.log(`The GIF of ${what} is over the size budget. The review shows its screenshots.`);
  } catch (error) {
    ctx.log(`Could not make a GIF of ${what}: ${String(error).split('\n')[0]}`);
  }
  return recording;
}

/**
 * Replays each claim routine on one build, with no model, each from a new
 * driver, and keeps a screenshot before the first step and after each step.
 * A driver that can record also records each replay. A step that fails ends
 * that replay. A driver that fails is an error.
 */
async function replayClaims(
  ctx: ReviewContext,
  review: PrReview,
  build: ReplayPass,
  routines: Map<string, Routine>,
  driver: Driver,
  vars: Vars,
  fresh: () => Promise<Driver>,
): Promise<Map<string, ClaimReplay>> {
  const { root, config, workspace, pr, opts } = ctx;
  const record = await workspace.startSession('explorer');
  review.sessions[SESSION_OF[build]] = record.id;
  const where = WHERE_OF[build];
  const replays = new Map<string, ClaimReplay>();
  let first = true;
  let canRecord = true;
  let status: 'finished' | 'failed' = 'finished';
  try {
    for (const [claim, routine] of routines) {
      // The claims left over have no replay, and their findings say why.
      if (ctx.budget.late) break;
      const current = first ? driver : await fresh();
      first = false;
      const session = new AgentSession(root, config, vars, record.id, 'explorer', current, ctx.log);
      opts.onSession?.(session);
      await session.activity(`Replaying ${claim} on ${where} of PR #${pr.number}`, 0, 'no model');
      const dir = join(paths.reviewDir(root, pr.number, config.profile), claim);
      await mkdir(dir, { recursive: true });
      const shots: string[] = [];
      const errors: string[] = [];
      let last: Observation | undefined;
      const shot = async () => {
        const name = join(dir, `${build}-${String(shots.length).padStart(2, '0')}`);
        last = await current.observe();
        errors.push(...last.consoleErrors, ...(last.networkErrors ?? []));
        const { capture } = last;
        // An API before its first request has no exchange, so it has no shot.
        if (capture.kind === 'http' && !capture.exchange) return;
        const file = capture.kind === 'image' ? `${name}.png` : `${name}.exchange.json`;
        await writeFile(
          file,
          capture.kind === 'image' ? capture.png : `${JSON.stringify(vars.redact(capture.exchange), null, 2)}\n`,
        );
        shots.push(relative(root, file));
      };
      const what = `${claim} on ${where}`;
      let recording = false;
      if (canRecord && current.startRecording) {
        try {
          await current.startRecording();
          recording = true;
        } catch (error) {
          // The host cannot record, for example with no ffmpeg. The next replays would fail the same way.
          canRecord = false;
          ctx.log(`Could not record ${what}, so the review shows screenshots: ${String(error).split('\n')[0]}`);
        }
      }
      await shot();
      const outputs: ClaimOutput[] = [];
      const checked: AssertionResult[] = [];
      const result = await replaySteps(session, routine.steps, {
        windowMs: opts.replayWindowMs,
        async onStep(index) {
          await shot();
          const step = routine.steps[index]!;
          const output = routine.same ? outputOf(step, last!) : undefined;
          if (output) outputs.push(output);
          if (step.assert?.length) checked.push(...checkAssertions(step.assert, last!, { raw: current.lastRaw?.() }));
        },
      });
      // The bug shows only at the end of a full replay.
      // A check holds the session's redaction, so it is compared against a redacted replay.
      const bug =
        routine.bug && result.ok
          ? { bug: !bugMisses(routine.bug, vars.redact(last) as Observation, vars.redact(errors) as string[]).length }
          : {};
      // Like the bug check, the assertions hold only after a full replay.
      const assertions = checked.length && result.ok ? { assertions: checked } : {};
      const recorded = recording ? await saveRecording(ctx, current, join(dir, build), what) : undefined;
      replays.set(claim, {
        ok: result.ok,
        shots,
        failedStep: result.failedStep,
        error: result.error,
        ...(recorded ? { recording: recorded } : {}),
        ...bug,
        ...assertions,
        ...(routine.same && result.ok ? { outputs } : {}),
      });
      session.emit({
        kind: 'session-end',
        summary: `${what}: ${result.ok ? 'replayed' : stoppedAt(result)}`,
      });
    }
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    const summary = `Replayed ${replays.size} claim routine(s) on ${where} of PR #${pr.number}`;
    await workspace.endSession(record.id, { status, summary, steps: replays.size, costUsd: 0 });
    opts.onSession?.();
  }
  return replays;
}

type Tested = {
  claim: Claim;
  flow?: Extract<ClaimFlow, { kind: 'flow' | 'note' }>;
  head?: ClaimReplay;
  base?: ClaimReplay;
  bench?: ClaimBench;
};

const stoppedWords = (replay: ClaimReplay | undefined) => `${stoppedAt(replay)}: ${replay?.error ?? 'no reason'}.`;

const replayWords = (replay: ClaimReplay | undefined, steps: number) =>
  !replay ? 'not replayed.' : replay.ok ? `replayed all ${steps} step(s).` : stoppedWords(replay);

/**
 * The judge gives each tested claim a verdict. The evidence source comes
 * from how Bugpatrol tested the claim, never from the judge.
 */
async function judgeClaims(
  ctx: ReviewContext,
  review: PrReview,
  tested: Tested[],
): Promise<Map<string, { verdict: ClaimVerdict; reason: string; saw?: string }>> {
  const { root, config, workspace, pr } = ctx;
  const vars = new Vars(config.app.secrets);
  const verdicts = new Map<string, { verdict: ClaimVerdict; reason: string; saw?: string }>();
  const find = (input: Record<string, unknown>) => tested.find((item) => item.claim.id === input.claim);
  const unknown = { ...response('Unknown claim id'), isError: true };
  const tools: Tool[] = [
    {
      name: 'view_claim',
      description:
        'View one claim: what Bugpatrol did, then the last screen of the pull request build and of the base build.',
      inputSchema: schema({ claim: string }, ['claim']),
      async run(input) {
        const item = find(input);
        if (!item) return unknown;
        const { claim, flow } = item;
        if (!flow) return response(`${claim.id}: ${claim.text}\n${benchWords(item.bench!)}`);
        const steps = flow.kind === 'flow' ? flow.routine.steps.length : 0;
        const head = await captureParts(root, item.head?.shots.at(-1));
        const base = await captureParts(root, item.base?.shots.at(-1));
        const how =
          flow.kind === 'flow'
            ? `Bugpatrol replayed the same ${steps} step(s) on both builds, with no model.`
            : `The explorer checked it on the pull request build only. No replay: ${flow.reason}`;
        return {
          content: [
            {
              type: 'text',
              text: `${claim.id}: ${claim.text}\nWhat Bugpatrol did: ${flow.did}\nThe explorer saw: ${flow.saw}\n${how}\nPull request build: ${replayWords(item.head, steps)}${head.length ? '' : ' No screenshot.'}`,
            },
            ...head,
            {
              type: 'text',
              text: `Base build: ${replayWords(item.base, steps)}${base.length ? '' : ' No screenshot.'}`,
            },
            ...base,
          ],
        };
      },
    },
    {
      name: 'verdict',
      description:
        'Give one claim its verdict and the reason. A not-proven verdict needs saw: what Bugpatrol saw, so the ' +
        'author knows what is still wrong.',
      inputSchema: schema({ claim: string, verdict: { type: 'string', enum: VERDICTS }, reason: string, saw: string }, [
        'claim',
        'verdict',
        'reason',
      ]),
      async run(input) {
        const item = find(input);
        if (!item) return unknown;
        if (!VERDICTS.includes(input.verdict as ClaimVerdict))
          return { ...response(`Use one verdict of ${VERDICTS.join(', ')}.`), isError: true };
        const reason = vars.redact(String(input.reason ?? '').trim()) as string;
        const saw = vars.redact(String(input.saw ?? '').trim()) as string;
        if (!reason) return { ...response('Give the reason in one or two sentences.'), isError: true };
        if (input.verdict === 'not-proven' && !saw)
          return { ...response('Say in saw what Bugpatrol saw that disproves the claim.'), isError: true };
        verdicts.set(item.claim.id, { verdict: input.verdict as ClaimVerdict, reason, ...(saw ? { saw } : {}) });
        const left = tested.filter((other) => !verdicts.has(other.claim.id)).map((other) => other.claim.id);
        return response(
          `${item.claim.id}: ${input.verdict}. ${left.length ? `Left: ${left.join(', ')}` : 'All decided.'}`,
        );
      },
    },
    {
      name: 'finish',
      description: 'Finish with one sentence, when every claim has a verdict.',
      inputSchema: schema({ summary: string }, ['summary']),
      async run(input) {
        return { ...response(String(input.summary ?? '')), done: true };
      },
    },
  ];
  const task = {
    session: 'claimJudge' as const,
    start: `Judging ${tested.length} claim(s) of PR #${pr.number}`,
    system: judgeClaimVerdictsSystem(lessonsFor(await workspace.readMemory(), 'judge')),
    prompt: [
      `PULL REQUEST #${pr.number}: ${pr.title}`,
      pr.body.trim() || '(no description)',
      `DIFF (each line has its sign, then its line number in the new file)\n${pr.diff}`,
      `CLAIMS\n${tested.map((item) => `- ${item.claim.id}: ${item.claim.text}`).join('\n')}`,
    ].join('\n\n'),
    tools,
    summary: () => `PR #${pr.number}: ${verdicts.size} of ${tested.length} claim(s) judged`,
  };
  const pass = () => claimJudge(ctx, review, task);
  // A pass that judged no claim is a judge failure: its claims are not untested, they are unread.
  // A spent limit is not a failure: the claims left over stay untested, and the reason names the limit.
  if (!(await pass()) || verdicts.size || ctx.budget.spent) return verdicts;
  ctx.log(`The claim judge judged none of the ${tested.length} claim(s) of PR #${pr.number}. Judging once more.`);
  if ((await pass()) && !verdicts.size && !ctx.budget.spent)
    throw new InfrastructureError(
      `The claim judge judged none of the ${tested.length} claim(s) of PR #${pr.number} in two passes.`,
    );
  return verdicts;
}

/** Starts one build and hands over a connected driver. An app that does not start throws. */
type StartBuild = <T>(
  name: 'head' | 'base',
  commit: string,
  run: (driver: Driver, vars: Vars, fresh: () => Promise<Driver>) => Promise<T>,
) => Promise<T>;

/**
 * Tests the testable claims: the explorer found their flows on the pull
 * request build, Bugpatrol replays each flow on both builds, and the judge
 * gives the verdicts. A claim that a benchmark measured is judged from its
 * numbers. `build` starts one build and hands over a connected driver; an
 * app that does not start throws, and gives no verdict.
 */
export async function checkClaims(
  ctx: ReviewContext,
  review: PrReview,
  claims: Claim[],
  flows: Map<string, ClaimFlow>,
  measured: Map<string, Measured>,
  build: StartBuild,
): Promise<ClaimFinding[]> {
  const { pr, budget } = ctx;
  const routines = (keep: (claim: string) => boolean) =>
    new Map(
      [...flows].flatMap(([claim, flow]) => (replayed(flow) && keep(claim) ? [[claim, flow.routine] as const] : [])),
    );
  const head = routines(() => true);
  const headReplays =
    head.size && !budget.late
      ? await budget.timed(() =>
          build('head', pr.head, (driver, vars, fresh) => replayClaims(ctx, review, 'head', head, driver, vars, fresh)),
        )
      : new Map<string, ClaimReplay>();
  // A flow that stops on the pull request build proves nothing on the base build.
  const base = routines((claim) => Boolean(headReplays.get(claim)?.ok));
  const baseReplays =
    base.size && !budget.late
      ? await budget.timed(() =>
          build('base', pr.base, (driver, vars, fresh) => replayClaims(ctx, review, 'base', base, driver, vars, fresh)),
        )
      : new Map<string, ClaimReplay>();
  const tested: Tested[] = [];
  for (const claim of claims) {
    const flow = flows.get(claim.id);
    const bench = measured.get(claim.id);
    if (bench?.kind === 'bench') tested.push({ claim, bench: bench.bench });
    // Assertions give their own verdict, with no judge.
    else if (
      flow?.kind === 'note' ||
      (flow?.kind === 'flow' && !asserts(flow.routine) && !flow.routine.same && headReplays.get(claim.id)?.ok)
    )
      tested.push({ claim, flow, head: headReplays.get(claim.id), base: baseReplays.get(claim.id) });
  }
  const verdicts = tested.length ? await judgeClaims(ctx, review, tested) : new Map();
  const noVerdict = () => budget.spent ?? 'The judge gave no verdict.';
  return claims.map((claim): ClaimFinding => {
    const bench = measured.get(claim.id);
    if (bench?.kind === 'failed') return { claim, verdict: 'untested', reason: bench.reason };
    if (bench) {
      const judged = verdicts.get(claim.id);
      if (!judged) return { claim, verdict: 'untested', reason: noVerdict(), bench: bench.bench };
      // Inside the noise, a benchmark neither proves nor disproves a claim.
      const noise = overlaps(bench.bench) && judged.verdict !== 'untested';
      return {
        claim,
        verdict: noise ? 'partly-proven' : judged.verdict,
        ...(judged.verdict === 'untested' ? {} : { evidence: 'bench' as const }),
        reason: noise
          ? `${judged.reason} The spreads of the two builds overlap, so the difference may be noise.`
          : judged.reason,
        ...(judged.saw ? { saw: judged.saw } : {}),
        bench: bench.bench,
      };
    }
    const flow = flows.get(claim.id);
    if (!flow) return { claim, verdict: 'untested', reason: budget.spent ?? 'The explorer did not reach this claim.' };
    if (flow.kind === 'skip') return { claim, verdict: 'untested', reason: flow.reason };
    // A claim whose replays the limits cut off has nothing to compare.
    const cut = budget.late;
    const first = headReplays.get(claim.id);
    if (cut && flow.kind !== 'note' && (!first || (first.ok && !baseReplays.has(claim.id))))
      return { claim, verdict: 'untested', reason: cut };
    if (flow.kind === 'repro') return reproFinding(claim, flow, headReplays.get(claim.id), baseReplays.get(claim.id));
    const shown = {
      did: flow.did,
      ...(flow.kind === 'flow'
        ? {
            routine: flow.path,
            steps: flow.routine.steps.map(stepWords),
            head: headReplays.get(claim.id),
            base: baseReplays.get(claim.id),
          }
        : {}),
    };
    const replay = headReplays.get(claim.id);
    if (flow.kind === 'flow' && !replay?.ok)
      return {
        claim,
        verdict: 'untested',
        reason: `The replay on the pull request build ${stoppedWords(replay)}`,
        ...shown,
      };
    if (flow.kind === 'flow' && asserts(flow.routine))
      return assertionFinding(claim, replay!, baseReplays.get(claim.id), shown);
    if (flow.kind === 'flow' && flow.routine.same) return sameFinding(claim, replay!, baseReplays.get(claim.id), shown);
    const judged = verdicts.get(claim.id);
    if (!judged) return { claim, verdict: 'untested', reason: noVerdict(), ...shown };
    return {
      claim,
      verdict: judged.verdict,
      // The judge read the verdict from the screens, so it stays a comment, replay or not (ADR 0007).
      ...(judged.verdict === 'untested' ? {} : { evidence: 'explored' as const }),
      reason: judged.reason,
      ...((judged.saw ?? flow.saw) ? { saw: judged.saw ?? flow.saw } : {}),
      ...shown,
    };
  });
}

const asserts = (routine: Routine) => routine.steps.some((step) => step.assert?.length);

/**
 * The verdict on a claim with assertions, from the assertions alone: they
 * must hold on the pull request build. The base build only tells whether
 * the pull request is what made them hold.
 */
function assertionFinding(
  claim: Claim,
  head: ClaimReplay,
  base: ClaimReplay | undefined,
  shown: Pick<ClaimFinding, 'did' | 'routine' | 'steps' | 'head' | 'base'>,
): ClaimFinding {
  const results = head.assertions ?? [];
  const failed = results.filter((result) => !result.ok);
  const checks = `${results.length} exact check${results.length === 1 ? '' : 's'}`;
  if (failed.length) {
    const saw = failed.map((result) => assertionWords(result, true)).join(', and ');
    return {
      claim,
      verdict: 'not-proven',
      evidence: 'assertion',
      reason: `${failed.length} of the ${checks} fail${failed.length === 1 ? 's' : ''} on the pull request build.`,
      saw: `${saw[0]!.toUpperCase()}${saw.slice(1)}.`,
      ...shown,
    };
  }
  const onBase = !base?.ok
    ? `The replay on the base build ${stoppedWords(base)}`
    : base.assertions?.some((result) => !result.ok)
      ? 'The base build fails at least one of them.'
      : 'The base build passes them too, so this pull request may not be what made them pass.';
  return {
    claim,
    verdict: 'proven',
    evidence: 'assertion',
    reason: `The pull request build passes ${results.length === 1 ? 'the' : 'each of the'} ${checks}. ${onBase}`,
    ...shown,
  };
}

/**
 * The verdict on a same-behavior claim, from the diff of the normalised
 * outputs of both builds: equal outputs prove it, and any difference
 * disproves it.
 */
function sameFinding(
  claim: Claim,
  head: ClaimReplay,
  base: ClaimReplay | undefined,
  shown: Pick<ClaimFinding, 'did' | 'routine' | 'steps' | 'head' | 'base'>,
): ClaimFinding {
  const untested = (reason: string): ClaimFinding => ({ claim, verdict: 'untested', reason, ...shown });
  if (!base?.ok) return untested(`The replay on the base build ${stoppedWords(base)} There is nothing to compare.`);
  const outputs = head.outputs ?? [];
  if (!outputs.length)
    return untested('The flow runs no command and sends no request, so there is nothing to compare.');
  const compared = compareOutputs(base.outputs ?? [], outputs);
  const [what, of] = claim.platform === 'cli' ? ['output', 'command'] : ['response', 'request'];
  const count = `${outputs.length} ${of}${outputs.length === 1 ? '' : 's'}`;
  if (!compared.parts.length)
    return {
      claim,
      verdict: 'proven',
      evidence: 'assertion',
      reason: `The ${what} of ${outputs.length === 1 ? 'the' : 'each of the'} ${count} is the same on both builds, once normalised.`,
      compared,
      ...shown,
    };
  return {
    claim,
    verdict: 'not-proven',
    evidence: 'assertion',
    reason: `The ${what} of ${compared.parts.length} of the ${count} differs between the builds, once normalised.`,
    saw: compared.parts.map((part) => `The ${what} of \`${part.step.replace(/^\$ /, '')}\` differs.`).join(' '),
    compared,
    ...shown,
  };
}

/**
 * The verdict on an issue repro, from its bug check alone: the bug must show
 * on the base build and must not show on the pull request build. A repro
 * that does not show the bug on the base build is stale, and proves nothing.
 */
function reproFinding(
  claim: Claim,
  flow: Extract<ClaimFlow, { kind: 'repro' }>,
  head: ClaimReplay | undefined,
  base: ClaimReplay | undefined,
): ClaimFinding {
  const shown = { did: flow.did, routine: flow.path, steps: flow.routine.steps.map(stepWords), head, base };
  const untested = (reason: string): ClaimFinding => ({ claim, verdict: 'untested', reason, ...shown });
  if (!head?.ok) return untested(`The replay on the pull request build ${stoppedWords(head)}`);
  if (!base?.ok) return untested(`The repro no longer reproduces on the base build: the replay ${stoppedWords(base)}`);
  if (!base.bug) return untested('The repro no longer reproduces on the base build.');
  if (head.bug)
    return {
      claim,
      verdict: 'not-proven',
      evidence: 'replay',
      reason: `The bug of #${flow.issue} shows on the pull request build, as on the base build.`,
      saw: `The last screen of the repro still ${checkWords(flow.check)}.`,
      ...shown,
    };
  return {
    claim,
    verdict: 'proven',
    evidence: 'replay',
    reason: `The bug of #${flow.issue} shows on the base build, and not on the pull request build.`,
    ...shown,
  };
}

/** Only a result that code decides from a replay gives the same result on each run (ADR 0001, ADR 0007). */
const DETERMINISTIC: ClaimEvidence[] = ['replay', 'assertion'];

const disproves = (finding: ClaimFinding) =>
  finding.verdict === 'not-proven' && DETERMINISTIC.includes(finding.evidence as ClaimEvidence);

/** The disproofs that may fail the check: each one gave the same result on a second replay. */
const blockingDisproofs = (findings: ClaimFinding[]) =>
  findings.filter((finding) => disproves(finding) && finding.again);

/**
 * With blocking on, each deterministic disproof runs a second time on the
 * pull request build before it can fail the check. A second replay that
 * stops elsewhere, or gives another bug check, exact check or output, makes
 * the verdict untested.
 * A same-behavior diff and an issue repro rest on both builds, so they also
 * run a second time on the base build, and it must give the same result as
 * before. Exact checks hold on the pull request build alone.
 */
export async function replayDisproofs(
  ctx: ReviewContext,
  review: PrReview,
  findings: ClaimFinding[],
  flows: Map<string, ClaimFlow>,
  build: StartBuild,
): Promise<ClaimFinding[]> {
  const routines = new Map<string, Routine>();
  for (const finding of findings.filter(disproves)) {
    const flow = flows.get(finding.claim.id);
    if (replayed(flow)) routines.set(finding.claim.id, flow.routine);
  }
  if (!routines.size) return findings;
  if (ctx.budget.late) {
    // With no second replay, a disproof stays a comment.
    ctx.log(`No second replay of the disproved claims. ${ctx.budget.late}`);
    return findings;
  }
  const firsts = (pick: (finding: ClaimFinding) => ClaimReplay | undefined, keep: (claim: string) => boolean) =>
    new Map(findings.filter((finding) => keep(finding.claim.id)).map((finding) => [finding.claim.id, pick(finding)]));
  const replayAgain = (pass: 'again' | 'againBase', ids: string[]) =>
    ctx.budget.timed(() =>
      build(pass === 'again' ? 'head' : 'base', pass === 'again' ? ctx.pr.head : ctx.pr.base, (driver, vars, fresh) =>
        replayClaims(ctx, review, pass, new Map(ids.map((id) => [id, routines.get(id)!])), driver, vars, fresh),
      ),
    );
  const again = await confirmFailure(
    firsts(
      (finding) => finding.head,
      (claim) => routines.has(claim),
    ),
    (ids) => replayAgain('again', ids),
  );
  const bases = new Set(
    [...routines].flatMap(([claim, routine]) =>
      (routine.same || routine.bug) && again.has(claim) && !again.get(claim)!.differs ? [claim] : [],
    ),
  );
  const againBase =
    bases.size && !ctx.budget.late
      ? await confirmFailure(
          firsts(
            (finding) => finding.base,
            (claim) => bases.has(claim),
          ),
          (ids) => replayAgain('againBase', ids),
        )
      : new Map<string, { again: ClaimReplay; differs?: string }>();
  const out: ClaimFinding[] = [];
  for (const finding of findings) {
    const second = again.get(finding.claim.id)?.again;
    const secondBase = againBase.get(finding.claim.id);
    const baseDiffers = secondBase?.differs;
    const why = again.get(finding.claim.id)?.differs ?? (baseDiffers && `on the base build, ${baseDiffers}`);
    const repeated = { again: second, ...(secondBase ? { againBase: secondBase.again } : {}) };
    // A disproof that rests on both builds and has no second base replay stays a comment.
    if (!second || (!why && bases.has(finding.claim.id) && !secondBase)) out.push(finding);
    else if (!why) out.push({ ...finding, ...repeated });
    else {
      const { evidence: _evidence, ...rest } = finding;
      out.push({ ...rest, verdict: 'untested', reason: `Flaky replay: ${why}.`, ...repeated });
    }
  }
  return out;
}

/** The check run of the claim check: neutral unless a deterministic disproof exists. */
export function claimCheckRun(findings: ClaimFinding[], head: string): ClaimCheckRun {
  const failing = blockingDisproofs(findings);
  if (!failing.length)
    return {
      conclusion: 'neutral',
      title: 'No claim disproved by a replay',
      summary:
        'No replay or assertion disproved a claim. A verdict from the explorer and the judge, or from a benchmark, ' +
        'never fails this check. The review on the pull request has every verdict.',
    };
  const commit = `\`${short(head)}\``;
  const evidence = (finding: ClaimFinding) => {
    if (finding.compared)
      return `the normalised outputs of ${commit} and its base, replayed twice on each build with the same diff.`;
    if (finding.evidence === 'assertion')
      return `an exact assertion on ${commit}, replayed twice with the same result.`;
    // Only the bug check of an issue repro gives a verdict from a replay alone.
    const issue = finding.claim.source.kind === 'issue' ? ` of #${finding.claim.source.number}` : '';
    return (
      `the repro routine${issue}, \`${finding.routine}\`, replayed twice on ${commit} and twice on its base, ` +
      'with no model, with the same bug check each time.'
    );
  };
  return {
    conclusion: 'failure',
    title: `${failing.length} claim${failing.length === 1 ? '' : 's'} disproved`,
    summary: [
      'Only a replay or an assertion that gives the same result twice can fail this check.',
      ...failing.map((finding) =>
        [
          `#### ${finding.claim.id}: ${finding.claim.text}`,
          `- Verdict: \`not-proven\`. ${finding.reason}`,
          ...(finding.saw ? [`- Bugpatrol saw: ${finding.saw}`] : []),
          `- Evidence: ${evidence(finding)}`,
        ].join('\n'),
      ),
    ].join('\n\n'),
  };
}
