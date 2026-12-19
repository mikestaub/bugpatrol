import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Contract, denyList, requestPolicy } from '@bugpatrol/contract';
import { type AppConfig, type BugpatrolConfig, ConfigError, isLoopback } from '@bugpatrol/core';
import { type ApiCredentials, ApiDriver } from './api.js';
import { Pacer } from './api-pacer.js';
import { CliDriver, PRIVATE_DIR } from './cli.js';
import { CuaDriver } from './cua/driver.js';
import { ElectronDriver } from './electron.js';
import { launchElectron } from './electron-launch.js';
import type { Environment } from './environment/types.js';
import { MaestroDriver } from './maestro.js';
import { type ReadOnlyOptions, WriteLog } from './readonly.js';
import type { Driver } from './types.js';
import { WebDriver } from './web.js';

/**
 * A command runs in a shell, so a `${name}` that `vars` does not know is the
 * shell's own variable, such as one the command sets, and stays as written.
 */
function shellCommand(command: string, vars: (value: string) => string): string {
  return command
    .split(/(\$\{[A-Za-z_][A-Za-z_0-9]*\})/)
    .map((part, index) => {
      if (index % 2 === 0) return vars(part);
      try {
        return vars(part);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Unknown variable')) return part;
        throw error;
      }
    })
    .join('');
}

/** `connect.window` after setup captures: a capture can make a valid pattern invalid. The message leaves the pattern out, since captures are secrets. */
function windowPattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    throw new ConfigError(
      'app.connect.window is not a valid regular expression once its setup captures are substituted',
    );
  }
}

/**
 * What `app.readOnly` and `app.connect.deny` ask of a driver or a read-only
 * proxy, logging to `log`. Undefined when neither holds anything back.
 */
export function readOnlyOptions(app: AppConfig, log: WriteLog = new WriteLog()): ReadOnlyOptions | undefined {
  const { readOnly, connect } = app;
  const deny = connect.deny.length ? { deny: denyList(connect.deny) } : undefined;
  if (!readOnly) return deny && { log, allowWrites: true, websockets: 'pass', dropFrames: [], ...deny };
  return {
    log,
    websockets: readOnly.websockets,
    dropFrames: readOnly.dropFrames.map((pattern) => new RegExp(pattern)),
    ...deny,
  };
}

/**
 * Pick the transport configured for the app while resolving captured
 * endpoints. `source` is the checkout of the build under test, where a CLI
 * app runs its commands; it defaults to `app.source`. An api app needs the
 * `contract` that `startApp` loaded, for its request policy. `writes` is the
 * log of the read-only proxies that `startApp` started, which the driver
 * reports with its own blocked writes.
 */
export function createDriver(
  config: BugpatrolConfig,
  vars: (value: string) => string,
  redact: (value: string) => string = (value) => value,
  source: string = resolve(config.app.source),
  contract?: Contract,
  writes?: WriteLog,
  root: string = source,
  environment?: Environment,
  resolveDeclared?: (value: string) => string,
): Driver {
  const { platform, connect } = config.app;
  const readOnly = readOnlyOptions(config.app, writes);
  if (platform === 'cli') {
    const { env, command, ...cli } = connect.cli;
    return new CliDriver({
      ...cli,
      ...(command ? { command: shellCommand(command, vars) } : {}),
      cwd: source,
      redact,
      ...(readOnly ? { writes: readOnly.log } : {}),
      env: Object.fromEntries(
        Object.entries(env).map(([name, value]) => [name, value.split(PRIVATE_DIR).map(vars).join(PRIVATE_DIR)]),
      ),
    });
  }
  if (platform === 'desktop') {
    if (!connect.cua) throw new ConfigError('Desktop driver requires app.connect.cua.launch');
    const strategy = connect.cua.environment;
    if (typeof strategy === 'object' && strategy.kind === 'lume-vm' && environment?.name !== 'lume-vm')
      throw new ConfigError('Lume desktop requires a provisioned VM');
    const guest =
      resolveDeclared ??
      ((text: string) => {
        if (/\$\{|\{\{/.test(text)) throw new ConfigError('Desktop placeholders require a declared variable resolver');
        return text;
      });
    return new CuaDriver(
      {
        ...connect.cua,
        command: vars(connect.cua.command),
        windowManager: vars(connect.cua.windowManager),
        launch: connect.cua.launch ? guest(connect.cua.launch) : undefined,
        bundleId: environment?.bundleId ?? (connect.cua.bundleId ? guest(connect.cua.bundleId) : undefined),
        args: connect.cua.args.map((arg) => arg.split(PRIVATE_DIR).map(guest).join(PRIVATE_DIR)),
        windowTitlePattern: connect.cua.windowTitlePattern ? guest(connect.cua.windowTitlePattern) : undefined,
        windowTitle: connect.cua.windowTitle ? guest(connect.cua.windowTitle) : undefined,
        viewport: config.viewports[0]!,
        redact,
        ...(readOnly ? { writes: readOnly.log } : {}),
      },
      environment,
    );
  }
  if (platform === 'api') {
    const url = connect.url ?? config.run?.url;
    if (!url) throw new ConfigError('API driver requires app.connect.url');
    if (!contract) throw new ConfigError('API driver requires the contract of the app');
    const origin = vars(url);
    return new ApiDriver({
      url: origin,
      credentials: apiCredentials(connect, vars),
      policy: requestPolicy(contract, { ...connect, url: origin, readOnly: Boolean(config.app.readOnly) }),
      pacer: new Pacer({ perMinute: connect.perMinute }),
      timeoutMs: connect.timeoutMs,
      redact,
    });
  }
  if (platform === 'web') {
    const url = connect.url ?? config.run?.url;
    if (!url) {
      throw new ConfigError('Web driver requires app.connect.url or run.url');
    }
    const resolvedUrl = vars(url);
    const allowedOrigins = connect.allowedOrigins.map(vars);
    if (connect.acceptSelfSignedCertificate && [resolvedUrl, ...allowedOrigins].some((origin) => !isLoopback(origin))) {
      throw new ConfigError(
        'app.connect.acceptSelfSignedCertificate is for a web app on a loopback address: app.connect.url and every app.connect.allowedOrigins must be localhost, 127.0.0.1 or [::1].',
      );
    }
    const viewport = config.viewports[0]!;
    return new WebDriver({
      url: resolvedUrl,
      viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor },
      redact,
      allowedOrigins,
      readOnly,
      loadTimeoutMs: connect.loadTimeoutMs,
      cookies: Object.fromEntries(Object.entries(connect.cookies).map(([name, value]) => [name, vars(value)])),
      storageState: connect.storageState ? resolve(root, vars(connect.storageState)) : undefined,
      acceptSelfSignedCertificate: connect.acceptSelfSignedCertificate,
    });
  }
  if (platform === 'electron') {
    const { cdp, launch } = connect;
    const origins = connect.allowedOrigins.map(vars);
    const window = connect.window ? windowPattern(vars(connect.window)) : undefined;
    if (cdp && !launch) return new ElectronDriver(vars(cdp), origins, undefined, readOnly, window, redact);
    if (!launch || cdp) {
      throw new ConfigError('Electron driver requires exactly one of app.connect.cdp or app.connect.launch');
    }
    const options = {
      cwd: source,
      command: vars(launch.command),
      args: launch.args.map(vars),
      userDataDir: launch.userDataDir ? resolve(source, vars(launch.userDataDir)) : undefined,
      cdp: launch.cdp,
      width: launch.width,
      height: launch.height,
    };
    // The app starts on connect, so building a driver has no side effects.
    return new ElectronDriver(
      async () => launchElectron({ ...options, directory: await mkdtemp(join(tmpdir(), 'bugpatrol-electron-')) }),
      origins,
      undefined,
      readOnly,
      window,
      redact,
    );
  }
  if (!connect.appId) {
    throw new ConfigError(`${platform} driver requires app.connect.appId`);
  }
  return new MaestroDriver(platform, {
    appId: vars(connect.appId),
    device: connect.device ? vars(connect.device) : undefined,
    ...(readOnly ? { writes: readOnly.log } : {}),
  });
}

/**
 * The credential sets of an api app (3b). `connect.headers` goes into each
 * set, and a set's own headers win. Without `connect.credentials`,
 * `connect.headers` is the only set.
 */
export function apiCredentials(
  connect: Pick<BugpatrolConfig['app']['connect'], 'headers' | 'credentials'>,
  vars: (value: string) => string,
): ApiCredentials {
  // Header names ignore case, so a set's own `authorization` replaces a shared `Authorization`.
  const set = (headers: Record<string, string> = {}) => {
    const own = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    const shared = Object.entries(connect.headers).filter(([name]) => !own.has(name.toLowerCase()));
    return Object.fromEntries([...shared, ...Object.entries(headers)].map(([name, value]) => [name, vars(value)]));
  };
  const { credentials } = connect;
  return {
    self: set(credentials?.self.headers),
    ...(credentials?.other ? { other: set(credentials.other.headers) } : {}),
  };
}
