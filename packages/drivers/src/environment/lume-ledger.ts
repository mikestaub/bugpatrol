import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { InfrastructureError } from '@bugpatrol/core';
import { z } from 'zod';

const entry = z.object({
  kind: z.literal('lume-vm'),
  name: z.string().regex(/^[\w][\w.-]*$/),
  pid: z.number().int().positive().max(2147483647),
  startedAt: z.string(),
});
type Entry = z.infer<typeof entry>;

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Serialize read/sweep/reserve across processes. Publish a nonempty directory
 * atomically, so a crashed lock holder always leaves an identifiable owner. */
export class LumeLedger {
  private readonly file: string;
  constructor(
    root: string,
    private readonly remove: (name: string) => Promise<void>,
  ) {
    this.file = join(root, '.bugpatrol/runs/environments.jsonl');
  }

  private async update(change: (entries: Entry[]) => Promise<Entry[]>) {
    const lock = `${this.file}.lock`;
    const owner = `${process.pid}-${randomUUID()}`;
    const temp = `${lock}-${owner}`;
    await mkdir(temp, { recursive: true });
    await writeFile(join(temp, owner), '');
    try {
      // rename replaces an empty directory, but never a populated one.
      // Allow a concurrent refusal to finish before an owner tries to release.
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temp, lock);
          break;
        } catch (error) {
          if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          if (attempt >= 10) throw new InfrastructureError('VM ledger busy');
          const [previous] = await readdir(lock).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return [];
            throw error;
          });
          if (!previous) continue;
          const pid = Number(previous.split('-')[0]);
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new InfrastructureError('Invalid VM ledger owner');
          if (alive(pid)) await sleep(25);
          else await rm(join(lock, previous), { force: true });
        }
      }
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
    try {
      const contents = existsSync(this.file) ? await readFile(this.file, 'utf8') : '';
      const entries = contents
        .split('\n')
        .filter(Boolean)
        .map((line) => entry.parse(JSON.parse(line)));
      const next = await change(entries);
      await writeFile(temp, next.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
      await rename(temp, this.file);
    } finally {
      await rename(lock, `${temp}.done`);
      await rm(`${temp}.done`, { recursive: true });
    }
  }

  private async destroy(name: string) {
    try {
      await this.remove(name);
    } catch (cause) {
      await writeFile(`${this.file}.failed`, name);
      throw new InfrastructureError(`Could not confirm deletion of ${name}. Further provisioning blocked.`, { cause });
    }
  }

  reserve(name: string, base: string) {
    return this.update(async (entries) => {
      if (existsSync(`${this.file}.failed`))
        throw new InfrastructureError('Previous VM deletion unconfirmed. Provisioning blocked.');
      if (entries.some((row) => alive(row.pid))) throw new InfrastructureError('A live process owns a Lume clone');
      for (const row of entries) {
        if (row.name === base) throw new InfrastructureError('Refusing to delete the base image');
        await this.destroy(row.name);
      }
      return [{ name, pid: process.pid, startedAt: new Date().toISOString(), kind: 'lume-vm' }];
    });
  }

  release(name: string) {
    return this.update(async (entries) => {
      if (!entries.some((row) => row.name === name && row.pid === process.pid))
        throw new InfrastructureError('Lost VM ownership');
      await this.destroy(name);
      return entries.filter((row) => row.name !== name);
    });
  }
}
