import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Persona, parseConfig, paths, STATE_FILES } from '@bugpatrol/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readGuide } from './guide.js';
import { explorerSystem, judgePrompt, judgeSystem } from './prompts.js';
import { runExplorer } from './roles/explorer.js';
import { reflectOnSession } from './roles/reflect.js';
import { AgentSession } from './session.js';
import { FakeDriver } from './testing/fake-driver.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

it('preserves the full non-persona explorer prompt byte for byte', () => {
  expect(
    explorerSystem(
      'web',
      'Never submit orders.',
      [
        {
          id: 'one',
          text: 'Use the sample account.',
          role: 'explorer',
          source: 'agent',
          hits: 1,
          lastSeenAt: '2026-01-01',
          createdAt: '2026-01-01',
        },
      ],
      ['layout'],
    ),
  ).toMatchSnapshot();
});

it('preserves the non-persona judge instructions and task byte for byte', () => {
  expect([judgeSystem([], 'web'), judgePrompt(['session'], [], [])]).toMatchSnapshot();
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bugpatrol-persona-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const persona: Persona = {
  name: 'Sam',
  role: 'Reader',
  experience: 'new',
  goal: 'Find a book',
  success: 'The book is open',
  patience: 2,
  maxSteps: 12,
  background: 'Reads daily.',
};
const config = parseConfig({
  version: 1,
  app: { connect: { url: 'fake://home' }, instructions: 'guide.md' },
  agents: { explorer: { personas: {} } },
});
const guide =
  'Never send.\n<!-- bugpatrol: experience familiar expert -->Saved items<!-- /bugpatrol -->\n<!-- bugpatrol: experience expert -->Shortcut<!-- /bugpatrol -->\nNever delete.';
const friction = {
  expectation: 'A book opens',
  what_happened: 'The shelf closed',
  attempts: 1,
  recovery: 'Tried again',
  consequence: 'I lost my place.',
};

it.each(['new', 'familiar', 'expert'] as const)(
  'limits %s knowledge in the prompt and in tools without changing shared state',
  async (experience) => {
    await writeFile(join(root, 'guide.md'), guide);
    expect((await readGuide(root, config)).text).toBe(guide);
    const workspace = new Workspace(root);
    await workspace.upsertScreen({ id: 'shelf', name: 'Bookshelf', routineId: 'open-shelf' });
    for (const id of ['enter-app', 'open-shelf'])
      await workspace.saveRoutine({
        version: 1,
        id,
        description: id,
        platform: 'web',
        steps: [],
        createdAt: 'now',
        updatedAt: 'now',
      });
    const map = await workspace.readAppMap();
    const routines = await workspace.listRoutines();
    const { id } = await workspace.startSession('explorer', 'rev', 'night');
    const driver = Object.assign(
      new FakeDriver({
        home: {
          elements: [
            {
              ref: 'e1',
              role: 'button',
              name: 'Hidden tooltip',
              box: { x: 1, y: 1, width: 5, height: 5 },
              enabled: true,
              interactive: true,
            },
          ],
        },
      }),
      { enableVisibleOnly: vi.fn() },
    );
    const session = new AgentSession(root, config, new Vars(), id, 'explorer', driver);
    const act = driver.act.bind(driver);
    driver.act = async (action) => {
      expect(await workspace.readEvents(id)).toContainEqual(
        expect.objectContaining({ tool: 'tap', input: { expectation: friction.expectation } }),
      );
      return act(action);
    };
    await runExplorer(
      session,
      {
        label: 'script',
        async run(task) {
          expect(driver.enableVisibleOnly).toHaveBeenCalledOnce();
          expect(task.maxSteps).toBe(persona.maxSteps);
          for (const word of [
            'Never send',
            'Never delete',
            persona.name,
            persona.role,
            experience,
            persona.goal,
            persona.success,
            persona.background,
            'report_friction',
            'finish_task',
          ])
            expect(task.system).toContain(word);
          expect(task.system).not.toMatch(/FULL COVERAGE|save_lesson|bugpatrol: experience/);
          expect(task.system.includes('Saved items')).toBe(experience !== 'new');
          expect(task.system.includes('Shortcut')).toBe(experience === 'expert');
          expect(task.prompt.includes('Bookshelf')).toBe(experience !== 'new');
          expect(task.prompt.includes('open-shelf')).toBe(experience === 'expert');
          expect(task.prompt).toContain('enter-app');
          const tools = new Map(task.tools.map((tool) => [tool.name, tool]));
          for (const name of ['save_routine', 'save_lesson', 'accessibility_snapshot', 'finish'])
            expect(tools.has(name)).toBe(false);
          const run = (name: string, input: Record<string, unknown> = {}) => tools.get(name)!.run(input);
          const list = JSON.stringify((await run('list_screens')).content);
          expect(list.includes('Bookshelf')).toBe(experience !== 'new');
          expect(list.includes('open-shelf')).toBe(experience === 'expert');
          expect((await run('run_routine', { id: 'enter-app' })).isError).toBeFalsy();
          expect(!!(await run('run_routine', { id: 'open-shelf' })).isError).toBe(experience !== 'expert');
          const capture = await run('record_screen', { id: 'local', name: 'Local', description: 'Here' });
          expect(JSON.stringify(capture.content)).not.toContain('Hidden tooltip');
          await run('tap', { ref: 'e1', expectation: friction.expectation });
          await expect(run('report_friction', { ...friction, consequence: ' ' })).rejects.toThrow();
          await run('report_friction', friction);
          const raw = JSON.parse(await readFile(paths.friction(root), 'utf8'));
          expect(raw).toMatchObject({
            ...friction,
            persona: 'Sam',
            goal: persona.goal,
            sessionId: id,
            night: 'night',
            commit: 'rev',
            eligibility: 'quarantined',
            screenshots: [session.lastCapture],
          });
          expect(STATE_FILES.map((entry) => entry.path)).not.toContain('runs/friction.jsonl');
          const result = await run('finish_task', {
            outcome: 'gave_up',
            wrong_turns: [{ expectation: friction.expectation, what_happened: friction.what_happened }],
            recovery: 'None',
            first_change: 'Show the book',
            final_friction: friction,
          });
          expect(result.done).toBe(true);
          expect(await workspace.readFriction(id)).toHaveLength(2);
          return { stop: 'done', steps: 6, costUsd: 0, summary: 'Gave up' };
        },
      },
      { persona: { ...persona, experience } },
    );
    expect(await workspace.readSessionReport(id)).toMatchObject({
      outcome: 'gave_up',
      final_friction: { ...friction, eligibility: 'eligible' },
    });
    expect(await workspace.readSession(id)).toMatchObject({ persona: 'Sam' });
    expect((await workspace.readFriction()).map((item) => item.eligibility)).toEqual(['eligible', 'eligible']);
    expect(await workspace.readAppMap()).toEqual(map);
    expect(await workspace.listRoutines()).toEqual(routines);
    await workspace.updateSession(id, { summary: 'Used all its steps' });
    const createRuntime = vi.fn();
    expect(await reflectOnSession(root, config, id, { createRuntime })).toBe(0);
    expect(createRuntime).not.toHaveBeenCalled();
    expect(await workspace.listSessions()).toHaveLength(1);
  },
);
