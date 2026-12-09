import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { execSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const CORE_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(CORE_DIR, '..', '..');

const securityPolicy = require(path.join(CORE_DIR, 'dist-electron/securityPolicy.js'));
const updater = require(path.join(CORE_DIR, 'dist-electron/updater.js'));
const errorPage = require(path.join(CORE_DIR, 'dist-electron/errorPage.js'));

const readRepoFile = (relPath) => fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

function makeService(overrides = {}) {
  return {
    id: 'svc-test',
    presetId: 'custom',
    name: 'Test App',
    url: 'https://example.com',
    category: 'custom',
    workspaceIds: ['all'],
    accentColor: '#3B82F6',
    iconKey: 'globe',
    sessionPartition: 'persist:service-test',
    muted: false,
    notificationsEnabled: true,
    pinned: false,
    zoomFactor: 1,
    order: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Tabby Core — Auto-Updater Supply-Chain Behavior (dist-electron/updater.js)', () => {
  const validPayload = Buffer.from('tabby-installer-binary-payload');
  const validDigest = crypto.createHash('sha512').update(validPayload).digest();
  const validSha512 = validDigest.toString('base64');

  it('parses valid latest.yml and constructs an exact GitHub Releases download URL', () => {
    const yaml = [
      'version: 1.4.2',
      'files:',
      '  - url: Tabby-Setup-1.4.2.exe',
      `    sha512: ${validSha512}`,
      'path: Tabby-Setup-1.4.2.exe',
      `sha512: ${validSha512}`,
    ].join('\n');

    const manifest = updater.parseLatestYml(yaml);
    assert.ok(manifest, 'Expected valid manifest');
    assert.equal(manifest.version, '1.4.2');
    assert.equal(manifest.fileName, 'Tabby-Setup-1.4.2.exe');
    assert.equal(manifest.sha512, validSha512);
    assert.equal(
      manifest.downloadUrl,
      'https://github.com/d1same/tabby/releases/download/v1.4.2/Tabby-Setup-1.4.2.exe'
    );
  });

  it('rejects path traversal, non-.exe filenames, truncated digests, and invalid semver in latest.yml', () => {
    const cases = [
      `version: 1.4.0\npath: ../evil.exe\nsha512: ${validSha512}`,
      `version: 1.4.0\npath: sub/Tabby.exe\nsha512: ${validSha512}`,
      `version: 1.4.0\npath: Tabby-Setup.bat\nsha512: ${validSha512}`,
      `version: 1.4.0\npath: Tabby-Setup.msi\nsha512: ${validSha512}`,
      `version: 1.4.0\npath: Tabby-Setup.exe\nsha512: not-valid-base64`,
      `version: 1.4.0\npath: Tabby-Setup.exe\nsha512: ${Buffer.alloc(32, 1).toString('base64')}`,
      `version: 1.4\npath: Tabby-Setup.exe\nsha512: ${validSha512}`,
      `version: 1.4.0\npath: Tabby-Setup.exe`,
    ];
    for (const badYaml of cases) {
      assert.equal(updater.parseLatestYml(badYaml), null, `Should reject malformed manifest:\n${badYaml}`);
    }
  });

  it('compares semver versions accurately including multi-digit minors and prereleases', () => {
    assert.equal(updater.isNewerSemver('1.3.1', '1.3.0'), true);
    assert.equal(updater.isNewerSemver('1.10.0', '1.9.9'), true);
    assert.equal(updater.isNewerSemver('v2.0.0', '1.99.99'), true);
    assert.equal(updater.isNewerSemver('1.2.0', '1.2.0-beta.1'), true);
    assert.equal(updater.isNewerSemver('1.3.1', '1.3.1'), false);
    assert.equal(updater.isNewerSemver('1.2.9', '1.3.0'), false);
    assert.equal(updater.isNewerSemver('1.2.0-beta.1', '1.2.0'), false);
    assert.equal(updater.isNewerSemver('invalid', '1.3.0'), false);
  });

  it('enforces strict HTTPS GitHub host allowlist and blocks lookalike domains', () => {
    assert.equal(updater.isTrustedGitHubHttpsUrl('https://github.com/d1same/tabby/releases/latest'), true);
    assert.equal(
      updater.isTrustedGitHubHttpsUrl('https://objects.githubusercontent.com/github-production-release-asset/123'),
      true
    );
    assert.equal(updater.isTrustedGitHubHttpsUrl('http://github.com/d1same/tabby/releases/latest'), false);
    assert.equal(updater.isTrustedGitHubHttpsUrl('https://evilgithub.com/Tabby.exe'), false);
    assert.equal(updater.isTrustedGitHubHttpsUrl('https://github.com.attacker.test/Tabby.exe'), false);
    assert.equal(updater.isTrustedGitHubHttpsUrl('file:///C:/Windows/System32/calc.exe'), false);
  });

  it('verifies SHA-512 digests in constant time and detects single-bit tampering', () => {
    assert.equal(updater.verifySha512Digest(validDigest, validSha512), true);

    const tampered = Buffer.from(validDigest);
    tampered[0] ^= 0x01;
    assert.equal(updater.verifySha512Digest(tampered, validSha512), false);
    assert.equal(updater.verifySha512Digest(Buffer.alloc(32), validSha512), false);
    assert.equal(updater.verifySha512Digest(validDigest, 'AAAA'), false);
  });
});

describe('Tabby Core — URL, Protocol & Link Routing Policy (dist-electron/securityPolicy.js)', () => {
  it('allows only http/https web URLs and blocks dangerous schemes', () => {
    assert.equal(securityPolicy.isAllowedWebUrl('https://web.whatsapp.com'), true);
    assert.equal(securityPolicy.isAllowedWebUrl('http://192.168.1.50:8123'), true);
    assert.equal(securityPolicy.isAllowedWebUrl('javascript:alert(1)'), false);
    assert.equal(securityPolicy.isAllowedWebUrl('file:///etc/passwd'), false);
    assert.equal(securityPolicy.isAllowedWebUrl('data:text/html,<script>alert(1)</script>'), false);
    assert.equal(securityPolicy.isAllowedWebUrl('ms-msdt:/id PCWDiagnostic'), false);
    assert.equal(securityPolicy.isAllowedWebUrl('not-a-url'), false);
  });

  it('allows only strictly formatted mailto: and tel: external handoffs', () => {
    assert.equal(securityPolicy.isSafeExternalProtocol('mailto:support@example.com'), true);
    assert.equal(securityPolicy.isSafeExternalProtocol('tel:+1 (555) 234-5678'), true);
    assert.equal(securityPolicy.isSafeExternalProtocol('mailto:bad user@example.com'), false);
    assert.equal(securityPolicy.isSafeExternalProtocol('mailto:a"b@example.com'), false);
    assert.equal(securityPolicy.isSafeExternalProtocol('javascript:alert(1)'), false);
    assert.equal(securityPolicy.isSafeExternalProtocol('file:///C:/Users/test'), false);
    assert.equal(securityPolicy.isSafeExternalProtocol('ms-msdt:/id'), false);
  });

  it('distinguishes same-app navigation from external chat links without hijacking chat tabs', () => {
    // Same origin & subdomains stay in-app
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://web.whatsapp.com/send?phone=123', 'https://web.whatsapp.com', 'persist:service-whatsapp'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://bbc.co.uk/news', 'https://www.bbc.co.uk/', 'persist:service-bbc'),
      true
    );
    // External links clicked inside WhatsApp/Telegram must NOT be treated as same-app
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://www.amazon.com/dp/B000', 'https://web.whatsapp.com', 'persist:service-whatsapp'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://youtu.be/dQw4w9WgXcQ', 'https://web.telegram.org/k/', 'persist:service-telegram'),
      false
    );
    // Shared Google partition allows Google Workspace docs/usercontent
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://docs.google.com/document/d/1', 'https://mail.google.com', 'persist:group-google'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://lh3.googleusercontent.com/img', 'https://mail.google.com', 'persist:group-google'),
      true
    );
    // Non-Google partition does not treat Google links as same-app
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://docs.google.com/document/d/1', 'https://web.whatsapp.com', 'persist:service-whatsapp'),
      false
    );
  });

  it('detects private LAN hosts accurately for sync HTTPS enforcement', () => {
    assert.equal(securityPolicy.isPrivateLanHost('http://localhost:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://127.0.0.1:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://192.168.1.42:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://10.0.0.5:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://172.16.4.2:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://unraid.local:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://172.32.0.1:8080'), false);
    assert.equal(securityPolicy.isPrivateLanHost('https://example.com'), false);
  });

  it('identifies Google auth URLs and Google session partitions', () => {
    assert.equal(securityPolicy.isGoogleSessionPartition('persist:group-google'), true);
    assert.equal(securityPolicy.isGoogleSessionPartition('persist:service-whatsapp'), false);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://accounts.google.com/v3/signin'), true);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://www.google.com/o/oauth2/v2/auth'), true);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://web.whatsapp.com'), false);
  });
});

describe('Tabby Core — Vault Isolation, Cookie Persistence & Auto-Sleep (dist-electron/securityPolicy.js)', () => {
  const customVaultSvc = makeService({
    id: 'svc-vault-custom',
    presetId: 'bitwarden',
    name: 'My Vault',
    url: 'https://pw.example.org',
    iconKey: 'bitwarden',
    sessionPartition: 'persist:service-custom-pw',
  });
  const whatsappSvc = makeService({
    id: 'svc-wa',
    presetId: 'whatsapp',
    name: 'WhatsApp',
    url: 'https://web.whatsapp.com',
    category: 'messaging',
    sessionPartition: 'persist:service-whatsapp',
  });
  const youtubeSvc = makeService({
    id: 'svc-yt',
    presetId: 'youtube',
    name: 'YouTube',
    url: 'https://www.youtube.com',
    category: 'social',
    sessionPartition: 'persist:service-youtube',
  });

  it('promotes regular session cookies while preserving Secure, HttpOnly, SameSite, and hostOnly/__Host- invariants', () => {
    const fixedNowMs = 1_700_000_000_000;
    const hostOnlyPlan = securityPolicy.buildPersistedCookieDetails(
      {
        name: '__Host-session',
        value: 'tok_123',
        domain: 'web.whatsapp.com',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'strict',
        session: true,
        hostOnly: true,
      },
      'persist:service-whatsapp',
      [whatsappSvc, customVaultSvc],
      fixedNowMs
    );

    assert.ok(hostOnlyPlan, 'Expected regular session cookie to be promoted');
    assert.equal(hostOnlyPlan.details.url, 'https://web.whatsapp.com/');
    assert.equal(hostOnlyPlan.details.secure, true);
    assert.equal(hostOnlyPlan.details.httpOnly, true);
    assert.equal(hostOnlyPlan.details.sameSite, 'strict');
    assert.equal(hostOnlyPlan.details.domain, undefined, 'Must NEVER widen hostOnly or __Host- cookie with domain attribute');
    assert.equal(
      hostOnlyPlan.details.expirationDate,
      Math.floor(fixedNowMs / 1000) + securityPolicy.SESSION_COOKIE_TTL_SECONDS
    );

    const domainScopedPlan = securityPolicy.buildPersistedCookieDetails(
      {
        name: 'sid',
        value: 'abc',
        domain: '.discord.com',
        path: '/app',
        secure: true,
        httpOnly: false,
        sameSite: 'lax',
        session: true,
        hostOnly: false,
      },
      'persist:service-discord',
      [whatsappSvc],
      fixedNowMs
    );
    assert.ok(domainScopedPlan);
    assert.equal(domainScopedPlan.details.domain, '.discord.com');
    assert.equal(domainScopedPlan.details.url, 'https://discord.com/app');
  });

  it('strictly refuses to persist session cookies for password vaults (built-in or custom domain) and non-session cookies', () => {
    const baseCookie = {
      name: 'vault_session',
      value: 'secret',
      domain: 'vault.bitwarden.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'strict',
      session: true,
      hostOnly: true,
    };

    // Blocked by domain
    assert.equal(securityPolicy.buildPersistedCookieDetails(baseCookie, 'persist:other', []), null);
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'my.1password.com' }, 'persist:other', []),
      null
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'vaultwarden.example.net' }, 'persist:other', []),
      null
    );
    // Blocked by custom-domain Bitwarden service partition
    assert.equal(
      securityPolicy.buildPersistedCookieDetails(
        { ...baseCookie, domain: 'pw.example.org' },
        'persist:service-custom-pw',
        [customVaultSvc]
      ),
      null
    );
    // Blocked when cookie already has expirationDate or is not a session cookie
    assert.equal(
      securityPolicy.buildPersistedCookieDetails(
        { ...baseCookie, domain: 'web.whatsapp.com', session: false },
        'persist:service-whatsapp',
        [whatsappSvc]
      ),
      null
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails(
        { ...baseCookie, domain: 'web.whatsapp.com', expirationDate: 1_900_000_000 },
        'persist:service-whatsapp',
        [whatsappSvc]
      ),
      null
    );
  });

  it('protects chat, mail, and vault services from idle auto-sleep while allowing media/custom tabs to sleep', () => {
    assert.equal(securityPolicy.isProtectedFromAutoSleep(whatsappSvc), true);
    assert.equal(securityPolicy.isProtectedFromAutoSleep(customVaultSvc), true);
    assert.equal(
      securityPolicy.isProtectedFromAutoSleep(makeService({ presetId: 'gmail', category: 'mail-calendar' })),
      true
    );
    assert.equal(securityPolicy.isProtectedFromAutoSleep(youtubeSvc), false);
    assert.equal(securityPolicy.isProtectedFromAutoSleep(makeService({ presetId: 'custom', category: 'custom' })), false);
  });
});

describe('Tabby Core — OTP Extraction, Safe Icons & Path Containment (dist-electron/securityPolicy.js)', () => {
  it('extracts 2FA/OTP codes accurately without false positives on prices or years', () => {
    assert.equal(securityPolicy.extractOtpCode('Google', 'G-482913 is your Google verification code.'), '482913');
    assert.equal(securityPolicy.extractOtpCode('Login Code', 'Use 739-204 to sign in'), '739204');
    assert.equal(securityPolicy.extractOtpCode('Security', 'Your one-time passcode is 849201'), '849201');
    assert.equal(securityPolicy.extractOtpCode('Receipt', 'Your order total is $1299.99 in 2026'), null);
    assert.equal(securityPolicy.extractOtpCode('Chat', 'Meet me at 1234 Main Street'), null);
  });

  it('matches known brand icons and rejects unsafe or XSS-laden favicon payloads', () => {
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://vault.bitwarden.com/#/login'), 'bitwarden');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://my-vaultwarden.example.org'), 'bitwarden');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://youtu.be/abc'), 'youtube');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://chatgpt.com'), 'chatgpt');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://unknown-personal-site.example.org'), null);

    // Valid PNG magic bytes (>= 32 bytes)
    const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
    assert.equal(securityPolicy.detectSafeImageMime(pngBuf, 'image/png'), 'image/png');

    // Valid clean static SVG
    const cleanSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>');
    assert.equal(securityPolicy.detectSafeImageMime(cleanSvg, 'image/svg+xml'), 'image/svg+xml');

    // XSS SVG vectors MUST be rejected
    const scriptSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const onloadSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>');
    const jsHrefSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>');
    assert.equal(securityPolicy.detectSafeImageMime(scriptSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(onloadSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(jsHrefSvg, 'image/svg+xml'), null);

    // Tiny or oversized buffers rejected
    assert.equal(securityPolicy.detectSafeImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'), null);
    assert.equal(
      securityPolicy.detectSafeImageMime(Buffer.concat([pngBuf, Buffer.alloc(securityPolicy.MAX_ICON_BYTES)]), 'image/png'),
      null
    );

    // Higher quality apple-touch-icon beats 16x16 favicon.ico
    assert.ok(
      securityPolicy.scoreFaviconCandidate('https://site.test/apple-touch-icon.png', 'apple-touch-icon', '180x180') >
        securityPolicy.scoreFaviconCandidate('https://site.test/favicon.ico', 'icon', '16x16')
    );
  });

  it('enforces strict Downloads directory path containment on POSIX and Windows (blocking traversal & sibling prefix bypass)', () => {
    assert.equal(securityPolicy.isPathContainedIn('/home/alice/Downloads/photo.png', '/home/alice/Downloads', 'linux'), true);
    assert.equal(securityPolicy.isPathContainedIn('/home/alice/Downloads/../.ssh/id_rsa', '/home/alice/Downloads', 'linux'), false);
    assert.equal(securityPolicy.isPathContainedIn('/home/alice/DownloadsEvil/a.exe', '/home/alice/Downloads', 'linux'), false);

    assert.equal(
      securityPolicy.isPathContainedIn('c:\\users\\alice\\downloads\\report.pdf', 'C:\\Users\\Alice\\Downloads', 'win32'),
      true
    );
    assert.equal(
      securityPolicy.isPathContainedIn('C:\\Users\\Alice\\Downloads\\..\\Desktop\\secret.txt', 'C:\\Users\\Alice\\Downloads', 'win32'),
      false
    );
    assert.equal(
      securityPolicy.isPathContainedIn('C:\\Users\\Alice\\DownloadsEvil\\calc.exe', 'C:\\Users\\Alice\\Downloads', 'win32'),
      false
    );
  });
});

describe('Tabby Core — Load Error Recovery Card (dist-electron/errorPage.js)', () => {
  it('escapes HTML/XSS payloads, renders clickable Retry button, and tailors Windows vs Docker hints', () => {
    const xssHtml = errorPage.buildLoadErrorHtml({
      serviceName: 'Chat <script>alert(1)</script>',
      targetUrl: 'https://web.whatsapp.com/" onclick="alert(1)',
      errorCode: -105,
      errorDescription: 'ERR_NAME_NOT_RESOLVED',
      isDocker: false,
      autoRetryNote: 'Automatically retrying in 3s…',
    });

    assert.ok(!xssHtml.includes('<script>alert(1)</script>'), 'Must escape script tags in serviceName');
    assert.ok(xssHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!xssHtml.includes('" onclick="'), 'Must escape quotes in href attribute');
    assert.ok(xssHtml.includes('class="retry-btn"'));
    assert.ok(xssHtml.includes('Automatically retrying in 3s…'));
    assert.ok(!xssHtml.includes('Docker'), 'Windows desktop error hint must not mention Docker');

    const dockerMdnsHtml = errorPage.buildLoadErrorHtml({
      serviceName: 'Home Assistant',
      targetUrl: 'http://homeassistant.local:8123',
      errorCode: -105,
      errorDescription: 'ERR_NAME_NOT_RESOLVED',
      isDocker: true,
    });
    assert.ok(dockerMdnsHtml.includes('mDNS (.local)'));
    assert.ok(dockerMdnsHtml.includes('LAN IP'));

    assert.equal(errorPage.TRANSIENT_NETWORK_ERRORS.has(-105), true);
    assert.equal(errorPage.TRANSIENT_NETWORK_ERRORS.has(-106), true);
    for (let i = 1; i < errorPage.RETRY_DELAYS_SEC.length; i++) {
      assert.ok(errorPage.RETRY_DELAYS_SEC[i] > errorPage.RETRY_DELAYS_SEC[i - 1], 'Retry backoff must be strictly increasing');
    }
  });
});

describe('Tabby Core — Structural, Binary & Repo Hygiene Guards', () => {
  it('keeps Settings gear icon visible in collapsed sidebar CSS (v1.1.2 regression guard)', () => {
    const css = readRepoFile('apps/tabby-core/renderer/styles/app.css');
    assert.doesNotMatch(
      css,
      /\.sidebar\.collapsed\s+\.sidebar-action\s+span\s*\{/,
      'Blanket `.sidebar.collapsed .sidebar-action span { display: none }` hides the Settings gear icon wrapper!'
    );
    assert.match(
      css,
      /\.sidebar\.collapsed\s+\.sidebar-action\s*>\s*span:not\(\.sidebar-icon-badge-wrap\)\s*\{[^}]*display:\s*none/s
    );
  });

  it('guards every ipcMain.handle endpoint in main.ts with assertMainWindowSender(event)', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');
    const re = /ipcMain\.handle\(\s*['"]([^'"]+)['"][\s\S]{0,240}/g;
    let match;
    let total = 0;
    const unguarded = [];
    while ((match = re.exec(mainSrc))) {
      total += 1;
      if (!match[0].includes('assertMainWindowSender(event)')) {
        unguarded.push(match[1]);
      }
    }
    assert.ok(total >= 20, `Expected at least 20 IPC handlers, found ${total}`);
    assert.deepEqual(unguarded, [], `Unguarded ipcMain.handle channels: ${unguarded.join(', ')}`);
  });

  it('packages valid multi-size Windows icon.ico and valid Windows CI release workflow', () => {
    const icoPath = path.join(REPO_ROOT, 'apps/tabby-core/assets/icon.ico');
    const buf = fs.readFileSync(icoPath);
    assert.equal(buf.readUInt16LE(0), 0, 'ICO reserved header must be 0');
    assert.equal(buf.readUInt16LE(2), 1, 'ICO type must be 1');
    const count = buf.readUInt16LE(4);
    assert.ok(count >= 6, `Expected multi-size Windows ICO (>= 6 sizes), found ${count}`);

    const winWorkflow = readRepoFile('.github/workflows/build-windows.yml');
    assert.match(winWorkflow, /latest\.yml/);
    assert.match(winWorkflow, /\$LASTEXITCODE/);
    assert.doesNotMatch(winWorkflow, /^\s+"@$/m, 'Indented PowerShell here-string terminator fails in pwsh');
  });

  it('contains zero tracked secret files or hardcoded private keys/tokens', () => {
    const tracked = execSync('git ls-files', { cwd: REPO_ROOT, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);

    const forbiddenFiles = tracked.filter((f) =>
      /(^|\/)(\.env($|\.(?!example))|workspace\.json|sync\.json|users\.json|.*\.(pem|key|pfx|p12))$/i.test(f)
    );
    assert.deepEqual(forbiddenFiles, [], `Sensitive files tracked in git: ${forbiddenFiles.join(', ')}`);

    let secretMatches = '';
    try {
      secretMatches = execSync(
        'git grep -inE "ghp_[A-Za-z0-9]{20}|github_pat_[A-Za-z0-9_]{20}|AKIA[0-9A-Z]{16}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY" -- ":!apps/tabby-core/test/regressions.test.mjs"',
        { cwd: REPO_ROOT, encoding: 'utf8' }
      ).trim();
    } catch {
      secretMatches = '';
    }
    assert.equal(secretMatches, '', `Found sensitive strings in tracked files:\n${secretMatches}`);
  });
});
