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

/** Provider credentials that make the Claude CLI bill an API account in place of the signed-in plan. */
const CLAUDE_PROVIDER_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

/**
 * The environment an agent CLI starts with. The Claude CLI uses a provider key
 * in the environment before its own login, so the app under test's key would
 * silently take over the review. A command that wants a key sets it itself
 * (`ANTHROPIC_API_KEY=... claude`).
 */
export function agentEnv(program: string | undefined, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!program || basename(program) !== 'claude') return env;
  const kept = { ...env };
  for (const key of CLAUDE_PROVIDER_KEYS) delete kept[key];
  return kept;
}

/** The names a command sets itself, as the leading `NAME=value` words. */
function assignedNames(command: string): string[] {
  const names: string[] = [];
  for (const word of command.trim().split(/\s+/)) {
    const name = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word)?.[1];
    if (!name) break;
    names.push(name);
  }
  return names;
}

/**
 * Names the provider keys in the environment that an agent CLI command will
 * not receive, because the command does not set them itself.
 */
export function withheldKeys(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const program = commandProgram(command);
  if (!program || basename(program) !== 'claude') return [];
  const own = assignedNames(command);
  return CLAUDE_PROVIDER_KEYS.filter((key) => env[key] && !own.includes(key));
}

export function isCodex(program: string): boolean {
  return basename(program) === 'codex';
}
