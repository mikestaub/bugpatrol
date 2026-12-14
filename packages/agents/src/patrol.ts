import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { sweepCases } from '@bugpatrol/contract';
import {
  type AgentsFile,
  agentFiles,
  type BugpatrolConfig,
  ConfigError,
  isSessionEligible,
  loadPersonas,
  type PatrolRun,
  type Persona,
} from '@bugpatrol/core';
import { ApiDriver, apiCredentials, type createDriver as makeDriver } from '@bugpatrol/drivers';

import { deployedCommit, externalBackend, probeDeploy } from './deploy.js';
import { type Gh, syncGitHub } from './github.js';
import { withSessionLogs } from './logs.js';
import { watchCi } from './roles/ci.js';
import { exploreApp, runExplorer } from './roles/explorer.js';
import { runJudge } from './roles/judge.js';
import { runPublisher } from './roles/publish.js';
import { recheckMerged, runFixCycle } from './roles/retest.js';
import { cleanWorktrees } from './roles/worktrees.js';
import { createRuntime } from './runtime/index.js';
import { AgentSession } from './session.js';
import { pullState, pushState, stateBranch } from './state-branch.js';
import { runSweep } from './sweep.js';
import { pendingCandidates } from './tools/judge.js';
import type { RoleOutcome } from './types.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd })).stdout.trim();
}

/**
 * True when the source repo has uncommitted changes to tracked files. The
 * routines and the app maps of every profile do not count: the patrol writes them itself and
 * leaves them for the user to commit (ADR 0006).
 */
async function dirty(root: string, source: string): Promise<boolean> {
  const own = agentFiles(root)
    .map((path) => relative(source, path))
    .filter((path) => !path.startsWith('..'));
  const exclude = own.map((path) => `:(exclude)${path}`);
  return Boolean(await git(source, 'status', '--porcelain', '--untracked-files=no', '--', '.', ...exclude));
}

/**
 * Check out the latest `patrol.pull` commit in the source repository, so each
 * cycle tests the latest code. A detached HEAD works in a linked worktree, where
 * another worktree can hold the branch. A failure keeps the current checkout.
 */
export async function pullSource(
  root: string,
  config: BugpatrolConfig,
  onLog?: (message: string) => void,
): Promise<boolean> {
  const target = config.agents.patrol.pull;
  if (!target) return false;
  const slash = target.indexOf('/');
  const remote = target.slice(0, slash);
  const branch = target.slice(slash + 1);
  const source = resolve(root, config.app.source);
  try {
    if (await dirty(root, source)) {
      onLog?.(`Did not pull ${target}: the source repository has uncommitted changes.`);
      return false;
    }
    await git(source, 'fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`);
    const from = await checkoutOf(source);
    await git(source, 'checkout', '-q', '--detach', `${remote}/${branch}`);
    const at = await git(source, 'rev-parse', '--short', 'HEAD');
    onLog?.(
      from?.branch
        ? `Pulled ${target} at ${at}, a detached HEAD: the checkout was on branch ${from.branch}.`
        : `Pulled ${target} at ${at}.`,
    );
    return true;
  } catch (error) {
    const reason = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
    onLog?.(`Did not pull ${target}: ${reason}. The cycle uses the current checkout.`);
    return false;
  }
}

/** Where a checkout is: its commit, and its branch unless HEAD is detached. */
type Checkout = { commit: string; branch?: string };

async function checkoutOf(source: string): Promise<Checkout | undefined> {
  try {
    const commit = await git(source, 'rev-parse', 'HEAD');
    const branch = await git(source, 'symbolic-ref', '--short', '-q', 'HEAD').catch(() => '');
    return { commit, ...(branch && { branch }) };
  } catch {
    return undefined;
  }
}

const describeCheckout = (at: Checkout) => (at.branch ? `branch ${at.branch}` : `commit ${at.commit.slice(0, 7)}`);

/**
 * Puts the source checkout back where it was when the patrol started, after
 * pullSource moved it, so a one-off cycle in the checkout where someone works
 * does not leave their branch behind a detached HEAD. A checkout that git
 * refuses, for example over a local change, stays as it is, and the log says
 * how to go back.
 */
async function restoreSource(source: string, from: Checkout, onLog?: (message: string) => void): Promise<void> {
  const now = await checkoutOf(source);
  if (!now || (now.commit === from.commit && now.branch === from.branch)) return;
  const tested = now.commit.slice(0, 7);
  try {
    await git(source, 'checkout', '-q', ...(from.branch ? [from.branch] : ['--detach', from.commit]));
    onLog?.(`Put the checkout back on ${describeCheckout(from)}. The cycle tested ${tested}.`);
  } catch (error) {
    const reason = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
    onLog?.(
      `Left HEAD detached at ${tested}; it was on ${describeCheckout(from)}. Run \`git checkout ${from.branch ?? from.commit}\` in ${source} to go back. Git said: ${reason}`,
    );
  }
}

/** The HEAD commit of the source repository, or undefined when it has uncommitted changes. */
export async function sourceCommit(root: string, config: BugpatrolConfig): Promise<string | undefined> {
  const source = resolve(root, config.app.source);
  try {
    if (await dirty(root, source)) return undefined;
    return await git(source, 'rev-parse', 'HEAD');
  } catch {
    return undefined;
  }
}

/**
 * The revision that a session outside a patrol tests: the source commit, or
 * the commit that an external backend's version endpoint reports. Undefined
 * when it is not known now (a dirty source, a deploy in progress). Null when
 * no revision can be read here: an external backend with no
 * `app.connect.version`, or one whose URL `vars` cannot resolve. With no
 * `vars` (as in `judge`), no setup ran, so a name that setup captures has no
 * value, even when the host environment sets the same name.
 */
export async function sessionRevision(
  root: string,
  config: BugpatrolConfig,
  vars = new Vars(config.app.secrets, withoutSetupCaptures(config)),
): Promise<string | null | undefined> {
  if (!externalBackend(config.app)) return sourceCommit(root, config);
  const { version, url = config.run?.url } = config.app.connect;
  if (!version || !url) return null;
  let resolved: string;
  try {
    resolved = vars.resolveStrict(url);
  } catch {
    // The same rule the driver connects by: a value that is neither in `vars` nor in the host environment.
    return null;
  }
  const deploy = await deployedCommit(resolved, version);
  return 'commit' in deploy ? deploy.commit : undefined;
}

/** The host environment without the names that setup captures, which a run with setup takes from setup instead. */
function withoutSetupCaptures(config: BugpatrolConfig): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const command of config.app.setup)
    if ('run' in command) for (const name of Object.keys(command.capture)) delete env[name];
  return env;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pid of a patrol that another live process runs. One machine runs one app at a time. */
export function activePatrolPid(patrol: AgentsFile['patrol']): number | undefined {
  return patrol?.state === 'running' && patrol.pid && patrol.pid !== process.pid && alive(patrol.pid)
    ? patrol.pid
    : undefined;
}

function wait(minutes: number): Promise<void> {
  return new Promise<void>((done) => {
    const finish = () => {
      clearTimeout(timer);
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      done();
    };
    const timer = setTimeout(finish, minutes * 60_000);
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });
}

export type PatrolOptions = {
  root: string;
  config: BugpatrolConfig;
  once?: boolean;
  /** Retries can share a logical night while keeping separate attempts. */
  night?: string;
  /** Run the first cycle also when the commit did not change. */
  force?: boolean;
  onLog?: (message: string) => void;
  gh?: Gh;
  createDriver?: typeof makeDriver;
  createRuntime?: typeof createRuntime;
};

export type PatrolResult = {
  /** What went wrong in the cycles, for example a failed setup or a retest error. */
  problems: string[];
  runs: PatrolRun[];
};

/**
 * Every cycle owns app setup, driver connection, roles, and teardown. A cycle
 * that fails does not stop a patrol: the error goes in `problems`, and the
 * next cycle tries again.
 */
/** An error or a timeout is a failed cycle, so the next cycle tests the commit again. A full step count is a normal end. */
function unfinished(role: string, outcome: RoleOutcome): void {
  if (outcome.stop === 'error' || outcome.stop === 'timeout') {
    throw new Error(`${role} did not finish (${outcome.stop}): ${outcome.error ?? outcome.summary ?? 'no result'}`);
  }
}

export async function runPatrol(options: PatrolOptions): Promise<PatrolResult> {
  const problems: string[] = [];
  const runs: PatrolRun[] = [];
  const { root, config } = options;
  const workspace = new Workspace(root, config.profile);
  const previous = (await workspace.readAgents()).patrol;
  // A cron job can start a patrol while the last one still runs.
  const running = activePatrolPid(previous);
  if (running) {
    options.onLog?.(`A patrol already runs (pid ${running}): did not start another.`);
    if (options.once) problems.push('No sessions tested: another patrol is running');
    return { problems, runs };
  }
  const runtime = options.createRuntime ?? createRuntime;
  let interrupted = false;
  let activeSession: AgentSession | undefined;
  const onSignal = () => {
    interrupted = true;
    if (activeSession) {
      activeSession.cancelled = true;
    }
  };
  const idle = () =>
    workspace.setPatrol({
      state: 'stopped',
      nextAt: new Date(Date.now() + config.agents.patrol.intervalMinutes * 60_000).toISOString(),
    });
  // The commit of the last full cycle, also from an earlier run, so a cron job
  // with --once tests only new commits. --force tests the first cycle anyway.
  let tested = options.force ? undefined : previous?.commit;
  const shared = config.agents.patrol.state === 'branch';
  const source = resolve(root, config.app.source);
  const startedAt = config.agents.patrol.pull ? await checkoutOf(source) : undefined;
  const branch = stateBranch(config.profile);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    for (let cycle = 1; !interrupted; cycle++) {
      if (config.agents.patrol.cycles && cycle > config.agents.patrol.cycles) {
        break;
      }
      if (cycle > 1) {
        await wait(config.agents.patrol.intervalMinutes);
        if (interrupted) break;
      }
      const firstProblem = problems.length;
      const id = randomUUID();
      const strategy = config.app.connect.cua?.environment;
      const run: PatrolRun = {
        ...(typeof strategy === 'object' && strategy.kind === 'lume-vm' && { guestNetwork: strategy.network }),
        id,
        night: options.night ?? id,
        startedAt: new Date().toISOString(),
        sessions: [],
        delivery: [],
        problems: [],
      };
      runs.push(run);
      const failedDelivery = (operation: 'sync' | 'publish', reason: string) => {
        run.delivery.push({ operation, status: 'failed', reason });
        problems.push(`Cycle ${cycle}: ${operation} failed: ${reason}`);
      };
      const sync = async () => {
        try {
          const result = await syncGitHub(root, config, { gh: options.gh, onLog: options.onLog });
          if (result.failure) failedDelivery('sync', result.failure);
          else run.delivery.push({ operation: 'sync', status: 'synced' });
        } catch (error) {
          failedDelivery('sync', String(error));
        }
      };
      await workspace.setPatrol({ state: 'running', cycle, startedAt: new Date().toISOString() });
      await pullSource(root, config, options.onLog);
      if (shared) {
        try {
          const { changed } = await pullState(root, branch, config.profile);
          options.onLog?.(`Pulled the state from ${branch}: ${changed} file(s) changed.`);
          // Another writer may have tested a newer commit. --force still tests the first cycle.
          if (!(options.force && cycle === 1)) tested = (await workspace.readAgents()).patrol?.commit ?? tested;
        } catch (error) {
          problems.push(`Cycle ${cycle}: did not pull the state: ${String(error)}`);
          options.onLog?.(problems.at(-1)!);
        }
      }
      if (config.agents.github.enabled) await sync();
      await cleanWorktrees(root, config, { onLog: options.onLog });
      // An external backend changes only with a deploy, so its trigger is the
      // deployed commit, not the source commit (T5). Without a version
      // endpoint, each cycle of the schedule explores.
      const external = externalBackend(config.app);
      const deploy = external ? await probeDeploy(root, config) : undefined;
      const commit = external
        ? deploy && 'commit' in deploy
          ? deploy.commit
          : undefined
        : await sourceCommit(root, config);
      // An old commit needs no new explore or judge. The work that is not done
      // yet (fixes, retests, publish, CI) still runs, so it never waits for a merge.
      const scheduling = config.agents.explorer.personas;
      const personas = scheduling ? await loadPersonas(root) : [];
      if (scheduling && !personas.length) throw new ConfigError('Add a persona in .bugpatrol/personas/*.md');
      const patrol = (await workspace.readAgents()).patrol;
      const personaCommits = new Map(Object.entries(patrol?.personaCommits ?? {}));
      const cursor = (patrol?.personaCursor ?? 0) % (personas.length || 1);
      const due = (persona: Persona) =>
        (options.force && cycle === 1) || !commit || personaCommits.get(persona.name) !== commit;
      const scheduled =
        scheduling?.mode === 'rotate'
          ? [...personas.slice(cursor), ...personas.slice(0, cursor)].filter(due).slice(0, 1)
          : personas.some(due)
            ? personas
            : [];
      const fresh =
        !(deploy && 'pending' in deploy) && (scheduling ? scheduled.length > 0 : !commit || commit !== tested);
      if (deploy && 'pending' in deploy) {
        options.onLog?.(
          `The deploy is not settled (${deploy.pending}): skipped explore and judge. ` +
            'The pending fixes, retests, publish, and CI checks still run.',
        );
      } else if (!fresh) {
        options.onLog?.(
          `No new ${external ? 'deploy' : 'commit'} since the last cycle (${commit!.slice(0, 7)}): skipped explore and judge. ` +
            'The pending fixes, retests, publish, and CI checks still run.',
        );
      }
      run.revision = commit;
      const before = problems.length;
      if (fresh) {
        for (const role of ['explorer', 'judge', 'fixer'] as const) {
          if (!config.agents[role].enabled) {
            await workspace.setAgentStatus(role, { state: 'off' });
          }
        }
        try {
          if (config.agents.explorer.enabled) {
            const eligible: string[] = [];
            let vars = new Vars(config.app.secrets);
            for (const persona of scheduling ? scheduled : [undefined]) {
              if (interrupted) break;
              vars = new Vars(config.app.secrets);
              const record = await workspace.startSession('explorer', commit, run.night);
              if (persona)
                await workspace.updateSession(record.id, {
                  persona: persona.name,
                  personaGoal: persona.goal,
                  personaSuccess: persona.success,
                });
              const planned: PatrolRun['sessions'][number] = {
                id: record.id,
                status: 'not tested',
                reason: 'Interrupted before completion',
              };
              run.sessions.push(planned);
              await workspace.saveRun(run);
              const result = await exploreApp(
                { root, config, vars, emit: options.onLog, createDriver: options.createDriver },
                record,
                async (session) => {
                  activeSession = session;
                  session.workspace.persona = persona;
                  const driver = session.driver;
                  await withSessionLogs(
                    { config, root, vars, onLog: options.onLog, workspace, session: record },
                    async () => {
                      if (!persona && !interrupted && driver instanceof ApiDriver) {
                        const sweep = await runSweep(
                          session,
                          sweepCases(driver.policy.contract, {
                            credentials: apiCredentials(config.app.connect, (value) => value),
                          }),
                          config.agents.sweep,
                        );
                        options.onLog?.(
                          `Sweep: ${sweep.requests} request(s), ${sweep.findings.length} finding(s), ${sweep.remaining} case(s) left for the next cycle.`,
                        );
                      }
                      if (!interrupted)
                        await runExplorer(session, runtime(config.agents.explorer.use), {
                          deferEffects: true,
                          persona,
                        });
                      else session.cancelled = true;
                    },
                  );
                },
              );
              activeSession = undefined;
              planned.status = result.outcomeStatus!;
              planned.reason = result.outcomeReason!;
              await workspace.saveRun(run);
              if (isSessionEligible(result)) eligible.push(result.id);
            }
            if (config.agents.judge.enabled && eligible.length && !interrupted) {
              const record = await workspace.startSession('judge');
              const session = new AgentSession(root, config, vars, record.id, 'judge', undefined, options.onLog);
              activeSession = session;
              // The judge reads every finding that waits, also from an earlier
              // session (a sweep alone, a cycle that stopped), not only this one,
              // when that session tested this revision: a finding recorded at
              // another one may be fixed in this one.
              const earlier: string[] = [];
              const stale: { id: string; candidates: number }[] = [];
              for (const earlierSession of await workspace.listSessions(Infinity)) {
                const { id, revision } = earlierSession;
                if (eligible.includes(id) || !isSessionEligible(earlierSession)) continue;
                const waiting = (await pendingCandidates(session, [id])).length;
                if (!waiting) continue;
                // Two unknown revisions are not one revision: a dirty or untracked source has none.
                if (commit && revision === commit) earlier.push(id);
                else stale.push({ id, candidates: waiting });
              }
              if (stale.length)
                options.onLog?.(
                  `Did not judge ${stale.reduce((sum, item) => sum + item.candidates, 0)} candidate(s) of ` +
                    `${stale.length} earlier session(s) recorded at another revision than ${commit?.slice(0, 7) ?? 'this unknown one'}: ` +
                    `${stale.map((item) => item.id).join(', ')}. Judge one with \`bugpatrol judge --session <id>\`.`,
                );
              unfinished(
                'Judge',
                await runJudge(session, runtime(config.agents.judge.use), { sessionIds: [...eligible, ...earlier] }),
              );
            }
          }
        } catch (error) {
          activeSession = undefined;
          if (error instanceof ConfigError) throw error;
          const problem = `Cycle ${cycle}: ${String(error)}`;
          problems.push(problem);
          options.onLog?.(problem);
        }
        for (const planned of run.sessions) {
          const result = await workspace.readSession(planned.id);
          planned.status = result?.outcomeStatus ?? planned.status;
          planned.reason = result?.outcomeReason ?? planned.reason;
          if (planned.status !== 'tested') {
            problems.push(`Cycle ${cycle}: explorer ${planned.id} ${planned.status}: ${planned.reason}`);
            options.onLog?.(problems.at(-1)!);
          } else if (result?.persona && commit) {
            personaCommits.set(result.persona, commit);
          }
        }
        if (scheduling && run.sessions.length) {
          const next = (personas.indexOf(scheduled[0]!) + 1) % personas.length;
          await workspace.setPatrol({
            personaCommits: Object.fromEntries(personaCommits),
            ...(scheduling.mode === 'rotate' && { personaCursor: next }),
          });
        }
      }
      if (options.once && !run.sessions.length)
        problems.push(
          `Cycle ${cycle}: No sessions tested (${fresh ? 'explorer disabled' : deploy && 'pending' in deploy ? deploy.pending : 'unchanged revision'})`,
        );
      if (!interrupted && config.agents.explorer.enabled && config.agents.judge.enabled) {
        await recheckMerged(root, config, {
          createDriver: options.createDriver,
          createRuntime: options.createRuntime,
          onLog: options.onLog,
          onSession: (session) => {
            activeSession = session;
          },
          isInterrupted: () => interrupted,
        });
      }
      const fixes = interrupted
        ? []
        : await runFixCycle(root, config, {
            createDriver: options.createDriver,
            createRuntime: options.createRuntime,
            onLog: options.onLog,
            onSession: (session) => {
              activeSession = session;
            },
            isInterrupted: () => interrupted,
          });
      for (const fix of fixes) {
        const last = fix.retests?.at(-1);
        if (last?.outcome === 'error')
          problems.push(`Cycle ${cycle}: the retest of ${fix.issueId} failed: ${last.reason}`);
      }
      // Only a failed test run tests the commit again. A red CI check is the PR's problem, not the cycle's.
      const cycleFailed = problems.length > before || !run.sessions.length;
      if (!interrupted && config.agents.github.enabled) {
        const outcomes = await runPublisher(root, config, {
          gh: options.gh,
          createRuntime: options.createRuntime,
          onLog: options.onLog,
          onSession: (session) => {
            activeSession = session;
          },
        }).catch((error: unknown) => {
          failedDelivery('publish', String(error));
          return [];
        });
        for (const item of outcomes) {
          const operation = 'publish';
          const issueId = item.issueId;
          if (item.kind === 'issue' || item.kind === 'pr') {
            run.delivery.push({ operation, issueId, status: 'published' });
            continue;
          }
          run.delivery.push({
            operation,
            issueId,
            status: item.kind === 'unpublished' ? 'failed' : item.kind,
            reason: item.reason ?? 'No reason given',
          });
          if (item.kind === 'skipped') continue;
          problems.push(`Cycle ${cycle}: ${item.issueId} was not published: ${item.reason}`);
          options.onLog?.(problems.at(-1)!);
        }
      }
      if (!interrupted && config.agents.github.enabled && config.agents.github.pullRequests !== 'off') {
        const ci = await watchCi(root, config, {
          gh: options.gh,
          createRuntime: options.createRuntime,
          onLog: options.onLog,
          wait: true,
        });
        problems.push(...ci.problems.map((problem) => `Cycle ${cycle}: ${problem}`));
      }
      if (!interrupted && config.agents.github.enabled) await sync();
      // A cycle with a problem tests the commit again next time.
      if (!interrupted && fresh && commit && !cycleFailed) {
        tested = commit;
        await workspace.setPatrol({ commit });
      }
      if (shared) {
        try {
          const { commit: pushed } = await pushState(root, branch, config.profile);
          options.onLog?.(
            pushed ? `Pushed the state to ${branch} at ${pushed.slice(0, 7)}.` : 'The shared state did not change.',
          );
        } catch (error) {
          problems.push(`Cycle ${cycle}: did not push the state: ${String(error)}`);
          options.onLog?.(problems.at(-1)!);
        }
      }
      if (interrupted && problems.length === firstProblem) problems.push(`Cycle ${cycle}: Patrol interrupted`);
      run.problems = problems.slice(firstProblem);
      await workspace.saveRun(run);
      await idle();
      if (options.once || interrupted) {
        break;
      }
    }
  } finally {
    if (startedAt) await restoreSource(source, startedAt, options.onLog);
    // No cycle follows, so the dashboard must not show a next patrol.
    await workspace.setPatrol({ state: 'stopped', nextAt: undefined });
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  return { problems, runs };
}
