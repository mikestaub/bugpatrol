import { PROBE_SOURCE, type ScreenSnapshot } from '@bugpatrol/invariants';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

describe('links in a sentence', () => {
  it('exempts a link inside a sentence, however wrapped, and nothing standalone', async () => {
    const page = await browser.newPage();
    await page.setContent(
      '<div><p>Description</p><a id="solo" href="/n">Next</a></div>' +
        '<p>Read <span><a id="nested" href="/h">here</a></span> now</p>' +
        '<p><a id="first" href="/a">A</a> <a id="second" href="/b">B</a></p>',
    );
    const probe = (await page.evaluate(PROBE_SOURCE)) as Pick<ScreenSnapshot, 'elements'>;
    const inText = Object.fromEntries(probe.elements.filter((e) => e.interactive).map((e) => [e.selector, e.inText]));
    expect(inText).toEqual({ '#solo': false, '#nested': true, '#first': false, '#second': false });
    await page.close();
  });
});
