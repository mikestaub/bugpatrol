import { tmpdir } from 'node:os';
import { bugpatrolConfigSchema, ConfigError } from '@bugpatrol/core';
import { describe, expect, it } from 'vitest';
import { credentialSets } from './api.js';
import { CliDriver } from './cli.js';
import { apiCredentials, createDriver, readOnlyOptions } from './factory.js';

const vars = (value: string) => value;

describe('createDriver', () => {
  const launch = { command: 'electron', args: [] };
  it.each([
    ['neither', {}, 'app.connect.cdp', true],
    ['both', { cdp: 'http://127.0.0.1:9222', launch }, 'app.connect.cdp', true],
    ['launch-only', { launch }, '', false],
  ] as const)('accepts only one Electron connection mode: %s', (_name, connect, key, rejects) => {
    const config = bugpatrolConfigSchema.parse({ version: 1, app: { platform: 'electron', connect } });
    if (!rejects) {
      expect(config.app.connect.launch).toMatchObject({ command: 'electron', cdp: 'auto' });
      return;
    }
    expect(() => createDriver(config, vars)).toThrow(ConfigError);
    expect(() => createDriver(config, vars)).toThrow(key);
  });

  it.each(['ios', 'android'] as const)('requires an app id for %s', (platform) => {
    const config = bugpatrolConfigSchema.parse({ version: 1, app: { platform } });
    expect(() => createDriver(config, vars)).toThrow(ConfigError);
    expect(() => createDriver(config, vars)).toThrow('app.connect.appId');
  });

  it('resolves setup captures in connect.window before it compiles the pattern', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: { platform: 'electron', connect: { cdp: 'http://127.0.0.1:9222', window: '#/chat-${SUFFIX}$' } },
    });
    const driver = createDriver(config, (value) => value.replace('${SUFFIX}', 'abc'));
    expect(driver).toMatchObject({ options: { window: /#\/chat-abc$/ } });
  });

  it('names connect.window, and not the capture, when a capture makes the pattern invalid', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: { platform: 'electron', connect: { cdp: 'http://127.0.0.1:9222', window: '#/chat-${SUFFIX}$' } },
    });
    const create = () => createDriver(config, (value) => value.replace('${SUFFIX}', 'secret('));
    expect(create).toThrow(ConfigError);
    expect(create).toThrow('app.connect.window');
    expect(create).not.toThrow('secret');
  });

  it('gives the web driver the first page load limit', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: { platform: 'web', connect: { url: 'http://127.0.0.1:8081', loadTimeoutMs: 180_000 } },
    });
    expect(createDriver(config, vars)).toMatchObject({ options: { loadTimeoutMs: 180_000 } });
  });

  it('validates loopback addresses after setup captures before accepting a self-signed certificate', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: {
        platform: 'web',
        connect: {
          url: 'https://${HOST}:${PORT}',
          allowedOrigins: ['https://127.0.0.1:${API_PORT}'],
          acceptSelfSignedCertificate: true,
        },
      },
    });
    const ok = createDriver(config, (value) =>
      value.replace('${HOST}', 'localhost').replace('${PORT}', '8443').replace('${API_PORT}', '8444'),
    );
    expect(ok).toMatchObject({
      options: {
        url: 'https://localhost:8443',
        allowedOrigins: ['https://127.0.0.1:8444'],
        acceptSelfSignedCertificate: true,
      },
    });
    const badHost = () =>
      createDriver(config, (value) =>
        value.replace('${HOST}', 'app.example.com').replace('${PORT}', '8443').replace('${API_PORT}', '8444'),
      );
    expect(badHost).toThrow(ConfigError);
    expect(badHost).toThrow(/acceptSelfSignedCertificate/);
  });

  it('resolves relative connect.storageState against the project root', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: {
        platform: 'web',
        source: 'apps/web',
        connect: { url: 'http://127.0.0.1:8081', storageState: '.bugpatrol/${STATE_FILE}' },
      },
    });
    const driver = createDriver(
      config,
      (value) => value.replace('${STATE_FILE}', 'state.json'),
      vars,
      '/work/project/apps/web',
      undefined,
      undefined,
      '/work/project',
    );
    expect(driver).toMatchObject({ options: { storageState: '/work/project/.bugpatrol/state.json' } });
  });

  it('gives the web driver the first viewport with its scale factor, and the redaction', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: { platform: 'web', connect: { url: 'http://127.0.0.1:8081' } },
      viewports: [{ name: 'phone', width: 393, height: 852, deviceScaleFactor: 2 }],
    });
    const redact = (value: string) => value;
    expect(createDriver(config, vars, redact)).toMatchObject({
      options: { viewport: { width: 393, height: 852, deviceScaleFactor: 2 }, redact },
    });
  });

  it('holds back the requests app.connect.deny matches, and writes too only in read-only mode', () => {
    const app = (extra: { connect?: object; readOnly?: boolean }) =>
      bugpatrolConfigSchema.parse({
        version: 1,
        app: { platform: 'web', ...extra, connect: { url: 'http://127.0.0.1:3000', ...extra.connect } },
      }).app;
    expect(readOnlyOptions(app({}))).toBeUndefined();
    const denied = readOnlyOptions(app({ connect: { deny: ['POST /billing/**'] } }));
    expect(denied).toMatchObject({ allowWrites: true, websockets: 'pass', dropFrames: [] });
    expect(denied?.deny?.('POST', 'https://app.test/billing/top-up')).toBe('POST /billing/**');
    const both = readOnlyOptions(app({ connect: { deny: ['/admin/**'] }, readOnly: true }));
    expect(both?.allowWrites).toBeUndefined();
    expect(both?.deny?.('GET', 'https://app.test/admin/users')).toBe('/admin/**');
  });

  it('runs a CLI app from the source of the build', () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: { platform: 'cli', connect: { cli: { timeoutMs: 5000 } } },
    });
    const driver = createDriver(config, vars, vars, '/work/review-7-head');
    expect(driver).toBeInstanceOf(CliDriver);
    expect(driver.platform).toBe('cli');
  });

  it('gives a CLI app its own environment, with setup captures and a private folder', { timeout: 15_000 }, async () => {
    const config = bugpatrolConfigSchema.parse({
      version: 1,
      app: { platform: 'cli', connect: { cli: { env: { HOME: '{{PRIVATE_DIR}}/home', PORT: '${PORT}' } } } },
    });
    const driver = createDriver(config, (value) => value.replace('${PORT}', '9000'), vars, tmpdir());
    await driver.connect();
    try {
      await driver.act({ kind: 'run', command: 'echo "$HOME $PORT"' });
      expect((await driver.observe()).terminal!.output).toMatch(/^\S*bugpatrol-app-\S*\/home 9000$/);
    } finally {
      await driver.close();
    }
  });

  it('puts connect.headers into each credential set, and a set header wins whatever its case', () => {
    const connect = (extra: Record<string, unknown> = {}) =>
      bugpatrolConfigSchema.parse({
        version: 1,
        app: {
          platform: 'api',
          connect: { url: 'http://127.0.0.1:1', headers: { Accept: 'application/json', Authorization: 'x' }, ...extra },
        },
      }).app.connect;
    expect(apiCredentials(connect(), vars)).toEqual({ self: { Accept: 'application/json', Authorization: 'x' } });
    const two = apiCredentials(
      connect({
        credentials: {
          self: { headers: { authorization: 'Bearer {{A}}' } },
          other: { headers: { authorization: 'Bearer {{B}}', 'X-Workspace-Id': 'ws-b' } },
        },
      }),
      (value) => value.replace('{{B}}', 'token-b'),
    );
    expect(two).toEqual({
      self: { Accept: 'application/json', authorization: 'Bearer {{A}}' },
      other: { Accept: 'application/json', authorization: 'Bearer token-b', 'X-Workspace-Id': 'ws-b' },
    });
    expect(credentialSets(two)).toEqual(['self', 'other']);
    expect(credentialSets(apiCredentials({ headers: {} }, vars))).toEqual([]);
  });
});
