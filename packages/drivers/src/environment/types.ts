import type { Stream } from 'node:stream';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import type { CrashReport } from '../types.js';

export interface EnvironmentRunStep {
  run: string;
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  background: boolean;
  readyWhen?: string;
  capture: Record<string, string>;
}

export interface EnvironmentRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface EnvironmentTransportOptions {
  command: string;
  windowManager: string;
  width: number;
  height: number;
}

export interface EnvironmentTransport {
  transport: Transport & { readonly stderr?: Stream | null; readonly pid?: number | null };
  directory: string;
  remove(): Promise<void>;
}

export interface Environment {
  readonly name: string;
  readonly platform: 'darwin' | 'linux';
  readonly startupCrashWaitMs?: number;
  provision(): Promise<void>;
  run(step: EnvironmentRunStep): Promise<EnvironmentRunResult>;
  copyIn(hostPath: string, guestPath: string): Promise<void>;
  afterSetup(captures: Record<string, string>): Promise<void>;
  transport(options: EnvironmentTransportOptions): Promise<EnvironmentTransport>;
  readonly bundleId?: string;
  checkCrashReport?(processHint?: string): Promise<CrashReport | undefined>;
  verifyBoundedMode?(): Promise<void>;
  collectDiagnostics?(destDir: string): Promise<void>;
  platformNote(): string;
  prerequisites(): Promise<string | undefined>;
  dispose(): Promise<void>;
}
