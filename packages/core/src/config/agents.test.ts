import { describe, expect, it } from 'vitest';
import { cliPreset } from './agents.js';

describe('cliPreset', () => {
  it('starts a codex explorer and judge without the operator’s own MCP servers or approval prompts', () => {
    for (const role of ['explorer', 'judge'] as const) {
      expect(cliPreset('codex', role)).toContain('--ignore-user-config');
      expect(cliPreset('codex', role)).toContain('approval_policy=never');
    }
  });

  it('leaves the codex fixer on the operator’s configuration', () => {
    const fixer = cliPreset('codex', 'fixer');
    expect(fixer).not.toContain('--ignore-user-config');
    expect(fixer).not.toContain('approval_policy=never');
  });
});
