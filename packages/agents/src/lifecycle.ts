import { type ChildProcess, spawn } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { type Contract, loadContract } from '@bugpatrol/contract';
import { type AppCommand, type AppConfig, ConfigError, InfrastructureError } from '@bugpatrol/core';
import {
  type Environment,
  type ReadOnlyProxy,
  readOnlyOptions,
  startReadOnlyProxy,
  WriteLog,
} from '@bugpatrol/drivers';
import type { Vars } from './vars.js';

/** A secret capture shorter than this also matches ordinary numbers and words of the app's output. */
const SHORT_SECRET = 6;

type Options = {
  root: string;
  environment?: Environment;
  signal?: AbortSignal;
  vars: Vars;
  emit?: (summary: string) => void;
  source?: string;
  /** Saves a failed setup command's redacted output and returns its artifact path. */
  saveSetupFailure?: (output: string) => Promise<string>;
  /** The config profile, whose endpoint inventory an api app reads. */
  profile?: string;
};

/** A background setup command, the app's server, that exited while the app ran: when, and how. */
export type ServerDown = { at: string; reason: string };

/** Why what the explorer saw once the app's server stopped is no evidence. */
export const deadServerReason = (down: ServerDown) =>
  `The app's server had stopped when the explorer saw this, so it says nothing about the pull request: ${down.reason}.`;

type RunningApp = {
  captures: Record<string, string>;
  vars: Vars;
  /**
   * An api app: its contract, loaded one time when setup is done, because
   * the spec can come from the running app. The driver, the sweep, and the
   * explorer of this run all use this one object. Without a spec or an
   * endpoint inventory it has no endpoints, so only reads can go out.
   */
  contract?: Contract;
  /** Read-only mode or `app.connect.deny`: the requests that they blocked, to give to the driver. */
  writes?: WriteLog;
  /**
   * The first background setup command that failed or was killed after its
   * readiness, or undefined while each one runs. One that exits 0 launched the
   * server and left. Whatever the app shows after that time
   * comes from a dead server, not from the code under test.
   */
  serverDown(): ServerDown | undefined;
  stop(): Promise<void>;
};

const minimal = new Set(['PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'LC_ALL', 'SHELL']);

async function artifact(root: string, from: string) {
  const invalid = () => new ConfigError('copy.from must be strictly inside the project root');
  if (isAbsolute(from) || from.split(/[\\/]/).includes('..')) throw invalid();
  const base = await realpath(root);
  async function checked(path: string) {
    const canonical = await realpath(path);
    const part = relative(base, canonical);
    if (!part || part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) throw invalid();
    return canonical;
  }
  const source = await checked(resolve(base, from));
  if ((await stat(source)).isDirectory()) {
    for (const item of await readdir(source, { recursive: true, withFileTypes: true }))
      if (item.isSymbolicLink()) await checked(resolve(item.parentPath, item.name));
  }
  return source;
}

async function bounded<T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new InfrastructureError('Environment step timed out')), timeoutMs);
        cancel = () => reject(signal?.reason);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** Shell commands belong to the app configuration. A source override swaps commands rooted at app.source into the worktree; every command receives BUGPATROL_SOURCE (and BUGHUNTERS_SOURCE, its name before the rename). Output is redacted. */
export async function startApp(app: AppConfig, opts: Options): Promise<RunningApp> {
  const setupCaptures = new Map<string, string>();
  const children: ChildProcess[] = [];
  let stopping = false;
  let down: ServerDown | undefined;
  const report = (message: string) => opts.emit?.(opts.vars.redact(message) as string);
  const configuredSource = resolve(opts.root, app.source);
  const effectiveSource = opts.source ?? configuredSource;

  async function run(command: AppCommand, phase: 'Setup' | 'Teardown'): Promise<void> {
    const signal = phase === 'Setup' ? opts.signal : undefined;
    signal?.throwIfAborted();
    const environment = opts.environment;
    if (command.on === 'env' && !environment) throw new ConfigError('An on: env step requires a desktop environment');
    if ('copy' in command) {
      const from = opts.vars.setupStep({}, true).resolve(command.copy.from);
      const to = command.copy.to
        .split('{{PRIVATE_DIR}}')
        .map((part) => opts.vars.resolveDeclared(part))
        .join('{{PRIVATE_DIR}}');
      const path = await artifact(opts.root, from);
      signal?.throwIfAborted();
      await bounded(environment!.copyIn(path, to), command.timeoutMs, signal);
      return;
    }
    const host = command.on === 'host';
    const step = opts.vars.setupStep(command.env, host);
    const expand = (text: string) =>
      host ? step.resolve(text) : text.split('{{PRIVATE_DIR}}').map(step.resolve).join('{{PRIVATE_DIR}}');
    const shell = expand(command.run);
    const started = Date.now();
    const redactStep = (text: string) => opts.vars.setupRedactor(step.env)(text);
    let output = '';
    let stdout = '';
    let stderr = '';
    let settled = false;
    const captures = Object.entries(command.capture).map(([name, pattern]) => [name, new RegExp(pattern)] as const);
    const captured = new Set<string>();
    const matchCaptures = () => {
      for (const [name, pattern] of captures) {
        const match = pattern.exec(output);
        if (match?.[1] === undefined) continue;
        captured.add(name);
        if (phase === 'Setup') setupCaptures.set(name, match[1]);
        if (command.public.includes(name)) opts.vars.setPublic(name, match[1]);
        else opts.vars.set(name, match[1]);
      }
    };
    if (!host) {
      const result = await bounded(
        environment!.run({
          run: shell,
          cwd: command.cwd === undefined ? undefined : expand(command.cwd),
          env: step.env,
          timeoutMs: command.timeoutMs,
          background: command.background,
          readyWhen: command.readyWhen,
          capture: command.capture,
        }),
        command.timeoutMs,
        signal,
      );
      output = [result.stdout, result.stderr].filter(Boolean).join('\n');
      matchCaptures();
      if (result.code !== 0)
        throw new InfrastructureError(
          `${phase} environment command failed: exit ${result.code}\n${redactStep(output).slice(-4000)}`,
        );
      if (phase === 'Setup')
        for (const [name] of captures)
          if (!captured.has(name)) throw new InfrastructureError(`Setup capture ${name} produced nothing`);
      report(`${phase}: ran environment command \`${redactStep(shell)}\``);
      return;
    }
    const configuredCwd = resolve(opts.root, expand(command.cwd ?? '.'));
    const cwd = opts.source && configuredCwd === configuredSource ? opts.source : configuredCwd;
    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => (command.inheritEnv || minimal.has(key)) && !step.blocked(key)),
    );
    const env = {
      ...inheritedEnv,
      ...Object.fromEntries(opts.vars.entries().filter(([name]) => !step.blocked(name))),
      ...step.env,
      BUGPATROL_SOURCE: effectiveSource,
      BUGHUNTERS_SOURCE: effectiveSource,
    };
    const child = spawn('/bin/sh', ['-c', shell], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const abort = () => killGroup(child, 'SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    const append = (chunk: string) => {
      output += chunk;
      matchCaptures();
    };
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      append(chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      append(chunk);
    });
    child.once('exit', () => {
      settled = true;
    });
    // Wait for `close` rather than `exit` so buffered stdout/stderr chunks finish
    // draining before setup captures are checked (#223).
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        settled = true;
        matchCaptures();
        done({ code, signal });
      });
    });
    // Prevent an unhandled rejection when a background command's readiness wait rejects on spawn error.
    void closed.catch(() => undefined);
    const timeout = setTimeout(() => killGroup(child, command.background ? 'SIGTERM' : 'SIGKILL'), command.timeoutMs);
    let exitFailure: string | undefined;
    try {
      if (command.background) {
        if (command.readyWhen || captures.length > 0) {
          const ready = command.readyWhen ? new RegExp(command.readyWhen) : undefined;
          await new Promise<void>((done, reject) => {
            const wait = setTimeout(() => {
              const missing = captures.map(([name]) => name).filter((name) => !captured.has(name));
              const reason =
                ready && !ready.test(output)
                  ? 'timed out waiting for ready output'
                  : `timed out waiting for capture ${missing.join(', ')}`;
              finish(new Error(reason));
            }, command.timeoutMs);
            const finish = (error?: Error) => {
              clearTimeout(wait);
              child.stdout?.off('data', check);
              child.stderr?.off('data', check);
              child.off('close', onClose);
              child.off('error', finish);
              if (error) {
                reject(error);
              } else {
                done();
              }
            };
            const isSatisfied = () => (!ready || ready.test(output)) && captures.every(([name]) => captured.has(name));
            const check = () => {
              matchCaptures();
              if (isSatisfied()) {
                finish();
              }
            };
            const onClose = () => {
              matchCaptures();
              if (isSatisfied()) {
                finish();
              } else if (ready && !ready.test(output)) {
                finish(new Error('exited before ready'));
              } else {
                const missing = captures.map(([name]) => name).filter((name) => !captured.has(name));
                const detail = output.trim()
                  ? 'command output did not match its capture pattern'
                  : 'command produced no output';
                finish(new Error(`capture ${missing.join(', ')} produced nothing (${detail})`));
              }
            };
            child.stdout?.on('data', check);
            child.stderr?.on('data', check);
            child.once('close', onClose);
            child.once('error', finish);
            check();
          });
        }
        children.push(child);
        // A background command that exits 0 finished its work: a launcher, such as `docker compose up -d`,
        // that started the server and left, whenever it leaves. One that fails or is killed after its
        // readiness was the server.
        child.once('exit', (code, signal) => {
          if (code === 0 || stopping || down) return;
          down = {
            at: new Date().toISOString(),
            reason: `the background setup command \`${redactStep(shell)}\` exited (${signal ? `signal ${signal}` : `exit ${code}`})`,
          };
          report(`The app's server stopped: ${down.reason}`);
        });
      } else {
        const { code, signal } = await closed;
        if (code !== 0) {
          exitFailure = signal ? `signal ${signal}` : `exit ${code ?? 1}`;
          throw new Error(exitFailure);
        }
      }
      if (phase === 'Setup') {
        const missing = captures.map(([name]) => name).filter((name) => !captured.has(name));
        if (missing.length > 0) {
          const detail = output.trim()
            ? 'command output did not match its capture pattern'
            : 'command produced no output';
          throw new Error(`capture ${missing.join(', ')} produced nothing (${detail})`);
        }
      }
      report(`${phase}: ran \`${redactStep(shell)}\` (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      // What a teardown removed (a test account, a run) is only in its output,
      // and a teardown that skipped something can still exit 0.
      if (phase === 'Teardown' && output.trim()) {
        const redact = opts.vars.setupRedactor({ ...inheritedEnv, ...step.env });
        const said = [stdout, stderr].filter(Boolean).map(redact).join('\n').trim().split('\n').slice(-5).join('\n');
        opts.emit?.(`Teardown output:\n${said}`);
      }
      for (const name of Object.keys(command.capture)) {
        const length =
          opts.vars.has(name) && !command.public.includes(name) ? opts.vars.resolve(`{{${name}}}`).length : 0;
        if (length > 0 && length < SHORT_SECRET)
          report(
            `${phase}: capture ${name} is ${length} characters long, a short secret: it is redacted wherever those characters appear in the app's output, numbers included. If it is not a secret, list it under \`public\` of its command.`,
          );
      }
    } catch (cause) {
      if (command.background) {
        clearTimeout(timeout);
        if (!settled) killGroup(child);
        const forceKill = setTimeout(() => killGroup(child, 'SIGKILL'), 5_000);
        let drainDeadline: ReturnType<typeof setTimeout> | undefined;
        try {
          // A shutdown handler can print diagnostics after the readiness wait rejects.
          await Promise.race([
            closed.catch(() => undefined),
            new Promise<void>((done) => {
              drainDeadline = setTimeout(done, 6_000);
            }),
          ]);
        } finally {
          clearTimeout(forceKill);
          clearTimeout(drainDeadline);
        }
      } else if (!settled) {
        killGroup(child);
      }
      // A child can print inherited credentials even if app.secrets does not list them.
      const redact = opts.vars.setupRedactor({ ...inheritedEnv, ...step.env });
      const redacted = [stdout, stderr].filter(Boolean).map(redact).join('\n');
      const tail = redacted.trim().split('\n').slice(-20).join('\n').slice(-4_000);
      const detail = exitFailure ? `Error: ${exitFailure}` : redact(String(cause));
      const message = `${phase} command \`${redact(shell)}\` failed: ${detail}`;
      let artifact = '';
      if (phase === 'Setup' && opts.saveSetupFailure && redacted) {
        try {
          artifact = `\nFull failed setup command output: ${await opts.saveSetupFailure(redacted)}`;
        } catch (error) {
          artifact = `\nCould not save full setup output: ${redact(String(error))}`;
        }
      }
      throw new InfrastructureError(`${message}${artifact}\n${tail}`);
    } finally {
      signal?.removeEventListener('abort', abort);
      clearTimeout(timeout);
    }
  }

  let contract: Contract | undefined;
  const writes = app.readOnly || app.connect.deny.length ? new WriteLog() : undefined;
  const proxies: ReadOnlyProxy[] = [];
  const closeProxies = () => Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  try {
    // First, so that setup, connect and the explorer can all use {{NAME}}.
    for (const [name, value] of Object.entries(app.readOnly?.proxy ?? {})) {
      const upstream = opts.vars.resolveConfig(value);
      if (!URL.canParse(upstream) || !/^https?:$/.test(new URL(upstream).protocol))
        throw new ConfigError(`app.readOnly.proxy.${name} is not an http(s) URL: ${opts.vars.redact(upstream)}`);
      const proxy = await startReadOnlyProxy(upstream, readOnlyOptions(app, writes)!);
      proxies.push(proxy);
      // Before the URL is a variable, which redaction would hide.
      report(`Read-only: {{${name}}} is ${proxy.url}, which passes only GET, HEAD and OPTIONS to the backend`);
      opts.vars.set(name, proxy.url);
    }
    for (const command of app.setup) {
      await run(command, 'Setup');
    }
    if (app.platform === 'api')
      contract = await loadContract(opts.root, app.connect, opts.vars.resolve.bind(opts.vars), opts.profile);
  } catch (error) {
    stopping = true;
    // A setup that fails halfway may already hold resources (a test run, an
    // identity). Teardown undoes what it can before the error goes up.
    for (const command of app.teardown) {
      try {
        await run(command, 'Teardown');
      } catch (cause) {
        report(String(cause));
      }
    }
    for (const child of children) {
      killGroup(child);
    }
    await closeProxies();
    throw error;
  }
  return {
    vars: opts.vars,
    captures: Object.fromEntries(setupCaptures),
    ...(contract ? { contract } : {}),
    ...(writes ? { writes } : {}),
    serverDown: () => down,
    async stop() {
      stopping = true;
      for (const command of app.teardown) {
        try {
          await run(command, 'Teardown');
        } catch (error) {
          report(String(error));
        }
      }
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            return;
          }
          killGroup(child);
          const timer = setTimeout(() => killGroup(child, 'SIGKILL'), 5_000);
          await new Promise<void>((done) => child.once('exit', () => done()));
          clearTimeout(timer);
        }),
      );
      await closeProxies();
      if (writes) report(`Bugpatrol blocked ${writes.count} request(s) in this run`);
    },
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!child.pid) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}
