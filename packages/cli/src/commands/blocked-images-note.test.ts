import type { ScreenSnapshot } from '@bugpatrol/invariants';
import { describe, expect, it } from 'vitest';
import { blockedImagesNote } from './run.js';

const screen = (screenId: string, images: ScreenSnapshot['images']) => ({
  screenId,
  viewport: 'desktop',
  snapshot: { images } as ScreenSnapshot,
});
const img = (blockedByGate: boolean) => ({
  selector: 'img',
  naturalWidth: 0,
  naturalHeight: 0,
  complete: true,
  blockedByGate,
});

describe('blockedImagesNote', () => {
  it('names each screen whose images the gate blocked, with the count', () => {
    const note = blockedImagesNote([screen('/', [img(false)]), screen('/wow', [img(true), img(true), img(false)])]);
    expect(note).toContain('2 third-party image(s)');
    expect(note).toContain('/wow at desktop (2)');
    expect(note).not.toContain('/ at desktop');
  });

  it('says nothing when the gate blocked no image', () => {
    expect(blockedImagesNote([screen('/', [img(false)])])).toBeUndefined();
  });
});
