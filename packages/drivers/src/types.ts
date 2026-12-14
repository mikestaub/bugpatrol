import type {
  CredentialSet,
  HttpExchange,
  HttpMethod,
  Locator,
  Platform,
  RoutineStep,
  SampleFile,
  SessionOp,
} from '@bugpatrol/core';
import type { ScreenSnapshot } from '@bugpatrol/invariants';
import type { WriteLog } from './readonly.js';

/**
 * One interactive or text-bearing thing on the screen, normalised across
 * platforms. `ref` is short (`e12`) and valid only for the observation that
 * produced it; the explorer uses refs, and Bugpatrol turns each ref into a
 * stable `Locator` before it records a step.
 */
export type UiElement = {
  ref: string;
  role: string;
  /** Accessible name, label, or visible text -- the best human-readable handle. */
  name: string;
  text?: string;
  value?: string;
  testId?: string;
  /** Web and Electron only: a unique CSS selector. */
  selector?: string;
  /** In logical pixels (CSS px on web, points on iOS, dp on Android). */
  box: { x: number; y: number; width: number; height: number };
  interactive: boolean;
  enabled: boolean;
  focused?: boolean;
  checked?: boolean;
  /** Disclosures: a `<summary>` or a control with `aria-expanded`. */
  expanded?: boolean;
};

export type Observation = {
  platform: Platform;
  /** URL, route, window title, or activity. */
  location: string;
  title?: string;
  /**
   * What the app shows now: PNG bytes of the screen, or for an API the last
   * request and its answer as redacted text. An API has no pixels (ADR 0008).
   * `exchange` is absent before the first request.
   */
  capture: { kind: 'image'; png: Buffer } | { kind: 'http'; exchange?: HttpExchange };
  /** The logical size of the screen the element boxes are in. */
  viewport: { width: number; height: number; scale: number };
  elements: UiElement[];
  degradedReason?: string;
  /**
   * Web and Electron: visible text rendered in the viewport, including plain
   * copy outside interactive elements, redacted by the driver.
   */
  visibleText?: string;
  /** Web and Electron: every window, so the explorer can switch. */
  windows?: Array<{ id: string; title: string; location: string; active: boolean }>;
  /**
   * Areas that change without any product change, for example the status
   * bar clock on a phone. The pixel diff masks them and reports the mask.
   */
  volatileRegions: Array<{ x: number; y: number; width: number; height: number; reason: string }>;
  /** Errors the app logged since the previous observation. */
  consoleErrors: string[];
  /** Web and Electron: failed requests since the previous observation, e.g. `GET /api/me → 500`. */
  networkErrors?: string[];
  /**
   * Web and Electron: native dialogs (`alert`, `confirm`, `prompt`) since the
   * previous observation. The driver accepts each one, so they never show on
   * a screenshot; this is how the explorer learns that one opened.
   */
  dialogs?: string[];
  /**
   * Web and Electron: pages outside the app that the app went to on its own
   * since the previous observation. The driver went back into the app.
   */
  leftApp?: string[];
  /** Read-only mode: the writes that Bugpatrol kept from the backend since the previous observation. */
  blockedWrites?: string[];
  at: string;
  /**
   * CLI only: the last command, redacted, and what it printed as a terminal
   * shows it. `exitCode` is absent while no command ran to its end. For a
   * session (`screen: true`), `output` is the visible screen of the program,
   * not a log of what it printed. `cells` names the colours of each cell of
   * the screenshot as text (see `Terminal.styleRuns`).
   */
  terminal?: { command: string; exitCode?: number; output: string; screen?: boolean; cells?: string };
};

/**
 * What the explorer asks for. A `ref` comes from the last observation; a
 * `locator` comes from a recorded routine. `{{NAME}}` placeholders in `value`
 * and `url` are resolved by the driver's caller, never by the model.
 */
export type DriverAction =
  | { kind: 'tap'; ref?: string; locator?: Locator; dialog?: 'accept' | 'dismiss' }
  | { kind: 'type'; ref?: string; locator?: Locator; value: string; submit?: boolean; append?: boolean }
  | { kind: 'press'; key: string }
  | { kind: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; ref?: string; locator?: Locator }
  | { kind: 'back' }
  | { kind: 'open'; url: string }
  | { kind: 'wait'; ms: number }
  | { kind: 'window'; match: string }
  | { kind: 'viewport'; width: number; height: number }
  | { kind: 'upload'; ref?: string; locator?: Locator; file: SampleFile }
  | {
      kind: 'request';
      method: HttpMethod;
      url: string;
      headers?: Record<string, string>;
      body?: string;
      capture?: Record<string, string>;
      as?: CredentialSet;
    }
  | { kind: 'run'; command: string; input?: string }
  | ({ kind: 'session' } & SessionOp);

/** A response before redaction. See `Driver.lastRaw`. */
export type RawResponse = { status: number; headers: Record<string, string>; json?: unknown; text: string };

export type CrashReport = { summary: string; path?: string; excerpt: string };

export class AppStartupCrashError extends Error {
  constructor(readonly report: CrashReport) {
    super(report.summary);
  }
}

export class WindowLostError extends Error {
  constructor(
    message?: string,
    readonly report?: CrashReport,
  ) {
    super(message);
  }
}

/** Adapters can signal a lost window explicitly or forward a native window error. */
export function windowLost(error: unknown): boolean {
  return (
    error instanceof WindowLostError ||
    /window[ _-](?:was )?(?:lost|gone|closed|missing|not[ _-]found|disappeared)/i.test(String(error))
  );
}

export type ActResult = {
  /** Delivery failed at the driver boundary. Invalid targets remain ordinary tool errors. */
  fatalInfrastructure?: boolean;
  ok: boolean;
  /** False when delivery may be partial or a control boundary invalidated the path. */
  retryable?: boolean;
  /** API response strings selected by replayable JSON pointers. */
  captures?: Record<string, string>;
  /** Set when a locator failed and the driver fell back to the point. */
  degraded?: boolean;
  accessibilityOnly?: boolean;
  error?: string;
  /** The step to record for replay, with a stable locator in place of the ref. */
  step?: RoutineStep;
};

/**
 * The only thing the agent layer knows about a platform (ADR 0005). A new
 * platform is a new Driver; nothing above this interface changes.
 */
export type ControlEvent =
  | { kind: 'control-change'; summary: string; owner: 'agent' | 'human' }
  | { kind: 'human-action'; summary: string };

export interface AccessibilityNode {
  id: string;
  parentId?: string;
  role: string;
  name?: string;
}

export interface Driver {
  /** Limit persona actions to the visible UI for the rest of this session. */
  enableVisibleOnly?(): void;
  /** Only a new report for this app, while the transport is healthy. */
  checkCrashReport?(): Promise<CrashReport | undefined>;
  onFatalInfrastructure?: (reason: string) => void;
  platformNote?(): string | undefined;
  readonly viewerUrl?: string;
  readonly controlVersion?: number;
  onControlEvent?: (event: ControlEvent) => void;
  interrupt?(): void;
  readonly platform: Platform;
  /** Read-only mode and `app.connect.deny`: every request that Bugpatrol kept from the backend in this run. */
  readonly writes?: WriteLog;
  /** Connect to an app that `app.setup` already started. */
  connect(): Promise<void>;
  observe(): Promise<Observation>;
  /** Computed roles and names from the active document, including static text. */
  accessibilitySnapshot?(): Promise<AccessibilityNode[]>;
  /**
   * API only: the last response as it came, before redaction, for checks that
   * run in this process. It never goes into a tool result, a log, or a file.
   */
  lastRaw?(): RawResponse | undefined;
  act(action: DriverAction): Promise<ActResult>;
  /**
   * Wait until the screen stops changing: two identical screenshots in a row,
   * or the timeout. Returns how many frames it took.
   */
  settle(options?: { timeoutMs?: number; intervalMs?: number }): Promise<{ frames: number; stable: boolean }>;
  /**
   * The observation in the shape the invariant engine and the pipeline take,
   * so every platform gets the same geometry checks.
   */
  snapshot(observation: Observation, screenId: string): ScreenSnapshot;
  /**
   * Starts a recording of the screen. A driver without it has no recording,
   * and its callers keep screenshots. It throws when this host cannot record.
   */
  startRecording?(): Promise<void>;
  /** Stops the recording, writes it to `name` plus the extension of its format, and returns that file. */
  stopRecording?(name: string): Promise<string>;
  close(): Promise<void>;
}
