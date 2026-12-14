import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { ConfigError } from './errors.js';

/**
 * Everything Bugpatrol owns lives in one folder at the project root:
 *
 *   .bugpatrol/
 *     bugpatrol.yml      committed: the config
 *     instructions.md    committed: the app guide for the explorer
 *     appmap.json        committed: the screens the explorer found
 *     routines/          committed: replayable flows, including issue repros
 *     <profile>/         committed: appmap.json and routines/ of another config, see profileOf()
 *     runs/              gitignored: sessions, issues, fixes, worktrees, memory
 *       profiles/<profile>/  the same local state for another config
 *
 * The gate's committed manifest is small, diffs cleanly, and makes a baseline
 * change reviewable in the pull request. The pixels live in content-addressed
 * object storage; putting them in git is what makes every CI clone pay (spec 12.1).
 *
 * A repo from before the rename to Bugpatrol has `.bughunters/bughunters.yml`,
 * and it keeps that folder: see layout().
 */
export const BUGPATROL_DIR = '.bugpatrol';
/** The gitignored part of BUGPATROL_DIR. */
export const DATA_DIR = 'runs';
export const CONFIG_FILENAME = 'bugpatrol.yml';
/** The folder and the config name from before the rename to Bugpatrol. A repo that has them keeps them. */
export const LEGACY_DIR = '.bughunters';
export const LEGACY_CONFIG_FILENAME = 'bughunters.yml';

/**
 * The folder and the config file of `root`: `.bugpatrol/bugpatrol.yml`, or
 * `.bughunters/bughunters.yml` in a repo that has only that one.
 */
export function layout(root: string): { dir: string; config: string } {
  if (
    !existsSync(join(root, BUGPATROL_DIR, CONFIG_FILENAME)) &&
    existsSync(join(root, LEGACY_DIR, LEGACY_CONFIG_FILENAME))
  ) {
    return { dir: LEGACY_DIR, config: LEGACY_CONFIG_FILENAME };
  }
  return { dir: BUGPATROL_DIR, config: CONFIG_FILENAME };
}

const dir = (root: string) => join(root, layout(root).dir);
const data = (root: string, ...parts: string[]) => join(dir(root), DATA_DIR, ...parts);

/** Folder names in BUGPATROL_DIR that a profile cannot take. */
const RESERVED = new Set([DATA_DIR, 'routines', 'personas']);

/**
 * The profile of a `--config` file: undefined for the default config, else
 * the file name without its extension (`.bugpatrol/cli.yml` is `cli`). Each
 * config of a repo explores its own app, so a profile keeps its app map,
 * routines and endpoint inventory in `.bugpatrol/<profile>/`, and its local
 * state in `.bugpatrol/runs/profiles/<profile>/`. The default config keeps
 * them in `.bugpatrol/` and `.bugpatrol/runs/`.
 */
export function profileOf(root: string, configFile?: string): string | undefined {
  if (!configFile) return undefined;
  const file = resolve(root, configFile);
  if (file === join(dir(root), layout(root).config)) return undefined;
  const name = basename(file).replace(/\.ya?ml$/i, '');
  // macOS and Windows resolve `Runs` to `runs`, so the check is case-insensitive.
  if (RESERVED.has(name.toLowerCase()) || !/^[A-Za-z0-9_][\w.-]*$/.test(name))
    throw new ConfigError(
      `The config file ${basename(file)} gives the profile name "${name}", which Bugpatrol cannot use as a folder. Rename the file.`,
    );
  return name;
}

/** Where a profile keeps its committed agent files: the Bugpatrol folder, or its profile folder in it. */
const committed = (root: string, profile?: string) => (profile ? join(dir(root), recordId(profile)) : dir(root));

/** The folder in DATA_DIR that holds the local state of every profile but the default one. */
export const PROFILES_DIR = 'profiles';

/**
 * Where a profile keeps its local state: `runs/` for the default config, else
 * `runs/profiles/<profile>/`, inside the gitignored run directory, so a
 * profile's sessions, issues, fixes, reviews and lessons never mix with another's.
 */
const state = (root: string, profile: string | undefined, ...parts: string[]) =>
  profile ? data(root, PROFILES_DIR, recordId(profile), ...parts) : data(root, ...parts);

/**
 * A file-backed id is one path segment. Agents choose some ids (a screen id,
 * a routine id), so an id such as "../x" must not reach a path outside its folder.
 */
export function recordId(value: string): string {
  if (!value || value.length > 200 || value === '.' || value === '..' || /[/\\\0]/.test(value)) {
    throw new Error(`Invalid workspace record identifier: ${JSON.stringify(value.slice(0, 80))}`);
  }
  return value;
}

export const paths = {
  dir,
  /** Gitignored. All local output: nothing under it is committed. */
  data: (root: string) => data(root),
  /** Committed. */
  config: (root: string, configFile?: string) =>
    configFile ? resolve(root, configFile) : join(dir(root), layout(root).config),
  /** Committed. Human-reviewable. */
  appModel: (root: string) => join(dir(root), 'appmodel.json'),
  /** Committed. Hashes + image digest, NOT the pixels. */
  baselineManifest: (root: string) => join(dir(root), 'baselines.manifest.json'),
  /** Committed. Reviewable in PRs -- a ledger nobody can audit is a mute button. */
  intents: (root: string) => join(dir(root), 'intents.json'),
  /** The local pixel store behind the manifest. */
  baselines: (root: string) => data(root, 'baselines'),
  /** Gate run output. */
  runs: (root: string) => data(root, 'gate'),
  run: (root: string, runId: string) => data(root, 'gate', recordId(runId)),
  /** Progress for the gate run currently in flight. Rewritten per screen. */
  live: (root: string) => data(root, 'gate', 'live.json'),
  // Committed, per profile (see profileOf): the app map, the routines and the
  // endpoint inventory. Every reader and writer of them passes the profile.
  /** Committed. Small JSON with no pixels, so a fresh clone knows the app (ADR 0006). */
  appMap: (root: string, profile?: string) => join(committed(root, profile), 'appmap.json'),
  /** Committed. The endpoint inventory of an api app without a spec (decision 1b). */
  endpointInventory: (root: string, profile?: string) => join(committed(root, profile), 'endpoints.yml'),
  // Local, per profile (see profileOf): everything an agent records. Every
  // reader and writer of them passes the profile.
  /** What the judge already decided, by fingerprint, so a decided finding does not come back. */
  friction: (root: string, profile?: string) => state(root, profile, 'friction.jsonl'),
  frictionThemes: (root: string, profile?: string) => state(root, profile, 'friction-themes.json'),
  triage: (root: string, profile?: string) => state(root, profile, 'triage.json'),
  memory: (root: string, profile?: string) => state(root, profile, 'memory.json'),
  /** The sweep's coverage cells and its cursor, so the next run resumes where this one stopped. */
  coverage: (root: string, profile?: string) => state(root, profile, 'coverage.json'),
  /** The commit that the external backend runs, from the last probe of `app.connect.version`. */
  deploy: (root: string, profile?: string) => state(root, profile, 'deploy.json'),
  /** The `bugpatrol-state` commit that this folder last shared. Not state: it belongs to this machine. */
  stateBase: (root: string, profile?: string) => state(root, profile, 'state-base.json'),
  agentBaselines: (root: string, profile?: string) => state(root, profile, 'agent-baselines'),
  agentBaseline: (root: string, id: string, profile?: string) =>
    state(root, profile, 'agent-baselines', `${recordId(id)}.png`),
  agentBaselineSnapshot: (root: string, id: string, profile?: string) =>
    state(root, profile, 'agent-baselines', `${recordId(id)}.snapshot.json`),
  worktrees: (root: string, profile?: string) => state(root, profile, 'worktrees'),
  /** Committed, so a fresh clone can replay a routine and an issue's repro (ADR 0006). */
  routines: (root: string, profile?: string) => join(committed(root, profile), 'routines'),
  routine: (root: string, id: string, profile?: string) =>
    join(committed(root, profile), 'routines', `${recordId(id)}.json`),
  issues: (root: string, profile?: string) => state(root, profile, 'issues'),
  issue: (root: string, id: string, profile?: string) => state(root, profile, 'issues', `${recordId(id)}.json`),
  fixes: (root: string, profile?: string) => state(root, profile, 'fixes'),
  fix: (root: string, id: string, profile?: string) => state(root, profile, 'fixes', `${recordId(id)}.json`),
  fixAttemptDiff: (root: string, id: string, n: number, profile?: string) =>
    state(root, profile, 'fixes', recordId(id), `attempt-${n}.diff`),
  publish: (root: string, profile?: string) => state(root, profile, 'publish'),
  review: (root: string, pr: number, profile?: string) => state(root, profile, 'reviews', `pr-${pr}.json`),
  /** What one review keeps besides its record: the claim routines and their replays. Nothing else reads it. */
  reviewDir: (root: string, pr: number, profile?: string) => state(root, profile, 'reviews', `pr-${pr}`),
  patrolRun: (root: string, id: string, profile?: string) => state(root, profile, 'nights', `${recordId(id)}.json`),
  sessions: (root: string, profile?: string) => state(root, profile, 'sessions'),
  session: (root: string, id: string, profile?: string) => state(root, profile, 'sessions', recordId(id)),
  agents: (root: string, profile?: string) => state(root, profile, 'agents.json'),
  /** One session's collected logs, the signals it saw, and its merged flow. */
  sessionLogs: (root: string, id: string, profile?: string) =>
    state(root, profile, 'sessions', recordId(id), 'logs.json'),
  sessionSignals: (root: string, id: string, profile?: string) =>
    state(root, profile, 'sessions', recordId(id), 'signals.jsonl'),
  sessionFlow: (root: string, id: string, profile?: string) =>
    state(root, profile, 'sessions', recordId(id), 'flow.json'),
  /** One line for each candidate of the session that the judge or a review dismissed. */
  sessionDecisions: (root: string, id: string, profile?: string) =>
    state(root, profile, 'sessions', recordId(id), 'decisions.jsonl'),
} as const;

/**
 * The app maps and routine folders of every profile in the repo: the files
 * that Bugpatrol itself writes and leaves for the user to commit (ADR 0006).
 * A profile is any folder in the Bugpatrol folder but the reserved ones.
 */
export function agentFiles(root: string): string[] {
  let profiles: string[] = [];
  try {
    profiles = readdirSync(dir(root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !RESERVED.has(entry.name.toLowerCase()))
      .map((entry) => entry.name);
  } catch {}
  return [undefined, ...profiles].flatMap((profile) => [paths.routines(root, profile), paths.appMap(root, profile)]);
}

/**
 * The JSON state that a patrol shares through the `bugpatrol-state` branch
 * (`agents.patrol.state: branch`). This list is the one allowlist: nothing
 * else goes on the branch. A path is relative to the Bugpatrol folder, and
 * `*` is one record id. `keys` shares only those fields of the file:
 * `agents.json` also holds this machine's live status and pid.
 *
 * Never add pixels, casts, videos, raw exchanges, locks, or credentials
 * (ADR 0004): sessions stay on the machine that recorded them.
 */
export const STATE_FILES: readonly { path: string; keys?: readonly string[] }[] = [
  { path: 'appmap.json' },
  { path: 'routines/*.json' },
  { path: `${DATA_DIR}/issues/*.json` },
  { path: `${DATA_DIR}/fixes/*.json` },
  { path: `${DATA_DIR}/triage.json` },
  { path: `${DATA_DIR}/friction-themes.json` },
  { path: `${DATA_DIR}/memory.json` },
  { path: `${DATA_DIR}/coverage.json` },
  { path: `${DATA_DIR}/deploy.json` },
  /** The commit that the last full cycle tested. */
  { path: `${DATA_DIR}/agents.json`, keys: ['patrol.commit', 'patrol.personaCommits', 'patrol.personaCursor'] },
];

/**
 * The file in the checkout behind a STATE_FILES path of `profile`. The default
 * config's paths are relative to the Bugpatrol folder. Another profile maps
 * its committed files to `<profile>/` and its run files to `runs/profiles/<profile>/`.
 */
export function stateFile(root: string, path: string, profile?: string): string {
  if (!profile) return join(dir(root), path);
  const run = `${DATA_DIR}/`;
  return path.startsWith(run) ? state(root, profile, path.slice(run.length)) : join(committed(root, profile), path);
}

/**
 * The project root: the nearest folder at or above `start` that holds
 * `.bugpatrol/bugpatrol.yml`, so a command works from any subfolder, the
 * way git does. With no config anywhere above, `start` itself.
 */
export function findProjectRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(paths.config(dir))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

/**
 * The app guide for the explorer: `app.instructions` when it is set, else
 * `.bugpatrol/instructions.md`. Only a configured guide is `required`.
 */
export function instructionsPath(root: string, configured?: string): { path: string; required: boolean } {
  if (configured) return { path: resolve(root, configured), required: true };
  return { path: join(dir(root), 'instructions.md'), required: false };
}

/**
 * Earlier versions kept bughunters.yml and instructions.md at the project root,
 * and the local data directly under `.bughunters/`. Returns how to move to the
 * current layout, or undefined when there is nothing old here.
 */
export function legacyLayout(root: string): string | undefined {
  if (!existsSync(join(root, LEGACY_CONFIG_FILENAME))) return undefined;
  return [
    `Bugpatrol now keeps its config in ${BUGPATROL_DIR}/. Run this command in ${root}:`,
    `  mkdir -p ${BUGPATROL_DIR} && mv ${LEGACY_CONFIG_FILENAME} ${BUGPATROL_DIR}/${CONFIG_FILENAME} && mv instructions.md ${BUGPATROL_DIR}/`,
    `Then remove the \`instructions:\` line from ${BUGPATROL_DIR}/${CONFIG_FILENAME}.`,
    `Bugpatrol now writes its local data in ${BUGPATROL_DIR}/${DATA_DIR}/. Add ${BUGPATROL_DIR}/${DATA_DIR}/ to .gitignore.`,
  ].join('\n');
}

/**
 * Earlier versions kept routines and the app map in the gitignored run
 * directory. Moves them next to the config, once, and returns what it did,
 * or undefined when there was nothing to move. A routine that is already in
 * the committed folder wins over an old copy with the same id.
 */
export function moveRoutines(root: string): string | undefined {
  const oldRoutines = data(root, 'routines');
  const oldMap = data(root, 'appmap.json');
  const hasRoutines = existsSync(oldRoutines);
  const hasMap = existsSync(oldMap);
  if (!hasRoutines && !hasMap) return undefined;
  let moved = 0;
  if (hasRoutines) {
    mkdirSync(paths.routines(root), { recursive: true });
    for (const name of readdirSync(oldRoutines).filter((file) => file.endsWith('.json'))) {
      const target = join(paths.routines(root), name);
      if (existsSync(target)) continue;
      renameSync(join(oldRoutines, name), target);
      moved += 1;
    }
    rmSync(oldRoutines, { recursive: true, force: true });
  }
  const movedMap = hasMap && !existsSync(paths.appMap(root));
  if (movedMap) renameSync(oldMap, paths.appMap(root));
  else rmSync(oldMap, { force: true });
  const where = relative(root, dir(root));
  return [
    `Moved ${moved} routine(s)${movedMap ? ' and the app map' : ''} from ${where}/${DATA_DIR}/ to ${where}/.`,
    `Commit them (${where}/routines/ and ${where}/appmap.json) so CI and a fresh clone can replay them.`,
  ].join('\n');
}

/** The default layout's app map and endpoint inventory, each with where profile `profile` keeps it. */
function sharedFiles(root: string, profile: string): [string, string][] {
  const target = join(dir(root), recordId(profile));
  return (
    [
      [paths.appMap(root), join(target, 'appmap.json')],
      [paths.endpointInventory(root), join(target, 'endpoints.yml')],
    ] as [string, string][]
  ).filter(([from]) => existsSync(from));
}

const hasSharedFiles = (root: string, profile: string) =>
  sharedFiles(root, profile).length > 0 || existsSync(paths.routines(root));

/**
 * Before profiles, a config such as `--config .bugpatrol/api.yml` kept its app
 * map, routines and endpoint inventory in the Bugpatrol folder itself. No file
 * says which config they belong to, so selecting a config never moves them:
 * `bugpatrol adopt --config <file>` is the user saying they are that profile's.
 * Moves them into the profile's folder and returns what it did. A file the
 * profile folder already holds wins.
 */
export function adoptSharedFiles(root: string, profile: string): string {
  const where = relative(root, dir(root));
  if (!hasSharedFiles(root, profile)) return `Nothing to adopt: ${where}/ holds no app map, endpoints or routines.`;
  const target = join(dir(root), recordId(profile));
  mkdirSync(join(target, 'routines'), { recursive: true });
  for (const [from, to] of sharedFiles(root, profile)) if (!existsSync(to)) renameSync(from, to);
  let moved = 0;
  const sharedRoutines = paths.routines(root);
  if (existsSync(sharedRoutines)) {
    for (const name of readdirSync(sharedRoutines).filter((file) => file.endsWith('.json'))) {
      const to = join(target, 'routines', name);
      if (existsSync(to)) continue;
      renameSync(join(sharedRoutines, name), to);
      moved += 1;
    }
    if (!readdirSync(sharedRoutines).length) rmSync(sharedRoutines, { recursive: true });
  }
  return [
    `Moved the app map, endpoint inventory and ${moved} routine(s) of the default layout into ${where}/${profile}/, this config's folder.`,
    `Commit ${where}/${profile}/ so a fresh clone can replay them.`,
  ].join('\n');
}

/**
 * A note for a profile that has no folder yet while the default layout holds
 * files and no default config claims them: they may be this profile's from
 * before profiles. Moving them is the user's call (`adoptSharedFiles`).
 */
export function adoptHint(root: string, profile: string | undefined, configFile: string): string | undefined {
  if (!profile || existsSync(join(dir(root), recordId(profile))) || existsSync(paths.config(root))) return undefined;
  if (!hasSharedFiles(root, profile)) return undefined;
  const where = relative(root, dir(root));
  return `${where}/ holds an app map or routines, and ${where}/${profile}/ does not exist yet. If they belong to this config, run: bugpatrol adopt --config ${configFile}`;
}

export type BaselineManifest = {
  version: 1;
  /** Every entry was captured in this image. Changing it invalidates them all. */
  imageDigest: string;
  entries: Record<string, { sha256: string; viewport: string; bytes: number; capturedAt: string }>;
};
