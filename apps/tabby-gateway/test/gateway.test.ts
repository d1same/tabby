import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createGatewayServer, type GatewayInstance } from '../src/server.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-gw-test-'));
}

async function startTestGateway(overrides: Parameters<typeof createGatewayServer>[0] = {}) {
  const dir = makeTempDir();
  const gw = createGatewayServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    vncPort: 59999,
    ...overrides,
  });
  await new Promise<void>((resolve) => gw.server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = gw.server.address() as AddressInfo;
  return { gw, dir, baseUrl: `http://127.0.0.1:${port}` };
}

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0] || '';
}

describe('Tabby Gateway API & Security', () => {
  let gw: GatewayInstance | null = null;
  let dir = '';

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes first-run setup, lock/PIN unlock, and guards VNC websocket', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    const health = await fetch(`${started.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.status, 'ok');

    const statusBefore = await fetch(`${started.baseUrl}/api/auth/status`).then((r) => r.json());
    assert.equal(statusBefore.needsSetup, true);
    assert.equal(statusBefore.authenticated, false);

    // Unauthenticated API & VNC upgrade must be rejected
    const unauthFiles = await fetch(`${started.baseUrl}/api/files`);
    assert.equal(unauthFiles.status, 401);

    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${started.baseUrl.replace('http', 'ws')}/vnc/ws`);
          ws.on('open', () => resolve());
          ws.on('error', (err) => reject(err));
        })
    );

    // Perform initial setup with password + PIN
    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'SuperSecretPassword123!', pin: '2468' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookie(setupRes);
    assert.ok(cookie.startsWith('tabby_session='));

    // Authenticated request works
    const filesRes = await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: cookie } });
    assert.equal(filesRes.status, 200);

    // Lock workspace
    const lockRes = await fetch(`${started.baseUrl}/api/auth/lock`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(lockRes.status, 200);
    const lockedCookie = extractCookie(lockRes);

    // Locked session cannot access files
    const blockedRes = await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: lockedCookie } });
    assert.equal(blockedRes.status, 401);

    // Wrong PIN fails
    const badUnlock = await fetch(`${started.baseUrl}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: lockedCookie },
      body: JSON.stringify({ secret: '0000' }),
    });
    assert.equal(badUnlock.status, 401);

    // Correct PIN unlocks
    const okUnlock = await fetch(`${started.baseUrl}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: lockedCookie },
      body: JSON.stringify({ secret: '2468' }),
    });
    assert.equal(okUnlock.status, 200);
    const unlockedCookie = extractCookie(okUnlock);
    const filesAfter = await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: unlockedCookie } });
    assert.equal(filesAfter.status, 200);
  });

  it('uploads, downloads, blocks path traversal, and serves password-protected expiring share links', async () => {
    const started = await startTestGateway({ authMode: 'pangolin' });
    gw = started.gw;
    dir = started.dir;

    const form = new FormData();
    form.append('files', new Blob(['hello tabby vault'], { type: 'text/plain' }), 'notes.txt');

    const uploadRes = await fetch(`${started.baseUrl}/api/files/upload?folder=Uploads`, {
      method: 'POST',
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.files.length, 1);
    assert.equal(uploadJson.files[0].path, 'Uploads/notes.txt');

    // Path traversal blocked
    const travRes = await fetch(`${started.baseUrl}/api/files/download?path=../../etc/passwd`);
    assert.equal(travRes.status, 400);

    // Download uploaded file
    const dlRes = await fetch(`${started.baseUrl}/api/files/download?path=Uploads/notes.txt`);
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'hello tabby vault');

    // Create password-protected 1-download share link
    const shareRes = await fetch(`${started.baseUrl}/api/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: 'Uploads/notes.txt',
        expiresInMinutes: 60,
        maxDownloads: 1,
        password: 'share-secret',
      }),
    });
    assert.equal(shareRes.status, 201);
    const { share } = await shareRes.json();
    assert.ok(share.token);
    assert.equal(share.hasPassword, true);

    // Wrong password rejected
    const badShareDl = await fetch(`${started.baseUrl}/api/public/share/${share.token}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badShareDl.status, 401);

    // Correct password downloads and consumes single-use limit
    const goodShareDl = await fetch(`${started.baseUrl}/api/public/share/${share.token}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'share-secret' }),
    });
    assert.equal(goodShareDl.status, 200);
    assert.equal(await goodShareDl.text(), 'hello tabby vault');

    // Second attempt is expired/exhausted
    const exhaustedDl = await fetch(`${started.baseUrl}/api/public/share/${share.token}`);
    assert.equal(exhaustedDl.status, 404);
  });

  it('serves portal HTML, vendored noVNC ES module, PWA manifest, and Pangolin identity headers', async () => {
    const started = await startTestGateway({ authMode: 'pangolin', trustProxy: true });
    gw = started.gw;
    dir = started.dir;

    const indexRes = await fetch(`${started.baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    assert.ok(html.includes('Tabby — Personal Workspace'));

    const novncRes = await fetch(`${started.baseUrl}/vendor/novnc/core/rfb.js`);
    assert.equal(novncRes.status, 200);
    const rfbSrc = await novncRes.text();
    assert.ok(rfbSrc.includes('class RFB'));

    const manifestRes = await fetch(`${started.baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.short_name, 'Tabby');

    const authRes = await fetch(`${started.baseUrl}/api/auth/status`, {
      headers: { 'Remote-User': 'owner@yourdomain.com' },
    });
    const authJson = await authRes.json();
    assert.equal(authJson.authenticated, true);
    assert.equal(authJson.pangolinUser, 'owner@yourdomain.com');
  });
});
