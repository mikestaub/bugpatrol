import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Candidate, parseConfig, shortHash } from '@bugpatrol/core';
import { AppStartupCrashError } from '@bugpatrol/drivers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as deploy from './deploy.js';
import { type Gh, syncGitHub } from './github.js';
import { runPatrol } from './patrol.js';
import { reproRoutine } from './report.js';
import { claimCheckRun } from './roles/claims.js';
import { runFixer } from './roles/fixer.js';
import { runPublisher } from './roles/publish.js';
import { ModelRuntime } from './runtime/model.js';
import { AgentSession } from './session.js';
import { FakeDriver } from './testing/fake-driver.js';
import { type RoleTask, type ToolResult, useStep } from './types.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

let root: string;
let workspace: Workspace;
const makeConfig = (mode: 'rotate' | 'all' = 'all') =>
  parseConfig({
    version: 1,
    app: { connect: { url: 'fake://home' } },
    agents: {
      explorer: { personas: { mode } },
      fixer: { enabled: false, minSeverity: 'minor' },
      github: { repo: 'o/r', pullRequests: 'off' },
    },
  });
const config = makeConfig();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bugpatrol-tasks-'));
  workspace = new Workspace(root);
  const dir = join(root, '.bugpatrol', 'personas');
  await mkdir(dir, { recursive: true });
  for (const name of ['Ada', 'Bea'])
    await writeFile(
      join(dir, `${name}.md`),
      `---
name: ${name}
role: Reader
experience: new
goal: Find a book
success: The book is visible
patience: 1
maxSteps: 1
---
Reads on weekends.`,
    );
  vi.spyOn(deploy, 'externalBackend').mockReturnValue(true);
  vi.spyOn(deploy, 'probeDeploy').mockResolvedValue({ commit: 'abc' });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const report = { outcome: 'goal_met', wrong_turns: [], recovery: 'None', first_change: 'Show the title' };
const confusion = {
  expectation: 'Open the book',
  what_happened: 'Opened details',
  attempts: 1,
  recovery: 'Back',
  consequence: 'Lost my place',
};
const bug = {
  screen_id: 'home',
  title: 'Book fails to open',
  what_is_wrong: 'The book is missing',
  expected: 'Book opens',
  severity: 'major',
};
const theme = {
  theme_id: 'opening',
  decision: 'file_issue',
  title: 'Readers lose their place',
  severity: 'minor',
  reason: 'The title opens details',
  consequence: confusion.consequence,
};
const call = (task: RoleTask, name: string, input: Record<string, unknown> = {}) =>
  task.tools.find((t) => t.name === name)!.run(input);
const text = (result: ToolResult) => result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
async function check(task: RoleTask, session_id: string, outcome = 'goal_met') {
  const input = { session_id, outcome, reason: 'Compared with the visible book' };
  expect((await call(task, 'judge_persona_outcome', input)).isError).toBe(true);
  const evidence = await call(task, 'review_persona_session', { session_id });
  expect(text(evidence)).toContain('The book is visible');
  expect(evidence.content.some((c) => c.type === 'image')).toBe(true);
  expect((await call(task, 'judge_persona_outcome', input)).isError).toBeFalsy();
}
type Script = (task: RoleTask, ids: string[]) => Promise<void>;
async function cycle(
  opts: {
    mode?: 'all' | 'rotate';
    force?: boolean;
    explore?: Script;
    judge?: Script;
    night?: string;
    textOnly?: boolean;
  } = {},
) {
  const ids: string[] = [];
  const order: string[] = [];
  const drivers: FakeDriver[] = [];
  const result = await runPatrol({
    root,
    config: makeConfig(opts.mode),
    once: true,
    force: opts.force,
    night: opts.night,
    createDriver: () => {
      if (drivers.some((d) => !d.closed)) throw new Error('Overlapping drivers');
      const driver = new FakeDriver({ home: { elements: [] } });
      drivers.push(driver);
      return driver;
    },
    createRuntime: () => ({
      label: 'script',
      async run(task, emit) {
        if (task.role === 'explorer') {
          ids.push(task.sessionId);
          order.push((await workspace.readSession(task.sessionId))!.persona!);
          if (opts.textOnly) {
            vi.stubEnv('OPENAI_API_KEY', 'test');
            const model = new ModelRuntime(
              { runtime: 'model', via: 'openai', model: 'test' },
              { fetch: async () => Response.json({ choices: [{ message: { content: 'Still looking' } }] }) },
            );
            return model.run(task, emit);
          }
          await call(task, 'look');
          if (opts.explore) await opts.explore(task, ids);
          else await call(task, 'finish_task', report);
        } else {
          order.push('judge');
          expect(drivers.every((d) => d.closed)).toBe(true);
          for (const id of ids) expect(task.prompt).toContain(id);
          if (opts.judge) await opts.judge(task, ids);
          else for (const id of ids) await check(task, id);
        }
        return { stop: 'done', steps: 1, costUsd: 0 };
      },
    }),
  });
  return { ...result, ids, order, drivers, sessions: result.runs[0]!.sessions };
}
it('runs all tasks sequentially in fresh environments with a single evidence review, including clean runs', async () => {
  const result = await cycle({ night: 'shared' });
  expect(result.problems).toEqual([]);
  expect(result.order).toEqual(['Ada', 'Bea', 'judge']);
  expect(result.drivers).toHaveLength(2);
  for (const id of result.ids)
    expect(await workspace.readSession(id)).toMatchObject({
      night: 'shared',
      outcomeStatus: 'tested',
      personaReport: { successJudged: true, successCheckReason: 'Compared with the visible book' },
    });
});
it('rotates on a quiet revision, retries incomplete work and honours force', async () => {
  const mode = 'rotate';
  const file = join(root, '.bugpatrol', 'personas', 'Ada.md');
  await writeFile(file, (await readFile(file, 'utf8')).replace('maxSteps: 1', 'maxSteps: 6'));
  const incomplete = await cycle({
    mode,
    textOnly: true,
    judge: async (task, [session_id]) => {
      expect(text(await call(task, 'review_persona_session', { session_id }))).toContain('"finish_task":null');
      expect(
        (await call(task, 'judge_persona_outcome', { session_id, outcome: 'not_met', reason: 'No finish' })).isError,
      ).toBe(true);
    },
  });
  expect(incomplete.order).toEqual(['Ada', 'judge']);
  expect(incomplete.problems).toEqual([expect.stringContaining('partial')]);
  expect(incomplete.sessions[0]?.status).toBe('partial');
  expect((await workspace.readSession(incomplete.ids[0]!))?.steps).toBe(3);
  expect((await cycle({ mode })).order).toEqual(['Bea', 'judge']);
  expect((await cycle({ mode })).order).toEqual(['Ada', 'judge']);
  expect((await workspace.readAgents()).patrol?.personaCommits).toEqual({ Ada: 'abc', Bea: 'abc' });
  expect((await cycle({ mode })).order).toEqual([]);
  expect((await cycle({ mode, force: true })).order).toEqual(['Bea', 'judge']);
});
it('keeps abandonment on the last step, with zero bugs, and judges its final friction', async () => {
  const result = await cycle({
    mode: 'rotate',
    explore: async (task) => {
      expect(useStep('finish_task', task.tools, { steps: 1, max: 1 })).toBeUndefined();
      expect((await call(task, 'finish_task', { ...report, outcome: 'gave_up', final_friction: confusion })).done).toBe(
        true,
      );
    },
    judge: async (task, ids) => {
      await check(task, ids[0]!, 'gave_up');
      const { observations } = JSON.parse(text(await call(task, 'list_friction')));
      expect(observations).toHaveLength(1);
      expect(text(await call(task, 'triage_friction_theme', { ...theme, observation_ids: [observations[0].id] }))).toBe(
        'filed',
      );
    },
  });
  expect(result.problems).toEqual([]);
  expect(await workspace.readCandidates(result.ids[0]!)).toEqual([]);
  expect(await workspace.listIssues()).toMatchObject([{ kind: 'friction', occurrences: 1 }]);
});

function remote() {
  const issues: { number: number; url: string; body: string; state: string; stateReason?: string; labels: string[] }[] =
    [];
  const gh: Gh = async (args) => {
    if (args[0] === 'pr') throw new Error('PR access forbidden');
    if (args[0] === 'repo') return 'main';
    if (args[0] === 'search' || args[1] === 'list') return JSON.stringify(issues);
    if (args[1] === 'view') return issues.find((i) => i.number === Number(args[2]))?.stateReason ?? '';
    if (args[0] === 'issue' && args[1] === 'create') {
      const number = issues.length + 1;
      const url = `https://github.com/o/r/issues/${number}`;
      issues.push({
        number,
        url,
        state: 'OPEN',
        body: await readFile(args[args.indexOf('--body-file') + 1]!, 'utf8'),
        labels: args.flatMap((v, i) => (v === '--label' ? [args[i + 1]!] : [])),
      });
      return url;
    }
    return '{}';
  };
  const enabled = parseConfig({
    ...config,
    agents: { ...config.agents, github: { ...config.agents.github, enabled: true } },
  });
  return {
    issues,
    async publish() {
      return runPublisher(root, enabled, {
        gh,
        createRuntime: () => ({
          label: 'writer',
          async run(task) {
            for (const issue of await workspace.listIssues()) {
              if (issue.github) continue;
              if (issue.kind === 'friction')
                expect((await call(task, 'skip', { issue_id: issue.id, reason: 'Works as designed' })).isError).toBe(
                  true,
                );
              const result = await call(task, 'publish', {
                issue_id: issue.id,
                title: issue.title,
                summary: issue.body,
              });
              expect(result.isError, text(result)).toBeFalsy();
            }
            return { stop: 'done', steps: 1, costUsd: 0 };
          },
        }),
      });
    },
    async close(number: number, stateReason = 'NOT_PLANNED') {
      Object.assign(issues[number - 1]!, { state: 'CLOSED', stateReason });
      await syncGitHub(root, enabled, { gh });
    },
  };
}
const reportBug: Script = async (task) => {
  await call(task, 'report_bug', bug);
};
const candidates = async (ids: string[]) => (await Promise.all(ids.map((id) => workspace.readCandidates(id)))).flat();
const file = (task: RoleTask, c: Candidate, cause_key: string) =>
  call(task, 'file_issue', {
    candidate_ids: [c.id],
    title: bug.title,
    body: cause_key,
    reason: cause_key,
    severity: 'major',
    cause_key,
  });
it.each([true, false])('compares causes through publication, closure and rediscovery (split %s)', async (split) => {
  const github = remote();
  const judge: Script = async (task, ids) => {
    const found = await candidates(ids);
    expect(found).toHaveLength(2);
    expect(found[0]!.fingerprint).toEqual(found[1]!.fingerprint);
    expect((await file(task, found[0]!, 'missing-data')).isError).toBeFalsy();
    expect((await file(task, found[1]!, split ? 'broken-link' : 'missing-data')).isError).toBeFalsy();
  };
  const first = await cycle({ explore: reportBug, judge });
  expect(first.problems).toEqual([]);
  expect(first.sessions.map((s) => s.status)).toEqual(['tested', 'tested']);
  await github.publish();
  expect(github.issues).toHaveLength(split ? 2 : 1);
  const local = await workspace.listIssues();
  const original = local.find((i) => i.causeKey === 'missing-data')!;
  const fp = original.fingerprint;
  expect(github.issues[original.github!.number - 1]!.body).toContain(`<!-- bugpatrol:fp=${fp} -->`);
  if (split) {
    const key = shortHash(`${fp}:broken-link`);
    expect(local.find((i) => i.causeKey === 'broken-link')?.markerKey).toBe(key);
    expect(github.issues.some((i) => i.body.includes(`<!-- bugpatrol:fp=${key} -->`))).toBe(true);
  } else expect(original.candidateIds).toHaveLength(2);
  await github.close(original.github!.number);
  expect((await workspace.readIssue(original.id))?.status).toBe('dismissed');
  const again = await cycle({
    force: true,
    explore: reportBug,
    judge: async (task, ids) => {
      const found = await candidates(ids);
      expect(found).toHaveLength(2);
      expect((await file(task, found[0]!, 'missing-data')).isError).toBe(true);
      expect(!!(await file(task, found[1]!, split ? 'broken-link' : 'missing-data')).isError).toBe(!split);
      for (const id of ids.slice(0, split ? 1 : 2))
        await call(task, 'dismiss', {
          candidate_ids: [found.find((c) => c.sessionId === id)!.id],
          reason: 'Same as closed missing data issue',
        });
    },
  });
  expect(again.problems).toHaveLength(split ? 1 : 2);
  expect(again.sessions.map((s) => s.status)).toEqual(['partial', split ? 'tested' : 'partial']);
  if (split) expect((await workspace.listIssues()).find((i) => i.causeKey === 'broken-link')?.occurrences).toBe(2);
  expect(await github.publish()).toEqual([]);
  expect(github.issues).toHaveLength(split ? 2 : 1);
});

it('reroutes intended behaviour and publishes repeated confusion without suppression, fixing or blocking', async () => {
  const github = remote();
  const result = await cycle({
    explore: async (task, ids) => {
      if (ids.length === 1) await reportBug(task, ids);
      else await call(task, 'report_friction', confusion);
      await call(task, 'finish_task', report);
    },
    judge: async (task, ids) => {
      for (const id of ids) await check(task, id);
      const candidate = (await candidates(ids))[0]!;
      expect(
        (await call(task, 'dismiss', { candidate_ids: [candidate.id], reason: 'Misunderstood intended behaviour' }))
          .isError,
      ).toBe(true);
      await call(task, 'reroute_to_friction', { candidate_id: candidate.id, ...confusion });
      const observations = await workspace.readFriction();
      const input = { ...theme, observation_ids: observations.map((o) => o.id) };
      expect(text(await call(task, 'triage_friction_theme', input))).toBe('filed');
    },
  });
  expect(result.problems).toEqual([]);
  expect((await candidates(result.ids)).map((c) => c.blocking)).toEqual([false]);
  expect((await workspace.readTriage()).fingerprints).toEqual({});
  const [issue] = await workspace.listIssues();
  expect(issue).toMatchObject({ kind: 'friction', severity: 'minor', themeId: 'opening', occurrences: 2 });
  expect(issue!.screenshots).toHaveLength(2);
  const fixer = await workspace.startSession('fixer');
  const run = vi.fn();
  expect(
    await runFixer(
      new AgentSession(root, config, new Vars(), fixer.id, 'fixer'),
      { label: 'never', run },
      { issueIds: [issue!.id] },
    ),
  ).toEqual([]);
  expect(run).not.toHaveBeenCalled();
  expect(await github.publish()).toMatchObject([{ kind: 'issue' }]);
  expect(github.issues[0]?.labels).toEqual([...config.agents.github.labels, 'friction']);
  expect(github.issues[0]?.body).toContain(confusion.consequence);
  expect(reproRoutine(github.issues[0]!.body)).toBeUndefined();
  const checkResult = claimCheckRun(
    [
      {
        claim: {
          id: issue!.id,
          text: issue!.title,
          platform: 'web',
          source: { kind: 'issue', number: 1 },
          testable: true,
        },
        evidence: 'explored',
        verdict: 'not-proven',
        reason: issue!.judgement.reason,
        again: { ok: true, shots: issue!.screenshots! },
      },
    ],
    'abc',
  );
  expect(checkResult.conclusion).toBe('neutral');
  await github.close(1);
  expect((await workspace.readFrictionThemes()).themes.opening?.status).toBe('not_planned');
  const later = await cycle({
    force: true,
    mode: 'rotate',
    explore: async (task) => {
      await call(task, 'report_friction', confusion);
      await call(task, 'finish_task', report);
    },
    judge: async (task, ids) => {
      await check(task, ids[0]!);
      const observation = (await workspace.readFriction(ids[0]!))[0]!;
      expect(text(await call(task, 'triage_friction_theme', { ...theme, observation_ids: [observation.id] }))).toBe(
        'not_planned',
      );
    },
  });
  expect(later.problems).toEqual([]);
  expect((await workspace.readFrictionThemes()).themes.opening?.observationIds).toHaveLength(3);
  expect(await github.publish()).toEqual([]);
  expect(github.issues).toHaveLength(1);
  expect((await workspace.readMemory()).lessons).toEqual([]);
  expect((await workspace.readTriage()).fingerprints).toEqual({});
});

it('watches repeat attempts from one night, excludes quarantined observations and files on a second night', async () => {
  const observe: Script = async (task) => {
    await call(task, 'report_friction', confusion);
    await call(task, 'report_friction', confusion);
    await call(task, 'finish_task', report);
  };
  const observeNight = async (night: string, expected: string) =>
    cycle({
      night,
      mode: 'rotate',
      force: true,
      explore: observe,
      judge: async (task, ids) => {
        await check(task, ids[0]!);
        const observation_ids = (await workspace.readFriction(ids[0]!)).map((o) => o.id);
        const input = { ...theme, observation_ids };
        expect(text(await call(task, 'triage_friction_theme', input))).toContain(expected);
      },
    });
  const first = await observeNight('one', 'watch');
  expect(first.problems).toEqual([]);
  expect((await workspace.listSessions()).find((s) => s.role === 'judge')?.summary).toContain(theme.title);
  await workspace.setPatrol({ personaCursor: 0 });
  const second = await observeNight('one', 'watch');
  expect(second.problems).toEqual([]);
  expect(await workspace.listIssues()).toEqual([]);
  await workspace.updateSession(second.ids[0]!, { eligibility: 'quarantined' });
  await workspace.setPatrol({ personaCursor: 0 });
  const third = await observeNight('two', 'filed');
  expect(third.problems).toEqual([]);
  expect(await workspace.listIssues()).toMatchObject([{ occurrences: 4 }]);
});
it('limits bug and malfunction dismissals to one persona and refuses low confidence or misunderstanding', async () => {
  const first = await cycle({
    explore: async (task, ids) => {
      await reportBug(task, ids);
      await call(task, 'report_friction', confusion);
      await call(task, 'finish_task', report);
    },
    judge: async (task, ids) => {
      for (const id of ids) await check(task, id);
      const [a, b] = await candidates(ids);
      await call(task, 'dismiss', { candidate_ids: [a!.id], reason: 'Stale tool response' });
      expect(text(await call(task, 'list_candidates'))).toContain(b!.id);
      const obs = (await workspace.readFriction(ids[0]!))[0]!;
      const dismiss = {
        ...theme,
        decision: 'dismiss',
        malfunction: 'wrong_element',
        confidence: 0.95,
        reason: 'Agent clicked the wrong element',
        observation_ids: [obs.id],
      };
      for (const input of [
        { ...dismiss, confidence: 0.84 },
        { ...dismiss, reason: 'User misunderstood the intended behaviour' },
      ])
        expect((await call(task, 'triage_friction_theme', input)).isError).toBe(true);
      expect(text(await call(task, 'triage_friction_theme', dismiss))).toBe('dismissed');
    },
  });
  expect(first.problems).toEqual([]);
  expect((await workspace.readMemory()).lessons.map((l) => l.scope)).toEqual(['persona:Ada', 'persona:Ada']);
  const again = await cycle({
    force: true,
    explore: async (task, ids) => {
      await reportBug(task, ids);
      await call(task, 'finish_task', report);
    },
  });
  expect(again.problems).toEqual([]);
  expect((await candidates(again.ids)).map((c) => c.sessionId)).toEqual([again.ids[1]]);
});

it('rediscovers the same GitHub causes from a fresh checkout even in reverse order', async () => {
  const github = remote();
  const submit = async (keys: string[]) => {
    const result = await cycle({
      explore: reportBug,
      judge: async (task, ids) => {
        const found = await candidates(ids);
        for (const [index, key] of keys.entries()) expect((await file(task, found[index]!, key)).isError).toBeFalsy();
      },
    });
    expect(result.problems).toEqual([]);
    await github.publish();
  };
  await submit(['missing-data', 'broken-link']);
  const original = (await workspace.listIssues()).find((i) => i.causeKey === 'missing-data')!;
  await github.close(original.github!.number);
  // The second writer has the same persona definitions and no local run state.
  const previous = root;
  try {
    root = join(previous, 'other');
    workspace = new Workspace(root);
    await mkdir(join(root, '.bugpatrol', 'personas'), { recursive: true });
    for (const name of ['Ada.md', 'Bea.md'])
      await writeFile(
        join(root, '.bugpatrol', 'personas', name),
        await readFile(join(previous, '.bugpatrol', 'personas', name)),
      );
    await submit(['broken-link', 'missing-data']);
    expect(github.issues).toHaveLength(2);
    const issues = await workspace.listIssues();
    expect(issues.find((i) => i.causeKey === 'missing-data')).toMatchObject({
      status: 'dismissed',
      github: { number: original.github!.number },
    });
    expect(issues.find((i) => i.causeKey === 'broken-link')).toMatchObject({
      status: 'filed',
      markerKey: shortHash(`${original.fingerprint}:broken-link`),
    });
  } finally {
    root = previous;
  }
});

it('leaves an unchecked success claim partial even after a successful observation', async () => {
  const result = await cycle({
    mode: 'rotate',
    judge: async (task, [session_id]) => {
      await call(task, 'review_persona_session', { session_id });
    },
  });
  expect(result.problems).toEqual([expect.stringContaining('partial')]);
  expect((await workspace.readAgents()).patrol?.personaCommits).toEqual({});
  expect(await workspace.readSessionReport(result.ids[0]!)).toMatchObject({ outcome: 'goal_met' });
});

it('counts a diagnosed startup crash and presents it to the judge without a task report', async () => {
  const reviews: string[] = [];
  const result = await runPatrol({
    root,
    config: makeConfig('rotate'),
    once: true,
    createDriver: () => {
      const driver = new FakeDriver({ home: { elements: [] } });
      driver.connect = async () => {
        throw new AppStartupCrashError({ summary: 'Startup failed', excerpt: 'Render error' });
      };
      return driver;
    },
    createRuntime: () => ({
      label: 'judge',
      async run(task) {
        const record = (await workspace.listSessions()).find((s) => s.persona)!;
        reviews.push(text(await call(task, 'review_persona_session', { session_id: record.id })));
        return { stop: 'done', steps: 1, costUsd: 0 };
      },
    }),
  });
  expect(result.problems).toEqual([]);
  expect(reviews).toEqual([expect.stringContaining('Render error')]);
  expect(result.runs[0]?.sessions).toMatchObject([{ status: 'tested' }]);
});

it('reopens only the completed cause when the judge confirms a regression', async () => {
  const github = remote();
  const submit = async (key: string) =>
    cycle({
      mode: 'rotate',
      force: true,
      explore: reportBug,
      judge: async (task, ids) => {
        expect((await file(task, (await candidates(ids))[0]!, key)).isError).toBeFalsy();
      },
    });
  expect((await submit('missing-data')).problems).toEqual([]);
  await github.publish();
  await github.close(1, 'COMPLETED');
  expect((await submit('broken-link')).problems).toEqual([]);
  await github.publish();
  expect(github.issues).toHaveLength(2);
  expect((await workspace.listIssues()).find((i) => i.causeKey === 'missing-data')?.status).toBe('fixed');
  expect((await submit('missing-data')).problems).toEqual([]);
  expect(await github.publish()).toMatchObject([{ kind: 'issue', reason: 'reopened #1' }]);
  expect(github.issues).toHaveLength(2);
});
