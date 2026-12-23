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

  it('compares semver versions accurately including multi-digit minors and SemVer 2.0.0 prereleases', () => {
    assert.equal(updater.isNewerSemver('1.3.1', '1.3.0'), true);
    assert.equal(updater.isNewerSemver('1.10.0', '1.9.9'), true);
    assert.equal(updater.isNewerSemver('v2.0.0', '1.99.99'), true);
    assert.equal(updater.isNewerSemver('1.2.0', '1.2.0-beta.1'), true);
    assert.equal(updater.isNewerSemver('1.4.0-beta.2', '1.4.0-beta.1'), true);
    assert.equal(updater.isNewerSemver('1.4.0-beta.10', '1.4.0-beta.2'), true);
    assert.equal(updater.isNewerSemver('1.4.0-rc.1', '1.4.0-beta.9'), true);
    assert.equal(updater.isNewerSemver('1.4.0-beta.1', '1.4.0-1'), true);
    assert.equal(updater.isNewerSemver('1.4.0-beta.1.1', '1.4.0-beta.1'), true);
    assert.equal(updater.isNewerSemver('1.4.0-beta.1', '1.4.0-beta.2'), false);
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

  it('validates every redirect hop in fetchTrustedGitHubUrl and blocks untrusted hosts or downgrades', async () => {
    const trustedFetch = async (url) => {
      if (url === 'https://github.com/d1same/tabby/releases/download/v1.4.0/Tabby-Setup-1.4.0.exe') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/assets/Tabby-Setup-1.4.0.exe' },
        });
      }
      return new Response('ok', { status: 200 });
    };
    const ok = await updater.fetchTrustedGitHubUrl(
      'https://github.com/d1same/tabby/releases/download/v1.4.0/Tabby-Setup-1.4.0.exe',
      {},
      trustedFetch
    );
    assert.equal(ok.res.status, 200);
    assert.equal(ok.finalUrl, 'https://objects.githubusercontent.com/assets/Tabby-Setup-1.4.0.exe');

    const maliciousRedirectFetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.attacker.example/Tabby-Setup.exe' },
      });
    await assert.rejects(
      () =>
        updater.fetchTrustedGitHubUrl(
          'https://github.com/d1same/tabby/releases/latest/download/latest.yml',
          {},
          maliciousRedirectFetch
        ),
      /Blocked update redirect/
    );

    const downgradeFetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://objects.githubusercontent.com/assets/Tabby.exe' },
      });
    await assert.rejects(
      () =>
        updater.fetchTrustedGitHubUrl(
          'https://github.com/d1same/tabby/releases/latest/download/latest.yml',
          {},
          downgradeFetch
        ),
      /Blocked update redirect/
    );

    const loopFetch = async (url) =>
      new Response(null, { status: 302, headers: { location: url } });
    await assert.rejects(
      () =>
        updater.fetchTrustedGitHubUrl(
          'https://github.com/d1same/tabby/releases/latest/download/latest.yml',
          {},
          loopFetch,
          2
        ),
      /Too many redirects/
    );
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

  it('distinguishes same-app navigation from external chat links without hijacking chat tabs or colliding IPv4 hosts', () => {
    // Same origin & subdomains stay in-app
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://web.whatsapp.com/send?phone=123', 'https://web.whatsapp.com', 'persist:service-whatsapp'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://bbc.co.uk/news', 'https://www.bbc.co.uk/', 'persist:service-bbc'),
      true
    );
    // Distinct IPv4 addresses sharing last two octets MUST NOT collide as the same registrable domain!
    assert.equal(securityPolicy.getRegistrableDomain('192.168.1.10'), '192.168.1.10');
    assert.equal(securityPolicy.getRegistrableDomain('10.0.1.10'), '10.0.1.10');
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://10.0.1.10:8080/', 'http://192.168.1.10:8080/', 'persist:service-nas'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://192.168.1.10:8080/settings', 'http://192.168.1.10:8080/', 'persist:service-nas'),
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
    // Shared Google partition allows Google Workspace docs, but excludes untrusted *.googleusercontent.com
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://docs.google.com/document/d/1', 'https://mail.google.com', 'persist:group-google'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://lh3.googleusercontent.com/img', 'https://mail.google.com', 'persist:group-google'),
      false
    );
    // Non-Google partition does not treat Google links as same-app
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://docs.google.com/document/d/1', 'https://web.whatsapp.com', 'persist:service-whatsapp'),
      false
    );
  });

  it('detects private LAN IPv4/IPv6 hosts accurately for sync HTTPS enforcement', () => {
    assert.equal(securityPolicy.isPrivateLanHost('http://localhost:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://127.0.0.1:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://127.0.1.5:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://192.168.1.42:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://10.0.0.5:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://172.16.4.2:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://169.254.10.20:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://[::1]:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://[fd12:3456:789a::1]:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://[fe80::1]:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://unraid.local:8080'), true);
    assert.equal(securityPolicy.isPrivateLanHost('http://172.32.0.1:8080'), false);
    assert.equal(securityPolicy.isPrivateLanHost('http://192.168.999.1:8080'), false);
    assert.equal(securityPolicy.isPrivateLanHost('http://[2001:4860:4860::8888]:8080'), false);
    assert.equal(securityPolicy.isPrivateLanHost('https://example.com'), false);
  });

  it('identifies Google auth URLs, multi-account Google UA rules, and Microsoft 365 tenant suites', () => {
    assert.equal(securityPolicy.isGoogleSessionPartition('persist:group-google'), true);
    assert.equal(securityPolicy.isGoogleSessionPartition('persist:group-google-work'), true);
    assert.equal(securityPolicy.isGoogleSessionPartition('persist:group-google_client'), true);
    assert.equal(securityPolicy.isGoogleSessionPartition('persist:service-whatsapp'), false);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://accounts.google.com/v3/signin'), true);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://www.google.com/o/oauth2/v2/auth'), true);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://web.whatsapp.com'), false);

    // Multi-account Google Sign-In: isolated Gmail & custom Google profiles MUST keep native Electron UA
    const isolatedGmail = makeService({
      id: 'svc-gmail-2',
      presetId: 'gmail',
      name: 'Client Gmail',
      url: 'https://mail.google.com/',
      sessionPartition: 'persist:service-gmail-2',
    });
    const m365Tenant = makeService({
      id: 'svc-m365-acme',
      presetId: 'microsoft-365',
      name: 'Acme O365',
      url: 'https://outlook.office.com/mail/',
      sessionPartition: 'persist:group-tenant-acme',
    });
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:group-google'), true);
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:group-google-work'), true);
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:service-gmail-2', 'https://mail.google.com/'), true);
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:service-gmail-2', undefined, [isolatedGmail, m365Tenant]), true);
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:service-gadmin', 'https://admin.google.com/'), true);
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:group-tenant-acme', 'https://outlook.office.com/mail/', [isolatedGmail, m365Tenant]), false);
    assert.equal(securityPolicy.shouldUseNativeGoogleUa('persist:service-whatsapp', 'https://web.whatsapp.com/', [isolatedGmail]), false);

    // Isolated Gmail stays in-session for Google Admin, Drive, Docs, but NOT external links
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://admin.google.com/ac/home', 'https://mail.google.com/', 'persist:service-gmail-2'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://drive.google.com/drive/my-drive', 'https://mail.google.com/', 'persist:service-gmail-2'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://example.com/invoice', 'https://mail.google.com/', 'persist:service-gmail-2'),
      false
    );

    // Microsoft 365 / Office 365 stays locked inside the same tenant session across Admin, Exchange, Entra, Security, Purview, Intune & Teams
    // (wildcard *.sharepoint.com is excluded so cross-tenant SharePoint links cannot cross tenant boundaries)
    const m365Targets = [
      'https://admin.cloud.microsoft/',
      'https://admin.microsoft.com/Adminportal/Home',
      'https://admin.exchange.microsoft.com/',
      'https://entra.microsoft.com/',
      'https://security.microsoft.com/',
      'https://purview.microsoft.com/',
      'https://intune.microsoft.com/',
      'https://teams.microsoft.com/',
      'https://m365.cloud.microsoft/',
    ];
    for (const target of m365Targets) {
      assert.equal(securityPolicy.isMicrosoft365Url(target), true, `Expected M365 URL match for ${target}`);
      assert.equal(
        securityPolicy.isSameAppOrOrigin(target, 'https://outlook.office.com/mail/', 'persist:service-m365-acme'),
        true,
        `Expected ${target} to stay inside tenant M365 session`
      );
      assert.equal(
        securityPolicy.isSameAppOrOrigin(target, 'https://web.whatsapp.com/', 'persist:service-whatsapp'),
        false,
        `Non-M365 app must NOT treat ${target} as same-app`
      );
    }
    assert.equal(securityPolicy.isMicrosoft365Url('https://acme.sharepoint.com/sites/eng'), false);
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://example.com/news', 'https://outlook.office.com/mail/', 'persist:service-m365-acme'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://github.com/d1same/tabby', 'https://admin.cloud.microsoft/', 'persist:service-m365-acme'),
      false
    );

    // Account badgeTag sanitization (1–3 uppercase alphanumeric chars)
    assert.equal(securityPolicy.sanitizeBadgeTag(' ac! '), 'AC');
    assert.equal(securityPolicy.sanitizeBadgeTag('northstar'), 'NOR');
    assert.equal(securityPolicy.sanitizeBadgeTag('o365'), 'O36');
    assert.equal(securityPolicy.sanitizeBadgeTag('  ---  '), undefined);
    assert.equal(securityPolicy.sanitizeBadgeTag(undefined), undefined);

    // Sidebar stackId sanitization
    assert.equal(securityPolicy.sanitizeStackId(' Stack-Mail! '), 'stack-mail');
    assert.equal(securityPolicy.sanitizeStackId('stack_clients_01'), 'stack_clients_01');
    assert.equal(securityPolicy.sanitizeStackId('   '), undefined);
    assert.equal(securityPolicy.sanitizeStackId(null), undefined);

    // In-view companion routing (M365 Admin/Exchange/Entra/Security/Purview/Intune/Teams & Google Admin/Drive)
    assert.equal(securityPolicy.detectCompanionKind('https://admin.cloud.microsoft/'), 'm365-admin');
    assert.equal(securityPolicy.detectCompanionKind('https://admin.exchange.microsoft.com/'), 'exchange');
    assert.equal(securityPolicy.detectCompanionKind('https://entra.microsoft.com/'), 'entra');
    assert.equal(securityPolicy.detectCompanionKind('https://security.microsoft.com/'), 'security');
    assert.equal(securityPolicy.detectCompanionKind('https://purview.microsoft.com/'), 'purview');
    assert.equal(securityPolicy.detectCompanionKind('https://intune.microsoft.com/'), 'intune');
    assert.equal(securityPolicy.detectCompanionKind('https://teams.microsoft.com/'), 'teams');
    assert.equal(securityPolicy.detectCompanionKind('https://admin.google.com/'), 'google-admin');
    assert.equal(securityPolicy.detectCompanionKind('https://drive.google.com/'), 'drive');
    assert.equal(securityPolicy.detectCompanionKind('https://example.com/'), 'companion');

    assert.equal(
      securityPolicy.isInViewCompanionTarget('https://admin.cloud.microsoft/', 'https://outlook.office.com/mail/', 'persist:service-m365-1'),
      true
    );
    assert.equal(
      securityPolicy.isInViewCompanionTarget('https://admin.exchange.microsoft.com/', 'https://outlook.office.com/mail/', 'persist:service-m365-1'),
      true
    );
    assert.equal(
      securityPolicy.isInViewCompanionTarget('https://outlook.office.com/mail/id/123', 'https://outlook.office.com/mail/', 'persist:service-m365-1'),
      false
    );
    assert.equal(
      securityPolicy.isInViewCompanionTarget('https://admin.google.com/ac/home', 'https://mail.google.com/', 'persist:service-gmail-2'),
      true
    );
    assert.equal(
      securityPolicy.isInViewCompanionTarget('https://admin.cloud.microsoft/', 'https://web.whatsapp.com/', 'persist:service-whatsapp'),
      false
    );
    assert.equal(
      securityPolicy.isInViewCompanionTarget('https://example.com/', 'https://outlook.office.com/mail/', 'persist:service-m365-1'),
      false
    );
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
    assert.equal(
      securityPolicy.isProtectedFromAutoSleep(makeService({ presetId: 'microsoft-365', category: 'custom' })),
      true
    );
    assert.equal(securityPolicy.isProtectedFromAutoSleep(youtubeSvc), false);
    assert.equal(securityPolicy.isProtectedFromAutoSleep(makeService({ presetId: 'custom', category: 'custom' })), false);

    // Muted mail/chat accounts and On-Demand (keepAlive: false) stacks can auto-sleep & skip startup preload
    const mutedMail = makeService({
      presetId: 'microsoft-365',
      category: 'mail-calendar',
      notificationsEnabled: false,
    });
    assert.equal(securityPolicy.isProtectedFromAutoSleep(mutedMail), false);
    assert.equal(securityPolicy.isAutoStartService(mutedMail), false);
    assert.equal(securityPolicy.isOtpAutoCopyEligible(mutedMail), true);

    const stacks = [
      { id: 'stack-personal-mail', name: 'Personal Mail', iconKey: 'mail', accentColor: '#38BDF8', order: 1 },
      { id: 'stack-client-o365', name: 'Client O365', iconKey: 'microsoft-365', accentColor: '#F59E0B', keepAlive: false, order: 2 },
    ];
    const personalMail = makeService({ presetId: 'gmail', category: 'mail-calendar', stackId: 'stack-personal-mail' });
    const clientO365 = makeService({ presetId: 'microsoft-365', category: 'mail-calendar', stackId: 'stack-client-o365' });
    assert.equal(securityPolicy.isProtectedFromAutoSleep(personalMail, stacks), true);
    assert.equal(securityPolicy.isAutoStartService(personalMail, stacks), true);
    assert.equal(securityPolicy.isProtectedFromAutoSleep(clientO365, stacks), false);
    assert.equal(securityPolicy.isAutoStartService(clientO365, stacks), false);
    assert.equal(securityPolicy.isOtpAutoCopyEligible(clientO365), true);

    // Structural RAM-efficiency guards: keep Chromium backgrounding / Efficiency Mode enabled & prevent zombie unload leaks
    const mainSrc = fs.readFileSync(path.join(CORE_DIR, 'electron', 'main.ts'), 'utf8');
    assert.equal(mainSrc.includes("appendSwitch('disable-background-timer-throttling')"), false);
    assert.equal(mainSrc.includes("appendSwitch('disable-backgrounding-occluded-windows')"), false);
    assert.equal(mainSrc.includes("appendSwitch('disable-renderer-backgrounding')"), false);
    assert.ok(mainSrc.includes("will-prevent-unload"), 'forceCloseWebContents must bypass beforeunload to avoid zombie renderers');
    assert.ok(mainSrc.includes("mainWindow.on('hide'"), 'mainWindow must hide active views when sent to tray');
    assert.ok(mainSrc.includes("mainWindow.on('minimize'"), 'mainWindow must hide active views when minimized');
  });
});

describe('Tabby Core — OTP Extraction, Title Badges, Safe Icons & Path Containment (dist-electron/securityPolicy.js)', () => {
  it('extracts 2FA/OTP codes accurately without false positives on prices, years, or phone prefixes', () => {
    assert.equal(securityPolicy.extractOtpCode('Google', 'G-482913 is your Google verification code.'), '482913');
    assert.equal(securityPolicy.extractOtpCode('Login Code', 'Use 739-204 to sign in'), '739204');
    assert.equal(securityPolicy.extractOtpCode('Microsoft', 'Your single-use code is 4829-1384'), '48291384');
    assert.equal(securityPolicy.extractOtpCode('Security', 'Your one-time passcode is 849201'), '849201');
    assert.equal(
      securityPolicy.extractOtpCode('Alert', 'Security alert (2026): Your verification code is 849201'),
      '849201'
    );
    assert.equal(securityPolicy.extractOtpCode('Bank', 'Payment $1200 verification code 559281'), '559281');
    assert.equal(securityPolicy.extractOtpCode('Receipt', 'Your order total is $1299.99 in 2026'), null);
    assert.equal(securityPolicy.extractOtpCode('Chat', 'Meet me at 1234 Main Street'), null);

    // Verify V8 optimize-for-size, aggressive-cache-discard, Blink cache trim, and webmail DOM OTP watcher are present
    const mainSrc = fs.readFileSync(path.join(CORE_DIR, 'electron', 'main.ts'), 'utf8');
    assert.ok(mainSrc.includes("'--optimize-for-size --max-semi-space-size=4'"));
    assert.ok(mainSrc.includes("appendSwitch('aggressive-cache-discard')"));
    const preloadSrc = fs.readFileSync(path.join(CORE_DIR, 'electron', 'servicePreload.ts'), 'utf8');
    assert.ok(preloadSrc.includes('webFrame.clearCache()'));
    assert.ok(preloadSrc.includes('scanWebmailNewEmails'));
  });

  it('parses unread title badges accurately without false positives on (0) or years', () => {
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('(3) WhatsApp'), { count: 3, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('(0) WhatsApp'), { count: 0, hasDot: false });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('(99+) Messages'), { count: 99, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('(1,234) Gmail'), { count: 1234, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('Inbox (1,234) - user@gmail.com - Gmail'), {
      count: 1234,
      hasDot: true,
    });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('Inbox (12) - Gmail'), { count: 12, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('3 unread messages — Telegram'), { count: 3, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('1 new message'), { count: 1, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('• Discord'), { count: 0, hasDot: true });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle('Annual Report (2026) - Docs'), { count: 0, hasDot: false });
    assert.deepEqual(securityPolicy.extractBadgeFromTitle(''), { count: 0, hasDot: false });
  });

  it('handles Electron 45 cookie insert causes, excludes OIDC nonce cookies & Proton Pass, and preserves Proton Mail + M365', () => {
    // Electron 45 uses 'inserted' / 'inserted-no-change-overwrite' / 'inserted-no-value-change-overwrite' (+ legacy 'explicit' when !removed)
    assert.equal(securityPolicy.isCookieInsertCause('inserted'), true);
    assert.equal(securityPolicy.isCookieInsertCause('inserted-no-change-overwrite'), true);
    assert.equal(securityPolicy.isCookieInsertCause('inserted-no-value-change-overwrite'), true);
    assert.equal(securityPolicy.isCookieInsertCause('explicit'), true);
    assert.equal(securityPolicy.isCookieInsertCause('overwrite'), false);
    assert.equal(securityPolicy.isCookieInsertCause('expired'), false);
    assert.equal(securityPolicy.isCookieInsertCause('evicted'), false);

    const protonMailSvc = {
      id: 'svc-pm',
      presetId: 'proton-mail',
      name: 'Proton Mail',
      url: 'https://mail.proton.me',
      category: 'mail-calendar',
      workspaceIds: ['all', 'mail'],
      accentColor: '#6D4AFF',
      iconKey: 'proton',
      sessionPartition: 'persist:service-svc-pm',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 0,
      createdAt: '',
    };
    const protonPassSvc = {
      ...protonMailSvc,
      id: 'svc-pp',
      presetId: 'custom',
      name: 'Proton Pass',
      url: 'https://pass.proton.me',
      category: 'home-tools',
      sessionPartition: 'persist:service-svc-pp',
    };
    assert.equal(securityPolicy.isVaultService(protonMailSvc), false, 'Proton Mail must NOT be treated as a password vault');
    assert.equal(securityPolicy.isVaultService(protonPassSvc), true, 'pass.proton.me MUST be treated as a password vault');

    // Transient M365/OIDC cookies must NEVER be promoted; real session cookies ARE promoted
    const m365Svc = {
      ...protonMailSvc,
      id: 'svc-m365',
      presetId: 'microsoft-365',
      name: 'Client O365',
      url: 'https://outlook.cloud.microsoft/mail/',
      sessionPartition: 'persist:service-svc-m365',
    };
    assert.equal(securityPolicy.isMicrosoft365Url('https://outlook.cloud.microsoft/mail/'), true);
    assert.equal(securityPolicy.isGoogleAuthUrl('https://sub.accounts.google.com/v3/signin'), true);

    const transientPlan = securityPolicy.buildPersistedCookieDetails(
      {
        name: 'OpenIdConnect.nonce.xyz',
        value: 'nonce123',
        domain: 'outlook.cloud.microsoft',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'no_restriction',
        session: true,
        hostOnly: true,
      },
      m365Svc.sessionPartition,
      [m365Svc]
    );
    assert.equal(transientPlan, null, 'Transient OIDC nonce cookies must not be promoted');

    const m365SessionPlan = securityPolicy.buildPersistedCookieDetails(
      {
        name: 'ESTSAUTH',
        value: 'tok123',
        domain: '.login.microsoftonline.com',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'no_restriction',
        session: true,
        hostOnly: false,
      },
      m365Svc.sessionPartition,
      [m365Svc]
    );
    assert.ok(m365SessionPlan, 'Real M365 auth session cookies must be promoted');

    // Auto-start & OTP auto-copy eligibility
    const randomSite = {
      ...protonMailSvc,
      id: 'svc-blog',
      presetId: 'custom',
      name: 'Random Site',
      url: 'https://example.org',
      category: 'custom',
      sessionPartition: 'persist:service-svc-blog',
    };
    assert.equal(securityPolicy.isAutoStartService(m365Svc), true);
    assert.equal(securityPolicy.isAutoStartService({ ...m365Svc, notificationsEnabled: false }), false);
    assert.equal(securityPolicy.isAutoStartService(protonPassSvc), false);
    assert.equal(securityPolicy.isAutoStartService(randomSite), false);
    assert.equal(securityPolicy.isOtpAutoCopyEligible(m365Svc), true);
    assert.equal(securityPolicy.isOtpAutoCopyEligible(protonPassSvc), false);
    assert.equal(securityPolicy.isOtpAutoCopyEligible(randomSite), false);

    // Non-destructive workspace union merge preserves locally added accounts + remote accounts & stacks
    const localWs = {
      version: 1,
      workspaces: [{ id: 'all', name: 'All Apps', icon: 'grid', order: 0 }],
      stacks: [{ id: 'stack-client-o365', name: 'Client O365', iconKey: 'microsoft-365', accentColor: '#F59E0B', badgeTag: 'CLI', order: 1 }],
      services: [m365Svc],
      activeWorkspaceId: 'all',
      activeServiceId: m365Svc.id,
      sidebarCollapsed: true,
      showTopBar: false,
      dndEnabled: false,
      theme: 'dark',
    };
    const remoteWs = {
      ...localWs,
      stacks: [{ id: 'stack-personal-mail', name: 'Personal Mail', iconKey: 'mail', accentColor: '#38BDF8', badgeTag: 'PER', order: 0 }],
      services: [protonMailSvc],
      activeServiceId: protonMailSvc.id,
    };
    const merged = securityPolicy.mergeWorkspaceStates(localWs, remoteWs);
    assert.equal(merged.services.length, 2, 'Union merge must keep both local and remote accounts');
    assert.equal(merged.stacks.length, 2, 'Union merge must keep both custom mail stacks');
  });

  it('validates sessionPartition format and custom icon URLs strictly', () => {
    assert.equal(securityPolicy.isValidSessionPartition('persist:service-whatsapp'), true);
    assert.equal(securityPolicy.isValidSessionPartition('persist:group-google'), true);
    assert.equal(securityPolicy.isValidSessionPartition('persist:group-tenant-acme'), true);
    assert.equal(securityPolicy.isValidSessionPartition('persist:../escape'), false);
    assert.equal(securityPolicy.isValidSessionPartition('persist:group-a..b'), false);
    assert.equal(securityPolicy.isValidSessionPartition('persist:foo/bar'), false);
    assert.equal(securityPolicy.isValidSessionPartition('temp:service-whatsapp'), false);
    assert.equal(securityPolicy.isValidSessionPartition('persist:'), false);
    assert.equal(securityPolicy.isValidSessionPartition('persist:.'), false);
    assert.equal(securityPolicy.isValidSessionPartition('persist:..'), false);

    const safeSvgUrl = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>').toString('base64')}`;
    const foreignObjSvgUrl = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body>hi</body></foreignObject></svg>').toString('base64')}`;
    assert.equal(securityPolicy.isSafeCustomIconUrl('https://example.com/icon.png'), false, 'Remote HTTP(S) customIconUrl must be rejected (data URLs only)');
    assert.equal(securityPolicy.isSafeCustomIconUrl(safeSvgUrl), true);
    assert.equal(securityPolicy.isSafeCustomIconUrl(foreignObjSvgUrl), false);
    assert.equal(securityPolicy.isSafeCustomIconUrl('javascript:alert(1)'), false);
    assert.equal(securityPolicy.isSafeCustomIconUrl('file:///etc/passwd'), false);
  });

  it('matches known brand icons and rejects unsafe, non-SVG, or XSS-laden favicon payloads', () => {
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://vault.bitwarden.com/#/login'), 'bitwarden');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://my-vaultwarden.example.org'), 'bitwarden');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://youtu.be/abc'), 'youtube');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://chatgpt.com'), 'chatgpt');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://outlook.office.com/mail/'), 'microsoft-365');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://admin.cloud.microsoft/'), 'admin');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://admin.google.com/'), 'admin');
    assert.equal(securityPolicy.matchKnownBrandIconKey('https://unknown-personal-site.example.org'), null);

    // Valid PNG magic bytes (>= 32 bytes)
    const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
    assert.equal(securityPolicy.detectSafeImageMime(pngBuf, 'image/png'), 'image/png');

    // Valid clean static SVG
    const cleanSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>');
    assert.equal(securityPolicy.detectSafeImageMime(cleanSvg, 'image/svg+xml'), 'image/svg+xml');

    // Fake HTML disguised with Content-Type: image/svg+xml MUST be rejected
    const fakeHtmlAsSvg = Buffer.from('<html><body><p>Not an SVG at all, padded to exceed 32 bytes</p></body></html>');
    assert.equal(securityPolicy.detectSafeImageMime(fakeHtmlAsSvg, 'image/svg+xml'), null);

    // XSS SVG vectors MUST be rejected
    const scriptSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const onloadSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>');
    const jsHrefSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>');
    const foreignObjSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>');
    const iframeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><iframe src="https://evil.test"/></svg>');
    const entityObfuscatedSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)"><rect/></a></svg>');
    assert.equal(securityPolicy.detectSafeImageMime(scriptSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(onloadSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(jsHrefSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(foreignObjSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(iframeSvg, 'image/svg+xml'), null);
    assert.equal(securityPolicy.detectSafeImageMime(entityObfuscatedSvg, 'image/svg+xml'), null);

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
    assert.equal(errorPage.escapeHtml("a'b\"c"), 'a&#39;b&quot;c');

    const unsafeHrefHtml = errorPage.buildLoadErrorHtml({
      serviceName: "User's App",
      targetUrl: 'javascript:alert(1)',
      errorCode: -300,
      errorDescription: 'ERR_INVALID_URL',
      isDocker: false,
    });
    assert.ok(unsafeHrefHtml.includes('User&#39;s App'));
    assert.ok(!unsafeHrefHtml.includes('href="javascript:'), 'Must never emit executable javascript: href on Retry button');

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

  it('packages valid multi-size Windows icon.ico and hardened CI & Docker runtime config', () => {
    const icoPath = path.join(REPO_ROOT, 'apps/tabby-core/assets/icon.ico');
    const buf = fs.readFileSync(icoPath);
    assert.equal(buf.readUInt16LE(0), 0, 'ICO reserved header must be 0');
    assert.equal(buf.readUInt16LE(2), 1, 'ICO type must be 1');
    const count = buf.readUInt16LE(4);
    assert.ok(count >= 6, `Expected multi-size Windows ICO (>= 6 sizes), found ${count}`);

    const winWorkflow = readRepoFile('.github/workflows/build-windows.yml');
    assert.match(winWorkflow, /latest\.yml/);
    assert.match(winWorkflow, /^permissions:\s*\{\}/m, 'Workflow must default to least-privilege empty permissions');
    assert.match(winWorkflow, /npm ci/, 'Windows workflow must use locked npm ci');
    assert.match(winWorkflow, /set -euo pipefail/, 'publish-release step must fail fast');
    assert.doesNotMatch(winWorkflow, /gh release upload[^\n]*--clobber/, 'Release upload must not use --clobber');
    assert.doesNotMatch(winWorkflow, /^\s+"@$/m, 'Indented PowerShell here-string terminator fails in pwsh');

    const dockerfile = readRepoFile('Dockerfile');
    assert.match(dockerfile, /chown -R root:root \/app/);
    assert.match(dockerfile, /chmod -R go-w \/app/);

    const supervisordConf = readRepoFile('docker/supervisord.conf');
    assert.match(supervisordConf, /stopasgroup=false/);
    assert.match(supervisordConf, /start-xvfb\.sh/);

    const builderYml = readRepoFile('apps/tabby-core/electron-builder.yml');
    assert.match(builderYml, /deleteAppDataOnUninstall:\s*false/);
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

describe('Tabby Core — Cloudflare Security Audit Hardening Guards', () => {
  it('enforces strict isSameAppOrOrigin boundaries (blocks HTTPS->HTTP downgrade, port mismatch, multi-tenant PSL, googleusercontent, wildcard sharepoint, and LAN port crossing)', () => {
    // HTTPS -> HTTP downgrade blocked
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://mail.google.com', 'https://mail.google.com', 'persist:group-google'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://app.slack.com', 'https://app.slack.com', 'persist:service-slack'),
      false
    );
    // Port mismatch blocked
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://example.com:8443/app', 'https://example.com/app', 'persist:service-ex'),
      false
    );
    // LAN IP & .local require exact origin (scheme + host + port)
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://192.168.1.50:8080', 'http://192.168.1.50:8123', 'persist:service-ha'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://homeassistant.local:9000', 'http://homeassistant.local:8123', 'persist:service-ha'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('http://192.168.1.50:8123/lovelace', 'http://192.168.1.50:8123', 'persist:service-ha'),
      true
    );
    // Untrusted *.googleusercontent.com excluded from Google suite; wildcard *.sharepoint.com excluded from M365 suite
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://evil-user.googleusercontent.com/', 'https://mail.google.com', 'persist:group-google'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://other-tenant.sharepoint.com/', 'https://outlook.office.com/mail/', 'persist:service-m365'),
      false
    );
    // Multi-tenant PaaS / static hosting PSL isolation
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://attacker.github.io/', 'https://victim.github.io/', 'persist:service-gh'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://evil.pages.dev/', 'https://app.pages.dev/', 'persist:service-cf'),
      false
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://evil.vercel.app/', 'https://app.vercel.app/', 'persist:service-v'),
      false
    );
    // Legitimate same-tenant M365 & Google Suite still stay inside their isolated partition
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://admin.cloud.microsoft/', 'https://outlook.office.com/mail/', 'persist:service-m365-client1'),
      true
    );
    assert.equal(
      securityPolicy.isSameAppOrOrigin('https://admin.google.com/', 'https://mail.google.com/', 'persist:group-google'),
      true
    );
  });

  it('blocks 1Password EU/CA, high-privilege admin portals, and CHIPS partitioned cookies from 30-day promotion', () => {
    const baseCookie = {
      name: 'session_tok',
      value: 'abc123',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'strict',
      session: true,
      hostOnly: true,
    };
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'my.1password.eu' }, 'persist:service-1', []),
      null
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'my.1password.ca' }, 'persist:service-1', []),
      null
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'admin.cloud.microsoft' }, 'persist:service-m365', []),
      null,
      'M365 Admin session-only cookies must never be promoted to 30-day persistent cookies'
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'admin.google.com' }, 'persist:group-google', []),
      null,
      'Google Admin session-only cookies must never be promoted'
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain: 'entra.microsoft.com' }, 'persist:service-m365', []),
      null
    );
    assert.equal(
      securityPolicy.buildPersistedCookieDetails(
        { ...baseCookie, domain: 'web.whatsapp.com', partitionKey: { topLevelSite: 'https://web.whatsapp.com', hasCrossSiteAncestor: false } },
        'persist:service-whatsapp',
        []
      ),
      null,
      'CHIPS partitioned cookies must not be promoted via unpartitioned cookies.set()'
    );
  });

  it('validates exact trusted OAuth hosts, loopback URLs, mergeWorkspaceStates tombstones & security-policy precedence, Electron fuses, and strict renderer CSP', () => {
    assert.equal(securityPolicy.isTrustedOAuthHost('https://accounts.google.com/o/oauth2/v2/auth'), true);
    assert.equal(securityPolicy.isTrustedOAuthHost('https://login.microsoftonline.com/common/oauth2/v2.0/authorize'), true);
    assert.equal(securityPolicy.isTrustedOAuthHost('https://acme.okta.com/oauth2/default/v1/authorize'), true);
    assert.equal(securityPolicy.isTrustedOAuthHost('https://evil.example/oauth/authorize'), false);
    assert.equal(securityPolicy.isTrustedOAuthHost('http://accounts.google.com/o/oauth2/v2/auth'), false);

    assert.equal(securityPolicy.isLoopbackUrl('http://127.0.0.1:8080/api/files'), true);
    assert.equal(securityPolicy.isLoopbackUrl('http://127.12.34.56:8081/'), true);
    assert.equal(securityPolicy.isLoopbackUrl('http://localhost:8080/'), true);
    assert.equal(securityPolicy.isLoopbackUrl('http://[::1]:8080/'), true);
    assert.equal(securityPolicy.isLoopbackUrl('http://0.0.0.0:8080/'), true);
    assert.equal(securityPolicy.isLoopbackUrl('http://192.168.1.50:8123/'), false);
    assert.equal(securityPolicy.isLoopbackUrl('https://mail.google.com/'), false);

    // mergeWorkspaceStates honors tombstones (no resurrection) and stricter security settings
    const svcKeep = makeService({ id: 'svc-keep', name: 'Keep', url: 'https://mail.google.com', createdAt: '2026-01-01T00:00:00.000Z' });
    const svcDeleted = makeService({ id: 'svc-del', name: 'Deleted', url: 'https://example.com', createdAt: '2026-01-01T00:00:00.000Z' });
    const localWs = {
      version: 1,
      workspaces: [{ id: 'all', name: 'All', icon: 'grid', order: 0 }],
      services: [svcKeep],
      deletedServiceIds: { 'svc-del': new Date().toISOString() },
      activeWorkspaceId: 'all',
      activeServiceId: 'svc-keep',
      sidebarCollapsed: true,
      dndEnabled: false,
      theme: 'dark',
      keepSessionCookies: false,
      clipboardAutoClearSeconds: 30,
    };
    const remoteWs = {
      ...localWs,
      services: [svcKeep, svcDeleted],
      deletedServiceIds: undefined,
      keepSessionCookies: true,
      clipboardAutoClearSeconds: 60,
    };
    const merged = securityPolicy.mergeWorkspaceStates(localWs, remoteWs);
    assert.equal(merged.services.some((s) => s.id === 'svc-del'), false, 'Tombstoned service must not be resurrected by merge');
    assert.equal(merged.keepSessionCookies, false, 'Stricter keepSessionCookies=false must win in merge');
    assert.equal(merged.clipboardAutoClearSeconds, 30, 'Shorter non-zero clipboardAutoClearSeconds must win in merge');

    // Electron fuses hook wired into both desktop electron-builder configs
    const fusesHook = readRepoFile('scripts/apply-electron-fuses.cjs');
    assert.match(fusesHook, /RunAsNode\]:\s*false/);
    assert.match(fusesHook, /EnableCookieEncryption\]:\s*true/);
    assert.match(fusesHook, /OnlyLoadAppFromAsar\]:\s*true/);
    assert.match(readRepoFile('apps/tabby-core/electron-builder.yml'), /afterPack:\s*\.\.\/\.\.\/scripts\/apply-electron-fuses\.cjs/);
    assert.match(readRepoFile('apps/tabby-desktop/electron-builder.yml'), /afterPack:\s*\.\.\/\.\.\/scripts\/apply-electron-fuses\.cjs/);

    // Renderer CSP restricts img-src strictly to 'self' data: (no remote https:)
    const indexHtml = readRepoFile('apps/tabby-core/renderer/index.html');
    assert.match(indexHtml, /img-src 'self' data:;/);
    assert.doesNotMatch(indexHtml, /img-src[^;]*https:/);

    // Server Sync URL policy: HTTPS & localhost allowed by default; private LAN HTTP requires explicit opt-in; public HTTP always blocked
    assert.equal(securityPolicy.normalizeSyncServerUrl('https://tabby.example.com/'), 'https://tabby.example.com');
    assert.equal(securityPolicy.normalizeSyncServerUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
    assert.equal(securityPolicy.normalizeSyncServerUrl('http://localhost:8080'), 'http://localhost:8080');
    assert.throws(() => securityPolicy.normalizeSyncServerUrl('http://10.1.20.2:8088'), /Allow HTTP on private LAN/i);
    assert.throws(() => securityPolicy.normalizeSyncServerUrl('http://192.168.1.50:8080', false), /Allow HTTP on private LAN/i);
    assert.equal(securityPolicy.normalizeSyncServerUrl('http://10.1.20.2:8088/', true), 'http://10.1.20.2:8088');
    assert.equal(securityPolicy.normalizeSyncServerUrl('http://192.168.1.50:8080', true), 'http://192.168.1.50:8080');
    assert.throws(() => securityPolicy.normalizeSyncServerUrl('http://example.com:8088', true), /HTTPS is required/i);
    assert.throws(() => securityPolicy.normalizeSyncServerUrl('http://1.1.1.1:8088', true), /HTTPS is required/i);
  });

  it('skips 30-day cookie promotion on self-persisting Google domains & transient anti-bot/CSRF cookies and keeps Google AI / AI assistant main worlds & SWs untouched', () => {
    const baseCookie = {
      name: 'S',
      value: 'ephemeral_tok',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      session: true,
      hostOnly: false,
    };

    // Google/YouTube real login cookies already carry explicit expirations; session-only cookies must NEVER be rewritten/promoted
    for (const domain of ['.google.com', 'gemini.google.com', 'accounts.google.com', 'mail.google.com', '.youtube.com', 'labs.google']) {
      assert.equal(
        securityPolicy.buildPersistedCookieDetails({ ...baseCookie, domain }, 'persist:group-google', []),
        null,
        `Must not promote ephemeral session cookie on self-persisting domain ${domain}`
      );
    }

    // Transient Cloudflare / CSRF / NextAuth handshake cookies must NEVER be promoted on any domain
    for (const name of ['__cf_bm', 'cf_clearance', '__Host-next-auth.csrf-token', 'next-auth.pkce.code_verifier', 'XSRF-TOKEN', '_csrf']) {
      assert.equal(
        securityPolicy.buildPersistedCookieDetails(
          { ...baseCookie, name, domain: 'chatgpt.com', hostOnly: true },
          'persist:service-chatgpt',
          []
        ),
        null,
        `Must not promote transient cookie ${name}`
      );
    }

    // Untouched main-world & SW host policy covers Gemini, Google AI, Google Auth, Google Admin, and AI assistants
    for (const host of [
      'https://gemini.google.com/app',
      'https://aistudio.google.com/prompts',
      'https://notebooklm.google.com/',
      'https://labs.google/fx',
      'https://accounts.google.com/v3/signin',
      'https://admin.google.com/',
      'https://chatgpt.com/',
      'https://claude.ai/new',
      'https://www.perplexity.ai/',
      'https://grok.com/',
      'https://chat.deepseek.com/',
    ]) {
      assert.equal(
        securityPolicy.isUntouchedMainWorldHost(host),
        true,
        `Expected ${host} to keep an untouched main JS world`
      );
    }

    // Messaging & webmail hosts MUST keep Tabby's notification/badge bridge active
    for (const host of [
      'https://mail.google.com/mail/u/0/',
      'https://messages.google.com/web',
      'https://calendar.google.com/calendar/r',
      'https://web.whatsapp.com/',
      'https://outlook.office.com/mail/',
      'https://discord.com/app',
      'https://web.telegram.org/k/',
      'https://app.slack.com/client',
    ]) {
      assert.equal(
        securityPolicy.isUntouchedMainWorldHost(host),
        false,
        `Expected ${host} to keep Tabby notification/badge bridge enabled`
      );
    }

    // Verify sandboxed preloads (servicePreload.ts, swPreload.ts) and main.ts SW excludeMatches stay in sync
    const servicePreloadSrc = readRepoFile('apps/tabby-core/electron/servicePreload.ts');
    const swPreloadSrc = readRepoFile('apps/tabby-core/electron/swPreload.ts');
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');
    assert.ok(servicePreloadSrc.includes('if (!isUntouchedMainWorldHost())'));
    assert.ok(mainSrc.includes('excludeMatches: [...SW_PRELOAD_EXCLUDE_MATCHES]'));
    for (const requiredHost of ['gemini.google.com', 'aistudio.google.com', 'notebooklm.google.com', 'chatgpt.com', 'claude.ai']) {
      assert.ok(servicePreloadSrc.includes(`'${requiredHost}'`), `servicePreload.ts missing ${requiredHost}`);
      assert.ok(swPreloadSrc.includes(`'${requiredHost}'`), `swPreload.ts missing ${requiredHost}`);
      assert.ok(
        securityPolicy.SW_PRELOAD_EXCLUDE_MATCHES.includes(`https://${requiredHost}/*`),
        `SW_PRELOAD_EXCLUDE_MATCHES missing https://${requiredHost}/*`
      );
    }
  });

  it('enforces clean Tabby UA routing, regional Google auth, expanded OAuth IdPs, SW WeakSet dedupe, popup window.opener & null-wc permission fixes', () => {
    const waService = makeService({
      id: 'svc-wa',
      presetId: 'whatsapp',
      name: 'WhatsApp',
      url: 'https://web.whatsapp.com',
      sessionPartition: 'persist:service-whatsapp',
    });
    const chatgptService = makeService({
      id: 'svc-chatgpt',
      presetId: 'chatgpt',
      name: 'ChatGPT',
      url: 'https://chatgpt.com/',
      sessionPartition: 'persist:service-chatgpt',
    });
    const geminiService = makeService({
      id: 'svc-gemini',
      presetId: 'gemini',
      name: 'Gemini',
      url: 'https://gemini.google.com/app',
      sessionPartition: 'persist:group-google',
    });

    // Only WhatsApp uses strict bare Chrome UA; Google, Gemini, ChatGPT, Claude, and OAuth popups use Tabby browser UA (no Electron/)
    assert.equal(securityPolicy.shouldUseStrictChromeUa('persist:service-whatsapp', 'https://web.whatsapp.com', [waService]), true);
    assert.equal(securityPolicy.shouldUseStrictChromeUa('persist:service-whatsapp-2', undefined, []), true);
    assert.equal(securityPolicy.shouldUseStrictChromeUa('persist:service-whatsapp', 'https://accounts.google.com/v3/signin', [waService]), false);
    assert.equal(securityPolicy.shouldUseStrictChromeUa('persist:group-google', 'https://gemini.google.com/app', [geminiService]), false);
    assert.equal(securityPolicy.shouldUseStrictChromeUa('persist:service-chatgpt', 'https://chatgpt.com/', [chatgptService]), false);

    // Regional Google ccTLD auth hosts (SetSID cookie sync) allowed; lookalikes rejected
    for (const regional of [
      'https://accounts.google.de/accounts/SetSID',
      'https://accounts.google.co.uk/accounts/SetSID',
      'https://accounts.google.com.tr/accounts/SetSID',
      'https://accounts.google.ca/accounts/SetSID',
      'https://accounts.google.co.jp/accounts/SetSID',
      'https://gds.google.com/web/chip',
      'https://consent.google.com/m',
    ]) {
      assert.equal(securityPolicy.isGoogleAuthUrl(regional), true, `Expected Google auth URL: ${regional}`);
      assert.equal(securityPolicy.isTrustedOAuthHost(regional), true, `Expected trusted OAuth URL: ${regional}`);
      assert.equal(securityPolicy.isUntouchedMainWorldHost(regional), true, `Expected untouched main world: ${regional}`);
    }
    for (const spoofed of [
      'https://accounts.google.evil.com/v3/signin',
      'https://accounts.google.com.attacker.test/SetSID',
      'http://accounts.google.de/accounts/SetSID',
    ]) {
      assert.equal(securityPolicy.isTrustedOAuthHost(spoofed), false, `Must reject spoofed/HTTP Google host: ${spoofed}`);
    }
    assert.equal(securityPolicy.isSelfPersistingCookieDomain('.google.co.uk'), true);
    assert.equal(securityPolicy.isSelfPersistingCookieDomain('accounts.google.de'), true);

    // Modern OAuth IdPs allowed while arbitrary multi-tenant Firebase pages remain blocked
    for (const idp of [
      'https://auth.anthropic.com/authorize',
      'https://id.apple.com/auth/authorize',
      'https://login.x.com/i/oauth2/authorize',
      'https://team.cloudflareaccess.com/cdn-cgi/access/login',
      'https://clerk.my-app.clerk.accounts.dev/v1/oauth',
      'https://myapp.firebaseapp.com/__/auth/handler',
      'https://myapp.web.app/__/auth/handler',
    ]) {
      assert.equal(securityPolicy.isTrustedOAuthHost(idp), true, `Expected trusted IdP: ${idp}`);
    }
    assert.equal(securityPolicy.isTrustedOAuthHost('https://evil.firebaseapp.com/phish'), false);
    assert.equal(securityPolicy.isTrustedOAuthHost('https://evil.web.app/login'), false);

    // Systemic invariants in main.ts and servicePreload.ts
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');
    const servicePreloadSrc = readRepoFile('apps/tabby-core/electron/servicePreload.ts');
    assert.ok(mainSrc.includes("app.setName('Tabby')"), 'main.ts must set canonical app name Tabby');
    assert.ok(mainSrc.includes('const TABBY_BROWSER_UA = buildTabbyBrowserUserAgent()'), 'main.ts must define TABBY_BROWSER_UA');
    assert.ok(mainSrc.includes('const boundSwIpcs = new WeakSet<object>()'), 'main.ts must deduplicate SW worker.ipc listeners with WeakSet');
    assert.ok(mainSrc.includes('let awaitingInitialBlankNav = startedBlank'), 'attachChildWindowGuards must clear blank-popup state after first allowed navigation');
    assert.ok(mainSrc.includes('const isSameGoogleTabFlow =\n      !isBlankPopup &&\n      !isExplicitPopup &&'), 'Explicit Google popups must preserve window.opener');
    assert.ok(mainSrc.includes('resolveServiceForWc(wc) ?? (origin ? resolveServiceForPartitionOrigin(partition, origin) : undefined)'), 'Permission handlers must fall back when wc is null');
    assert.ok(mainSrc.includes('runOneTimeGeminiHygieneIfNeeded'), 'main.ts must run one-time safe Gemini host hygiene');
    assert.ok(servicePreloadSrc.includes('!/Electron\\//i.test(navigator.userAgent) &&\n    !isUntouchedMainWorldHost()'), 'servicePreload.ts must skip window.chrome shim on untouched hosts');
  });
});


