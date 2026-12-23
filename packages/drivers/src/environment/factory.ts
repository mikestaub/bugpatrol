import { type BugpatrolConfig, ConfigError } from '@bugpatrol/core';
import { LumeVmEnvironment } from './lume-vm.js';
import type { Environment } from './types.js';
import { XvfbEnvironment } from './xvfb.js';

export function createEnvironment(
  config: BugpatrolConfig,
  options?: { root?: string; diagnosticsDir?: string },
): Environment {
  const cua = config.app.connect.cua;
  const strategy = cua?.environment ?? 'xvfb';
  if (cua && typeof strategy === 'object' && strategy.kind === 'lume-vm')
    return new LumeVmEnvironment(strategy, cua, options?.root, options);
  const kind = typeof strategy === 'string' ? strategy : strategy.kind;
  switch (kind) {
    case 'xvfb':
      return new XvfbEnvironment(cua, config.viewports[0], options?.root);
    default:
      throw new ConfigError(`Unknown desktop environment: ${kind}`);
  }
}
