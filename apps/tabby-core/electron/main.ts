import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  WebContentsView,
  Notification,
  Tray,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  nativeImage,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  Menu,
  type Rectangle,
} from 'electron';
import type {
  AppUpdateStatus,
  ServerSyncStatus,
  ServiceInstance,
  ServiceRuntimeStatus,
  TabbyWorkspaceState,
} from '@tabby/shared';

const IS_DOCKER = process.env.TABBY_DOCKER === '1';
const DATA_DIR =
  process.env.TABBY_DATA_DIR ||
  (IS_DOCKER ? '/data' : path.join(app.getPath('appData'), 'Tabby'));
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const CONFIG_DIR = path.join(DATA_DIR, 'config');
const FILES_DIR = path.join(DATA_DIR, 'shared-files');
const DOWNLOADS_DIR = IS_DOCKER ? path.join(FILES_DIR, 'Downloads') : app.getPath('downloads');
const WORKSPACE_FILE = path.join(CONFIG_DIR, 'workspace.json');
const WINDOW_STATE_FILE = path.join(CONFIG_DIR, 'window-state.json');
const SYNC_CONFIG_FILE = path.join(CONFIG_DIR, 'sync.json');
const INTERNAL_TOKEN_FILE = path.join(CONFIG_DIR, '.internal-token');
const GATEWAY_INTERNAL_URL = process.env.TABBY_GATEWAY_INTERNAL_URL || 'http://127.0.0.1:8080';

fs.mkdirSync(PROFILES_DIR, { recursive: true });
fs.mkdirSync(CONFIG_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
if (IS_DOCKER) {
  fs.mkdirSync(path.join(FILES_DIR, 'Uploads'), { recursive: true });
}

// Persist all Chromium cookies, IndexedDB & sessions in the data directory
app.setPath('userData', PROFILES_DIR);
if (process.platform === 'win32') {
  app.setAppUserModelId('com.d1same.tabby');
}

if (!IS_DOCKER) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

if (IS_DOCKER) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-dev-shm-usage');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('disable-smooth-scrolling');
}
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Capture Electron's genuine unmodified User-Agent before any per-session customization.
// Measured in 2026 Electron testing (stablyai/orca#11518): laundering the UA to byte-match stock
// Google Chrome triggers Google's Chrome-only checks (/v3/signin/rejected). Keeping Electron's
// untouched native UA on Google sessions (persist:group-google) passes Google Sign-In & 2FA,
// while non-Google sessions use a clean Chrome UA (for WhatsApp/Cloudflare) paired with the
// window.chrome.{csi,loadTimes,app} shim in servicePreload.ts.
const NATIVE_ELECTRON_UA = app.userAgentFallback;

function buildChromeUserAgent(): string {
  const chromeVersion = process.versions.chrome || '156.0.8078.109';
  if (process.platform === 'win32') {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  }
  if (process.platform === 'darwin') {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

const CHROME_UA = buildChromeUserAgent();

function getUserAgentForPartition(partition: string): string {
  return isGoogleSessionPartition(partition) ? NATIVE_ELECTRON_UA : CHROME_UA;
}

function extractOtpCode(title: string, body: string): string | null {
  const combined = `${title} ${body}`;
  const hasContext =
    /\b(code|otp|pin|passcode|verification|verify|2fa|mfa|security|login|sign[\s-]?in|confirm|token|one[\s-]?time|auth)\b/i.test(
      combined
    );
  const prefixed = combined.match(/\bG-(\d{6})\b/);
  if (prefixed) return prefixed[1];
  if (!hasContext) return null;
  const hyphenated = combined.match(/(?<!\d)(\d{3})[-\s](\d{3})(?!\d|\.\d)/);
  if (hyphenated) return `${hyphenated[1]}${hyphenated[2]}`;
  const digits = combined.match(/(?<!\d)(\d{4,8})(?!\d|\.\d)/);
  if (digits) return digits[1];
  return null;
}

function isGoogleAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'accounts.google.com' || host === 'accounts.youtube.com' || host === 'oauth2.googleapis.com') {
      return true;
    }
    if ((host === 'google.com' || host.endsWith('.google.com')) && /^\/(gsi|o\/oauth2|signin|ServiceLogin)/i.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isGoogleSessionPartition(partition: string): boolean {
  return partition === 'persist:group-google';
}

function createStarterState(): TabbyWorkspaceState {
  const now = new Date().toISOString();
  const services: ServiceInstance[] = [
    {
      id: 'svc-whatsapp',
      presetId: 'whatsapp',
      name: 'WhatsApp',
      url: 'https://web.whatsapp.com',
      category: 'messaging',
      workspaceIds: ['all', 'chats'],
      accentColor: '#25D366',
      iconKey: 'whatsapp',
      sessionPartition: 'persist:service-whatsapp',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 0,
      createdAt: now,
    },
    {
      id: 'svc-telegram',
      presetId: 'telegram',
      name: 'Telegram',
      url: 'https://web.telegram.org/k/',
      category: 'messaging',
      workspaceIds: ['all', 'chats'],
      accentColor: '#2AABEE',
      iconKey: 'telegram',
      sessionPartition: 'persist:service-telegram',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 1,
      createdAt: now,
    },
    {
      id: 'svc-google-messages',
      presetId: 'google-messages',
      name: 'Android SMS',
      url: 'https://messages.google.com/web',
      category: 'messaging',
      workspaceIds: ['all', 'chats'],
      accentColor: '#3B82F6',
      iconKey: 'sms',
      sessionPartition: 'persist:group-google',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 2,
      createdAt: now,
    },
    {
      id: 'svc-discord',
      presetId: 'discord',
      name: 'Discord',
      url: 'https://discord.com/app',
      category: 'messaging',
      workspaceIds: ['all', 'chats'],
      accentColor: '#5865F2',
      iconKey: 'discord',
      sessionPartition: 'persist:service-discord',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 3,
      createdAt: now,
    },
    {
      id: 'svc-gmail',
      presetId: 'gmail',
      name: 'Gmail',
      url: 'https://mail.google.com',
      category: 'mail-calendar',
      workspaceIds: ['all', 'mail'],
      accentColor: '#EA4335',
      iconKey: 'gmail',
      sessionPartition: 'persist:group-google',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 4,
      createdAt: now,
    },
    {
      id: 'svc-google-calendar',
      presetId: 'google-calendar',
      name: 'Calendar',
      url: 'https://calendar.google.com',
      category: 'mail-calendar',
      workspaceIds: ['all', 'mail'],
      accentColor: '#4285F4',
      iconKey: 'calendar',
      sessionPartition: 'persist:group-google',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 5,
      createdAt: now,
    },
    {
      id: 'svc-x',
      presetId: 'x',
      name: 'X',
      url: 'https://x.com/home',
      category: 'social',
      workspaceIds: ['all', 'social'],
      accentColor: '#E7E9EA',
      iconKey: 'x',
      sessionPartition: 'persist:service-x',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 6,
      createdAt: now,
    },
    {
      id: 'svc-home-assistant',
      presetId: 'home-assistant',
      name: 'Home Assistant',
      url: 'http://homeassistant.local:8123',
      category: 'home-tools',
      workspaceIds: ['all', 'home'],
      accentColor: '#18BCF2',
      iconKey: 'home-assistant',
      sessionPartition: 'persist:service-home-assistant',
      muted: false,
      notificationsEnabled: true,
      pinned: true,
      zoomFactor: 1,
      order: 7,
      createdAt: now,
    },
  ];

  return {
    version: 1,
    workspaces: [
      { id: 'all', name: 'All Apps', icon: 'grid', order: 0 },
      { id: 'chats', name: 'Chats', icon: 'message', order: 1 },
      { id: 'mail', name: 'Mail & Cal', icon: 'mail', order: 2 },
      { id: 'social', name: 'Social', icon: 'compass', order: 3 },
      { id: 'home', name: 'Home & Sites', icon: 'home', order: 4 },
    ],
    services,
    activeWorkspaceId: 'all',
    activeServiceId: services[0].id,
    sidebarCollapsed: true,
    showTopBar: false,
    dndEnabled: false,
    theme: 'dark',
  };
}

let workspaceState: TabbyWorkspaceState;
let mainWindow: BrowserWindow | null = null;
let contentBounds: Rectangle = { x: 56, y: 0, width: 1200, height: 800 };
let contentVisible = true;
let activeViewServiceId: string | null = null;

const serviceViews = new Map<string, WebContentsView>();
const runtimeStatuses = new Map<string, ServiceRuntimeStatus>();
const configuredPartitions = new Set<string>();
const webContentsToServiceId = new Map<number, string>();

function writeWorkspaceFile(next: TabbyWorkspaceState): void {
  const tmp = `${WORKSPACE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, WORKSPACE_FILE);
}

function loadWorkspaceState(): TabbyWorkspaceState {
  if (fs.existsSync(WORKSPACE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')) as TabbyWorkspaceState;
      if (Array.isArray(parsed.services) && Array.isArray(parsed.workspaces)) {
        return parsed;
      }
    } catch {
      // fall through to starter state
    }
  }
  const initial = createStarterState();
  writeWorkspaceFile(initial);
  return initial;
}

let scheduleSyncPushHook: (() => void) | null = null;
let lastWrittenWorkspaceUpdatedAt = '';
let pendingDeferredSaveTimer: NodeJS.Timeout | null = null;

function flushDeferredWorkspaceSave(): void {
  if (pendingDeferredSaveTimer) {
    clearTimeout(pendingDeferredSaveTimer);
    pendingDeferredSaveTimer = null;
    writeWorkspaceFile(workspaceState);
  }
}

function saveWorkspaceState(
  next: TabbyWorkspaceState,
  options?: { skipSyncPush?: boolean; deferDiskWrite?: boolean }
): void {
  const stamped: TabbyWorkspaceState = options?.skipSyncPush
    ? next
    : { ...next, updatedAt: new Date().toISOString() };
  workspaceState = stamped;
  lastWrittenWorkspaceUpdatedAt = stamped.updatedAt || '';
  if (options?.deferDiskWrite) {
    if (pendingDeferredSaveTimer) clearTimeout(pendingDeferredSaveTimer);
    pendingDeferredSaveTimer = setTimeout(() => {
      pendingDeferredSaveTimer = null;
      writeWorkspaceFile(workspaceState);
    }, 450);
  } else {
    if (pendingDeferredSaveTimer) {
      clearTimeout(pendingDeferredSaveTimer);
      pendingDeferredSaveTimer = null;
    }
    writeWorkspaceFile(stamped);
  }
  if (!options?.skipSyncPush && scheduleSyncPushHook) {
    scheduleSyncPushHook();
  }
}

workspaceState = loadWorkspaceState();
lastWrittenWorkspaceUpdatedAt = workspaceState.updatedAt || '';

const serviceLastActiveAt = new Map<string, number>();

// Security: Never promote session-only cookies for password managers / vaults so vault lock timeouts remain enforced
const NEVER_PERSIST_SESSION_COOKIE_DOMAINS = [
  'bitwarden.com',
  'bitwarden.eu',
  'vaultwarden',
  '1password.com',
  'lastpass.com',
  'dashlane.com',
  'proton.me',
  'proton.ch',
  'keepass',
];

function isVaultService(service: ServiceInstance | undefined | null): boolean {
  if (!service) return false;
  if (service.presetId === 'bitwarden' || service.iconKey === 'bitwarden') return true;
  try {
    const host = new URL(service.url).hostname.toLowerCase();
    return host.includes('bitwarden') || host.includes('vaultwarden');
  } catch {
    return false;
  }
}

function isVaultPartitionOrDomain(partition: string, cookieDomain?: string): boolean {
  if (partition.toLowerCase().includes('bitwarden') || partition.toLowerCase().includes('vault')) {
    return true;
  }
  if (workspaceState.services.some((s) => s.sessionPartition === partition && isVaultService(s))) {
    return true;
  }
  if (cookieDomain) {
    const clean = cookieDomain.replace(/^\./, '').toLowerCase();
    return NEVER_PERSIST_SESSION_COOKIE_DOMAINS.some(
      (blocked) => clean === blocked || clean.endsWith(`.${blocked}`) || clean.includes('vaultwarden')
    );
  }
  return false;
}

const persistingCookieKeys = new Set<string>();
const SESSION_COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

async function flushAllSessionStores(timeoutMs = 1800): Promise<void> {
  const partitions = Array.from(configuredPartitions);
  if (partitions.length === 0) return;
  const tasks = partitions.map(async (partition) => {
    try {
      const ses = session.fromPartition(partition);
      ses.flushStorageData();
      await ses.cookies.flushStore();
    } catch {
      // ignore individual session flush errors on shutdown
    }
  });
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// Vault clipboard auto-clear: stores ONLY SHA-256 digest of copied secret (never plaintext in RAM)
let vaultClipboardTimer: NodeJS.Timeout | null = null;
let vaultClipboardHash: string | null = null;

async function clearVaultClipboardIfUnchanged(): Promise<void> {
  if (vaultClipboardTimer) {
    clearTimeout(vaultClipboardTimer);
    vaultClipboardTimer = null;
  }
  if (!vaultClipboardHash) return;
  const expected = vaultClipboardHash;
  vaultClipboardHash = null;
  try {
    const current = await Promise.resolve(clipboard.readText());
    if (current) {
      const currentHash = crypto.createHash('sha256').update(current).digest('hex');
      if (currentHash === expected) {
        clipboard.clear();
      }
    }
  } catch {
    // ignore clipboard read errors
  }
}

function scheduleVaultClipboardClear(): void {
  const clearSec = workspaceState.clipboardAutoClearSeconds ?? 45;
  if (clearSec <= 0) return;
  setTimeout(() => {
    void (async () => {
      try {
        const text = await Promise.resolve(clipboard.readText());
        if (!text) return;
        if (vaultClipboardTimer) clearTimeout(vaultClipboardTimer);
        vaultClipboardHash = crypto.createHash('sha256').update(text).digest('hex');
        vaultClipboardTimer = setTimeout(() => {
          void clearVaultClipboardIfUnchanged();
        }, clearSec * 1000);
      } catch {
        // ignore clipboard read errors
      }
    })();
  }, 150);
}

function uniqueDownloadPath(fileName: string): string {
  const safe = path.basename(fileName || 'download.bin').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_');
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = safe;
  let i = 1;
  while (fs.existsSync(path.join(DOWNLOADS_DIR, candidate))) {
    candidate = `${stem} (${i})${ext}`;
    i += 1;
  }
  return path.join(DOWNLOADS_DIR, candidate);
}

function configurePartitionSession(partition: string): Electron.Session {
  const ses = session.fromPartition(partition);
  if (configuredPartitions.has(partition)) return ses;
  configuredPartitions.add(partition);

  // Keep Electron's native untouched UA on Google sessions; use clean Chrome UA on other sessions.
  ses.setUserAgent(getUserAgentForPartition(partition));

  // Optional "Keep Session Cookies Across Restarts": promotes session-only cookies to 30-day persistent cookies
  // while strictly preserving Secure/HttpOnly/SameSite/HostOnly invariants and excluding password vaults.
  ses.cookies.on('changed', (_event, cookie, cause, removed) => {
    if (workspaceState.keepSessionCookies === false) return;
    if (removed || cause !== 'explicit' || !cookie.session || cookie.expirationDate) return;
    if (!cookie.domain || !cookie.name) return;
    if (isVaultPartitionOrDomain(partition, cookie.domain)) return;

    const cleanDomain = cookie.domain.replace(/^\./, '');
    if (!cleanDomain) return;
    const dedupeKey = `${partition}|${cleanDomain}|${cookie.path || '/'}|${cookie.name}`;
    if (persistingCookieKeys.has(dedupeKey)) return;
    persistingCookieKeys.add(dedupeKey);

    const protocol = cookie.secure ? 'https' : 'http';
    const cookiePath = cookie.path || '/';
    const cookieUrl = `${protocol}://${cleanDomain}${cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`}`;
    const details: Electron.CookiesSetDetails = {
      url: cookieUrl,
      name: cookie.name,
      value: cookie.value,
      path: cookiePath,
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly),
      sameSite: cookie.sameSite,
      expirationDate: Math.floor(Date.now() / 1000) + SESSION_COOKIE_TTL_SECONDS,
    };
    // Preserve strict host-only scoping (never widen a host-only or __Host- cookie to subdomains)
    if (!cookie.hostOnly && !cookie.name.startsWith('__Host-')) {
      details.domain = cookie.domain;
    }

    ses.cookies
      .set(details)
      .catch(() => {
        // ignore cookies rejected by browser prefix/SameSite rules
      })
      .finally(() => {
        setTimeout(() => persistingCookieKeys.delete(dedupeKey), 2000);
      });
  });

  ses.setPermissionRequestHandler((wc, permission, callback) => {
    if (permission === 'notifications') {
      callback(!workspaceState.dndEnabled);
      return;
    }
    if (permission === 'clipboard-sanitized-write') {
      const svcId = webContentsToServiceId.get(wc.id);
      const svc = svcId ? workspaceState.services.find((s) => s.id === svcId) : undefined;
      if (isVaultService(svc)) {
        scheduleVaultClipboardClear();
      }
      callback(true);
      return;
    }
    const allowed = new Set([
      'media',
      'mediaKeySystem',
      'clipboard-read',
      'clipboard-sanitized-write',
      'fullscreen',
      'display-capture',
      'pointerLock',
      'idle-detection',
      'speaker-selection',
      'openExternal',
      'publickey-credentials-get',
      'publickey-credentials-create',
    ]);
    callback(allowed.has(permission));
  });

  // Enable feature detection for Passkeys / Windows Hello / hardware FIDO2 security keys (hid/serial/usb)
  ses.setPermissionCheckHandler((_wc, permission) => {
    if (permission === 'notifications') {
      return !workspaceState.dndEnabled;
    }
    const allowedChecks = new Set([
      'media',
      'mediaKeySystem',
      'clipboard-read',
      'clipboard-sanitized-write',
      'fullscreen',
      'display-capture',
      'pointerLock',
      'idle-detection',
      'speaker-selection',
      'hid',
      'serial',
      'usb',
      'publickey-credentials-get',
      'publickey-credentials-create',
    ]);
    return allowedChecks.has(permission);
  });

  // Enable screen sharing in Discord, Google Meet, WhatsApp, Slack, and Teams via explicit user picker (never silent!)
  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    ses.setDisplayMediaRequestHandler((_request, callback) => {
      void (async () => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
          if (!sources || sources.length === 0) {
            callback({});
            return;
          }
          let resolved = false;
          const finish = (choice: Electron.Streams) => {
            if (resolved) return;
            resolved = true;
            callback(choice);
          };
          const screens = sources.filter((s) => s.id.startsWith('screen:'));
          const windows = sources.filter((s) => !s.id.startsWith('screen:')).slice(0, 14);
          const items: Electron.MenuItemConstructorOptions[] = [
            { label: 'Share Screen — Pick Source', enabled: false },
            { type: 'separator' },
            ...screens.map((src) => ({
              label: `Screen: ${src.name}`,
              click: () => finish({ video: src }),
            })),
            ...(windows.length > 0 ? [{ type: 'separator' as const }] : []),
            ...windows.map((src) => ({
              label: `Window: ${src.name.slice(0, 64)}`,
              click: () => finish({ video: src }),
            })),
            { type: 'separator' },
            { label: 'Cancel Screen Share', click: () => finish({}) },
          ];
          const picker = Menu.buildFromTemplate(items);
          picker.popup({
            window: mainWindow ?? undefined,
            callback: () => {
              // If user clicked outside to dismiss without picking, deny cleanly
              setTimeout(() => finish({}), 50);
            },
          });
        } catch {
          callback({});
        }
      })();
    });
  }

  ses.on('will-download', (_event, item) => {
    const dest = uniqueDownloadPath(item.getFilename());
    item.setSavePath(dest);
    item.once('done', (_doneEvt, state) => {
      if (state === 'completed') {
        const rel = path.relative(FILES_DIR, dest).replace(/\\/g, '/');
        mainWindow?.webContents.send('tabby:download-complete', {
          fileName: path.basename(dest),
          path: rel,
          ...(!IS_DOCKER ? { absPath: dest } : {}),
        });
        if (process.env.TABBY_DOCKER === '1') {
          const token = readInternalToken();
          fetch(`${GATEWAY_INTERNAL_URL}/api/file-picker/download-ready`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { 'x-tabby-internal-token': token } : {}),
            },
            body: JSON.stringify({ path: rel }),
          }).catch(() => {});
        }
      }
    });
  });

  return ses;
}

function emitRuntimeStatus(serviceId: string): void {
  const status = runtimeStatuses.get(serviceId);
  if (status && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:runtime-update', status);
  }
}

function getOrCreateRuntimeStatus(service: ServiceInstance): ServiceRuntimeStatus {
  let existing = runtimeStatuses.get(service.id);
  if (!existing) {
    existing = {
      serviceId: service.id,
      loaded: false,
      loading: false,
      title: service.name,
      currentUrl: service.url,
      unreadCount: 0,
      hasUnreadDot: false,
      canGoBack: false,
      canGoForward: false,
    };
    runtimeStatuses.set(service.id, existing);
  }
  return existing;
}

function isAllowedWebUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function assertMainWindowSender(event: Electron.IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
    throw new Error('Unauthorized IPC caller');
  }
  const frameUrl = event.senderFrame?.url || '';
  const devUrl = process.env.TABBY_DEV_URL;
  const isAllowedShellFrame =
    event.senderFrame === mainWindow.webContents.mainFrame &&
    (frameUrl.startsWith('file://') || (devUrl ? frameUrl.startsWith(devUrl) : false));
  if (!isAllowedShellFrame) {
    throw new Error('Unauthorized IPC frame origin');
  }
}

const MAX_ICON_BYTES = 256 * 1024;
const iconFetchInFlight = new Set<string>();

function matchKnownBrandIconKey(rawUrl: string): string | null {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
    if (host === 'chatgpt.com' || host === 'chat.openai.com') return 'chatgpt';
    if (host === 'claude.ai') return 'claude';
    if (host === 'gemini.google.com') return 'gemini';
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
    if (host === 'reddit.com' || host.endsWith('.reddit.com')) return 'reddit';
    if (host === 'slack.com' || host.endsWith('.slack.com')) return 'slack';
    if (host === 'open.spotify.com' || host === 'spotify.com') return 'music';
    if (host === 'discord.com' || host.endsWith('.discord.com')) return 'discord';
    if (host === 'web.whatsapp.com' || host === 'whatsapp.com') return 'whatsapp';
    if (host === 'web.telegram.org' || host === 'telegram.org') return 'telegram';
    if (host === 'x.com' || host === 'twitter.com') return 'x';
    if (host === 'mail.google.com') return 'gmail';
    if (host === 'calendar.google.com') return 'calendar';
    if (host === 'messages.google.com') return 'sms';
    if (host === 'drive.google.com' || host === 'docs.google.com') return 'drive';
    if (host === 'notion.so' || host.endsWith('.notion.so')) return 'notion';
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
    if (host === 'netflix.com' || host.endsWith('.netflix.com')) return 'netflix';
    if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) return 'twitch';
    if (
      host === 'bitwarden.com' ||
      host.endsWith('.bitwarden.com') ||
      host.endsWith('.bitwarden.eu') ||
      host.includes('vaultwarden')
    ) {
      return 'bitwarden';
    }
    return null;
  } catch {
    return null;
  }
}

function detectSafeImageMime(buf: Buffer, contentTypeHeader: string): string | null {
  if (buf.length < 32 || buf.length > MAX_ICON_BYTES) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  // WebP
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  // ICO / CUR
  if (buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  // SVG (only allow clean static SVG without scripts or event handlers)
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  if (
    (contentTypeHeader.toLowerCase().includes('svg') || head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) &&
    !/<script\b|javascript:|on[a-z]+\s*=/i.test(buf.toString('utf8'))
  ) {
    return 'image/svg+xml';
  }
  return null;
}

function scoreFaviconCandidate(url: string, rel = '', sizes = ''): number {
  let score = 0;
  const lowerUrl = url.toLowerCase();
  const lowerRel = rel.toLowerCase();
  if (lowerRel.includes('apple-touch-icon')) score += 110;
  else if (lowerRel.includes('manifest')) score += 95;
  else if (lowerRel.includes('icon')) score += 45;
  if (lowerUrl.endsWith('.svg') || lowerUrl.includes('.svg?')) score += 95;
  else if (lowerUrl.endsWith('.png') || lowerUrl.includes('.png?')) score += 55;
  else if (lowerUrl.endsWith('.webp') || lowerUrl.includes('.webp?')) score += 50;
  else if (lowerUrl.endsWith('.ico') || lowerUrl.includes('.ico?')) score += 15;

  const sizeMatch = sizes.match(/(\d+)\s*x\s*(\d+)/i);
  if (sizeMatch) {
    const dim = Number(sizeMatch[1]) || 0;
    if (dim >= 128) score += 90;
    else if (dim >= 64) score += 70;
    else if (dim >= 32) score += 35;
    else if (dim > 0 && dim <= 16) score -= 20;
  }
  return score;
}

async function fetchIconAsDataUrl(ses: Electron.Session, iconUrl: string): Promise<string | null> {
  if (!isAllowedWebUrl(iconUrl)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await ses.fetch(iconUrl, {
      signal: controller.signal,
      headers: { Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5' },
    });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_ICON_BYTES) return null;
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength > MAX_ICON_BYTES || arrayBuf.byteLength < 32) return null;
    const buf = Buffer.from(arrayBuf);
    const mime = detectSafeImageMime(buf, res.headers.get('content-type') || '');
    if (!mime) return null;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function extractManifestIcons(ses: Electron.Session, manifestUrl: string): Promise<Array<{ url: string; score: number }>> {
  if (!isAllowedWebUrl(manifestUrl)) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await ses.fetch(manifestUrl, {
      signal: controller.signal,
      headers: { Accept: 'application/manifest+json,application/json;q=0.9,*/*;q=0.5' },
    });
    if (!res.ok) return [];
    const text = (await res.text()).slice(0, 32 * 1024);
    const json = JSON.parse(text) as { icons?: Array<{ src?: string; sizes?: string }> };
    if (!Array.isArray(json.icons)) return [];
    const out: Array<{ url: string; score: number }> = [];
    for (const ic of json.icons.slice(0, 10)) {
      if (typeof ic?.src !== 'string' || !ic.src || ic.src.startsWith('data:')) continue;
      try {
        const resolved = new URL(ic.src, res.url || manifestUrl).toString();
        if (isAllowedWebUrl(resolved)) {
          out.push({ url: resolved, score: scoreFaviconCandidate(resolved, 'manifest', String(ic.sizes || '')) });
        }
      } catch {
        // ignore invalid icon src
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function extractHtmlIconCandidates(ses: Electron.Session, pageUrl: string): Promise<Array<{ url: string; score: number }>> {
  if (!isAllowedWebUrl(pageUrl)) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await ses.fetch(pageUrl, {
      signal: controller.signal,
      headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    });
    if (!res.ok) return [];
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.includes('html') && !ct.includes('xml')) return [];
    const html = (await res.text()).slice(0, 96 * 1024);
    const baseUrl = res.url || pageUrl;
    const results: Array<{ url: string; score: number }> = [];
    let manifestHref: string | null = null;
    const linkRe = /<link\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(html)) !== null) {
      const tag = m[0];
      const rel = tag.match(/\brel\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i)?.[1] ||
        tag.match(/\brel\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i)?.[2] || '';
      const href = tag.match(/\bhref\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i)?.[1] ||
        tag.match(/\bhref\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i)?.[2];
      if (!href || href.startsWith('data:')) continue;
      if (/^manifest$/i.test(rel.trim()) && !manifestHref) {
        manifestHref = href;
        continue;
      }
      if (!/icon/i.test(rel)) continue;
      const sizes = tag.match(/\bsizes\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i)?.[1] || '';
      try {
        const resolved = new URL(href, baseUrl).toString();
        if (isAllowedWebUrl(resolved)) {
          results.push({ url: resolved, score: scoreFaviconCandidate(resolved, rel, sizes) });
        }
      } catch {
        // ignore invalid href
      }
    }
    if (manifestHref) {
      try {
        const manifestUrl = new URL(manifestHref, baseUrl).toString();
        const manifestIcons = await extractManifestIcons(ses, manifestUrl);
        results.push(...manifestIcons);
      } catch {
        // ignore invalid manifest href
      }
    }
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBestSiteIconDataUrl(
  ses: Electron.Session,
  targetUrl: string,
  extraCandidates: Array<{ url: string; rel?: string; sizes?: string }> = [],
  includeHtmlScan = true
): Promise<string | null> {
  if (!isAllowedWebUrl(targetUrl)) return null;
  const scored: Array<{ url: string; score: number }> = [];

  for (const c of extraCandidates) {
    if (isAllowedWebUrl(c.url)) {
      scored.push({ url: c.url, score: scoreFaviconCandidate(c.url, c.rel, c.sizes) + 20 });
    }
  }

  if (includeHtmlScan || scored.length === 0) {
    const fromHtml = await extractHtmlIconCandidates(ses, targetUrl);
    scored.push(...fromHtml);
  }

  try {
    const parsed = new URL(targetUrl);
    const origin = parsed.origin;
    scored.push({ url: `${origin}/apple-touch-icon.png`, score: 65 });
    scored.push({ url: `${origin}/favicon.svg`, score: 60 });
    scored.push({ url: `${origin}/favicon-32x32.png`, score: 45 });
    scored.push({ url: `${origin}/favicon.png`, score: 40 });
    scored.push({ url: `${origin}/favicon.ico`, score: 15 });

    // High-res fallbacks for public internet domains (e.g., sites behind Cloudflare before first render)
    if (!isPrivateLanHost(targetUrl) && parsed.hostname.includes('.')) {
      scored.push({
        url: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(parsed.hostname)}&sz=128`,
        score: 8,
      });
      scored.push({
        url: `https://icons.duckduckgo.com/ip3/${encodeURIComponent(parsed.hostname)}.ico`,
        score: 4,
      });
    }
  } catch {
    // ignore invalid URL
  }

  const seen = new Set<string>();
  const ordered = scored
    .sort((a, b) => b.score - a.score)
    .filter((item) => {
      if (seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    });

  for (const candidate of ordered.slice(0, 10)) {
    const dataUrl = await fetchIconAsDataUrl(ses, candidate.url);
    if (dataUrl) return dataUrl;
  }
  return null;
}

async function discoverAndPersistServiceIcon(
  serviceId: string,
  extraCandidates: Array<{ url: string; rel?: string; sizes?: string }> = [],
  forceRefresh = false
): Promise<void> {
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc) return;
  if (!forceRefresh && svc.iconKey !== 'globe' && svc.presetId !== 'custom') return;
  if (!forceRefresh && svc.customIconUrl && extraCandidates.length === 0) return;

  // Upgrade custom URLs that match a crisp built-in brand icon (e.g., youtube.com, chatgpt.com)
  if (svc.iconKey === 'globe' && !svc.customIconUrl) {
    const knownKey = matchKnownBrandIconKey(svc.url);
    if (knownKey) {
      svc.iconKey = knownKey;
      saveWorkspaceState(workspaceState);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:state-updated', workspaceState);
      }
      return;
    }
  }

  if (iconFetchInFlight.has(serviceId)) return;
  iconFetchInFlight.add(serviceId);

  try {
    const ses = configurePartitionSession(svc.sessionPartition);
    const dataUrl = await resolveBestSiteIconDataUrl(
      ses,
      svc.url,
      extraCandidates,
      extraCandidates.length === 0 || forceRefresh
    );
    if (dataUrl) {
      const currentSvc = workspaceState.services.find((s) => s.id === serviceId);
      if (!currentSvc) return;
      if (currentSvc.customIconUrl !== dataUrl) {
        currentSvc.customIconUrl = dataUrl;
        saveWorkspaceState(workspaceState);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tabby:state-updated', workspaceState);
        }
      }
    }
  } finally {
    iconFetchInFlight.delete(serviceId);
  }
}

let fullscreenServiceId: string | null = null;

function isSafeExternalProtocol(rawUrl: string): boolean {
  return /^(mailto:[^\s<>"{}|\\^`]{3,320}|tel:[+0-9().\- ]{3,32})$/i.test(rawUrl.trim());
}

function getRegistrableDomain(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  if (['co.uk', 'com.au', 'co.jp', 'com.br', 'co.in'].includes(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function isSameAppOrOrigin(targetUrl: string, serviceUrl: string, partition: string): boolean {
  try {
    const t = new URL(targetUrl);
    const s = new URL(serviceUrl);
    if (t.origin === s.origin) return true;
    const tDom = getRegistrableDomain(t.hostname);
    const sDom = getRegistrableDomain(s.hostname);
    if (tDom && tDom === sDom) return true;
    // Keep Google Workspace / Docs / Drive / Calendar links inside shared Google sessions when navigated from Google
    if (
      isGoogleSessionPartition(partition) &&
      (tDom === 'google.com' || t.hostname.endsWith('.googleusercontent.com'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function openExternalLink(url: string, partition: string): void {
  if (isSafeExternalProtocol(url)) {
    if (!IS_DOCKER) {
      void shell.openExternal(url).catch(() => {});
    }
    return;
  }
  if (!isAllowedWebUrl(url)) return;
  if (!IS_DOCKER && workspaceState.externalLinkMode !== 'popup') {
    void shell.openExternal(url).catch(() => {});
    return;
  }
  openPopupWindow(url, partition);
}

function openPopupWindow(url: string, partition: string): void {
  if (!isAllowedWebUrl(url)) return;
  configurePartitionSession(partition);
  const popup = new BrowserWindow({
    width: 1080,
    height: 780,
    backgroundColor: '#0c0f14',
    autoHideMenuBar: true,
    icon: getWindowIconPath(),
    webPreferences: {
      partition,
      preload: path.join(__dirname, 'servicePreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  const pwc = popup.webContents;
  pwc.setUserAgent(getUserAgentForPartition(partition));
  pwc.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedWebUrl(targetUrl)) {
      event.preventDefault();
    }
  });
  pwc.setWindowOpenHandler(({ url: childUrl }) => {
    if (isAllowedWebUrl(childUrl)) {
      pwc.loadURL(childUrl).catch(() => {});
    }
    return { action: 'deny' };
  });
  pwc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.control || input.meta;
    const key = input.key.toLowerCase();
    if (mod && !input.alt && key === 'w') {
      event.preventDefault();
      popup.close();
    } else if ((mod && !input.alt && key === 'r') || key === 'f5') {
      event.preventDefault();
      if (input.shift) pwc.reloadIgnoringCache();
      else pwc.reload();
    }
  });
  pwc.on('context-menu', (_e, params) => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    if (params.linkURL && isAllowedWebUrl(params.linkURL)) {
      if (!IS_DOCKER) {
        items.push({
          label: 'Open Link in Default Browser',
          click: () => void shell.openExternal(params.linkURL).catch(() => {}),
        });
      }
      items.push({ label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) });
      items.push({ type: 'separator' });
    }
    if (params.selectionText) items.push({ role: 'copy' });
    if (params.isEditable) items.push({ role: 'cut' }, { role: 'paste' }, { role: 'selectAll' });
    items.push(
      { type: 'separator' },
      { label: 'Back', enabled: pwc.navigationHistory.canGoBack(), click: () => pwc.navigationHistory.goBack() },
      { label: 'Forward', enabled: pwc.navigationHistory.canGoForward(), click: () => pwc.navigationHistory.goForward() },
      { label: 'Reload', click: () => pwc.reload() },
      { label: 'Copy Page URL', click: () => clipboard.writeText(pwc.getURL()) },
      ...(!IS_DOCKER
        ? [
            {
              label: 'Open Page in Default Browser',
              click: () => {
                const cur = pwc.getURL();
                if (isAllowedWebUrl(cur)) void shell.openExternal(cur).catch(() => {});
              },
            },
          ]
        : [])
    );
    Menu.buildFromTemplate(items).popup({ window: popup });
  });
  pwc.loadURL(url).catch(() => {});
}

/**
 * Intercepts <input type="file"> dialogs inside Docker via Chromium DevTools Protocol
 * so clicking Attach/Upload in WhatsApp, Telegram, Discord, Gmail, or SMS opens the
 * user's OWN computer's File Explorer instead of a Linux VM dialog.
 * Never attaches CDP while on Google Sign-In pages so accounts.google.com never sees a debugger.
 */
function attachRemoteFilePicker(wc: Electron.WebContents, service: ServiceInstance): void {
  if (process.env.TABBY_DOCKER !== '1') return;

  const detachIfAttached = () => {
    if (wc.isDestroyed()) return;
    try {
      if (wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {
      // ignore
    }
  };

  const enableInterception = async () => {
    if (wc.isDestroyed()) return;
    const currentUrl = wc.getURL() || service.url;
    if (isGoogleAuthUrl(currentUrl)) {
      detachIfAttached();
      return;
    }
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3');
      }
      await wc.debugger.sendCommand('Page.enable');
      await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
    } catch {
      // ignore if view closed during startup
    }
  };

  wc.debugger.on('message', async (_event, method, params) => {
    if (method !== 'Page.fileChooserOpened') return;
    const backendNodeId = typeof params?.backendNodeId === 'number' ? params.backendNodeId : undefined;
    if (backendNodeId === undefined) return;
    const multiple = params?.mode === 'selectMultiple';

    // Best-effort read of the <input accept="..."> attribute for native OS file filters
    let accept = '';
    try {
      const desc = (await wc.debugger.sendCommand('DOM.describeNode', { backendNodeId })) as {
        node?: { attributes?: string[] };
      };
      const attrs = desc?.node?.attributes;
      if (Array.isArray(attrs)) {
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if (attrs[i]?.toLowerCase() === 'accept') {
            accept = String(attrs[i + 1] || '');
            break;
          }
        }
      }
    } catch {
      // accept filter is optional
    }

    try {
      const token = readInternalToken();
      const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/file-picker/request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'x-tabby-internal-token': token } : {}),
        },
        body: JSON.stringify({
          serviceId: service.id,
          serviceName: service.name,
          multiple,
          accept,
        }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { cancelled?: boolean; paths?: string[] };
      if (data.cancelled || !Array.isArray(data.paths) || data.paths.length === 0) return;

      // Containment check: only ever inject verified files inside FILES_DIR
      const rootPrefix = FILES_DIR.endsWith(path.sep) ? FILES_DIR : `${FILES_DIR}${path.sep}`;
      const absPaths: string[] = [];
      for (const rel of data.paths) {
        if (typeof rel !== 'string') continue;
        const resolved = path.resolve(FILES_DIR, rel);
        if (resolved.startsWith(rootPrefix) && fs.existsSync(resolved)) {
          absPaths.push(resolved);
        }
      }

      if (absPaths.length > 0 && !wc.isDestroyed() && wc.debugger.isAttached()) {
        await wc.debugger.sendCommand('DOM.setFileInputFiles', {
          files: absPaths,
          backendNodeId,
        });
      }
    } catch {
      // ignore cancelled/disconnected requests
    }
  });

  wc.on('did-start-navigation', (_e, targetUrl, _inPlace, isMainFrame) => {
    if (isMainFrame && isGoogleAuthUrl(targetUrl)) {
      detachIfAttached();
    }
  });
  wc.on('did-finish-load', () => {
    void enableInterception();
  });
}

const TRANSIENT_NETWORK_ERRORS = new Set([
  -2, // ERR_FAILED
  -7, // ERR_TIMED_OUT
  -21, // ERR_NETWORK_CHANGED
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -109, // ERR_ADDRESS_UNREACHABLE
  -118, // ERR_CONNECTION_TIMED_OUT
  -137, // ERR_NAME_RESOLUTION_FAILED
]);
const RETRY_DELAYS_SEC = [3, 6, 12, 20, 30];
const failedServiceUrls = new Map<string, string>();
const serviceRetryTimers = new Map<string, NodeJS.Timeout>();
const serviceRetryAttempts = new Map<string, number>();

function clearServiceRetry(serviceId: string): void {
  const timer = serviceRetryTimers.get(serviceId);
  if (timer) {
    clearTimeout(timer);
    serviceRetryTimers.delete(serviceId);
  }
}

function reloadServiceView(service: ServiceInstance, wc: Electron.WebContents, ignoreCache = false): void {
  if (wc.isDestroyed()) return;
  clearServiceRetry(service.id);
  const current = wc.getURL();
  const failedUrl = failedServiceUrls.get(service.id);
  if (!current || current.startsWith('data:') || current === 'about:blank') {
    const target = failedUrl && isAllowedWebUrl(failedUrl) ? failedUrl : service.url;
    if (isAllowedWebUrl(target)) {
      serviceRetryAttempts.delete(service.id);
      wc.loadURL(target, ignoreCache ? { extraHeaders: 'pragma: no-cache\n' } : undefined).catch(() => {});
      return;
    }
  }
  if (ignoreCache) wc.reloadIgnoringCache();
  else wc.reload();
}

function ensureServiceView(service: ServiceInstance): WebContentsView {
  const existing = serviceViews.get(service.id);
  if (existing) return existing;

  configurePartitionSession(service.sessionPartition);

  const view = new WebContentsView({
    webPreferences: {
      partition: service.sessionPartition,
      preload: path.join(__dirname, 'servicePreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false,
    },
  });

  view.setBackgroundColor('#0c0f14');
  const wc = view.webContents;
  wc.setUserAgent(getUserAgentForPartition(service.sessionPartition));
  wc.setAudioMuted(service.muted);
  wc.setZoomFactor(service.zoomFactor || 1);
  attachRemoteFilePicker(wc, service);

  webContentsToServiceId.set(wc.id, service.id);
  const status = getOrCreateRuntimeStatus(service);
  status.loaded = true;
  status.loading = true;
  emitRuntimeStatus(service.id);

  // Block dangerous schemes (file://, javascript:, chrome://)
  wc.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedWebUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  // Smart link routing:
  // - OAuth / about:blank popups stay in an Electron child popup so window.opener sign-in works seamlessly.
  // - Safe mailto:/tel: links hand off to the OS on desktop.
  // - Same-origin / same-app links (e.g. Gmail print/preview, Google Docs in shared Google partition) stay in Tabby.
  // - External links from WhatsApp, Telegram, Discord, Gmail, SMS NEVER hijack your chat tab — they open in
  //   your Default Browser (or a standalone Tabby Popup window if configured / in Docker).
  wc.setWindowOpenHandler(({ url, disposition, features }) => {
    const isBlankPopup = url === 'about:blank' || url === '';
    if (!isBlankPopup && isSafeExternalProtocol(url)) {
      openExternalLink(url, service.sessionPartition);
      return { action: 'deny' };
    }
    if (!isBlankPopup && !isAllowedWebUrl(url)) {
      return { action: 'deny' };
    }

    const isSameGoogleFlow =
      !isBlankPopup &&
      isGoogleSessionPartition(service.sessionPartition) &&
      (isGoogleAuthUrl(url) || /(^|\.)google\.com$/i.test(new URL(url).hostname));

    const looksLikeThirdPartyOAuthPopup =
      !isSameGoogleFlow &&
      (isBlankPopup ||
        disposition === 'new-window' ||
        /width=|height=|popup/i.test(features || '') ||
        /\/oauth|\/authorize|accounts\.google\.com|\/gsi\/|login\.microsoftonline\.com|appleid\.apple\.com/i.test(url));

    if (looksLikeThirdPartyOAuthPopup) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 700,
          center: true,
          parent: mainWindow ?? undefined,
          alwaysOnTop: true,
          autoHideMenuBar: true,
          backgroundColor: '#0c0f14',
          icon: getWindowIconPath(),
          webPreferences: {
            partition: service.sessionPartition,
            preload: path.join(__dirname, 'servicePreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }

    // Same-app / same-origin links (e.g. Gmail attachments/print, Google Drive docs, Discord sub-views)
    if (isSameAppOrOrigin(url, service.url, service.sessionPartition)) {
      // If a site explicitly opens a new tab inside the same app (like Gmail opening a Google Doc), open in a Tabby popup so we don't lose Gmail
      if (disposition === 'foreground-tab' || disposition === 'background-tab') {
        openPopupWindow(url, service.sessionPartition);
      } else {
        wc.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    }

    // External link clicked in chat/email/SMS: open in Default Browser (or Tabby Popup) — NEVER hijack the chat tab!
    openExternalLink(url, service.sessionPartition);
    return { action: 'deny' };
  });

  wc.on('did-create-window', (childWin) => {
    childWin.webContents.setUserAgent(getUserAgentForPartition(service.sessionPartition));
    childWin.webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl !== 'about:blank' && !isAllowedWebUrl(targetUrl)) {
        event.preventDefault();
      }
    });
  });

  // True fullscreen video support (WhatsApp, Telegram, YouTube, Discord, X, Netflix, Twitch)
  wc.on('enter-html-full-screen', () => {
    fullscreenServiceId = service.id;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isFullScreen()) mainWindow.setFullScreen(true);
      layoutActiveView();
    }
  });
  wc.on('leave-html-full-screen', () => {
    if (fullscreenServiceId === service.id) {
      fullscreenServiceId = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
        layoutActiveView();
      }
    }
  });

  // Intercept Ctrl+K (Quick Switcher), Ctrl+, (Settings), Ctrl+F (Find), Ctrl++/-/0 (Zoom),
  // Ctrl+1..9 / Ctrl+Tab (Switch Apps), Ctrl+Shift+B (Top Bar), and Ctrl+R / F5 / Ctrl+Shift+R (Reload)
  // Note: ArrowLeft, ArrowRight, Escape, Space are NEVER intercepted so WhatsApp/Telegram image lightboxes work natively!
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.control || input.meta;
    const key = input.key.toLowerCase();
    if (mod && !input.alt && !input.shift && key === 'k') {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', 'quick-switcher');
      return;
    }
    if (mod && !input.alt && !input.shift && key === ',') {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', 'open-settings');
      return;
    }
    if (mod && !input.alt && !input.shift && key === 'f') {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', 'find-in-page');
      return;
    }
    if (mod && !input.alt && (key === '=' || key === '+' || key === '-' || key === '0')) {
      event.preventDefault();
      const currentZoom = service.zoomFactor || 1;
      const nextZoom =
        key === '0' ? 1 : Math.round(Math.min(2, Math.max(0.5, currentZoom + (key === '-' ? -0.1 : 0.1))) * 100) / 100;
      service.zoomFactor = nextZoom;
      wc.setZoomFactor(nextZoom);
      saveWorkspaceState(workspaceState, { deferDiskWrite: true });
      return;
    }
    if (mod && !input.alt && !input.shift && /^[1-9]$/.test(key)) {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', `switch-index:${Number(key) - 1}`);
      return;
    }
    if (mod && !input.alt && key === 'tab') {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', input.shift ? 'switch-prev' : 'switch-next');
      return;
    }
    if (mod && input.shift && !input.alt && key === 'b') {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', 'toggle-topbar');
      return;
    }
    if ((mod && !input.alt && key === 'r') || key === 'f5') {
      event.preventDefault();
      reloadServiceView(service, wc, input.shift);
      return;
    }
    if (mod && !input.alt && !input.shift && key === 'c' && isVaultService(service)) {
      scheduleVaultClipboardClear();
    }
  });

  // Auto-recover if a service renderer crashes (capped at 2 reloads/min to prevent crash loops)
  let crashTimestamps: number[] = [];
  wc.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    crashTimestamps = crashTimestamps.filter((t) => now - t < 60_000);
    if (crashTimestamps.length >= 2) return;
    crashTimestamps.push(now);
    setTimeout(() => {
      if (!wc.isDestroyed()) {
        reloadServiceView(service, wc, false);
      }
    }, 1500);
  });

  wc.on('did-start-loading', () => {
    const s = getOrCreateRuntimeStatus(service);
    s.loading = true;
    emitRuntimeStatus(service.id);
  });

  wc.on('did-stop-loading', () => {
    const s = getOrCreateRuntimeStatus(service);
    s.loading = false;
    s.currentUrl = wc.getURL() || s.currentUrl;
    s.canGoBack = wc.navigationHistory.canGoBack();
    s.canGoForward = wc.navigationHistory.canGoForward();
    emitRuntimeStatus(service.id);
  });

  wc.on('did-navigate', (_e, url) => {
    const s = getOrCreateRuntimeStatus(service);
    s.currentUrl = url;
    s.canGoBack = wc.navigationHistory.canGoBack();
    s.canGoForward = wc.navigationHistory.canGoForward();
    emitRuntimeStatus(service.id);
  });

  wc.on('did-navigate-in-page', (_e, url) => {
    const s = getOrCreateRuntimeStatus(service);
    s.currentUrl = url;
    s.canGoBack = wc.navigationHistory.canGoBack();
    s.canGoForward = wc.navigationHistory.canGoForward();
    emitRuntimeStatus(service.id);
  });

  wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED (normal redirect)
    if (validatedURL && validatedURL.startsWith('data:')) return;

    const s = getOrCreateRuntimeStatus(service);
    s.loading = false;
    emitRuntimeStatus(service.id);

    const targetUrl = validatedURL && isAllowedWebUrl(validatedURL) ? validatedURL : service.url;
    failedServiceUrls.set(service.id, targetUrl);
    clearServiceRetry(service.id);

    // Automatically retry transient DNS/network blips (e.g. startup before Wi-Fi/VPN connects, wake from sleep)
    let autoRetryNote = '';
    if (TRANSIENT_NETWORK_ERRORS.has(errorCode)) {
      const attempt = serviceRetryAttempts.get(service.id) ?? 0;
      if (attempt < RETRY_DELAYS_SEC.length) {
        const delaySec = RETRY_DELAYS_SEC[attempt];
        serviceRetryAttempts.set(service.id, attempt + 1);
        autoRetryNote = `Automatically retrying in ${delaySec}s… (attempt ${attempt + 1} of ${RETRY_DELAYS_SEC.length})`;
        const timer = setTimeout(() => {
          serviceRetryTimers.delete(service.id);
          if (wc.isDestroyed()) return;
          const cur = wc.getURL();
          if (!cur || cur.startsWith('data:') || cur === 'about:blank') {
            if (isAllowedWebUrl(targetUrl)) {
              wc.loadURL(targetUrl).catch(() => {});
            }
          }
        }, delaySec * 1000);
        serviceRetryTimers.set(service.id, timer);
      }
    }

    const esc = (str: string) =>
      str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const safeUrl = esc(targetUrl);
    const safeErr = esc(`${errorDescription || 'LOAD_FAILED'} (${errorCode})`);
    const isLocalMdns = /\.local\b/i.test(targetUrl);
    const hint = IS_DOCKER
      ? isLocalMdns
        ? 'mDNS (.local) hostnames do not resolve inside Docker bridge networking. Right-click this app in the sidebar → Edit App and enter your LAN IP (e.g. http://192.168.1.x:8123) or HTTPS URL.'
        : 'Check that your Docker container has working internet & DNS resolution (e.g. container DNS settings), or right-click this app in the sidebar → Edit App to verify the URL.'
      : 'Check your internet connection, VPN, or DNS settings. You can click Retry Now below, press Ctrl+R, or right-click the app in the sidebar → Edit App.';

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0c0f14;color:#eef2f7;font-family:system-ui,-apple-system,sans-serif;padding:24px;box-sizing:border-box}
      .card{max-width:520px;width:100%;background:#141922;border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:26px}
      h1{font-size:18px;margin:0 0 10px}
      p{font-size:13.5px;color:#9aa6b8;line-height:1.5;margin:0 0 12px}
      code{display:block;background:#0c0f14;border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:9px 11px;font-size:12px;color:#f59e0b;word-break:break-all;margin-bottom:12px}
      .err{color:#f87171;font-size:12px;font-family:monospace;margin-bottom:14px}
      .actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:16px}
      .retry-btn{display:inline-flex;align-items:center;gap:6px;background:#f59e0b;color:#111317;text-decoration:none;font-weight:600;font-size:13px;padding:9px 16px;border-radius:8px}
      .retry-btn:hover{background:#fbbf24}
      .retry-note{font-size:12px;color:#9aa6b8}
    </style></head><body><div class="card">
      <h1>Could not load ${esc(service.name)}</h1>
      <code>${safeUrl}</code>
      <div class="err">${safeErr}</div>
      <p>${esc(hint)}</p>
      <div class="actions">
        <a class="retry-btn" href="${safeUrl}">↻ Retry Now</a>
        ${autoRetryNote ? `<span class="retry-note">${esc(autoRetryNote)}</span>` : ''}
      </div>
    </div></body></html>`;

    wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  });

  wc.on('page-favicon-updated', (_e, favicons) => {
    if (favicons.length > 0) {
      const s = getOrCreateRuntimeStatus(service);
      s.faviconUrl = favicons[0];
      emitRuntimeStatus(service.id);
      const currentSvc = workspaceState.services.find((item) => item.id === service.id);
      if (currentSvc && (currentSvc.iconKey === 'globe' || currentSvc.presetId === 'custom') && !currentSvc.customIconUrl) {
        void discoverAndPersistServiceIcon(
          service.id,
          favicons.map((url) => ({ url, rel: 'icon' }))
        );
      }
    }
  });

  wc.on('did-finish-load', () => {
    const currentUrl = wc.getURL();
    if (currentUrl && isAllowedWebUrl(currentUrl)) {
      failedServiceUrls.delete(service.id);
      serviceRetryAttempts.delete(service.id);
      clearServiceRetry(service.id);
    }
    if (!currentUrl || isGoogleAuthUrl(currentUrl)) return;
    const currentSvc = workspaceState.services.find((item) => item.id === service.id);
    if (!currentSvc || (currentSvc.iconKey !== 'globe' && currentSvc.presetId !== 'custom')) return;
    if (currentSvc.customIconUrl) return;

    // Inspect live DOM <link rel*="icon"> & apple-touch-icon (handles SPAs, Cloudflare, and LAN apps)
    wc.executeJavaScript(
      `(() => {
        try {
          return Array.from(document.querySelectorAll('link[rel*="icon" i]'))
            .map((el) => ({
              url: el.href || '',
              rel: el.getAttribute('rel') || '',
              sizes: el.getAttribute('sizes') || '',
            }))
            .filter((x) => x.url && !x.url.startsWith('data:'));
        } catch {
          return [];
        }
      })()`
    )
      .then((links) => {
        const candidates = Array.isArray(links)
          ? (links as Array<{ url: string; rel?: string; sizes?: string }>)
          : [];
        void discoverAndPersistServiceIcon(service.id, candidates);
      })
      .catch(() => {
        void discoverAndPersistServiceIcon(service.id);
      });
  });

  wc.on('context-menu', (_e, params) => {
    const menuItems: Electron.MenuItemConstructorOptions[] = [];
    // Native spellcheck suggestions & dictionary when right-clicking a misspelled word in chats/emails
    if (params.misspelledWord) {
      if (params.dictionarySuggestions.length > 0) {
        for (const suggestion of params.dictionarySuggestions.slice(0, 6)) {
          menuItems.push({
            label: suggestion,
            click: () => wc.replaceMisspelling(suggestion),
          });
        }
      } else {
        menuItems.push({ label: 'No Spelling Suggestions', enabled: false });
      }
      menuItems.push(
        {
          label: `Add "${params.misspelledWord.slice(0, 32)}" to Dictionary`,
          click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord),
        },
        { type: 'separator' }
      );
    }
    if (params.mediaType === 'image' && params.srcURL) {
      menuItems.push({
        label: 'Save Image to My PC',
        click: () => wc.downloadURL(params.srcURL),
      });
      menuItems.push({
        label: 'Copy Image',
        click: () => wc.copyImageAt(params.x, params.y),
      });
      menuItems.push({ type: 'separator' });
    } else if ((params.mediaType === 'video' || params.mediaType === 'audio') && params.srcURL) {
      menuItems.push({
        label: 'Save Media to My PC',
        click: () => wc.downloadURL(params.srcURL),
      });
      menuItems.push({ type: 'separator' });
    }
    if (params.linkURL) {
      if (!IS_DOCKER && (isAllowedWebUrl(params.linkURL) || isSafeExternalProtocol(params.linkURL))) {
        menuItems.push({
          label: 'Open Link in Default Browser',
          click: () => void shell.openExternal(params.linkURL).catch(() => {}),
        });
      }
      if (isAllowedWebUrl(params.linkURL)) {
        menuItems.push({
          label: 'Open Link in Tabby Popup',
          click: () => openPopupWindow(params.linkURL, service.sessionPartition),
        });
      }
      menuItems.push({
        label: 'Save Link to My PC',
        click: () => wc.downloadURL(params.linkURL),
      });
      menuItems.push({
        label: 'Copy Link Address',
        click: () => clipboard.writeText(params.linkURL),
      });
      menuItems.push({ type: 'separator' });
    }
    if (params.selectionText) {
      menuItems.push({
        label: 'Copy',
        accelerator: 'CmdOrCtrl+C',
        click: () => {
          wc.copy();
          if (isVaultService(service)) scheduleVaultClipboardClear();
        },
      });
    }
    if (params.isEditable) {
      menuItems.push({ role: 'cut' }, { role: 'paste' }, { role: 'selectAll' });
    }
    menuItems.push(
      { type: 'separator' },
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => reloadServiceView(service, wc, false) },
      { label: 'Hard Reload (Clear Cache)', click: () => reloadServiceView(service, wc, true) },
      {
        label: 'Fix Stuck App (Reset Workers & Cache — Keeps Login)',
        click: async () => {
          try {
            await wc.session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
            await wc.session.clearCache();
          } catch {
            // ignore partial clear failures
          }
          if (!wc.isDestroyed()) reloadServiceView(service, wc, true);
        },
      },
      { label: 'Inspect Element', click: () => wc.inspectElement(params.x, params.y) }
    );
    Menu.buildFromTemplate(menuItems).popup();
  });

  serviceViews.set(service.id, view);
  wc.loadURL(service.url).catch(() => {
    // User may have an offline local site like Home Assistant before configuring URL
  });
  return view;
}

function layoutActiveView(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [winWidth, winHeight] = mainWindow.getContentSize();

  for (const [id, view] of serviceViews.entries()) {
    const isFullscreenTarget = fullscreenServiceId !== null && id === fullscreenServiceId;
    const shouldShow =
      isFullscreenTarget ||
      (fullscreenServiceId === null &&
        contentVisible &&
        id === activeViewServiceId &&
        contentBounds.width > 0 &&
        contentBounds.height > 0);
    if (!mainWindow.contentView.children.includes(view)) {
      mainWindow.contentView.addChildView(view);
    }
    if (shouldShow) {
      if (isFullscreenTarget) {
        view.setBounds({ x: 0, y: 0, width: Math.max(1, winWidth), height: Math.max(1, winHeight) });
      } else {
        view.setBounds({
          x: Math.round(contentBounds.x),
          y: Math.round(contentBounds.y),
          width: Math.round(contentBounds.width),
          height: Math.round(contentBounds.height),
        });
      }
      view.setVisible(true);
      view.webContents.focus();
    } else {
      view.setVisible(false);
    }
  }
}

const NEVER_AUTO_SLEEP_PRESETS = new Set([
  'whatsapp',
  'telegram',
  'google-messages',
  'discord',
  'gmail',
  'outlook',
  'proton-mail',
  'slack',
  'teams',
  'bitwarden',
]);

function isProtectedFromAutoSleep(svc: ServiceInstance): boolean {
  return (
    svc.category === 'messaging' ||
    svc.category === 'mail-calendar' ||
    NEVER_AUTO_SLEEP_PRESETS.has(svc.presetId) ||
    isVaultService(svc)
  );
}

function runIdleTabAutoSleep(): void {
  const sleepMinutes = workspaceState.autoSleepMinutes ?? 60;
  if (sleepMinutes <= 0) return;
  const thresholdMs = sleepMinutes * 60_000;
  const now = Date.now();
  for (const id of Array.from(serviceViews.keys())) {
    if (id === activeViewServiceId) continue;
    const svc = workspaceState.services.find((s) => s.id === id);
    if (!svc || isProtectedFromAutoSleep(svc)) continue;
    const lastActive = serviceLastActiveAt.get(id) ?? 0;
    if (lastActive > 0 && now - lastActive >= thresholdMs) {
      destroyServiceView(id);
    }
  }
}

let layoutCoalesceTimer: NodeJS.Timeout | null = null;
function scheduleLayoutActiveView(): void {
  if (layoutCoalesceTimer) return;
  layoutCoalesceTimer = setTimeout(() => {
    layoutCoalesceTimer = null;
    layoutActiveView();
  }, 16);
}

function activateService(serviceId: string | null): void {
  if (activeViewServiceId) {
    serviceLastActiveAt.set(activeViewServiceId, Date.now());
  }
  activeViewServiceId = serviceId;
  workspaceState.activeServiceId = serviceId;
  saveWorkspaceState(workspaceState, { skipSyncPush: true, deferDiskWrite: true });

  if (serviceId) {
    serviceLastActiveAt.set(serviceId, Date.now());
    const svc = workspaceState.services.find((s) => s.id === serviceId);
    if (svc) {
      ensureServiceView(svc);
    }
  }
  layoutActiveView();
}

function destroyServiceView(serviceId: string): void {
  if (fullscreenServiceId === serviceId) {
    fullscreenServiceId = null;
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()) {
      mainWindow.setFullScreen(false);
    }
  }
  clearServiceRetry(serviceId);
  failedServiceUrls.delete(serviceId);
  serviceRetryAttempts.delete(serviceId);
  serviceLastActiveAt.delete(serviceId);
  const view = serviceViews.get(serviceId);
  if (!view) return;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.contentView.children.includes(view)) {
    mainWindow.contentView.removeChildView(view);
  }
  webContentsToServiceId.delete(view.webContents.id);
  view.webContents.close();
  serviceViews.delete(serviceId);
  const status = runtimeStatuses.get(serviceId);
  if (status) {
    status.loaded = false;
    status.loading = false;
    emitRuntimeStatus(serviceId);
  }
}

function readInternalToken(): string | null {
  try {
    return fs.readFileSync(INTERNAL_TOKEN_FILE, 'utf8').trim();
  } catch {
    return null;
  }
}

let tray: Tray | null = null;
let isQuitting = false;

interface SavedWindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

let windowStateSaveTimer: NodeJS.Timeout | null = null;

function loadWindowState(): SavedWindowState {
  const fallback: SavedWindowState = { width: 1520, height: 920, maximized: false };
  if (IS_DOCKER) return fallback;
  try {
    if (!fs.existsSync(WINDOW_STATE_FILE)) return fallback;
    const raw = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf8')) as Partial<SavedWindowState>;
    const width = Math.max(720, Math.min(4096, Number(raw.width) || 1520));
    const height = Math.max(500, Math.min(2560, Number(raw.height) || 920));
    const maximized = Boolean(raw.maximized);
    if (typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      const candidate: Rectangle = { x: Math.round(raw.x), y: Math.round(raw.y), width, height };
      const display = screen.getDisplayMatching(candidate);
      const area = display.workArea;
      // Ensure at least 120x120px of the window is visible on an active monitor (handles disconnected monitors)
      const visibleX = Math.min(candidate.x + candidate.width, area.x + area.width) - Math.max(candidate.x, area.x);
      const visibleY = Math.min(candidate.y + candidate.height, area.y + area.height) - Math.max(candidate.y, area.y);
      if (visibleX >= 120 && visibleY >= 120) {
        return { x: candidate.x, y: candidate.y, width, height, maximized };
      }
    }
    return { width, height, maximized };
  } catch {
    return fallback;
  }
}

function saveWindowStateSync(): void {
  if (IS_DOCKER || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    const data: SavedWindowState = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(720, bounds.width),
      height: Math.max(500, bounds.height),
      maximized,
    };
    fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify(data), 'utf8');
  } catch {
    // ignore transient disk errors
  }
}

function scheduleSaveWindowState(): void {
  if (IS_DOCKER) return;
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(() => {
    windowStateSaveTimer = null;
    saveWindowStateSync();
  }, 300);
}

function resolveAssetPath(fileName: string): string {
  // When packaged in app.asar with asarUnpack: ["assets/**"], Windows native LoadImageW
  // prefers the unpacked path on disk (app.asar.unpacked/assets/...).
  const unpacked = path.join(__dirname, '..', 'assets', fileName).replace('app.asar', 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, '..', 'assets', fileName);
}

function getWindowIconPath(): string {
  if (process.platform === 'win32') {
    const ico = resolveAssetPath('icon.ico');
    if (fs.existsSync(ico)) return ico;
  }
  return resolveAssetPath('icon.png');
}

function createTabbyIcon(): Electron.NativeImage {
  const iconPath = getWindowIconPath();
  const img = nativeImage.createFromPath(iconPath);
  if (!img.isEmpty()) return img;
  return nativeImage.createFromPath(resolveAssetPath('icon.png'));
}

function createTrayIcon(): Electron.NativeImage | string {
  if (process.platform === 'win32') {
    const ico = resolveAssetPath('icon.ico');
    if (fs.existsSync(ico)) return ico;
  }
  const trayPng = resolveAssetPath('tray-icon.png');
  const img = nativeImage.createFromPath(trayPng);
  if (!img.isEmpty()) return img;
  return createTabbyIcon().resize({ width: 16, height: 16 });
}

function showAndFocusWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === 'win32') {
    // Bypass Windows Foreground Lock Timeout when restoring from system tray / Windows toast click
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    mainWindow.setAlwaysOnTop(false);
  } else {
    mainWindow.focus();
  }
  layoutActiveView();
}

function setupDesktopTray(): void {
  if (IS_DOCKER || tray) return;
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Tabby — Personal Workspace (Alt+Shift+T)');
  const rebuildMenu = () => {
    const menu = Menu.buildFromTemplate([
      { label: 'Show Tabby (Alt+Shift+T)', click: () => showAndFocusWindow() },
      {
        label: workspaceState.dndEnabled ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb',
        click: () => {
          workspaceState.dndEnabled = !workspaceState.dndEnabled;
          saveWorkspaceState(workspaceState);
          rebuildMenu();
        },
      },
      { type: 'separator' },
      {
        label: 'Quit Tabby',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray?.setContextMenu(menu);
  };
  rebuildMenu();
  tray.on('click', () => {
    if (mainWindow?.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showAndFocusWindow();
    }
  });
}

async function createMainWindow(): Promise<void> {
  const savedBounds = loadWindowState();
  mainWindow = new BrowserWindow({
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width,
    height: savedBounds.height,
    minWidth: 720,
    minHeight: 500,
    show: IS_DOCKER,
    frame: !IS_DOCKER,
    autoHideMenuBar: true,
    backgroundColor: '#0c0f14',
    title: 'Tabby',
    icon: getWindowIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Prevent main shell window (which holds privileged tabbyAPI) from navigating to remote web origins
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const devUrl = process.env.TABBY_DEV_URL;
    const isAllowedShell =
      targetUrl.startsWith('file://') || (devUrl ? targetUrl.startsWith(devUrl) : false);
    if (!isAllowedShell) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (IS_DOCKER) {
    mainWindow.maximize();
  } else {
    setupDesktopTray();
    let shownOnce = false;
    const revealWindow = () => {
      if (shownOnce || !mainWindow || mainWindow.isDestroyed()) return;
      shownOnce = true;
      if (savedBounds.maximized) mainWindow.maximize();
      mainWindow.show();
      layoutActiveView();
    };
    mainWindow.once('ready-to-show', revealWindow);
    setTimeout(revealWindow, 1500);

    mainWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        saveWindowStateSync();
        mainWindow?.hide();
      }
    });
    mainWindow.on('show', () => layoutActiveView());
    mainWindow.on('restore', () => layoutActiveView());
    mainWindow.on('focus', () => {
      // Forward focus into active chat/app so WhatsApp/Telegram lightbox Left/Right arrows & Escape work immediately after Alt-Tab
      if (contentVisible && activeViewServiceId) {
        const activeView = serviceViews.get(activeViewServiceId);
        if (activeView && !activeView.webContents.isDestroyed()) {
          activeView.webContents.focus();
        }
      }
    });
    mainWindow.on('app-command', (_e, cmd) => {
      if (!activeViewServiceId) return;
      const activeView = serviceViews.get(activeViewServiceId);
      if (!activeView || activeView.webContents.isDestroyed()) return;
      if (cmd === 'browser-backward' && activeView.webContents.navigationHistory.canGoBack()) {
        activeView.webContents.navigationHistory.goBack();
      } else if (cmd === 'browser-forward' && activeView.webContents.navigationHistory.canGoForward()) {
        activeView.webContents.navigationHistory.goForward();
      }
    });
    mainWindow.on('leave-full-screen', () => {
      if (fullscreenServiceId !== null) {
        fullscreenServiceId = null;
        layoutActiveView();
      }
    });
    mainWindow.on('move', () => scheduleSaveWindowState());
    mainWindow.on('maximize', () => {
      scheduleSaveWindowState();
      scheduleLayoutActiveView();
    });
    mainWindow.on('unmaximize', () => {
      scheduleSaveWindowState();
      scheduleLayoutActiveView();
    });
  }

  mainWindow.on('resize', () => {
    scheduleSaveWindowState();
    scheduleLayoutActiveView();
  });

  const devUrl = process.env.TABBY_DEV_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadFile(path.join(__dirname, '../dist-renderer/index.html'));
  }

  // Restore last active service immediately
  if (workspaceState.activeServiceId) {
    activateService(workspaceState.activeServiceId);
  }

  // Defer background favicon backfill by 6s so startup focuses 100% bandwidth on your active app
  setTimeout(() => {
    if (isQuitting) return;
    for (const svc of workspaceState.services) {
      if ((svc.iconKey === 'globe' || svc.presetId === 'custom') && !svc.customIconUrl) {
        void discoverAndPersistServiceIcon(svc.id);
      }
    }
  }, 6000);
}

// IPC Handlers
ipcMain.handle('tabby:find-in-page', (event, payload: { query: string; forward?: boolean }) => {
  assertMainWindowSender(event);
  if (!activeViewServiceId) return { ok: false };
  const view = serviceViews.get(activeViewServiceId);
  const query = String(payload?.query ?? '').slice(0, 200);
  if (!view || view.webContents.isDestroyed() || !query.trim()) return { ok: false };
  view.webContents.findInPage(query, { forward: payload?.forward !== false, findNext: true });
  return { ok: true };
});

ipcMain.handle('tabby:stop-find-in-page', (event) => {
  assertMainWindowSender(event);
  if (!activeViewServiceId) return { ok: false };
  const view = serviceViews.get(activeViewServiceId);
  if (view && !view.webContents.isDestroyed()) {
    view.webContents.stopFindInPage('clearSelection');
    view.webContents.focus();
  }
  return { ok: true };
});

ipcMain.handle('tabby:reveal-download', (event, rawFilePath: string) => {
  assertMainWindowSender(event);
  if (IS_DOCKER || typeof rawFilePath !== 'string' || !rawFilePath.trim()) return { ok: false };
  const resolved = path.resolve(rawFilePath);
  const downloadsRoot = path.resolve(DOWNLOADS_DIR);
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normRoot = process.platform === 'win32' ? downloadsRoot.toLowerCase() : downloadsRoot;
  // Strict containment check: only allow revealing files actually inside DOWNLOADS_DIR
  if (normResolved !== normRoot && !normResolved.startsWith(normRoot + path.sep)) {
    throw new Error('Path outside Downloads directory');
  }
  if (!fs.existsSync(resolved)) return { ok: false };
  shell.showItemInFolder(resolved);
  return { ok: true };
});
ipcMain.on('tabby:service-title-update', (event, data: { title: string; unreadCount: number; hasUnreadDot: boolean }) => {
  const serviceId = webContentsToServiceId.get(event.sender.id);
  if (!serviceId) return;
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc) return;
  const status = getOrCreateRuntimeStatus(svc);
  status.title = String(data?.title || svc.name).slice(0, 200);
  status.unreadCount = Math.max(0, Math.min(9999, Number(data?.unreadCount) || 0));
  status.hasUnreadDot = Boolean(data?.hasUnreadDot);
  emitRuntimeStatus(serviceId);
});

// Hold strong references to live OS notifications so V8 GC never drops click events
const activeOsNotifications = new Map<string, { notif: Notification; serviceId: string; tagKey?: string }>();
const activeOsNotificationByTag = new Map<string, string>();

function cleanupOsNotification(key: string): void {
  const entry = activeOsNotifications.get(key);
  if (!entry) return;
  activeOsNotifications.delete(key);
  if (entry.tagKey && activeOsNotificationByTag.get(entry.tagKey) === key) {
    activeOsNotificationByTag.delete(entry.tagKey);
  }
}

ipcMain.on('tabby:service-notification-close', (event, rawNotifId: unknown) => {
  const serviceId = webContentsToServiceId.get(event.sender.id);
  if (!serviceId) return;
  const notifId = String(rawNotifId || '').slice(0, 64);
  if (!notifId) return;
  const key = `${serviceId}:${notifId}`;
  const entry = activeOsNotifications.get(key);
  if (entry) {
    cleanupOsNotification(key);
    try {
      entry.notif.close();
    } catch {
      // ignore already-closed notification
    }
  }
});

ipcMain.on(
  'tabby:service-notification',
  (
    event,
    data: {
      notifId?: string;
      title?: string;
      body?: string;
      tag?: string;
      silent?: boolean;
      targetUrl?: string;
    }
  ) => {
    if (workspaceState.dndEnabled) return;
    const serviceId = webContentsToServiceId.get(event.sender.id);
    if (!serviceId) return;
    const svc = workspaceState.services.find((s) => s.id === serviceId);
    if (!svc || !svc.notificationsEnabled) return;

    const notifId = String(data?.notifId || `srv_${Date.now().toString(36)}`).slice(0, 64);
    const title = String(data?.title || svc.name).slice(0, 180);
    const body = String(data?.body || '').slice(0, 500);
    const tag = String(data?.tag || '').slice(0, 120);
    const silent = Boolean(data?.silent);
    const targetUrl =
      typeof data?.targetUrl === 'string' && isAllowedWebUrl(data.targetUrl) ? data.targetUrl : undefined;

    if (!IS_DOCKER) {
      // Native Windows/macOS desktop mode:
      // 1. Auto-copy MFA/2FA codes to clipboard automatically
      // 2. Show ONE crisp native OS notification for both OTP codes AND regular chat/email/SMS messages
      // 3. Clicking the notification brings Tabby to front, switches to that exact app, AND triggers the
      //    web app's own notification onclick handler to open that specific chat/thread!
      const otpCode = extractOtpCode(title, body);
      if (otpCode) {
        clipboard.writeText(otpCode);
      }
      if (!Notification.isSupported()) return;

      const key = `${svc.id}:${notifId}`;
      const tagKey = tag ? `${svc.id}:tag:${tag}` : undefined;
      if (tagKey) {
        const prevKey = activeOsNotificationByTag.get(tagKey);
        if (prevKey && prevKey !== key) {
          const prev = activeOsNotifications.get(prevKey);
          cleanupOsNotification(prevKey);
          try {
            prev?.notif.close();
          } catch {
            // ignore
          }
        }
      }

      const displayTitle = otpCode
        ? `[${svc.name}] Code Copied: ${otpCode}`
        : title.toLowerCase().includes(svc.name.toLowerCase())
          ? title
          : `${svc.name} · ${title}`;

      const osNotif = new Notification({
        title: displayTitle,
        body: body || title,
        icon: createTabbyIcon(),
        silent,
      });

      activeOsNotifications.set(key, { notif: osNotif, serviceId: svc.id, tagKey });
      if (tagKey) activeOsNotificationByTag.set(tagKey, key);

      // Keep map bounded in case OS suppresses close events
      if (activeOsNotifications.size > 60) {
        const oldest = activeOsNotifications.keys().next().value;
        if (oldest && oldest !== key) cleanupOsNotification(oldest);
      }

      osNotif.on('click', () => {
        cleanupOsNotification(key);
        if (otpCode) {
          clipboard.writeText(otpCode);
        }
        // Switch sidebar & close any open overlays FIRST so the WebContentsView is immediately visible
        contentVisible = true;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tabby:focus-service', svc.id);
        }
        activateService(svc.id);
        showAndFocusWindow();

        // Dispatch click back to the web app's exact Notification instance so WhatsApp/Telegram/Discord/SMS/Gmail
        // opens that specific conversation/thread!
        const view = serviceViews.get(svc.id);
        if (view && !view.webContents.isDestroyed()) {
          const targetWc = view.webContents;
          setTimeout(() => {
            if (targetWc.isDestroyed()) return;
            targetWc.focus();
            targetWc.send('tabby:notification-clicked', notifId);
            if (targetUrl && isSameAppOrOrigin(targetUrl, svc.url, svc.sessionPartition)) {
              try {
                if (targetWc.getURL() !== targetUrl) {
                  targetWc.loadURL(targetUrl).catch(() => {});
                }
              } catch {
                // ignore
              }
            }
          }, 80);
        }
      });

      osNotif.on('close', () => {
        cleanupOsNotification(key);
        const view = serviceViews.get(svc.id);
        if (view && !view.webContents.isDestroyed()) {
          view.webContents.send('tabby:notification-closed', notifId);
        }
      });

      osNotif.show();
      return;
    }

    const token = readInternalToken();
    fetch(`${GATEWAY_INTERNAL_URL}/api/notifications/emit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-tabby-internal-token': token } : {}),
      },
      body: JSON.stringify({
        serviceId: svc.id,
        serviceName: svc.name,
        title,
        body,
      }),
    }).catch(() => {
      // ignore transient gateway disconnect
    });
  }
);

ipcMain.handle('tabby:get-state', (event) => {
  assertMainWindowSender(event);
  return workspaceState;
});

ipcMain.handle('tabby:save-state', (event, nextState: TabbyWorkspaceState) => {
  assertMainWindowSender(event);
  if (!nextState || !Array.isArray(nextState.services) || !Array.isArray(nextState.workspaces)) {
    throw new Error('Invalid workspace state');
  }
  for (const svc of nextState.services) {
    if (!isAllowedWebUrl(svc.url) || !String(svc.sessionPartition || '').startsWith('persist:')) {
      throw new Error('Invalid service URL or session partition');
    }
  }
  saveWorkspaceState(nextState);
  return { ok: true };
});

ipcMain.handle('tabby:activate-service', (event, serviceId: string | null) => {
  assertMainWindowSender(event);
  activateService(serviceId);
  return { ok: true };
});

ipcMain.handle('tabby:update-service', (event, updated: ServiceInstance) => {
  assertMainWindowSender(event);
  if (!isAllowedWebUrl(updated.url)) {
    throw new Error('Only http:// and https:// URLs are permitted');
  }
  const idx = workspaceState.services.findIndex((s) => s.id === updated.id);
  const previous = idx >= 0 ? workspaceState.services[idx] : null;
  const urlChanged = Boolean(previous && previous.url !== updated.url);

  // If adding or changing a custom website, upgrade known brands immediately or clear stale icon for re-fetch
  if (updated.iconKey === 'globe') {
    const knownKey = matchKnownBrandIconKey(updated.url);
    if (knownKey) {
      updated.iconKey = knownKey;
      updated.customIconUrl = undefined;
    } else if (urlChanged) {
      updated.customIconUrl = undefined;
    }
  }

  if (idx >= 0) {
    workspaceState.services[idx] = updated;
  } else {
    workspaceState.services.push(updated);
  }
  saveWorkspaceState(workspaceState);

  if ((updated.iconKey === 'globe' || updated.presetId === 'custom') && !updated.customIconUrl) {
    void discoverAndPersistServiceIcon(updated.id, [], urlChanged);
  }

  const view = serviceViews.get(updated.id);
  if (view) {
    if (previous && previous.sessionPartition !== updated.sessionPartition) {
      destroyServiceView(updated.id);
      if (activeViewServiceId === updated.id) {
        ensureServiceView(updated);
        layoutActiveView();
      }
    } else {
      view.webContents.setAudioMuted(updated.muted);
      view.webContents.setZoomFactor(updated.zoomFactor || 1);
      if (urlChanged) {
        view.webContents.loadURL(updated.url).catch(() => {});
      }
    }
  }
  return workspaceState;
});

ipcMain.handle('tabby:remove-service', (event, serviceId: string) => {
  assertMainWindowSender(event);
  destroyServiceView(serviceId);
  runtimeStatuses.delete(serviceId);
  workspaceState.services = workspaceState.services.filter((s) => s.id !== serviceId);
  if (workspaceState.activeServiceId === serviceId) {
    const next = workspaceState.services[0]?.id ?? null;
    activateService(next);
  } else {
    saveWorkspaceState(workspaceState);
  }
  return workspaceState;
});

ipcMain.handle(
  'tabby:service-action',
  (event, { serviceId, action, payload }: { serviceId: string; action: string; payload?: unknown }) => {
    assertMainWindowSender(event);
    const svc = workspaceState.services.find((s) => s.id === serviceId);
    if (!svc) return { ok: false };

    if (action === 'hibernate') {
      destroyServiceView(serviceId);
      return { ok: true };
    }

    const view = ensureServiceView(svc);
    const wc = view.webContents;

    switch (action) {
      case 'reload':
        reloadServiceView(svc, wc, false);
        break;
      case 'hard-reload':
        reloadServiceView(svc, wc, true);
        break;
      case 'back':
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'home':
        if (isAllowedWebUrl(svc.url)) wc.loadURL(svc.url).catch(() => {});
        break;
      case 'navigate':
        if (typeof payload === 'string' && payload.trim()) {
          const target = /^https?:\/\//i.test(payload.trim()) ? payload.trim() : `https://${payload.trim()}`;
          if (isAllowedWebUrl(target)) {
            wc.loadURL(target).catch(() => {});
          }
        }
        break;
      case 'devtools':
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: 'detach' });
        break;
      case 'zoom':
        if (typeof payload === 'number') {
          const clamped = Math.min(2, Math.max(0.5, payload));
          svc.zoomFactor = clamped;
          wc.setZoomFactor(clamped);
          saveWorkspaceState(workspaceState);
        }
        break;
      case 'toggle-mute':
        svc.muted = !svc.muted;
        wc.setAudioMuted(svc.muted);
        saveWorkspaceState(workspaceState);
        break;
      default:
        break;
    }
    return { ok: true, state: workspaceState };
  }
);

ipcMain.handle(
  'tabby:set-content-bounds',
  (event, bounds: { x: number; y: number; width: number; height: number; visible: boolean }) => {
    assertMainWindowSender(event);
    contentBounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    contentVisible = bounds.visible;
    layoutActiveView();
    return { ok: true };
  }
);

ipcMain.handle('tabby:get-runtime-statuses', (event) => {
  assertMainWindowSender(event);
  return Array.from(runtimeStatuses.values());
});

ipcMain.handle('tabby:copy-text', (event, text: string) => {
  assertMainWindowSender(event);
  clipboard.writeText(String(text ?? ''));
  return { ok: true };
});

ipcMain.handle('tabby:service-context-menu', (event, serviceId: string) => {
  assertMainWindowSender(event);
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc || !mainWindow || mainWindow.isDestroyed()) return { ok: false };

  const existingView = serviceViews.get(svc.id);
  const getOrCreateWc = () => {
    const view = ensureServiceView(svc);
    if (activeViewServiceId === svc.id) layoutActiveView();
    return view.webContents;
  };
  const syncStateToRenderer = () => {
    saveWorkspaceState(workspaceState);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:state-updated', workspaceState);
    }
  };
  const setZoom = (nextZoom: number) => {
    const clamped = Math.round(Math.min(2, Math.max(0.5, nextZoom)) * 100) / 100;
    svc.zoomFactor = clamped;
    serviceViews.get(svc.id)?.webContents.setZoomFactor(clamped);
    syncStateToRenderer();
  };

  const sessionTag = svc.sessionPartition.startsWith('persist:group-')
    ? `Shared (${svc.sessionPartition.replace('persist:group-', '')})`
    : 'Isolated Session';
  const zoomPct = Math.round((svc.zoomFactor || 1) * 100);

  const menu = Menu.buildFromTemplate([
    { label: `${svc.name}  •  ${sessionTag}`, enabled: false },
    { type: 'separator' },
    {
      label: 'Reload',
      accelerator: 'CmdOrCtrl+R',
      click: () => reloadServiceView(svc, getOrCreateWc(), false),
    },
    {
      label: 'Hard Reload (Clear Cache)',
      accelerator: 'CmdOrCtrl+Shift+R',
      click: () => reloadServiceView(svc, getOrCreateWc(), true),
    },
    {
      label: 'Fix Stuck App (Reset Workers & Cache — Keeps Login)',
      click: async () => {
        const wc = getOrCreateWc();
        try {
          await wc.session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
          await wc.session.clearCache();
        } catch {
          // ignore partial clear failures
        }
        if (!wc.isDestroyed()) reloadServiceView(svc, wc, true);
      },
    },
    {
      label: 'Reset Login & Clear Cookies (Sign Out)',
      click: async () => {
        const wc = getOrCreateWc();
        try {
          await wc.session.clearStorageData({
            storages: ['cookies', 'localstorage', 'serviceworkers', 'cachestorage'],
          });
          await wc.session.clearCache();
        } catch {
          // ignore partial clear failures
        }
        if (!wc.isDestroyed() && isAllowedWebUrl(svc.url)) {
          wc.loadURL(svc.url).catch(() => {});
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Back',
      enabled: Boolean(existingView?.webContents.navigationHistory.canGoBack()),
      click: () => existingView?.webContents.navigationHistory.goBack(),
    },
    {
      label: 'Forward',
      enabled: Boolean(existingView?.webContents.navigationHistory.canGoForward()),
      click: () => existingView?.webContents.navigationHistory.goForward(),
    },
    {
      label: 'Go to App Home URL',
      click: () => {
        if (isAllowedWebUrl(svc.url)) getOrCreateWc().loadURL(svc.url).catch(() => {});
      },
    },
    { type: 'separator' },
    {
      label: 'Mute Audio',
      type: 'checkbox',
      checked: svc.muted,
      click: () => {
        svc.muted = !svc.muted;
        serviceViews.get(svc.id)?.webContents.setAudioMuted(svc.muted);
        syncStateToRenderer();
      },
    },
    {
      label: `Zoom (${zoomPct}%)`,
      submenu: [
        { label: 'Zoom In (+10%)', click: () => setZoom((svc.zoomFactor || 1) + 0.1) },
        { label: 'Zoom Out (-10%)', click: () => setZoom((svc.zoomFactor || 1) - 0.1) },
        { type: 'separator' },
        { label: 'Reset Zoom (100%)', click: () => setZoom(1) },
      ],
    },
    {
      label: 'Sleep Tab (Free RAM — Keeps Login)',
      enabled: Boolean(existingView),
      click: () => destroyServiceView(svc.id),
    },
    { type: 'separator' },
    {
      label: 'Edit App Settings & URL…',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tabby:open-edit-service', svc.id);
        }
      },
    },
    {
      label: 'Refresh Site Icon',
      click: async () => {
        const liveView = serviceViews.get(svc.id);
        let candidates: Array<{ url: string; rel?: string; sizes?: string }> = [];
        if (liveView && !liveView.webContents.isDestroyed() && !isGoogleAuthUrl(liveView.webContents.getURL())) {
          try {
            const links = await liveView.webContents.executeJavaScript(
              `(() => Array.from(document.querySelectorAll('link[rel*="icon" i]'))
                .map((el) => ({ url: el.href || '', rel: el.getAttribute('rel') || '', sizes: el.getAttribute('sizes') || '' }))
                .filter((x) => x.url && !x.url.startsWith('data:')))()`
            );
            if (Array.isArray(links)) candidates = links;
          } catch {
            // fallback to URL fetch
          }
        }
        svc.customIconUrl = undefined;
        await discoverAndPersistServiceIcon(svc.id, candidates, true);
      },
    },
    {
      label: 'Show Top Header Bar',
      type: 'checkbox',
      accelerator: 'CmdOrCtrl+Shift+B',
      checked: Boolean(workspaceState.showTopBar),
      click: () => {
        workspaceState.showTopBar = !workspaceState.showTopBar;
        syncStateToRenderer();
      },
    },
    {
      label: 'Open DevTools',
      click: () => {
        const wc = getOrCreateWc();
        if (wc.isDevToolsOpened()) wc.closeDevTools();
        else wc.openDevTools({ mode: 'detach' });
      },
    },
    { type: 'separator' },
    {
      label: `Remove ${svc.name}`,
      click: () => {
        destroyServiceView(svc.id);
        runtimeStatuses.delete(svc.id);
        workspaceState.services = workspaceState.services.filter((s) => s.id !== svc.id);
        if (workspaceState.activeServiceId === svc.id) {
          const next = workspaceState.services[0]?.id ?? null;
          activateService(next);
        }
        syncStateToRenderer();
      },
    },
  ]);

  menu.popup({ window: mainWindow });
  return { ok: true };
});

ipcMain.handle('tabby:vault-list', async (event) => {
  assertMainWindowSender(event);
  const token = readInternalToken();
  try {
    const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/files`, {
      headers: token ? { 'x-tabby-internal-token': token } : {},
    });
    if (!res.ok) throw new Error('Gateway unavailable');
    return await res.json();
  } catch {
    // Standalone fallback: read local FILES_DIR directly
    const results: Array<{ path: string; name: string; folder: string; size: number; modifiedAt: string }> = [];
    for (const sub of ['Uploads', 'Downloads']) {
      const dir = path.join(FILES_DIR, sub);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.lstatSync(full);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          results.push({
            path: `${sub}/${name}`,
            name,
            folder: sub,
            size: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        }
      }
    }
    return { rootDir: FILES_DIR, files: results };
  }
});

ipcMain.handle(
  'tabby:vault-share',
  async (event, payload: { filePath: string; expiresInMinutes?: number | null; password?: string }) => {
    assertMainWindowSender(event);
    const token = readInternalToken();
    const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/shares`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-tabby-internal-token': token } : {}),
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to create share link');
    return data;
  }
);

// --- Tabby Server Workspace Sync (DPAPI-encrypted revocable token; syncs apps, URLs, icons & workspaces) ---
interface StoredSyncConfig {
  serverUrl: string;
  username: string;
  encrypted: boolean;
  tokenData: string;
  lastSyncedAt: string | null;
}

let syncConfig: StoredSyncConfig | null = null;
let syncInProgress = false;
let syncLastError: string | null = null;
let syncPushTimer: ReturnType<typeof setTimeout> | null = null;
let syncPollTimer: ReturnType<typeof setInterval> | null = null;

function normalizeServerBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withProto);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must start with http:// or https://');
  }
  if (parsed.protocol === 'http:' && !isPrivateLanHost(parsed.toString())) {
    throw new Error('HTTPS is required for remote servers (HTTP is only allowed for private LAN addresses).');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function encryptSyncToken(plainToken: string): { encrypted: boolean; tokenData: string } {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return {
        encrypted: true,
        tokenData: safeStorage.encryptString(plainToken).toString('base64'),
      };
    }
  } catch {
    // fallback if OS keystore unavailable
  }
  return {
    encrypted: false,
    tokenData: Buffer.from(plainToken, 'utf8').toString('base64'),
  };
}

function decryptSyncToken(cfg: StoredSyncConfig): string | null {
  try {
    const rawBuf = Buffer.from(cfg.tokenData, 'base64');
    if (cfg.encrypted) {
      if (!safeStorage.isEncryptionAvailable()) return null;
      return safeStorage.decryptString(rawBuf);
    }
    return rawBuf.toString('utf8');
  } catch {
    return null;
  }
}

function loadSyncConfig(): StoredSyncConfig | null {
  if (IS_DOCKER || !fs.existsSync(SYNC_CONFIG_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(SYNC_CONFIG_FILE, 'utf8')) as Partial<StoredSyncConfig>;
    if (parsed.serverUrl && parsed.username && parsed.tokenData) {
      return {
        serverUrl: parsed.serverUrl,
        username: parsed.username,
        encrypted: Boolean(parsed.encrypted),
        tokenData: parsed.tokenData,
        lastSyncedAt: parsed.lastSyncedAt ?? null,
      };
    }
  } catch {
    // ignore corrupt sync file
  }
  return null;
}

function persistSyncConfig(next: StoredSyncConfig | null): void {
  syncConfig = next;
  if (!next) {
    try {
      if (fs.existsSync(SYNC_CONFIG_FILE)) fs.unlinkSync(SYNC_CONFIG_FILE);
    } catch {
      // ignore
    }
    return;
  }
  const tmp = `${SYNC_CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SYNC_CONFIG_FILE);
}

function getSyncStatusSnapshot(): ServerSyncStatus {
  return {
    connected: Boolean(syncConfig),
    serverUrl: syncConfig?.serverUrl || '',
    username: syncConfig?.username || null,
    lastSyncedAt: syncConfig?.lastSyncedAt || null,
    syncing: syncInProgress,
    lastError: syncLastError,
  };
}

function emitSyncStatus(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:sync-status', getSyncStatusSnapshot());
  }
}

function applyRemoteWorkspace(remote: TabbyWorkspaceState): void {
  if (!Array.isArray(remote.services) || !Array.isArray(remote.workspaces)) return;

  const remoteById = new Map(remote.services.map((s) => [s.id, s]));
  // Clean up views for services removed on the server; keep unchanged running tabs alive!
  for (const [id, view] of Array.from(serviceViews.entries())) {
    const prevSvc = workspaceState.services.find((s) => s.id === id);
    const nextSvc = remoteById.get(id);
    if (!nextSvc) {
      destroyServiceView(id);
      runtimeStatuses.delete(id);
    } else if (prevSvc && prevSvc.sessionPartition !== nextSvc.sessionPartition) {
      destroyServiceView(id);
    } else {
      view.webContents.setAudioMuted(nextSvc.muted);
      view.webContents.setZoomFactor(nextSvc.zoomFactor || 1);
      if (prevSvc && prevSvc.url !== nextSvc.url) {
        view.webContents.loadURL(nextSvc.url).catch(() => {});
      }
    }
  }

  // Keep the user's currently focused tab if it still exists
  const keepActiveId =
    activeViewServiceId && remoteById.has(activeViewServiceId)
      ? activeViewServiceId
      : remote.activeServiceId && remoteById.has(remote.activeServiceId)
        ? remote.activeServiceId
        : remote.services[0]?.id ?? null;

  const merged: TabbyWorkspaceState = {
    ...remote,
    activeServiceId: keepActiveId,
    sidebarCollapsed: workspaceState.sidebarCollapsed,
    showTopBar: workspaceState.showTopBar,
  };

  saveWorkspaceState(merged, { skipSyncPush: true });

  if (keepActiveId && keepActiveId !== activeViewServiceId) {
    activeViewServiceId = keepActiveId;
    const svc = merged.services.find((s) => s.id === keepActiveId);
    if (svc) ensureServiceView(svc);
    layoutActiveView();
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:state-updated', workspaceState);
  }

  // Backfill any custom site icons if missing
  for (const svc of workspaceState.services) {
    if ((svc.iconKey === 'globe' || svc.presetId === 'custom') && !svc.customIconUrl) {
      void discoverAndPersistServiceIcon(svc.id);
    }
  }
}

async function parseSyncJsonResponse(res: Response): Promise<Record<string, unknown>> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    throw new Error(
      'Server returned a web page instead of the Tabby API. If Pangolin SSO sits in front, use your Unraid LAN URL (e.g. http://unraid-ip:8080) or allow /api/workspace through.'
    );
  }
  return (await res.json()) as Record<string, unknown>;
}

async function pushWorkspaceToServer(throwOnError = false): Promise<void> {
  if (IS_DOCKER || !syncConfig || syncInProgress) return;
  const token = decryptSyncToken(syncConfig);
  if (!token) return;
  const origin = new URL(syncConfig.serverUrl).origin;

  syncInProgress = true;
  emitSyncStatus();
  try {
    const res = await fetch(`${syncConfig.serverUrl}/api/workspace`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: origin,
      },
      body: JSON.stringify({ workspace: workspaceState }),
    });
    if (res.status === 401) {
      syncLastError = 'Sync session expired or password changed — please reconnect in Server Sync.';
      persistSyncConfig(null);
      if (throwOnError) throw new Error(syncLastError);
      return;
    }
    const data = await parseSyncJsonResponse(res);
    if (!res.ok) {
      throw new Error(String(data.error || `Server error (${res.status})`));
    }
    const serverUpdatedAt = typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString();
    workspaceState.updatedAt = serverUpdatedAt;
    lastWrittenWorkspaceUpdatedAt = serverUpdatedAt;
    writeWorkspaceFile(workspaceState);
    syncLastError = null;
    persistSyncConfig({ ...syncConfig, lastSyncedAt: serverUpdatedAt });
  } catch (err) {
    syncLastError = err instanceof Error ? err.message : 'Failed to push workspace to server';
    if (throwOnError) throw err;
  } finally {
    syncInProgress = false;
    emitSyncStatus();
  }
}

async function pullWorkspaceFromServer(forceApply = false, throwOnError = false): Promise<void> {
  if (IS_DOCKER || !syncConfig || syncInProgress) return;
  const token = decryptSyncToken(syncConfig);
  if (!token) return;

  syncInProgress = true;
  emitSyncStatus();
  try {
    const res = await fetch(`${syncConfig.serverUrl}/api/workspace`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
    if (res.status === 401) {
      syncLastError = 'Sync session expired or password changed — please reconnect in Server Sync.';
      persistSyncConfig(null);
      if (throwOnError) throw new Error(syncLastError);
      return;
    }
    const data = await parseSyncJsonResponse(res);
    if (!res.ok) {
      throw new Error(String(data.error || `Server error (${res.status})`));
    }

    const remote = data.workspace as TabbyWorkspaceState | null;
    const remoteTs = remote?.updatedAt ? Date.parse(remote.updatedAt) : 0;
    const localTs = workspaceState.updatedAt ? Date.parse(workspaceState.updatedAt) : 0;

    if (remote && (forceApply || remoteTs > localTs)) {
      applyRemoteWorkspace(remote);
    }
    syncLastError = null;
    persistSyncConfig({ ...syncConfig, lastSyncedAt: new Date().toISOString() });
  } catch (err) {
    syncLastError = err instanceof Error ? err.message : 'Failed to pull workspace from server';
    if (throwOnError) throw err;
  } finally {
    syncInProgress = false;
    emitSyncStatus();
  }
}

scheduleSyncPushHook = () => {
  if (IS_DOCKER || !syncConfig) return;
  if (syncPushTimer) clearTimeout(syncPushTimer);
  syncPushTimer = setTimeout(() => {
    syncPushTimer = null;
    void pushWorkspaceToServer(false);
  }, 1500);
};

ipcMain.handle('tabby:sync-get-status', (event) => {
  assertMainWindowSender(event);
  return getSyncStatusSnapshot();
});

ipcMain.handle(
  'tabby:sync-connect',
  async (event, payload: { serverUrl: string; username: string; password: string }) => {
    assertMainWindowSender(event);
    const serverUrl = normalizeServerBaseUrl(payload.serverUrl);
    const origin = new URL(serverUrl).origin;

    syncInProgress = true;
    syncLastError = null;
    emitSyncStatus();

    try {
      const res = await fetch(`${serverUrl}/api/workspace/pair`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
        },
        body: JSON.stringify({
          username: payload.username,
          password: payload.password,
          deviceName: os.hostname() || 'Windows Desktop',
        }),
      });
      const data = await parseSyncJsonResponse(res);
      if (!res.ok || !data.token) {
        throw new Error(String(data.error || `Sign-in failed (${res.status})`));
      }

      const enc = encryptSyncToken(String(data.token));
      persistSyncConfig({
        serverUrl,
        username: String(data.username || payload.username),
        encrypted: enc.encrypted,
        tokenData: enc.tokenData,
        lastSyncedAt: new Date().toISOString(),
      });

      const remote = data.workspace as TabbyWorkspaceState | null;
      if (remote && Array.isArray(remote.services) && remote.services.length > 0) {
        applyRemoteWorkspace(remote);
      } else {
        // Server has no workspace yet — push this PC's workspace up immediately
        syncInProgress = false;
        await pushWorkspaceToServer(true);
      }

      syncLastError = null;
      emitSyncStatus();
      return { ok: true, status: getSyncStatusSnapshot(), state: workspaceState };
    } catch (err) {
      syncLastError = err instanceof Error ? err.message : 'Failed to connect to server';
      emitSyncStatus();
      throw err;
    } finally {
      syncInProgress = false;
      emitSyncStatus();
    }
  }
);

ipcMain.handle('tabby:sync-disconnect', async (event) => {
  assertMainWindowSender(event);
  if (syncConfig) {
    const token = decryptSyncToken(syncConfig);
    if (token) {
      const origin = new URL(syncConfig.serverUrl).origin;
      await fetch(`${syncConfig.serverUrl}/api/workspace/unpair`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Origin: origin },
      }).catch(() => {});
    }
  }
  if (syncPushTimer) {
    clearTimeout(syncPushTimer);
    syncPushTimer = null;
  }
  syncLastError = null;
  persistSyncConfig(null);
  emitSyncStatus();
  return { ok: true, status: getSyncStatusSnapshot() };
});

ipcMain.handle('tabby:sync-pull', async (event) => {
  assertMainWindowSender(event);
  await pullWorkspaceFromServer(true, true);
  return { ok: true, status: getSyncStatusSnapshot(), state: workspaceState };
});

ipcMain.handle('tabby:sync-push', async (event) => {
  assertMainWindowSender(event);
  await pushWorkspaceToServer(true);
  return { ok: true, status: getSyncStatusSnapshot() };
});

ipcMain.handle(
  'tabby:preview-site-icon',
  async (event, payload: { url: string; partition?: string }) => {
    assertMainWindowSender(event);
    const trimmed = String(payload?.url || '').trim();
    if (!trimmed) return { iconDataUrl: null, brandIconKey: null };
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (!isAllowedWebUrl(normalized)) return { iconDataUrl: null, brandIconKey: null };

    const brandIconKey = matchKnownBrandIconKey(normalized);
    if (brandIconKey) {
      return { iconDataUrl: null, brandIconKey };
    }
    const ses = configurePartitionSession(payload?.partition || 'persist:icon-preview');
    const iconDataUrl = await resolveBestSiteIconDataUrl(ses, normalized, [], true);
    return { iconDataUrl, brandIconKey: null };
  }
);

ipcMain.handle('tabby:refresh-all-icons', async (event) => {
  assertMainWindowSender(event);
  let count = 0;
  for (const svc of workspaceState.services) {
    if (svc.iconKey === 'globe' || svc.presetId === 'custom') {
      svc.customIconUrl = undefined;
      await discoverAndPersistServiceIcon(svc.id, [], true);
      count += 1;
    }
  }
  return { ok: true, count, state: workspaceState };
});

ipcMain.handle('tabby:sleep-inactive-tabs', (event) => {
  assertMainWindowSender(event);
  let slept = 0;
  for (const id of Array.from(serviceViews.keys())) {
    if (id !== activeViewServiceId) {
      destroyServiceView(id);
      slept += 1;
    }
  }
  return { ok: true, slept };
});

ipcMain.handle('tabby:set-start-on-login', (event, enabled: boolean) => {
  assertMainWindowSender(event);
  const next = Boolean(enabled);
  workspaceState.startOnLogin = next;
  saveWorkspaceState(workspaceState, { skipSyncPush: true });
  if (!IS_DOCKER && (process.platform === 'win32' || process.platform === 'darwin')) {
    try {
      app.setLoginItemSettings({ openAtLogin: next });
    } catch {
      // ignore if OS restricts login item registration
    }
  }
  return { ok: true, enabled: next };
});

function startSyncAndWatchers(): void {
  if (IS_DOCKER) {
    // Watch workspace.json inside Docker so pushes from Windows Tabby.exe appear live in Unraid too!
    fs.watchFile(WORKSPACE_FILE, { interval: 2000 }, () => {
      try {
        if (!fs.existsSync(WORKSPACE_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')) as TabbyWorkspaceState;
        if (
          Array.isArray(parsed.services) &&
          Array.isArray(parsed.workspaces) &&
          parsed.updatedAt &&
          parsed.updatedAt !== lastWrittenWorkspaceUpdatedAt
        ) {
          applyRemoteWorkspace(parsed);
        }
      } catch {
        // ignore transient read during rename
      }
    });
    return;
  }

  syncConfig = loadSyncConfig();
  emitSyncStatus();
  if (syncConfig) {
    void pullWorkspaceFromServer(false, false);
  }
  syncPollTimer = setInterval(() => {
    if (syncConfig) void pullWorkspaceFromServer(false, false);
  }, 45_000);
  mainWindow?.on('focus', () => {
    if (syncConfig) void pullWorkspaceFromServer(false, false);
  });
}

function isPrivateLanHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.local') ||
      host.endsWith('.lan') ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

// ─── Built-in SHA-512 Verified Auto-Updater (GitHub Releases) ────────────────
const GITHUB_RELEASES_BASE = 'https://github.com/d1same/tabby/releases';
const RELEASES_PAGE_URL = `${GITHUB_RELEASES_BASE}/latest`;
const LATEST_YML_URL = `${GITHUB_RELEASES_BASE}/latest/download/latest.yml`;
const IS_PORTABLE = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
const MAX_UPDATE_BYTES = 512 * 1024 * 1024; // 512 MB safety cap

interface ParsedUpdateManifest {
  version: string;
  fileName: string;
  sha512: string;
  downloadUrl: string;
}

let updateStatus: AppUpdateStatus = {
  currentVersion: app.getVersion(),
  latestVersion: null,
  status: 'idle',
  progress: 0,
  releaseUrl: RELEASES_PAGE_URL,
  error: null,
  isPortable: IS_PORTABLE,
  isDocker: IS_DOCKER,
};
let pendingUpdateMeta: ParsedUpdateManifest | null = null;
let updateCheckInFlight = false;
let updateDownloadInFlight = false;
let updateInitialTimer: NodeJS.Timeout | null = null;
let updatePollTimer: NodeJS.Timeout | null = null;

function emitUpdateStatus(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:update-status', { ...updateStatus });
  }
}

function setUpdateStatus(patch: Partial<AppUpdateStatus>): AppUpdateStatus {
  updateStatus = { ...updateStatus, ...patch };
  emitUpdateStatus();
  return { ...updateStatus };
}

function isTrustedGitHubHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

function isNewerSemver(latest: string, current: string): boolean {
  const parse = (v: string): [number, number, number, string] | null => {
    const cleaned = v.trim().replace(/^v/i, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(cleaned);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''];
  };
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  // Stable release beats prerelease of the same major.minor.patch
  if (!a[3] && b[3]) return true;
  return false;
}

function parseLatestYml(yamlText: string): ParsedUpdateManifest | null {
  const readScalar = (key: string): string | null => {
    const re = new RegExp(`^${key}:\\s*['"]?([^'"\\r\\n]+)['"]?\\s*$`, 'm');
    const match = re.exec(yamlText);
    return match ? match[1].trim() : null;
  };
  const version = readScalar('version');
  const fileName = readScalar('path');
  const sha512 = readScalar('sha512');
  if (!version || !fileName || !sha512) return null;
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
  if (!/^[A-Za-z0-9._-]+\.exe$/.test(fileName)) return null;
  if (!/^[A-Za-z0-9+/=]{86,92}$/.test(sha512)) return null;
  if (Buffer.from(sha512, 'base64').length !== 64) return null;

  return {
    version,
    fileName,
    sha512,
    downloadUrl: `${GITHUB_RELEASES_BASE}/download/v${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`,
  };
}

async function checkForAppUpdates(silent = false): Promise<AppUpdateStatus> {
  if (IS_DOCKER) {
    return setUpdateStatus({
      currentVersion: app.getVersion(),
      status: 'up-to-date',
      error: null,
      isDocker: true,
    });
  }
  if (updateCheckInFlight || updateDownloadInFlight) {
    return { ...updateStatus };
  }

  updateCheckInFlight = true;
  if (!silent) {
    setUpdateStatus({ status: 'checking', error: null, progress: 0 });
  }

  try {
    const res = await fetch(LATEST_YML_URL, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'User-Agent': `Tabby-Desktop/${app.getVersion()}`,
        'Cache-Control': 'no-cache',
      },
    });

    if (res.status === 404) {
      pendingUpdateMeta = null;
      if (silent) {
        return setUpdateStatus({ status: 'idle', error: null });
      }
      return setUpdateStatus({
        status: 'error',
        error: 'No public update manifest found yet. Make sure the GitHub repo is Public and a v* release is published.',
      });
    }

    if (!res.ok) {
      throw new Error(`Update server responded with HTTP ${res.status}`);
    }
    if (!isTrustedGitHubHttpsUrl(res.url || LATEST_YML_URL)) {
      throw new Error('Blocked update manifest from untrusted host');
    }

    const yamlText = await res.text();
    const manifest = parseLatestYml(yamlText);
    if (!manifest) {
      throw new Error('Invalid update manifest (missing version, installer filename, or SHA-512)');
    }

    const current = app.getVersion();
    const tagReleaseUrl = `${GITHUB_RELEASES_BASE}/tag/v${encodeURIComponent(manifest.version)}`;

    if (isNewerSemver(manifest.version, current)) {
      pendingUpdateMeta = manifest;
      return setUpdateStatus({
        currentVersion: current,
        latestVersion: manifest.version,
        status: 'available',
        progress: 0,
        releaseUrl: tagReleaseUrl,
        error: null,
      });
    }

    pendingUpdateMeta = null;
    return setUpdateStatus({
      currentVersion: current,
      latestVersion: manifest.version,
      status: 'up-to-date',
      progress: 0,
      releaseUrl: tagReleaseUrl,
      error: null,
    });
  } catch (err) {
    if (silent) {
      return setUpdateStatus({ status: 'idle', error: null });
    }
    return setUpdateStatus({
      status: 'error',
      error: err instanceof Error ? err.message : 'Unable to check for updates',
    });
  } finally {
    updateCheckInFlight = false;
  }
}

async function downloadAndInstallUpdate(): Promise<{ ok: boolean }> {
  if (IS_DOCKER || IS_PORTABLE || process.platform !== 'win32') {
    setUpdateStatus({
      status: 'error',
      error: IS_PORTABLE
        ? 'Portable builds cannot self-replace while running. Click Open Release Page to download the latest Portable .exe.'
        : '1-click installer updates are available on Windows installed builds.',
    });
    return { ok: false };
  }
  if (updateDownloadInFlight) return { ok: false };

  if (!pendingUpdateMeta) {
    await checkForAppUpdates(false);
  }
  const meta = pendingUpdateMeta;
  if (!meta) return { ok: false };

  updateDownloadInFlight = true;
  const destPath = path.join(
    os.tmpdir(),
    `tabby-update-${meta.version.replace(/[^0-9A-Za-z._-]/g, '_')}-${crypto.randomBytes(6).toString('hex')}.exe`
  );

  setUpdateStatus({ status: 'downloading', progress: 0, error: null });

  try {
    const res = await fetch(meta.downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(10 * 60 * 1000),
      headers: { 'User-Agent': `Tabby-Desktop/${app.getVersion()}` },
    });

    if (!res.ok || !res.body) {
      throw new Error(`Failed to download update (HTTP ${res.status})`);
    }
    if (!isTrustedGitHubHttpsUrl(res.url || meta.downloadUrl)) {
      throw new Error('Blocked update binary from untrusted host');
    }

    const totalBytes = Number(res.headers.get('content-length') || 0);
    if (totalBytes > MAX_UPDATE_BYTES) {
      throw new Error('Update binary exceeds maximum allowed size');
    }

    const hash = crypto.createHash('sha512');
    const outStream = fs.createWriteStream(destPath, { mode: 0o700 });
    let downloadedBytes = 0;
    let lastPercent = -1;

    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        downloadedBytes += value.byteLength;
        if (downloadedBytes > MAX_UPDATE_BYTES) {
          throw new Error('Update binary exceeded maximum allowed size');
        }

        hash.update(value);
        if (!outStream.write(value)) {
          await new Promise<void>((resolve, reject) => {
            outStream.once('drain', resolve);
            outStream.once('error', reject);
          });
        }

        if (totalBytes > 0) {
          const pct = Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100));
          if (pct !== lastPercent) {
            lastPercent = pct;
            setUpdateStatus({ status: 'downloading', progress: pct });
          }
        }
      }

      await new Promise<void>((resolve, reject) => {
        outStream.end(() => resolve());
        outStream.once('error', reject);
      });
    } catch (streamErr) {
      outStream.destroy();
      throw streamErr;
    }

    const actualDigest = hash.digest();
    const expectedDigest = Buffer.from(meta.sha512, 'base64');
    if (
      actualDigest.length !== expectedDigest.length ||
      !crypto.timingSafeEqual(actualDigest, expectedDigest)
    ) {
      throw new Error('SHA-512 integrity check failed — download was discarded for your security.');
    }

    setUpdateStatus({ status: 'installing', progress: 100, error: null });

    const installer = spawn(destPath, [], {
      detached: true,
      stdio: 'ignore',
    });
    installer.unref();

    setTimeout(() => {
      isQuitting = true;
      app.quit();
    }, 450);

    return { ok: true };
  } catch (err) {
    try {
      fs.rmSync(destPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    setUpdateStatus({
      status: 'error',
      progress: 0,
      error: err instanceof Error ? err.message : 'Update download failed',
    });
    return { ok: false };
  } finally {
    updateDownloadInFlight = false;
  }
}

ipcMain.handle('tabby:update-get-status', (event) => {
  assertMainWindowSender(event);
  return { ...updateStatus, currentVersion: app.getVersion() };
});

ipcMain.handle('tabby:update-check', async (event) => {
  assertMainWindowSender(event);
  return checkForAppUpdates(false);
});

ipcMain.handle('tabby:update-download-and-install', async (event) => {
  assertMainWindowSender(event);
  return downloadAndInstallUpdate();
});

ipcMain.handle('tabby:update-open-releases', async (event) => {
  assertMainWindowSender(event);
  const target = updateStatus.releaseUrl || RELEASES_PAGE_URL;
  if (target.startsWith(`${GITHUB_RELEASES_BASE}`)) {
    await shell.openExternal(target);
    return { ok: true };
  }
  await shell.openExternal(RELEASES_PAGE_URL);
  return { ok: true };
});

// Allow self-signed TLS certificates ONLY for private LAN self-hosted services (e.g. Home Assistant, Unraid, Proxmox)
app.on('certificate-error', (event, _wc, url, _error, _cert, callback) => {
  if (isPrivateLanHost(url)) {
    event.preventDefault();
    callback(true);
    return;
  }
  callback(false);
});

app.on('second-instance', () => {
  showAndFocusWindow();
});

let hasFlushedOnQuit = false;
let sessionFlushTimer: NodeJS.Timeout | null = null;
let autoSleepTimer: NodeJS.Timeout | null = null;

app.on('before-quit', (event) => {
  isQuitting = true;
  if (syncPollTimer) clearInterval(syncPollTimer);
  if (syncPushTimer) clearTimeout(syncPushTimer);
  if (updateInitialTimer) clearTimeout(updateInitialTimer);
  if (updatePollTimer) clearInterval(updatePollTimer);
  if (sessionFlushTimer) clearInterval(sessionFlushTimer);
  if (autoSleepTimer) clearInterval(autoSleepTimer);
  if (layoutCoalesceTimer) clearTimeout(layoutCoalesceTimer);
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
  for (const timer of serviceRetryTimers.values()) clearTimeout(timer);
  serviceRetryTimers.clear();
  activeOsNotifications.clear();
  activeOsNotificationByTag.clear();

  flushDeferredWorkspaceSave();
  saveWindowStateSync();

  if (!hasFlushedOnQuit && (configuredPartitions.size > 0 || vaultClipboardHash)) {
    event.preventDefault();
    hasFlushedOnQuit = true;
    void Promise.allSettled([clearVaultClipboardIfUnchanged(), flushAllSessionStores(1800)]).finally(() => {
      app.quit();
    });
  }
});

app.on('will-quit', () => {
  if (!IS_DOCKER) {
    globalShortcut.unregisterAll();
  }
});

app.whenReady().then(async () => {
  await createMainWindow();
  startSyncAndWatchers();

  // Periodically flush SQLite cookie & storage buffers so crashes or sudden reboots never lose logins
  sessionFlushTimer = setInterval(() => {
    void flushAllSessionStores(2000);
  }, 5 * 60 * 1000);

  // Periodically hibernate idle non-chat/non-mail tabs to keep memory footprint lean
  autoSleepTimer = setInterval(() => {
    runIdleTabAutoSleep();
  }, 2 * 60 * 1000);

  if (!IS_DOCKER) {
    powerMonitor.on('resume', () => {
      // After PC wakes from sleep, give Wi-Fi/VPN ~2.5s to reconnect, then recover any errored tabs
      setTimeout(() => {
        for (const [serviceId, view] of serviceViews.entries()) {
          if (failedServiceUrls.has(serviceId) && !view.webContents.isDestroyed()) {
            const svc = workspaceState.services.find((s) => s.id === serviceId);
            if (svc) reloadServiceView(svc, view.webContents, false);
          }
        }
      }, 2500);
    });
    updateInitialTimer = setTimeout(() => {
      void checkForAppUpdates(true);
    }, 15_000);
    updatePollTimer = setInterval(() => {
      void checkForAppUpdates(true);
    }, 6 * 60 * 60 * 1000);
    try {
      globalShortcut.register('Alt+Shift+T', () => {
        if (mainWindow?.isVisible() && mainWindow.isFocused()) {
          mainWindow.hide();
        } else {
          showAndFocusWindow();
        }
      });
    } catch {
      // ignore if another app holds the hotkey
    }
  }
});

app.on('window-all-closed', () => {
  if (IS_DOCKER || process.platform !== 'darwin') app.quit();
});
