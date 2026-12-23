import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InfrastructureError, parseConfig } from '@bugpatrol/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEnvironment } from './factory.js';
import { LumeVmEnvironment } from './lume-vm.js';

let root: string;
const ledger = () => join(root, '.bugpatrol/runs/environments.jsonl');
const log = () => readFile(join(root, 'calls'), 'utf8');
const fail = (which: string) => writeFile(join(root, 'fault'), which);
const sessions: LumeVmEnvironment[] = [];
const script = String.raw`#!/bin/sh
cd "$(dirname "$0")" || exit 1
program=$(basename "$0")
printf '%s %s\n' "$program" "$*" >> calls
fault=$(cat fault)
case "$program" in
pfctl) [ "$fault" = pf ] || echo 'block drop in quick on bridge100 all';;
lume)
  case "$1 $2" in
    "run --help") echo '--display --network --no-clipboard-device --no-audio-device'; [ "$fault" = flags ] || echo --vnc;;
    "delete --help") [ "$fault" = force ] || echo --force;;
    "--version ") echo 'lume 1.2.3';;
    clone*) grep -q "$3" .bugpatrol/runs/environments.jsonl || exit 2
      echo "$3" > current
      [ "$fault" != clone ] || exit 4;;
    run*) [ "$fault" != boot ] || exit 1
      exec sleep 60;;
    get*) [ "$fault" != boot ] || exit 1
      echo '[{"ipAddress":"192.168.64.2"}]';;
    delete*) [ "$3" = --force ] || exit 9
      [ "$fault" = delete ] || : > current;;
    ls*) if [ "$fault" = list ]; then echo 'invalid'; exit; fi
      printf '[{"name":"qa-base","status":"stopped"},{"name":"bugpatrol-unowned"}'
      if [ -s current ]; then printf ',{"name":"%s"}' "$(cat current)"; fi
      echo ']';;
  esac;;
ssh)
  for last do :; done
  case "$last" in
    true) [ "$fault" != ssh ] || exit 255;;
    *loginwindow*) [ "$fault" != gui ] || exit 1;;
    route*) [ "$fault" = route ] || echo 192.168.64.1;;
    *curl*|ping*|*'nc -vz'*)
      # Execute the actual classifiers, with no access to real network tools.
      curl() {
        case "$fault" in
          public) echo 0.001000; return 0;;
          error) return 127;;
          uncertain) return 6;;
          dns) echo 0.000000:0.000000; return 28;;
          *) echo 0.000000:0.000123; return 28;;
        esac
      }
      ping() { [ "$fault" = gateway ] || return 2; }
      nc() { [ "$fault" = host ] && return 0; echo 'Operation timed out' >&2; return 1; }
      eval "$last";;
    *'find "'*) printf '/logs/Old.ips\0'
      if [ -f ready ]; then printf '/logs/Other.ips\0/logs/Editor-2026.ips\0'; fi;;
    *'--version') if [ "$fault" = version ]; then echo 'cua-driver 0.20.0'; else echo 'cua-driver 0.73.7'; fi;;
    head*Other*) echo '{"procName":"Other"}';;
    head*) echo '{"app_name":"Editor"}';;
    *'launchctl bootstrap'*) [ "$fault" != agent ] || exit 1
      touch ready;;
    *'permissions status'*) attribution=driver-daemon
      if [ "$fault" = attribution ]; then attribution=caller; fi
      printf '{"accessibility":true,"screen_recording":true,"source":{"attribution":"%s"}}' "$attribution";;
    *' status') case "$fault" in
      mode) echo '{"daemon_running":true,"permission_mode":"unrestricted"}';;
      stopped) echo '{"daemon_running":false,"permission_mode":"bounded"}';;
      text) printf 'Cua Driver daemon is running\nPermission mode: bounded (command line)\n';;
      *) echo '{"daemon_running":true,"permission_mode":"bounded"}';;
      esac;;
    *' mcp') cat >/dev/null;;
    exec*) [ -z "$SENTINEL" ] || exit 9
      echo captured;;
  esac;;
scp) [ "$fault" != copy ] || exit 1;;
esac
exit 0
`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bugpatrol-lume-'));
  await mkdir(join(root, '.bugpatrol/runs'), { recursive: true });
  await mkdir(join(root, '.bugpatrol/lume'));
  for (const file of ['id_ed25519', 'known_hosts']) await writeFile(join(root, '.bugpatrol/lume', file), 'fixture');
  for (const name of ['lume', 'ssh', 'scp', 'pfctl']) await writeFile(join(root, name), script, { mode: 0o755 });
  await fail('');
  vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
  vi.stubEnv('SENTINEL', 'never-forward-me');
});

afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map((vm) => vm.dispose()));
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function config(options = {}, fields = {}) {
  return parseConfig({
    version: 1,
    app: {
      platform: 'desktop',
      connect: {
        cua: {
          bundleId: '{{BUNDLE_ID}}',
          environment: { kind: 'lume-vm', baseImage: 'qa-base', ...options },
          ...fields,
        },
      },
    },
  });
}

function vm(options = {}) {
  const cua = config(options).app.connect.cua!;
  const strategy = cua.environment;
  if (typeof strategy !== 'object' || strategy.kind !== 'lume-vm') throw new Error('Expected lume-vm');
  const desktop = new LumeVmEnvironment(strategy, cua, root, { waitMs: 0 });
  sessions.push(desktop);
  return desktop;
}
const captures = { BUNDLE_ID: 'org.example.Editor' };

it('validates desktop alternatives, regex and bounded defaults', () => {
  const parsed = config();
  expect(createEnvironment(parsed, { root })).toBeInstanceOf(LumeVmEnvironment);
  expect(parsed.app.connect.cua).toMatchObject({
    maxElements: 300,
    maxImageDimension: 0,
    environment: { network: 'nat-blocked', sessionTtlSeconds: 7200, startupCrashWaitMs: 30000 },
  });
  expect(() => config({}, { windowTitlePattern: '[' })).toThrow();
  expect(() => config({}, { bundleId: undefined })).toThrow();
  expect(() => config({ sessionTtlSeconds: 0 })).toThrow();
  expect(() => config({ probeHostPort: 22 })).toThrow();
});

it('boots, checks containment, runs setup, scopes the GUI daemon, connects and collects only fresh reports', async () => {
  const desktop = vm({ guestLogs: ['/tmp/example.log'], probeGatewayHost: '10.0.0.1' });
  expect(desktop.platformNote()).toContain('macOS VM');
  await desktop.provision();
  const row = JSON.parse(await readFile(ledger(), 'utf8'));
  expect(row).toMatchObject({ pid: process.pid, kind: 'lume-vm', startedAt: expect.any(String) });
  expect(await desktop.checkCrashReport('Editor')).toBeUndefined();
  const output = await desktop.run({
    run: 'echo "$EXPLICIT"',
    env: { EXPLICIT: "guest's value" },
    cwd: '{{PRIVATE_DIR}}',
    timeoutMs: 5000,
    background: false,
    capture: {},
  });
  expect(output.stdout).toBe('captured\n');
  await desktop.copyIn(join(root, 'artifact'), '{{PRIVATE_DIR}}/input');
  const before = Date.now();
  await desktop.afterSetup(captures);
  await fail('text');
  await desktop.verifyBoundedMode();
  const connection = await desktop.transport();
  await connection.transport.start();
  expect(connection.transport.pid).toBeGreaterThan(0);
  await connection.remove();
  expect(await desktop.checkCrashReport('Edit')).toBeUndefined();
  expect(await desktop.checkCrashReport('Editor')).toMatchObject({
    path: '/logs/Editor-2026.ips',
    summary: 'Editor crashed',
    excerpt: expect.stringContaining('Editor'),
  });
  await desktop.collectDiagnostics(join(root, 'logs'));
  await desktop.dispose();
  await desktop.dispose();
  expect(await readFile(ledger(), 'utf8')).toBe('');
  const calls = await log();
  const order = [
    'lume clone',
    'lume get',
    '@192.168.64.2 true',
    'loginwindow',
    'launchctl print',
    'route -n',
    'curl -q',
    'ping -n',
    'nc -vz',
    'export EXPLICIT',
    '/input',
    'launchctl bootstrap',
    'launchctl kickstart',
    "cua-driver' status",
    'permissions status',
    ' mcp',
    ':/tmp/example.log',
    ':/logs/Editor-2026.ips',
    'lume stop',
    'lume delete',
    'lume ls --format json',
  ];
  let pos = -1;
  for (const item of order) {
    pos = calls.indexOf(item, pos + 1);
    expect(pos, item).toBeGreaterThan(-1);
  }
  // The run child and the first IP poll can write their logs in either order.
  expect(calls.indexOf('lume run')).toBeGreaterThan(calls.indexOf('lume clone'));
  expect(calls.indexOf('lume run')).toBeLessThan(calls.indexOf('loginwindow'));
  expect(calls).toContain(
    `lume run ${row.name} --display none --vnc disabled --network nat --no-audio-device --no-clipboard-device`,
  );
  expect(calls).toContain('10.0.0.1');
  expect(calls).toContain('192.168.64.1 445');
  expect(calls).not.toMatch(/--shared-dir|\.ssh\/|never-forward-me|Old\.ips/);
  expect(calls.match(/lume delete .*/g)).toEqual([`lume delete ${row.name} --force`]);
  const manifest = JSON.parse(calls.match(/printf %s '({.*})' >/)![1]!);
  expect(manifest.resources.apps.map((app: { bundle_id: string }) => app.bundle_id)).toEqual([
    captures.BUNDLE_ID,
    'com.apple.appkit.xpc.openAndSavePanelService',
  ]);
  expect(Date.parse(manifest.expires_at)).toBeGreaterThanOrEqual(before + 7200000);
  expect(Date.parse(manifest.expires_at)).toBeLessThanOrEqual(Date.now() + 7200000);
  expect(calls).toContain('--permission-mode</string><string>bounded');
  expect(calls).toContain('--capability-manifest</string><string>/tmp/');
  expect(calls).toContain('--approve-capability-manifest');
  expect(calls).toContain('plutil -remove expires_at');
  expect(calls).toContain('plutil -replace expires_after');
  expect(calls).toContain('plutil -replace idle_timeout');
  for (const line of calls.split('\n').filter((line) => /^(ssh|scp) /.test(line))) {
    expect(line).toContain(
      `-F none -o BatchMode=yes -o LogLevel=ERROR -o IdentitiesOnly=yes -i ${root}/.bugpatrol/lume/id_ed25519 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${root}/.bugpatrol/lume/known_hosts -o HostKeyAlias=bugpatrol-lume-vm -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes`,
    );
    if (line.startsWith('ssh ')) expect(line).toMatch(/^ssh -T /);
  }
});

it.each([
  'clone',
  'boot',
  'ssh',
  'gui',
  'public',
  'gateway',
  'host',
  'route',
  'uncertain',
  'dns',
  'error',
  'version',
  'agent',
  'mode',
  'stopped',
  'attribution',
])('disposes and reports infrastructure failure for %s', async (fault) => {
  await fail(fault);
  const desktop = vm();
  const attempt = desktop.provision().then(() => desktop.afterSetup(captures));
  await expect(attempt).rejects.toBeInstanceOf(InfrastructureError);
  await expect(attempt).rejects.toMatchObject({ exitCode: 4 });
  if (['public', 'gateway', 'host'].includes(fault))
    await expect(attempt).rejects.toThrow('Egress containment violated');
  if (['route', 'uncertain', 'error', 'dns'].includes(fault)) await expect(attempt).rejects.toThrow('not tested');
  expect(await log()).toMatch(/lume stop (\S+)\nlume delete \1 --force\nlume ls --format json/);
  expect(await readFile(ledger(), 'utf8')).toBe('');
});

it('warns on open networking and rechecks the mode after a restart', async () => {
  const desktop = vm({ network: 'open' });
  await desktop.provision();
  await desktop.afterSetup(captures);
  expect(desktop.platformNote()).toContain('WARNING');
  expect(await log()).not.toMatch(/pfctl|route -n|curl|ping -n|nc -vz/);
  await fail('mode');
  await expect(desktop.verifyBoundedMode()).rejects.toThrow('bounded');
});

it.each(['delete', 'list'])('keeps a sticky block on unconfirmed deletion (%s)', async (fault) => {
  const desktop = vm();
  await desktop.provision();
  await fail(fault);
  await expect(desktop.dispose()).rejects.toThrow('blocked');
  await fail('');
  expect(await readFile(ledger(), 'utf8')).toContain('lume-vm');
  await expect(vm().provision()).rejects.toThrow('blocked');
  expect((await log()).match(/lume clone/g)).toHaveLength(1);
});

it('reserves the ledger atomically when two sessions start together', async () => {
  const desktops = [vm(), vm()];
  const results = await Promise.allSettled(desktops.map((desktop) => desktop.provision()));
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect((await log()).match(/lume clone/g)).toHaveLength(1);
  expect(await log()).not.toContain('lume delete');
});

it('still deletes the clone if copying diagnostics fails', async () => {
  const desktop = createEnvironment(config({ guestLogs: ['/tmp/app.log'] }), {
    root,
    diagnosticsDir: join(root, 'logs'),
  });
  try {
    await desktop.provision();
    await desktop.afterSetup(captures);
    await fail('copy');
  } finally {
    await expect(desktop.dispose()).rejects.toThrow('guest diagnostics');
  }
  expect(await log()).toMatch(/:.*app.log[\s\S]*:.*Editor-2026.ips[\s\S]*lume delete .* --force/);
  expect(await readFile(ledger(), 'utf8')).toBe('');
});

it('sweeps only a dead owner and refuses a second live clone', async () => {
  const row = { name: 'ledgered', kind: 'lume-vm', startedAt: new Date().toISOString(), pid: 2147483647 };
  await writeFile(ledger(), JSON.stringify(row));
  const desktop = vm();
  await desktop.provision();
  await expect(vm().provision()).rejects.toThrow('live process');
  expect((await log()).match(/lume delete .*/g)).toEqual(['lume delete ledgered --force']);
  expect((await log()).match(/lume clone/g)).toHaveLength(1);
  await desktop.dispose();
  await vm().provision();
  expect(await log()).not.toContain('bugpatrol-unowned');
});

it('checks macOS, pinned version, flags, image, files and anchor', async () => {
  const platform = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(await vm().prerequisites()).toContain('macOS');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(await vm({ pinnedLumeVersion: '1.2.3' }).prerequisites()).toBeUndefined();
    expect(await vm({ pinnedLumeVersion: '1.2' }).prerequisites()).toContain('version');
    expect(await vm({ baseImage: 'missing' }).prerequisites()).toContain('missing');
    for (const field of ['sshKeyPath', 'knownHostsPath'])
      expect(await vm({ [field]: 'missing' }).prerequisites()).toContain('Missing SSH');
    for (const [fault, reason] of [
      ['flags', '--vnc'],
      ['force', '--force'],
      ['pf', 'pf'],
    ] as const) {
      await fail(fault);
      expect(await vm().prerequisites()).toContain(reason);
    }
    expect(await vm({ network: 'open' }).prerequisites()).toBeUndefined();
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});
