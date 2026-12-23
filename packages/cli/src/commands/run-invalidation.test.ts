import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaselineStore, baselineKeyFor, ExitCode, parseConfig } from '@bugpatrol/core';
import type { ScreenSnapshot } from '@bugpatrol/invariants';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CapturedScreen, executeRun, prepareBaselines, recordCapturedBaseline } from './run.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bugpatrol-invalidation-'));
  mkdirSync(join(root, '.bugpatrol'), { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const OLD_DIGEST = 'ghcr.io/example/runner@sha256:0000';
const NEW_DIGEST = 'ghcr.io/example/runner@sha256:1111';

const config = parseConfig({
  version: 1,
  run: { command: 'noop', url: 'http://localhost:3000' },
  determinism: { image: NEW_DIGEST },
});

function snapshot(overrides: Partial<ScreenSnapshot> = {}): ScreenSnapshot {
  return {
    screenId: '/',
    viewport: { name: 'desktop', width: 1440, height: 900 },
    url: 'http://localhost:3000/',
    elements: [
      {
        selector: 'a.nav',
        box: { x: 20, y: 12, width: 80, height: 32 },
        visible: true,
        rendered: true,
        interactive: true,
        zIndex: 1,
        hitSelector: 'a.nav',
      },
    ],
    document: { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 900, clientHeight: 900, hasStylesheets: true },
    images: [],
    consoleErrors: [],
    ...overrides,
  };
}

describe('runner image invalidation', () => {
  it('quarantines a genuine first run when no baselines exist', async () => {
    const store = BaselineStore.load(root, NEW_DIGEST);
    const prep = prepareBaselines(store, NEW_DIGEST);
    expect(prep.isFirstRun).toBe(true);
    expect(prep.note).toBeUndefined();
    expect(prep.invalidatedKeys.size).toBe(0);

    const actualPath = join(root, 'actual.png');
    writeFileSync(actualPath, Buffer.from('png-v1'));
    const occluded = snapshot({
      elements: [
        {
          selector: 'a.nav',
          box: { x: 20, y: 12, width: 80, height: 32 },
          visible: true,
          rendered: true,
          interactive: true,
          zIndex: 1,
          hitSelector: '.overlay',
        },
      ],
    });
    const key = baselineKeyFor('/', 'desktop');
    const baselineSnapshot = recordCapturedBaseline({
      root,
      store,
      key,
      viewport: 'desktop',
      actualPath,
      snapshot: occluded,
      wasInvalidated: prep.invalidatedKeys.has(key),
    });
    expect(baselineSnapshot).toBeUndefined();

    const screen: CapturedScreen = {
      screenId: '/',
      url: 'http://localhost:3000/',
      viewport: 'desktop',
      snapshot: occluded,
      baselineSnapshot,
      baselineCreated: true,
      artifacts: { actual: actualPath },
      planReason: 'always-on',
    };
    const result = await executeRun({
      root,
      config,
      mode: 'changed-only',
      trigger: 'manual',
      commit: 'abc123',
      noModels: true,
      isFirstRun: prep.isFirstRun,
      screens: [screen],
      totalScreens: 1,
    });
    expect(result.exitCode).toBe(ExitCode.Clean);
    expect(result.notes).toContain('First run: regressions are reported but do not block.');
  });

  it('names the previous digest, still blocks on invariants, and passes previous snapshots to change-aware rules', async () => {
    const key = baselineKeyFor('/', 'desktop');
    const baselinePng = join(root, 'baseline.png');
    writeFileSync(baselinePng, Buffer.from('png-old'));
    const initialSnapshot = snapshot({ consoleErrors: ['pre-existing warning'] });

    // Seed an existing project baseline on OLD_DIGEST.
    const initialStore = BaselineStore.load(root, OLD_DIGEST);
    recordCapturedBaseline({
      root,
      store: initialStore,
      key,
      viewport: 'desktop',
      actualPath: baselinePng,
      snapshot: initialSnapshot,
      wasInvalidated: false,
    });
    initialStore.save();

    // Runner image moves to NEW_DIGEST.
    const store = BaselineStore.load(root, NEW_DIGEST);
    const prep = prepareBaselines(store, NEW_DIGEST);
    expect(prep.isFirstRun).toBe(false);
    expect(prep.invalidatedKeys.has(key)).toBe(true);
    expect(prep.note).toContain(`(${OLD_DIGEST} -> ${NEW_DIGEST})`);

    const actualPng = join(root, 'actual.png');
    writeFileSync(actualPng, Buffer.from('png-new'));
    const regressedSnapshot = snapshot({
      elements: [
        {
          selector: 'a.nav',
          box: { x: 1600, y: 12, width: 80, height: 32 },
          visible: true,
          rendered: true,
          interactive: true,
          zIndex: 1,
          hitSelector: '.cover',
        },
      ],
      consoleErrors: ['pre-existing warning', 'Uncaught TypeError: boom'],
    });

    const previousSnapshot = recordCapturedBaseline({
      root,
      store,
      key,
      viewport: 'desktop',
      actualPath: actualPng,
      snapshot: regressedSnapshot,
      wasInvalidated: prep.invalidatedKeys.has(key),
    });
    expect(previousSnapshot).toEqual(initialSnapshot);
    store.save();

    const screen: CapturedScreen = {
      screenId: '/',
      url: 'http://localhost:3000/',
      viewport: 'desktop',
      snapshot: regressedSnapshot,
      baselineSnapshot: previousSnapshot,
      baselineCreated: true,
      artifacts: { actual: actualPng },
      planReason: 'always-on',
    };

    const result = await executeRun({
      root,
      config,
      mode: 'changed-only',
      trigger: 'manual',
      commit: 'def456',
      noModels: true,
      isFirstRun: prep.isFirstRun,
      screens: [screen],
      totalScreens: 1,
      notes: prep.note ? [prep.note] : [],
    });

    expect(result.exitCode).toBe(ExitCode.Regression);
    expect(result.notes.join('\n')).not.toContain('First run: regressions are reported but do not block.');
    expect(result.notes.join('\n')).not.toContain('captured for the first time');

    const rules = result.findings.map((f) => f.ruleId);
    expect(rules).toContain('layout/occlusion');
    expect(rules).toContain('layout/off-viewport');
    expect(rules).toContain('runtime/console-errors');
    expect(rules).not.toContain('visual/pixel-diff');

    // Only the new console error is reported; the pre-existing baseline error stays silent.
    const consoleFindings = result.findings.filter((f) => f.ruleId === 'runtime/console-errors');
    expect(consoleFindings).toHaveLength(1);
    expect(consoleFindings[0]!.summary).toContain('Uncaught TypeError: boom');

    // run.json carries the change-aware findings for downstream consumers.
    const runJson = JSON.parse(readFileSync(join(result.runDir, 'run.json'), 'utf8')) as {
      findings: Array<{ ruleId: string; route: string }>;
    };
    const checkRules = runJson.findings.filter((f) => f.route === 'check').map((f) => f.ruleId);
    expect(checkRules).toContain('layout/occlusion');
    expect(checkRules).toContain('layout/off-viewport');
    expect(checkRules).toContain('runtime/console-errors');
  });

  it('does not attach an orphaned snapshot for a screen that had no invalidated baseline', () => {
    const key = baselineKeyFor('/brand-new', 'desktop');
    const seedPng = join(root, 'seed.png');
    writeFileSync(seedPng, Buffer.from('png-seed'));

    // Write a snapshot on disk without keeping a manifest entry.
    const seedStore = BaselineStore.load(root, OLD_DIGEST);
    recordCapturedBaseline({
      root,
      store: seedStore,
      key,
      viewport: 'desktop',
      actualPath: seedPng,
      snapshot: snapshot(),
      wasInvalidated: false,
    });

    const freshStore = BaselineStore.load(root, NEW_DIGEST);
    const previousSnapshot = recordCapturedBaseline({
      root,
      store: freshStore,
      key,
      viewport: 'desktop',
      actualPath: seedPng,
      snapshot: snapshot(),
      wasInvalidated: false,
    });
    expect(previousSnapshot).toBeUndefined();
  });
});
