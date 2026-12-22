import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '@bugpatrol/core';
import { expect, it, vi } from 'vitest';
import { createEnvironment } from './factory.js';
import { killLeftovers } from './leftovers.js';
import { XvfbEnvironment } from './xvfb.js';

vi.mock('./leftovers.js', () => ({ killLeftovers: vi.fn(async () => {}) }));

// Exercise the real command, filesystem and cleanup paths without a display server.
vi.mock('../cua/isolation.js', () => ({
  createIsolatedDisplay: async (directory: string) => ({
    command: '/bin/sh',
    args: (inner: string[]) => inner.slice(1),
    env: { HOME: directory, DISPLAY: ':101', DBUS_SESSION_BUS_ADDRESS: 'private-bus' },
  }),
}));

it.each([undefined, 'xvfb', { kind: 'xvfb' }])('selects a private desktop for %j', async (environment) => {
  const config = parseConfig({
    version: 1,
    app: { platform: 'desktop', connect: { cua: { launch: 'app', environment } } },
  });
  const desktop = createEnvironment(config);
  expect(desktop).toBeInstanceOf(XvfbEnvironment);
  expect(desktop.platformNote()).toContain('private Linux desktop through Cua');
  await desktop.dispose();
});

it('runs in the provisioned display, copies into the private directory and disposes twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-artifact-'));
  const desktop = new XvfbEnvironment();
  vi.stubEnv('SENTINEL', 'host-only');
  try {
    await desktop.provision();
    await writeFile(join(root, 'source'), 'data');
    await desktop.copyIn(join(root, 'source'), '{{PRIVATE_DIR}}/input');
    const result = await desktop.run({
      run: 'test "$DISPLAY" = :101 && test "$DBUS_SESSION_BUS_ADDRESS" = private-bus && test -z "$SENTINEL" && test "$EXPLICIT" = value && printf %s "$HOME/input"',
      env: { EXPLICIT: 'value' },
      capture: {},
      background: false,
      timeoutMs: 2000,
    });
    expect(result.code).toBe(0);
    expect(await readFile(result.stdout, 'utf8')).toBe('data');
    await desktop.dispose();
    await expect(readFile(result.stdout)).rejects.toMatchObject({ code: 'ENOENT' });
    // Leftover processes are stopped first, so none writes while the directory goes.
    expect(killLeftovers).toHaveBeenCalledWith(result.stdout.replace('/input', ''));
  } finally {
    vi.unstubAllEnvs();
    await desktop.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
