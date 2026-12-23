import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, parseConfig } from '@bugpatrol/core';
import { MODEL_KEYS } from '@bugpatrol/decide';
import type { Driver, Environment, EnvironmentRunStep } from '@bugpatrol/drivers';
import { afterEach, expect, it, vi } from 'vitest';
import { withAppSession } from './app-session.js';
import { startApp } from './lifecycle.js';
import { exploreApp } from './roles/explorer.js';
import { reviewPullRequest } from './roles/review.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-session-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fixture(fail?: string) {
  const events: string[] = [];
  const stage = async (name: string) => {
    events.push(name);
    if (fail === name) throw new Error(name);
  };
  const config = parseConfig({
    version: 1,
    app: {
      platform: 'desktop',
      connect: { cua: { launch: 'app' } },
      setup: [{ on: 'env', run: 'setup', capture: { ID: 'id=(.+)' } }],
      teardown: [{ on: 'env', run: 'teardown' }],
    },
  });
  const run = vi.fn(async (step: EnvironmentRunStep) => {
    await stage(step.run);
    return { code: 0, stdout: 'id=captured', stderr: '' };
  });
  const environment: Environment = {
    name: 'fixture',
    platform: 'linux',
    prerequisites: async () => undefined,
    platformNote: () => 'Test desktop',
    provision: () => stage('provision'),
    run,
    copyIn: vi.fn(async () => {}),
    afterSetup: async (captures) => {
      expect(captures).toEqual({ ID: 'captured' });
      await stage('afterSetup');
    },
    transport: async () => {
      throw new Error('unexpected transport');
    },
    dispose: () => stage('dispose'),
  };
  const driver: Driver = {
    platform: 'desktop',
    connect: () => stage('connect'),
    close: () => stage('close'),
    act: vi.fn(),
    observe: vi.fn(),
    snapshot: vi.fn(),
    settle: vi.fn(),
  };
  const options = { root: process.cwd(), config, vars: new Vars(), environment, createDriver: () => driver };
  return { options, events, run, session: () => withAppSession(options, () => stage('explore')) };
}

it('keeps the environment through teardown and passes only setup captures to afterSetup', async () => {
  const { session, events } = fixture();
  await session();
  expect(events).toEqual(['provision', 'setup', 'afterSetup', 'connect', 'explore', 'close', 'teardown', 'dispose']);
});

it('records an open guest network and collects logs before disposal even on connection failure', async () => {
  const { options, events } = fixture('connect');
  const root = await project();
  const config = parseConfig({
    version: 1,
    app: {
      platform: 'desktop',
      setup: options.config.app.setup,
      connect: {
        cua: {
          bundleId: 'org.example.Editor',
          environment: { kind: 'lume-vm', baseImage: 'qa-base', network: 'open' },
        },
      },
    },
  });
  const workspace = new Workspace(root);
  const record = await workspace.startSession('explorer');
  const emit = vi.fn();
  options.environment.collectDiagnostics = async (dir) => {
    expect(dir).toContain(record.id);
    events.push('diagnostics');
  };
  const result = await exploreApp({ ...options, root, config, emit }, record, vi.fn());
  expect(result).toMatchObject({ guestNetwork: 'open', outcomeStatus: 'not tested' });
  expect(emit).toHaveBeenCalledWith(expect.stringContaining('network is open'));
  expect(events.slice(-2)).toEqual(['diagnostics', 'dispose']);
});

it.each(['provision', 'setup', 'afterSetup', 'connect', 'explore', 'close', 'teardown'])(
  'disposes once when %s fails',
  async (stage) => {
    const { events, session } = fixture(stage);
    if (stage === 'teardown') await session();
    else await expect(session()).rejects.toThrow(stage);
    expect(events.filter((name) => name === 'dispose')).toHaveLength(1);
    expect(events.at(-1)).toBe('dispose');
    if (stage !== 'provision') expect(events.at(-2)).toBe('teardown');
  },
);

it.each(['SIGINT', 'SIGTERM'] as const)('cleans up on %s during a pending callback', async (signal) => {
  const { options, events } = fixture();
  const listeners = process.listenerCount(signal);
  await expect(
    withAppSession(options, async () => {
      process.emit(signal, signal);
      await new Promise(() => {});
    }),
  ).rejects.toThrow('interrupted');
  expect(events.slice(-3)).toEqual(['close', 'teardown', 'dispose']);
  expect(process.listenerCount(signal)).toBe(listeners);
});

it('disposes on an environment step timeout', async () => {
  const { options, events, run } = fixture();
  options.config.app.setup[0]!.timeoutMs = 10;
  run.mockImplementationOnce(() => new Promise(() => {}));
  await expect(withAppSession(options, vi.fn())).rejects.toThrow('timed out');
  expect(events.slice(-2)).toEqual(['teardown', 'dispose']);
});

it('refuses future review strategies before any setup or GitHub work', async () => {
  const {
    options: { config },
  } = fixture();
  Object.assign(config.app.connect.cua!, { environment: { kind: 'other' } });
  const gh = vi.fn();
  await expect(reviewPullRequest('.', config, 1, { gh })).rejects.toThrow('default xvfb');
  expect(gh).not.toHaveBeenCalled();
});

it('does not expand the host in guest commands or forward its environment', async () => {
  vi.stubEnv('SENTINEL', 'private-host-value');
  vi.stubEnv('GH_TOKEN', 'private-github-value');
  vi.stubEnv('ORDINARY', 'allowed');
  const { options, run, session } = fixture();
  Object.assign(options.config.app.setup[0]!, {
    run: 'echo ${SENTINEL}',
    cwd: '${SENTINEL}',
    env: { VALUE: '${ORDINARY}', OTHER: '${GH_TOKEN}' },
  });
  await session();
  expect(run.mock.calls[0]![0].env).toEqual({ VALUE: 'allowed', OTHER: '${GH_TOKEN}' });
  expect(JSON.stringify(run.mock.calls)).not.toContain('private-');
});

it('withholds credentials from host inheritance, shell interpolation, cwd and teardown until declared', async () => {
  const root = await project();
  const keys = [...Object.values(MODEL_KEYS), 'GH_TOKEN', 'GITHUB_TOKEN'];
  for (const key of keys) vi.stubEnv(key, 'withheld-value');
  vi.stubEnv('ORDINARY', 'ordinary-value');
  await mkdir(join(root, '${GH_TOKEN}'));
  const check = keys.map((key) => `test -z "$${key}" && test -z "\${${key}}"`).join(' && ');
  const command = {
    cwd: '${GH_TOKEN}',
    run: `${check} && test "\${ORDINARY}" = ordinary-value && echo ok >> ../checked`,
  };
  const app = parseConfig({
    version: 1,
    app: {
      platform: 'cli',
      setup: [
        command,
        {
          inheritEnv: false,
          env: { GH_TOKEN: '${GH_TOKEN}', OPENAI_API_KEY: '${OPENAI_API_KEY}', EXPLICIT: '${ORDINARY}' },
          run: 'test -z "$ORDINARY" && test "$EXPLICIT" = ordinary-value && test "$GH_TOKEN" = withheld-value && test "${OPENAI_API_KEY}" = withheld-value && test -n "$PATH" && test "$BUGPATROL_SOURCE" = "$BUGHUNTERS_SOURCE"',
        },
      ],
      teardown: [command],
    },
  }).app;
  const running = await startApp(app, { root, vars: new Vars(['OPENAI_API_KEY']) });
  await running.stop();
  expect(await readFile(join(root, 'checked'), 'utf8')).toBe('ok\nok\n');
});

it('copies only artifacts inside the root, including checks on nested symlinks', async () => {
  const root = await project();
  const outside = await project();
  await writeFile(join(root, 'artifact'), 'data');
  await mkdir(join(root, 'tree'));
  await symlink(outside, join(root, 'tree', 'escape'));
  const { options } = fixture();
  const copy = async (from: string) => {
    const app = parseConfig({
      version: 1,
      app: { platform: 'desktop', connect: { cua: { launch: 'app' } }, setup: [{ copy: { from, to: 'guest' } }] },
    }).app;
    await (await startApp(app, { ...options, root })).stop();
  };
  await copy('artifact');
  expect(options.environment.copyIn).toHaveBeenCalledWith(await realpath(join(root, 'artifact')), 'guest');
  for (const from of ['.', '../artifact', 'tree/escape', 'tree']) await expect(copy(from)).rejects.toThrow(ConfigError);
  expect(options.environment.copyIn).toHaveBeenCalledTimes(1);
});

it.each(['launch', 'args', 'windowTitle'])(
  'rejects an undeclared host variable in cua.%s before connecting',
  async (field) => {
    vi.stubEnv('SENTINEL', 'private-host-value');
    const { options } = fixture();
    Object.assign(options.config.app.connect.cua!, { [field]: field === 'args' ? ['${SENTINEL}'] : '${SENTINEL}' });
    await expect(withAppSession({ ...options, createDriver: undefined }, vi.fn())).rejects.toThrow(
      'Unknown variable SENTINEL',
    );
  },
);

it('sends only declared values and captures in the actual launch_app request', async () => {
  vi.stubEnv('SENTINEL', 'private-host-value');
  const { options } = fixture();
  const requests: unknown[] = [];
  const transport: Awaited<ReturnType<Environment['transport']>>['transport'] = {
    async start() {},
    async close() {
      this.onclose?.();
    },
    async send(message) {
      if (!('method' in message && 'id' in message)) return;
      const reply = (result: Record<string, unknown>) => this.onmessage?.({ jsonrpc: '2.0', id: message.id, result });
      if (message.method === 'initialize') {
        reply({
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' },
        });
      } else if (message.method === 'tools/list') {
        reply({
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
      } else {
        requests.push(message.params);
        reply({ isError: true, content: [{ type: 'text', text: 'stop after launch' }] });
      }
    },
  };
  options.environment.transport = async () => ({ transport, directory: '/private', remove: async () => {} });
  options.vars.set('APP', 'example');
  Object.assign(options.config.app.connect.cua!, { launch: '${APP}', args: ['${ID}', '{{PRIVATE_DIR}}/data'] });
  await expect(withAppSession({ ...options, createDriver: undefined }, vi.fn())).rejects.toThrow('stop after launch');
  expect(requests).toEqual([
    expect.objectContaining({
      name: 'launch_app',
      arguments: { launch_path: 'example', additional_arguments: ['captured', '/private/data'] },
    }),
  ]);
  expect(JSON.stringify(requests)).not.toContain('private-host-value');
});

it('disposes a partially provisioned environment on interrupt', async () => {
  const { options, events } = fixture();
  options.environment.provision = async () => {
    process.emit('SIGINT', 'SIGINT');
    await new Promise(() => {});
  };
  await expect(withAppSession(options, vi.fn())).rejects.toThrow('interrupted');
  expect(events).toEqual(['dispose']);
});

it('stops a host setup command on timeout even if it ignores normal termination', async () => {
  const { options, events } = fixture();
  options.config.app.setup = parseConfig({
    version: 1,
    app: { platform: 'cli', setup: [{ run: "trap '' TERM; sleep 10", timeoutMs: 50 }] },
  }).app.setup;
  await expect(withAppSession(options, vi.fn())).rejects.toThrow('Setup command');
  expect(events).toEqual(['provision', 'teardown', 'dispose']);
});

it.each([
  { record: true, fails: '', platform: 'desktop', calls: ['start', 'explore', 'stop'] },
  { record: true, fails: 'start', platform: 'desktop', calls: ['start', 'explore'] },
  { record: true, fails: 'stop', platform: 'desktop', calls: ['start', 'explore', 'stop'] },
  { record: true, fails: 'explore', platform: 'desktop', calls: ['start', 'explore', 'stop'] },
  { record: true, fails: '', platform: 'web', calls: ['explore'] },
  { record: false, fails: '', platform: 'desktop', calls: ['explore'] },
] as const)('records a desktop session when asked (record=$record, $platform, failing=$fails)', async (row) => {
  const root = await project();
  const { options, events } = fixture();
  options.config.agents.explorer.record = row.record;
  options.config.app.platform = row.platform;
  const step = async (name: 'start' | 'explore' | 'stop') => {
    events.push(name);
    if (row.fails === name) throw new Error(`${name} broke`);
  };
  const driver = options.createDriver();
  driver.startRecording = () => step('start');
  driver.stopRecording = async (name) => {
    await step('stop');
    return `${name}.mp4`;
  };
  const session = await new Workspace(root).startSession('explorer');
  const emit = vi.fn();
  const result = await exploreApp({ ...options, root, emit }, session, () => step('explore'));
  expect(events.filter((name) => ['start', 'explore', 'stop'].includes(name))).toEqual(row.calls);
  // A broken recording is not a broken session: only a broken exploration is.
  expect(JSON.stringify(result).includes('broke')).toBe(row.fails === 'explore');
});
