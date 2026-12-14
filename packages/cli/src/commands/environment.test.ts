import { ConfigError, ExitCode, parseConfig } from '@bugpatrol/core';
import { expect, it } from 'vitest';
import { runAgentCommand } from './agents.js';
import { runChecks } from './doctor.js';
import { exitCodeForError } from './run.js';

const cua = { launch: 'app', command: '/missing/desktop-driver' };
it.each([
  { connect: { cua: { ...cua, environment: 'unknown' } } },
  { connect: { cua: { ...cua, environment: { kind: 'xvfb', extra: true } } } },
  { connect: { cua }, setup: [{ copy: { from: 'a', to: 'b' }, on: 'host' }] },
  { connect: { cua }, teardown: [{ run: 'stop', on: 'other' }] },
])('classifies malformed desktop configs as usage errors', (app) => {
  const parse = () => parseConfig({ version: 1, app: { platform: 'desktop', ...app } });
  expect(parse).toThrow(ConfigError);
  try {
    parse();
  } catch (error) {
    expect(exitCodeForError(error)).toBe(ExitCode.Usage);
  }
});

it.each(['explore', 'patrol'])('%s and doctor report missing desktop prerequisites', async (command) => {
  const config = parseConfig({ version: 1, app: { platform: 'desktop', connect: { cua } } });
  const checks = await runChecks('.', { path: '.bugpatrol/bugpatrol.yml', config });
  const desktop = checks.find((check) => check.name === 'desktop');
  expect(desktop).toMatchObject({ ok: false, fatal: true });
  const result = runAgentCommand(command, command === 'patrol' ? ['--once'] : [], '.', config, () => {});
  await expect(result).rejects.toThrow(desktop!.detail);
  await expect(result.catch(exitCodeForError)).resolves.toBe(ExitCode.Infrastructure);
});
