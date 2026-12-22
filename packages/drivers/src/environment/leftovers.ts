import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Kills every process that the session started and that is still running, such
 * as a service that the app moved outside its process group: it would keep
 * writing while the directory is removed. Such a process inherited a HOME or a
 * runtime directory inside `directory`. A process that only names a file there,
 * such as an editor, is left alone. Without /proc, which is Linux, there is
 * nothing to look through.
 */
export async function killLeftovers(
  directory: string,
  proc = '/proc',
  kill: (pid: number) => void = (pid) => process.kill(pid, 'SIGKILL'),
): Promise<void> {
  const entries = await readdir(proc).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const pids = entries.map(Number).filter((pid) => Number.isInteger(pid) && pid !== process.pid);
  const inherited = [`HOME=${directory}/`, `XDG_RUNTIME_DIR=${directory}/`];
  await Promise.all(
    pids.map(async (pid) => {
      // A process of another user, or one that just ended, cannot be read and is not ours.
      const environ = await readFile(join(proc, String(pid), 'environ'), 'utf8').catch(() => '');
      if (!environ.split('\0').some((entry) => inherited.some((start) => entry.startsWith(start)))) return;
      try {
        kill(pid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }),
  );
}
