import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, paths } from '@bugpatrol/core';
import { AppStartupCrashError, type Driver, WindowLostError } from '@bugpatrol/drivers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as github from './github.js';
import { runPatrol } from './patrol.js';
import { AgentSession } from './session.js';
import { FakeDriver } from './testing/fake-driver.js';
import { judgeTools, pendingCandidates } from './tools/judge.js';
import type { RoleTask } from './types.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

const report = { summary: 'App terminated', path: 'report.log', excerpt: 'Unhandled exception in render' };
const bug = { title: 'Save fails', what_is_wrong: 'No response', expected: 'Saved', severity: 'major' };
const screen = { id: 'home', name: 'Home', description: 'Home' };
const config = parseConfig({
  version: 1,
  app: { connect: { url: 'fake://home' } },
  agents: { judge: { enabled: false }, fixer: { enabled: false }, checks: ['usability/tap-target'] },
});
let root: string;
let workspace: Workspace;
let driver: Driver;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bugpatrol-night-'));
  workspace = new Workspace(root);
  driver = new FakeDriver({ home: { elements: [] } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const tool = (task: RoleTask, name: string, input: Record<string, unknown> = {}) =>
  task.tools.find((t) => t.name === name)!.run(input);
async function once(
  explore: (task: RoleTask) => Promise<unknown>,
  options: Partial<Parameters<typeof runPatrol>[0]> = {},
) {
  const roles: string[] = [];
  const result = await runPatrol({
    root,
    config,
    night: 'night-1',
    once: true,
    force: true,
    createDriver: () => driver,
    createRuntime: () => ({
      label: 'scripted',
      async run(task) {
        roles.push(task.role);
        await explore(task);
        return { stop: 'done', steps: 2, costUsd: 0, summary: 'I gave up' };
      },
    }),
    ...options,
  });
  const run = result.runs[0]!;
  expect(JSON.parse(await readFile(paths.patrolRun(root, run.id), 'utf8'))).toEqual(run);
  const session = (await workspace.readSession(run.sessions[0]!.id))!;
  return { roles, run, session, problems: result.problems, candidates: await workspace.readCandidates(session.id) };
}
async function judgeFor(ids: string[]) {
  const record = await workspace.startSession('judge');
  const judge = new AgentSession(root, config, new Vars(), record.id, 'judge');
  const tools = judgeTools(judge, ids, 'scripted');
  const waiting = await pendingCandidates(judge, ids);
  const file = async () =>
    tools
      .find((t) => t.name === 'file_issue')!
      .run({
        candidate_ids: [waiting[0]!.id],
        title: 'App fails',
        body: 'Cannot continue',
        severity: 'major',
        reason: 'Prevents use',
      });
  return { waiting, file, tools };
}

it('quarantines a disconnect despite a normal finish and isolates a retry in the same night', async () => {
  driver.act = async () => {
    throw new Error('MCP disconnected');
  };
  const failed = await once(
    async (task) => {
      await tool(task, 'record_screen', screen);
      await tool(task, 'report_bug', bug);
      await tool(task, 'press', { key: 'Enter' });
      await tool(task, 'report_bug', { ...bug, title: 'I gave up' });
    },
    { config: parseConfig({ ...config, agents: { ...config.agents, judge: { enabled: true } } }) },
  );
  expect(failed.roles).toEqual(['explorer']);
  expect(failed.candidates).toHaveLength(1);
  expect(failed.session).toMatchObject({
    night: 'night-1',
    eligibility: 'quarantined',
    outcomeStatus: 'partial',
    fatalInfrastructure: expect.stringContaining('MCP disconnected'),
  });
  expect(failed.problems[0]).toContain(failed.session.id);
  expect(
    (await workspace.readEvents(failed.session.id)).some(
      (event) => event.kind === 'error' && event.summary.includes('MCP disconnected'),
    ),
  ).toBe(true);
  expect((await judgeFor([failed.session.id])).waiting).toEqual([]);
  expect(await workspace.listIssues()).toEqual([]);
  await expect(readFile(paths.agentBaseline(root, 'home'))).rejects.toMatchObject({ code: 'ENOENT' });
  const retry = await once(async (task) => {
    await tool(task, 'record_screen', screen);
    await tool(task, 'report_bug', bug);
  });
  expect(retry.run.night).toBe(failed.run.night);
  expect(retry.run.id).not.toBe(failed.run.id);
  expect(retry.session).toMatchObject({ eligibility: 'eligible', outcomeStatus: 'tested' });
  expect(retry.roles).toEqual(['explorer']);
  expect(retry.problems).toEqual([]);
  const judge = await judgeFor([failed.session.id, retry.session.id]);
  expect(judge.waiting).toEqual(retry.candidates);
  await judge.file();
  expect(await workspace.listIssues()).toMatchObject([{ occurrences: 1, candidateIds: [retry.candidates[0]!.id] }]);
  const repeat = async (task: RoleTask) => {
    await tool(task, 'record_screen', screen);
    await tool(task, 'report_bug', bug);
    await tool(task, 'report_bug', bug);
  };
  expect((await once(repeat)).roles).toEqual(['explorer']);
  expect((await workspace.listIssues())[0]?.occurrences).toBe(2);
  await once(async (task) => {
    await repeat(task);
    await tool(task, 'press', { key: 'Enter' });
  });
  expect((await workspace.listIssues())[0]?.occurrences).toBe(2);
});

it.each(['settle', 'observe', 'connect'] as const)(
  'keeps a confirmed crash at %s as diagnostic evidence',
  async (method) => {
    if (method === 'settle') driver.checkCrashReport = async () => report;
    const loseWindow = async (): Promise<never> => {
      throw method === 'connect'
        ? new AppStartupCrashError(report)
        : new WindowLostError('Window lost', method === 'observe' ? report : undefined);
    };
    if (method === 'connect') driver.connect = loseWindow;
    const result = await once(async (task) => {
      await tool(task, 'look');
      driver[method] = loseWindow;
      await tool(task, 'record_screen', screen);
    });
    expect(result.problems).toEqual([]);
    expect(result.roles).toEqual(method === 'connect' ? [] : ['explorer']);
    expect(result.session).toMatchObject({ eligibility: 'eligible', outcomeStatus: 'tested', candidates: 1 });
    expect(result.candidates).toMatchObject([
      { blocking: false, evidence: { capture: { kind: 'diagnostic', ...report } } },
    ]);
    const { tools, file } = await judgeFor([result.session.id]);
    const view = await tools.find((t) => t.name === 'view_candidate')!.run({ id: result.candidates[0]!.id });
    expect(view.content.every((part) => part.type === 'text')).toBe(true);
    expect(JSON.stringify(view.content)).toContain(report.excerpt);
    await file();
    expect(await workspace.listIssues()).toMatchObject([{ evidence: { capture: { kind: 'diagnostic', ...report } } }]);
  },
);

it.each(['connect', 'settle', 'observe'] as const)('quarantines unexplained window loss at %s', async (method) => {
  driver[method] = async () => {
    throw new WindowLostError('Window gone');
  };
  const result = await once((task) => tool(task, 'record_screen', screen));
  expect(result.problems[0]).toContain('not tested');
  expect(result.session).toMatchObject({ eligibility: 'quarantined', outcomeStatus: 'not tested' });
  expect(result.candidates).toEqual([]);
});

it('does not attribute a dead transport to an app crash', async () => {
  driver.checkCrashReport = vi.fn(async () => report);
  driver.observe = async () => {
    driver.onFatalInfrastructure?.('Transport disconnected');
    throw new WindowLostError();
  };
  const result = await once((task) => tool(task, 'look'));
  expect(driver.checkCrashReport).not.toHaveBeenCalled();
  expect(result.session.eligibility).toBe('quarantined');
  expect(result.candidates).toEqual([]);
});

it('treats an undeliverable action as fatal even when the driver returns a result', async () => {
  driver.act = async () => ({ ok: false, fatalInfrastructure: true, error: 'Delivery failed' });
  const result = await once(async (task) => {
    await tool(task, 'look');
    await tool(task, 'press', { key: 'Enter' });
  });
  expect(result.session).toMatchObject({
    eligibility: 'quarantined',
    outcomeStatus: 'partial',
    fatalInfrastructure: 'Delivery failed',
  });
});

it('quarantines a blocked explorer even after an observation', async () => {
  const result = await once(async () => {}, {
    createRuntime: () => ({
      label: 'blocked',
      async run(task) {
        await tool(task, 'look');
        return { stop: 'done', summary: 'Blocked: cannot reach the app', steps: 1, costUsd: 0 };
      },
    }),
  });
  expect(result.session).toMatchObject({ eligibility: 'quarantined', outcomeStatus: 'partial' });
  expect(result.problems[0]).toContain('Blocked');
});

it('does not count an empty exploration as tested', async () => {
  const result = await once(async () => {});
  expect(result.run.sessions).toMatchObject([{ status: 'not tested', reason: 'No successful observation' }]);
  expect(result.problems).toHaveLength(1);
});

it('discards a third absence and automatic closure when teardown fails', async () => {
  const close = vi.spyOn(github, 'closeOnGitHub').mockResolvedValue();
  const first = await once((task) => tool(task, 'report_bug', bug));
  const candidate = {
    ...first.candidates[0]!,
    source: 'invariant' as const,
    screenId: 'home',
    ruleId: 'usability/tap-target',
    id: 'can_check',
    fingerprint: 'fp_check',
  };
  const origin = await workspace.startSession('explorer');
  await workspace.appendCandidate(origin.id, candidate);
  await workspace.endSession(origin.id);
  await (await judgeFor([origin.id])).file();
  const issue = { ...(await workspace.listIssues())[0]!, notSeen: 2 };
  await workspace.saveIssue(issue);
  driver.close = async () => {
    throw new Error('teardown failed');
  };
  const result = await once((task) => tool(task, 'record_screen', screen));
  expect(result.session.eligibility).toBe('quarantined');
  expect(await workspace.readIssue(issue.id)).toEqual(issue);
  expect(close).not.toHaveBeenCalled();
});

it.each(['readiness', 'lookup'])('records GitHub %s failure separately from a tested session', async (failure) => {
  const first = await once((task) => tool(task, 'report_bug', bug));
  await (await judgeFor([first.session.id])).file();
  const result = await once((task) => tool(task, 'look'), {
    config: parseConfig({ ...config, agents: { ...config.agents, github: { enabled: true, repo: 'o/r' } } }),
    gh: async (args) => {
      if (args[0] === 'repo' && failure === 'readiness') throw new Error('repository unavailable');
      if (args[0] === 'search') throw new Error('lookup failed');
      return args[0] === 'repo' ? 'main' : '[]';
    },
  });
  expect(result.session.outcomeStatus).toBe('tested');
  expect(result.run.delivery).toContainEqual(
    expect.objectContaining({
      operation: 'publish',
      status: 'deferred',
      reason: expect.stringContaining(failure === 'lookup' ? 'lookup failed' : 'repository unavailable'),
    }),
  );
  expect(result.run.delivery.filter((d) => d.operation === 'sync' && d.status === 'failed')).toHaveLength(
    failure === 'readiness' ? 2 : 0,
  );
  expect(result.problems).toHaveLength(failure === 'readiness' ? 3 : 1);
});
