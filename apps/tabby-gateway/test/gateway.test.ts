import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { extractOtpCode } from '../src/notifications.js';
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

describe('Tabby Gateway — Security Audit & Regression Suite', () => {
  let gw: GatewayInstance | null = null;
  let dir = '';
  let dummyVnc: net.Server | null = null;

  afterEach(async () => {
    if (dummyVnc) {
      await new Promise<void>((resolve) => dummyVnc!.close(() => resolve()));
      dummyVnc = null;
    }
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces mandatory per-user login, admin roles, session revocation on logout/password-change/disable, and lock/PIN rotation', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    const health = await fetch(`${started.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.status, 'ok');
    assert.equal('authMode' in health, false, 'health endpoint must not leak authMode internals');

    const statusBefore = await fetch(`${started.baseUrl}/api/auth/status`).then((r) => r.json());
    assert.equal(statusBefore.needsSetup, true);
    assert.equal(statusBefore.authenticated, false);

    // Unauthenticated API & VNC upgrade rejected
    assert.equal((await fetch(`${started.baseUrl}/api/files`)).status, 401);

    // Setup admin account
    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'SuperSecretPassword123!', pin: '2468' }),
    });
    assert.equal(setupRes.status, 200);
    const setupJson = await setupRes.json();
    assert.equal(setupJson.status.authenticated, true, 'setup response must report authenticated: true immediately');
    assert.equal(setupJson.status.username, 'owner');
    const adminCookie = extractCookie(setupRes);
    assert.ok(adminCookie.startsWith('tabby_session='));

    // Admin creates a second standard user account
    const createUserRes = await fetch(`${started.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'guest1', password: 'GuestStrongPassword123!', role: 'user' }),
    });
    assert.equal(createUserRes.status, 201);
    const { user: guestUser } = await createUserRes.json();

    // Standard user logs in with their own credentials
    const guestLoginRes = await fetch(`${started.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'guest1', password: 'GuestStrongPassword123!' }),
    });
    assert.equal(guestLoginRes.status, 200);
    const guestLoginJson = await guestLoginRes.json();
    assert.equal(guestLoginJson.status.authenticated, true, 'login response must report authenticated: true on first attempt');
    assert.equal(guestLoginJson.status.username, 'guest1');
    const guestCookie = extractCookie(guestLoginRes);

    // Standard user can access files, but CANNOT manage users (403)
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: guestCookie } })).status, 200);
    assert.equal((await fetch(`${started.baseUrl}/api/users`, { headers: { Cookie: guestCookie } })).status, 403);

    // Admin disables guest1 -> existing guest1 cookie is immediately invalidated server-side!
    const disableRes = await fetch(`${started.baseUrl}/api/users/${guestUser.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ disabled: true }),
    });
    assert.equal(disableRes.status, 200);
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: guestCookie } })).status, 401);

    // Lock admin session server-side -> SAME cookie is now blocked until unlocked!
    const lockRes = await fetch(`${started.baseUrl}/api/auth/lock`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(lockRes.status, 200);
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: adminCookie } })).status, 401);

    // Wrong PIN fails, correct PIN unlocks and rotates session cookie
    assert.equal(
      (
        await fetch(`${started.baseUrl}/api/auth/unlock`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ secret: '0000' }),
        })
      ).status,
      401
    );

    const unlockRes = await fetch(`${started.baseUrl}/api/auth/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ secret: '2468' }),
    });
    assert.equal(unlockRes.status, 200);
    const rotatedCookie = extractCookie(unlockRes);
    assert.notEqual(rotatedCookie, adminCookie, 'unlock must rotate session identifier');
    // Old pre-rotation cookie is dead
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: adminCookie } })).status, 401);
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: rotatedCookie } })).status, 200);

    // Password change revokes prior sessions immediately and issues rotated cookie
    const pwChangeRes = await fetch(`${started.baseUrl}/api/auth/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: rotatedCookie },
      body: JSON.stringify({
        currentPassword: 'SuperSecretPassword123!',
        newPassword: 'EvenNewerStrongPassword456!',
      }),
    });
    assert.equal(pwChangeRes.status, 200);
    const postPwCookie = extractCookie(pwChangeRes);
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: rotatedCookie } })).status, 401);
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: postPwCookie } })).status, 200);

    // Logout revokes cookie server-side (replaying same cookie fails)
    await fetch(`${started.baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: postPwCookie } });
    assert.equal((await fetch(`${started.baseUrl}/api/files`, { headers: { Cookie: postPwCookie } })).status, 401);
  });

  it('blocks CSRF, CSWSH cross-origin WebSockets, and immediately closes live VNC WebSocket on lock', async () => {
    // Spin up a dummy TCP server acting as internal Xtigervnc
    dummyVnc = net.createServer((sock) => {
      sock.write('RFB 003.008\n');
    });
    await new Promise<void>((resolve) => dummyVnc!.listen(0, '127.0.0.1', () => resolve()));
    const vncPort = (dummyVnc.address() as AddressInfo).port;

    const started = await startTestGateway({ authMode: 'hybrid', vncPort });
    gw = started.gw;
    dir = started.dir;

    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'SuperSecretPassword123!' }),
    });
    const cookie = extractCookie(setupRes);

    // CSRF: cross-site Sec-Fetch-Site or mismatched Origin must return 403
    const csrfRes = await fetch(`${started.baseUrl}/api/auth/lock`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://evil.attacker.example' },
    });
    assert.equal(csrfRes.status, 403);

    const fetchSiteRes = await fetch(`${started.baseUrl}/api/auth/lock`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(fetchSiteRes.status, 403);

    // CSWSH: cross-origin WebSocket upgrade must be rejected
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${started.baseUrl.replace('http', 'ws')}/vnc/ws`, ['binary'], {
            headers: { Cookie: cookie, Origin: 'https://evil.attacker.example' },
          });
          ws.on('open', () => resolve());
          ws.on('error', (err) => reject(err));
        })
    );

    // Valid same-origin WebSocket connects and receives RFB handshake, then closes when session locks!
    const wsCloseCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${started.baseUrl.replace('http', 'ws')}/vnc/ws`, ['binary'], {
        headers: { Cookie: cookie, Origin: started.baseUrl },
      });
      ws.on('error', reject);
      ws.once('message', async () => {
        // Lock session -> gateway must tear down live VNC WebSocket immediately
        await fetch(`${started.baseUrl}/api/auth/lock`, { method: 'POST', headers: { Cookie: cookie } });
      });
      ws.once('close', (code) => resolve(code));
    });
    assert.equal(wsCloseCode, 4001);
  });

  it('blocks path traversal & symlink escapes, enforces POST-only share passwords, and fails closed in pangolin mode', async () => {
    const started = await startTestGateway({ authMode: 'pangolin', trustProxy: true });
    gw = started.gw;
    dir = started.dir;

    // Fail-closed: pangolin mode WITHOUT identity header MUST reject with 401
    assert.equal((await fetch(`${started.baseUrl}/api/files`)).status, 401);

    const authHeaders = { 'Remote-User': 'owner@yourdomain.com' };

    // Upload file with valid Pangolin header
    const form = new FormData();
    form.append('files', new Blob(['hello tabby vault'], { type: 'text/plain' }), 'notes.txt');
    const uploadRes = await fetch(`${started.baseUrl}/api/files/upload?folder=Uploads`, {
      method: 'POST',
      headers: authHeaders,
      body: form,
    });
    assert.equal(uploadRes.status, 201);

    // Path traversal blocked
    assert.equal(
      (await fetch(`${started.baseUrl}/api/files/download?path=../../etc/passwd`, { headers: authHeaders })).status,
      400
    );

    // Symlink escape inside Uploads/ pointing outside shared-files MUST be blocked!
    const secretOutside = path.join(dir, 'config', 'auth.json');
    const symlinkPath = path.join(dir, 'shared-files', 'Uploads', 'leak-link.json');
    fs.symlinkSync(secretOutside, symlinkPath);
    const symlinkDl = await fetch(`${started.baseUrl}/api/files/download?path=Uploads/leak-link.json`, {
      headers: authHeaders,
    });
    assert.equal(symlinkDl.status, 400);

    // Symlink must also be excluded from directory listing
    const listJson = await fetch(`${started.baseUrl}/api/files`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(listJson.files.some((f: { name: string }) => f.name === 'leak-link.json'), false);

    // Create password-protected 1-download share link
    const shareRes = await fetch(`${started.baseUrl}/api/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        filePath: 'Uploads/notes.txt',
        expiresInMinutes: 60,
        maxDownloads: 1,
        password: 'share-secret',
      }),
    });
    assert.equal(shareRes.status, 201);
    const { share } = await shareRes.json();

    // Query-string GET password attempt must be rejected (405) so secrets never hit access logs
    const getPwRes = await fetch(
      `${started.baseUrl}/api/public/share/${share.token}/download?password=share-secret`
    );
    assert.equal(getPwRes.status, 405);

    // Wrong POST password rejected
    const badShareDl = await fetch(`${started.baseUrl}/api/public/share/${share.token}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badShareDl.status, 401);

    // Correct POST password succeeds and consumes single-use limit
    const goodShareDl = await fetch(`${started.baseUrl}/api/public/share/${share.token}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'share-secret' }),
    });
    assert.equal(goodShareDl.status, 200);
    assert.equal(await goodShareDl.text(), 'hello tabby vault');

    // Second attempt is exhausted
    assert.equal((await fetch(`${started.baseUrl}/api/public/share/${share.token}`)).status, 404);
  });

  it('serves strict CSP headers (frame-src/manifest-src), share.js, PWA manifest, and valid portal DOM IDs', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    const indexRes = await fetch(`${started.baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const csp = indexRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("frame-src 'self'"));
    assert.ok(csp.includes("manifest-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline'));
    assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');

    const shareJsRes = await fetch(`${started.baseUrl}/share.js`);
    assert.equal(shareJsRes.status, 200);

    const manifestRes = await fetch(`${started.baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as { short_name: string; icons: Array<{ sizes: string; type: string }> };
    assert.equal(manifestJson.short_name, 'Tabby');
    assert.ok(manifestJson.icons.some((i) => i.sizes === '192x192' && i.type === 'image/png'));
    assert.ok(manifestJson.icons.some((i) => i.sizes === '512x512' && i.type === 'image/png'));

    const swRes = await fetch(`${started.baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    const icon192 = Buffer.from(await (await fetch(`${started.baseUrl}/icons/tabby-192.png`)).arrayBuffer());
    assert.deepEqual([...icon192.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'tabby-192.png must be a valid PNG');
    const icon512 = Buffer.from(await (await fetch(`${started.baseUrl}/icons/tabby-512.png`)).arrayBuffer());
    assert.deepEqual([...icon512.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'tabby-512.png must be a valid PNG');

    // Integrity check: every $('id') referenced in app.js MUST exist in index.html
    const appJsRes = await fetch(`${started.baseUrl}/app.js`);
    assert.equal(appJsRes.status, 200);
    const appJsSrc = await appJsRes.text();
    const indexHtml = await (await fetch(`${started.baseUrl}/`)).text();
    assert.ok(indexHtml.includes('id="stream-frame"'));
    assert.ok(indexHtml.includes('autoplay'), 'stream iframe must allow autoplay');
    assert.ok(indexHtml.includes('speaker-selection'), 'stream iframe must allow speaker-selection');
    assert.ok(indexHtml.includes('keyboard-lock'), 'stream iframe must allow keyboard-lock for RDP fullscreen');
    const referencedIds = [...new Set([...appJsSrc.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
    const missingIds = referencedIds.filter((id) => !indexHtml.includes(`id="${id}"`));
    assert.deepEqual(missingIds, [], `app.js references missing HTML element IDs: ${missingIds.join(', ')}`);
  });

  it('guards Selkies /stream/* HTTP & WebSocket proxy with auth, CSWSH/CSRF Origin checks, POST body forwarding, loopback Origin normalization, AudioWorklet CSP, and lock teardown', async () => {
    let seenCookieHeader: string | undefined;
    let seenWsOrigin: string | undefined;
    let seenPostBody = '';

    const dummySelkies = http.createServer((req, res) => {
      seenCookieHeader = req.headers.cookie;
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => {
          seenPostBody = Buffer.concat(chunks).toString('utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, echoed: seenPostBody }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Selkies OK</body></html>');
    });
    const dummyWss = new WebSocketServer({ server: dummySelkies });
    dummyWss.on('connection', (ws, req) => {
      seenWsOrigin = req.headers.origin;
      ws.send('selkies-ready');
    });

    await new Promise<void>((resolve) => dummySelkies.listen(0, '127.0.0.1', () => resolve()));
    const selkiesPort = (dummySelkies.address() as AddressInfo).port;

    try {
      const started = await startTestGateway({ authMode: 'hybrid', selkiesPort });
      gw = started.gw;
      dir = started.dir;

      // Unauthenticated HTTP /stream/ rejected
      assert.equal((await fetch(`${started.baseUrl}/stream/`)).status, 401);

      const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'SuperSecretPassword123!' }),
      });
      const cookie = extractCookie(setupRes);

      // Authenticated HTTP /stream/ proxied with SAMEORIGIN framing, AudioWorklet data: CSP, and stripped Cookie
      const streamRes = await fetch(`${started.baseUrl}/stream/`, { headers: { Cookie: cookie } });
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers.get('x-frame-options'), 'SAMEORIGIN');
      const streamCsp = streamRes.headers.get('content-security-policy') || '';
      assert.ok(streamCsp.includes("frame-ancestors 'self'"));
      assert.match(streamCsp, /script-src[^;]*\bdata:/, 'STREAM_CSP script-src must allow data: for Selkies AudioWorklet.addModule');
      assert.match(streamCsp, /worker-src[^;]*\bdata:/, 'STREAM_CSP worker-src must allow data: for Selkies audio worker fallback');
      assert.match(streamCsp, /media-src[^;]*\bdata:/, 'STREAM_CSP media-src must allow data:');
      assert.equal(seenCookieHeader, undefined, 'Tabby session cookie must never leak to internal Selkies');
      assert.ok((await streamRes.text()).includes('Selkies OK'));

      // Cross-origin CSRF POST to /stream/api/switch MUST be rejected (403)
      const csrfSwitchRes = await fetch(`${started.baseUrl}/stream/api/switch`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: 'https://evil.attacker.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'webrtc' }),
      });
      assert.equal(csrfSwitchRes.status, 403);

      // Same-origin authenticated POST to /stream/api/switch MUST forward JSON body intact (not consumed by express.json)
      const switchRes = await fetch(`${started.baseUrl}/stream/api/switch`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: started.baseUrl,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'webrtc' }),
      });
      assert.equal(switchRes.status, 200);
      assert.equal(seenPostBody, '{"mode":"webrtc"}');

      // CSWSH: cross-origin WebSocket upgrade on /stream/websockets MUST be rejected
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`${started.baseUrl.replace('http', 'ws')}/stream/websockets`, {
              headers: { Cookie: cookie, Origin: 'https://evil.attacker.example' },
            });
            ws.on('open', () => resolve());
            ws.on('error', (err) => reject(err));
          })
      );

      // Valid same-origin WebSocket connects, receives data with loopback-normalized Origin, and drops on lock
      const received = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`${started.baseUrl.replace('http', 'ws')}/stream/websockets`, {
          headers: { Cookie: cookie, Origin: started.baseUrl },
        });
        let msg = '';
        ws.on('error', reject);
        ws.once('message', async (data) => {
          msg = data.toString();
          await fetch(`${started.baseUrl}/api/auth/lock`, { method: 'POST', headers: { Cookie: cookie } });
        });
        ws.once('close', () => resolve(msg));
      });
      assert.equal(received, 'selkies-ready');
      assert.equal(seenWsOrigin, `http://127.0.0.1:${selkiesPort}`);
    } finally {
      await new Promise<void>((resolve) => dummyWss.close(() => resolve()));
      await new Promise<void>((resolve) => dummySelkies.close(() => resolve()));
    }
  });

  it('guards /api/clipboard endpoints with auth, PNG magic-byte validation, and File Vault containment', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    // Unauthenticated clipboard access blocked
    assert.equal((await fetch(`${started.baseUrl}/api/clipboard`)).status, 401);

    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'SuperSecretPassword123!' }),
    });
    const cookie = extractCookie(setupRes);

    // Invalid PNG magic bytes rejected
    const badPng = await fetch(`${started.baseUrl}/api/clipboard/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Cookie: cookie },
      body: Buffer.from('not-a-real-png-file'),
    });
    assert.equal(badPng.status, 400);

    // Path traversal in /api/clipboard/files rejected
    const badFileUri = await fetch(`${started.baseUrl}/api/clipboard/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ paths: ['../../etc/passwd'] }),
    });
    assert.equal(badFileUri.status, 400);
  });

  it('extracts MFA/OTP codes accurately and restricts /api/notifications/emit to internal loopback token', async () => {
    assert.equal(extractOtpCode('Google', 'Your Google verification code is G-482910'), '482910');
    assert.equal(extractOtpCode('Bank Alert', 'Your one-time passcode is 839-201'), '839201');
    assert.equal(extractOtpCode('Discord', 'Use 774219 to sign in'), '774219');
    assert.equal(extractOtpCode('Alex', 'See you in 2026, total is $1234'), null);

    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    // External caller without internal token MUST be rejected (403)
    const spoofRes = await fetch(`${started.baseUrl}/api/notifications/emit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceName: 'Android SMS', title: 'Bank', body: 'Your code is 123456' }),
    });
    assert.equal(spoofRes.status, 403);

    // Internal tabby-core emit succeeds and extracts OTP
    const internalToken = started.gw.auth.getInternalToken();
    const emitRes = await fetch(`${started.baseUrl}/api/notifications/emit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tabby-internal-token': internalToken },
      body: JSON.stringify({
        serviceId: 'svc-google-messages',
        serviceName: 'Android SMS',
        title: 'Chase Bank',
        body: 'Your security code is 654321. Do not share.',
      }),
    });
    assert.equal(emitRes.status, 201);
    const emitJson = await emitRes.json();
    assert.equal(emitJson.hasOtp, true);

    // Unauthenticated user cannot read recent notifications/MFA codes
    assert.equal((await fetch(`${started.baseUrl}/api/notifications/recent`)).status, 401);

    // Authenticated user receives recent notification with extracted MFA code
    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'SuperSecretPassword123!' }),
    });
    const cookie = extractCookie(setupRes);
    const recentRes = await fetch(`${started.baseUrl}/api/notifications/recent`, {
      headers: { Cookie: cookie },
    });
    assert.equal(recentRes.status, 200);
    const recentJson = await recentRes.json();
    assert.equal(recentJson.notifications.length, 1);
    assert.equal(recentJson.notifications[0].otpCode, '654321');
  });

  it('bridges remote file chooser requests to the local browser via SSE and guards internal endpoints', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    // External caller cannot trigger file picker or download-ready without internal token
    assert.equal(
      (
        await fetch(`${started.baseUrl}/api/file-picker/request`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serviceName: 'WhatsApp' }),
        })
      ).status,
      403
    );

    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'SuperSecretPassword123!' }),
    });
    const cookie = extractCookie(setupRes);
    const internalToken = started.gw.auth.getInternalToken();

    // Open authenticated /api/files/events SSE stream (simulating the user's browser)
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${started.baseUrl}/api/files/events`, {
      headers: { Cookie: cookie },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Trigger remote file picker request from internal tabby-core
    const pickerPromise = fetch(`${started.baseUrl}/api/file-picker/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tabby-internal-token': internalToken },
      body: JSON.stringify({
        serviceId: 'svc-whatsapp',
        serviceName: 'WhatsApp',
        multiple: true,
        accept: 'image/*',
      }),
    });

    // Read SSE until we get the file-picker event
    let sseBuf = '';
    let pickerEvent: { requestId: string; serviceName: string; multiple: boolean; accept: string } | null = null;
    while (!pickerEvent) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const match = sseBuf.match(/event: file-picker\ndata: (.+)\n/);
      if (match) {
        pickerEvent = JSON.parse(match[1]);
      }
    }
    assert.ok(pickerEvent?.requestId);
    assert.equal(pickerEvent.serviceName, 'WhatsApp');
    assert.equal(pickerEvent.multiple, true);
    assert.equal(pickerEvent.accept, 'image/*');

    // Path traversal attempt on /resolve MUST be rejected (400)
    const badResolve = await fetch(`${started.baseUrl}/api/file-picker/${pickerEvent.requestId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ paths: ['../../etc/passwd'] }),
    });
    assert.equal(badResolve.status, 400);

    // Upload a real file from the user's computer & resolve the pending picker
    const form = new FormData();
    form.append('files', new Blob(['fake-image-bytes'], { type: 'image/png' }), 'vacation.png');
    const uploadRes = await fetch(`${started.baseUrl}/api/files/upload?folder=Uploads`, {
      method: 'POST',
      headers: { Cookie: cookie },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const { files: uploaded } = await uploadRes.json();
    assert.equal(uploaded.length, 1);

    const resolveRes = await fetch(`${started.baseUrl}/api/file-picker/${pickerEvent.requestId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ paths: [uploaded[0].path] }),
    });
    assert.equal(resolveRes.status, 200);

    // tabby-core's pending request resolves immediately with the uploaded file path!
    const pickerResult = await (await pickerPromise).json();
    assert.equal(pickerResult.cancelled, false);
    assert.deepEqual(pickerResult.paths, [uploaded[0].path]);

    sseAbort.abort();
  });

  it('syncs workspace layout via least-privilege revocable sync token, validates URLs/icons, and revokes on password change', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'd1same', password: 'StrongPassword123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookie(setupRes);

    // Unauthenticated workspace read must fail (401)
    const unauthGet = await fetch(`${started.baseUrl}/api/workspace`);
    assert.equal(unauthGet.status, 401);

    // Bad password pair must fail (401)
    const badPair = await fetch(`${started.baseUrl}/api/workspace/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'd1same', password: 'WrongPassword!' }),
    });
    assert.equal(badPair.status, 401);

    // Valid pair returns scoped tabby_sync_ token
    const pairRes = await fetch(`${started.baseUrl}/api/workspace/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'd1same', password: 'StrongPassword123!', deviceName: 'Windows-PC' }),
    });
    assert.equal(pairRes.status, 200);
    const pairData = (await pairRes.json()) as { ok: boolean; token: string; username: string };
    assert.equal(pairData.ok, true);
    assert.ok(pairData.token.startsWith('tabby_sync_'));

    // Least-privilege check: sync token MUST NOT access /api/files or /api/users
    const filesDenied = await fetch(`${started.baseUrl}/api/files`, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    assert.equal(filesDenied.status, 401);
    const usersDenied = await fetch(`${started.baseUrl}/api/users`, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    assert.equal(usersDenied.status, 403);

    // Reject dangerous javascript: URLs and SVG scripts in customIconUrl
    const xssSvg = `data:image/svg+xml;base64,${Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')}`;
    const badUrlPut = await fetch(`${started.baseUrl}/api/workspace`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pairData.token}`,
        Origin: started.baseUrl,
      },
      body: JSON.stringify({
        workspace: {
          version: 1,
          workspaces: [{ id: 'all', name: 'All', icon: 'grid', order: 0 }],
          services: [
            {
              id: 'svc-evil',
              presetId: 'custom',
              name: 'Evil',
              url: 'javascript:alert(1)',
              category: 'custom',
              workspaceIds: ['all'],
              accentColor: '#38BDF8',
              iconKey: 'globe',
              sessionPartition: 'persist:service-evil',
              muted: false,
              notificationsEnabled: true,
              pinned: true,
              zoomFactor: 1,
              order: 0,
              createdAt: new Date().toISOString(),
            },
          ],
          activeWorkspaceId: 'all',
          activeServiceId: 'svc-evil',
          sidebarCollapsed: true,
          dndEnabled: false,
          theme: 'dark',
        },
      }),
    });
    assert.equal(badUrlPut.status, 400);

    const badIconPut = await fetch(`${started.baseUrl}/api/workspace`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pairData.token}`,
        Origin: started.baseUrl,
      },
      body: JSON.stringify({
        workspace: {
          version: 1,
          workspaces: [{ id: 'all', name: 'All', icon: 'grid', order: 0 }],
          services: [
            {
              id: 'svc-site',
              presetId: 'custom',
              name: 'Site',
              url: 'https://example.com',
              category: 'custom',
              workspaceIds: ['all'],
              accentColor: '#38BDF8',
              iconKey: 'globe',
              customIconUrl: xssSvg,
              sessionPartition: 'persist:service-site',
              muted: false,
              notificationsEnabled: true,
              pinned: true,
              zoomFactor: 1,
              order: 0,
              createdAt: new Date().toISOString(),
            },
          ],
          activeWorkspaceId: 'all',
          activeServiceId: 'svc-site',
          sidebarCollapsed: true,
          dndEnabled: false,
          theme: 'dark',
        },
      }),
    });
    assert.equal(badIconPut.status, 400);

    // Valid workspace with PNG icon, custom tenant partition, and badgeTag syncs and persists cleanly
    const validPng = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`;
    const validPut = await fetch(`${started.baseUrl}/api/workspace`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pairData.token}`,
        Origin: started.baseUrl,
      },
      body: JSON.stringify({
        workspace: {
          version: 1,
          workspaces: [
            { id: 'all', name: 'All', icon: 'grid', order: 0 },
            { id: 'ws-clients', name: 'Clients', icon: 'folder', order: 1 },
          ],
          stacks: [{ id: 'stack-mail', name: 'Mail', iconKey: 'mail', accentColor: '#38BDF8', order: 0 }],
          services: [
            {
              id: 'svc-unraid',
              presetId: 'custom',
              name: 'Unraid',
              url: 'http://192.168.1.50',
              category: 'home-tools',
              workspaceIds: ['all'],
              accentColor: '#F59E0B',
              iconKey: 'globe',
              customIconUrl: validPng,
              sessionPartition: 'persist:service-unraid',
              muted: false,
              notificationsEnabled: true,
              pinned: true,
              zoomFactor: 1,
              order: 0,
              createdAt: new Date().toISOString(),
            },
            {
              id: 'svc-m365-acme',
              presetId: 'microsoft-365',
              name: 'Acme O365',
              url: 'https://outlook.office.com/mail/',
              category: 'mail-calendar',
              workspaceIds: ['all', 'ws-clients'],
              accentColor: '#38BDF8',
              badgeTag: ' ac! ',
              stackId: ' Stack-Mail! ',
              iconKey: 'microsoft-365',
              sessionPartition: 'persist:group-tenant-acme',
              muted: false,
              notificationsEnabled: true,
              pinned: true,
              zoomFactor: 1,
              order: 1,
              createdAt: new Date().toISOString(),
            },
          ],
          activeWorkspaceId: 'all',
          activeServiceId: 'svc-unraid',
          sidebarCollapsed: true,
          dndEnabled: false,
          theme: 'dark',
        },
      }),
    });
    assert.equal(validPut.status, 200);

    const getRes = await fetch(`${started.baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    assert.equal(getRes.status, 200);
    const synced = (await getRes.json()) as {
      workspace: {
        workspaces: Array<{ id: string; name: string }>;
        stacks?: Array<{ id: string; name: string }>;
        services: Array<{ name: string; customIconUrl?: string; badgeTag?: string; stackId?: string; sessionPartition: string }>;
      };
    };
    assert.equal(synced.workspace.services[0].name, 'Unraid');
    assert.equal(synced.workspace.services[0].customIconUrl, validPng);
    assert.equal(synced.workspace.services[1].badgeTag, 'AC');
    assert.equal(synced.workspace.services[1].stackId, 'stack-mail');
    assert.equal(synced.workspace.services[1].sessionPartition, 'persist:group-tenant-acme');
    assert.equal(synced.workspace.stacks?.some((st) => st.id === 'stack-mail'), true);
    assert.equal(synced.workspace.workspaces.some((w) => w.id === 'ws-clients'), true);

    // Changing user password MUST immediately revoke the sync token
    const pwRes = await fetch(`${started.baseUrl}/api/auth/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({ currentPassword: 'StrongPassword123!', newPassword: 'BrandNewPassword456!' }),
    });
    assert.equal(pwRes.status, 200);

    const revokedGet = await fetch(`${started.baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    assert.equal(revokedGet.status, 401);
  });

  it('survives malformed percent-encoded Cookie headers, enforces trustProxy=false boundaries, and rejects oversized passwords', async () => {
    const started = await startTestGateway({ authMode: 'pangolin', trustProxy: false });
    gw = started.gw;
    dir = started.dir;

    // trustProxy=false MUST ignore spoofed Remote-User header even in pangolin mode
    const spoofedPangolin = await fetch(`${started.baseUrl}/api/files`, {
      headers: { 'Remote-User': 'spoofed-admin' },
    });
    assert.equal(spoofedPangolin.status, 401);

    // Malformed percent-encoded Cookie on HTTP & WebSocket upgrade MUST NOT crash server
    const malformedHttp = await fetch(`${started.baseUrl}/api/files`, {
      headers: { Cookie: 'tabby_session=%E0%A4%A' },
    });
    assert.equal(malformedHttp.status, 401);

    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${started.baseUrl.replace('http', 'ws')}/vnc/ws`, ['binary'], {
            headers: { Cookie: 'tabby_session=%E0%A4%A', Origin: started.baseUrl },
          });
          ws.on('open', () => resolve());
          ws.on('error', (err) => reject(err));
        })
    );

    // Server is still alive and responsive after malformed cookie upgrade attempt
    assert.equal((await fetch(`${started.baseUrl}/api/health`)).status, 200);

    // Restart in hybrid mode with trustProxy=false to verify X-Forwarded-Host spoofing & password length caps
    await gw.close();
    gw = null;
    fs.rmSync(dir, { recursive: true, force: true });

    const hybrid = await startTestGateway({ authMode: 'hybrid', trustProxy: false });
    gw = hybrid.gw;
    dir = hybrid.dir;

    // Oversized password (> 256 chars) MUST be rejected before scrypt DoS
    const hugePwSetup = await fetch(`${hybrid.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: hybrid.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'A'.repeat(300) }),
    });
    assert.equal(hugePwSetup.status, 400);

    const setupRes = await fetch(`${hybrid.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: hybrid.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookie(setupRes);

    // Spoofed X-Forwarded-Host MUST NOT bypass CSRF origin check when trustProxy=false
    const spoofedOriginRes = await fetch(`${hybrid.baseUrl}/api/auth/lock`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://evil.attacker.example',
        'X-Forwarded-Host': 'evil.attacker.example',
      },
    });
    assert.equal(spoofedOriginRes.status, 403);
  });

  it('closes /api/files/events SSE stream on lock, handles invalid & concurrent uploads safely, syncs shares across rename/delete, and blocks bad workspace partitions', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookie(setupRes);

    // Invalid Content-Type on upload returns 400 JSON instead of crashing
    const badUpload = await fetch(`${started.baseUrl}/api/files/upload`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ not: 'multipart' }),
    });
    assert.equal(badUpload.status, 400);

    // Concurrent uploads with the same filename MUST allocate unique non-colliding paths
    const makeForm = (content: string) => {
      const f = new FormData();
      f.append('files', new Blob([content], { type: 'text/plain' }), 'duplicate.txt');
      return f;
    };
    const [up1, up2] = await Promise.all([
      fetch(`${started.baseUrl}/api/files/upload?folder=Uploads`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: started.baseUrl },
        body: makeForm('payload-one'),
      }),
      fetch(`${started.baseUrl}/api/files/upload?folder=Uploads`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: started.baseUrl },
        body: makeForm('payload-two'),
      }),
    ]);
    assert.equal(up1.status, 201);
    assert.equal(up2.status, 201);
    const j1 = (await up1.json()) as { files: Array<{ path: string; name: string }> };
    const j2 = (await up2.json()) as { files: Array<{ path: string; name: string }> };
    assert.notEqual(j1.files[0].path, j2.files[0].path, 'Concurrent same-name uploads must receive distinct file paths');
    const texts = new Set([
      await (await fetch(`${started.baseUrl}/api/files/download?path=${encodeURIComponent(j1.files[0].path)}`, { headers: { Cookie: cookie } })).text(),
      await (await fetch(`${started.baseUrl}/api/files/download?path=${encodeURIComponent(j2.files[0].path)}`, { headers: { Cookie: cookie } })).text(),
    ]);
    assert.deepEqual(texts, new Set(['payload-one', 'payload-two']));

    // Create a share link, rename the file, verify share seamlessly serves renamed file, then delete via non-canonical path
    const shareRes = await fetch(`${started.baseUrl}/api/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({ filePath: j1.files[0].path }),
    });
    assert.equal(shareRes.status, 201);
    const { share } = (await shareRes.json()) as { share: { token: string } };

    const renameRes = await fetch(`${started.baseUrl}/api/files/rename`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({ path: j1.files[0].path, newName: 'renamed-note.txt' }),
    });
    assert.equal(renameRes.status, 200);

    const shareMetaRes = await fetch(`${started.baseUrl}/api/public/share/${share.token}`);
    assert.equal(shareMetaRes.status, 200);
    const shareMeta = (await shareMetaRes.json()) as { fileName: string };
    assert.equal(shareMeta.fileName, 'renamed-note.txt');

    // Deleting with leading slash (non-canonical path) MUST still revoke the share link
    const delRes = await fetch(`${started.baseUrl}/api/files?path=${encodeURIComponent('/Uploads/renamed-note.txt')}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, Origin: started.baseUrl },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await fetch(`${started.baseUrl}/api/public/share/${share.token}`)).status, 404);

    // PUT /api/workspace rejects path-traversal sessionPartition and foreignObject SVG icons
    const foreignObjSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>').toString('base64')}`;
    const baseService = {
      id: 'svc-1',
      presetId: 'custom',
      name: 'App',
      url: 'https://example.com',
      category: 'custom',
      workspaceIds: ['all'],
      accentColor: '#38BDF8',
      iconKey: 'globe',
      sessionPartition: 'persist:service-1',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 0,
      createdAt: new Date().toISOString(),
    };
    const badPartitionPut = await fetch(`${started.baseUrl}/api/workspace`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({
        workspace: {
          version: 1,
          workspaces: [{ id: 'all', name: 'All', icon: 'grid', order: 0 }],
          services: [{ ...baseService, sessionPartition: 'persist:../evil' }],
          activeWorkspaceId: 'all',
          activeServiceId: 'svc-1',
          sidebarCollapsed: true,
          dndEnabled: false,
          theme: 'dark',
        },
      }),
    });
    assert.equal(badPartitionPut.status, 400);

    const badSvgPut = await fetch(`${started.baseUrl}/api/workspace`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({
        workspace: {
          version: 1,
          workspaces: [{ id: 'all', name: 'All', icon: 'grid', order: 0 }],
          services: [{ ...baseService, customIconUrl: foreignObjSvg }],
          activeWorkspaceId: 'all',
          activeServiceId: 'svc-1',
          sidebarCollapsed: true,
          dndEnabled: false,
          theme: 'dark',
        },
      }),
    });
    assert.equal(badSvgPut.status, 400);

    // /api/files/events SSE stream MUST close immediately when the session is locked
    const sseRes = await fetch(`${started.baseUrl}/api/files/events`, {
      headers: { Cookie: cookie },
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const readDone = (async () => {
      while (true) {
        const { done } = await reader.read();
        if (done) return true;
      }
    })();

    const lockRes = await fetch(`${started.baseUrl}/api/auth/lock`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: started.baseUrl },
    });
    assert.equal(lockRes.status, 200);

    const closedQuickly = await Promise.race([
      readDone,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    assert.equal(closedQuickly, true, '/api/files/events SSE stream must terminate immediately on session lock');
  });

  it('returns clean JSON errors for malformed or oversized /api payloads and closes cleanly with active SSE streams', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    // Malformed JSON returns 400 JSON (never an HTML stack trace)
    const badJsonRes = await fetch(`${started.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.ok((badJsonRes.headers.get('content-type') || '').includes('application/json'));
    const badJsonBody = (await badJsonRes.json()) as { error?: string };
    assert.ok(badJsonBody.error);

    // Oversized JSON (>256 KB) to general /api routes returns 413 JSON
    const hugeBodyRes = await fetch(`${started.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'x'.repeat(300 * 1024) }),
    });
    assert.equal(hugeBodyRes.status, 413);
    assert.ok((hugeBodyRes.headers.get('content-type') || '').includes('application/json'));

    // Open an active SSE stream and verify gw.close() completes quickly without hanging
    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    const cookie = extractCookie(setupRes);
    const sseRes = await fetch(`${started.baseUrl}/api/notifications/events`, {
      headers: { Cookie: cookie },
    });
    assert.equal(sseRes.status, 200);

    const closedOnTime = await Promise.race([
      gw.close().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    gw = null;
    assert.equal(closedOnTime, true, 'gateway.close() must not hang when SSE clients are connected');
  });

  it('guards /api/internal/core-events, relays direct file drops & notification clicks via CoreBridge, and enforces Docker audio pipeline config', async () => {
    const started = await startTestGateway({ authMode: 'hybrid' });
    gw = started.gw;
    dir = started.dir;

    // External caller without internal token MUST be denied access to /api/internal/core-events
    assert.equal((await fetch(`${started.baseUrl}/api/internal/core-events`)).status, 403);

    // Unauthenticated callers cannot invoke /api/files/drop or /api/notifications/click
    assert.equal(
      (
        await fetch(`${started.baseUrl}/api/files/drop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['Uploads/test.txt'], nx: 0.5, ny: 0.5 }),
        })
      ).status,
      401
    );
    assert.equal(
      (
        await fetch(`${started.baseUrl}/api/notifications/click`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serviceId: 'svc-telegram' }),
        })
      ).status,
      401
    );

    const setupRes = await fetch(`${started.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: started.baseUrl },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!' }),
    });
    assert.equal(setupRes.status, 200);
    const cookie = extractCookie(setupRes);
    const internalToken = started.gw.auth.getInternalToken();

    // Path traversal on /api/files/drop MUST be rejected (400)
    const traversalDrop = await fetch(`${started.baseUrl}/api/files/drop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({ paths: ['../../etc/passwd'], nx: 0.5, ny: 0.5 }),
    });
    assert.equal(traversalDrop.status, 400);

    // Open internal core-events SSE stream simulating Docker tabby-core
    const coreAbort = new AbortController();
    const coreSse = await fetch(`${started.baseUrl}/api/internal/core-events`, {
      headers: { 'x-tabby-internal-token': internalToken },
      signal: coreAbort.signal,
    });
    assert.equal(coreSse.status, 200);
    const reader = coreSse.body!.getReader();
    const decoder = new TextDecoder();

    // Upload a real file and dispatch a coordinate-accurate native drop
    const form = new FormData();
    form.append('files', new Blob(['demo-video-bytes'], { type: 'video/mp4' }), 'clip.mp4');
    const upRes = await fetch(`${started.baseUrl}/api/files/upload?folder=Uploads`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: started.baseUrl },
      body: form,
    });
    assert.equal(upRes.status, 201);
    const { files: uploaded } = (await upRes.json()) as { files: Array<{ path: string }> };

    const dropRes = await fetch(`${started.baseUrl}/api/files/drop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({ paths: [uploaded[0].path], nx: 0.42, ny: 1.5 }),
    });
    assert.equal(dropRes.status, 200);
    const dropJson = (await dropRes.json()) as { ok: boolean; dispatched: boolean; count: number };
    assert.equal(dropJson.ok, true);
    assert.equal(dropJson.dispatched, true);
    assert.equal(dropJson.count, 1);

    // Emit notification with notifId and click it from the browser
    const emitRes = await fetch(`${started.baseUrl}/api/notifications/emit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tabby-internal-token': internalToken },
      body: JSON.stringify({
        notifId: 'tg-msg-42',
        serviceId: 'svc-telegram',
        serviceName: 'Telegram',
        title: 'Alex',
        body: 'Check this video',
      }),
    });
    assert.equal(emitRes.status, 201);

    const clickRes = await fetch(`${started.baseUrl}/api/notifications/click`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: started.baseUrl },
      body: JSON.stringify({ serviceId: 'svc-telegram', notifId: 'tg-msg-42' }),
    });
    assert.equal(clickRes.status, 200);
    assert.equal(((await clickRes.json()) as { dispatched: boolean }).dispatched, true);

    // Read both SSE events from /api/internal/core-events
    let sseBuf = '';
    let dropEvt: { paths: string[]; nx: number; ny: number } | null = null;
    let focusEvt: { serviceId: string; notifId?: string } | null = null;
    while (!dropEvt || !focusEvt) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const dropMatch = sseBuf.match(/event: drop-files\ndata: (.+)\n/);
      if (dropMatch) dropEvt = JSON.parse(dropMatch[1]);
      const focusMatch = sseBuf.match(/event: focus-notification\ndata: (.+)\n/);
      if (focusMatch) focusEvt = JSON.parse(focusMatch[1]);
    }
    assert.deepEqual(dropEvt?.paths, [uploaded[0].path]);
    assert.equal(dropEvt?.nx, 0.42);
    assert.equal(dropEvt?.ny, 1, 'Out-of-range ny coordinate must clamp to [0, 1]');
    assert.deepEqual(focusEvt, { serviceId: 'svc-telegram', notifId: 'tg-msg-42' });
    coreAbort.abort();

    // Docker audio pipeline static invariants: PulseAudio pre-creates `output` + `module-rescue-streams`
    const repoRoot = path.resolve(process.cwd(), '..', '..');
    const pulsePa = fs.readFileSync(path.join(repoRoot, 'docker', 'pulse-default.pa'), 'utf8');
    assert.ok(pulsePa.includes('sink_name=output'), 'pulse-default.pa must pre-create the output sink');
    assert.ok(pulsePa.includes('module-rescue-streams'), 'pulse-default.pa must load module-rescue-streams');
    assert.ok(pulsePa.includes('set-default-sink output'), 'pulse-default.pa must set output as default sink');

    const supervisordConf = fs.readFileSync(path.join(repoRoot, 'docker', 'supervisord.conf'), 'utf8');
    assert.ok(supervisordConf.includes('-F /app/docker/pulse-default.pa'));

    const startSelkies = fs.readFileSync(path.join(repoRoot, 'docker', 'start-selkies.sh'), 'utf8');
    assert.ok(startSelkies.includes('--audio-enabled=true'));
    assert.ok(startSelkies.includes('--audio-device-name=output.monitor'));
    assert.ok(startSelkies.includes('--microphone-enabled=true'));

    const startCore = fs.readFileSync(path.join(repoRoot, 'docker', 'start-tabby-core.sh'), 'utf8');
    assert.ok(startCore.includes('/tmp/pulse/native'), 'start-tabby-core.sh must wait for PulseAudio socket');
  });
});
