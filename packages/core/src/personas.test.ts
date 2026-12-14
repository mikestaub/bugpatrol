import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { agentFiles, loadPersonas, parseConfig, parsePersona, paths, profileOf } from './index.js';

const fields = {
  name: 'Sam',
  role: 'Reader',
  experience: 'new',
  goal: 'Find a book',
  success: 'The book is open',
  patience: 2,
  maxSteps: 12,
};
const markdown = (values: Record<string, unknown>) =>
  `---\n${Object.entries(values)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n')}\n---\nReads **daily**.\n`;
it('loads Markdown in filename order and reserves the directory even on case-insensitive filesystems', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-personas-'));
  try {
    expect(await loadPersonas(root)).toEqual([]);
    const dir = join(paths.dir(root), 'personas');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'b.md'), markdown(fields).replaceAll('\n', '\r\n'));
    await writeFile(join(dir, 'a.md'), markdown({ ...fields, name: 'Alex' }));
    await writeFile(join(dir, 'notes.txt'), 'ignored');
    expect(await loadPersonas(root)).toEqual([
      { ...fields, name: 'Alex', background: 'Reads **daily**.' },
      { ...fields, background: 'Reads **daily**.' },
    ]);
    expect(agentFiles(root)).toEqual([paths.routines(root), paths.appMap(root)]);
    expect(() => profileOf(root, 'Personas.yaml')).toThrow(/cannot use/);
    await writeFile(join(dir, 'c.md'), markdown(fields));
    await expect(loadPersonas(root)).rejects.toThrow(/duplicate persona/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('requires exact fields and positive integer limits', () => {
  expect(() => parsePersona('No header')).toThrow();
  for (const field of Object.keys(fields)) {
    expect(() =>
      parsePersona(markdown(Object.fromEntries(Object.entries(fields).filter(([key]) => key !== field)))),
    ).toThrow();
  }
  for (const bad of [
    { name: ' ' },
    { goal: '' },
    { role: '' },
    { success: '' },
    { extra: true },
    { experience: 'invented' },
    { patience: 0 },
    { patience: 1.5 },
    { maxSteps: -1 },
    { maxSteps: '5' },
  ]) {
    expect(() => parsePersona(markdown({ ...fields, ...bad }))).toThrow();
  }
});
it('requires a judge for persona runs and defaults to all personas and minor friction', () => {
  const config = {
    version: 1,
    app: { connect: { url: 'fake://home' } },
    agents: { explorer: { personas: {} }, judge: { enabled: true } },
  };
  expect(parseConfig(config).agents).toMatchObject({
    explorer: { personas: { mode: 'all' } },
    github: { pullRequests: 'ready', frictionLabel: 'friction', frictionMinSeverity: 'minor' },
  });
  config.agents.judge.enabled = false;
  expect(() => parseConfig(config)).toThrow(/Persona runs require an enabled judge/);
});
