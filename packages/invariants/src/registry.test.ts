import { describe, expect, it } from 'vitest';
import { evaluateAll } from './registry.js';
import type { ScreenSnapshot } from './types.js';

function snapshot(overrides: Partial<ScreenSnapshot> = {}): ScreenSnapshot {
  return {
    screenId: 'screen-1',
    viewport: { name: 'desktop', width: 1440, height: 900 },
    url: 'http://localhost:3000/',
    elements: [],
    document: { scrollWidth: 1440, clientWidth: 1440, scrollHeight: 900, clientHeight: 900, hasStylesheets: true },
    images: [],
    consoleErrors: [],
    ...overrides,
  };
}

function el(selector: string, box: [number, number, number, number], extra: Record<string, unknown> = {}) {
  return {
    selector,
    box: { x: box[0], y: box[1], width: box[2], height: box[3] },
    visible: true,
    interactive: true,
    zIndex: 0,
    hitSelector: selector,
    ...extra,
  } as ScreenSnapshot['elements'][number];
}

describe('evaluateAll', () => {
  it('reports occlusion as critical and names what is covering the element', () => {
    const v = evaluateAll(snapshot({ elements: [el('#save', [10, 10, 100, 40], { hitSelector: '.sticky-footer' })] }));
    const occ = v.find((x) => x.ruleId === 'layout/occlusion');
    expect(occ?.severity).toBe('critical');
    expect(occ?.message).toContain('.sticky-footer');
  });

  it('flags a zero-size interactive element', () => {
    const v = evaluateAll(snapshot({ elements: [el('#ghost', [10, 10, 0, 0])] }));
    expect(v.some((x) => x.ruleId === 'layout/zero-size-interactive')).toBe(true);
  });

  it('does not treat nesting as an overlap bug', () => {
    const parent = el('#card', [0, 0, 200, 100], { hitSelector: '#card-link' });
    const child = el('#card-link', [10, 10, 100, 40], { hitSelector: '#card-link' });
    const v = evaluateAll(snapshot({ elements: [parent, child] }));
    expect(v.some((x) => x.ruleId === 'layout/overlap')).toBe(false);
  });

  it('does not treat links wrapping onto shared lines as overlapping', () => {
    // "a b" on line one, "b c" on line two: the bounding boxes cover each other, the text never does.
    const first = el('#first', [0, 0, 300, 40], {
      lineBoxes: [
        { x: 200, y: 0, width: 100, height: 20 },
        { x: 0, y: 20, width: 50, height: 20 },
      ],
    });
    const second = el('#second', [60, 20, 80, 20]);
    const v = evaluateAll(snapshot({ elements: [first, second] }));
    expect(v.some((x) => x.ruleId === 'layout/overlap')).toBe(false);
  });

  it('exempts a link in a sentence from the tap-target size, as WCAG 2.5.8 does', () => {
    const v = evaluateAll(
      snapshot({ elements: [el('#inline', [0, 0, 60, 15], { inText: true }), el('#button', [0, 40, 60, 15])] }),
    );
    expect(v.filter((x) => x.ruleId === 'usability/tap-target').map((x) => x.selector)).toEqual(['#button']);
  });

  it('does not report screen-reader-only text as clipped', () => {
    const hidden = el('.visually-hidden', [0, 0, 1, 1], { overflowHidden: true, scrollWidth: 180, clientWidth: 1 });
    const card = el('.card', [0, 10, 100, 20], { overflowHidden: true, scrollWidth: 160, clientWidth: 100 });
    const v = evaluateAll(snapshot({ elements: [hidden, card] }));
    expect(v.filter((x) => x.ruleId === 'layout/overflow').map((x) => x.selector)).toEqual(['.card']);
  });

  it('skips change-aware rules when there is no baseline', () => {
    // Otherwise the first run against any app produces an avalanche.
    const s = snapshot({ consoleErrors: ['TypeError: x is not a function'] });
    expect(evaluateAll(s).some((x) => x.ruleId === 'runtime/console-errors')).toBe(false);
  });

  it('reports only NEW console errors once a baseline exists', () => {
    const baseline = snapshot({ consoleErrors: ['old error'] });
    const current = snapshot({ consoleErrors: ['old error', 'new error'] });
    const v = evaluateAll(current, { baseline });
    const errors = v.filter((x) => x.ruleId === 'runtime/console-errors');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('new error');
  });

  it('only fires horizontal scroll when it is a regression', () => {
    const wide = { scrollWidth: 1600, clientWidth: 1440, scrollHeight: 900, clientHeight: 900, hasStylesheets: true };
    const alreadyWide = snapshot({ document: wide });
    expect(
      evaluateAll(alreadyWide, { baseline: alreadyWide }).some((x) => x.ruleId === 'layout/horizontal-scroll'),
    ).toBe(false);
    expect(
      evaluateAll(alreadyWide, { baseline: snapshot() }).some((x) => x.ruleId === 'layout/horizontal-scroll'),
    ).toBe(true);
  });

  it('does not report an image the gate blocked as broken', () => {
    const image = { selector: 'img', naturalWidth: 0, naturalHeight: 0, complete: true };
    const blocked = evaluateAll(snapshot({ images: [{ ...image, blockedByGate: true }] }));
    expect(blocked.some((x) => x.ruleId === 'rendering/broken-imagery')).toBe(false);
    const broken = evaluateAll(snapshot({ images: [image] }));
    expect(broken.some((x) => x.ruleId === 'rendering/broken-imagery')).toBe(true);
  });

  it('orders violations with the most severe first', () => {
    const v = evaluateAll(
      snapshot({
        elements: [el('#save', [10, 10, 100, 40], { hitSelector: '.overlay' }), el('#tiny', [500, 10, 10, 10])],
      }),
    );
    expect(v[0]!.severity).toBe('critical');
  });

  it('honours disabled rule ids from the Intent Ledger', () => {
    const v = evaluateAll(snapshot({ elements: [el('#tiny', [0, 0, 10, 10])] }), {
      disabled: ['usability/tap-target'],
    });
    expect(v.some((x) => x.ruleId === 'usability/tap-target')).toBe(false);
  });

  it('every violation message names a consequence rather than a number alone', () => {
    const v = evaluateAll(snapshot({ elements: [el('#save', [10, 10, 100, 40], { hitSelector: '.overlay' })] }));
    for (const violation of v) {
      expect(violation.message.length).toBeGreaterThan(30);
      expect(violation.message).toMatch(/[a-z]/);
    }
  });
});
