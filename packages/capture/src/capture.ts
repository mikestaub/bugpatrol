import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BugpatrolConfig, MaskConfig, ViewportConfig } from '@bugpatrol/core';
import { sha256 } from '@bugpatrol/core';
import { PROBE_SOURCE, type ScreenSnapshot } from '@bugpatrol/invariants';
import type { Page } from 'playwright';
import { assertNoFontFallback, blockedByGate } from './browser.js';
import { confirmContrastWithPixels } from './pixel-contrast.js';
import { waitForStableFrame } from './stability-gate.js';

export type CaptureRequest = {
  screenId: string;
  url: string;
  viewport: ViewportConfig;
  outPath: string;
  fullPage?: boolean;
};

export type CaptureOutput = {
  screenId: string;
  viewport: string;
  path: string;
  sha256: string;
  snapshot: ScreenSnapshot;
  /** Surfaced next to every diff so a hollow test is visible as one. */
  masks: Array<{ selector: string; x: number; y: number; width: number; height: number }>;
  stability: { frames: number; elapsedMs: number };
  missingFonts: string[];
};

export async function captureScreen(
  page: Page,
  config: BugpatrolConfig,
  request: CaptureRequest,
): Promise<CaptureOutput> {
  await page.goto(request.url, { waitUntil: 'load' });
  await loadLazyImages(page, config.determinism.stabilityGate.timeoutMs);

  const missingFonts = await assertNoFontFallback(page, config.determinism.failOnFontFallback);
  const stability = await waitForStableFrame(page, config.determinism.stabilityGate);

  const masks = await resolveMasks(page, config.mask, request.url);
  const consoleErrors = collectedErrors.get(page) ?? [];

  mkdirSync(dirname(request.outPath), { recursive: true });
  const buffer = await page.screenshot({
    path: request.outPath,
    fullPage: request.fullPage ?? true,
    animations: 'disabled',
    caret: 'hide',
    // Playwright paints over masked elements. Bugpatrol still records the geometry
    // so the masked fraction can be reported rather than silently applied.
    mask: masks.map((m) => page.locator(m.selector)),
  });

  const probe = (await page.evaluate(PROBE_SOURCE)) as Omit<
    ScreenSnapshot,
    'screenId' | 'viewport' | 'consoleErrors'
  > & {
    document: ScreenSnapshot['document'] & { scrollX?: number; scrollY?: number };
  };

  // Element boxes are viewport-relative; the full-page screenshot is in page
  // coordinates, so the scroll offset joins them.
  confirmContrastWithPixels(probe.elements, buffer, {
    deviceScaleFactor: request.viewport.deviceScaleFactor ?? 1,
    masks,
    scroll: { x: probe.document.scrollX ?? 0, y: probe.document.scrollY ?? 0 },
  });

  return {
    screenId: request.screenId,
    viewport: request.viewport.name,
    path: request.outPath,
    sha256: sha256(buffer),
    masks,
    stability: { frames: stability.frames, elapsedMs: stability.elapsedMs },
    missingFonts,
    snapshot: {
      ...probe,
      images: probe.images.map((img) => ({
        ...img,
        blockedByGate: img.src !== undefined && blockedByGate(page.context(), img.src),
      })),
      screenId: request.screenId,
      viewport: { name: request.viewport.name, width: request.viewport.width, height: request.viewport.height },
      consoleErrors,
    },
  };
}

/**
 * The screenshot is the whole page, but a lazy image only loads once it nears the viewport, so everything below the
 * fold would be captured, and reported, as a broken image. Loading them first captures the page a reader scrolls.
 */
async function loadLazyImages(page: Page, timeoutMs: number): Promise<void> {
  await page.evaluate((ms) => {
    const loaded = Promise.all(
      Array.from(document.querySelectorAll<HTMLImageElement>('img[loading="lazy"]'), (img) => {
        img.loading = 'eager';
        return img.decode().catch(() => undefined);
      }),
    );
    // An image still pending after this is captured, and reported, as the broken image it is.
    return Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, ms))]);
  }, timeoutMs);
}

async function resolveMasks(page: Page, masks: MaskConfig[], url: string) {
  const out: Array<{ selector: string; x: number; y: number; width: number; height: number }> = [];
  for (const mask of masks) {
    if (mask.screen && !url.includes(mask.screen)) continue;
    const boxes = await page
      .locator(mask.selector)
      .all()
      .catch(() => []);
    for (const locator of boxes) {
      const box = await locator.boundingBox().catch(() => null);
      if (box) out.push({ selector: mask.selector, ...box });
    }
  }
  return out;
}

const collectedErrors = new WeakMap<Page, string[]>();

/** Attach once per page. Console errors feed a tier-1 detector. */
export function watchConsole(page: Page): void {
  const errors: string[] = [];
  collectedErrors.set(page, errors);
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(`${error.name}: ${error.message}`));
}
