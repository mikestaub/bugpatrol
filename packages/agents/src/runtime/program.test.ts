import { describe, expect, it } from 'vitest';
import { agentEnv, withheldKeys } from './program.js';

const env = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', OPENAI_API_KEY: 'o' };

describe('agentEnv', () => {
  it('keeps the app provider keys from the Claude CLI, which would bill them in place of the login', () => {
    expect(agentEnv('claude', env)).toEqual({ PATH: '/bin', OPENAI_API_KEY: 'o' });
    expect(agentEnv('/usr/bin/claude', env)).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it('leaves the environment of other CLIs alone', () => {
    expect(agentEnv('codex', env)).toBe(env);
    expect(agentEnv(undefined, env)).toBe(env);
  });

  it('names the keys it withholds', () => {
    expect(withheldKeys('claude -p', env)).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
    expect(withheldKeys('claude -p', { PATH: '/bin' })).toEqual([]);
    expect(withheldKeys('codex exec', env)).toEqual([]);
  });

  it('does not name a key that the command sets itself', () => {
    expect(withheldKeys('ANTHROPIC_API_KEY=x claude -p', env)).toEqual(['ANTHROPIC_AUTH_TOKEN']);
    expect(withheldKeys('ANTHROPIC_API_KEY=x ANTHROPIC_AUTH_TOKEN=y claude -p', env)).toEqual([]);
  });
});
