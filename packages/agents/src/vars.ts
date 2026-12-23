import { randomBytes } from 'node:crypto';
import { missingId } from '@bugpatrol/contract';
import { type AppConfig, ConfigError } from '@bugpatrol/core';
import { MODEL_KEYS } from '@bugpatrol/decide';

const credentials = new Set([...Object.values(MODEL_KEYS), 'GH_TOKEN', 'GITHUB_TOKEN']);

/** Values shorter than this match ordinary flags, ports, and words in setup output. */
export const SHORT_SECRET = 6;

const placeholder = /\{\{([A-Za-z_][A-Za-z_0-9]*)(\|missing)?\}\}|\$\{([A-Za-z_][A-Za-z_0-9]*)\}/g;

/**
 * `{{RUN_ID}}`: eight lowercase letters and digits, which most username and
 * slug rules accept, new on each run. A value that the app takes only once,
 * such as a username, a slug or a sign-up email, carries it, so a routine
 * keeps the placeholder and its replay on a new account types a new value
 * instead of one an earlier run already took. A setup capture of the same
 * name wins.
 */
function runId(): string {
  return [...randomBytes(8)].map((byte) => (byte % 36).toString(36)).join('');
}

/** Captures and allowlisted secrets share one redaction and interpolation path. */
export class Vars {
  private readonly values = new Map<string, string>();
  private readonly responseNames = new Set<string>();
  private readonly historicalValues: [string, string][] = [];
  private readonly configValues = new Map<string, string>();

  constructor(
    secrets: AppConfig['secrets'] = [],
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.setPublic('RUN_ID', runId());
    for (const name of secrets) {
      if (env[name] !== undefined) {
        this.set(name, env[name]);
      }
    }
  }

  /**
   * Setup captures that are not secrets (`public`), by name: redaction leaves this value alone, but not a secret
   * that held the same name before or after it.
   */
  private readonly publicValues = new Map<string, string>();

  /** Marks a setup capture as a plain value, not a secret. */
  setPublic(name: string, value: string): void {
    this.publicValues.set(name, value);
    this.set(name, value);
  }

  set(name: string, value: string): void {
    const previous = this.values.get(name);
    if (previous !== undefined && previous !== value && !this.responseNames.has(name))
      this.historicalValues.push([name, previous]);
    this.values.set(name, value);
  }

  /** Response captures may refresh their own names, never overwrite setup/auth variables. */
  capture(values: Record<string, string> = {}): void {
    for (const name of Object.keys(values)) {
      if (
        !/^RESPONSE_[A-Z0-9_]+$/.test(name) ||
        ((this.has(name) || this.configValues.has(name)) && !this.responseNames.has(name))
      )
        throw new Error(`Response capture cannot overwrite configured variable ${name}`);
    }
    for (const [name, value] of Object.entries(values)) {
      this.responseNames.add(name);
      this.set(name, value);
    }
  }

  /** Names consumed by the same placeholder grammar as resolve. */
  static references(text: string): string[] {
    return [...text.matchAll(placeholder)].map((match) => match[1] ?? match[3]!);
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  names(): string[] {
    return [...this.values.keys()];
  }

  entries(): [string, string][] {
    return [...this.values.entries()];
  }

  /**
   * Agent input may use only declared secrets and captured setup values. An
   * unknown `{{NAME}}` fails. An unknown `${name}` stays as it is, since it is
   * also the syntax of the shell: `for s in a b; do cat ${s}.txt; done` runs
   * as written.
   */
  resolve(text: string): string {
    return this.interpolate(text, 'shell');
  }

  /** Only repository-owned setup commands and paths may read the host environment. */
  resolveConfig(text: string): string {
    return this.interpolate(text, 'config');
  }

  /**
   * A value from the config that the driver resolves, such as `connect.url`,
   * a header or `connect.cli.env`. A shell never expands these, so an unknown
   * `${NAME}` is a mistake in the config and fails here, not in the app.
   */
  resolveStrict(text: string): string {
    return this.interpolate(text, 'strict');
  }

  /** Guest connection fields have no shell and cannot read undeclared host values. */
  resolveDeclared(text: string): string {
    return this.interpolate(text, 'declared');
  }

  /** Filter both host inheritance and interpolation, including names listed in app.secrets. */
  setupStep(explicit: Record<string, string>, host: boolean) {
    const blocked = (name: string) => credentials.has(name) && !Object.hasOwn(explicit, name);
    const env = Object.fromEntries(
      Object.entries(explicit).map(([name, value]) => [
        name,
        value
          .split('{{PRIVATE_DIR}}')
          .map((part) => this.interpolate(part, 'config', blocked))
          .join('{{PRIVATE_DIR}}'),
      ]),
    );
    return {
      env,
      blocked,
      resolve: (text: string) => this.interpolate(text, host ? 'config' : 'shell', blocked, env),
    };
  }

  /** `{{NAME|missing}}` gives an id of the same shape as the value that does not exist (see `missingId`). */
  private interpolate(
    text: string,
    mode: 'shell' | 'config' | 'strict' | 'declared',
    blocked?: (name: string) => boolean,
    overrides?: Record<string, string>,
  ): string {
    return text.replace(
      placeholder,
      (match, strict: string | undefined, missing: string | undefined, env: string | undefined) => {
        const name = strict ?? env ?? '';
        if (blocked?.(name)) return env ? match : '';
        const value = overrides && Object.hasOwn(overrides, name) ? overrides[name] : this.values.get(name);
        if (value !== undefined) {
          return missing ? missingId(value) : value;
        }
        if (mode === 'declared')
          throw new ConfigError(
            `Unknown variable ${name} in desktop connection. Declare it in app.secrets or capture it during setup.`,
          );
        if (env !== undefined) {
          if (mode === 'shell') return match;
          const configured = this.env[name];
          if (configured !== undefined) {
            this.configValues.set(name, configured);
            return configured;
          }
          if (mode === 'strict')
            throw new Error(`Unknown variable ${name}. Available: ${this.names().join(', ') || '(none)'}`);
          return match;
        }
        throw new Error(`Unknown variable ${name}. Available: ${this.names().join(', ') || '(none)'}`);
      },
    );
  }

  private secretEntries(): [string, string][] {
    return [...this.entries(), ...this.historicalValues, ...this.configValues.entries()].filter(
      ([name, secret]) => secret.length > 0 && !this.responseNames.has(name) && this.publicValues.get(name) !== secret,
    );
  }

  setupRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
    const names = new Map<string, string>();
    for (const [name, secret] of this.secretEntries()) names.set(secret, name);
    for (const [name, secret] of Object.entries(env)) {
      // Short undeclared environment values are flags, counts, or ports rather than credentials.
      // Explicitly declared secrets, setup captures, and config variables above still win.
      if (!secret || secret.length < SHORT_SECRET) continue;
      if (this.publicValues.get(name) === secret) continue;
      if (!names.has(secret)) names.set(secret, name);
    }
    const patterns = [...names.keys()].sort((a, b) => b.length - a.length);
    if (patterns.length === 0) return (text) => text;
    const escaped = patterns.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // Look ahead at each offset so overlapping secret values are covered in full.
    const matcher = new RegExp(`(?=(${escaped.join('|')}))`, 'g');
    return (text) => {
      const parts: string[] = [];
      let end = 0;
      for (const match of text.matchAll(matcher)) {
        const secret = match[1]!;
        if (match.index >= end) parts.push(text.slice(end, match.index), `{{${names.get(secret)}}}`);
        end = Math.max(end, match.index + secret.length);
      }
      parts.push(text.slice(end));
      return parts.join('');
    };
  }

  redact(value: unknown): unknown {
    if (Buffer.isBuffer(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const entries = this.secretEntries();
      entries.sort((a, b) => b[1].length - a[1].length);
      let result = value;
      for (const [name, secret] of entries) {
        result = result.replaceAll(secret, `{{${name}}}`);
      }
      return result;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redact(item));
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.redact(item)]));
    }
    return value;
  }
}
