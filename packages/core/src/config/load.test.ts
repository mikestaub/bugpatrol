import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { ConfigError } from '../errors.js';
import { parseConfig } from './load.js';

const minimal = { version: 1, run: { command: 'pnpm dev', url: 'http://localhost:3000' } };

describe('parseConfig', () => {
  it('applies conservative defaults', () => {
    const c = parseConfig(minimal);
    expect(c.tolerance.default).toBe('exact');
    expect(c.crawl.allowDestructive).toBe(false);
    expect(c.production.allowMutations).toBe(false);
    expect(c.surfaces.fixPRs).toBe(false);
    expect(c.determinism.blockThirdPartyRequests).toBe(true);
    expect(c.viewports).toHaveLength(2);
    expect(c.agents.review).toMatchObject({ claims: false, maxSteps: 150 });
    expect(c.agents.review.budgetUsd).toBeUndefined();
    expect(c.agents.fixer).toMatchObject({ attempts: 3, retest: { attempts: 2 } });
  });

  it('fills every nested default when whole sections are left out', () => {
    // A section absent from the file still gets the defaults of its fields:
    // an omitted `use` is the default model route, not an empty runtime.
    const c = parseConfig({ version: 1, app: { platform: 'cli' }, agents: { github: { enabled: false } } });
    expect(c.agents.explorer.use).toEqual({ runtime: 'model', via: 'openrouter', model: 'z-ai/glm-5.3-flash' });
    expect(c.agents.judge.use).toEqual({ runtime: 'model', via: 'openrouter', model: 'z-ai/glm-5.3-flash' });
    expect(c.agents.fixer.use).toMatchObject({ runtime: 'cli', agent: 'claude' });
    expect(c.agents.github.ci).toMatchObject({ enabled: true, attempts: 2 });
    expect(c.determinism.stabilityGate).toMatchObject({ consecutiveIdenticalFrames: 2, intervalMs: 120 });
    expect(c.decisions.confidence).toEqual({ high: 0.85, low: 0.55 });
    expect(c.scope.include).toEqual(['src/**', 'app/**']);
  });

  it('reads declared benchmarks, and rejects a parse rule that is no regular expression or a name used twice', () => {
    const bench = { name: 'p99', command: 'k6 run load.js', metric: 'p99 latency in ms', parse: 'p\\(99\\)=([\\d.]+)' };
    const review = (benches: unknown[]) => parseConfig({ ...minimal, agents: { review: { benches } } });
    expect(parseConfig(minimal).agents.review.benches).toEqual([]);
    expect(review([bench]).agents.review.benches).toMatchObject([{ ...bench, better: 'lower', runs: 5 }]);
    expect(() => review([{ ...bench, parse: '([' }])).toThrow(ConfigError);
    expect(() => review([bench, bench])).toThrow(ConfigError);
  });

  it('reads app.readOnly, and asks for a proxy where Bugpatrol cannot see the requests', () => {
    expect(parseConfig(minimal).app.readOnly).toBeUndefined();
    expect(parseConfig({ ...minimal, app: { readOnly: true } }).app.readOnly).toEqual({
      proxy: {},
      websockets: 'block',
      dropFrames: [],
    });
    const cli = (readOnly: unknown) => parseConfig({ version: 1, app: { platform: 'cli', readOnly } });
    expect(() => cli(true)).toThrow(/app.readOnly.proxy/);
    expect(cli({ proxy: { API_URL: '${API_URL}' } }).app.readOnly?.proxy).toEqual({ API_URL: '${API_URL}' });
    expect(() => cli({ proxy: { api: 'https://api.test' } })).toThrow(ConfigError);
    expect(() => cli({ proxy: { API: 'https://api.test' }, dropFrames: ['push'] })).toThrow(/websockets to pass/);
    expect(() => cli({ proxy: { API: 'https://api.test' }, mode: 'strict' })).toThrow(ConfigError);
  });

  it('asks an Electron app in read-only mode for a proxy, since it can write past the CDP rules', () => {
    const electron = (connect: unknown, readOnly: unknown) =>
      parseConfig({ version: 1, app: { platform: 'electron', connect, readOnly } });
    const launch = { launch: { command: 'electron', args: ['--api={{API}}'] } };
    expect(() => electron(launch, true)).toThrow(/before Bugpatrol attaches.*app.readOnly.proxy/s);
    // An app that is already running keeps its service workers, whose WebSockets the CDP rules do not reach.
    expect(() => electron({ cdp: 'http://127.0.0.1:9222' }, true)).toThrow(/service workers.*app.readOnly.proxy/s);
    expect(electron(launch, { proxy: { API: 'https://api.test' } }).app.readOnly?.proxy).toEqual({
      API: 'https://api.test',
    });
  });

  it('applies app.connect.deny to a CLI, desktop or mobile app only through a read-only proxy', () => {
    const app = (platform: string, readOnly?: unknown) =>
      parseConfig({
        version: 1,
        app: { platform, connect: { url: 'http://127.0.0.1:3000', deny: ['POST /billing/**'] }, readOnly },
      });
    expect(() => app('cli')).toThrow(/app.readOnly.proxy.*app.connect.deny/s);
    expect(app('cli', { proxy: { API: 'https://api.test' } }).app.connect.deny).toEqual(['POST /billing/**']);
    for (const platform of ['web', 'electron', 'api']) expect(() => app(platform)).not.toThrow();
  });

  it('accepts a self-signed certificate only for a web app on loopback addresses', () => {
    const web = (connect: Record<string, unknown>, platform = 'web') =>
      parseConfig({ version: 1, app: { platform, connect: { acceptSelfSignedCertificate: true, ...connect } } });
    expect(web({ url: 'https://localhost:3000' }).app.connect.acceptSelfSignedCertificate).toBe(true);
    expect(web({ url: 'https://localhost:${PORT}' }).app.connect.acceptSelfSignedCertificate).toBe(true);
    expect(
      web({ url: 'https://localhost:${PORT}', allowedOrigins: ['https://127.0.0.1:${API_PORT}'] }).app.connect
        .acceptSelfSignedCertificate,
    ).toBe(true);
    expect(() => web({ url: 'https://app.example.com' })).toThrow(/acceptSelfSignedCertificate/);
    expect(() => web({ url: 'https://localhost:3000', allowedOrigins: ['https://accounts.example.com'] })).toThrow(
      /acceptSelfSignedCertificate/,
    );
    expect(() => web({ url: 'https://localhost:3000' }, 'electron')).toThrow(/acceptSelfSignedCertificate/);
  });

  it('rejects a deny glob that could never match, before the app starts', () => {
    const deny = (glob: string) =>
      parseConfig({ version: 1, app: { platform: 'web', connect: { url: 'http://127.0.0.1:3000', deny: [glob] } } });
    for (const glob of ['billing/**', 'POST //billing/checkout/**', 'FETCH /billing', 'POST /billing extra'])
      expect(() => deny(glob)).toThrow(/app.connect.deny/);
    expect(deny('post /billing/*').app.connect.deny).toEqual(['post /billing/*']);
  });

  it('rejects an unknown version rather than guessing', () => {
    expect(() => parseConfig({ ...minimal, version: 2 })).toThrow(ConfigError);
  });

  it('rejects an auth login flow, since nothing reads it, but accepts the kind: none older configs carry', () => {
    expect(() => parseConfig({ ...minimal, auth: { kind: 'none' } })).not.toThrow();
    expect(() => parseConfig({ ...minimal, auth: { kind: 'form', loginUrl: '/login' } })).toThrow(
      /does not read `auth`/,
    );
  });

  it('rejects an unknown setup key, naming it and the supported readiness field', () => {
    const setup = [{ run: 'npm run start', background: true, readyUrl: 'http://127.0.0.1:3017/demo' }];
    expect(() => parseConfig({ version: 1, app: { connect: { url: 'http://x' }, setup } })).toThrow(
      /app\.setup\.0: Unknown key `readyUrl`\. Use `readyWhen`/,
    );
    expect(() =>
      parseConfig({ version: 1, app: { connect: { url: 'http://x' }, teardown: [{ run: 'x', cmd: 'y' }] } }),
    ).toThrow(/app\.teardown\.0: Unknown key `cmd`\. Use `run`/);
  });

  it('takes the friction lens for a screen app and refuses it for an API', () => {
    expect(parseConfig(minimal).agents.explorer.lens).toBe('defects');
    expect(parseConfig({ ...minimal, agents: { explorer: { lens: 'friction' } } }).agents.explorer.lens).toBe(
      'friction',
    );
    expect(() =>
      parseConfig({
        version: 1,
        app: { platform: 'api', connect: { url: 'http://x' } },
        agents: { explorer: { lens: 'friction' } },
      }),
    ).toThrow(/agents\.explorer\.lens/);
  });

  it('rejects an unknown key anywhere a user writes one, rather than dropping it', () => {
    const app = { connect: { url: 'http://x' } };
    for (const [raw, where] of [
      [{ ...minimal, plaform: 'web' }, /<root>: Unknown key `plaform`/],
      [{ version: 1, app: { ...app, platfrom: 'cli' } }, /app: Unknown key `platfrom`/],
      [{ version: 1, app: { connect: { url: 'http://x', cdpPort: 1 } } }, /app\.connect: Unknown key `cdpPort`/],
      [{ version: 1, app, agents: { explorer: { maxStep: 3 } } }, /agents\.explorer: Unknown key `maxStep`/],
      [{ version: 1, app, agents: { fixer: { retest: { prepar: 'x' } } } }, /agents\.fixer\.retest: Unknown/],
      [{ ...minimal, run: { ...minimal.run, ready: { selector: 'x' } } }, /run\.ready: Unknown key `selector`/],
    ] as const) {
      expect(() => parseConfig(raw)).toThrow(where);
    }
  });

  it('accepts every config in the repo', () => {
    const root = join(import.meta.dirname, '../../../..');
    const files = [
      'bugpatrol.example.yml',
      ...readdirSync(join(root, 'examples')).map((dir) => join('examples', dir, '.bugpatrol', 'bugpatrol.yml')),
    ].filter((file) => existsSync(join(root, file)));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files)
      expect(() => parseConfig(parseYaml(readFileSync(join(root, file), 'utf8')), file)).not.toThrow();
  });

  it('requires a bring-up command', () => {
    expect(() => parseConfig({ version: 1, run: { url: 'http://localhost:3000' } })).toThrow(ConfigError);
  });
});
