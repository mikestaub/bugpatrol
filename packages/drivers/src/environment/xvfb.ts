import { type ChildProcess, spawn } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { type AppConfig, InfrastructureError, onPath } from '@bugpatrol/core';
import { accessibilityPrograms, createIsolatedDisplay, isolatedTransport } from '../cua/isolation.js';
import type { Environment, EnvironmentRunResult, EnvironmentRunStep, EnvironmentTransportOptions } from './types.js';

export const XVFB_PLATFORM_NOTE =
  'The app runs in a private Linux desktop through Cua. Use current element refs, then inspect fresh state to verify effects. Host windows are inaccessible. Viewer input is disabled unless takeover is explicitly enabled; after a human takeover, look again before acting and start a new routine. Open is unsupported; navigate through the app UI.';

function killGroup(child: ChildProcess) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Keep the private display and session bus alive from setup through teardown. */
export class XvfbEnvironment implements Environment {
  readonly name = 'xvfb';
  private directory?: string;
  private display?: ChildProcess;
  private env?: Record<string, string>;
  private provisioning?: Promise<void>;
  private readonly commands = new Set<ChildProcess>();

  constructor(
    private readonly cua?: AppConfig['connect']['cua'],
    private readonly viewport = { width: 1280, height: 900 },
    private readonly root = process.cwd(),
  ) {}

  platformNote() {
    return XVFB_PLATFORM_NOTE;
  }

  async prerequisites() {
    if (process.platform !== 'linux')
      return `The desktop app needs Linux and Xvfb, and this machine runs ${process.platform}.`;
    const commands = [
      'setsid',
      'Xvfb',
      'xauth',
      'dbus-run-session',
      this.cua?.command ?? 'cua-driver',
      this.cua?.windowManager ?? 'openbox',
    ];
    const missing = commands.filter(
      (command) => !command.includes('${') && !command.includes('{{') && !onPath(command),
    );
    if (missing.length) return `The desktop app needs programs that this machine does not have: ${missing.join(', ')}.`;
    try {
      await accessibilityPrograms();
    } catch (error) {
      return String(error);
    }
    return undefined;
  }

  provision() {
    this.provisioning ??= this.startDisplay();
    return this.provisioning;
  }

  private async startDisplay() {
    this.directory = await mkdtemp(join(tmpdir(), 'bugpatrol-desktop-'));
    const display = await createIsolatedDisplay(this.directory, this.viewport.width, this.viewport.height);
    // The wrapper owns Xvfb and dbus-run-session. Only their addresses cross back.
    const child = spawn(
      display.command,
      display.args(['sh', '-c', 'echo "$DISPLAY $DBUS_SESSION_BUS_ADDRESS"; read -r stop']),
      { env: display.env, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    this.display = child;
    const lines = createInterface({ input: child.stdout });
    try {
      await new Promise<void>((done, reject) => {
        const timer = setTimeout(() => reject(new InfrastructureError('Timed out starting Xvfb')), 15000);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', () => {
          clearTimeout(timer);
          this.env = undefined;
          reject(new InfrastructureError('Private desktop stopped during startup'));
        });
        lines.once('line', (line) => {
          clearTimeout(timer);
          const [screen, bus] = line.split(' ');
          if (!screen || !bus) return reject(new InfrastructureError('Missing private display or session bus'));
          this.env = {
            ...display.env,
            DISPLAY: screen,
            DBUS_SESSION_BUS_ADDRESS: bus,
            XAUTHORITY: join(this.directory!, 'auth'),
          };
          done();
        });
      });
    } finally {
      lines.close();
    }
  }

  private get session() {
    if (!this.env || !this.directory) throw new InfrastructureError('Private desktop is not running');
    return { directory: this.directory, env: this.env };
  }

  async run(step: EnvironmentRunStep): Promise<EnvironmentRunResult> {
    const { env, directory } = this.session;
    const expand = (text: string) => text.replaceAll('{{PRIVATE_DIR}}', directory);
    const child = spawn('/bin/sh', ['-c', expand(step.run)], {
      cwd: resolve(this.root, expand(step.cwd ?? '.')),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, ...Object.fromEntries(Object.entries(step.env).map(([key, value]) => [key, expand(value)])) },
    });
    this.commands.add(child);
    return new Promise((done, reject) => {
      let stdout = '',
        stderr = '';
      const readyWhen = step.readyWhen ? new RegExp(step.readyWhen) : undefined;
      const captures = Object.values(step.capture).map((pattern) => new RegExp(pattern));
      const timer = setTimeout(() => {
        killGroup(child);
        reject(new InfrastructureError('Desktop command timed out'));
      }, step.timeoutMs);
      let ready = false;
      function check() {
        if (!step.background) return;
        const output = [stdout, stderr].filter(Boolean).join('\n');
        if (
          (!readyWhen || readyWhen.test(output)) &&
          captures.every((pattern) => pattern.exec(output)?.[1] !== undefined)
        ) {
          clearTimeout(timer);
          ready = true;
          done({ stdout, stderr, code: 0 });
        }
      }
      child.once('spawn', check);
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        if (!ready) {
          stdout += chunk;
          check();
        }
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        if (!ready) {
          stderr += chunk;
          check();
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        this.commands.delete(child);
        if (step.background && !ready) reject(new InfrastructureError('Desktop command exited before readiness'));
        else done({ stdout, stderr, code: code ?? 1 });
      });
    });
  }

  async copyIn(hostPath: string, guestPath: string) {
    const { directory } = this.session;
    await cp(hostPath, resolve(directory, guestPath.replaceAll('{{PRIVATE_DIR}}', directory)), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  }

  async afterSetup() {}

  async transport({ command, windowManager, width, height }: EnvironmentTransportOptions) {
    return isolatedTransport(command, windowManager, width, height, this.session);
  }

  async dispose() {
    // A signal can arrive while the temporary directory is still being created.
    await this.provisioning?.catch(() => undefined);
    this.provisioning = undefined;
    for (const child of this.commands) killGroup(child);
    this.commands.clear();
    const child = this.display;
    this.display = undefined;
    this.env = undefined;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((done) => {
        const timer = setTimeout(() => killGroup(child), 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          done();
        });
        child.stdin?.end();
      });
    }
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
