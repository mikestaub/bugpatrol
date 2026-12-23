import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Candidate, parseConfig } from '@bugpatrol/core';
import { expect, it } from 'vitest';
import { AgentSession } from './session.js';
import { judgeTools } from './tools/judge.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

const candidate = (sessionId: string, id: string, lens?: 'friction'): Candidate => ({
  id,
  sessionId,
  source: 'explorer',
  fingerprint: id,
  summary: 'The next action is hidden',
  severity: 'minor',
  route: { to: 'judge', reason: 'Explorer reported a visible bug' },
  ...(lens ? { lens } : {}),
  evidence: { capture: { kind: 'image', screenshot: 'home.png' } },
  createdAt: new Date().toISOString(),
});

it('shows the judge the explorer summary with the person and goal for a friction candidate only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'friction-judge-context-'));
  try {
    await writeFile(join(root, 'home.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const workspace = new Workspace(root);
    const explored = await workspace.startSession('explorer');
    await workspace.appendCandidate(explored.id, candidate(explored.id, 'cand-friction', 'friction'));
    await workspace.appendCandidate(explored.id, candidate(explored.id, 'cand-defect'));
    await workspace.endSession(explored.id, {
      status: 'finished',
      candidates: 2,
      summary: 'Persona: a volunteer treasurer. Goal: download last year as CSV. Gave up after 6 steps.',
    });
    const judged = await workspace.startSession('judge');
    const config = parseConfig({ version: 1, app: { connect: { url: 'http://localhost:3000' } } });
    const session = new AgentSession(root, config, new Vars(), judged.id, 'judge');
    const view = judgeTools(session, [explored.id], 'test').find((tool) => tool.name === 'view_candidate')!;
    const text = async (id: string) =>
      (await view.run({ id })).content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
    expect(await text('cand-friction')).toContain('Goal: download last year as CSV');
    expect(await text('cand-defect')).not.toContain('Goal: download last year as CSV');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
