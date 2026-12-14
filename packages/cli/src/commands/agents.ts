import { randomUUID } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AgentSession,
  applyRetest,
  attachExternalFix,
  bugMisses,
  createRuntime,
  detectCapabilities,
  type ExternalFixTarget,
  exploreApp,
  pendingCandidates,
  replayRoutine,
  retestFix,
  reviewPullRequest,
  runExplorer,
  runFixCycle,
  runJudge,
  runPatrol,
  runPublisher,
  runtimeProblem,
  sessionRevision,
  syncGitHub,
  Vars,
  Workspace,
  watchCi,
  withAppSession,
  withSessionLogs,
} from '@bugpatrol/agents';
import {
  type AgentRole,
  type BugpatrolConfig,
  BugpatrolError,
  ConfigError,
  ExitCode,
  formatUsage,
  InfrastructureError,
  isSessionEligible,
} from '@bugpatrol/core';

import { exitCodeForReview } from './run.js';

type AgentFlags = Record<string, string | string[] | boolean | number>;

/** One line for each model that the session used, with its tokens. */
async function logUsage(workspace: Workspace, sessionId: string, log: (line: string) => void): Promise<void> {
  const session = (await workspace.listSessions(Infinity)).find((item) => item.id === sessionId);
  const byModel = Object.entries(session?.tokensByModel ?? {});
  if (!byModel.length) {
    log('Tokens: the runtime reported no token usage.');
    return;
  }
  for (const [model, usage] of byModel) log(`Tokens: ${model}: ${formatUsage(usage)}`);
}

/** Rejects ambiguous agent flags before an app or agent runtime starts. */
export function parseAgentFlags(command: string, args: string[]): AgentFlags {
  const flags: AgentFlags = {};
  // A number, or the URL of the pull request.
  const prNumber = (value: string | undefined) => Number(/^(?:.*\/pull\/)?(\d+)\/?$/.exec(value ?? '')?.[1]);
  if (command === 'replay') {
    if (args.length !== 1 || args[0]?.startsWith('-')) {
      throw new ConfigError('replay takes one routine id, and no flags');
    }
    return { id: args[0]! };
  }
  if (command === 'review') {
    const [target, ...rest] = args;
    const number = prNumber(target);
    if (!Number.isInteger(number) || number < 1) {
      throw new ConfigError('review needs a pull request number or URL');
    }
    flags.pr = number;
    args = rest;
  }
  const values: Record<string, string[]> = {
    explore: ['--goal', '--steps'],
    review: ['--steps'],
    judge: ['--session'],
    fix: ['--issue'],
    retest: ['--issue', '--worktree', '--branch', '--pr', '--summary'],
    publish: ['--issue'],
    ci: ['--issue'],
    patrol: ['--state'],
  };
  if (!values[command]) throw new ConfigError(`Unknown agent command ${command}`);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (command === 'patrol' && (flag === '--once' || flag === '--force')) {
      flags[flag.slice(2)] = true;
      continue;
    }
    if (command === 'ci' && flag === '--wait') {
      flags.wait = true;
      continue;
    }
    if ((command === 'publish' || command === 'review') && flag === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (command === 'retest' && flag === '--allow-fork') {
      flags.allowFork = true;
      continue;
    }
    if (command === 'review' && (flag === '--force' || flag === '--allow-fork' || flag === '--claims')) {
      flags[{ '--force': 'force', '--allow-fork': 'allowFork', '--claims': 'claims' }[flag]] = true;
      continue;
    }
    if (!values[command]!.includes(flag)) {
      throw new ConfigError(`Unknown flag for ${command}: ${flag}`);
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) {
      throw new ConfigError(`${flag} needs a value`);
    }
    if (flag === '--session' || flag === '--issue') {
      const key = flag.slice(2);
      const ids = [value];
      while (args[index + 1] && !args[index + 1]!.startsWith('--')) {
        ids.push(args[++index]!);
      }
      flags[key] = [...((flags[key] as string[]) ?? []), ...ids];
    } else if (flag === '--pr') {
      const number = prNumber(value);
      if (!Number.isInteger(number) || number < 1) {
        throw new ConfigError('--pr needs a pull request number or URL');
      }
      flags.pr = number;
    } else if (flag === '--state') {
      if (value !== 'local' && value !== 'branch') throw new ConfigError('--state needs local or branch');
      flags.state = value;
    } else if (flag === '--worktree' || flag === '--branch' || flag === '--summary') {
      flags[flag.slice(2)] = value;
    } else if (flag === '--steps') {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1) {
        throw new ConfigError('--steps needs a positive integer');
      }
      flags.steps = number;
    } else {
      flags.goal = value;
    }
  }
  if (command === 'retest' && ['worktree', 'branch', 'pr'].filter((key) => key in flags).length > 1) {
    throw new ConfigError('retest takes one of --worktree, --branch, or --pr');
  }
  if (
    command === 'retest' &&
    (flags.summary || flags.allowFork) &&
    !('pr' in flags || 'branch' in flags || 'worktree' in flags)
  ) {
    throw new ConfigError('--summary and --allow-fork need --worktree, --branch, or --pr');
  }
  return flags;
}

/** The roles each command runs. A retest runs the explorer and the judge. */
function rolesFor(command: string, config: BugpatrolConfig): AgentRole[] {
  switch (command) {
    case 'explore':
      return ['explorer'];
    case 'judge':
    case 'publish':
      return ['judge'];
    case 'ci':
      return ['fixer'];
    case 'retest':
    case 'review':
      return ['explorer', 'judge'];
    case 'fix':
      return ['fixer', 'explorer', 'judge'];
    case 'patrol':
      return (['explorer', 'judge', 'fixer'] as const).filter(
        (role) => config.agents[role].enabled || (role === 'judge' && config.agents.github.enabled),
      );
    default:
      return [];
  }
}

/** Every role needs an LLM: stop before the app starts when one cannot reach it. */
export function preflight(command: string, config: BugpatrolConfig, env: NodeJS.ProcessEnv = process.env): void {
  const problems = rolesFor(command, config)
    .map((role) => runtimeProblem(role, config.agents[role].use, env))
    .filter((problem): problem is string => Boolean(problem));
  if (problems.length) {
    const Failure = command === 'explore' || command === 'patrol' ? InfrastructureError : ConfigError;
    throw new Failure(problems.join('\n'));
  }
}

/** Owns lifecycle cleanup for a single agent command, including interrupted runs. */
export async function runAgentCommand(
  command: string,
  args: string[],
  root: string,
  config: BugpatrolConfig,
  log: (message: string) => void,
  configFile?: string,
): Promise<void> {
  const flags = parseAgentFlags(command, args);
  if (['explore', 'patrol', 'replay'].includes(command)) {
    const { platform } = config.app;
    const missing = (await detectCapabilities(config, [platform], root))[platform];
    if (missing) throw new InfrastructureError(missing);
  }
  preflight(command, config);
  const workspace = new Workspace(root, config.profile);
  if (command === 'patrol') {
    const state = flags.state as 'local' | 'branch' | undefined;
    const { problems } = await runPatrol({
      root,
      config: state ? { ...config, agents: { ...config.agents, patrol: { ...config.agents.patrol, state } } } : config,
      once: Boolean(flags.once),
      force: Boolean(flags.force),
      onLog: log,
    });
    if (problems.length) {
      log(
        `The patrol had ${problems.length} problem(s):\n${problems.map((problem) => `- ${problem.split('\n')[0]}`).join('\n')}`,
      );
      process.exitCode = ExitCode.Infrastructure;
    }
    return;
  }
  if (command === 'ci') {
    if (!config.agents.github.enabled) {
      throw new ConfigError('GitHub is off. Set agents.github.enabled: true in .bugpatrol/bugpatrol.yml.');
    }
    const { problems } = await watchCi(root, config, {
      onLog: log,
      wait: Boolean(flags.wait),
      issueIds: flags.issue as string[] | undefined,
    });
    const fixes = (await workspace.listFixes()).filter(
      (fix) => fix.pr && fix.ci && (!flags.issue || (flags.issue as string[]).includes(fix.issueId)),
    );
    if (!fixes.length) log('No open Bugpatrol PR has CI checks yet.');
    for (const fix of fixes) log(`  PR #${fix.pr!.number}  ${fix.ci!.state.padEnd(8)} ${fix.issueId}  ${fix.pr!.url}`);
    if (problems.length) process.exitCode = 1;
    return;
  }
  if (command === 'publish') {
    if (!flags.dryRun && !config.agents.github.enabled) {
      throw new ConfigError(
        'GitHub is off. Set agents.github.enabled: true in .bugpatrol/bugpatrol.yml, ' +
          'or run `bugpatrol publish --dry-run` to write the reports to .bugpatrol/runs/publish/ only.',
      );
    }
    const outcomes = await runPublisher(root, config, {
      onLog: log,
      issueIds: flags.issue as string[] | undefined,
      dryRun: Boolean(flags.dryRun),
    });
    if (!flags.dryRun && (await syncGitHub(root, config, { onLog: log })).failure)
      process.exitCode = ExitCode.Infrastructure;
    if (!outcomes.length) {
      log(
        `Nothing to publish. Bugpatrol opens a PR for each fix that has no PR yet, and a GitHub issue for each open ` +
          `issue at ${config.agents.github.issueMinSeverity} or worse that has no fix and no GitHub issue.`,
      );
      return;
    }
    for (const item of outcomes) {
      const kind =
        item.kind === 'pr'
          ? flags.dryRun
            ? 'PR draft'
            : 'PR'
          : item.kind === 'issue'
            ? flags.dryRun
              ? 'issue draft'
              : 'issue'
            : item.kind;
      log(`  ${kind.padEnd(11)} ${item.issueId}  ${item.url ?? item.reason ?? ''}`);
    }
    const count = (kind: string) => outcomes.filter((item) => item.kind === kind).length;
    log(
      `${flags.dryRun ? 'Wrote' : 'Opened'} ${count('pr')} PR(s) and ${count('issue')} issue(s); skipped ${count('skipped')}.`,
    );
    const missing = count('unpublished') + count('deferred');
    if (missing) {
      log(`${missing} item(s) were not published. Run \`bugpatrol publish\` again after you fix the cause.`);
      process.exitCode = ExitCode.Infrastructure;
    }
    return;
  }
  if (command === 'review') {
    let activeSession: AgentSession | undefined;
    const onSignal = () => {
      if (activeSession) activeSession.cancelled = true;
      log('Interrupt received; tearing down after the current operation.');
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      const review = await reviewPullRequest(root, config, flags.pr as number, {
        onLog: log,
        onSession: (session) => {
          activeSession = session;
        },
        dryRun: Boolean(flags.dryRun),
        force: Boolean(flags.force),
        allowFork: Boolean(flags.allowFork),
        maxSteps: flags.steps as number | undefined,
        // Without the flag, agents.review.claims decides.
        claims: flags.claims ? true : undefined,
        configFile,
      });
      const count = (verdict: string) => review.findings.filter((finding) => finding.verdict === verdict).length;
      const claims = review.claims ? `${review.claims.length} claim(s), ` : '';
      log(
        `PR #${review.pr.number}: ${claims}${count('introduced')} introduced, ${count('pre-existing')} already on ${review.baseRef}, ` +
          `${count('unclear')} not compared, ${count('not-a-bug')} not a bug.`,
      );
      // The Action passes this exit code through, so only a failed claim check turns the workflow red.
      const code = exitCodeForReview(review);
      if (code !== ExitCode.Clean)
        throw new BugpatrolError(`The claim check failed: ${review.check?.title ?? 'a claim was disproved'}.`, code);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    return;
  }
  const vars = new Vars(config.app.secrets);
  if (command === 'judge') {
    // Every recent explorer session with candidates, not only the newest one:
    // the lesson pass after an explore is also an explorer session, with no
    // candidates. The judge skips the candidates that it already decided.
    const recent = (await workspace.listSessions())
      .filter(
        (item) =>
          isSessionEligible(item) &&
          item.role === 'explorer' &&
          item.profile === workspace.profile &&
          (item.candidates > 0 || !!item.persona) &&
          item.status !== 'running',
      )
      .slice(0, 5);
    // A session that tested another commit may hold findings that this one fixed: --session judges it anyway.
    const revision = await sessionRevision(root, config);
    const stale = staleSessions(recent, revision);
    const short = (value: string | undefined) => value?.slice(0, 7) ?? 'unknown';
    if (stale.length && !flags.session)
      log(
        `Skipped ${stale.length} session(s) recorded at another commit than ${revision ? short(revision) : 'this unknown one'}: ` +
          `${stale.map((item) => `${item.id} (${short(item.revision)})`).join(', ')}. ` +
          'Judge one with `bugpatrol judge --session <id>`.',
      );
    const requested =
      (flags.session as string[] | undefined) ?? recent.filter((item) => !stale.includes(item)).map((item) => item.id);
    const ids: string[] = [];
    for (const id of requested) {
      const record = await workspace.readSession(id);
      if (record && isSessionEligible(record) && record.profile === workspace.profile) ids.push(id);
    }
    if (!ids.length)
      throw new ConfigError('No explorer session has candidates to judge. Run `bugpatrol explore` first.');
    const record = await workspace.startSession('judge');
    const session = new AgentSession(root, config, vars, record.id, 'judge', undefined, log);
    const pending = await pendingCandidates(session, ids);
    log(`Judging ${pending.length} new candidate(s) from ${ids.length} session(s): ${ids.join(', ')}`);
    await runJudge(session, createRuntime(config.agents.judge.use), { sessionIds: ids });
    // The session-end event already printed the summary.
    await logUsage(workspace, record.id, log);
    return;
  }
  if (command === 'fix') {
    if (!config.agents.fixer.enabled) {
      throw new ConfigError(
        'The fixer is off. Set agents.fixer.enabled: true in .bugpatrol/bugpatrol.yml. ' +
          'The fixer writes code, but only in its own git worktree under .bugpatrol/runs/worktrees/.',
      );
    }
    const proposals = await runFixCycle(root, config, { onLog: log, issueIds: flags.issue as string[] | undefined });
    if (!proposals.length) {
      log(
        `No fix to write. The fixer takes open issues at ${config.agents.fixer.minSeverity} or worse that have no fix yet, ` +
          `at most ${config.agents.fixer.maxPerCycle} for each run.`,
      );
      return;
    }
    for (const fix of proposals) log(`  ${fix.status.padEnd(9)} ${fix.issueId}  ${fix.branch}`);
    log(`${proposals.length} fix proposal(s). Run \`bugpatrol publish\` to open the PRs.`);
    return;
  }
  if (command === 'retest') {
    const ids = flags.issue as string[] | undefined;
    if (ids?.length !== 1) throw new ConfigError('retest needs --issue <id>');
    const target: ExternalFixTarget | undefined =
      typeof flags.worktree === 'string'
        ? { kind: 'worktree', path: flags.worktree }
        : typeof flags.branch === 'string'
          ? { kind: 'branch', ref: flags.branch }
          : typeof flags.pr === 'number'
            ? { kind: 'pr', number: flags.pr, allowFork: Boolean(flags.allowFork) }
            : undefined;
    if (target) {
      const attached = await attachExternalFix(root, config, ids[0]!, target, {
        summary: flags.summary as string | undefined,
      });
      log(`Retesting the external fix ${attached.external!.ref} at ${attached.commit?.slice(0, 12)}`);
    }
    const issue = await workspace.readIssue(ids[0]!);
    const fix = issue?.fixId ? await workspace.readFix(issue.fixId) : undefined;
    if (!issue || !fix)
      throw new ConfigError(
        `No existing fix for ${ids[0]}. To retest a fix made outside Bugpatrol, add --pr, --branch, or --worktree.`,
      );
    const result = await retestFix(root, config, issue, fix, (fix.retests?.length ?? 0) + 1, { onLog: log });
    applyRetest(config, fix, result);
    await workspace.saveFix(fix);
    log(`Retest: ${result.outcome}: ${result.reason}`);
    return;
  }
  const showViewer = async (viewerUrl?: string) => {
    if (viewerUrl) {
      const directory = join(root, '.bugpatrol', 'runs');
      await mkdir(directory, { recursive: true });
      const path = join(directory, 'desktop-viewer.json');
      await writeFile(path, JSON.stringify({ url: viewerUrl }), { mode: 0o600 });
      await chmod(path, 0o600);
      log(`Private desktop viewer: ${viewerUrl.split('#')[0]} (access link saved in ${path})`);
    }
  };
  if (command === 'explore') {
    // A startup crash can precede the driver callback. Only API revision probes need setup captures.
    const revision = config.app.platform === 'api' ? undefined : await sessionRevision(root, config, vars);
    const record = await workspace.startSession('explorer', revision ?? undefined, randomUUID());
    const result = await exploreApp({ root, config, vars, emit: log }, record, async (session) => {
      await showViewer(session.driver?.viewerUrl);
      if (config.app.platform === 'api')
        await workspace.updateSession(record.id, {
          revision: (await sessionRevision(root, config, vars)) ?? undefined,
        });
      await withSessionLogs({ config, root, vars, onLog: log, workspace, session: record }, () =>
        runExplorer(session, createRuntime(config.agents.explorer.use), {
          goal: flags.goal as string | undefined,
          maxSteps: flags.steps as number | undefined,
          deferEffects: true,
        }),
      );
    });
    await logUsage(workspace, record.id, log);
    if (!isSessionEligible(result) || result.outcomeStatus !== 'tested')
      throw new InfrastructureError(`Explorer ${record.id} ${result.outcomeStatus}: ${result.outcomeReason}`);
    log('Next: run `bugpatrol judge` to file the real bugs as issues, or open `bugpatrol dashboard`.');
    return;
  }
  let activeSession: AgentSession | undefined;
  await withAppSession(
    {
      root,
      config,
      vars,
      emit: log,
      onInterrupt: () => {
        if (activeSession) activeSession.cancelled = true;
        log('Interrupt received; tearing down the app.');
      },
    },
    async (driver) => {
      await showViewer(driver.viewerUrl);
      if (command === 'replay') {
        const record = await workspace.startSession('explorer');
        const session = new AgentSession(root, config, vars, record.id, 'explorer', driver, log);
        activeSession = session;
        // A web observation drains the errors it reports, so the bug check reads every one seen during the replay.
        const errors: string[] = [];
        const observe = driver.observe.bind(driver);
        driver.observe = async () => {
          const observation = await observe();
          errors.push(...observation.consoleErrors, ...(observation.networkErrors ?? []));
          return observation;
        };
        const replay = await replayRoutine(session, String(flags.id));
        await workspace.endSession(record.id, {
          status: replay.ok ? 'finished' : 'failed',
          summary: replay.ok ? `Replayed ${flags.id}` : replay.error,
        });
        if (!replay.ok) throw new InfrastructureError(`Replay failed: ${replay.error}`);
        log(`Replayed ${flags.id}${replay.degraded ? ' (degraded)' : ''}`);
        // A repro routine holds the check of its bug, which holds at its end.
        const check = (await workspace.readRoutine(String(flags.id)))?.bug;
        if (!check) return;
        await driver.settle();
        const screen = await driver.observe();
        const misses = bugMisses(check, screen, errors);
        if (misses.length) {
          log(`The bug no longer shows: ${misses.join(', and ')}`);
          return;
        }
        throw new BugpatrolError(`The bug of ${flags.id} still shows`, ExitCode.Regression);
      }
    },
  );
}

/**
 * The sessions that `judge` leaves out by default: any not recorded at `revision`. Two unknown revisions are not
 * one revision (a dirty or untracked source has none), so only a known, equal revision is judged. An app with no
 * revision at all (`null`, see `sessionRevision`) has no other revision to skip.
 */
export function staleSessions<T extends { revision?: string | undefined }>(
  sessions: T[],
  revision: string | null | undefined,
): T[] {
  if (revision === null) return [];
  return sessions.filter((item) => !revision || item.revision !== revision);
}
