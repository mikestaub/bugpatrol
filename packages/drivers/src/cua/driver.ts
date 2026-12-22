import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigError, InfrastructureError, type Locator, sha256 } from '@bugpatrol/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { locatorFor, stepFor } from '../dom.js';
import type { Environment, EnvironmentTransport } from '../environment/types.js';
import { nativeSnapshot } from '../maestro.js';
import type { WriteLog } from '../readonly.js';
import {
  type ActResult,
  AppStartupCrashError,
  type ControlEvent,
  type Driver,
  type DriverAction,
  type Observation,
  type UiElement,
  WindowLostError,
  windowLost,
} from '../types.js';
import { hasFfmpeg } from '../video.js';
import { Control } from './control.js';
import { isolatedTransport } from './isolation.js';
import { panel, reportProcess } from './macos.js';
import { type HumanInput, startViewer } from './viewer.js';

export { PINNED_CUA_DRIVER_VERSION } from './macos.js';

const windowSchema = z.object({
  pid: z.number().int().positive(),
  window_id: z.number().int(),
  title: z
    .string()
    .nullish()
    .transform((title) => title ?? ''),
  bundle_id: z.string().nullish(),
  owner_bundle_id: z.string().nullish(),
  owner: z.object({ bundle_id: z.string().optional() }).nullish(),
  parent_window_id: z.number().nullish(),
  parent_pid: z.number().nullish(),
  kind: z.string().optional(),
  layer: z.number().optional(),
  app_name: z.string().optional(),
});
type AppWindow = z.infer<typeof windowSchema>;
const owner = (w: AppWindow) => w.owner_bundle_id ?? w.owner?.bundle_id ?? w.bundle_id;
const same = (a: AppWindow, b?: AppWindow) => a.pid === b?.pid && a.window_id === b.window_id;
const cancelled = (error: unknown) => /abort|cancelled|canceled|timed out/i.test(String(error));

const frameSchema = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const stateSchema = z.object({
  window_title: z.string(),
  screenshot_width: z.number().positive(),
  screenshot_height: z.number().positive(),
  screenshot_frame_valid: z.literal(true),
  coordinate_frame: z.literal('window'),
  degraded_reason: z.string().nullish(),
  elements: z
    .array(
      z.object({
        element_token: z.string(),
        role: z.string(),
        label: z.string().nullish(),
        value: z.string().nullish(),
        enabled: z.boolean().optional(),
        focused: z.boolean().optional(),
        visible: z.boolean().optional(),
        actions: z.array(z.string()).optional(),
        screenshot_frame: frameSchema.nullish(),
      }),
    )
    .default([]),
});
export type CuaOptions = {
  deliveryMode: 'background' | 'foreground';
  windowManager: string;
  command: string;
  launch?: string;
  bundleId?: string;
  maxElements?: number;
  maxImageDimension?: number;
  args: string[];
  windowTitle?: string;
  windowTitlePattern?: string;
  visibleOnly?: boolean;
  viewport: { width: number; height: number };
  viewer: { enabled: boolean; port: number; allowTakeover: boolean };
  redact: (value: string) => string;
  /** The log of the app's read-only proxies. */
  writes?: WriteLog;
};

/** The role of an element that Cua names none for, as with AccessKit apps on Linux. A locator needs one. */
const UNNAMED_ROLE = 'unnamed';

/** What an action is aimed at, and the size of the capture that showed it. */
type Resolved = {
  element?: UiElement;
  locator?: Locator;
  accessibilityOnly?: boolean;
  viewport?: Observation['viewport'];
};

/** Scoped to the app and its transient windows in the private desktop. */
export class CuaDriver implements Driver {
  readonly platform = 'desktop' as const;
  viewerUrl?: string;
  onControlEvent?: (event: ControlEvent) => void;
  private client?: Client;
  private interrupted = false;
  private isolation?: EnvironmentTransport;
  private viewer?: Awaited<ReturnType<typeof startViewer>>;
  private target?: AppWindow;
  private parent?: AppWindow;
  private processHint?: string;
  private disconnected = false;
  private connectionFailure?: InfrastructureError;
  private readonly previousPanels = new Set<number>();
  private readonly pattern?: RegExp;
  private get mac() {
    return this.environment?.platform === 'darwin';
  }
  private get bundle() {
    return this.environment?.bundleId ?? this.options.bundleId;
  }
  private appPid?: number;
  private recordingDir?: string;
  private lastObservation?: Observation;
  private observedVersion = -1;
  private diagnostics = '';
  get appProcessId(): number | undefined {
    return this.appPid;
  }
  get privateDirectory(): string | undefined {
    return this.isolation?.directory;
  }
  private readonly control = new Control((owner) =>
    this.onControlEvent?.({
      kind: 'control-change',
      owner,
      summary:
        owner === 'human'
          ? 'Human took control; agent paused; replay trail reset'
          : 'Control returned to agent; fresh observation required',
    }),
  );
  get controlVersion(): number {
    return this.control.version;
  }

  constructor(
    private readonly options: CuaOptions,
    private readonly environment?: Environment,
  ) {
    try {
      if (options.windowTitlePattern) this.pattern = new RegExp(options.windowTitlePattern);
    } catch {
      throw new ConfigError('Invalid app.connect.cua.windowTitlePattern after setup substitution');
    }
  }

  private persona = false;

  enableVisibleOnly() {
    this.persona = true;
  }

  platformNote() {
    return this.environment?.platformNote();
  }

  get writes() {
    return this.options.writes;
  }

  onFatalInfrastructure?: (reason: string) => void;
  async checkCrashReport() {
    if (!this.processHint) return;
    const report = await this.environment?.checkCrashReport?.(this.processHint);
    if (!report) return;
    const name = reportProcess(report.excerpt);
    if (name ? name === this.processHint : report.summary === `${this.processHint} crashed`) return report;
  }

  private invalidate() {
    this.observedVersion = -1;
    this.lastObservation = undefined;
  }

  private deliveryFailure(error: unknown): never {
    // Let the session look for a crash before treating window loss as infrastructure.
    if (cancelled(error)) this.invalidate();
    else if (!windowLost(error)) this.onFatalInfrastructure?.(this.options.redact(String(error)));
    throw error;
  }

  private async call(name: string, args: Record<string, unknown>) {
    if (this.connectionFailure) throw this.connectionFailure;
    if (!this.client) throw new Error('Cua driver is not connected');
    const result = await this.client
      .callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 20000 })
      .catch((error: unknown) => {
        this.invalidate();
        if (cancelled(error)) throw error;
        throw new InfrastructureError('Cua transport failed', { cause: error });
      });
    const refusal = z
      .object({ status: z.literal('refused'), refusal: z.object({ code: z.string(), message: z.string() }) })
      .safeParse(result.structuredContent);
    if (refusal.success) {
      const { code, message } = refusal.data.refusal;
      if (code === 'window_id_not_found' || code === 'window_owner_pid_mismatch') throw new WindowLostError(code);
      if (cancelled(code)) this.invalidate();
      throw new Error(this.options.redact(`${code}: ${message}`));
    }
    if (result.isError) {
      const detail = this.options.redact(JSON.stringify(result.content)).slice(0, 1000);
      if (cancelled(detail)) this.invalidate();
      throw new Error(`Cua ${name} failed: ${detail}`);
    }
    return CallToolResultSchema.parse(result);
  }

  private async openTransport() {
    this.isolation = this.environment
      ? await this.environment.transport({
          command: this.options.command,
          windowManager: this.options.windowManager,
          width: this.options.viewport.width,
          height: this.options.viewport.height,
        })
      : await isolatedTransport(
          this.options.command,
          this.options.windowManager,
          this.options.viewport.width,
          this.options.viewport.height,
        );
    if (this.interrupted) throw new Error('Desktop interrupted during connection');
    const client = new Client({ name: 'bugpatrol-cua', version: '0.0.0' });
    this.client = client;
    this.disconnected = false;
    client.onclose = () => {
      if (this.client !== client) return;
      this.invalidate();
      this.disconnected = true;
      if (!this.mac) this.onFatalInfrastructure?.('MCP connection closed');
    };
    this.isolation.transport.stderr?.on('data', (data: Buffer) => {
      this.diagnostics = this.options.redact(this.diagnostics + data.toString()).slice(-2000);
    });
    await this.client.connect(this.isolation.transport);
    try {
      await this.environment?.verifyBoundedMode?.();
    } catch (cause) {
      this.connectionFailure = new InfrastructureError('Cannot verify bounded Cua mode', { cause });
      await client.close();
      throw this.connectionFailure;
    }
    const tools = await this.client.listTools();
    for (const name of [
      'launch_app',
      'list_windows',
      'get_window_state',
      'click',
      'type_text',
      'press_key',
      'hotkey',
      'scroll',
    ]) {
      if (!tools.tools.some((tool) => tool.name === name)) throw new Error(`Cua installation lacks ${name}`);
    }
    if (this.disconnected) throw new InfrastructureError('MCP disconnected during setup');
  }

  async connect(): Promise<void> {
    try {
      await this.openTransport();
      if (this.mac) {
        if (!this.bundle) throw new InfrastructureError('macOS launch requires a bundle ID');
        for (const w of await this.listWindows(panel)) this.previousPanels.add(w.window_id);
      }
      this.processHint = this.bundle?.split('.').at(-1);
      try {
        const launch = await this.call('launch_app', {
          ...(this.bundle ? { bundle_id: this.bundle } : { launch_path: this.options.launch }),
          additional_arguments: this.options.args.map((arg) =>
            arg.replaceAll('{{PRIVATE_DIR}}', this.isolation!.directory),
          ),
        });
        const app = z
          .object({
            pid: z.number().int().positive(),
            name: z.string().optional(),
            process_name: z.string().optional(),
          })
          .parse(launch.structuredContent);
        this.appPid = app.pid;
        this.processHint = app.process_name ?? app.name ?? this.processHint;
        const deadline = Date.now() + Math.min(15000, this.environment?.startupCrashWaitMs ?? 15000);
        do {
          this.parent = this.selectParent(await this.appWindows());
          if (this.parent) break;
          if (Date.now() >= deadline) throw new WindowLostError('Launched app produced no matching private window');
          await sleep(Math.min(200, deadline - Date.now()));
        } while (!this.interrupted);
        if (!this.parent) throw new InfrastructureError('Interrupted during launch');
        this.target = this.parent;
        this.processHint = app.process_name ?? (this.parent.app_name || this.processHint);
        this.lastObservation = await this.readWindow(true);
        this.observedVersion = this.control.version;
      } catch (error) {
        if (!this.mac || error instanceof InfrastructureError) throw error;
        if (this.disconnected || cancelled(error))
          throw new InfrastructureError('Cua startup interrupted', { cause: error });
        await this.startupFailure(error);
      }
      if (this.options.viewer.enabled) {
        this.viewer = await startViewer({
          ...this.options.viewer,
          owner: () => this.control.owner,
          change: (owner) => this.control.change(owner),
          frame: () => this.control.preview(async () => (await this.capture(false)).capture.png),
          input: (input) => this.control.human(() => this.humanInput(input)),
        });
        this.viewerUrl = this.viewer.url;
      }
    } catch (error) {
      await this.close();
      if (error instanceof AppStartupCrashError || error instanceof InfrastructureError) throw error;
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}${this.diagnostics ? `\nPrivate display: ${this.diagnostics}` : ''}`,
      );
    }
  }

  private async startupFailure(cause: unknown): Promise<never> {
    const deadline = Date.now() + (this.environment?.startupCrashWaitMs ?? 30000);
    await this.environment?.verifyBoundedMode?.();
    while (!this.disconnected && !this.interrupted && this.environment?.checkCrashReport) {
      const report = await this.checkCrashReport();
      if (report && !this.disconnected && !this.interrupted) {
        await this.environment.verifyBoundedMode?.();
        throw new AppStartupCrashError(report);
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(500, deadline - Date.now()));
    }
    throw new InfrastructureError(`No initial scoped Cua capture: ${this.options.redact(String(cause))}`, { cause });
  }

  private async listWindows(app?: string) {
    // The pinned macOS handler filters by bundle but can omit it from individual rows.
    const result = await this.call('list_windows', {
      ...(this.mac ? { app } : { pid: this.appPid }),
      on_screen_only: true,
    });
    return z
      .object({ windows: z.array(windowSchema) })
      .parse(result.structuredContent)
      .windows.filter(
        (w) =>
          w.kind !== 'window_sharing_indicator' && (this.mac ? !owner(w) || owner(w) === app : w.pid === this.appPid),
      );
  }

  private appWindows() {
    return this.listWindows(this.bundle);
  }

  private selectParent(windows: AppWindow[]) {
    const matches = windows.filter(
      (w) =>
        (!this.pattern || this.pattern.test(w.title)) &&
        (!this.options.windowTitle || w.title.includes(this.options.windowTitle)),
    );
    if (matches.length > 1) {
      const parents = matches.filter((w) => w.parent_window_id == null && w.layer !== 8);
      if (this.mac && parents.length === 1) return parents[0];
      throw new InfrastructureError('Several app windows match; configure cua.windowTitle');
    }
    return matches[0];
  }

  private async windowsForParent(windows: AppWindow[]) {
    if (!this.mac || !windows.length) return windows;
    // Cua can omit attachment metadata. Only accept new service windows in
    // this dedicated, single-app VM and honor explicit parent hints when present.
    const panels = (await this.listWindows(panel)).filter(
      (w) =>
        !this.previousPanels.has(w.window_id) &&
        !windows.some((app) => same(w, app)) &&
        windows.some(
          (app) =>
            (w.parent_window_id == null || app.window_id === w.parent_window_id) &&
            (w.parent_pid == null || app.pid === w.parent_pid),
        ),
    );
    return [...panels, ...windows];
  }

  private async refreshTarget(lost?: AppWindow) {
    // A transient can still appear in WindowServer immediately after dismissal.
    // A still-listed parent gets one fresh scoped capture before declaring loss.
    const dismissed = lost && !same(lost, this.parent) ? lost : undefined;
    const apps = (await this.appWindows()).filter((w) => !same(w, dismissed));
    const parent = apps.find((w) => same(w, this.parent)) ?? this.selectParent(apps);
    if (!parent) {
      const report = await this.checkCrashReport();
      if (report) throw new WindowLostError(report.summary, report);
      throw new InfrastructureError('No approved app window remains');
    }
    this.parent = parent;
    const windows = (await this.windowsForParent(apps)).filter((w) => !same(w, dismissed));
    const panels = windows.filter((w) => !apps.includes(w));
    const modal = apps.filter((w) => w.parent_window_id === parent.window_id || w.layer === 8);
    if (panels.length > 1) throw new InfrastructureError('Multiple open/save panels in the app session');
    const next =
      panels.length === 1
        ? panels[0]!
        : modal.length === 1
          ? modal[0]!
          : (apps.find((w) => same(w, this.target)) ?? parent);
    if (!same(next, this.target)) this.invalidate();
    this.target = next;
    return windows;
  }

  private async capture(tree = true) {
    try {
      if (this.connectionFailure) throw this.connectionFailure;
      if (this.disconnected && this.mac) {
        await this.isolation?.remove();
        await this.openTransport();
      }
      if (!this.mac) return await this.readWindow(tree);
      let lost: AppWindow | undefined;
      for (;;) {
        const windows = await this.refreshTarget(lost);
        try {
          return await this.readWindow(tree, windows);
        } catch (error) {
          if (!windowLost(error)) throw error;
          if (lost) {
            // Classify only after one scoped retry and a final ownership check.
            await this.refreshTarget(this.target);
            throw new InfrastructureError('Approved window could not be captured', { cause: error });
          }
          lost = this.target;
        }
      }
    } catch (error) {
      return this.deliveryFailure(error);
    }
  }

  private async readWindow(
    tree: boolean,
    windows?: AppWindow[],
  ): Promise<Observation & { capture: { kind: 'image'; png: Buffer } }> {
    if (!this.target) throw new Error('No private app window');
    const result = await this.call('get_window_state', {
      pid: this.target.pid,
      window_id: this.target.window_id,
      include_accessibility_tree: tree,
      // Without this Cua answers with text only, on Linux as on macOS.
      tree_format: 'elements',
      max_elements: this.options.maxElements ?? 300,
      max_image_dimension: this.options.maxImageDimension ?? 0,
      timeout_ms: 5000,
    });
    if (
      this.mac &&
      ((result.structuredContent?.window_id != null && result.structuredContent.window_id !== this.target.window_id) ||
        (result.structuredContent?.pid != null && result.structuredContent.pid !== this.target.pid))
    ) {
      throw new Error('Cua returned a capture for a different window');
    }
    const state = stateSchema.parse(
      this.mac
        ? {
            ...result.structuredContent,
            coordinate_frame: result.structuredContent?.coordinate_frame ?? 'window',
            window_title: result.structuredContent?.window_title ?? this.target.title,
          }
        : result.structuredContent,
    );
    const image = result.content.find((part) => part.type === 'image' && part.mimeType === 'image/png');
    if (image?.type !== 'image') throw new Error('Cua did not return a PNG window capture');
    const screenshot = Buffer.from(image.data, 'base64');
    if (
      screenshot.readUInt32BE(16) !== state.screenshot_width ||
      screenshot.readUInt32BE(20) !== state.screenshot_height
    )
      throw new Error('Cua screenshot geometry does not match the window frame');
    const elements: UiElement[] = state.elements.flatMap((element) => {
      const frame = element.screenshot_frame;
      if (!this.mac && (!frame || frame.w <= 0 || frame.h <= 0)) return [];
      const role =
        element.role === 'entry' || element.role === 'AXTextField'
          ? 'textbox'
          : element.role === 'AXButton'
            ? 'button'
            : element.role || UNNAMED_ROLE;
      return [
        {
          ref: element.element_token,
          role,
          name: this.options.redact(element.label ?? ''),
          value: element.value ? this.options.redact(element.value) : undefined,
          box:
            frame && element.visible !== false
              ? { x: frame.x, y: frame.y, width: frame.w, height: frame.h }
              : { x: 0, y: 0, width: 0, height: 0 },
          enabled: element.enabled !== false,
          focused: element.focused,
          interactive: Boolean(element.actions?.length) || role === 'textbox' || role === 'button',
        },
      ];
    });
    return {
      platform: this.platform,
      location: this.options.redact(state.window_title),
      title: this.options.redact(state.window_title),
      capture: { kind: 'image', png: screenshot },
      viewport: { width: state.screenshot_width, height: state.screenshot_height, scale: 1 },
      elements,
      degradedReason: state.degraded_reason
        ? this.options.redact(state.degraded_reason)
        : tree && !elements.length
          ? 'empty element list'
          : undefined,
      windows: (windows ?? [this.target]).map((w) => {
        const active = same(w, this.target);
        const title = this.options.redact(active ? state.window_title : w.title);
        return { id: String(w.window_id), title, location: title, active };
      }),
      volatileRegions: [],
      consoleErrors: [],
      blockedWrites: this.writes?.drain() ?? [],
      at: new Date().toISOString(),
    };
  }

  observe(): Promise<Observation> {
    return this.control.agent(async () => {
      const observation = await this.capture();
      this.lastObservation = observation;
      this.observedVersion = this.control.version;
      return observation;
    });
  }

  private async input(name: string, args: Record<string, unknown>): Promise<void> {
    if (!this.target) throw new Error('No private app window');
    await this.call(name, {
      ...args,
      pid: this.target.pid,
      window_id: this.target.window_id,
      delivery_mode: this.persona ? 'foreground' : this.options.deliveryMode,
    }).catch((error: unknown) => this.deliveryFailure(error));
  }

  private async key(key: string): Promise<void> {
    const aliases: Record<string, string> = {
      command: this.mac ? 'cmd' : 'ctrl',
      cmd: this.mac ? 'cmd' : 'ctrl',
      meta: this.mac ? 'cmd' : 'ctrl',
      control: 'ctrl',
      ctrl: 'ctrl',
      option: this.mac ? 'option' : 'alt',
      alt: this.mac ? 'option' : 'alt',
      shift: 'shift',
    };
    const keys = key.split('+').map((part) => aliases[part.trim().toLowerCase()] ?? part.trim());
    if (keys.length > 1) await this.input('hotkey', { keys });
    else await this.input('press_key', { key: keys[0] });
  }

  private async resolve(action: Extract<DriverAction, { kind: 'tap' | 'type' | 'scroll' }>): Promise<Resolved> {
    const previous = action.ref
      ? this.lastObservation?.elements.find((element) => element.ref === action.ref)
      : undefined;
    if (action.ref && !previous) throw new Error('Unknown ref; look again');
    const locator = previous ? locatorFor(previous) : action.locator;
    if (!locator) return {};
    if (!locator.role && !locator.name && locator.point) {
      const fresh = await this.capture(false);
      if (
        !this.lastObservation ||
        fresh.viewport.width !== this.lastObservation.viewport.width ||
        fresh.viewport.height !== this.lastObservation.viewport.height
      )
        throw new Error('App window resized; look again before using a point');
      if (
        locator.point.x < 0 ||
        locator.point.y < 0 ||
        locator.point.x >= fresh.viewport.width ||
        locator.point.y >= fresh.viewport.height
      )
        throw new Error('Point is outside the app window');
      return { locator };
    }
    if (!locator.role || !locator.name) throw new Error('Cua requires a named target or an explicit screenshot point');
    const fresh = await this.capture();
    const matches = fresh.elements.filter(
      (element) => element.role === locator.role && element.name === locator.name && element.enabled,
    );
    if (matches.length !== 1) throw new Error(`Cua target is missing or ambiguous: ${locator.role} ${locator.name}`);
    if (!this.lastObservation) throw new Error('Window changed; look again');
    const element = matches[0]!;
    const { x, y, width, height } = element.box;
    const framed = width > 0 && height > 0;
    const outside = x + width <= 0 || y + height <= 0 || x >= fresh.viewport.width || y >= fresh.viewport.height;
    if ((this.options.visibleOnly || this.persona) && framed && outside)
      throw new Error('Refused off-screen target outside the visible window');
    if (this.persona && !framed) throw new Error('Refused accessibility-only target without a visible frame');
    return { element, locator, accessibilityOnly: !framed || outside, viewport: fresh.viewport };
  }

  /**
   * How to address an element: by its handle, or by its place on screen. Cua
   * checks a handle through the role name, so without one only the place works.
   */
  private at({ element, viewport }: Resolved, physical = false) {
    if (!physical && element!.role !== UNNAMED_ROLE) return { element_token: element!.ref };
    const { x, y, width, height } = element!.box;
    const [left, right] = [Math.max(0, x), Math.min(viewport!.width, x + width)];
    const [top, bottom] = [Math.max(0, y), Math.min(viewport!.height, y + height)];
    if (left >= right || top >= bottom) throw new Error('Refused off-screen target outside the visible window');
    return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
  }

  private async click(target: Resolved) {
    // A persona clicks physically: that hits the foreground modal even when the tree includes its parent.
    await this.input('click', this.at(target, this.persona));
  }

  async act(action: DriverAction): Promise<ActResult> {
    try {
      return await this.control.agent(async () => {
        if (this.observedVersion !== this.control.version)
          throw new Error('Desktop state changed; look again before acting');
        if (this.persona && this.mac) {
          await this.refreshTarget();
          if (this.observedVersion !== this.control.version)
            throw new Error('Window changed; look again before acting');
        }
        let target: Resolved = {};
        switch (action.kind) {
          case 'tap':
            target = await this.resolve(action);
            if (target.element) await this.click(target);
            else if (target.locator?.point) await this.input('click', target.locator.point);
            else throw new Error('Tap requires a current ref, named locator, or explicit screenshot point');
            break;
          case 'type':
            target = await this.resolve(action);
            if (target.element) await this.click(target);
            if (!action.append) {
              await this.key(this.mac ? 'cmd+a' : 'ctrl+a');
              await this.key(this.mac ? 'Delete' : 'BackSpace');
            }
            if (action.value) await this.input('type_text', { text: action.value });
            if (action.submit) await this.key('Return');
            break;
          case 'press':
            await this.key(action.key);
            break;
          case 'scroll':
            target = await this.resolve(action);
            await this.input('scroll', {
              direction: action.direction,
              amount: 3,
              ...(target.element ? this.at(target) : {}),
            });
            break;
          case 'back':
            await this.key(this.mac ? 'cmd+[' : 'alt+Left');
            break;
          case 'wait':
            await new Promise((resolve) => setTimeout(resolve, action.ms));
            break;
          case 'window': {
            const matches = (await this.windowsForParent(await this.appWindows())).filter((window) =>
              window.title.includes(action.match),
            );
            if (matches.length !== 1)
              throw new Error('Window match must uniquely identify a window in the launched app');
            this.target = matches[0];
            this.invalidate();
            break;
          }
          case 'open':
            throw new Error('Desktop open is unsupported; use app UI or trusted launch arguments');
          case 'upload':
            throw new Error('Uploads are supported on web and Electron only');
          case 'viewport':
            throw new Error('Viewport changes are supported on web and Electron only');
          case 'request':
            throw new Error('HTTP requests require the API driver');
          case 'run':
          case 'session':
            throw new Error('Commands require the CLI driver');
        }
        return {
          ok: true,
          degraded: Boolean(target.locator?.point && !target.element),
          accessibilityOnly: target.accessibilityOnly,
          step: {
            ...stepFor(action, target.element, target.locator),
            ...(target.accessibilityOnly && { accessibilityOnly: true }),
          },
        };
      });
    } catch (error) {
      if (this.mac && windowLost(error) && !(error instanceof WindowLostError && error.report)) {
        this.invalidate();
        try {
          await this.refreshTarget(this.target);
        } catch (loss) {
          return this.deliveryFailure(loss);
        }
        return { ok: false, retryable: false, error: 'Window closed during action; look again' };
      }
      if (windowLost(error) || error instanceof InfrastructureError) throw error;
      return {
        ok: false,
        retryable: false,
        error: this.options.redact(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  private async humanInput(input: HumanInput): Promise<void> {
    const frame = await this.capture(false);
    switch (input.kind) {
      case 'tap':
        if (input.x >= frame.viewport.width || input.y >= frame.viewport.height)
          throw new Error('Point is outside the app window');
        await this.input('click', { x: input.x, y: input.y });
        break;
      case 'type':
        await this.input('type_text', { text: input.value });
        break;
      case 'press':
        await this.key(input.key);
        break;
      case 'scroll':
        await this.input('scroll', { direction: input.direction, amount: 3 });
        break;
    }
    // User text is never recorded as a replayable agent action.
    this.onControlEvent?.({ kind: 'human-action', summary: `Human ${input.kind} in private app window` });
  }

  async settle(
    options: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<{ frames: number; stable: boolean }> {
    return this.control.agent(async () => {
      let previous = '';
      let frames = 0;
      const deadline = Date.now() + (options.timeoutMs ?? 3000);
      while (Date.now() < deadline) {
        const hash = sha256((await this.capture(false)).capture.png);
        frames++;
        if (hash === previous) return { frames, stable: true };
        previous = hash;
        await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 120));
      }
      return { frames, stable: false };
    });
  }

  snapshot(observation: Observation, screenId: string) {
    // An AX token without a visible frame is not evidence of rendered geometry.
    return nativeSnapshot(
      { ...observation, elements: observation.elements.filter(({ box }) => box.width > 0 && box.height > 0) },
      screenId,
    );
  }

  interrupt(): void {
    this.interrupted = true;
    this.control.close();
  }

  /**
   * Cua records the whole private display through ffmpeg. It also writes a
   * folder per action that holds typed text, so all of it stays in the private
   * directory and only the video leaves.
   */
  async startRecording(): Promise<void> {
    // A guest's files stay in the guest, and nothing copies a video out yet.
    if (this.mac) throw new Error('Recording a macOS guest is not supported');
    if (!hasFfmpeg()) throw new Error('Recording needs ffmpeg on the PATH');
    if (this.recordingDir) throw new Error('A recording is already running');
    if (!this.isolation) throw new Error('Cua driver is not connected');
    const directory = join(this.isolation.directory, 'recording');
    const { structuredContent } = await this.call('start_recording', {
      output_dir: directory,
      record_video: true,
      include_accessibility_tree: false,
    });
    // Cua records the actions even when its video fails to start.
    if (structuredContent?.video_active === false) {
      await this.call('stop_recording', {});
      throw new Error(`Cua could not record video: ${structuredContent.last_error}`);
    }
    this.recordingDir = directory;
  }

  async stopRecording(name: string): Promise<string> {
    const directory = this.recordingDir;
    if (!directory) throw new Error('No recording is running');
    this.recordingDir = undefined;
    await this.call('stop_recording', {});
    const file = `${name}.mp4`;
    await copyFile(join(directory, 'recording.mp4'), file);
    return file;
  }

  async close(): Promise<void> {
    this.onFatalInfrastructure = undefined;
    this.control.close();
    const pid = this.isolation?.transport.pid;
    const results = await Promise.allSettled([this.viewer?.close(), this.client?.close()]);
    let killError: unknown;
    // SSH is a single child. Never signal its host process group or a reaped PID.
    if (pid && (!this.mac || this.isolation?.transport.pid === pid)) {
      try {
        process.kill(this.mac ? pid : -pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') killError = error;
      }
    }
    await this.isolation?.remove();
    this.client = undefined;
    this.isolation = undefined;
    this.viewer = undefined;
    this.target = undefined;
    this.appPid = undefined;
    this.recordingDir = undefined;
    this.viewerUrl = undefined;
    if (killError) throw killError;
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
