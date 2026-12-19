import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebDriver } from './web.js';

let servers: Server[] = [];
let driver: WebDriver | undefined;
let dirs: string[] = [];

const viewport = { width: 640, height: 400 };

/** A page whose title says whether the request carried the session cookie. */
function page(request: { headers: { cookie?: string } }): string {
  return `<title>${request.headers.cookie?.includes('session=abc') ? 'signed in' : 'signed out'}</title>`;
}

async function listen(app: Server, scheme: 'http' | 'https' = 'http', host = '127.0.0.1'): Promise<string> {
  servers.push(app);
  await new Promise<void>((done) => app.listen(0, host, done));
  return `${scheme}://${host}:${(app.address() as AddressInfo).port}/`;
}

afterEach(async () => {
  await driver?.close();
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((done) => s.close(done));
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  driver = undefined;
  servers = [];
  dirs = [];
});

describe('a session the browser starts with', () => {
  it('sends connect.cookies to the app', { timeout: 30_000 }, async () => {
    const url = await listen(createHttpServer((request, response) => response.end(page(request))));
    driver = new WebDriver({ url, viewport, cookies: { session: 'abc' } });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed in');
  });

  it('scopes connect.cookies to the origin, not the connect URL path', { timeout: 30_000 }, async () => {
    const url = await listen(
      createHttpServer((request, response) => {
        if (request.url === '/') return response.end(page(request));
        response.writeHead(302, { location: '/' }).end();
      }),
    );
    driver = new WebDriver({ url: `${url}deep/login`, viewport, cookies: { session: 'abc' } });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed in');
  });

  it('is signed out without them', { timeout: 30_000 }, async () => {
    const url = await listen(createHttpServer((request, response) => response.end(page(request))));
    driver = new WebDriver({ url, viewport });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed out');
  });

  it('starts from a storage state file', { timeout: 30_000 }, async () => {
    const url = await listen(createHttpServer((request, response) => response.end(page(request))));
    const dir = mkdtempSync(join(tmpdir(), 'bugpatrol-state-'));
    dirs.push(dir);
    const storageState = join(dir, 'state.json');
    writeFileSync(
      storageState,
      JSON.stringify({
        cookies: [
          {
            name: 'session',
            value: 'abc',
            domain: '127.0.0.1',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: false,
            sameSite: 'Lax',
          },
        ],
        origins: [],
      }),
    );
    driver = new WebDriver({ url, viewport, storageState });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed in');
  });
});

describe('a self-signed certificate', () => {
  function selfSigned(san?: string): { key: string; cert: string } {
    const dir = mkdtempSync(join(tmpdir(), 'bugpatrol-cert-'));
    dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        ...(san ? ['-addext', `subjectAltName=${san}`] : []),
      ],
      {
        stdio: 'ignore',
      },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  }

  it('stops the load unless connect.acceptSelfSignedCertificate is set', { timeout: 30_000 }, async () => {
    const url = await listen(
      createHttpsServer(selfSigned(), (_request, response) => response.end('<title>App</title>')),
      'https',
    );
    driver = new WebDriver({ url, viewport });
    await expect(driver.connect()).rejects.toThrow(/did not load/);
  });

  it('loads the app once it is set', { timeout: 30_000 }, async () => {
    const url = await listen(
      createHttpsServer(selfSigned(), (_request, response) => response.end('<title>App</title>')),
      'https',
    );
    driver = new WebDriver({ url, viewport, acceptSelfSignedCertificate: true });
    await driver.connect();
    expect((await driver.observe()).title).toBe('App');
  });

  it('still blocks a non-loopback resource with an untrusted certificate', { timeout: 30_000 }, async () => {
    const nonLoopback = Object.values(networkInterfaces())
      .flat()
      .find((iface) => iface && iface.family === 'IPv4' && !iface.internal)?.address;
    expect(nonLoopback).toBeDefined();
    let remoteServed = 0;
    const remoteUrl = await listen(
      createHttpsServer(selfSigned(`IP:${nonLoopback}`), (_request, response) => {
        remoteServed += 1;
        response.writeHead(200, { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' });
        response.end("document.title = 'injected';");
      }),
      'https',
      nonLoopback,
    );
    const url = await listen(
      createHttpsServer(selfSigned(), (_request, response) =>
        response.end(
          `<title>App</title><script src="${remoteUrl}remote.js"></script><script>const r = new XMLHttpRequest(); r.open('GET', ${JSON.stringify(`${remoteUrl}api`)}, false); try { r.send(); } catch {}</script>`,
        ),
      ),
      'https',
    );
    driver = new WebDriver({ url, viewport, acceptSelfSignedCertificate: true });
    await driver.connect();
    const obs = await driver.observe();
    expect(obs.title).toBe('App');
    expect(remoteServed).toBe(0);
    expect(obs.networkErrors?.some((entry) => entry.includes(`${remoteUrl}api`) && entry.includes('ERR_CERT'))).toBe(
      true,
    );
  });
});
