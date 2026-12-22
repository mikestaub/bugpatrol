import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { killLeftovers } from './leftovers.js';

it('kills only the processes that the session started', async () => {
  const proc = await mkdtemp(join(tmpdir(), 'bugpatrol-proc-'));
  const environs = {
    101: 'PATH=/bin\0HOME=/tmp/private-a1/home\0',
    102: 'HOME=/home/user\0XDG_RUNTIME_DIR=/tmp/private-a1/runtime\0',
    103: 'HOME=/home/user\0FILE=/tmp/private-a1/home/config\0',
    104: 'HOME=/tmp/private-a1-backup/home\0',
    [process.pid]: 'HOME=/tmp/private-a1/home\0',
    self: 'HOME=/tmp/private-a1/home\0',
  };
  for (const [name, environ] of Object.entries(environs)) {
    await mkdir(join(proc, name));
    await writeFile(join(proc, name, 'environ'), environ);
  }
  const kill = vi.fn();
  await killLeftovers('/tmp/private-a1', proc, kill);
  expect(kill.mock.calls.map(([pid]) => pid).sort()).toEqual([101, 102]);
  await rm(proc, { recursive: true, force: true });
});

it('does nothing on a machine without /proc', async () => {
  const kill = vi.fn();
  await killLeftovers('/tmp/private-a1', join(tmpdir(), 'bugpatrol-no-proc'), kill);
  expect(kill).not.toHaveBeenCalled();
});
