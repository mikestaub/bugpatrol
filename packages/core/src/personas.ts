import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { ConfigError } from './errors.js';
import { paths } from './paths.js';

const text = z.string().trim().min(1);
const frontMatter = z.strictObject({
  name: text,
  role: text,
  experience: z.enum(['new', 'familiar', 'expert']),
  goal: text,
  success: text,
  patience: z.number().int().positive(),
  maxSteps: z.number().int().positive(),
});

export type Persona = z.infer<typeof frontMatter> & { background: string };

export function parsePersona(markdown: string, source = 'persona'): Persona {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (!match) throw new ConfigError(`${source}: expected YAML front matter between --- lines`);
  try {
    return { ...frontMatter.parse(parse(match[1]!)), background: markdown.slice(match[0].length).trim() };
  } catch (cause) {
    throw new ConfigError(`${source}: invalid persona: ${String(cause)}`, { cause });
  }
}

export async function loadPersonas(root: string): Promise<Persona[]> {
  const dir = join(paths.dir(root), 'personas');
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const personas = new Map<string, Persona>();
  for (const name of names) {
    const file = join(dir, name);
    const persona = parsePersona(await readFile(file, 'utf8'), file);
    if (personas.has(persona.name)) throw new ConfigError(`${file}: duplicate persona name ${persona.name}`);
    personas.set(persona.name, persona);
  }
  return [...personas.values()];
}
