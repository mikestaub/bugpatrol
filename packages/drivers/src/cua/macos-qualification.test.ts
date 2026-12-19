import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseConfig } from '@bugpatrol/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { describe, expect, it } from 'vitest';
import { LumeVmEnvironment } from '../environment/lume-vm.js';
import { createDriver } from '../factory.js';
import type { Driver, DriverAction } from '../types.js';
import { PINNED_CUA_DRIVER_VERSION } from './driver.js';

const exec = promisify(execFile);
const bundleId = 'org.bugpatrol.Probe';
async function buildProbe(root: string) {
  const app = join(root, 'Probe.app');
  const contents = join(app, 'Contents');
  await mkdir(join(contents, 'MacOS'), { recursive: true });
  await writeFile(
    join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>Probe</string>
<key>CFBundleExecutable</key><string>Probe</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`,
  );
  await exec('swiftc', [
    '-parse-as-library',
    fileURLToPath(new URL('./fixtures/Probe.swift', import.meta.url)),
    '-o',
    join(contents, 'MacOS', 'Probe'),
  ]);
  await exec('codesign', ['--sign', '-', app]);
  const archive = join(root, 'Probe.zip');
  await exec('ditto', ['-c', '-k', '--keepParent', app, archive]);
  return archive;
}

async function exercise(driver: Driver) {
  const act = async (action: DriverAction) => {
    const result = await driver.act(action);
    expect(result.ok, result.error).toBe(true);
    await driver.settle();
  };
  const find = async (name: string) => {
    const observation = await driver.observe();
    const element = observation.elements.find((e) => e.name === name && e.enabled);
    if (!element) throw new Error(`Missing ${name} in ${observation.title}`);
    return element;
  };
  const wait = { timeout: 15000, interval: 300 };
  await driver.connect();
  const initial = await driver.observe();
  expect(initial.elements.length).toBeGreaterThan(0);
  const parent = initial.windows?.find((w) => w.active)?.id;
  expect(parent).toBeDefined();
  const field = await find('Name');
  expect(field.box.width).toBeGreaterThan(0);
  await act({
    kind: 'tap',
    locator: {
      point: { x: Math.round(field.box.x + field.box.width / 2), y: Math.round(field.box.y + field.box.height / 2) },
    },
  });
  await act({ kind: 'type', value: 'Sample', append: true });
  expect((await find('Name')).value).toBe('Sample');
  await act({ kind: 'type', ref: (await find('Name')).ref, value: '' });
  // SwiftUI can expose the placeholder as the value of an empty field.
  expect((await find('Name')).value).toBe(field.value);
  for (const label of ['Cancel', 'Open']) {
    await act({ kind: 'tap', ref: (await find('Choose folder')).ref });
    await expect
      .poll(async () => (await driver.observe()).windows?.some((w) => w.active && w.id !== parent), wait)
      .toBe(true);
    await act({ kind: 'tap', ref: (await find(label)).ref });
    await expect.poll(async () => (await driver.observe()).windows?.find((w) => w.active)?.id, wait).toBe(parent);
    expect((await find('Choose folder')).enabled).toBe(true);
  }
}

async function assertRefusal(vm: LumeVmEnvironment) {
  const connection = await vm.transport();
  const client = new Client({ name: 'qualification', version: '1' });
  try {
    await client.connect(connection.transport);
    await vm.verifyBoundedMode();
    const result = await client.callTool({ name: 'launch_app', arguments: { bundle_id: 'com.apple.calculator' } });
    expect(result.structuredContent).toMatchObject({
      status: 'refused',
      refusal: { code: expect.stringMatching(/permission|scope|capability|denied|policy|allowed/i) },
    });
  } finally {
    await connection.remove();
  }
}

describe.skipIf(process.env.BUGPATROL_E2E_MACOS !== '1' || process.platform !== 'darwin')(
  'macOS VM qualification',
  () => {
    it('drives only the scoped SwiftUI probe in an egress-blocked disposable clone', async () => {
      const config = parseConfig({
        version: 1,
        app: {
          platform: 'desktop',
          connect: {
            cua: {
              bundleId,
              cuaDriverVersion: PINNED_CUA_DRIVER_VERSION,
              windowTitlePattern: '^Folder Probe$',
              viewer: { enabled: false },
              deliveryMode: 'foreground',
              environment: {
                kind: 'lume-vm',
                baseImage: process.env.BUGPATROL_LUME_BASE ?? 'qa-base',
                network: 'nat-blocked',
              },
            },
          },
        },
      });
      const cua = config.app.connect.cua!;
      const strategy = cua.environment;
      if (typeof strategy !== 'object' || strategy.kind !== 'lume-vm') throw new Error('Expected Lume');
      const vm = new LumeVmEnvironment(strategy, cua);
      expect(await vm.prerequisites()).toBeUndefined();
      const temp = await mkdtemp(join(tmpdir(), 'bugpatrol-probe-'));
      let clone: string | undefined;
      try {
        const archive = await buildProbe(temp);
        await vm.provision();
        expect(vm.egressBlocked).toBe(true);
        clone = JSON.parse(await readFile('.bugpatrol/runs/environments.jsonl', 'utf8')).name;
        expect(clone).toBeTruthy();
        await vm.copyIn(archive, '{{PRIVATE_DIR}}/Probe.zip');
        const installed = await vm.run({
          run: 'mkdir -p "$HOME/Applications" && ditto -x -k "{{PRIVATE_DIR}}/Probe.zip" "$HOME/Applications" && /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$HOME/Applications/Probe.app"',
          env: {},
          capture: {},
          background: false,
          timeoutMs: 30000,
        });
        expect(installed.code, installed.stderr).toBe(0);
        await vm.afterSetup({});
        const driver = createDriver(config, (s) => s, undefined, undefined, undefined, undefined, undefined, vm);
        try {
          await exercise(driver);
          await assertRefusal(vm);
        } finally {
          await driver.close();
        }
      } finally {
        try {
          await vm.dispose();
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      }
      const list = await exec(strategy.lumeCommand, ['ls', '--format', 'json']);
      expect(JSON.parse(list.stdout)).not.toContainEqual(expect.objectContaining({ name: clone }));
    }, 600000);
  },
);
