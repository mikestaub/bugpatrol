import { parseConfig } from '@bugpatrol/core';
import { describe, expect, it } from 'vitest';
import { blockedByGate, isFirstParty, openSession } from './browser.js';

describe('third-party blocking', () => {
  it('lets the app and inline data through and blocks a host that only starts with the same text', () => {
    expect(isFirstParty('https://app.test/icons/a.webp', 'https://app.test/')).toBe(true);
    expect(isFirstParty('data:image/png;base64,AA==', 'https://app.test/')).toBe(true);
    expect(isFirstParty('http://localhost:30000/x.png', 'http://localhost:3000/')).toBe(false);
    expect(isFirstParty('https://media.forgecdn.net/x.png', 'https://app.test/')).toBe(false);
  });

  it('records the third-party images it blocked, and nothing it let through', async () => {
    const config = parseConfig({ version: 1, run: { command: 'true', url: 'https://app.test/' } });
    const session = await openSession(config, { name: 'desktop', width: 800, height: 600, deviceScaleFactor: 1 });
    try {
      await session.context.route('https://app.test/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<!doctype html><img src="https://cdn.example/a.png">' }),
      );
      await session.page.goto('https://app.test/');
      await session.page.waitForFunction(() => document.images[0]?.complete);
      expect(blockedByGate(session.context, 'https://cdn.example/a.png')).toBe(true);
      expect(blockedByGate(session.context, 'https://app.test/')).toBe(false);
    } finally {
      await session.close();
    }
  }, 60_000);
});
