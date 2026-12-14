import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as agents from '@bugpatrol/agents';
import { ExitCode, parseConfig } from '@bugpatrol/core';
import { describe, expect, it, vi } from 'vitest';
import { parseAgentFlags, preflight, runAgentCommand, staleSessions } from './agents.js';

describe('preflight', () => {
  const bin = mkdtempSync(join(tmpdir(), 'bugpatrol-bin-'));
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const config = (agents: Record<string, unknown>) =>
    parseConfig({ version: 1, app: { connect: { url: 'http://x' } }, agents });

  it('stops when a role has no key or no CLI, and names the fix', () => {
    expect(() => preflight('explore', config({}), { PATH: bin })).toThrow(/OPENROUTER_API_KEY is not set/);
    expect(() => preflight('judge', config({ judge: { use: 'codex' } }), { PATH: bin })).toThrow(
      /`codex`, but it is not on PATH/,
    );
  });

  it('checks only the roles that the command runs', () => {
    const cfg = config({ explorer: { use: 'claude' }, judge: { use: 'claude' } });
    expect(() => preflight('explore', cfg, { PATH: bin })).not.toThrow();
    expect(() => preflight('fix', cfg, { PATH: bin })).not.toThrow();
    expect(() =>
      preflight('fix', config({ explorer: { use: 'claude' }, judge: { use: 'claude' }, fixer: { use: 'kimi' } }), {
        PATH: bin,
      }),
    ).toThrow(/kimi/);
  });
});

describe('agent command flags', () => {
  it('accepts each command shape and repeated ids', () => {
    expect(parseAgentFlags('explore', ['--goal', 'Open Settings', '--steps', '12'])).toEqual({
      goal: 'Open Settings',
      steps: 12,
    });
    expect(parseAgentFlags('judge', ['--session', 'a', 'b', '--session', 'c'])).toEqual({ session: ['a', 'b', 'c'] });
    expect(parseAgentFlags('fix', ['--issue', 'x', 'y'])).toEqual({ issue: ['x', 'y'] });
    expect(parseAgentFlags('retest', ['--issue', 'x'])).toEqual({ issue: ['x'] });
    expect(
      parseAgentFlags('retest', ['--issue', 'x', '--pr', 'https://github.com/o/r/pull/9', '--allow-fork']),
    ).toEqual({
      issue: ['x'],
      pr: 9,
      allowFork: true,
    });
    expect(parseAgentFlags('retest', ['--issue', 'x', '--branch', 'claude/fix', '--summary', 'Fix the menu'])).toEqual({
      issue: ['x'],
      branch: 'claude/fix',
      summary: 'Fix the menu',
    });
    expect(parseAgentFlags('retest', ['--issue', 'x', '--worktree', '../wt'])).toEqual({
      issue: ['x'],
      worktree: '../wt',
    });
    expect(parseAgentFlags('patrol', ['--once'])).toEqual({ once: true });
    expect(parseAgentFlags('patrol', ['--once', '--state', 'branch'])).toEqual({ once: true, state: 'branch' });
    expect(parseAgentFlags('replay', ['enter-app'])).toEqual({ id: 'enter-app' });
    expect(parseAgentFlags('review', ['12', '--dry-run', '--steps', '40'])).toEqual({
      pr: 12,
      dryRun: true,
      steps: 40,
    });
    expect(parseAgentFlags('review', ['https://github.com/o/r/pull/34', '--force', '--allow-fork'])).toEqual({
      pr: 34,
      force: true,
      allowFork: true,
    });
    expect(parseAgentFlags('review', ['12', '--claims'])).toEqual({ pr: 12, claims: true });
  });

  it('rejects unknown flags and invalid step counts', () => {
    expect(() => parseAgentFlags('explore', ['--steps', '0'])).toThrow();
    expect(() => parseAgentFlags('patrol', ['--bad'])).toThrow();
    expect(() => parseAgentFlags('patrol', ['--state', 'remote'])).toThrow(/local or branch/);
    expect(() => parseAgentFlags('replay', [])).toThrow();
    expect(() => parseAgentFlags('review', [])).toThrow(/pull request number or URL/);
    expect(() => parseAgentFlags('review', ['--dry-run'])).toThrow(/pull request number or URL/);
    expect(() => parseAgentFlags('review', ['12', '--goal', 'x'])).toThrow(/Unknown flag/);
    expect(() => parseAgentFlags('explore', ['--claims'])).toThrow(/Unknown flag/);
    expect(() => parseAgentFlags('retest', ['--issue', 'x', '--pr', '1', '--branch', 'b'])).toThrow(/one of/);
    expect(() => parseAgentFlags('retest', ['--issue', 'x', '--pr', 'abc'])).toThrow(/pull request number or URL/);
    expect(() => parseAgentFlags('retest', ['--issue', 'x', '--allow-fork'])).toThrow(/need --worktree/);
  });
});

describe('judge session selection', () => {
  it('judges by default only a session recorded at the same known revision', () => {
    const sessions = [{ id: 'same', revision: 'abc' }, { id: 'other', revision: 'def' }, { id: 'unknown' }];
    expect(staleSessions(sessions, 'abc').map((item) => item.id)).toEqual(['other', 'unknown']);
    expect(staleSessions(sessions, undefined).map((item) => item.id)).toEqual(['same', 'other', 'unknown']);
  });

  it('judges every session of an app that has no revision at all', () => {
    const sessions = [{ id: 'same', revision: 'abc' }, { id: 'unknown' }];
    expect(staleSessions(sessions, null)).toEqual([]);
  });
});

describe('patrol --once', () => {
  it.each([
    ['No sessions tested', ExitCode.Infrastructure],
    ['ses_1 not tested: no window', ExitCode.Infrastructure],
    ['ses_1 partial: No judged task outcome or confirmed product failure', ExitCode.Infrastructure],
    ['ses_1 partial: driver disconnected', ExitCode.Infrastructure],
    ['sync failed: repository unavailable', ExitCode.Infrastructure],
    ['iss_1 was not published: lookup failed', ExitCode.Infrastructure],
    ['', ExitCode.Clean],
  ] as const)('maps %s to exit %s', async (problem, code) => {
    const previous = process.exitCode;
    process.exitCode = 0;
    try {
      const config = parseConfig({
        version: 1,
        app: { connect: { url: 'fake://home' } },
        agents: {
          judge: { enabled: false },
          fixer: { enabled: false },
          explorer: { use: { runtime: 'cli', command: 'sh' } },
        },
      });
      vi.spyOn(agents, 'detectCapabilities').mockResolvedValue({});
      const patrol = vi.spyOn(agents, 'runPatrol').mockResolvedValue({ problems: problem ? [problem] : [], runs: [] });
      const log = vi.fn();
      await runAgentCommand('patrol', ['--once'], '.', config, log);
      expect(patrol).toHaveBeenCalledWith(expect.objectContaining({ once: true }));
      expect(process.exitCode).toBe(code);
      if (problem) expect(log).toHaveBeenCalledWith(expect.stringContaining(problem));
    } finally {
      vi.restoreAllMocks();
      process.exitCode = previous;
    }
  });
});

it('refuses a quarantined explorer even when judge names the session explicitly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bugpatrol-judge-'));
  try {
    const config = parseConfig({
      version: 1,
      app: { connect: { url: 'fake://home' } },
      agents: { judge: { use: { runtime: 'cli', command: 'sh' } } },
    });
    const workspace = new agents.Workspace(root);
    const record = await workspace.startSession('explorer', 'abc', 'night');
    await workspace.endSession(record.id, { eligibility: 'quarantined', candidates: 1 });
    await expect(runAgentCommand('judge', ['--session', record.id], root, config, () => {})).rejects.toThrow(
      'No explorer session',
    );
    expect(await workspace.listSessions()).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
