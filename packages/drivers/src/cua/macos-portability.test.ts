import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InfrastructureError } from '@bugpatrol/core';
import { PNG } from 'pngjs';
import { afterEach, expect, it, vi } from 'vitest';
import type { Environment, EnvironmentTransport } from '../environment/types.js';
import { AppStartupCrashError, type CrashReport } from '../types.js';
import { CuaDriver, type CuaOptions, PINNED_CUA_DRIVER_VERSION } from './driver.js';
import { panel } from './macos.js';

const recorded = JSON.parse(
  readFileSync(new URL(`./fixtures/macos-${PINNED_CUA_DRIVER_VERSION}.json`, import.meta.url), 'utf8'),
);
const bundle = 'org.example.Probe';
const parent = { pid: 42, title: 'Folder Probe', window_id: 9, owner_bundle_id: bundle };
const picker = { pid: 63, title: 'Open', window_id: 10, bundle_id: panel, parent_window_id: 9 };
const report = { summary: 'Probe crashed', excerpt: '{"procName":"Probe"}' };
const drivers: CuaDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
  vi.restoreAllMocks();
});

function fixture(options: Partial<CuaOptions> = {}, platform: Environment['platform'] = 'darwin') {
  const mac = platform === 'darwin';
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const verifyBoundedMode = vi.fn(async () => {});
  const checkCrashReport = vi.fn(async (_hint?: string): Promise<CrashReport | undefined> => undefined);
  const png = PNG.sync.write(new PNG({ width: 100, height: 80 })).toString('base64');
  // Direct capture consent was absent on the recording host. Keep the AX rows intact,
  // supply a separate PNG and geometry for the successful capture path.
  const fake = {
    windows: [{ ...parent, pid: mac ? 42 : 7 }] as Record<string, unknown>[],
    state: {
      elements: recorded.elements,
      screenshot_width: 100,
      screenshot_height: 80,
      screenshot_frame_valid: true,
      ...(!mac && { coordinate_frame: 'window', window_title: 'Linux' }),
    } as Record<string, unknown>,
    pid: undefined as number | undefined,
    abort: false,
    lost: false,
    directory: '/tmp/probe',
    recording: {} as Record<string, unknown>,
  };
  let transport: EnvironmentTransport['transport'];
  const environment: Environment = {
    platform,
    name: mac ? 'lume-vm' : 'xvfb',
    startupCrashWaitMs: 10,
    bundleId: mac ? bundle : undefined,
    verifyBoundedMode,
    checkCrashReport,
    provision: vi.fn(),
    run: vi.fn(),
    copyIn: vi.fn(),
    afterSetup: vi.fn(),
    dispose: vi.fn(),
    prerequisites: vi.fn(),
    platformNote: vi.fn(),
    async transport() {
      transport = {
        get pid() {
          return fake.pid;
        },
        async start() {},
        async close() {
          this.onclose?.();
        },
        async send(message) {
          if (!('method' in message && 'id' in message)) return;
          const reply = (result: Record<string, unknown>) =>
            this.onmessage?.({ jsonrpc: '2.0', id: message.id, result });
          if (message.method === 'initialize')
            return reply({
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            });
          if (message.method === 'tools/list')
            return reply({
              tools: [
                'launch_app',
                'list_windows',
                'get_window_state',
                'click',
                'type_text',
                'press_key',
                'hotkey',
                'scroll',
              ].map((name) => ({ name, inputSchema: { type: 'object' } })),
            });
          const { name, arguments: args } = message.params as { name: string; arguments: Record<string, unknown> };
          calls.push({ name, args });
          if (fake.abort) {
            fake.abort = false;
            throw new Error('AbortError: cancelled');
          }
          if (name === 'get_window_state') {
            if (fake.lost) {
              fake.lost = false;
              fake.windows = [parent];
              return reply({
                content: [],
                structuredContent: { status: 'refused', refusal: { code: 'window_id_not_found', message: 'gone' } },
              });
            }
            return reply({
              content: [{ type: 'image', mimeType: 'image/png', data: png }],
              structuredContent: fake.state,
            });
          }
          reply({
            content: [],
            structuredContent:
              name === 'launch_app'
                ? { pid: 7, name: 'Probe' }
                : name === 'list_windows'
                  ? { windows: fake.windows }
                  : name === 'start_recording'
                    ? fake.recording
                    : {},
          });
        },
      };
      return { transport, directory: fake.directory, remove: async () => transport.close() };
    },
  };
  const driver = new CuaDriver(
    {
      command: 'cua-driver',
      windowManager: 'openbox',
      deliveryMode: 'background',
      launch: '/bin/probe',
      args: ['--test'],
      viewport: { width: 100, height: 80 },
      viewer: { enabled: false, port: 0, allowTakeover: false },
      redact: (s) => s,
      ...options,
    },
    environment,
  );
  drivers.push(driver);
  const fatal = vi.fn();
  driver.onFatalInfrastructure = fatal;
  return {
    driver,
    fake,
    verifyBoundedMode,
    checkCrashReport,
    fatal,
    disconnect: () => transport.close(),
    requests: (tool: string) => calls.filter((c) => c.name === tool).map((c) => c.args),
  };
}

it('adapts recorded structured AX rows, scopes child windows and honors capture limits', async () => {
  const { driver, requests, fake } = fixture({ maxImageDimension: 900, maxElements: 700 });
  await driver.connect();
  expect(requests('launch_app')).toEqual([{ bundle_id: bundle, additional_arguments: ['--test'] }]);
  expect(requests('get_window_state')[0]).toMatchObject({
    pid: 42,
    window_id: 9,
    tree_format: 'elements',
    max_image_dimension: 900,
    max_elements: 700,
  });
  const observed = await driver.observe();
  expect(observed.title).toBe('Folder Probe');
  expect(observed.elements.length).toBeGreaterThan(0);
  expect(observed.elements).toContainEqual(expect.objectContaining({ name: 'Name', role: 'textbox' }));
  fake.state = { ...recorded, pid: parent.pid, window_id: parent.window_id };
  await expect(driver.observe()).rejects.toThrow();
});

it.each(['linux', 'darwin'] as const)('translates shortcuts on %s', async (platform) => {
  const { driver, requests } = fixture({}, platform);
  await driver.connect();
  const mac = platform === 'darwin';
  if (!mac) expect(requests('launch_app')[0]).toEqual({ launch_path: '/bin/probe', additional_arguments: ['--test'] });
  expect(requests('get_window_state')[0]).toMatchObject({ max_image_dimension: 0, max_elements: 300 });
  await driver.act({ kind: 'type', value: 'test' });
  await driver.act({ kind: 'back' });
  await driver.act({ kind: 'press', key: 'Command+Option+x' });
  expect(requests('hotkey').map((x) => x.keys)).toEqual(
    mac
      ? [
          ['cmd', 'a'],
          ['cmd', '['],
          ['cmd', 'option', 'x'],
        ]
      : [
          ['ctrl', 'a'],
          ['alt', 'Left'],
          ['ctrl', 'alt', 'x'],
        ],
  );
  expect(requests('press_key')[0]?.key).toBe(mac ? 'Delete' : 'BackSpace');
});

it.each([{ windowTitlePattern: '^Folder P.obe$' }, { windowTitle: 'der Pr' }])(
  'selects the approved window with %o',
  async (options) => {
    const { driver, fake, requests } = fixture(options);
    fake.windows.push(
      { ...parent, title: 'Other', window_id: 11 },
      { ...parent, owner_bundle_id: 'org.example.Other' },
    );
    await driver.connect();
    expect(requests('get_window_state')[0]?.window_id).toBe(9);
  },
);

it.each(['Cancel', 'Open'])('reacquires the parent after %s', async (label) => {
  const { driver, fake, requests, checkCrashReport } = fixture();
  fake.windows.push({ ...picker, window_id: 13 });
  await driver.connect();
  fake.windows.push(picker, { ...picker, window_id: 14, parent_window_id: 88 });
  fake.state.elements = [{ element_token: 'button', role: 'AXButton', label }];
  expect((await driver.observe()).windows?.map((w) => w.id)).toEqual(['10', '9']);
  expect((await driver.act({ kind: 'tap', ref: 'button' })).ok).toBe(true);
  expect(requests('click')[0]?.pid).toBe(63);
  if (label === 'Open') fake.lost = true;
  else fake.windows = [parent];
  expect((await driver.observe()).windows?.find((w) => w.active)?.id).toBe('9');
  expect(checkCrashReport).not.toHaveBeenCalled();
});

it.each([report, { ...report, excerpt: '{"procName":"Other"}' }, undefined])(
  'classifies missing parent with %o',
  async (diagnostic) => {
    const { driver, fake, checkCrashReport, fatal } = fixture();
    await driver.connect();
    fake.windows = [];
    checkCrashReport.mockResolvedValue(diagnostic);
    if (diagnostic === report) {
      await expect(driver.observe()).rejects.toMatchObject({ report });
      expect(fatal).not.toHaveBeenCalled();
    } else {
      await expect(driver.observe()).rejects.toBeInstanceOf(InfrastructureError);
      expect(fatal).toHaveBeenCalledOnce();
    }
    expect(checkCrashReport).toHaveBeenCalledWith('Probe');
  },
);

it.each(['capture', 'window'])('polls for delayed startup reports after missing %s', async (failure) => {
  const { driver, fake, checkCrashReport, fatal } = fixture();
  if (failure === 'window') fake.windows = [];
  else fake.state = { ...recorded, pid: parent.pid, window_id: parent.window_id };
  checkCrashReport.mockResolvedValueOnce(undefined).mockResolvedValue(report);
  await expect(driver.connect()).rejects.toBeInstanceOf(AppStartupCrashError);
  expect(fatal).not.toHaveBeenCalled();
  expect(checkCrashReport).toHaveBeenCalledTimes(2);
});
it('treats unexplained startup loss as infrastructure', async () => {
  const { driver, fake } = fixture();
  fake.windows = [];
  await expect(driver.connect()).rejects.toBeInstanceOf(InfrastructureError);
});
it('rechecks bounded mode before reconnecting and never repeats launch', async () => {
  const { driver, disconnect, verifyBoundedMode, requests, fatal } = fixture();
  await driver.connect();
  await disconnect();
  await driver.observe();
  await disconnect();
  verifyBoundedMode.mockRejectedValue(new Error('unbounded'));
  await expect(driver.observe()).rejects.toThrow(/bounded/);
  verifyBoundedMode.mockResolvedValue(undefined);
  await expect(driver.observe()).rejects.toThrow(/bounded/);
  expect(verifyBoundedMode).toHaveBeenCalledTimes(3);
  expect(requests('launch_app')).toHaveLength(1);
  expect(requests('get_window_state')).toHaveLength(2);
  expect(fatal).toHaveBeenCalled();
});
it('requires a fresh observation after cancellation', async () => {
  const { driver, fake, requests } = fixture();
  await driver.connect();
  fake.abort = true;
  expect((await driver.act({ kind: 'back' })).ok).toBe(false);
  expect((await driver.act({ kind: 'back' })).error).toMatch(/look again/);
  await driver.observe();
  expect((await driver.act({ kind: 'back' })).ok).toBe(true);
  expect(requests('hotkey')).toHaveLength(2);
});
it('refuses off-screen actions and flags accessibility-only steps', async () => {
  const { driver, fake, requests } = fixture({ visibleOnly: true });
  fake.state.elements = [
    { element_token: 'off', role: 'AXButton', label: 'Outside', screenshot_frame: { x: 100, y: 10, w: 5, h: 5 } },
    { element_token: 'ax', role: 'AXButton', label: 'Hidden' },
    { element_token: 'edge', role: 'AXButton', label: 'Partial', screenshot_frame: { x: -3, y: 1, w: 6, h: 4 } },
  ];
  await driver.connect();
  await expect(driver.act({ kind: 'tap', ref: 'off' })).resolves.toMatchObject({
    ok: false,
    error: expect.stringMatching(/off-screen/),
  });
  expect(requests('click')).toHaveLength(0);
  await expect(driver.act({ kind: 'tap', ref: 'edge' })).resolves.toMatchObject({ ok: true, accessibilityOnly: false });
  await expect(driver.act({ kind: 'tap', ref: 'ax' })).resolves.toMatchObject({
    ok: true,
    accessibilityOnly: true,
    step: { accessibilityOnly: true },
  });
});

it('signals only the remaining SSH child during VM teardown', async () => {
  const { driver, fake } = fixture();
  await driver.connect();
  fake.pid = 987654;
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  await driver.close();
  expect(kill.mock.calls).toEqual([[fake.pid, 'SIGKILL']]);
});

it('reacquires a renamed parent after an app-owned sheet closes', async () => {
  const { driver, fake, checkCrashReport } = fixture();
  await driver.connect();
  fake.windows.push({ ...parent, title: 'Sheet', window_id: 12, parent_window_id: 9 });
  expect((await driver.observe()).title).toBe('Sheet');
  fake.windows = [{ ...parent, title: 'Renamed', window_id: 13 }];
  expect((await driver.observe()).title).toBe('Renamed');
  expect(checkCrashReport).not.toHaveBeenCalled();
});

it('leaves startup untested if a report names a different process', async () => {
  const { driver, fake, checkCrashReport } = fixture();
  fake.windows = [];
  checkCrashReport.mockResolvedValue({ ...report, excerpt: '{"procName":"Other"}' });
  await expect(driver.connect()).rejects.toBeInstanceOf(InfrastructureError);
});

it('surfaces the daemon degradation reason even when it supplies rows', async () => {
  const { driver, fake } = fixture();
  fake.state.degraded_reason = 'ax_app_launching';
  await driver.connect();
  expect((await driver.observe()).degradedReason).toBe('ax_app_launching');
});

it('retries a still-approved parent before consulting crash diagnostics', async () => {
  const { driver, fake, checkCrashReport } = fixture();
  await driver.connect();
  fake.lost = true;
  checkCrashReport.mockResolvedValue(report);
  expect((await driver.observe()).title).toBe(parent.title);
  expect(checkCrashReport).not.toHaveBeenCalled();
});

it('uses visible points instead of accessibility presses for persona clicks', async () => {
  const { driver, fake, requests } = fixture();
  fake.state.elements = [
    { element_token: 'ax', role: 'AXButton', label: 'Background' },
    { element_token: 'shown', role: 'AXButton', label: 'Shown', screenshot_frame: { x: 10, y: 10, w: 6, h: 4 } },
  ];
  await driver.connect();
  driver.enableVisibleOnly();
  expect((await driver.act({ kind: 'tap', ref: 'ax' })).ok).toBe(false);
  expect((await driver.act({ kind: 'tap', ref: 'shown' })).ok).toBe(true);
  expect(requests('click')).toEqual([expect.objectContaining({ x: 13, y: 12, delivery_mode: 'foreground' })]);
  expect(requests('click')[0]).not.toHaveProperty('element_token');
  fake.windows.push({ ...parent, title: 'Sheet', window_id: 12, parent_window_id: 9 });
  expect((await driver.act({ kind: 'press', key: 'Return' })).ok).toBe(false);
  expect(requests('press_key')).toHaveLength(0);
});

it('records the private display through Cua and keeps only the video', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-recording-'));
  const { driver, fake, requests } = fixture({}, 'linux');
  fake.directory = root;
  await driver.connect();
  await driver.startRecording();
  await expect(driver.startRecording()).rejects.toThrow('already running');
  expect(requests('start_recording')).toEqual([
    { output_dir: join(root, 'recording'), record_video: true, include_accessibility_tree: false },
  ]);
  await mkdir(join(root, 'recording'));
  await writeFile(join(root, 'recording', 'recording.mp4'), 'video');
  const file = await driver.stopRecording(join(root, 'session'));
  expect(file).toBe(join(root, 'session.mp4'));
  expect(await readFile(file, 'utf8')).toBe('video');
  expect(requests('stop_recording')).toHaveLength(1);
  await expect(driver.stopRecording('again')).rejects.toThrow('No recording');
  await rm(root, { recursive: true, force: true });
});

it('does not record a macOS guest, whose files stay in the guest', async () => {
  const { driver, requests } = fixture();
  await driver.connect();
  await expect(driver.startRecording()).rejects.toThrow('macOS guest');
  expect(requests('start_recording')).toEqual([]);
});

it('reports why Cua could not start the video, and leaves no recording running', async () => {
  const { driver, fake, requests } = fixture({}, 'linux');
  fake.recording = { video_active: false, last_error: 'ffmpeg exited' };
  await driver.connect();
  await expect(driver.startRecording()).rejects.toThrow('ffmpeg exited');
  expect(requests('stop_recording')).toHaveLength(1);
  await expect(driver.stopRecording('never')).rejects.toThrow('No recording');
});

it('asks Cua for structured elements on Linux too', async () => {
  const { driver, requests } = fixture({}, 'linux');
  await driver.connect();
  expect(requests('get_window_state')[0]).toMatchObject({ tree_format: 'elements' });
});

it('acts by position on an element that Cua names no role for', async () => {
  const { driver, fake, requests } = fixture({}, 'linux');
  const element = (row: number, label: string, role: string, x: number) => ({
    element_token: `s00000001:${row}`,
    role,
    label,
    actions: ['click'],
    screenshot_frame: { x, y: 10, w: 20, h: 10 },
  });
  fake.state.elements = [element(1, 'Commit', '', 10), element(2, 'Far', '', 500), element(3, 'Name', 'entry', 40)];
  await driver.connect();
  const ref = async (name: string) => (await driver.observe()).elements.find((e) => e.name === name)!.ref;
  expect((await driver.observe()).elements[0]).toMatchObject({ role: 'unnamed', interactive: true });
  expect(await driver.act({ kind: 'tap', ref: await ref('Commit') })).toMatchObject({ ok: true });
  expect(await driver.act({ kind: 'scroll', direction: 'down', ref: await ref('Commit') })).toMatchObject({ ok: true });
  expect(await driver.act({ kind: 'tap', ref: await ref('Far') })).toMatchObject({
    ok: false,
    error: expect.stringContaining('off-screen'),
  });
  expect(await driver.act({ kind: 'tap', ref: await ref('Name') })).toMatchObject({ ok: true });
  const [byPlace, byHandle, ...rest] = requests('click');
  expect(rest).toEqual([]);
  expect(byPlace).toMatchObject({ x: 20, y: 15 });
  expect(byPlace).not.toHaveProperty('element_token');
  expect(byHandle).toMatchObject({ element_token: 's00000001:3' });
  expect(requests('scroll')).toMatchObject([{ x: 20, y: 15 }]);
});
