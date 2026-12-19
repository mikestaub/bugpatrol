import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STABILITY_SCRIPT } from './determinism.js';

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

describe('stability stylesheet', () => {
  it('stills a page whose Content-Security-Policy forbids inline styles', async () => {
    const context = await browser.newContext();
    await context.addInitScript(STABILITY_SCRIPT);
    await context.route('https://app.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        headers: { 'content-security-policy': "default-src 'none'; style-src 'self'" },
        body: '<!doctype html><p>Hello</p>',
      }),
    );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });

    await page.goto('https://app.test/');
    const styles = await page.evaluate(() => {
      const style = getComputedStyle(document.querySelector('p')!);
      return { transition: style.transitionDuration, caret: style.caretColor };
    });

    expect(styles).toEqual({ transition: '0s', caret: 'rgba(0, 0, 0, 0)' });
    expect(errors).toEqual([]);
    await context.close();
  });
});
