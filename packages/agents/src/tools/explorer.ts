import { randomUUID } from 'node:crypto';
import { type Contract, caseKey, coverageCells, expectedContract, type SweepCaseId } from '@bugpatrol/contract';
import {
  type Assertion,
  assertionId,
  type BugCheck,
  CASE_IDS,
  type Candidate,
  type Evidence,
  fingerprint,
  fingerprintDecision,
  formatHttpExchange,
  formatJsonAt,
  type HttpExchange,
  type Locator,
  type Routine,
  type RoutineStep,
  resolvePointer,
  SAMPLE_FILES,
  type ScreenTransition,
  shortHash,
} from '@bugpatrol/core';
import { ApiDriver, type DriverAction, type Observation, type RawResponse, type UiElement } from '@bugpatrol/drivers';
import { z } from 'zod';
import { addOccurrence, evaluateScreen } from '../evaluate.js';
import { assertionWords, bugMisses, checkAssertions, replayRoutine } from '../replay.js';
import { stepWords } from '../roles/fixer.js';
import { portabilityWarning } from '../routine-paths.js';
import type { AgentSession } from '../session.js';
import { reportFingerprint } from '../sweep.js';
import type { Tool, ToolResult } from '../types.js';
import { lessonTools } from './memory.js';
import { personaTools } from './persona.js';

/** The cases that an explorer request can cover. A no-auth request needs no credentials, which the tool never drops. */
type RequestCase = Exclude<SweepCaseId, 'no-auth'>;
const REQUEST_CASES = CASE_IDS.filter((id): id is RequestCase => id !== 'declared' && id !== 'no-auth') as [
  RequestCase,
  ...RequestCase[],
];

/** The judge rules of map section 3, by name. An api bug report can name the one that it breaks. */
export const API_RULES = [
  'undeclared-status',
  'undeclared-field',
  'other-user-data',
  'body-contradicts-status',
  'repeat-delete',
  'latency',
  'http-rule',
  'account-enumeration',
] as const;

const apiRequestSchema = z.object({
  method: z.enum(['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  capture: z.record(z.string().regex(/^RESPONSE_[A-Z0-9_]+$/), z.string()).optional(),
  as: z.enum(['self', 'other']).optional(),
});

/** The slice 05 kinds: what a saved api routine can check on a request. */
const assertionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('status'), value: z.number().int() }),
  z.object({ kind: z.literal('contract'), check: z.enum(['status', 'schema', 'content-type', 'no-5xx']).optional() }),
  z.object({ kind: z.literal('pointer'), pointer: z.string().regex(/^(?:\/.*)?$/), equals: z.unknown().optional() }),
  z.object({ kind: z.literal('header'), name: z.string().min(1), matches: z.string() }),
  z.object({ kind: z.literal('schema'), ref: z.string().startsWith('#/') }),
  z.object({ kind: z.literal('body-includes'), value: z.string().min(1) }),
  z.object({ kind: z.literal('body-excludes'), value: z.string().min(1) }),
]);
const stepAssertionsSchema = z.array(z.object({ request: z.number().int().positive() }).and(assertionSchema));

/**
 * What each explorer request got and the case that it tests. save_routine
 * saves an assertion only when it holds on the response that the explorer
 * saw, and report_bug keys a report by the case. Keyed by the trail step, so
 * a reset trail drops it.
 */
const responses = new WeakMap<RoutineStep, { observation: Observation; raw?: RawResponse; case: SweepCaseId }>();

const text = (value: string): ToolResult => ({ content: [{ type: 'text', text: value }] });
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = { type: 'string' };
const boolean = { type: 'boolean' };

/** How the summary of a session that could not test the app begins. */
export const BLOCKED = 'Blocked: ';
const arg = (input: Record<string, unknown>, key: string) => String(input[key] ?? '');
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'screen';

function elementLine(element: UiElement): string {
  const box = element.box;
  const flags = [
    element.value !== undefined ? `value=${JSON.stringify(element.value)}` : '',
    element.focused ? 'focused' : '',
    element.expanded === undefined ? '' : element.expanded ? 'expanded' : 'collapsed',
    element.enabled ? '' : 'disabled',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    `[${element.ref}] ${element.role} ${JSON.stringify(element.name)}` +
    ` (${box.x},${box.y} ${box.width}x${box.height})${flags ? ` ${flags}` : ''}`
  );
}

/** What the app logged since the last observation: the signals that a screenshot does not show. */
export function errorLines(observation: Observation): string[] {
  const unique = (items: string[] = []) => [...new Set(items)].map((item) => item.slice(0, 200));
  const lines = (label: string, items: string[]) =>
    items.length
      ? [
          `${label}:`,
          ...items.slice(0, 5).map((item) => `- ${item}`),
          ...(items.length > 5 ? [`- (${items.length - 5} more)`] : []),
        ]
      : [];
  return [
    ...lines('Console errors', unique(observation.consoleErrors)),
    ...lines('Failed requests', unique(observation.networkErrors)),
    ...lines('Dialogs (Bugpatrol accepts each one)', unique(observation.dialogs)),
    ...lines('Left the app (Bugpatrol went back)', unique(observation.leftApp)),
    ...lines(
      'Requests blocked by read-only mode or app.connect.deny (the backend never got them, so an error that the app shows for one is not a bug)',
      observation.blockedWrites ?? [],
    ),
  ];
}

/** The exchange, and the contract of the endpoint that it matches (decision 2). */
function exchangeText(exchange: HttpExchange, contract?: Contract): string {
  if (!contract) return formatHttpExchange(exchange);
  const endpoint = contract.match(exchange.request.method, exchange.request.path);
  return `${formatHttpExchange(exchange)}\n\n${
    endpoint ? expectedContract(endpoint, contract) : 'No endpoint of the contract matches this request.'
  }`;
}

function observationText(observation: Observation, contract?: Contract, persona = false): string {
  // Accessible names can be tooltips the person has never seen. Let the screenshot supply the text.
  const elements = persona
    ? observation.elements
        .filter(
          ({ box }) =>
            box.width > 0 &&
            box.height > 0 &&
            box.x + box.width > 0 &&
            box.y + box.height > 0 &&
            box.x < observation.viewport.width &&
            box.y < observation.viewport.height,
        )
        .map((element) => ({ ...element, name: '', value: undefined }))
    : observation.elements;
  const degraded =
    observation.degradedReason ??
    (observation.capture.kind === 'image' && !observation.terminal && !elements.length
      ? 'empty element list'
      : undefined);
  const windows =
    observation.windows
      ?.map((window) => `${window.active ? '*' : ' '} ${window.title} (${window.location})`)
      .join('; ') ?? '(none)';
  const header = [
    `Location: ${observation.location}`,
    `Windows: ${windows}`,
    ...errorLines(observation),
    // One entry, so the line cap below never cuts an exchange: its body has its own cap.
    ...(observation.capture.kind === 'http'
      ? [
          observation.capture.exchange
            ? exchangeText(observation.capture.exchange, contract)
            : 'No response: the last step sent no request. Send one to read the current state.',
        ]
      : []),
    ...(observation.terminal ? terminalLines(observation.terminal) : []),
  ];
  if (degraded) header.push(`Degraded observation: ${degraded}`);
  const available = 130 - header.length - 1;
  const truncated = elements.length > Math.min(117, available);
  const cap = Math.min(117, available - Number(truncated));
  const ordered = truncated ? elements.toSorted((a, b) => Number(b.interactive) - Number(a.interactive)) : elements;
  if (truncated) header.push(`Truncated: showing ${cap} of ${elements.length} elements, interactive first.`);
  return [...header, 'Elements:', ...ordered.slice(0, cap).map(elementLine)].join('\n');
}

function terminalLines(terminal: NonNullable<Observation['terminal']>): string[] {
  if (terminal.screen)
    return [
      `Session: ${terminal.command}`,
      terminal.exitCode === undefined
        ? 'The program is running.'
        : `The program exited with code ${terminal.exitCode}.`,
      'Screen:',
      terminal.output || '(blank)',
    ];
  return [
    `$ ${terminal.command}`,
    terminal.exitCode === undefined ? 'The command did not exit.' : `Exit code: ${terminal.exitCode}`,
    'Output:',
    terminal.output.slice(-8000) || '(none)',
  ];
}

/** The evidence of the last capture: its PNG and a terminal's text, or the redacted exchange of an API. */
export function captureEvidence(session: AgentSession): Evidence | undefined {
  const capture = session.lastObservation?.capture;
  if (capture?.kind === 'http')
    return capture.exchange && { kind: 'http', exchange: session.vars.redact(capture.exchange) as HttpExchange };
  return session.lastCapture
    ? {
        kind: 'image',
        screenshot: session.lastCapture,
        ...(session.lastTerminal ? { terminal: session.lastTerminal } : {}),
      }
    : undefined;
}

async function observe(session: AgentSession, label: string, summary?: string): Promise<ToolResult> {
  const observation = await session.observe();
  const capture = await session.capture(observation, label);
  const contract = session.driver instanceof ApiDriver ? session.driver.policy.contract : undefined;
  return {
    content: [
      ...(observation.capture.kind === 'image' ? [{ type: 'image' as const, png: observation.capture.png }] : []),
      {
        type: 'text',
        text: session.vars.redact(observationText(observation, contract, !!session.workspace.persona)) as string,
      },
    ],
    meta: { summary: summary ?? `Looked at ${observation.title || observation.location}`, capture },
  };
}

/**
 * Where the app is, for loop removal: the screen key plus the element names
 * and the values in its fields, or the text of a terminal.
 * A URL alone is too coarse (a form or a dialog keeps it), and the names also
 * change when the app state changes, e.g. a new row in a list. A field's value
 * is state too: a form that shows an error and is then filled in again is not
 * where it was, and the typing that changed it must stay in the routine.
 */
function locationKey(observation: Observation): string {
  // A terminal has no elements: its text is where it is.
  const names = shortHash(
    observation.terminal?.output ??
      observation.elements
        .map((item) => (item.value === undefined ? item.name : `${item.name}=${item.value}`))
        .sort()
        .join('|'),
  );
  return observation.platform === 'ios' || observation.platform === 'android'
    ? names
    : `${screenKey(observation)}|${names}`;
}

/** Where the app is: the location and the window, since one URL can host two windows. */
function screenKey(observation: Observation): string {
  const active = observation.windows?.find((window) => window.active);
  return `${observation.location}|${active?.title ?? ''}`;
}

function transition(session: AgentSession, to: string): ScreenTransition | undefined {
  const actions = session.trail.slice(session.lastScreenTrailIndex).filter((step) => step.kind !== 'wait');
  if (!session.lastScreenId || session.lastScreenId === to || !actions.length || actions.length > 4) return;
  const last = actions.at(-1)!;
  const kind = actions.some((step) => step.kind === 'open' || step.kind === 'window')
    ? 'open'
    : last.kind === 'back'
      ? 'back'
      : last.kind === 'tap' ||
          last.kind === 'press' ||
          (last.kind === 'type' && last.submit) ||
          (last.kind === 'session' && last.op === 'keys')
        ? 'tap'
        : 'other';
  const label =
    last.kind === 'tap'
      ? (last.target.name ?? last.target.text ?? last.target.testId ?? 'tap')
      : last.kind === 'open'
        ? `open ${last.url}`
        : last.kind === 'window'
          ? `window ${last.match}`
          : last.kind === 'upload'
            ? `upload ${last.file}`
            : last.kind === 'back'
              ? 'back'
              : last.kind === 'press'
                ? `press ${last.key}`
                : last.kind === 'session' && last.op === 'keys'
                  ? `press ${last.keys.join(' ')}`
                  : last.kind === 'type'
                    ? (last.target?.name ?? 'submit')
                    : last.kind;
  const via = (session.vars.redact(label) as string).slice(0, 60);
  return { to, kind, via, steps: actions.length, count: 1, lastSeenAt: new Date().toISOString() };
}

async function arrive(session: AgentSession, to: string, key: string): Promise<void> {
  const edge = transition(session, to);
  if (session.lastScreenId && session.lastScreenId !== to) {
    await session.workspace.upsertScreen({
      id: session.lastScreenId,
      links: [to],
      ...(edge ? { transitions: [edge] } : {}),
      visits: 0,
    });
  }
  session.lastScreenId = to;
  session.lastScreenLocation = key;
  session.lastScreenTrailIndex = session.trail.length;
}

async function arriveAtKnownScreen(session: AgentSession, before?: Observation): Promise<void> {
  const after = session.lastObservation;
  if (!before || !after || screenKey(before) === screenKey(after)) return;
  const screens = (await session.workspace.readAppMap())?.screens ?? [];
  const key = screenKey(after);
  const matches = screens.filter((screen) => (screen.screenKey ?? `${screen.location}|`) === key);
  if (matches.length === 1) await arrive(session, matches[0]!.id, key);
}

/**
 * The last recorded screen, but only if the app is still on it. After a
 * window switch or a navigation with no record_screen, a report names no
 * screen rather than the wrong one.
 */
function currentScreenId(session: AgentSession): string | undefined {
  const observation = session.lastObservation;
  if (!observation || !session.lastScreenLocation) return session.lastScreenId;
  return screenKey(observation) === session.lastScreenLocation ? session.lastScreenId : undefined;
}

/** One sentence for the activity feed, named by what a person would see. */
function describe(session: AgentSession, action: DriverAction): string {
  const named = (ref?: string) => {
    const element = ref ? session.lastObservation?.elements.find((item) => item.ref === ref) : undefined;
    return element ? `"${element.name}"` : 'the screen';
  };
  switch (action.kind) {
    case 'tap':
      return `Tapped ${named(action.ref)}`;
    case 'type':
      return `Typed into ${named(action.ref)}`;
    case 'press':
      return `Pressed ${action.key}`;
    case 'scroll':
      return `Scrolled ${action.direction}`;
    case 'back':
      return 'Went back';
    case 'open':
      return 'Opened a link';
    case 'wait':
      return `Waited ${Math.round(action.ms / 1000)}s`;
    case 'window':
      return `Switched to the "${action.match}" window`;
    case 'upload':
      return `Uploaded a sample ${action.file} file to ${named(action.ref)}`;
    case 'viewport':
      return `Set the viewport to ${action.width}x${action.height}`;
    case 'request':
      return `${action.method} ${session.vars.redact(action.url)}`;
    case 'run':
      return `Ran ${session.vars.redact(action.command)}`;
    case 'session':
      return session.vars.redact(stepWords(action)) as string;
  }
}

async function act(session: AgentSession, action: DriverAction, recorded?: RoutineStep): Promise<ToolResult> {
  const version = session.driver!.controlVersion;
  const before = session.lastObservation;
  const replacement = 'ref' in action ? resolveOldRef(session, action.ref) : undefined;
  if (replacement && 'ref' in action) action = { ...action, ref: replacement.ref };
  const summary = describe(session, action);
  const result = await session.act(action);
  if (!result.ok) return failed(session, result.error ?? 'Action failed', summary);
  session.vars.capture(result.captures);
  const settled = await session.settle();
  const viewed = await observe(session, action.kind, summary);
  if (version !== session.driver!.controlVersion)
    return failed(session, 'Human takeover interrupted this action. Look again; start a new routine.', summary);
  if (recorded ?? result.step)
    session.recordStep({
      ...(recorded ?? result.step)!,
      ...(result.accessibilityOnly && { accessibilityOnly: true }),
      at: locationKey(session.lastObservation!),
    });
  await arriveAtKnownScreen(session, before);
  if (replacement) viewed.content.unshift({ type: 'text', text: replacement.message });
  if (!settled.stable)
    viewed.content.unshift({
      type: 'text',
      text: 'The screen was still changing when this was taken. Wait for it (wait_for in a terminal) before you judge it.',
    });
  return viewed;
}

function resolveOldRef(session: AgentSession, ref?: string): { ref: string; message: string } | undefined {
  if (session.workspace.persona || !ref || session.lastObservation?.elements.some((item) => item.ref === ref)) return;
  const old = session.previousObservation?.elements.find((item) => item.ref === ref);
  if (!old) return;
  const matches =
    session.lastObservation?.elements.filter((item) => item.role === old.role && item.name === old.name) ?? [];
  const center = (box: UiElement['box']) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const from = center(old.box);
  const nearest = matches
    .map((item) => ({ item, distance: Math.hypot(center(item.box).x - from.x, center(item.box).y - from.y) }))
    .sort((a, b) => a.distance - b.distance)[0];
  if (!nearest || (matches.length > 1 && nearest.distance > 100)) return;
  return {
    ref: nearest.item.ref,
    message: `Ref ${ref} was from an older screen; used ${nearest.item.ref} (${JSON.stringify(old.name)}).`,
  };
}

/**
 * A failed action returns the screen as it is now, not only the error. The
 * usual cause is a ref from an older list, and without the new list the
 * model spends its next step on `look`.
 */
async function failed(session: AgentSession, error: string, summary: string): Promise<ToolResult> {
  const current = await observe(session, 'failed', `${summary}: failed`);
  session.dropFailedActionErrors();
  const hint = /unknown element ref/i.test(error)
    ? ' The screen changed since that list. Use a ref from the list below.'
    : '';
  return {
    content: [{ type: 'text', text: `Error: ${error}.${hint}` }, ...current.content],
    isError: true,
    meta: current.meta,
  };
}

async function saveRoutine(
  session: AgentSession,
  id: string,
  description: string,
  screenId?: string,
  assertions = new Map<RoutineStep, Assertion[]>(),
  options: { requireSteps?: boolean } = {},
): Promise<{ routine: Routine; flattenedFrom?: number; warning?: string } | { refused: string }> {
  const prior = await session.workspace.readRoutine(id);
  const now = new Date().toISOString();
  const trail = session.trail.slice(session.anchor.index);
  const sliced = trail.map((step) => (assertions.has(step) ? { ...step, assert: assertions.get(step) } : step));
  const compactedSlice = compactSteps(sliced);
  if (options.requireSteps && compactedSlice.length === 0) {
    if (session.anchor.routineId === id) {
      return {
        refused: `nothing recorded since replaying ${id}; the routine was replayed, not walked, so ${id} was left unchanged.`,
      };
    }
    if (session.anchor.routineId) {
      return {
        refused: `nothing recorded since ${session.anchor.routineId}; walk the steps before calling save_routine.`,
      };
    }
    return { refused: 'no actions recorded since the last anchor; walk the steps before calling save_routine.' };
  }
  let steps = sliced;
  let requires = session.anchor.routineId && session.anchor.routineId !== id ? [session.anchor.routineId] : [];
  const chain: Routine[] = [];
  const seen = new Set([id]);
  let parent = requires[0];
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const routine = await session.workspace.readRoutine(parent);
    if (!routine) break;
    chain.unshift(routine);
    parent = routine.requires?.[0];
  }
  const flattenedFrom = chain.length > 2 ? chain.length + 1 : undefined;
  if (flattenedFrom) {
    requires = [chain[0]!.id];
    steps = [...chain.slice(1).flatMap((routine) => routine.steps), ...steps];
  }
  const compacted = compactSteps(steps);
  if (options.requireSteps && compacted.length === 0) {
    return { refused: 'no actions recorded since the last anchor; walk the steps before calling save_routine.' };
  }
  const replaces = session.anchor.routineId === id;
  const preservePrior =
    replaces &&
    compactedSlice.length === 0 &&
    prior !== undefined &&
    (prior.steps.length > 0 || (prior.requires?.length ?? 0) > 0);
  const savedSteps = preservePrior ? prior.steps : compacted;
  const savedRequires = preservePrior ? (prior.requires ?? []) : requires;
  if (!preservePrior) {
    const kept = new Set(compacted);
    const imported = new Map<RoutineStep, RoutineStep>();
    if (flattenedFrom) {
      for (const parent of chain.slice(1)) {
        const originals = session.savedRoutineSteps.get(parent.id) ?? [];
        parent.steps.forEach((step, index) => {
          const original = originals[index];
          if (original) imported.set(original, step);
        });
      }
    }
    const inSlice = new Set(trail);
    const inRoutine = new Set(trail.filter((_, index) => kept.has(sliced[index]!)));
    // Saved over the routine that it continues, the routine no longer holds what came before this slice.
    session.keepErrors((step) => {
      if (step && imported.has(step)) return kept.has(imported.get(step)!);
      return step && inSlice.has(step) ? inRoutine.has(step) : !replaces;
    });
    session.savedRoutineSteps.set(
      id,
      compacted.map((step) => {
        const trailIndex = sliced.indexOf(step);
        if (trailIndex >= 0) return trail[trailIndex]!;
        return [...imported].find(([, saved]) => saved === step)?.[0] ?? step;
      }),
    );
  }
  const routine: Routine = {
    version: 1,
    id,
    description,
    platform: session.config.app.platform,
    requires: savedRequires,
    steps: savedSteps,
    screenId,
    expect: endState(session),
    createdAt: prior?.createdAt ?? now,
    updatedAt: now,
  };
  await session.workspace.saveRoutine(routine);
  session.anchor = { routineId: id, index: session.trail.length };
  const warning = portabilityWarning(routine, session.root);
  if (warning) session.emit({ kind: 'error', summary: warning });
  return { routine, flattenedFrom, warning };
}

/**
 * Up to six names that identify where the routine ended. Test ids first, as
 * the most stable; names with digits are left out, because times, counts and
 * dates change between runs, and so are loading placeholders.
 */
function endState(session: AgentSession): Routine['expect'] {
  const elements = session.lastObservation?.elements ?? [];
  // A loading state is on the way to the end, not the end itself.
  const transient = (name: string) => /skeleton|spinner|loading|opening|please wait/i.test(name);
  const stable = (name: string) => name.length > 1 && name.length <= 60 && !/\d/.test(name) && !transient(name);
  const byTestId = elements.filter((item) => item.testId && !transient(item.testId)).map((item) => item.testId!);
  const byName = elements.filter((item) => item.interactive && stable(item.name)).map((item) => item.name);
  const names = [...new Set([...byTestId, ...byName])].slice(0, 6);
  return names.length ? { elements: names } : undefined;
}

function compactSteps(steps: RoutineStep[]): RoutineStep[] {
  const compacted: RoutineStep[] = [];
  for (const step of steps) {
    if (step.kind === 'wait') continue;
    // Each command and each key counts: two presses of j move twice.
    if (step.kind === 'request' || step.kind === 'run' || step.kind === 'session') {
      compacted.push(step);
      continue;
    }
    const previous = compacted.at(-1);
    if (previous && sameStep(previous, step)) continue;
    compacted.push(step);
    if (step.at) {
      // A detour: the app left this place and came back to it unchanged. The
      // steps after the first visit add nothing. Steps that stay in one place
      // (typing into a form) are not a detour.
      const earlier = compacted.findIndex((item) => item.at === step.at);
      const left = earlier >= 0 && compacted.slice(earlier + 1, -1).some((item) => item.at !== step.at);
      if (left) compacted.splice(earlier + 1);
    }
  }
  // A command that only shows something leaves nothing behind for the next
  // step, so only the last one counts: the explorer's reads of the source
  // are not how the app reaches this state.
  return compacted.filter((step, index) => index === compacted.length - 1 || !showsOnly(step));
}

/** Programs that print what they are given and change nothing. */
const READERS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'ls',
  'tree',
  'pwd',
  'echo',
  'printf',
  'grep',
  'egrep',
  'rg',
  'ag',
  'find',
  'fd',
  'wc',
  'file',
  'stat',
  'du',
  'which',
  'nl',
  'sort',
  'uniq',
  'cut',
  'tr',
  'column',
  'jq',
  'diff',
  'true',
]);
/** git subcommands that only read the repository. `branch` reads only with a list flag. */
const GIT_READERS = new Set(['log', 'show', 'diff', 'status', 'grep', 'blame', 'ls-files', 'rev-parse']);
/**
 * Options that make a reading git subcommand write a file or run a program:
 * `--output=<file>`, `--ext-diff`, and `-O`/`--open-files-in-pager` of grep.
 * git accepts any unambiguous prefix of a long option, so a prefix counts too.
 */
const GIT_WRITING_OPTIONS = ['--output', '--ext-diff', '--open-files-in-pager'];
const gitWrites = (arg: string) => {
  const name = arg.split('=')[0]!;
  if (/^-[^-]*O/.test(name)) return true;
  return name.length > 2 && GIT_WRITING_OPTIONS.some((option) => option.startsWith(name));
};
/** `git branch` lists only with these flags: any other word makes or moves a branch. */
const BRANCH_LIST_FLAGS =
  /^--(list|show-current|contains|merged|no-merged|points-at|sort|format|verbose|all|remotes)$|^-[alrv]+$/;

/**
 * The longest a `wait_for` may take: the command time limit of the config, up
 * to the ten minutes its schema allows, and never more than the caller asked.
 */
export function waitTimeoutMs(limitMs: number, requested?: unknown): number {
  const limit = Math.min(600_000, limitMs);
  return Math.max(0, Math.min(limit, Number(requested ?? 5000) || 5000));
}

/**
 * Whether a `run` step only shows something: every command in it is a reader,
 * `sed` only prints, and nothing is redirected into a file. Anything unsure
 * counts as a change, so a routine never loses a step that sets up state.
 */
export function showsOnly(step: RoutineStep): boolean {
  if (step.kind !== 'run' || step.input) return false;
  const command = step.command.replace(/\d?>\s*\/dev\/null|\d>&\d/g, '');
  // `<(cmd)` and `>(cmd)` run a command, and a redirect or substitution writes something.
  if (/>|\$\(|`|<\(/.test(command)) return false;
  return command.split(/&&|\|\||[;|&\n]/).every((part) => {
    const [program = '', ...args] = part.trim().split(/\s+/);
    if (program === '') return true;
    // Only a sed script that prints lines is a read, such as `-n 300,420p` or `-n '/re/p'`. Anything
    // else may write a file or run a command: `1w out`, `s/a/b/w out`, `1e cmd`, `-i`.
    if (program === 'sed') {
      const flags = args.filter((arg) => arg.startsWith('-'));
      if (!flags.some((flag) => /^-[Ern]*n/.test(flag)) || flags.some((flag) => !/^-[Ern]+$/.test(flag))) return false;
      const script = args.find((arg) => !arg.startsWith('-'))?.replace(/^(['"])(.*)\1$/, '$2') ?? '';
      return /^((\d+|\$|\/[^/]*\/)(,(\d+|\$|\/[^/]*\/))?)?p$/.test(script);
    }
    if (program === 'find') return !args.some((arg) => /^-(delete|exec|execdir|ok|fprint|fls)/.test(arg));
    // fd runs a program with `-x`/`--exec` and `-X`/`--exec-batch`, also in a bundle such as `-Hx`.
    if (program === 'fd') return !args.some((arg) => /^--exec|^-[^-]*[xX]/.test(arg));
    if (program === 'sort') return !args.some((arg) => /^-\w*o|^--output/.test(arg));
    // `uniq in out` writes out; a lone `uniq` or `uniq in` only prints.
    if (program === 'uniq') return args.filter((arg) => !arg.startsWith('-')).length < 2;
    // `tree -o file` writes file.
    if (program === 'tree') return !args.some((arg) => /^-\w*o|^--output/.test(arg));
    if (program === 'git') {
      const sub = args.find((arg) => !arg.startsWith('-')) ?? '';
      if (sub === 'branch') return args.slice(1).every((arg) => BRANCH_LIST_FLAGS.test(arg));
      return GIT_READERS.has(sub) && !args.some(gitWrites);
    }
    return READERS.has(program);
  });
}

function sameStep(left: RoutineStep, right: RoutineStep): boolean {
  return stepSignature(left) === stepSignature(right);
}

function locatorSignature(locator?: Locator): string {
  if (!locator) return '';
  if (locator.testId) return `id:${locator.testId}`;
  if (locator.role && locator.name) return `role:${locator.role}:${locator.name}`;
  if (locator.text) return `text:${locator.text}`;
  if (locator.selector) return `selector:${locator.selector}`;
  return `point:${locator.point?.x},${locator.point?.y}`;
}

function stepSignature(step: RoutineStep): string {
  if (step.kind === 'tap') return `tap:${locatorSignature(step.target)}:${step.dialog ?? 'accept'}`;
  if (step.kind === 'type') {
    return `type:${locatorSignature(step.target)}:${step.value}:${Boolean(step.submit)}:${Boolean(step.append)}`;
  }
  if (step.kind === 'scroll') {
    return `scroll:${locatorSignature(step.target)}:${step.direction}`;
  }
  if (step.kind === 'press') return `press:${step.key}`;
  if (step.kind === 'open') return `open:${step.url}`;
  if (step.kind === 'window') return `window:${step.match}`;
  if (step.kind === 'viewport') return `viewport:${step.width}x${step.height}`;
  if (step.kind === 'upload') return `upload:${locatorSignature(step.target)}:${step.file}`;
  if (step.kind === 'request' || step.kind === 'run' || step.kind === 'session') return JSON.stringify(step);
  return step.kind;
}

/** The case that the last request of the explorer tests, as it named it. */
function testedCase(session: AgentSession): SweepCaseId | undefined {
  const step = session.trail.findLast((item) => item.kind === 'request');
  return step && responses.get(step)?.case;
}

/**
 * The statuses that the spec declares for the endpoint of the last exchange,
 * so a judge reads what the contract establishes before it accepts a claimed status.
 */
function declaredStatuses(session: AgentSession, api: ApiDriver): string | undefined {
  const exchange = session.lastObservation?.capture.kind === 'http' && session.lastObservation.capture.exchange;
  if (!exchange) return undefined;
  const { contract } = api.policy;
  const endpoint = contract.match(exchange.request.method, exchange.request.path);
  if (!endpoint) return undefined;
  const operation = resolvePointer(contract.doc, endpoint.specRef)?.value as { responses?: object } | undefined;
  const statuses = Object.keys(operation?.responses ?? {});
  const errors = contract.errors.statuses.length ? `; connect.errors: ${contract.errors.statuses.join(', ')}` : '';
  return `Declared statuses of ${endpoint.key}: ${statuses.join(', ') || 'none'}${errors}.`;
}

/** The request steps since the last anchor: the ones that save_routine numbers from 1. */
const pendingRequests = (session: AgentSession) =>
  session.trail.slice(session.anchor.index).filter((step) => step.kind === 'request');

type RequestStep = Extract<RoutineStep, { kind: 'request' }>;

/**
 * The step to record for a request, with each path parameter that holds an id
 * from an earlier response of this routine as a placeholder, and a capture on
 * that earlier request. A literal is an id this build made, and a replay on
 * another build asks for an id that build never made. The response body is the
 * exchange's, redacted as the driver redacts a capture, so the pointer resolves on replay.
 */
function captureEarlierIds(
  session: AgentSession,
  contract: Contract,
  url: string,
  step: RequestStep,
): { recorded: RequestStep; apply: () => void } {
  const noop = { recorded: step, apply: () => undefined };
  const endpoint = contract.match(step.method, url);
  const parts = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)?([^?#]*)(.*)$/is.exec(step.url);
  if (!endpoint || !parts) return noop;
  const template = endpoint.template.split('/');
  const segments = (parts[2] ?? '').split('/');
  if (template.length !== segments.length) return noop;
  // The first response that holds the id is the one that made it.
  const earlier = pendingRequests(session) as RequestStep[];
  const taken = new Set([
    ...session.vars.names(),
    ...earlier.flatMap((item) => Object.keys(item.capture ?? {})),
    ...Object.keys(step.capture ?? {}),
  ]);
  const pendingCaptures = new Map<RequestStep, Record<string, string>>();
  const newVars: Record<string, string> = {};
  for (const [index, name] of template.entries()) {
    const param = /^\{([^{}]+)\}$/.exec(name)?.[1];
    const segment = segments[index]!;
    // A replay puts a captured value into the path as it is, so an escaped segment stays literal.
    if (!param || segment.includes('{{') || segment.includes('%')) continue;
    for (const [sourceIndex, source] of earlier.entries()) {
      const exchange = responses.get(source)?.observation.capture;
      const response = exchange?.kind === 'http' ? exchange.exchange?.response : undefined;
      const body = response && response.status >= 200 && response.status < 400 ? response.body : undefined;
      const pointer = body === undefined ? undefined : idPointer(parseJson(body), param, segment);
      if (pointer === undefined) continue;
      const sourceCaptures = { ...source.capture, ...pendingCaptures.get(source) };
      let capture = Object.entries(sourceCaptures).find(([, at]) => at === pointer)?.[0];
      // A later request may reuse the same capture name and overwrite its
      // value. Keep a fresh name for this earlier response in that case.
      if (capture && earlier.slice(sourceIndex + 1).some((later) => capture! in (later.capture ?? {}))) {
        capture = undefined;
      }
      if (!capture) {
        const base = `RESPONSE_${param.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
        capture = base;
        for (let n = 2; taken.has(capture); n++) capture = `${base}_${n}`;
        taken.add(capture);
        pendingCaptures.set(source, { ...pendingCaptures.get(source), [capture]: pointer });
        newVars[capture] = segment;
      }
      segments[index] = `{{${capture}}}`;
      break;
    }
  }
  return {
    recorded: { ...step, url: `${parts[1] ?? ''}${segments.join('/')}${parts[3] ?? ''}` },
    apply: () => {
      for (const [source, added] of pendingCaptures) {
        source.capture = { ...source.capture, ...added };
      }
      if (Object.keys(newVars).length) session.vars.capture(newVars);
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function normalizeKey(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z](?!$))/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

function isIdKey(normalized: string): boolean {
  return /(?:^|_)(?:id|uuid|guid)$/.test(normalized);
}

/**
 * How closely an object property name matches `param` as an identifier field:
 * 1 = exact/normalized param match or `id`;
 * 2 = qualified suffix of `param` (e.g. `room_thread_id` for `thread_id` or `id`);
 * 3 = any other id-named field (e.g. `parent_id`, `thread_uuid`);
 * 0 = not an id field (e.g. `name`, `status`, `valid`).
 */
function idKeyRank(key: string, param: string, arrayItem = false): 0 | 1 | 2 | 3 {
  const normKey = normalizeKey(key);
  const normParam = normalizeKey(param);
  const candidate = arrayItem ? normKey.replace(/(?:^|_)(?:ids|uuids|guids)$/, (m) => m.slice(0, -1)) : normKey;
  if (!arrayItem && (key === param || candidate === normParam || candidate === 'id')) return 1;
  if (arrayItem && (normKey === `${normParam}s` || candidate === normParam || candidate === 'id')) return 1;
  if (normParam && (candidate.endsWith(`_${normParam}`) || (arrayItem && normKey.endsWith(`_${normParam}s`)))) return 2;
  if (isIdKey(candidate)) return 3;
  return 0;
}

/**
 * The JSON pointer of the best id in `value` that reads as `wanted`, breaking
 * ties in document order. An id is a property named as the path parameter, `id`,
 * a qualified suffix of the parameter (such as `room_thread_id` for `thread_id`),
 * or another id-named property (such as `parent_id` or `thread_ids[0]`): a status
 * or a name that happens to equal the segment is not where it came from.
 */
function idPointer(value: unknown, param: string, wanted: string): string | undefined {
  let best: { rank: number; pointer: string } | undefined;
  const walk = (node: unknown, at: string, arrayKey?: string): boolean => {
    if (!node || typeof node !== 'object') return false;
    const isArr = Array.isArray(node);
    for (const [key, item] of Object.entries(node)) {
      const pointer = `${at}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      const scalar = typeof item === 'string' || typeof item === 'number';
      if (scalar && item !== '[redacted]' && String(item) === wanted) {
        const rank = isArr ? (arrayKey ? idKeyRank(arrayKey, param, true) : 0) : idKeyRank(key, param, false);
        if (rank > 0 && (!best || rank < best.rank)) {
          best = { rank, pointer };
          if (rank === 1) return true;
        }
      } else if (item && typeof item === 'object') {
        if (walk(item, pointer, !isArr && Array.isArray(item) ? key : undefined)) return true;
      }
    }
    return false;
  };
  walk(value, '');
  return best?.pointer;
}

/**
 * The assertions of save_routine on the requests since the last anchor. Each
 * one must hold on the response that the explorer saw, so a saved routine
 * does not fail on its first replay. Returns the reason when one does not.
 */
function stepAssertions(session: AgentSession, input: unknown): Map<RoutineStep, Assertion[]> | string {
  const parsed = stepAssertionsSchema.safeParse(input ?? []);
  if (!parsed.success) return `the assertions are not valid: ${parsed.error.issues[0]?.message}`;
  const requests = pendingRequests(session);
  const contract = session.driver instanceof ApiDriver ? session.driver.policy.contract : undefined;
  const assertions = new Map<RoutineStep, Assertion[]>();
  for (const { request, ...rest } of parsed.data) {
    const assertion = rest as Assertion;
    const step = requests[request - 1];
    const seen = step && responses.get(step);
    if (!step || !seen) return `request ${request} is not one of the ${requests.length} request(s) of this routine`;
    const failed = checkAssertions([assertion], seen.observation, { raw: seen.raw, contract }).find((r) => !r.ok);
    if (failed) return `request ${request}: ${assertionWords(failed, true)}`;
    assertions.set(step, [...(assertions.get(step) ?? []), assertion]);
  }
  return assertions;
}

/**
 * The coverage cell of an explorer request: the contract verdict of the
 * response, under the case that the explorer names, with the saved exchange.
 * A declared error status also covers its own column, as in the sweep. A
 * failure keeps the `repeats` of the sweep cell that it replaces. An event
 * stream, or a request that matches no endpoint, records nothing.
 */
async function recordCell(session: AgentSession, api: ApiDriver, url: string, id: SweepCaseId): Promise<void> {
  const observation = session.lastObservation;
  const exchange = observation?.capture.kind === 'http' ? observation.capture.exchange : undefined;
  const response = exchange?.response;
  const { contract } = api.policy;
  const endpoint = exchange && contract.match(exchange.request.method, url);
  if (!observation || !response || response.stream || !endpoint) return;
  const results = checkAssertions([{ kind: 'contract' }], observation, { raw: api.lastRaw(), contract });
  const failed = [...new Set(results.filter((result) => !result.ok).map((result) => assertionId(result.assertion)))];
  const coverage = (await session.workspace.readCoverage()) ?? { version: 1, cells: {} };
  const cells = coverageCells({
    endpoint: endpoint.key,
    case: id,
    status: response.status,
    declared: results.some((r) => r.assertion.kind === 'contract' && r.assertion.check === 'status' && r.ok),
    failed,
    repeats: coverage.cells[caseKey(endpoint.key, id)]?.repeats,
    exchange: session.lastCapture,
    at: new Date().toISOString(),
  });
  for (const cell of cells) coverage.cells[caseKey(cell.endpoint, cell.case)] = cell;
  await session.workspace.writeCoverage(coverage);
}

const ACCESSIBILITY_PAGE_CHARS = 8000;

function accessibilityTool(session: AgentSession, readSnapshot: () => Promise<unknown>): Tool {
  let snapshot: { id: string; json: string } | undefined;
  return {
    name: 'accessibility_snapshot',
    description:
      'Read the top-level active document’s computed accessibility tree, including full accessible names and static text. Names derived from editable values are redacted, as are names whose source cannot be verified in closed shadow DOM. Node IDs identify parents within this snapshot. Use look for interactive refs. If the reply starts with Next cursor, pass that cursor to continue the same JSON. Omit cursor for a new snapshot.',
    inputSchema: schema({ cursor: string }),
    async run(input) {
      const cursor = arg(input, 'cursor');
      let offset = 0;
      if (cursor) {
        const [id, position, extra] = cursor.split(':');
        offset = Number(position);
        if (
          !snapshot ||
          id !== snapshot.id ||
          extra !== undefined ||
          !Number.isSafeInteger(offset) ||
          offset <= 0 ||
          offset >= snapshot.json.length
        ) {
          return { ...text('Invalid or expired snapshot cursor. Omit cursor to read a new snapshot.'), isError: true };
        }
      } else {
        const json = JSON.stringify(session.vars.redact(await session.driverCall(readSnapshot)));
        snapshot = { id: randomUUID(), json };
      }
      const { id, json } = snapshot;
      if (json.length - offset <= ACCESSIBILITY_PAGE_CHARS) return text(json.slice(offset));
      const header = (end: number) => `Next cursor: ${id}:${end}\n`;
      let end = offset + ACCESSIBILITY_PAGE_CHARS - header(json.length).length;
      // Keep a UTF-16 surrogate pair intact across tool messages.
      if ((json.codePointAt(end - 1) ?? 0) > 0xffff) end--;
      return text(header(end) + json.slice(offset, end));
    },
  };
}

/**
 * Tool calls operate on refs; only replayable locators and placeholders enter routines.
 * `replay` goes to each run_routine replay: a build that is not the main build
 * passes `save: false`, so a routine that it breaks does not look broken on main.
 */
export function explorerTools(
  session: AgentSession,
  opts: { replay?: Parameters<typeof replayRoutine>[2] } = {},
): Tool[] {
  const api = session.driver instanceof ApiDriver ? session.driver : undefined;
  const browser = session.driver?.platform === 'web' || session.driver?.platform === 'electron';
  const accessibilitySnapshot = session.driver?.accessibilitySnapshot?.bind(session.driver);
  const cli = session.driver?.platform === 'cli';
  const tools: Tool[] = [
    ...(session.driver?.platform === 'desktop'
      ? [
          {
            name: 'tap_point',
            description:
              'Tap an explicit point in the latest native window screenshot when no semantic ref can reach the control. Coordinates are screenshot pixels. Recorded and replayed as degraded; never a fallback from an ambiguous ref.',
            inputSchema: schema({ x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 } }, ['x', 'y']),
            run(input: Record<string, unknown>) {
              const point = z
                .object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
                .parse(input);
              return act(session, { kind: 'tap', locator: { point } });
            },
          },
        ]
      : []),
    ...(api
      ? [
          {
            name: 'request',
            description:
              'Send an HTTP request to the configured API origin. The configured credentials go with it. Use {{NAME}} placeholders for other secrets. Only the listed methods can run, and denied endpoints are refused; redirects are not followed. Returns the HTTP exchange and the expected contract of the endpoint, not an application screenshot.',
            inputSchema: schema(
              {
                method: { type: 'string', enum: api.policy.allowedMethods },
                url: string,
                headers: { type: 'object', additionalProperties: string },
                body: string,
                capture: {
                  type: 'object',
                  additionalProperties: string,
                  description:
                    'Map RESPONSE_NAME variables to JSON pointers in the response, e.g. {RESPONSE_THREAD_ID: "/result/id"}. Use explicit {{RESPONSE_NAME}} placeholders in later URLs/bodies. A path parameter that holds an id an earlier response of the routine gave (a property named as the parameter, id, or another id field) is recorded as a capture of that response; any other literal remains literal on replay. Credential fields cannot be captured.',
                },
                case: {
                  type: 'string',
                  enum: REQUEST_CASES,
                  description:
                    'The case that this request tests, for the coverage of the endpoint. Default: other-user when as is other, else ok.',
                },
                ...(api.credentialSets.includes('other')
                  ? {
                      as: {
                        type: 'string',
                        enum: ['self', 'other'],
                        description:
                          'Whose credentials to send. other is a second user: use it on data of the first user. Default: self.',
                      },
                    }
                  : {}),
              },
              ['method', 'url'],
            ),
            async run(input: Record<string, unknown>) {
              const { case: given, ...request } = input;
              const id = z.enum(REQUEST_CASES).optional().parse(given);
              const parsed = apiRequestSchema.parse(request);
              const resolved = apiRequestSchema.parse(session.vars.redact(parsed));
              const action: Extract<DriverAction, { kind: 'request' }> = {
                kind: 'request',
                ...resolved,
                url: session.vars.resolve(parsed.url),
                headers: parsed.headers
                  ? Object.fromEntries(
                      Object.entries(parsed.headers).map(([name, value]) => [name, session.vars.resolve(value)]),
                    )
                  : undefined,
                body: parsed.body === undefined ? undefined : session.vars.resolve(parsed.body),
              };
              const length = session.trail.length;
              const { recorded, apply } = captureEarlierIds(session, api.policy.contract, action.url, {
                kind: 'request',
                ...resolved,
              });
              const result = await act(session, action, recorded);
              if (result.isError || session.trail.length === length) return result;
              apply();
              const named = id ?? (parsed.as === 'other' ? 'other-user' : 'ok');
              responses.set(session.trail.at(-1)!, {
                observation: session.lastObservation!,
                raw: api.lastRaw(),
                case: named,
              });
              await recordCell(session, api, action.url, named);
              result.content.push({
                type: 'text',
                text: `This is request ${pendingRequests(session).length} of the routine in progress.`,
              });
              return result;
            },
          },
        ]
      : []),
    ...(cli
      ? [
          {
            name: 'run_command',
            description:
              'Run one command in a terminal, from the root of the source, until it exits. Use {{NAME}} placeholders for credentials; ${name} is left to the shell. input: text typed into the command when it starts, a line for each prompt. Returns the screen, the exit code, and the output. For a program that stays open, such as a full screen terminal UI, use start_session. A command that starts a program outside this terminal, such as tmux or screen, is refused.',
            inputSchema: schema({ command: string, input: string }, ['command']),
            async run(input: Record<string, unknown>) {
              const command = arg(input, 'command');
              const typed = input.input === undefined ? undefined : arg(input, 'input');
              if (!command.trim()) return { ...text('Give the command to run.'), isError: true };
              const recorded = session.vars.redact({ command, ...(typed ? { input: typed } : {}) }) as {
                command: string;
                input?: string;
              };
              return act(
                session,
                {
                  kind: 'run',
                  command: session.vars.resolve(command),
                  ...(typed ? { input: session.vars.resolve(typed) } : {}),
                },
                { kind: 'run', ...recorded },
              );
            },
          },
          {
            name: 'start_session',
            description:
              'Start a program that stays open, such as a full screen terminal UI, in a terminal from the root of the source. It runs until stop_session, or until start_session starts another. Use {{NAME}} placeholders for credentials. Returns the screen of the program.',
            inputSchema: schema({ command: string }, ['command']),
            run(input: Record<string, unknown>) {
              const command = arg(input, 'command');
              if (!command.trim()) return Promise.resolve({ ...text('Give the command to start.'), isError: true });
              return act(
                session,
                { kind: 'session', op: 'start', command: session.vars.resolve(command) },
                { kind: 'session', op: 'start', command: session.vars.redact(command) as string },
              );
            },
          },
          {
            name: 'wait_for',
            description:
              'Wait until text is on the screen of the session, for a program that is slow to draw. With no text, wait until the screen stops changing. Fails when the time runs out.',
            inputSchema: schema({
              text: string,
              timeoutMs: { type: 'number', description: 'Default: 5000. At most the command time limit.' },
            }),
            run(input: Record<string, unknown>) {
              // The command time limit is the longest a wait can take, and the
              // schema allows up to ten minutes: honour a configured limit above
              // a minute instead of capping every wait at 60 s.
              const timeoutMs = waitTimeoutMs(session.config.app.connect.cli.timeoutMs, input.timeoutMs);
              const wanted = input.text === undefined || input.text === '' ? undefined : arg(input, 'text');
              return act(
                session,
                {
                  kind: 'session',
                  op: 'wait',
                  timeoutMs,
                  ...(wanted === undefined ? {} : { text: session.vars.resolve(wanted) }),
                },
                {
                  kind: 'session',
                  op: 'wait',
                  timeoutMs,
                  ...(wanted === undefined ? {} : { text: session.vars.redact(wanted) as string }),
                },
              );
            },
          },
          {
            name: 'resize',
            description:
              'Resize the terminal of the session, for example to a narrow 60 by 20 to see how the layout copes. The program gets the new size as a real terminal gives it.',
            inputSchema: schema(
              {
                cols: { type: 'integer', minimum: 20, maximum: 500 },
                rows: { type: 'integer', minimum: 5, maximum: 200 },
              },
              ['cols', 'rows'],
            ),
            run(input: Record<string, unknown>) {
              const size = z
                .object({ cols: z.number().int().min(20).max(500), rows: z.number().int().min(5).max(200) })
                .parse(input);
              return act(session, { kind: 'session', op: 'resize', ...size });
            },
          },
          {
            name: 'stop_session',
            description: 'Stop the program of the session, and every process that it started.',
            inputSchema: schema({}),
            run: () => act(session, { kind: 'session', op: 'stop' }),
          },
        ]
      : []),
    api
      ? {
          name: 'look',
          description:
            'Show the last exchange again. pointer: a JSON pointer into the body of the last response, such as ' +
            '/result/0, to read a part of it past the body cut, without sending the request again.',
          inputSchema: schema({ pointer: string }),
          async run(input) {
            const pointer = arg(input, 'pointer');
            if (!pointer) return observe(session, 'look');
            const response =
              session.lastObservation?.capture.kind === 'http' && session.lastObservation.capture.exchange?.response;
            if (!response) return { ...text('No response yet: send a request first.'), isError: true };
            if (response.tooLarge)
              return {
                ...text(
                  `The body of the last response was over the read limit, so none of it was kept (${response.bytes} bytes or more).`,
                ),
                isError: true,
              };
            let body: unknown;
            try {
              body = JSON.parse(response.body);
            } catch {
              return {
                ...text('The body of the last response is not JSON, so a pointer cannot select a part of it.'),
                isError: true,
              };
            }
            return text(session.vars.redact(formatJsonAt(body, pointer)) as string);
          },
        }
      : {
          name: 'look',
          description: 'Observe the current screen.',
          inputSchema: schema({}),
          run: () => observe(session, 'look'),
        },
    ...(accessibilitySnapshot ? [accessibilityTool(session, accessibilitySnapshot)] : []),
    ...(api
      ? [
          {
            name: 'spec',
            description:
              'Read one part of the OpenAPI spec that Bugpatrol tests against, by JSON pointer, such as ' +
              '/components/schemas/Item or /paths/~1items~1{id}/get ("/" in a path is ~1). Use it rather than a ' +
              'request for the spec document: a response shows only its first 8000 characters, and one over 1 MiB is ' +
              'not kept. A part over the limit names its keys, so the next pointer can go deeper. No pointer: the top level.',
            inputSchema: schema({ pointer: string }),
            async run(input: Record<string, unknown>) {
              return text(session.vars.redact(formatJsonAt(api.policy.contract.doc, arg(input, 'pointer'))) as string);
            },
          },
        ]
      : []),
    {
      name: 'tap',
      description: 'Tap one element by its latest ref.',
      inputSchema: schema(
        { ref: string, ...(browser ? { dialog: { type: 'string', enum: ['accept', 'dismiss'] } } : {}) },
        ['ref'],
      ),
      async run(input) {
        const ref = arg(input, 'ref');
        await session.activity(`Tapping ${ref}`);
        const dialog = browser ? z.enum(['accept', 'dismiss']).optional().parse(input.dialog) : undefined;
        return act(session, { kind: 'tap', ref, ...(dialog ? { dialog } : {}) });
      },
    },
    ...(browser
      ? [
          {
            name: 'set_viewport',
            description:
              'Set the web viewport size in CSS pixels. The change is recorded and replayed with the routine.',
            inputSchema: schema(
              {
                width: { type: 'integer', minimum: 1, maximum: 10000 },
                height: { type: 'integer', minimum: 1, maximum: 10000 },
              },
              ['width', 'height'],
            ),
            run(input: Record<string, unknown>) {
              const { width, height } = z
                .object({
                  width: z.number().int().positive().max(10_000),
                  height: z.number().int().positive().max(10_000),
                })
                .parse(input);
              return act(session, { kind: 'viewport', width, height });
            },
          },
        ]
      : []),
    {
      name: 'type',
      description:
        'Type in a field, preserving {{NAME}} placeholders for secrets. A value the app accepts only once (a username, a slug, a new email) takes {{RUN_ID}}.',
      inputSchema: schema(
        {
          ref: string,
          text: string,
          submit: boolean,
          append: { type: 'boolean', description: 'Add to the text already in the field. Default: replace it.' },
        },
        ['text'],
      ),
      async run(input) {
        const version = session.driver!.controlVersion;
        const before = session.lastObservation;
        const value = arg(input, 'text');
        const replacement = resolveOldRef(session, input.ref as string | undefined);
        const ref = replacement?.ref ?? (input.ref as string | undefined);
        const submit = Boolean(input.submit);
        const append = input.append === true;
        const summary = describe(session, { kind: 'type', ref, value });
        await session.activity('Typing in a field');
        const result = await session.act({
          kind: 'type',
          ref,
          value: session.vars.resolve(value),
          submit,
          append,
        });
        if (!result.ok) return failed(session, result.error ?? 'Action failed', summary);
        await session.settle();
        const viewed = await observe(session, 'type', summary);
        if (version !== session.driver!.controlVersion)
          return failed(session, 'Human takeover interrupted typing. Look again; start a new routine.', summary);
        session.recordStep({
          kind: 'type',
          ...(result.accessibilityOnly && { accessibilityOnly: true }),
          target: result.step?.kind === 'type' ? result.step.target : undefined,
          value: session.vars.redact(value) as string,
          submit,
          ...(append ? { append: true } : {}),
          at: locationKey(session.lastObservation!),
        });
        await arriveAtKnownScreen(session, before);
        if (replacement) viewed.content.unshift({ type: 'text', text: replacement.message });
        return viewed;
      },
    },
    cli
      ? {
          name: 'press',
          description:
            'Send keys to the program of the session, one after the other, like a person types them. Each item is a named key (enter, escape, tab, backspace, delete, space, up, down, left, right, home, end, pageup, pagedown, f1 to f12, shift+tab), ctrl+ a letter (ctrl+p), alt+ a key (alt+x), or else text typed as it is ("hello", {{NAME}} placeholders work). A single character is always text, so "j" is the letter j. Returns the screen.',
          inputSchema: schema({ keys: { type: 'array', items: string, minItems: 1 } }, ['keys']),
          run(input: Record<string, unknown>) {
            const keys = z.array(z.string().min(1)).min(1).parse(input.keys);
            return act(
              session,
              { kind: 'session', op: 'keys', keys: keys.map((key) => session.vars.resolve(key)) },
              { kind: 'session', op: 'keys', keys: keys.map((key) => session.vars.redact(key) as string) },
            );
          },
        }
      : {
          name: 'press',
          description: 'Press one key.',
          inputSchema: schema({ key: string }, ['key']),
          run: (input: Record<string, unknown>) => act(session, { kind: 'press', key: arg(input, 'key') }),
        },
    {
      name: 'scroll',
      description: 'Scroll one direction.',
      inputSchema: schema(
        {
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          ref: string,
        },
        ['direction'],
      ),
      run(input) {
        const direction = input.direction as 'up' | 'down' | 'left' | 'right';
        return act(session, { kind: 'scroll', direction, ref: input.ref as string | undefined });
      },
    },
    {
      name: 'back',
      description: 'Go back.',
      inputSchema: schema({}),
      run: () => act(session, { kind: 'back' }),
    },
    {
      name: 'open',
      description: 'Open a URL or deep link; placeholders resolve only in the driver.',
      inputSchema: schema({ url: string }, ['url']),
      run(input) {
        const url = arg(input, 'url');
        return act(
          session,
          { kind: 'open', url: session.vars.resolve(url) },
          { kind: 'open', url: session.vars.redact(url) as string },
        );
      },
    },
    {
      name: 'wait',
      description: 'Wait up to ten seconds.',
      inputSchema: schema({ seconds: { type: 'number' } }, ['seconds']),
      run(input) {
        const ms = Math.min(10_000, Math.max(0, Number(input.seconds) * 1000));
        return act(session, { kind: 'wait', ms }, { kind: 'wait', ms });
      },
    },
    {
      name: 'record_screen',
      description: session.workspace.persona
        ? 'Capture this screen for this session only.'
        : 'Record this screen and its routine in the app map.',
      inputSchema: schema({ id: string, name: string, description: string }, ['id', 'name', 'description']),
      async run(input) {
        const id = slug(arg(input, 'id'));
        if (session.workspace.persona) {
          const result = await observe(session, id);
          session.lastScreenId = id;
          session.lastScreenLocation = screenKey(session.lastObservation!);
          return result;
        }
        const name = arg(input, 'name');
        const description = arg(input, 'description');
        await session.activity(`Recording ${name}`);
        await session.settle();
        const observation = await session.observe();
        const capture = await session.capture(observation, id);
        const findings = session.config.agents.checks.length
          ? await evaluateScreen(session, {
              screenId: id,
              observation,
              snapshot: session.driver!.snapshot(observation, id),
            })
          : [];
        const previous = session.lastScreenId;
        const edge = transition(session, id);
        const routineId = `screen-${id}`;
        const saved = await saveRoutine(session, routineId, description, id);
        const warning = 'warning' in saved ? saved.warning : undefined;
        await session.workspace.upsertScreen({
          id,
          name,
          description,
          platform: observation.platform,
          location: observation.location,
          screenKey: screenKey(observation),
          routineId,
          lastCapture: capture,
        });
        if (previous && previous !== id) {
          await session.workspace.upsertScreen({
            id: previous,
            links: [id],
            ...(edge ? { transitions: [edge] } : {}),
            visits: 0,
          });
        }
        session.lastScreenId = id;
        session.lastScreenLocation = screenKey(observation);
        session.lastScreenTrailIndex = session.trail.length;
        const screens = (await session.workspace.readAppMap())?.screens ?? [];
        const names = screens.map((screen) => screen.id).join(', ') || id;
        const found = !session.config.agents.checks.length
          ? ''
          : findings.length
            ? ` ${findings.length} automatic finding(s): ${findings.map((item) => item.summary).join('; ')}.`
            : ' No automatic findings.';
        const errors = errorLines(observation);
        session.emit({
          kind: 'screen',
          summary: `Recorded ${name}${findings.length ? ` (${findings.length} automatic finding(s))` : ''}`,
          screenId: id,
          capture,
        });
        return {
          ...text(
            session.vars.redact(
              `Recorded ${name}.${found} Known screens: ${names}${errors.length ? `\n${errors.join('\n')}` : ''}${warning ? `\nWarning: ${warning}` : ''}`,
            ) as string,
          ),
          meta: { summary: '', capture, screenId: id },
        };
      },
    },
    {
      name: 'save_routine',
      description: api
        ? 'Save the requests since the last anchor as a routine. assert: exact checks that a replay runs on a request, ' +
          'by its number in the routine (each request result names it). Kinds: status {value}, contract {check?}, ' +
          'pointer {pointer, equals?} (with no equals: the value exists), header {name, matches (a regular ' +
          'expression)}, schema {ref (a #/components/schemas/... pointer of the spec)}, body-includes and ' +
          'body-excludes {value}. Each check must hold on the response that you saw. A check that fails again on ' +
          'a second replay blocks, so assert only what the contract or the app guide promises.'
        : 'Save actions since the last anchor; use enter-app after sign-in or onboarding.',
      inputSchema: schema(
        {
          id: string,
          description: string,
          ...(api
            ? {
                assert: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      request: { type: 'integer', minimum: 1 },
                      kind: {
                        type: 'string',
                        enum: ['status', 'contract', 'pointer', 'header', 'schema', 'body-includes', 'body-excludes'],
                      },
                      value: { type: ['integer', 'string'] },
                      check: { type: 'string', enum: ['status', 'schema', 'content-type', 'no-5xx'] },
                      pointer: string,
                      equals: { description: 'Any JSON value.' },
                      name: string,
                      matches: string,
                      ref: string,
                    },
                    required: ['request', 'kind'],
                    additionalProperties: false,
                  },
                },
              }
            : {}),
        },
        ['id', 'description'],
      ),
      async run(input) {
        const id = slug(arg(input, 'id'));
        const assertions = stepAssertions(session, input.assert);
        if (typeof assertions === 'string') return { ...text(`Not saved: ${assertions}.`), isError: true };
        const description = arg(input, 'description');
        const saved = await saveRoutine(session, id, description, undefined, assertions, { requireSteps: true });
        if ('refused' in saved) return { ...text(`Not saved: ${saved.refused}`), isError: true };
        const { routine, flattenedFrom, warning } = saved;
        return text(
          `Saved ${routine.id} (requires ${routine.requires?.join(', ') || 'none'}, ${routine.steps.length} steps${flattenedFrom ? `, flattened from a chain of ${flattenedFrom}` : ''}).${warning ? ` Warning: ${warning}` : ''}`,
        );
      },
    },
    {
      name: 'run_routine',
      description: 'Replay a known routine without model navigation.',
      inputSchema: schema({ id: string }, ['id']),
      async run(input) {
        const id = arg(input, 'id');
        const result = await replayRoutine(session, id, opts.replay);
        if (!result.ok) {
          return {
            ...text(`Routine ${id} failed at step ${result.failedStep ?? 'dependency'}: ${result.error}`),
            isError: true,
          };
        }
        session.startFlow(id);
        await session.settle();
        return observe(session, `routine-${id}`, `Replayed the routine ${id}`);
      },
    },
    {
      name: 'report_bug',
      description: api
        ? 'Report a product bug in the last exchange for judge review. Name how a replay can tell that the bug ' +
          'shows, with no one looking, in one or more of: shows (text in the response only while the bug is there), ' +
          'lacks (text that the response should have and lacks), error (part of a network error that you saw). ' +
          'Bugpatrol checks each against the last exchange. One that does not hold is left out and the report goes ' +
          'on without it, so a fix of the bug cannot be proven by a replay.'
        : cli
          ? "Report a visible product bug for judge review. screen_id is the id you gave record_screen for the screen you are on, or 'unrecorded'. " +
            'Name how a replay can tell that the bug shows, with no one looking, in one or both of: shows (text in the ' +
            'terminal only while the bug is there, like "NaN", an error message or a line of a stack trace), lacks ' +
            '(text that the terminal should show and lacks). Bugpatrol checks each against this terminal. One that ' +
            'does not hold is left out and the report goes on without it, so a fix of the bug cannot be proven by a replay.'
          : "Report a visible product bug for judge review. screen_id is the id you gave record_screen for the screen you are on, or 'unrecorded'. " +
            'Name how a replay can tell that the bug shows, with no one looking, in one or more of: shows (text on this ' +
            'screen only while the bug is there, like "NaN" or an error message), lacks (text that this screen should ' +
            'have and lacks), error (part of a console or network error that you saw). Bugpatrol checks each against ' +
            'this screen. One that does not hold on it is left out and the report goes on without it, so a fix of ' +
            'the bug cannot be proven by a replay.',
      inputSchema: schema(
        {
          ...(api ? {} : { screen_id: string }),
          title: string,
          what_is_wrong: string,
          expected: string,
          severity: { type: 'string', enum: ['cosmetic', 'minor', 'major', 'critical'] },
          shows: {
            type: 'string',
            description: api
              ? 'Text copied exactly from the last response that is there only while the bug is there. Not a description of the problem.'
              : `Text copied exactly from ${cli ? 'the terminal' : 'the screen you are on'} that is there only while the bug is there. Not a description of the problem.`,
          },
          lacks: {
            type: 'string',
            description: `Text copied exactly that ${api ? 'the response' : cli ? 'the terminal' : 'the screen'} should have and lacks.`,
          },
          // A terminal app has no console or network errors: what it writes to stderr is on the terminal.
          ...(cli
            ? {}
            : {
                error: {
                  type: 'string',
                  description: 'Part of a console or network error that you saw, copied exactly.',
                },
              }),
          ...(api
            ? { rule: { type: 'string', enum: API_RULES, description: 'The API rule that the bug breaks.' } }
            : {}),
        },
        [...(api ? [] : ['screen_id']), 'title', 'what_is_wrong', 'expected', 'severity'],
      ),
      async run(input) {
        const title = arg(input, 'title');
        const rule = api ? z.enum(API_RULES).optional().parse(input.rule) : undefined;
        if (!session.lastCapture || !session.lastObservation) {
          await session.capture(await session.observe(), 'reported-bug');
        }
        const capture = captureEvidence(session);
        if (!capture)
          return { ...text('Not reported: send a request first, so the issue has evidence.'), isError: true };
        const bug: BugCheck = {};
        if (cli && arg(input, 'error').trim())
          return {
            ...text(
              'Not reported: a terminal app has no console or network errors. Put the text of its output in shows.',
            ),
            isError: true,
          };
        for (const key of ['shows', 'lacks', 'error'] as const) {
          const value = session.vars.redact(arg(input, key).trim()) as string;
          if (value) bug[key] = value;
        }
        const observation = session.lastObservation!;
        const redactedObservation = session.vars.redact(observation) as Observation;
        const errors = session.vars.redact(session.errorsInReplay()) as string[];
        // A part that does not hold on the last screen cannot prove a fix by replay, but the problem was seen:
        // the report goes to the judge without that part, and the judge is told. Refusing it would lose the
        // report, since after the step budget the explorer can no longer look at the screen it meant.
        const dropped: string[] = [];
        for (const key of ['shows', 'lacks', 'error'] as const) {
          if (!bug[key]) continue;
          const misses = bugMisses({ [key]: bug[key] }, redactedObservation, errors);
          if (!misses.length) continue;
          dropped.push(...misses);
          delete bug[key];
        }
        const unchecked = dropped.length ? ` Without a replay check, because ${dropped.join(', and ')}.` : '';
        const requested = arg(input, 'screen_id');
        const known = (await session.workspace.readAppMap())?.screens.some((screen) => screen.id === requested);
        const screenId = known ? requested : currentScreenId(session);
        // An API has no screens, so a missing screen_id is no fallback worth naming.
        const fallback =
          known || api ? '' : ` Used current screen as fallback for ${requested || 'missing screen_id'}.`;
        const candidate: Candidate = {
          id: `can_${shortHash(`${session.sessionId}:${title}:${randomUUID()}`)}`,
          sessionId: session.sessionId,
          screenId,
          source: 'explorer',
          ...(rule ? { ruleId: `judge:${rule}` } : {}),
          fingerprint:
            reportFingerprint(session, testedCase(session), rule) ??
            fingerprint({ screenId: screenId ?? 'unknown', ruleId: 'explorer', domNodeSignature: title.toLowerCase() }),
          summary: session.vars.redact(title) as string,
          detail: session.vars.redact(
            [
              arg(input, 'what_is_wrong'),
              `Expected: ${arg(input, 'expected')}`,
              ...(dropped.length
                ? [`The explorer's replay check did not hold on the last screen: ${dropped.join('; ')}.`]
                : []),
              ...(api ? [declaredStatuses(session, api)] : []),
            ]
              .filter(Boolean)
              .join('\n'),
          ) as string,
          severity: input.severity as Candidate['severity'],
          evidence: {
            capture,
            routineId: session.anchor.routineId,
            steps: session.trail.slice(session.anchor.index).map(({ at: _at, ...step }) => step as RoutineStep),
            ...(Object.keys(bug).length ? { bug } : {}),
          },
          route: { to: 'judge', reason: 'Explorer reported a visible bug' },
          // The model alone found it, so it never blocks (decision 3).
          blocking: false,
          ...(session.config.agents.explorer.lens === 'friction' ? { lens: 'friction' as const } : {}),
          observedAt: session.lastCapturedAt,
          createdAt: new Date().toISOString(),
        };
        const decided = fingerprintDecision(
          (await session.workspace.readTriage()).fingerprints,
          candidate.fingerprint,
          session.workspace.persona?.name,
        );
        if (decided?.decision === 'dismissed')
          return text(`Not reported: the QA lead dismissed this before (${decided.reason}). Continue.${fallback}`);
        if (decided?.decision === 'filed' && decided.issueId) {
          const issue = await session.workspace.readIssue(decided.issueId);
          if (issue && issue.status !== 'fixed' && issue.status !== 'dismissed') {
            await addOccurrence(session, issue.id);
            return text(`Already filed as ${issue.id}; counted one more occurrence.${fallback}`);
          }
        }
        await session.workspace.appendCandidate(session.sessionId, candidate);
        session.emit({ kind: 'candidate', summary: title, capture: session.lastCapture });
        return text(`Reported ${candidate.id}: ${title}.${fallback}${unchecked}`);
      },
    },
    {
      name: 'list_screens',
      description: 'List known screens and their routines.',
      inputSchema: schema({}),
      async run() {
        const screens = (await session.workspace.readAppMap())?.screens ?? [];
        const lines = screens.map((screen) => `${screen.id}: ${screen.name} (${screen.routineId ?? 'no routine'})`);
        return text(lines.join('\n') || '(none)');
      },
    },
    {
      name: 'finish',
      description:
        'Finish exploring with a short summary. Set blocked when you could not test the app at all, for example when it never started or never signed in.',
      inputSchema: schema({ summary: string, blocked: boolean }, ['summary']),
      async run(input) {
        const summary = arg(input, 'summary');
        return {
          ...text(input.blocked === true ? `${BLOCKED}${summary.replace(/^Blocked:\s*/i, '')}` : summary),
          done: true,
        };
      },
    },
  ];
  if (session.driver?.platform === 'web' || session.driver?.platform === 'electron') {
    tools.push({
      name: 'upload',
      description:
        'Attach a sample file, the same one on every run, to a file input or to the button or label that opens the file picker.',
      inputSchema: schema({ ref: string, file: { type: 'string', enum: [...SAMPLE_FILES] } }, ['ref', 'file']),
      run(input) {
        const file = z.enum(SAMPLE_FILES).parse(input.file);
        return act(session, { kind: 'upload', ref: arg(input, 'ref'), file });
      },
    });
  }
  if (
    session.driver?.platform === 'web' ||
    session.driver?.platform === 'electron' ||
    session.driver?.platform === 'desktop'
  ) {
    tools.push({
      name: 'switch_window',
      description: 'Switch to a web or Electron window.',
      inputSchema: schema({ match: string }, ['match']),
      run: (input) => act(session, { kind: 'window', match: arg(input, 'match') }),
    });
  }
  const persona = session.workspace.persona;
  if (!persona) tools.push(...lessonTools(session, 'explorer'));
  const available = persona ? personaTools(session, persona, tools) : tools;
  if (session.driver?.platform === 'desktop') return available.filter((tool) => tool.name !== 'open');
  if (session.driver?.platform === 'cli')
    return available.filter((tool) => !['tap', 'type', 'scroll', 'back', 'open'].includes(tool.name));
  return session.driver?.platform === 'api'
    ? available.filter((tool) => !['tap', 'type', 'press', 'scroll', 'back', 'open'].includes(tool.name))
    : available;
}
