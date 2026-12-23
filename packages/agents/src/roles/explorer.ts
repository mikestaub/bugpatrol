import { join, relative } from 'node:path';
import { ConfigError, type Endpoint, type Persona, paths, type SessionSummary } from '@bugpatrol/core';
import { ApiDriver, AppStartupCrashError } from '@bugpatrol/drivers';
import { withAppSession } from '../app-session.js';
import { rankForExplorer } from '../coverage.js';
import { noGuide, readGuide } from '../guide.js';
import { explorerPrompt, explorerSystem } from '../prompts.js';
import { AgentSession } from '../session.js';
import { BLOCKED, captureEvidence, explorerTools } from '../tools/explorer.js';
import type { RoleOutcome, Runtime, Tool, ToolResult } from '../types.js';
import { lessonsFor, Workspace } from '../workspace.js';
import { reflectOnSession } from './reflect.js';

/** How many endpoints an api explorer gets to test first in one run. */
const ENDPOINTS_PER_RUN = 10;

const STOP_REASONS: Record<RoleOutcome['stop'], string> = {
  done: 'finished',
  'max-steps': 'used all its steps',
  budget: 'reached its budget',
  timeout: 'reached its time limit',
  error: 'stopped on an error',
};

/** Whether Bugpatrol holds back requests of this app: read-only mode, or a driver that applies `app.connect.deny`. */
function guarded(session: AgentSession): boolean {
  return Boolean(session.config.app.readOnly || session.driver?.writes);
}

/**
 * The finish tool's text when the explorer wrote one. Otherwise a sentence
 * Bugpatrol writes itself: the model's last thought at a step limit is a note to
 * itself ("I'll open Settings next"), not a summary of the session.
 */
function sessionSummary(
  outcome: RoleOutcome,
  screens: number | undefined,
  candidates: number,
  session: AgentSession,
): string {
  // The counts come from the files, not from the model: its own count can be wrong. An API has no screens.
  const blocked = guarded(session) ? ` Bugpatrol blocked ${session.writesBlocked} request(s).` : '';
  const known = screens === undefined ? '' : `${screens} screen(s) known, `;
  const counts = `${known}${candidates} candidate(s) raised in ${outcome.steps} steps.${blocked}`;
  if (outcome.stop === 'done' && outcome.summary) return `${outcome.summary.trim()}\n${counts}`;
  if (outcome.stop === 'error') {
    const cause = (outcome.error ?? outcome.summary ?? '').trim().replace(/\s+/g, ' ');
    if (cause)
      return `The explorer stopped on an error: ${cause.slice(0, 300)}${cause.length > 300 ? '…' : ''}. ${counts}`;
  }
  return `The explorer ${STOP_REASONS[outcome.stop]}. ${counts}`;
}

/** Path segments that name no resource: a version, or the API itself. */
const GENERIC_SEGMENT = /^(?:api|v\d+(?:\.\d+)?|rest|public|internal)$/i;
const stem = (word: string) => word.toLowerCase().replace(/(?:ies|es|s)$/, '');

/**
 * The endpoints that a goal names, in the order of `endpoints`. A goal with
 * paths, such as `/v1/runs/*`, names the endpoints under them. A goal without
 * paths names the endpoints whose path has a word of the goal, such as "runs"
 * for "the run APIs".
 */
function goalEndpoints(goal: string, endpoints: Endpoint[]): Endpoint[] {
  const shape = (path: string) => path.replace(/\{[^}]*\}/g, '{}').replace(/\/+$/, '');
  const prefixes = [...goal.matchAll(/(?:\/[\w.{}~-]+)+/g)].map((match) => shape(match[0]));
  if (prefixes.length)
    return endpoints.filter((endpoint) => {
      const path = shape(endpoint.template);
      return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
    });
  const words = new Set((goal.match(/[a-z][a-z0-9]{2,}/gi) ?? []).map(stem));
  return endpoints.filter((endpoint) =>
    endpoint.template
      .split(/[/_-]/)
      .some(
        (segment) => segment && !segment.startsWith('{') && !GENERIC_SEGMENT.test(segment) && words.has(stem(segment)),
      ),
  );
}

/**
 * The goal's endpoints that got no request in the session, as a line of the
 * summary. A run that spent its steps elsewhere did not meet its goal, and the
 * summary must not read as a clean pass.
 */
function goalGap(session: AgentSession, api: ApiDriver, goal: Endpoint[]): string | undefined {
  const { contract } = api.policy;
  const reached = new Set(
    session.trail.flatMap((step) => (step.kind === 'request' ? [contract.match(step.method, step.url)?.key] : [])),
  );
  const missed = goal.filter((endpoint) => !reached.has(endpoint.key));
  if (!missed.length) return undefined;
  return `Goal not met: ${missed.length} of the ${goal.length} endpoint(s) that the goal names got no request: ${missed.map((endpoint) => endpoint.key).join(', ')}.`;
}

/**
 * Whether the session tested nothing: the explorer finished saying it could not test the app, or its model
 * failed before the first step (a rejected key or an exhausted budget answers every call the same way).
 */
export function wasBlocked(outcome: RoleOutcome): boolean {
  if (outcome.stop === 'error') return outcome.steps === 0;
  return outcome.stop === 'done' && (outcome.summary ?? '').startsWith(BLOCKED);
}

export function stopOnCancellation(session: AgentSession, tool: Tool): Tool {
  return {
    ...tool,
    async run(input) {
      const stopped = (): ToolResult => ({
        content: [
          { type: 'text', text: session.fatalInfrastructure ?? (session.crash ? 'App crashed' : 'Interrupted') },
        ],
        done: true,
      });
      if (session.crash || session.fatalInfrastructure || session.cancelled) return stopped();
      let result: ToolResult;
      try {
        result = await tool.run(input);
      } catch (error) {
        if (!session.crash && !session.fatalInfrastructure) throw error;
        return stopped();
      }
      return session.cancelled || session.crash || session.fatalInfrastructure ? { ...result, done: true } : result;
    },
  };
}

/**
 * Keep effects private through setup, exploration and disposal. A failed
 * connection still has a session, even though there was never a usable driver.
 */
export async function exploreApp(
  options: Parameters<typeof withAppSession>[0],
  record: SessionSummary,
  explore: (session: AgentSession) => Promise<void>,
): Promise<SessionSummary> {
  const { root, config, vars, emit } = options;
  let active: AgentSession | undefined;
  const makeSession = (driver?: AgentSession['driver']) =>
    new AgentSession(root, config, vars, record.id, 'explorer', driver, emit);
  try {
    const strategy = config.app.connect.cua?.environment;
    if (typeof strategy === 'object' && strategy.kind === 'lume-vm')
      await new Workspace(root, config.profile).updateSession(record.id, { guestNetwork: strategy.network });
    await withAppSession(
      {
        diagnosticsDir: join(paths.session(root, record.id, config.profile), 'logs'),
        ...options,
        onInterrupt: () => {
          if (active) active.cancelled = true;
          options.onInterrupt?.();
        },
      },
      async (driver) => {
        active = makeSession(driver);
        await withRecording(active, explore);
      },
    );
  } catch (error) {
    const session = active ?? makeSession();
    if (!active && error instanceof AppStartupCrashError) {
      await session.recordCrash(error.report, true);
      return session.finishExploration();
    }
    const result = await session.finishExploration(String(error));
    await session.idle();
    if (error instanceof ConfigError) throw error;
    return result;
  }
  if (!active) throw new Error('App session ended before exploration');
  return active.finishExploration();
}

/**
 * Keeps a video of the session when the team asks for one. A recording that
 * fails costs only the recording: the screenshots stay.
 */
async function withRecording(session: AgentSession, explore: (session: AgentSession) => Promise<void>): Promise<void> {
  if (!session.config.agents.explorer.record) return explore(session);
  const { driver, root } = session;
  const name = join(paths.session(root, session.sessionId, session.config.profile), 'recording');
  const failed = (error: unknown) =>
    session.emit({ kind: 'error', summary: `Could not record the session: ${String(error).split('\n')[0]}` });
  let recording = false;
  try {
    // A web recording keeps every frame in memory and an Android one stops after 3 minutes.
    if (session.config.app.platform !== 'desktop') throw new Error('Only desktop apps can record a session');
    if (!driver?.startRecording) throw new Error('This driver cannot record');
    await driver.startRecording();
    recording = true;
  } catch (error) {
    failed(error);
  }
  try {
    await explore(session);
  } finally {
    if (recording) {
      try {
        const file = await driver!.stopRecording!(name);
        session.emit({ kind: 'setup', summary: `Saved the session video to ${relative(root, file)}` });
      } catch (error) {
        failed(error);
      }
    }
  }
}

/** Runs the app-facing role with its shared QA instructions and current map. */
export async function runExplorer(
  session: AgentSession,
  runtime: Runtime,
  opts: { persona?: Persona; goal?: string; maxSteps?: number; deferEffects?: boolean } = {},
): Promise<RoleOutcome> {
  const config = session.config.agents.explorer;
  const { persona } = opts;
  session.workspace.persona = persona;
  if (persona) session.driver?.enableVisibleOnly?.();
  const maxSteps = persona
    ? Math.min(persona.maxSteps, opts.maxSteps ?? persona.maxSteps)
    : (opts.maxSteps ?? config.maxSteps);
  const current = await session.workspace.readSession(session.sessionId);
  await session.workspace.updateSession(session.sessionId, {
    ...(persona && { persona: persona.name, personaGoal: persona.goal, personaSuccess: persona.success }),
    night: current?.night ?? session.sessionId,
    eligibility: 'quarantined',
  });
  const map = await session.workspace.readAppMap();
  const routines = await session.workspace.listRoutines();
  const guide = await readGuide(session.root, session.config, persona?.experience);
  if (guide.text === undefined) session.emit({ kind: 'setup', summary: noGuide(session.root, guide) });
  const api = session.driver instanceof ApiDriver ? session.driver : undefined;
  const ranked = api
    ? rankForExplorer(await session.workspace.readCoverage(), api.policy, Infinity, {
        crossUser: api.credentialSets.includes('other'),
      })
    : undefined;
  // The goal names what this run is for, so its endpoints come before the coverage order.
  const goal =
    ranked && opts.goal
      ? goalEndpoints(
          opts.goal,
          ranked.map((item) => item.endpoint),
        )
      : [];
  const endpoints = ranked
    ? [
        ...goal.map((endpoint) => ({ endpoint, reason: 'named by the goal' })),
        ...ranked.filter((item) => !goal.includes(item.endpoint)),
      ].slice(0, Math.max(ENDPOINTS_PER_RUN, goal.length))
    : undefined;
  const task = {
    role: 'explorer' as const,
    sessionId: session.sessionId,
    system: explorerSystem(
      session.config.app.platform,
      guide.text ?? '',
      persona ? [] : lessonsFor(await session.workspace.readMemory(), 'explorer'),
      session.config.agents.checks,
      config.lens,
      session.driver?.platformNote?.(),
      persona,
    ),
    prompt: explorerPrompt({
      goal: persona?.goal ?? opts.goal,
      screens: map?.screens ?? [],
      routines,
      placeholders: session.vars.names(),
      maxSteps,
      endpoints: persona ? undefined : endpoints,
      lens: config.lens,
    }),
    tools: explorerTools(session).map((tool) => stopOnCancellation(session, tool)),
    maxSteps,
    persona: !!persona,
    budgetUsd: config.budgetUsd,
    timeoutMs: config.timeoutMs,
  };
  await session.activity('Exploring the app', 0, runtime.label);
  session.emit({ kind: 'session-start', summary: 'Explorer started' });
  try {
    const outcome = await runtime.run(task, session.emit);
    if (!session.crash && (outcome.stop === 'error' || outcome.stop === 'timeout' || wasBlocked(outcome))) {
      session.recordFatalInfrastructure(
        `Explorer did not finish (${outcome.stop}): ${outcome.error ?? outcome.summary ?? 'blocked'}`,
      );
    }
    if (persona && !session.crash && !session.cancelled && !session.fatalInfrastructure) {
      if (!api || !session.lastCapture) await session.capture(await session.observe(), 'final');
      await session.workspace.updateSession(session.sessionId, { finalEvidence: captureEvidence(session) });
    }
    const candidates = await session.workspace.readCandidates(session.sessionId);
    const screens = (await session.workspace.readAppMap())?.screens ?? [];
    session.reportBlockedWrites();
    outcome.summary = sessionSummary(outcome, api ? undefined : screens.length, candidates.length, session);
    const gap = api && goalGap(session, api, goal);
    if (gap) outcome.summary = `${outcome.summary}\n${gap}`;
    await session.workspace.updateSession(session.sessionId, {
      steps: outcome.steps,
      costUsd: outcome.costUsd,
      summary: outcome.summary,
      candidates: candidates.length,
      screensFound: screens.map((item) => item.id),
      ...(guarded(session) ? { writesBlocked: session.writesBlocked } : {}),
    });
    session.emit({ kind: 'session-end', summary: outcome.summary ?? `Explorer stopped: ${outcome.stop}` });
    await session.idle(outcome.costUsd);
    if (!persona && !session.fatalInfrastructure && !session.cancelled && session.observed && !session.crash) {
      const learned = await reflectOnSession(session.root, session.config, session.sessionId, {
        vars: session.vars,
        onLog: (message) => session.emit({ kind: 'error', summary: message }),
      });
      if (learned) session.emit({ kind: 'lesson', summary: `Saved ${learned} lesson(s) for the next sessions` });
    }
    if (!opts.deferEffects) await session.finishExploration();
    return outcome;
  } catch (error) {
    if (!opts.deferEffects) await session.finishExploration(String(error));
    await session.idle();
    throw error;
  }
}
