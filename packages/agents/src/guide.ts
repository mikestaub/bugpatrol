import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { type BugpatrolConfig, instructionsPath, type Persona } from '@bugpatrol/core';

/** The app guide that the explorer works from. `text` is absent when the app has none. */
export type AppGuide = { path: string; text?: string };

/** Reads the app guide. A configured guide that is missing fails here. */
export async function readGuide(
  root: string,
  config: BugpatrolConfig,
  experience?: Persona['experience'],
): Promise<AppGuide> {
  const { path, required } = instructionsPath(root, config.app.instructions);
  if (!required && !existsSync(path)) return { path };
  const text = await readFile(path, 'utf8');
  if (!experience) return { path, text };
  const block =
    /<!--\s*bugpatrol:\s*experience\s+((?:(?:new|familiar|expert)\s*)+)-->([\s\S]*?)<!--\s*\/bugpatrol\s*-->/g;
  return {
    path,
    text: text.replace(block, (_, levels: string, body: string) =>
      levels.trim().split(/\s+/).includes(experience) ? body : '',
    ),
  };
}

/** The run log line for an app without a guide. */
export const noGuide = (root: string, guide: AppGuide) =>
  `No app guide at ${relative(root, guide.path)}, so the explorer runs without one.`;
