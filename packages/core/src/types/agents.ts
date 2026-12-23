import { LEGACY_DIR } from '../paths.js';
import type { Endpoint } from './endpoint.js';
import type { Evidence } from './evidence.js';
import type { Severity } from './finding.js';
import type { TokenUsage } from './usage.js';

/**
 * The agent layer (ADR 0005). Everything here is written to `.bugpatrol/` as
 * plain JSON so the dashboard can render it and a human can audit it.
 */

export type AgentRole = 'explorer' | 'judge' | 'fixer';
export type LessonRole = AgentRole;
export type Lesson = {
  id: string;
  role: LessonRole;
  /** A screen or routine; absent means the whole app. */
  scope?: string;
  text: string;
  source: 'reflection' | 'agent' | 'human' | 'dismissal' | 'fixer-decline' | 'commit-hook' | 'verify' | 'rejected-pr';
  hits: number;
  createdAt: string;
  lastSeenAt: string;
  retired?: { at: string; reason: string };
};
export type MemoryFile = { version: 1; lessons: Lesson[] };

/** The longest lesson text. A lesson that a model or a human writes over it is rejected, not cut. */
export const LESSON_MAX_LENGTH = 200;

/**
 * Fits a lesson that Bugpatrol builds around outside text, such as stderr or
 * a dismissal reason, into the limit. It cuts at the last word boundary and
 * ends with an ellipsis, so the lesson never stops mid-word.
 */
export function fitLesson(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= LESSON_MAX_LENGTH) return trimmed;
  const space = trimmed.lastIndexOf(' ', LESSON_MAX_LENGTH - 1);
  return `${trimmed.slice(0, space > 0 ? space : LESSON_MAX_LENGTH - 1).trimEnd()}…`;
}

/** Why a written lesson cannot be saved, or undefined when it fits. */
export function lessonTooLong(text: string): string | undefined {
  const length = text.trim().length;
  if (length > LESSON_MAX_LENGTH)
    return `The lesson has ${length} characters, and the limit is ${LESSON_MAX_LENGTH}. Nothing was saved. Write it shorter.`;
}

export type Platform = 'web' | 'electron' | 'ios' | 'android' | 'api' | 'desktop' | 'cli';

export type HttpMethod = 'GET' | 'HEAD' | 'OPTIONS' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** The credentials an API request sends: the configured user, the second user (3b), or none. */
export type CredentialSet = 'self' | 'other' | 'none';

/**
 * How Bugpatrol finds an element again on a later run. The locator is tried
 * first; the point is the last resort, and a replay that needed it is
 * reported as degraded.
 */
export type Locator = {
  testId?: string;
  role?: string;
  name?: string;
  text?: string;
  /** Web and Electron only. */
  selector?: string;
  point?: { x: number; y: number };
};

/**
 * A file Bugpatrol makes for an upload, the same bytes on every run, so an
 * upload replays like any other step.
 */
export const SAMPLE_FILES = ['image', 'pdf', 'text'] as const;
export type SampleFile = (typeof SAMPLE_FILES)[number];

/**
 * A step of a terminal session: `start` a program, send it `keys` (named
 * keys such as `enter` and `ctrl+p`, or text), `wait` until `text` is on its
 * screen (or, with no text, until the screen is quiet), `resize` its terminal,
 * or `stop` it. Starting a session stops the one before.
 */
export type SessionOp =
  | { op: 'start'; command: string }
  | { op: 'keys'; keys: string[] }
  | { op: 'wait'; text?: string; timeoutMs: number }
  | { op: 'resize'; cols: number; rows: number }
  | { op: 'stop' };

/**
 * One replayable action. `value` may hold `{{NAME}}` placeholders; they are
 * resolved when the step runs and never stored resolved.
 */
export type RoutineStep = (
  | { kind: 'tap'; target: Locator; dialog?: 'accept' | 'dismiss' }
  | { kind: 'type'; target?: Locator; value: string; submit?: boolean; append?: boolean }
  | { kind: 'press'; key: string }
  | { kind: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; target?: Locator }
  | { kind: 'back' }
  | { kind: 'open'; url: string }
  | { kind: 'wait'; ms: number }
  | { kind: 'window'; match: string }
  /** Web and Electron: resize the page before checking its responsive layout. */
  | { kind: 'viewport'; width: number; height: number }
  /** Web and Electron: attach a sample file to a file input, or to the control that opens the file picker. */
  | { kind: 'upload'; target: Locator; file: SampleFile }
  | {
      kind: 'request';
      method: HttpMethod;
      url: string;
      headers?: Record<string, string>;
      body?: string;
      capture?: Record<string, string>;
      /** The credentials of the request. Default: `self`. */
      as?: CredentialSet;
    }
  /** CLI: runs a command in a terminal until it exits. `input` is typed into it at the start. */
  | { kind: 'run'; command: string; input?: string }
  /** CLI: one step of a program that stays open across steps, such as a full screen terminal UI. */
  | ({ kind: 'session' } & SessionOp)
) & {
  accessibilityOnly?: boolean;
  at?: string;
  /** Exact checks on the result of this step. A routine replay fails at the first step whose checks fail. */
  assert?: Assertion[];
};

export type Routine = {
  version: 1;
  /** Kebab-case, unique in the workspace. */
  id: string;
  description: string;
  platform: Platform;
  /** Run this routine first. For example `enter-app` before `open-settings`. */
  requires?: string[];
  steps: RoutineStep[];
  /** The screen this routine reaches, when it reaches one. */
  screenId?: string;
  createdAt: string;
  updatedAt: string;
  /** Replay history, so a routine that keeps breaking is visible as one. */
  lastReplay?: {
    at: string;
    ok: boolean;
    degraded?: boolean;
    error?: string;
    skipped?: number[];
    onFixBuild?: boolean;
  };
  /**
   * What the screen showed when the routine was saved: the names of a few
   * stable elements. A replay may skip a step whose target is gone (a banner
   * that did not appear this time, a detour) only if it still ends here.
   */
  expect?: { elements: string[] };
  /** Repro routines only: how a replay tells, with no model, that the bug shows at the end. */
  bug?: BugCheck;
  /**
   * Claim routines only: the claim says that the pull request keeps a
   * behavior, so each command or request must give the same output on both
   * builds, once normalised.
   */
  same?: boolean;
};

/**
 * An exact check on the result of one step: on a command of a CLI app, its
 * exit code or a text in its output, or on a response of an API, its status,
 * a text in its body, a JSON value, a header, or its conformance to the spec.
 * The API kinds other than `status` and the body texts read the response
 * before redaction.
 */
export type Assertion =
  | { kind: 'exit-code'; value: number }
  | { kind: 'output-includes'; value: string }
  | { kind: 'output-excludes'; value: string }
  /** The status, or with a list, one of its statuses. */
  | { kind: 'status'; value: number | number[] }
  | { kind: 'body-includes'; value: string }
  | { kind: 'body-excludes'; value: string }
  /**
   * The response conforms to the operation that the request matches: a
   * declared status, a body that the strict schema accepts, a declared
   * content type, and no 5xx. One check gives one result for each part, and
   * each result names its part in `check`.
   */
  | { kind: 'contract'; check?: ContractCheck }
  /** The JSON value at an RFC 6901 pointer equals `equals`, or with no `equals`, exists. */
  | { kind: 'pointer'; pointer: string; equals?: unknown }
  | { kind: 'pointer'; pointer: string; exists: true }
  /** The header is present, and its value matches the regular expression `matches`. */
  | { kind: 'header'; name: string; matches: string }
  /** The JSON body conforms to the strict schema at `ref`, a pointer into the spec such as `#/components/schemas/Item`. */
  | { kind: 'schema'; ref: string };

export type ContractCheck = 'status' | 'schema' | 'content-type' | 'no-5xx';

/** One assertion after one replay. `actual` is what the command or the API gave, when the check is on a value. */
export type AssertionResult = { assertion: Assertion; ok: boolean; actual?: string };

/**
 * What the screen shows at the end of a repro while the bug is there. Each
 * part that is set must hold. The explorer names it when it reports the bug,
 * and Bugpatrol checks it against the screen right then.
 */
export type BugCheck = {
  /** Text on the last screen: an element's name, text, value or test id, or an API response body. */
  shows?: string;
  /** Text that the last screen lacks while the bug is there. */
  lacks?: string;
  /** Part of a console or network error that the flow logs. */
  error?: string;
};

export type ScreenTransition = {
  to: string;
  via?: string;
  kind: 'tap' | 'open' | 'back' | 'other';
  steps: number;
  count: number;
  lastSeenAt: string;
};

/** A screen the explorer found. `appmap.json` holds these. */
export type AppMapScreen = {
  /** Kebab-case, stable. The explorer names it; Bugpatrol de-duplicates it. */
  id: string;
  name: string;
  description: string;
  platform: Platform;
  /** URL, route, window title, or activity -- whatever the driver reports. */
  location?: string;
  /** Location and active window together, when known. */
  screenKey?: string;
  /** The routine that reaches this screen from a fresh session. */
  routineId?: string;
  /** Screens reached from this one, for the map. */
  links: string[];
  transitions?: ScreenTransition[];
  firstSeenAt: string;
  lastSeenAt: string;
  visits: number;
  /** A capture file, relative to the workspace root: a PNG, or the exchange JSON of an API. */
  lastCapture?: string;
  baselineKey?: string;
};

export type AppMap = {
  version: 1;
  platform: Platform;
  summary?: string;
  screens: AppMapScreen[];
  /** Api apps: the endpoints of the contract. Only `buildContract()` computes them. */
  endpoints?: Endpoint[];
  updatedAt: string;
};

/**
 * A thing that might be wrong, before the judge has looked at it. It comes
 * from an invariant, a pixel diff, the decider, or the explorer's own eyes.
 */
export type Candidate = {
  persona?: string;
  id: string;
  sessionId: string;
  screenId?: string;
  source: 'invariant' | 'pixel-diff' | 'explorer' | 'decider' | 'sweep';
  ruleId?: string;
  fingerprint: string;
  summary: string;
  detail?: string;
  severity: Severity;
  evidence: IssueEvidence;
  /** Where the decider routed it, and why. */
  route?: { to: 'judge' | 'issue' | 'ignore'; reason: string; confidence?: number };
  /**
   * Sweep candidates: true when the failure repeated on a second replay (ADR
   * 0007), false when it did not. Explorer candidates come from the model
   * alone, so they are always false.
   */
  blocking?: boolean;
  /** Set when the explorer played a person with a goal (the friction lens): the judge applies the friction rules to it. */
  lens?: 'friction';
  /** When the evidence was captured, where that is earlier than the report of it (explorer reports). */
  observedAt?: string;
  createdAt: string;
};

/**
 * A candidate that the judge must still decide: the decider routed it to the
 * judge, and nothing decided it. `decided` holds the candidate ids of every
 * issue and every decision, and the fingerprints in the triage file: a
 * finding that a later run found again and the judge decided is decided too.
 */
export function awaitsJudge(candidate: Candidate, decided: ReadonlySet<string>): boolean {
  return candidate.route?.to === 'judge' && !decided.has(candidate.id) && !decided.has(candidate.fingerprint);
}

export type IssueEvidence = {
  /** What the app showed: a screenshot, or for an API the exchange as text. */
  capture: Evidence;
  /** How to get there, as routine ids and then steps. */
  routineId?: string;
  steps?: RoutineStep[];
  /** The committed routine that replays `routineId` and then `steps`. Set when the issue is filed. */
  reproRoutineId?: string;
  /** The profile whose routines folder holds `reproRoutineId` (profileOf). Absent for the default config. */
  reproProfile?: string;
  /** How a replay of the flow tells that the bug shows. */
  bug?: BugCheck;
  console?: string[];
};

/** The evidence of a file written before `capture` existed: the image fields sat on the evidence itself. */
type StoredEvidence = Omit<IssueEvidence, 'capture'> & {
  capture?: Evidence;
  screenshot?: string;
  baseline?: string;
  diff?: string;
};

/**
 * An issue or candidate as it was read from disk, with `capture` always set,
 * so that no reader has to know the older file format. A record with no
 * screenshot gets an empty path, which every reader of a capture skips. A
 * record from before the rename names its files under the old folder, so
 * they follow `dir`, the folder that the repo keeps its data in now.
 */
export function withCapture<T extends { evidence: IssueEvidence }>(record: T, dir: string): T {
  const stored = record.evidence as StoredEvidence | undefined;
  if (!stored || stored.capture) return record;
  const moved = (path: string) => movedPath(path, dir);
  const { screenshot = '', baseline, diff, ...evidence } = stored;
  const capture: Evidence = {
    kind: 'image',
    screenshot: moved(screenshot),
    ...(baseline ? { baseline: moved(baseline) } : {}),
    ...(diff ? { diff: moved(diff) } : {}),
  };
  return { ...record, evidence: { ...evidence, capture } };
}

/** A workspace-relative path under the old folder, moved to `dir`. Any other path is unchanged. */
function movedPath(path: string, dir: string): string {
  return path.startsWith(`${LEGACY_DIR}/`) ? dir + path.slice(LEGACY_DIR.length) : path;
}

/**
 * A fix as it was read from disk. A retest from before the rename names its
 * captures under the old folder, so they follow `dir`, the folder that the
 * repo keeps its data in now, like the evidence of its issue.
 */
export function withMovedRetests(fix: FixProposal, dir: string): FixProposal {
  if (!fix.retests?.length || dir === LEGACY_DIR) return fix;
  const moved = <T extends { before?: string; after?: string }>(item: T): T => ({
    ...item,
    ...(item.before ? { before: movedPath(item.before, dir) } : {}),
    ...(item.after ? { after: movedPath(item.after, dir) } : {}),
  });
  return {
    ...fix,
    retests: fix.retests.map((retest) => ({
      ...moved(retest),
      ...(retest.captures ? { captures: retest.captures.map(moved) } : {}),
    })),
  };
}

/**
 * `waits-for-deploy`: the fix merged, and the backend that Bugpatrol tests
 * does not run it yet (or cannot tell). It is never a failure.
 */
export type IssueStatus = 'new' | 'filed' | 'fixing' | 'fix-proposed' | 'waits-for-deploy' | 'fixed' | 'dismissed';

export type Issue = {
  kind?: 'bug' | 'friction';
  causeKey?: string;
  markerKey?: string;
  themeId?: string;
  observationIds?: string[];
  screenshots?: string[];
  consequence?: string;
  version: 1;
  id: string;
  fingerprint: string;
  title: string;
  /** Markdown, written by the judge. */
  body: string;
  severity: Severity;
  status: IssueStatus;
  screenId?: string;
  candidateIds: string[];
  evidence: IssueEvidence;
  /** The judge's reason, kept so the call is auditable. */
  judgement: { by: string; reason: string; confidence?: number; at: string };
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  github?: {
    number: number;
    url: string;
    at: string;
    state?: 'open' | 'closed';
    stateReason?: 'completed' | 'not_planned' | 'reopened' | null;
    stateAt?: string;
    checkedAt?: string;
  };
  fixRejected?: { pr: number; url: string; at: string };
  publishSkipped?: { reason: string; at: string };
  fixId?: string;
  /** Set when a human or Bugpatrol closed the issue. A human decision overrides the judge. */
  closedBy?: {
    by: string;
    reason: string;
    at: string /** The commit that fixed it, when one is known. */;
    commit?: string;
  };
  regression?: { at: string; fromStatus: 'fixed' };
  notSeen?: number;
};

/** `declined`: the fixer read the code and found no bug to fix; its summary says why. */
export type FixStatus =
  | 'running'
  | 'retesting'
  | 'proposed'
  | 'declined'
  | 'failed'
  | 'verified'
  | 'opened'
  | 'rejected';

export type RetestOutcome = 'fixed' | 'not-fixed' | 'unclear' | 'error' | 'skipped';
/**
 * The retests that count as fix attempts: the ones with a verdict. A retest
 * that stopped on a setup error or was skipped says nothing about the fix.
 */
export function judgedRetests(retests: Retest[] = []): Retest[] {
  return retests.filter((retest) => retest.outcome !== 'error' && retest.outcome !== 'skipped');
}

export type RetestCapture = {
  /** The screen the issue saw the problem on; undefined when unknown. */
  screenId?: string;
  routineId?: string;
  before?: string;
  after?: string;
  /** The terminal text beside `after`, on a CLI app. */
  afterTerminal?: string;
  note?: string;
  reached?: boolean;
  /**
   * Why the target's routine failed its last replay. The routine builds the
   * state the issue needs, so until it replays that state may be missing.
   */
  setupFailed?: string;
};

export type Retest = {
  build?: 'main';
  attempt: number;
  /** The fix attempt whose change this retest judged. */
  fixAttempt?: number;
  outcome: RetestOutcome;
  reason: string;
  /** What the explorer saw when it captured the after screenshot. */
  note?: string;
  explorerSessionId?: string;
  judgeSessionId?: string;
  /** Workspace-relative capture files: a PNG, or the exchange JSON of an API. */
  before?: string;
  after?: string;
  captures?: RetestCapture[];
  at: string;
  costUsd?: number;
};

export type FixAttemptKind = 'first' | 'rerun' | 'refix' | 'ci';

/** `abandoned`: the fixer was killed, and a later fixer found the attempt unfinished. */
export type FixAttemptOutcome =
  | 'proposed'
  | 'no-change'
  | 'declined'
  | 'verify-failed'
  | 'error'
  | 'timeout'
  | 'abandoned';

/** One fixer session on one issue. Its full diff is in `paths.fixAttemptDiff`. */
export type FixAttempt = {
  /** 1-based, in order, unique within the fix record. */
  n: number;
  kind: FixAttemptKind;
  /** Undefined while the fixer runs. */
  outcome?: FixAttemptOutcome;
  /** The fixer's summary, or why the attempt was rejected. */
  reason?: string;
  diffStat?: string;
  /** The end of the verify command's output, when it failed. */
  verifyOutput?: string;
  costUsd?: number;
  sessionId?: string;
  startedAt: string;
  endedAt?: string;
};

/**
 * The attempts that count toward `agents.fixer.attempts`: every one before
 * the PR. CI fix attempts have their own limit.
 */
export function fixerAttempts(attempts: FixAttempt[] = []): FixAttempt[] {
  return attempts.filter((attempt) => attempt.kind !== 'ci');
}

/** The attempts that count toward `agents.github.ci.attempts`. */
export function ciAttempts(attempts: FixAttempt[] = []): FixAttempt[] {
  return attempts.filter((attempt) => attempt.kind === 'ci');
}

/**
 * Where a fix that Bugpatrol did not write came from: a checkout on this
 * machine, a branch, or a pull request (its URL).
 */
export type ExternalFixSource = { kind: 'worktree' | 'branch' | 'pr'; ref: string };

export type FixProposal = {
  version: 1;
  id: string;
  issueId: string;
  status: FixStatus;
  runtime: string;
  repo: string;
  branch: string;
  worktree: string;
  /** The explicit source-checkout mode used by the fixer. */
  workspace?: 'current';
  worktreeRemovedAt?: string;
  /** `git diff --stat` and the full diff, relative to the base commit. */
  diffStat?: string;
  diff?: string;
  /** The fix commit on the branch. A merge check trusts only this commit. */
  commit?: string;
  /** The commit that the merge made on the default branch, for example a squash commit. */
  mergeCommit?: string;
  summary?: string;
  /** The `verify` command that passed on this change. */
  checks?: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
  costUsd?: number;
  retests?: Retest[];
  /**
   * Set when someone else wrote the fix (for example Claude Code). Bugpatrol
   * only retests it: the fixer, publish, and CI steps never change it.
   */
  external?: ExternalFixSource;
  /** Every fix attempt, oldest first. The fields above describe the current proposal. */
  attempts?: FixAttempt[];
  pr?: {
    number: number;
    url: string;
    draft: boolean;
    at?: string;
    state?: 'open' | 'merged' | 'closed';
    stateAt?: string;
    checkedAt?: string;
  };
  /** The CI checks on the PR, and the fixer's attempts to make them pass. */
  ci?: {
    state: 'none' | 'pending' | 'passed' | 'failed' | 'gave-up';
    /** The commit that the checks ran on. */
    head?: string;
    failing?: string[];
    checkedAt: string;
  };
};

export type ReviewVerdict = 'introduced' | 'pre-existing' | 'not-a-bug' | 'unclear';

/** One explorer report on a pull request build, after the judge compared it with the base build. */
export type ReviewFinding = {
  candidateId: string;
  screenId?: string;
  verdict: ReviewVerdict;
  title: string;
  severity: Severity;
  reason: string;
  /** The changed line that causes an introduced problem, when the judge found it in the diff. */
  file?: string;
  line?: number;
  /** The flow, in words, from the routine to the problem. */
  steps: string[];
  /** Workspace-relative screenshots of the same flow on the two builds. */
  head?: string;
  base?: string;
  /** What happened when Bugpatrol repeated the flow on the base build. */
  baseNote?: string;
};

/**
 * Where a claim comes from. `section` is a claims section that the author
 * wrote in the pull request body; Bugpatrol takes it as written. The others
 * are the places the judge reads when it writes the claims itself.
 */
export type ClaimSource =
  | { kind: 'section' }
  | { kind: 'title' }
  | { kind: 'body' }
  | { kind: 'commit'; commit: string }
  /** `repo` (owner/name) is set only for an issue of another repository than the pull request's. */
  | { kind: 'issue'; number: number; repo?: string };

/** One thing that a pull request says it does. */
export type Claim = {
  /** `claim-<n>`, in the order of the list. */
  id: string;
  text: string;
  /** The platform that a test of the claim needs. */
  platform: Platform;
  source: ClaimSource;
  testable: boolean;
  /** Why the claim cannot be tested ("clean up the code"). Set when `testable` is false. */
  untestable?: string;
};

export type ClaimVerdict = 'proven' | 'not-proven' | 'partly-proven' | 'untested';

/**
 * What a verdict rests on. `replay` is a bug check that code decides on a
 * replay, and `assertion` an exact check or an output diff. Only those two
 * are deterministic, so only they may ever fail a check (ADR 0001). A
 * verdict that the judge reads, also from the screens of a replay, is
 * `explored`.
 */
export type ClaimEvidence = 'replay' | 'assertion' | 'explored' | 'bench';

/** One replay of a claim routine on one build, with no model. */
export type ClaimReplay = {
  ok: boolean;
  /** Workspace-relative screenshots: the screen before the first step, then one after each step that ran. */
  shots: string[];
  /** Where a replay that failed partway stopped, counted from 0. */
  failedStep?: number;
  error?: string;
  /**
   * The recording of the replay, workspace-relative, when the driver can
   * record. `gif` is the short copy that a review shows inline. It is
   * absent when the recording does not fit the budget or does not convert.
   */
  recording?: { file: string; gif?: string };
  /** Issue repros only: whether the bug check of the repro routine held at the end of a full replay. */
  bug?: boolean;
  /** The assertions of the claim routine, checked at the end of a full replay. */
  assertions?: AssertionResult[];
  /** Same-behavior claims only: the normalised output of each command or request, in order. */
  outputs?: ClaimOutput[];
};

/** The output of one command or one response, normalised. `step` is the command or the request line. */
export type ClaimOutput = { step: string; text: string };

/** How the outputs of the two builds compared: the normalisation rules, then each output that differs. */
export type ClaimComparison = {
  rules: string[];
  /** `diff` has the lines of the base build after `- `, and the lines of the pull request build after `+ `. */
  parts: { step: string; diff: string }[];
};

/** The numbers of one benchmark on one build. The spread is from `min` to `max`. */
export type BenchBuild = { values: number[]; median: number; min: number; max: number };

/** One declared benchmark, run on both builds in turn. */
export type ClaimBench = {
  name: string;
  command: string;
  metric: string;
  better: 'lower' | 'higher';
  /** Runs on each build. */
  runs: number;
  head: BenchBuild;
  base: BenchBuild;
};

/** One claim of a pull request, with the verdict of the claim check. */
export type ClaimFinding = {
  claim: Claim;
  verdict: ClaimVerdict;
  /** Absent when nothing tested the claim. Bugpatrol sets it, never a model. */
  evidence?: ClaimEvidence;
  reason: string;
  /** What Bugpatrol saw on the pull request build. Always set on a `not-proven` verdict. */
  saw?: string;
  /** One sentence on what Bugpatrol did on both builds. */
  did?: string;
  /** The claim routine, workspace-relative. It lives in the run directory of the review only. */
  routine?: string;
  /** The steps of the claim routine, in words. */
  steps?: string[];
  head?: ClaimReplay;
  base?: ClaimReplay;
  /** The benchmark that measured a speed claim. */
  bench?: ClaimBench;
  /** Same-behavior claims only: the diff of the normalised outputs of both builds. */
  compared?: ClaimComparison;
  /**
   * The second replay on the pull request build. Blocking replays each
   * deterministic disproof again before it counts, and a different result
   * makes the verdict untested.
   */
  again?: ClaimReplay;
  /** Same-behavior claims only: the second replay on the base build, so the diff itself must repeat. */
  againBase?: ClaimReplay;
};

/**
 * The GitHub check run of the claim check, set only when `agents.review.block`
 * is on. Only a deterministic disproof that a second replay repeated fails it.
 */
export type ClaimCheckRun = {
  conclusion: 'neutral' | 'failure';
  title: string;
  /** Markdown: on a failure, each disproved claim and the evidence that disproved it. */
  summary: string;
  /** The check run on GitHub. Absent on a dry run. */
  url?: string;
};

/** `reviews/pr-<number>.json`: the last review of one pull request. */
export type PrReview = {
  version: 1;
  pr: { number: number; url: string; title: string };
  /** The pull request commit and its merge base: the two builds that the review compared. */
  head: string;
  base: string;
  baseRef: string;
  status: 'running' | 'finished' | 'failed';
  /** The process that runs the review, so a killed review does not look like one in progress. */
  pid?: number;
  startedAt: string;
  endedAt?: string;
  sessions: {
    explorer?: string;
    base?: string;
    judge?: string;
    /** The judge that wrote the claims. */
    claims?: string;
    /** The replays of the claim routines on each build, and the judge that gave the claim verdicts. */
    headReplay?: string;
    baseReplay?: string;
    claimJudge?: string;
    /** The judge that picked the benchmarks. */
    benches?: string;
    /** The second replay of the disproved claims on the pull request build, when blocking is on. */
    againReplay?: string;
    /** The second replay of the disproved same-behavior claims on the base build. */
    againBaseReplay?: string;
  };
  /**
   * The config and the app guide that the review used, relative to the root.
   * No `guide`: the app had none. Absent on a review from before this field.
   */
  files?: { config: string; guide?: string };
  /** The explorer's own account of what it tested, as text. A review that ran no explorer says why here. */
  tested?: string;
  /** The explorer's account as short lines: what it tested, and what it did not reach and why. */
  coverage?: { tested: string[]; untested: { what: string; why: string }[] };
  /** The limit that stopped the explorer before it finished, with its value. */
  cutShort?: { by: 'max-steps' | 'budget' | 'timeout'; limit: number };
  /** The claim check. Absent when the claim check was off. */
  claims?: ClaimFinding[];
  /** The check run of the claim check. Absent when blocking is off. */
  check?: ClaimCheckRun;
  findings: ReviewFinding[];
  /** Why the base build did not run, so no finding was compared with it. */
  baseError?: string;
  /** The review on GitHub. */
  posted?: { url: string; at: string };
  error?: string;
  costUsd: number;
};

export type AgentEventKind =
  | 'session-start'
  | 'session-end'
  | 'control-change'
  | 'human-action'
  | 'setup'
  | 'thought'
  | 'tool-call'
  | 'tool-result'
  | 'screen'
  | 'candidate'
  | 'issue'
  | 'fix'
  | 'lesson'
  | 'usage'
  /** Read-only mode or `app.connect.deny` kept a request of the app from its backend. */
  | 'write-blocked'
  | 'error';

/** One line of `sessions/<id>/events.jsonl`. Every value is already redacted. */
export type AgentEvent = {
  at: string;
  sessionId: string;
  role: AgentRole | 'decider' | 'system';
  kind: AgentEventKind;
  /** One short sentence for the activity feed. */
  summary: string;
  tool?: string;
  input?: unknown;
  output?: unknown;
  /** A capture file, relative to the workspace root: a PNG, or the exchange JSON of an API. */
  capture?: string;
  screenId?: string;
  costUsd?: number;
  /** The tokens of the model call behind this event. */
  tokens?: TokenUsage;
  /** The model that used them, when the runtime knows it. */
  model?: string;
  durationMs?: number;
};

export type AgentState = 'idle' | 'working' | 'waiting' | 'failed' | 'off';

export type AgentStatus = {
  role: AgentRole;
  state: AgentState;
  runtime: string;
  /** What the agent does now, in one short sentence. */
  activity?: string;
  sessionId?: string;
  updatedAt: string;
  spentUsd: number;
  /** The process that wrote this. A reader treats "working" from a dead process as stopped. */
  pid?: number;
};

/** `agents.json`. */
export type AgentsFile = {
  version: 1;
  patrol?: {
    personaCommits?: Record<string, string>;
    personaCursor?: number;
    cycle: number;
    state: 'running' | 'stopped';
    startedAt: string;
    nextAt?: string;
    pid?: number;
    /** The commit that the last full cycle tested: the source commit, or the deployed commit of an external backend. */
    commit?: string;
  };
  agents: AgentStatus[];
};

export type SessionOutcome = 'tested' | 'partial' | 'not tested';

export type PatrolRun = {
  guestNetwork?: 'open' | 'nat-blocked';
  id: string;
  night: string;
  startedAt: string;
  revision?: string;
  sessions: { id: string; status: SessionOutcome; reason: string }[];
  delivery: ({ operation: 'publish' | 'sync'; issueId?: string } & (
    | { status: 'published' | 'synced' }
    | { status: 'deferred' | 'failed' | 'skipped'; reason: string }
  ))[];
  problems: string[];
};

/** Older records predate eligibility. Managed explorations start quarantined until finalized. */
export function isSessionEligible(session: SessionSummary): boolean {
  return !session.fatalInfrastructure && session.eligibility !== 'quarantined' && session.status !== 'failed';
}

export type FrictionObservation = {
  id: string;
  sessionId: string;
  night: string;
  eligibility: 'eligible' | 'quarantined';
  persona: string;
  goal: string;
  commit?: string;
  screen: string;
  expectation: string;
  what_happened: string;
  attempts: number;
  recovery: string;
  screenshots: string[];
  consequence: string;
};

export type FrictionThemeDecision = 'file_issue' | 'watch' | 'dismiss';
export type FrictionTheme = {
  status?: 'watch' | 'filed' | 'dismissed' | 'not_planned';
  persona?: string;
  sightings?: { id: string; persona: string; night: string }[];
  id: string;
  title: string;
  consequence: string;
  severity: Severity;
  observationIds: string[];
  decision: FrictionThemeDecision;
  reason: string;
  issueId?: string;
};
export type FrictionThemesFile = { version: 1; themes: Record<string, FrictionTheme> };

export type PersonaSessionReport = {
  claimedOutcome?: PersonaSessionReport['outcome'];
  successJudged?: boolean;
  successCheckReason?: string;
  outcome: 'goal_met' | 'not_met' | 'gave_up';
  wrong_turns: { expectation: string; what_happened: string }[];
  recovery: string;
  first_change: string;
  final_friction?: FrictionObservation;
};

export type SessionSummary = {
  persona?: string;
  personaReport?: PersonaSessionReport;
  personaGoal?: string;
  personaSuccess?: string;
  finalEvidence?: Evidence;
  guestNetwork?: 'open' | 'nat-blocked';
  eligibility?: 'eligible' | 'quarantined';
  night?: string;
  outcomeStatus?: SessionOutcome;
  outcomeReason?: string;
  fatalInfrastructure?: string;
  version: 1;
  id: string;
  role: AgentRole;
  /** The config profile the session ran under (see profileOf). Absent for the default config. */
  profile?: string;
  /** The process that runs the session, so a crash does not look like a session in progress. */
  pid?: number;
  /**
   * The revision of the app that the session tested: the source commit, or
   * the deployed commit of an external backend. Absent when it is not known,
   * such as with uncommitted changes. The judge of a patrol reads a finding
   * of an earlier session only when it was recorded at the revision it tests.
   */
  revision?: string;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'finished' | 'failed';
  summary?: string;
  steps: number;
  costUsd: number;
  /** The sum of the tokens on the session's events. */
  tokens?: TokenUsage;
  /** The same tokens for each model, for example the explorer's LLM and the reflect model. */
  tokensByModel?: Record<string, TokenUsage>;
  screensFound: string[];
  candidates: number;
  issues: string[];
  /** Read-only mode and `app.connect.deny`: the requests of the app that Bugpatrol kept from its backend in this session. */
  writesBlocked?: number;
};

/** `deploy.json`. The last answer of `app.connect.version`: the live commit, or why it is not known. */
export type DeployFile = {
  version: 1;
  commit?: string;
  pending?: string;
  checkedAt: string;
};

/**
 * `triage.json`. The judge's decisions, keyed by fingerprint. A fingerprint
 * here is not raised again: a filed one adds an occurrence to its issue, a
 * dismissed one stays quiet. Pixel diffs are never recorded here, because an
 * accepted visual change resets the baseline instead.
 */
export type TriageFile = {
  version: 1;
  fingerprints: Record<
    string,
    { decision: 'filed' | 'dismissed'; source?: 'human' | 'judge'; issueId?: string; reason: string; at: string }
  >;
};

export function decisionKey(fingerprint: string, persona?: string): string {
  return persona ? JSON.stringify([persona, fingerprint]) : fingerprint;
}

/** A human issue closure and a prior filing need a cause comparison in persona mode. */
export function fingerprintDecision(entries: TriageFile['fingerprints'], fingerprint: string, persona?: string) {
  const global = entries[fingerprint];
  if (!persona) return global;
  if (global?.source === 'human' && !global.issueId) return global;
  const local = entries[decisionKey(fingerprint, persona)];
  return local?.decision === 'dismissed' && !local.issueId ? local : undefined;
}
