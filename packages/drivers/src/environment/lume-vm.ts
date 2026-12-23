import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { type AppConfig, InfrastructureError, onPath } from '@bugpatrol/core';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { PINNED_CUA_DRIVER_VERSION, panel, reportProcess } from '../cua/macos.js';
import { LumeLedger } from './lume-ledger.js';
import { runStep } from './run-step.js';
import type { Environment, EnvironmentRunStep } from './types.js';

type Cua = NonNullable<AppConfig['connect']['cua']>;
type Vm = Extract<Cua['environment'], { kind: 'lume-vm' }>;
const exec = promisify(execFile);
const runFlags = [
  '--display',
  'none',
  '--vnc',
  'disabled',
  '--network',
  'nat',
  '--no-audio-device',
  '--no-clipboard-device',
];
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const vmList = z.array(z.object({ name: z.string().min(1), status: z.string().optional() }));

async function command(program: string, args: string[], timeout = 30000) {
  try {
    return (await exec(program, args, { timeout, killSignal: 'SIGKILL' })).stdout.trim();
  } catch (cause) {
    // SSH arguments can contain private setup values. Never echo the command.
    throw new InfrastructureError(`${program} failed during VM operation`, { cause });
  }
}

function checkVersion(output: string, pin: string) {
  if (!output.split(/\s+/).includes(pin)) throw new InfrastructureError(`Expected version ${pin}, found ${output}`);
}

function agent(driver: string, directory: string, label: string, expires: number) {
  // Cua v3 rejects unknown keys. Project the absolute session deadline onto
  // its relative TTL on every launch, including launchd restarts.
  const manifest = `${directory}/driver.json`;
  const prepare = `set -eu
umask 077
now=$(/bin/date +%s)
ttl=$((${Math.floor(expires / 1000)} - now))
[ "$ttl" -gt 0 ] || exit 1
/usr/bin/plutil -remove expires_at -o ${manifest} ${directory}/manifest.json
/usr/bin/plutil -replace expires_after -string "\${ttl}s" ${manifest}
/usr/bin/plutil -replace idle_timeout -string "\${ttl}s" ${manifest}
exec "$@"`;
  const args = [
    '/bin/sh',
    '-c',
    prepare,
    label,
    driver,
    'serve',
    '--permission-mode',
    'bounded',
    '--capability-manifest',
    manifest,
    '--approve-capability-manifest',
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${arg.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</string>`).join('')}</array>
<key>KeepAlive</key><true/></dict></plist>`;
}

function manifest(bundleId: string, expires: number) {
  return JSON.stringify({
    version: 3,
    expires_at: new Date(expires).toISOString(),
    allow: {
      tools: [
        'start_session',
        'end_session',
        'launch_app',
        'list_windows',
        'get_window_state',
        'click',
        'type_text',
        'press_key',
        'hotkey',
        'scroll',
      ],
    },
    resources: {
      desktop: { display: false },
      apps: [
        { bundle_id: bundleId, launch: true, windows: 'all', terminate: 'deny' },
        { bundle_id: panel, launch: false, windows: 'all', terminate: 'deny' },
      ],
    },
  });
}

export class LumeVmEnvironment implements Environment {
  readonly name = 'lume-vm';
  readonly platform = 'darwin';
  private probed = false;
  get egressBlocked() {
    return this.probed;
  }
  get startupCrashWaitMs() {
    return this.config.startupCrashWaitMs;
  }

  private readonly id = `bugpatrol-${randomUUID()}`;
  private readonly directory = `/tmp/${this.id}`;
  private readonly ledger: LumeLedger;
  private readonly children = new Set<ChildProcess>();
  private readonly transports = new Set<StdioClientTransport>();
  private owned = false;
  bundleId?: string;
  private vm?: ChildProcess;
  private ip?: string;
  private starting?: Promise<void>;
  private disposing?: Promise<void>;
  private baseline?: Set<string>;
  private readonly key: string;
  private readonly hosts: string;
  private readonly options: string[];

  constructor(
    private readonly config: Vm,
    private readonly cua: Pick<Cua, 'bundleId' | 'cuaDriverVersion'>,
    root = process.cwd(),
    private readonly optionsForSession: { waitMs?: number; diagnosticsDir?: string } = {},
  ) {
    this.ledger = new LumeLedger(root, (name) => this.deleteVm(name));
    this.key = resolve(root, config.sshKeyPath);
    this.hosts = resolve(root, config.knownHostsPath);
    // OpenSSH parses this option as a list, even when passed as one argv entry.
    const hosts = /[\s"\\]/.test(this.hosts) ? JSON.stringify(this.hosts) : this.hosts;
    this.options = [
      '-F',
      'none',
      '-o',
      'BatchMode=yes',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      this.key,
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${hosts}`,
      '-o',
      `HostKeyAlias=${config.hostKeyAlias}`,
      '-o',
      'ForwardAgent=no',
      '-o',
      'ForwardX11=no',
      '-o',
      'ClearAllForwardings=yes',
    ];
  }

  platformNote() {
    return (
      'The app runs in a disposable macOS VM through Cua. Use current element refs, then inspect fresh state to verify effects. Host windows are inaccessible. Open is unsupported; navigate through the app UI.' +
      (this.config.network === 'open' ? ' WARNING: Guest network access is open.' : '')
    );
  }

  private lume(...args: string[]) {
    return command(this.config.lumeCommand, args, 120000);
  }

  private async list() {
    return vmList.parse(JSON.parse(await this.lume('ls', '--format', 'json')));
  }

  async prerequisites() {
    if (process.platform !== 'darwin') return 'Lume requires macOS';
    const { lumeCommand, baseImage, pinnedLumeVersion, network } = this.config;
    try {
      for (const program of [lumeCommand, 'ssh', 'scp']) if (!onPath(program)) return `Missing program: ${program}`;
      for (const [action, flags] of [
        ['run', runFlags.filter((flag) => flag.startsWith('--'))],
        ['delete', ['--force']],
      ] as const) {
        const help = await this.lume(action, '--help');
        for (const flag of flags) if (!help.split(/[\s,=]+/).includes(flag)) return `lume ${action} lacks ${flag}`;
      }
      if (pinnedLumeVersion) checkVersion(await this.lume('--version'), pinnedLumeVersion);
      const base = (await this.list()).find((vm) => vm.name === baseImage);
      if (!base || (base.status && base.status.toLowerCase() !== 'stopped'))
        return `Missing or running Lume base image: ${baseImage}`;
      for (const file of [this.key, this.hosts])
        if (!(await stat(file).catch(() => undefined))?.isFile()) return `Missing SSH file: ${file}`;
      if (network !== 'open') await this.checkAnchor();
    } catch (error) {
      return String(error);
    }
    return undefined;
  }

  private async checkAnchor() {
    const rules = await command('pfctl', ['-a', this.config.pfAnchor, '-sr']);
    if (!/^block\b/m.test(rules)) throw new InfrastructureError(`Missing pf block rule in ${this.config.pfAnchor}`);
  }

  private get target() {
    if (!this.ip) throw new InfrastructureError('Guest SSH unavailable');
    return `${this.config.user}@${this.ip}`;
  }

  private sshArgs(script: string) {
    return ['-T', ...this.options, this.target, script];
  }

  private ssh(script: string, timeout?: number) {
    return command('ssh', this.sshArgs(script), timeout);
  }

  private async waitFor(description: string, check: () => Promise<boolean>) {
    const deadline = Date.now() + (this.optionsForSession.waitMs ?? 120000);
    do {
      if (this.disposing) throw new InfrastructureError('Lume session interrupted');
      if (this.vm?.exitCode != null || this.vm?.signalCode != null)
        throw new InfrastructureError('Lume stopped during boot');
      if (await check()) return;
      if (Date.now() >= deadline) break;
      await sleep(500);
    } while (Date.now() < deadline);
    throw new InfrastructureError(`Timed out waiting for ${description}`);
  }

  async provision() {
    if (this.disposing) throw new InfrastructureError('VM session already disposed');
    this.starting ??= this.start();
    try {
      await this.starting;
    } catch (cause) {
      await this.dispose();
      if (cause instanceof InfrastructureError) throw cause;
      throw new InfrastructureError('Could not provision Lume VM', { cause });
    }
  }

  private async start() {
    const { baseImage, lumeCommand, network, pinnedLumeVersion } = this.config;
    if (network !== 'open') await this.checkAnchor();
    if (pinnedLumeVersion) checkVersion(await this.lume('--version'), pinnedLumeVersion);
    await this.ledger.reserve(this.id, baseImage);
    this.owned = true;
    await this.lume('clone', baseImage, this.id);
    const vm = spawn(lumeCommand, ['run', this.id, ...runFlags], { detached: true, stdio: 'ignore' });
    this.vm = vm;
    await new Promise<void>((done, reject) => {
      vm.once('spawn', done);
      vm.once('error', reject);
    });
    await this.waitFor('guest IP', async () => {
      const output = await this.lume('get', this.id, '--format', 'json').catch(() => undefined);
      if (!output) return false;
      const info = JSON.parse(output);
      const vm = Array.isArray(info) ? info[0] : info;
      const address = vm?.ipAddress ?? vm?.ip;
      if (typeof address !== 'string' || !isIPv4(address)) return false;
      this.ip = address;
      return true;
    });
    await this.waitFor('SSH', () =>
      this.ssh('true', 5000).then(
        () => true,
        () => false,
      ),
    );
    await this.waitFor('auto-login GUI', () =>
      this.ssh('pgrep -xu "$(id -u)" loginwindow >/dev/null && launchctl print gui/$(id -u) >/dev/null', 5000).then(
        () => true,
        () => false,
      ),
    );
    if (network !== 'open') {
      await this.probe();
      this.probed = true;
    }
    await this.ssh(`mkdir -m 700 ${this.directory}`);
    this.baseline = new Set(await this.reports());
  }

  private async probe() {
    const { probePublicHost, probeGatewayHost, probeHostPort } = this.config;
    const inconclusive = (cause?: unknown) =>
      new InfrastructureError('Egress containment not tested: inconclusive guest probe', { cause });
    const probe = (script: string) =>
      this.ssh(script, 10000).catch((cause) => {
        throw inconclusive(cause);
      });
    const host = await probe("route -n get default | awk '/gateway:/ {print $2}'");
    if (!isIPv4(host)) throw inconclusive();
    const gateway = probeGatewayHost ?? host;
    // Require positive evidence of a drop. A TLS error, refusal or a
    // post-connect timeout is evidence that traffic reached a peer.
    const probes = [
      `t=$(curl -q -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{time_connect}:%{time_namelookup}' ${quote(probePublicHost)})
case "$?:$t" in
  28:0.000000:0.000000) echo inconclusive;;
  28:0.000000:*) echo blocked;;
  0:*|35:*|60:*|28:*) echo reachable;;
esac`,
      `ping -n -c 1 -W 2000 ${gateway} >/dev/null
case $? in 0) echo reachable;; 2) echo blocked;; esac`,
      `msg=$(LC_ALL=C nc -vz -G 4 ${host} ${probeHostPort} 2>&1)
case "$?:$msg" in 0:*|1:*refused*) echo reachable;; 1:*timed*out*) echo blocked;; esac`,
    ];
    for (const script of probes) {
      const result = await probe(script);
      if (result === 'reachable')
        throw new InfrastructureError('Egress containment violated: guest reached a forbidden destination');
      if (result !== 'blocked') throw inconclusive();
    }
  }

  private expand(value: string) {
    return value.replaceAll('{{PRIVATE_DIR}}', this.directory);
  }

  async run(step: EnvironmentRunStep) {
    const env = Object.entries(step.env).map(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new InfrastructureError('Invalid guest environment variable');
      return `export ${name}=${quote(this.expand(value))} || exit 1`;
    });
    if (step.cwd) env.push(`cd -- ${quote(this.expand(step.cwd))} || exit 1`);
    const script = `exec "$SHELL" -lc ${quote([...env, this.expand(step.run)].join('\n'))}`;
    const child = spawn('ssh', this.sshArgs(script), {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.children.add(child);
    child.once('close', () => this.children.delete(child));
    const result = await runStep(child, step, () => child.kill('SIGKILL'));
    if (result.code === 255) throw new InfrastructureError('Guest SSH command failed');
    return result;
  }

  async copyIn(hostPath: string, guestPath: string) {
    await command(
      'scp',
      [...this.options, '-r', resolve(hostPath), `${this.target}:${this.expand(guestPath)}`],
      600000,
    );
  }

  private get driver() {
    return quote(this.config.cuaDriverPath);
  }

  async afterSetup(captures: Record<string, string>) {
    try {
      const bundleId =
        this.cua.bundleId?.replace(/\$\{(\w+)\}|\{\{(\w+)\}\}/g, (token, a, b) => captures[a ?? b] ?? token) ??
        captures.BUNDLE_ID;
      if (!bundleId || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleId) || bundleId === panel)
        throw new InfrastructureError('Missing or invalid guest bundleId');
      checkVersion(await this.ssh(`${this.driver} --version`), this.cua.cuaDriverVersion ?? PINNED_CUA_DRIVER_VERSION);
      const expires = Date.now() + this.config.sessionTtlSeconds * 1000;
      const path = `${this.directory}/manifest.json`;
      const label = `org.bugpatrol.${this.id}`;
      const plist = `"$HOME/Library/LaunchAgents/${label}.plist"`;
      await this.ssh(
        `umask 077 && mkdir -p "$HOME/Library/LaunchAgents" && printf %s ${quote(manifest(bundleId, expires))} > ${path} && printf %s ${quote(agent(this.config.cuaDriverPath, this.directory, label, expires))} > ${plist} && launchctl bootstrap gui/$(id -u) ${plist} && launchctl kickstart -k gui/$(id -u)/${label}`,
      );
      await this.waitFor('Cua daemon', async () => {
        const status = await this.ssh(`${this.driver} status`).catch(() => undefined);
        if (!status || /daemon is (?:not running|starting)/i.test(status)) return false;
        this.assertBounded(status);
        return true;
      });
      await this.verifyBoundedMode();
      this.bundleId = bundleId;
    } catch (cause) {
      await this.dispose();
      if (cause instanceof InfrastructureError) throw cause;
      throw new InfrastructureError('Failed to start bounded Cua daemon', { cause });
    }
  }

  private assertBounded(status: string) {
    if (
      /^Cua Driver daemon is running\b/im.test(status) &&
      /^\s*permission mode:[ \t]*bounded(?: \([^\n)]*\))?[ \t]*$/im.test(status)
    )
      return;
    const result = z
      .object({
        daemon_running: z.boolean().optional(),
        running: z.boolean().optional(),
        permission_mode: z.literal('bounded'),
      })
      .safeParse(status.startsWith('{') ? JSON.parse(status) : null);
    if (!result.success || !(result.data.daemon_running ?? result.data.running))
      throw new InfrastructureError('Cua daemon is not running in bounded mode');
  }

  async verifyBoundedMode() {
    try {
      this.assertBounded(await this.ssh(`${this.driver} status`));
      const grants = JSON.parse(await this.ssh(`${this.driver} permissions status --json`));
      z.object({
        accessibility: z.literal(true),
        screen_recording: z.literal(true),
        daemon_running: z.literal(true).optional(),
        source: z.object({ attribution: z.literal('driver-daemon') }),
      }).parse(grants);
    } catch (cause) {
      throw new InfrastructureError('Could not verify bounded mode and driver-daemon grants', { cause });
    }
  }

  async transport() {
    if (!this.bundleId) throw new InfrastructureError('Guest daemon has not been configured');
    const transport = new StdioClientTransport({
      command: 'ssh',
      args: this.sshArgs(`${this.driver} mcp`),
      stderr: 'pipe',
    });
    this.transports.add(transport);
    return {
      transport,
      directory: this.directory,
      remove: async () => {
        await transport.close();
        this.transports.delete(transport);
      },
    };
  }

  private async reports() {
    const output = await this.ssh(
      `dir="$HOME/Library/Logs/DiagnosticReports"; if [ -d "$dir" ]; then find "$dir" -maxdepth 1 -type f -name '*.ips' -print0; fi`,
    );
    return output.split('\0').filter((path) => path && !this.baseline?.has(path));
  }

  async checkCrashReport(processHint?: string) {
    if (!this.baseline) return;
    for (const path of await this.reports()) {
      const excerpt = await this.ssh(`head -c 4096 ${quote(path)}`);
      const name = reportProcess(excerpt);
      if (!processHint || name !== processHint) continue;
      const bundle = /"bundleID"\s*:\s*"([^"]+)"/.exec(excerpt)?.[1];
      if (bundle && this.bundleId && bundle !== this.bundleId) continue;
      return { path, summary: `${name} crashed`, excerpt };
    }
    return undefined;
  }

  async collectDiagnostics(destDir: string) {
    if (!this.baseline) return;
    const files = [...this.config.guestLogs, ...(await this.reports())];
    const failures: unknown[] = [];
    for (const [index, file] of files.entries()) {
      const dest = join(destDir, String(index));
      await mkdir(dest, { recursive: true, mode: 0o700 });
      await command('scp', [...this.options, '-r', `${this.target}:${this.expand(file)}`, dest], 120000).catch(
        (error) => failures.push(error),
      );
    }
    if (failures.length)
      throw new InfrastructureError(`Failed to copy ${failures.length} guest diagnostics`, { cause: failures[0] });
  }

  private async deleteVm(name: string) {
    await this.lume('stop', name).catch(() => undefined);
    this.vm?.kill('SIGKILL');
    await this.lume('delete', name, '--force').catch(() => undefined);
    if ((await this.list()).some((vm) => vm.name === name)) throw new InfrastructureError('Lume clone still exists');
  }

  dispose() {
    this.disposing ??= this.shutdown();
    return this.disposing;
  }

  private async shutdown() {
    await this.starting?.catch(() => undefined);
    for (const child of this.children) child.kill('SIGKILL');
    await Promise.allSettled(Array.from(this.transports, (t) => t.close()));
    try {
      if (this.optionsForSession.diagnosticsDir) await this.collectDiagnostics(this.optionsForSession.diagnosticsDir);
    } finally {
      this.ip = undefined;
      this.baseline = undefined;
      if (this.owned) await this.release();
    }
  }

  private async release() {
    try {
      await this.ledger.release(this.id);
    } catch (cause) {
      throw new InfrastructureError('Lume deletion unconfirmed. Provisioning blocked.', { cause });
    }
  }
}
