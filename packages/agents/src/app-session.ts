import { resolve } from 'node:path';
import { type BugpatrolConfig, InfrastructureError } from '@bugpatrol/core';
import { createDriver, createEnvironment, type Driver, type Environment } from '@bugpatrol/drivers';
import { startApp } from './lifecycle.js';
import type { Vars } from './vars.js';

interface SessionOptions {
  root: string;
  config: BugpatrolConfig;
  vars: Vars;
  source?: string;
  emit?: (message: string) => void;
  environment?: Environment;
  diagnosticsDir?: string;
  createDriver?: typeof createDriver;
  onInterrupt?: () => void;
}

/** The environment outlives the driver so teardown can still run inside it. */
export async function withAppSession<T>(options: SessionOptions, run: (driver: Driver) => Promise<T>): Promise<T> {
  const { config, root, vars, source, emit } = options;
  const environment =
    options.environment ??
    (config.app.platform === 'desktop'
      ? createEnvironment(config, { root, diagnosticsDir: options.diagnosticsDir })
      : undefined);
  const controller = new AbortController();
  const { signal } = controller;
  let driver: Driver | undefined;
  const interrupt = () => {
    if (signal.aborted) return;
    controller.abort(new InfrastructureError('App session interrupted'));
    driver?.interrupt?.();
    options.onInterrupt?.();
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const interrupted = new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
  );
  try {
    const strategy = config.app.connect.cua?.environment;
    if (typeof strategy === 'object' && strategy.kind === 'lume-vm' && strategy.network === 'open')
      emit?.('WARNING: Lume guest network is open. Egress containment is disabled.');
    await Promise.race([environment?.provision(), interrupted]);
    signal.throwIfAborted();
    const app = await startApp(config.app, { root, vars, source, emit, profile: config.profile, environment, signal });
    try {
      signal.throwIfAborted();
      await Promise.race([environment?.afterSetup(app.captures), interrupted]);
      signal.throwIfAborted();
      driver = (options.createDriver ?? createDriver)(
        config,
        vars.resolveStrict.bind(vars),
        (value) => vars.redact(value) as string,
        source ?? resolve(root, config.app.source),
        app.contract,
        app.writes,
        root,
        environment,
        vars.resolveDeclared.bind(vars),
      );
      await Promise.race([driver.connect(), interrupted]);
      signal.throwIfAborted();
      return await Promise.race([run(driver), interrupted]);
    } finally {
      try {
        await driver?.close();
      } finally {
        await app.stop();
      }
    }
  } finally {
    try {
      try {
        if (options.diagnosticsDir) await options.environment?.collectDiagnostics?.(options.diagnosticsDir);
      } finally {
        await environment?.dispose();
      }
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
}
