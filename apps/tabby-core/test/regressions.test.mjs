import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { execSync } from 'node:child_process';

const CORE_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(CORE_DIR, '..', '..');

const readRepoFile = (relPath) => fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

describe('Tabby Core — Automated Regression & Security Suite', () => {
  it('keeps Settings gear icon and amber update dot visible in collapsed sidebar (v1.1.2 regression guard)', () => {
    const css = readRepoFile('apps/tabby-core/renderer/styles/app.css');
    const sidebar = readRepoFile('apps/tabby-core/renderer/components/Sidebar.tsx');

    assert.doesNotMatch(
      css,
      /\.sidebar\.collapsed\s+\.sidebar-action\s+span\s*\{/,
      'Blanket `.sidebar.collapsed .sidebar-action span { display: none }` hides the Settings gear icon wrapper!'
    );
    assert.match(
      css,
      /\.sidebar\.collapsed\s+\.sidebar-action\s*>\s*span:not\(\.sidebar-icon-badge-wrap\)\s*\{[^}]*display:\s*none/s,
      'Collapsed sidebar must only hide direct label spans and keep .sidebar-icon-badge-wrap visible'
    );
    assert.match(sidebar, /className="sidebar-icon-badge-wrap"/);
    assert.match(sidebar, /className="update-dot"/);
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

  it('prevents reload trap on did-fail-load error cards and auto-retries transient DNS/network errors (v1.1.1 regression guard)', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');

    assert.match(mainSrc, /function reloadServiceView\(/);
    assert.match(mainSrc, /TRANSIENT_NETWORK_ERRORS\s*=\s*new Set\(/);
    assert.match(mainSrc, /-105,\s*\/\/\s*ERR_NAME_NOT_RESOLVED/);
    assert.match(mainSrc, /class="retry-btn"\s+href="\$\{safeUrl\}"/);
    assert.match(mainSrc, /powerMonitor\.on\('resume'/);
    assert.doesNotMatch(
      mainSrc,
      /case 'reload':\s*wc\.reload\(\)/,
      'IPC reload must call reloadServiceView so it escapes data:text/html error cards'
    );
    assert.doesNotMatch(
      mainSrc,
      /label:\s*'Reload',\s*click:\s*\(\)\s*=>\s*wc\.reload\(\)/,
      'Context menu Reload must call reloadServiceView so it escapes data:text/html error cards'
    );
  });

  it('preserves untouched native Electron UA on Google sessions and injects window.chrome shim on cleaned-Chrome partitions', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');
    const preloadSrc = readRepoFile('apps/tabby-core/electron/servicePreload.ts');

    assert.match(mainSrc, /const NATIVE_ELECTRON_UA\s*=\s*app\.userAgentFallback;/);
    assert.match(mainSrc, /return isGoogleSessionPartition\(partition\)\s*\?\s*NATIVE_ELECTRON_UA\s*:\s*CHROME_UA;/);
    assert.match(preloadSrc, /contextBridge\.executeInMainWorld\(/);
    assert.match(preloadSrc, /if\s*\(!isGoogleAuthHost\(\)\)/);
  });

  it('routes desktop notifications bidirectionally with strong refs, Windows focus lift, and exact chat click dispatch (v1.3.1 regression guard)', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');
    const servicePreloadSrc = readRepoFile('apps/tabby-core/electron/servicePreload.ts');
    const appSrc = readRepoFile('apps/tabby-core/renderer/App.tsx');

    assert.match(servicePreloadSrc, /class TabbyDesktopNotification extends EventTarget/);
    assert.match(servicePreloadSrc, /__tabbyNotifClicked/);
    assert.match(servicePreloadSrc, /__tabbyNonce/);
    assert.match(mainSrc, /const activeOsNotifications\s*=\s*new Map/);
    assert.match(mainSrc, /mainWindow\.webContents\.send\('tabby:focus-service',\s*svc\.id\)/);
    assert.match(mainSrc, /targetWc\.send\('tabby:notification-clicked',\s*notifId\)/);
    assert.match(mainSrc, /mainWindow\.setAlwaysOnTop\(true\)/);
    assert.match(appSrc, /window\.tabbyAPI\.onFocusService\(/);
  });

  it('routes external chat links without hijacking active chat tabs and enforces safe URL/protocol filtering (v1.3.0 regression guard)', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');

    assert.match(mainSrc, /function isSafeExternalProtocol\(/);
    assert.match(mainSrc, /function openExternalLink\(/);
    assert.match(mainSrc, /openExternalLink\(url,\s*service\.sessionPartition\)/);
    assert.match(mainSrc, /enter-html-full-screen/);
    assert.match(mainSrc, /leave-html-full-screen/);
    assert.match(mainSrc, /setDisplayMediaRequestHandler/);
    assert.match(mainSrc, /params\.dictionarySuggestions/);
    assert.match(mainSrc, /mainWindow\.on\('focus'/);
  });

  it('flushes session cookies on quit, excludes password vaults from session promotion, and hashes vault clipboard secrets (v1.2.0 regression guard)', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');

    assert.match(mainSrc, /async function flushAllSessionStores\(/);
    assert.match(mainSrc, /await ses\.cookies\.flushStore\(\)/);
    assert.match(mainSrc, /if\s*\(isVaultPartitionOrDomain\(partition,\s*cookie\.domain\)\)\s*return;/);
    assert.match(mainSrc, /!cookie\.hostOnly\s*&&\s*!cookie\.name\.startsWith\('__Host-'\)/);
    assert.match(mainSrc, /crypto\.createHash\('sha256'\)\.update\(text\)\.digest\('hex'\)/);
    assert.match(mainSrc, /function runIdleTabAutoSleep\(/);
    assert.match(mainSrc, /function isProtectedFromAutoSleep\(/);
  });

  it('enforces supply-chain SHA-512 integrity and safe PowerShell release publishing in auto-updater & CI (v1.1.0 regression guard)', () => {
    const mainSrc = readRepoFile('apps/tabby-core/electron/main.ts');
    const winWorkflow = readRepoFile('.github/workflows/build-windows.yml');

    assert.match(mainSrc, /function isTrustedGitHubHttpsUrl\(/);
    assert.match(mainSrc, /\^\[A-Za-z0-9\._-\]\+\\\.exe\$/);
    assert.match(mainSrc, /crypto\.timingSafeEqual\(actualDigest,\s*expectedDigest\)/);
    assert.doesNotMatch(mainSrc, /spawn\(destPath,[\s\S]{0,80}shell:\s*true/);
    assert.match(winWorkflow, /latest\.yml/);
    assert.match(winWorkflow, /\$LASTEXITCODE/);
    assert.doesNotMatch(winWorkflow, /^\s+"@$/m, 'Indented PowerShell here-string terminator fails in pwsh');
  });

  it('packages valid multi-size Windows icon.ico and unpacks assets from asar', () => {
    const icoPath = path.join(REPO_ROOT, 'apps/tabby-core/assets/icon.ico');
    assert.ok(fs.existsSync(icoPath), 'apps/tabby-core/assets/icon.ico must exist');
    const buf = fs.readFileSync(icoPath);
    assert.equal(buf.readUInt16LE(0), 0, 'ICO reserved header must be 0');
    assert.equal(buf.readUInt16LE(2), 1, 'ICO type must be 1');
    const count = buf.readUInt16LE(4);
    assert.ok(count >= 6, `Expected multi-size Windows ICO (>= 6 sizes), found ${count}`);

    const builderYml = readRepoFile('apps/tabby-core/electron-builder.yml');
    assert.match(builderYml, /icon:\s*assets\/icon\.ico/);
    assert.match(builderYml, /asarUnpack:[\s\S]*assets\/\*\*/);
  });

  it('contains zero personal domains, private keys, or tracked secret files', () => {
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
