import { basename } from 'node:path';

export { onPath } from '@bugpatrol/core';

/** The first word of a shell command that names a program, past any `NAME=value`. */
export function commandProgram(command: string): string | undefined {
  return command
    .trim()
    .split(/\s+/)
    .find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
}

export function isOpencode(program: string): boolean {
  return basename(program) === 'opencode';
}
export function isCodex(program: string): boolean {
  return basename(program) === 'codex';
}
