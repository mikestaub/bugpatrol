import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { InfrastructureError } from '@bugpatrol/core';
import type { EnvironmentRunResult, EnvironmentRunStep } from './types.js';

export function runStep(
  child: ChildProcessByStdio<null, Readable, Readable>,
  step: EnvironmentRunStep,
  kill: () => void,
): Promise<EnvironmentRunResult> {
  return new Promise((done, reject) => {
    let stdout = '',
      stderr = '';
    const readyWhen = step.readyWhen ? new RegExp(step.readyWhen) : undefined;
    const captures = Object.values(step.capture).map((pattern) => new RegExp(pattern));
    const timer = setTimeout(() => {
      kill();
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
      if (step.background && !ready) reject(new InfrastructureError('Desktop command exited before readiness'));
      else done({ stdout, stderr, code: code ?? 1 });
    });
  });
}
