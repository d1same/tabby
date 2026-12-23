import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import {
  app,
  BrowserWindow,
  WebContentsView,
  Notification,
  Tray,
  clipboard,
  desktopCapturer,
  dialog,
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
  CompanionViewStatus,
  ServerSyncStatus,
  ServiceInstance,
  ServiceMemoryUsage,
  ServiceRuntimeStatus,
  ServiceStack,
  TabbyMemorySnapshot,
  TabbyWorkspaceState,
} from '@tabby/shared';
import {
  MAX_ICON_BYTES,
  NO_BADGE_PRESETS,
  SW_PRELOAD_EXCLUDE_MATCHES,
  buildPersistedCookieDetails,
  detectCompanionKind,
  detectSafeImageMime,
  extractOtpCode,
  isAllowedWebUrl,
  isAutoStartService,
  isCookieInsertCause,
  isGoogleAuthUrl,
  isGoogleSessionPartition,
  isGoogleSuiteUrl,
  isInViewCompanionTarget,
  isLoopbackUrl,
  isMicrosoft365Url,
  isOtpAutoCopyEligible,
  isPathContainedIn,
  isPrivateLanHost,
  isProtectedFromAutoSleep,
  isSafeCustomIconUrl,
  isSafeExternalProtocol,
  isSameAppOrOrigin,
  isTrustedOAuthHost,
  isValidSessionPartition,
  isVaultPartitionOrDomain,
  isVaultService,
  matchKnownBrandIconKey,
  mergeWorkspaceStates,
  normalizeSyncServerUrl,
  sanitizeBadgeTag,
  sanitizeStackId,
  scoreFaviconCandidate,
  shouldUseNativeGoogleUa,
  shouldUseStrictChromeUa,
} from './securityPolicy';
import {
  GITHUB_RELEASES_BASE,
  LATEST_YML_URL,
  MAX_UPDATE_BYTES,
  RELEASES_PAGE_URL,
  fetchTrustedGitHubUrl,
  isNewerSemver,
  isTrustedGitHubHttpsUrl,
  parseLatestYml,
  verifySha512Digest,
  type ParsedUpdateManifest,
} from './updater';
import {
  RETRY_DELAYS_SEC,
  TRANSIENT_NETWORK_ERRORS,
  buildLoadErrorHtml,
} from './errorPage';

const IS_DOCKER = process.env.TABBY_DOCKER === '1';
const DATA_DIR =
  process.env.TABBY_DATA_DIR ||
  (IS_DOCKER ? '/data' : path.join(app.getPath('appData'), 'Tabby'));
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const CONFIG_DIR = path.join(DATA_DIR, 'config');
const FILES_DIR = path.join(DATA_DIR, 'shared-files');
const DOWNLOADS_DIR = IS_DOCKER ? path.join(FILES_DIR, 'Downloads') : app.getPath('downloads');
const WORKSPACE_FILE = path.join(CONFIG_DIR, 'workspace.json');
const WORKSPACE_BACKUP_FILE = `${WORKSPACE_FILE}.bak`;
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
app.setName('Tabby');
app.setPath('userData', PROFILES_DIR);
if (process.platform === 'win32') {
  app.setAppUserModelId('com.d1same.tabby');
}

if (!IS_DOCKER) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    // Exit synchronously so a second instance NEVER races on workspace.json or profiles
    app.exit(0);
  }
}

if (IS_DOCKER) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('password-store', 'basic');
  app.commandLine.appendSwitch('disable-dev-shm-usage');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('disable-smooth-scrolling');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
}
// Keep Chromium renderer backgrounding, V8 MemoryReducer, and Windows Efficiency Mode (EcoQoS) enabled so
// hidden tabs release GPU surfaces & compact JS heaps automatically; WebSocket/Push notifications still wake tabs.
// Tune V8 and Blink cache eviction so running 10+ isolated mail & chat partitions uses substantially less RAM.
app.commandLine.appendSwitch('js-flags', '--optimize-for-size --max-semi-space-size=4');
app.commandLine.appendSwitch('aggressive-cache-discard');

function getUaPlatformFragment(): string {
  if (process.platform === 'win32') return 'Windows NT 10.0; Win64; x64';
  if (process.platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7';
  return 'X11; Linux x86_64';
}

function buildChromeUserAgent(): string {
  const chromeVersion = process.versions.chrome || '156.0.8078.109';
  return `Mozilla/5.0 (${getUaPlatformFragment()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

// Clean Tabby browser UA (omits Electron/<ver> and @tabby/core while preserving a genuine Tabby/<ver>
// browser token). Empirically measured on Electron 45.5.0:
// - Passes Google Sign-In (/v3/signin/identifier -> normal lookup; bare CHROME_UA triggers /v3/signin/rejected)
// - Avoids exposing Electron/<ver> or @tabby/core to Google Gemini / WAA BotGuard / Google AI
// - Passes ChatGPT, Claude, Notion, Outlook, Discord, Slack, Telegram, X, Spotify, Netflix, and Twitch
// Only WhatsApp Web strictly demands bare CHROME_UA (handled by shouldUseStrictChromeUa).
function buildTabbyBrowserUserAgent(): string {
  const chromeVersion = process.versions.chrome || '156.0.8078.109';
  const appVersion = (app.getVersion() || '1.4.2').replace(/[^0-9A-Za-z._-]/g, '') || '1.4.2';
  return `Mozilla/5.0 (${getUaPlatformFragment()}) AppleWebKit/537.36 (KHTML, like Gecko) Tabby/${appVersion} Chrome/${chromeVersion} Safari/537.36`;
}

const CHROME_UA = buildChromeUserAgent();
const TABBY_BROWSER_UA = buildTabbyBrowserUserAgent();

function getAcceptLanguages(): string {
  try {
    const raw = (app.getLocale() || 'en-US').trim();
    if (!raw) return 'en-US,en';
    const base = raw.split('-')[0]?.toLowerCase();
    if (base && base !== raw.toLowerCase()) {
      return `${raw},${base}`;
    }
    return raw.toLowerCase() === 'en' ? 'en-US,en' : `${raw},en-US,en`;
  } catch {
    return 'en-US,en';
  }
}

function getUserAgentForPartition(partition: string, serviceUrl?: string): string {
  const services = typeof workspaceState !== 'undefined' ? workspaceState.services : undefined;
  return shouldUseStrictChromeUa(partition, serviceUrl, services) ? CHROME_UA : TABBY_BROWSER_UA;
}

function getUserAgentForPopup(partition: string, targetUrl?: string, ownerUrl?: string, startedBlank = false): string {
  if (startedBlank) return TABBY_BROWSER_UA;
  if (targetUrl && (isGoogleAuthUrl(targetUrl) || isTrustedOAuthHost(targetUrl))) {
    return TABBY_BROWSER_UA;
  }
  return getUserAgentForPartition(partition, targetUrl || ownerUrl);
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
    keepSessionCookies: true,
    autoStartMailAndChats: true,
    autoSleepMinutes: 60,
    clipboardAutoClearSeconds: 45,
    externalLinkMode: 'browser',
  };
}

let workspaceState: TabbyWorkspaceState;
let mainWindow: BrowserWindow | null = null;
let contentBounds: Rectangle = { x: 56, y: 0, width: 1200, height: 800 };
let contentVisible = true;
let activeViewServiceId: string | null = null;
let workspaceRecoveryBlockedSync = false;
let hasUnpushedWorkspaceChanges = false;
let lastSyncedServerUpdatedAt = '';

const EXTERNAL_LINKS_PARTITION = 'external-links';
const MAX_OPEN_POPUPS = 10;
const DANGEROUS_DOWNLOAD_EXTENSIONS = new Set([
  '.exe',
  '.msi',
  '.msp',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.js',
  '.jse',
  '.hta',
  '.scr',
  '.lnk',
  '.reg',
  '.jar',
  '.sh',
  '.com',
  '.pif',
  '.wsf',
  '.cpl',
]);

const serviceViews = new Map<string, WebContentsView>();
const runtimeStatuses = new Map<string, ServiceRuntimeStatus>();
const configuredPartitions = new Set<string>();
const webContentsToServiceId = new Map<number, string>();
const companionWebContentsToServiceId = new Map<number, string>();
const popupWebContentsToServiceId = new Map<number, string>();
const popupWebContentsToPartition = new Map<number, string>();
const partitionPopups = new Map<string, Set<BrowserWindow>>();
const authoritativeBadgeAtByService = new Map<string, number>();
const promotedCookieKeysByPartition = new Map<string, Map<string, { url: string; name: string }>>();
const tofuApprovedCerts = new Map<string, string>();
const tofuPromptInFlight = new Map<string, Promise<boolean>>();
const permissionGrantCache = new Map<string, boolean>();
const permissionPromptInFlight = new Map<string, Promise<boolean>>();
const externalLinkTimestamps: number[] = [];
const downloadTimestampsByPartition = new Map<string, number[]>();
const serviceIpcRateMap = new Map<string, number[]>();

function isRateLimited(bucketKey: string, maxPerWindow: number, windowMs: number): boolean {
  const now = Date.now();
  const prev = serviceIpcRateMap.get(bucketKey) ?? [];
  const recent = prev.filter((t) => now - t < windowMs);
  if (recent.length >= maxPerWindow) {
    serviceIpcRateMap.set(bucketKey, recent);
    return true;
  }
  recent.push(now);
  serviceIpcRateMap.set(bucketKey, recent);
  if (serviceIpcRateMap.size > 500) {
    for (const [k, v] of serviceIpcRateMap.entries()) {
      if (v.length === 0 || now - v[v.length - 1] > 60_000) serviceIpcRateMap.delete(k);
    }
  }
  return false;
}

function checkExternalOpenRateLimit(): boolean {
  const now = Date.now();
  while (externalLinkTimestamps.length > 0 && now - externalLinkTimestamps[0] >= 10_000) {
    externalLinkTimestamps.shift();
  }
  if (externalLinkTimestamps.length >= 5) return false;
  externalLinkTimestamps.push(now);
  return true;
}

function checkDownloadRateLimit(partition: string): boolean {
  const now = Date.now();
  const prev = downloadTimestampsByPartition.get(partition) ?? [];
  const recent = prev.filter((t) => now - t < 10_000);
  if (recent.length >= 10) {
    downloadTimestampsByPartition.set(partition, recent);
    return false;
  }
  recent.push(now);
  downloadTimestampsByPartition.set(partition, recent);
  return true;
}

function countOpenPopups(): number {
  let count = 0;
  for (const set of partitionPopups.values()) {
    for (const win of Array.from(set)) {
      if (win.isDestroyed()) set.delete(win);
      else count += 1;
    }
  }
  return count;
}

function trackPopupWindow(win: BrowserWindow, partition: string, ownerServiceId?: string): void {
  let set = partitionPopups.get(partition);
  if (!set) {
    set = new Set<BrowserWindow>();
    partitionPopups.set(partition, set);
  }
  set.add(win);
  const wcId = win.webContents.id;
  popupWebContentsToPartition.set(wcId, partition);
  if (ownerServiceId && partition !== EXTERNAL_LINKS_PARTITION) {
    popupWebContentsToServiceId.set(wcId, ownerServiceId);
  }
  const cleanup = () => {
    set?.delete(win);
    if (set && set.size === 0) partitionPopups.delete(partition);
    popupWebContentsToPartition.delete(wcId);
    popupWebContentsToServiceId.delete(wcId);
  };
  win.once('closed', cleanup);
  win.webContents.once('destroyed', cleanup);
}

function closePopupsForPartition(partition: string): void {
  const set = partitionPopups.get(partition);
  if (!set) return;
  for (const win of Array.from(set)) {
    try {
      if (!win.isDestroyed()) win.close();
    } catch {
      // ignore close error
    }
  }
  partitionPopups.delete(partition);
}

interface CompanionEntry {
  view: WebContentsView;
  active: boolean;
  url: string;
  kind: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  lastActiveAt: number;
}
const companionViews = new Map<string, CompanionEntry>();
const preloadThrottleTimers = new Map<string, NodeJS.Timeout>();

function clearPreloadThrottleTimer(serviceId: string): void {
  const timer = preloadThrottleTimers.get(serviceId);
  if (timer) {
    clearTimeout(timer);
    preloadThrottleTimers.delete(serviceId);
  }
}

function forceCloseWebContents(wc: Electron.WebContents): void {
  if (wc.isDestroyed()) return;
  // Bypass page beforeunload prompts when intentionally sleeping or destroying a tab so Chromium
  // never leaves orphaned zombie renderer processes consuming RAM after Tabby drops the view.
  wc.once('will-prevent-unload', (ev) => {
    ev.preventDefault();
  });
  try {
    wc.close({ waitForBeforeUnload: false });
  } catch {
    try {
      wc.close();
    } catch {
      // ignore
    }
  }
}

function getCompanionStatusSnapshot(serviceId: string): CompanionViewStatus {
  const entry = companionViews.get(serviceId);
  if (!entry || entry.view.webContents.isDestroyed()) {
    return {
      serviceId,
      active: false,
      open: false,
      url: '',
      kind: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
    };
  }
  return {
    serviceId,
    active: entry.active,
    open: true,
    url: entry.url,
    kind: entry.kind,
    title: entry.title,
    loading: entry.loading,
    canGoBack: entry.canGoBack,
    canGoForward: entry.canGoForward,
  };
}

function emitCompanionStatus(serviceId: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:companion-update', getCompanionStatusSnapshot(serviceId));
  }
}

function getActiveDisplayView(serviceId: string | null): WebContentsView | undefined {
  if (!serviceId) return undefined;
  const comp = companionViews.get(serviceId);
  if (comp?.active && !comp.view.webContents.isDestroyed()) {
    return comp.view;
  }
  return serviceViews.get(serviceId);
}

function sleepSyncBrief(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback brief spin if SharedArrayBuffer is unavailable
    }
  }
}

function isRetryableFsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

function writeFileAtomic(filePath: string, data: string, mode?: number): void {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'w', mode ?? 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        lastErr = null;
        break;
      } catch (renameErr) {
        lastErr = renameErr;
        if (!isRetryableFsLockError(renameErr) || attempt === 4) {
          throw renameErr;
        }
        sleepSyncBrief(35 * (attempt + 1));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function readFileWithRetry(filePath: string): string {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsLockError(err) || attempt === 4) {
        throw err;
      }
      sleepSyncBrief(40 * (attempt + 1));
    }
  }
  throw lastErr;
}

function writeWorkspaceFile(next: TabbyWorkspaceState): boolean {
  try {
    if (fs.existsSync(WORKSPACE_FILE)) {
      try {
        const existingRaw = readFileWithRetry(WORKSPACE_FILE);
        if (existingRaw.trim().length > 2) {
          JSON.parse(existingRaw);
          writeFileAtomic(WORKSPACE_BACKUP_FILE, existingRaw, 0o600);
        }
      } catch {
        // do not overwrite a valid .bak with a corrupted primary
      }
    }
    writeFileAtomic(WORKSPACE_FILE, JSON.stringify(next, null, 2), 0o600);
    return true;
  } catch (err) {
    console.error('[tabby] Failed to persist workspace.json:', err instanceof Error ? err.message : err);
    return false;
  }
}

function sanitizeIncomingStacks(rawStacks: unknown): ServiceStack[] | undefined {
  if (!Array.isArray(rawStacks)) return undefined;
  const safe: ServiceStack[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.min(rawStacks.length, 20); i++) {
    const item = rawStacks[i] as Partial<ServiceStack> | null;
    if (!item || typeof item !== 'object') continue;
    const id = sanitizeStackId(item.id);
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 32) : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const badgeTag = sanitizeBadgeTag(item.badgeTag);
    safe.push({
      id,
      name,
      iconKey: typeof item.iconKey === 'string' && item.iconKey.trim() ? item.iconKey.trim().slice(0, 40) : 'mail',
      accentColor:
        typeof item.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(item.accentColor)
          ? item.accentColor
          : '#38BDF8',
      ...(badgeTag ? { badgeTag } : {}),
      ...(item.keepAlive === false ? { keepAlive: false } : {}),
      order: Number.isFinite(Number(item.order)) ? Number(item.order) : i,
    });
  }
  return safe.length > 0 ? safe : undefined;
}

const VALID_SERVICE_CATEGORIES = new Set<ServiceInstance['category']>([
  'messaging',
  'mail-calendar',
  'social',
  'home-tools',
  'ai',
  'media',
  'custom',
]);

function sanitizeIncomingWorkspaces(rawWorkspaces: unknown): TabbyWorkspaceState['workspaces'] {
  if (!Array.isArray(rawWorkspaces)) return [];
  const seen = new Set<string>();
  const out: TabbyWorkspaceState['workspaces'] = [];
  for (let i = 0; i < Math.min(rawWorkspaces.length, 30); i += 1) {
    const w = rawWorkspaces[i] as { id?: unknown; name?: unknown; icon?: unknown; order?: unknown } | null;
    if (!w || typeof w !== 'object' || typeof w.id !== 'string' || typeof w.name !== 'string') continue;
    const id = w.id.trim().slice(0, 64);
    const name = w.name.trim().slice(0, 48);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      icon: typeof w.icon === 'string' && w.icon.trim() ? w.icon.trim().slice(0, 40) : 'folder',
      order: Number.isFinite(Number(w.order)) ? Number(w.order) : i,
    });
  }
  return out;
}

function sanitizeDeletedServiceIds(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 500) break;
    const id = k.trim().slice(0, 96);
    if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (typeof v === 'string' && Number.isFinite(Date.parse(v))) {
      out[id] = v;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function sanitizeIncomingService(svc: ServiceInstance): ServiceInstance | null {
  if (!svc || typeof svc !== 'object') return null;
  if (typeof svc.id !== 'string' || !svc.id.trim()) return null;
  if (typeof svc.url !== 'string' || !isAllowedWebUrl(svc.url)) return null;
  if (!isValidSessionPartition(svc.sessionPartition)) return null;
  const id = svc.id.trim().slice(0, 96);
  const presetId = typeof svc.presetId === 'string' && svc.presetId.trim() ? svc.presetId.trim().slice(0, 64) : 'custom';
  const name = typeof svc.name === 'string' && svc.name.trim() ? svc.name.trim().slice(0, 80) : 'App';
  const category = VALID_SERVICE_CATEGORIES.has(svc.category) ? svc.category : 'custom';
  const workspaceIds = Array.isArray(svc.workspaceIds)
    ? Array.from(
        new Set(
          svc.workspaceIds
            .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            .slice(0, 30)
            .map((w) => w.trim().slice(0, 64))
        )
      )
    : ['all'];
  if (!workspaceIds.includes('all')) workspaceIds.unshift('all');
  const accentColor =
    typeof svc.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(svc.accentColor)
      ? svc.accentColor
      : '#38BDF8';
  const iconKey = typeof svc.iconKey === 'string' && svc.iconKey.trim() ? svc.iconKey.trim().slice(0, 48) : 'globe';
  const customIconUrl =
    typeof svc.customIconUrl === 'string' && svc.customIconUrl && isSafeCustomIconUrl(svc.customIconUrl)
      ? svc.customIconUrl
      : undefined;
  const badgeTag = sanitizeBadgeTag(svc.badgeTag);
  const stackId = sanitizeStackId(svc.stackId);
  const createdAt =
    typeof svc.createdAt === 'string' && Number.isFinite(Date.parse(svc.createdAt))
      ? svc.createdAt
      : new Date().toISOString();

  return {
    id,
    presetId,
    name,
    url: svc.url,
    category,
    workspaceIds,
    accentColor,
    iconKey,
    ...(customIconUrl ? { customIconUrl } : {}),
    ...(badgeTag ? { badgeTag } : {}),
    ...(stackId ? { stackId } : {}),
    sessionPartition: svc.sessionPartition,
    muted: Boolean(svc.muted),
    notificationsEnabled: svc.notificationsEnabled !== false,
    pinned: Boolean(svc.pinned),
    zoomFactor: Number.isFinite(Number(svc.zoomFactor)) ? Math.min(2, Math.max(0.5, Number(svc.zoomFactor))) : 1,
    order: Number.isFinite(Number(svc.order)) ? Number(svc.order) : 0,
    createdAt,
  };
}

function parseWorkspaceFileSafe(filePath: string): TabbyWorkspaceState | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = readFileWithRetry(filePath);
  const parsed = JSON.parse(raw) as TabbyWorkspaceState;
  if (!parsed || !Array.isArray(parsed.services) || !Array.isArray(parsed.workspaces)) {
    return null;
  }
  const safeServices = parsed.services
    .slice(0, 200)
    .map((s) => sanitizeIncomingService(s))
    .filter((s): s is ServiceInstance => s !== null);
  const safeWorkspaces = sanitizeIncomingWorkspaces(parsed.workspaces);
  const safeStacks = sanitizeIncomingStacks(parsed.stacks);
  const safeDeleted = sanitizeDeletedServiceIds(parsed.deletedServiceIds);
  const starterWorkspaces = createStarterState().workspaces;
  return {
    version: 1,
    workspaces: safeWorkspaces.length > 0 ? safeWorkspaces : starterWorkspaces,
    ...(safeStacks ? { stacks: safeStacks } : {}),
    services: safeServices,
    activeWorkspaceId:
      typeof parsed.activeWorkspaceId === 'string' && parsed.activeWorkspaceId.trim()
        ? parsed.activeWorkspaceId.trim().slice(0, 64)
        : 'all',
    activeServiceId:
      parsed.activeServiceId && safeServices.some((s) => s.id === parsed.activeServiceId)
        ? parsed.activeServiceId
        : safeServices[0]?.id ?? null,
    sidebarCollapsed: parsed.sidebarCollapsed !== false,
    showTopBar: Boolean(parsed.showTopBar),
    dndEnabled: Boolean(parsed.dndEnabled),
    theme: parsed.theme === 'light' ? 'light' : 'dark',
    keepSessionCookies: parsed.keepSessionCookies !== false,
    autoStartMailAndChats: parsed.autoStartMailAndChats !== false,
    autoSleepMinutes:
      typeof parsed.autoSleepMinutes === 'number' && Number.isFinite(parsed.autoSleepMinutes)
        ? Math.max(0, Math.min(1440, Math.round(parsed.autoSleepMinutes)))
        : 60,
    clipboardAutoClearSeconds:
      typeof parsed.clipboardAutoClearSeconds === 'number' && Number.isFinite(parsed.clipboardAutoClearSeconds)
        ? Math.max(0, Math.min(600, Math.round(parsed.clipboardAutoClearSeconds)))
        : 45,
    externalLinkMode: parsed.externalLinkMode === 'popup' ? 'popup' : 'browser',
    ...(typeof parsed.startOnLogin === 'boolean' ? { startOnLogin: parsed.startOnLogin } : {}),
    ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
    ...(safeDeleted ? { deletedServiceIds: safeDeleted } : {}),
  };
}

function loadWorkspaceState(): TabbyWorkspaceState {
  const primaryExists = fs.existsSync(WORKSPACE_FILE);
  if (primaryExists) {
    try {
      const loaded = parseWorkspaceFileSafe(WORKSPACE_FILE);
      if (loaded) return loaded;
    } catch (err) {
      console.error('[tabby] Failed to read primary workspace.json, trying backup:', err instanceof Error ? err.message : err);
    }

    // Automatic fallback to verified .bak copy so transient AV locks / power loss NEVER wipe accounts
    if (fs.existsSync(WORKSPACE_BACKUP_FILE)) {
      try {
        const recovered = parseWorkspaceFileSafe(WORKSPACE_BACKUP_FILE);
        if (recovered) {
          writeFileAtomic(WORKSPACE_FILE, JSON.stringify(recovered, null, 2), 0o600);
          return recovered;
        }
      } catch (bakErr) {
        console.error('[tabby] Backup workspace.json.bak also failed:', bakErr instanceof Error ? bakErr.message : bakErr);
      }
    }

    // Quarantine unrecoverable primary file instead of silently overwriting it with starter defaults,
    // and block auto-sync push so defaults can never clobber the remote server!
    try {
      const quarantine = `${WORKSPACE_FILE}.corrupt.${Date.now()}`;
      fs.renameSync(WORKSPACE_FILE, quarantine);
      console.error(`[tabby] Quarantined corrupted workspace file to ${quarantine}`);
    } catch {
      // ignore quarantine failure
    }
    workspaceRecoveryBlockedSync = true;
    return createStarterState();
  }

  // First-ever launch (no workspace.json yet): check if .bak exists before creating starter state
  if (fs.existsSync(WORKSPACE_BACKUP_FILE)) {
    try {
      const recovered = parseWorkspaceFileSafe(WORKSPACE_BACKUP_FILE);
      if (recovered) {
        writeFileAtomic(WORKSPACE_FILE, JSON.stringify(recovered, null, 2), 0o600);
        return recovered;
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
let refreshTrayMenuHook: (() => void) | null = null;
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
  if (!options?.skipSyncPush) {
    workspaceRecoveryBlockedSync = false;
    hasUnpushedWorkspaceChanges = true;
  }
  if (refreshTrayMenuHook) {
    refreshTrayMenuHook();
  }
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
  if (!options?.skipSyncPush && !workspaceRecoveryBlockedSync && scheduleSyncPushHook) {
    scheduleSyncPushHook();
  }
}

workspaceState = loadWorkspaceState();
lastWrittenWorkspaceUpdatedAt = workspaceState.updatedAt || '';

const serviceLastActiveAt = new Map<string, number>();
const pendingCookiePromotions = new Map<string, NodeJS.Timeout>();
const pendingPartitionFlushes = new Map<string, NodeJS.Timeout>();

function cancelPendingCookieOpsForPartition(partition: string): void {
  const prefix = `${partition}|`;
  for (const [key, timer] of Array.from(pendingCookiePromotions.entries())) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer);
      pendingCookiePromotions.delete(key);
    }
  }
  const flushTimer = pendingPartitionFlushes.get(partition);
  if (flushTimer) {
    clearTimeout(flushTimer);
    pendingPartitionFlushes.delete(partition);
  }
}

function recordPromotedCookie(partition: string, dedupeKey: string, url: string, name: string): void {
  let map = promotedCookieKeysByPartition.get(partition);
  if (!map) {
    map = new Map<string, { url: string; name: string }>();
    promotedCookieKeysByPartition.set(partition, map);
  }
  map.set(dedupeKey, { url, name });
}

async function demotePromotedSessionCookies(): Promise<void> {
  for (const timer of pendingCookiePromotions.values()) clearTimeout(timer);
  pendingCookiePromotions.clear();
  for (const [partition, promoted] of Array.from(promotedCookieKeysByPartition.entries())) {
    try {
      const ses = session.fromPartition(partition);
      for (const entry of promoted.values()) {
        await ses.cookies.remove(entry.url, entry.name).catch(() => {});
      }
      await ses.cookies.flushStore().catch(() => {});
    } catch {
      // ignore demotion error
    }
  }
  promotedCookieKeysByPartition.clear();
}

function cleanupOrphanedPartitionIfUnused(partition: string): void {
  if (!partition || !partition.startsWith('persist:service-')) return;
  const stillUsed = workspaceState.services.some((s) => s.sessionPartition === partition);
  if (stillUsed) return;
  cancelPendingCookieOpsForPartition(partition);
  closePopupsForPartition(partition);
  promotedCookieKeysByPartition.delete(partition);
  configuredPartitions.delete(partition);
  void (async () => {
    try {
      const ses = session.fromPartition(partition);
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearAuthCache();
      await ses.cookies.flushStore().catch(() => {});
    } catch {
      // ignore orphaned partition cleanup failure
    }
  })();
}

function schedulePartitionFlush(partition: string): void {
  if (isQuitting) return;
  const existing = pendingPartitionFlushes.get(partition);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingPartitionFlushes.delete(partition);
    try {
      const ses = session.fromPartition(partition);
      ses.flushStorageData();
      void ses.cookies.flushStore().catch(() => {});
    } catch {
      // ignore flush error
    }
  }, 5000);
  pendingPartitionFlushes.set(partition, timer);
}

async function promoteSessionCookiesForPartition(partition: string): Promise<void> {
  if (workspaceState.keepSessionCookies === false) return;
  if (partition === EXTERNAL_LINKS_PARTITION) return;
  try {
    const ses = session.fromPartition(partition);
    const cookies = await ses.cookies.get({});
    for (const cookie of cookies) {
      const plan = buildPersistedCookieDetails(cookie, partition, workspaceState.services);
      if (!plan) continue;
      try {
        await ses.cookies.set(plan.details);
        const cleanDomain = (cookie.domain || '').replace(/^\./, '');
        const dedupeKey = `${partition}|${cleanDomain}|${cookie.path || '/'}|${cookie.name}`;
        recordPromotedCookie(partition, dedupeKey, plan.details.url, cookie.name);
      } catch {
        // ignore cookies rejected by browser prefix/SameSite rules
      }
    }
  } catch {
    // ignore partition enumeration error
  }
}

async function flushAllSessionStores(timeoutMs = 5000, sweepSessionCookies = false): Promise<void> {
  const partitions = new Set<string>(configuredPartitions);
  for (const svc of workspaceState.services) {
    if (isValidSessionPartition(svc.sessionPartition) && serviceViews.has(svc.id)) {
      partitions.add(svc.sessionPartition);
    }
  }
  partitions.delete(EXTERNAL_LINKS_PARTITION);
  if (partitions.size === 0) return;

  for (const timer of pendingCookiePromotions.values()) clearTimeout(timer);
  pendingCookiePromotions.clear();
  for (const timer of pendingPartitionFlushes.values()) clearTimeout(timer);
  pendingPartitionFlushes.clear();

  const tasks = Array.from(partitions).map(async (partition) => {
    try {
      if (sweepSessionCookies) {
        await promoteSessionCookiesForPartition(partition);
      }
      const ses = session.fromPartition(partition);
      ses.flushStorageData();
      await ses.cookies.flushStore();
    } catch {
      // ignore individual session flush errors on shutdown
    }
  });
  await Promise.race([
    Promise.allSettled(tasks).then(() => new Promise<void>((resolve) => setTimeout(resolve, 120))),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// Vault & OTP clipboard auto-clear: stores ONLY SHA-256 digest of copied secret (never plaintext in RAM)
let vaultClipboardTimer: NodeJS.Timeout | null = null;
let vaultClipboardHash: string | null = null;

async function notifyGatewayClipboardCleared(): Promise<void> {
  if (!IS_DOCKER) return;
  try {
    const token = readInternalToken();
    await fetch(`${GATEWAY_INTERNAL_URL}/api/internal/clipboard-cleared`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-tabby-internal-token': token } : {}),
      },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // ignore transient gateway disconnect
  }
}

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
        await notifyGatewayClipboardCleared();
      }
    }
  } catch {
    // ignore clipboard read errors
  }
}

function scheduleVaultClipboardClearForText(text: string): void {
  const clearSec = workspaceState.clipboardAutoClearSeconds ?? 45;
  if (clearSec <= 0 || !text) return;
  if (vaultClipboardTimer) clearTimeout(vaultClipboardTimer);
  vaultClipboardHash = crypto.createHash('sha256').update(text).digest('hex');
  vaultClipboardTimer = setTimeout(() => {
    void clearVaultClipboardIfUnchanged();
  }, clearSec * 1000);
}

function scheduleVaultClipboardClear(): void {
  const clearSec = workspaceState.clipboardAutoClearSeconds ?? 45;
  if (clearSec <= 0) return;
  setTimeout(() => {
    void (async () => {
      try {
        const text = await Promise.resolve(clipboard.readText());
        if (!text) return;
        scheduleVaultClipboardClearForText(text);
      } catch {
        // ignore clipboard read errors
      }
    })();
  }, 150);
}

function uniqueDownloadPath(fileName: string): string {
  const rawBase = path.basename(String(fileName || 'download.bin')).trim();
  const sanitized = rawBase
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  const safe = (sanitized || 'download.bin').slice(0, 180);
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;

  for (let i = 0; i < 1000; i += 1) {
    const candidate = i === 0 ? safe : `${stem} (${i})${ext}`;
    const fullPath = path.join(DOWNLOADS_DIR, candidate);
    try {
      const fd = fs.openSync(fullPath, 'wx', 0o600);
      fs.closeSync(fd);
      return fullPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      throw err;
    }
  }
  const fallback = `${stem}-${crypto.randomBytes(4).toString('hex')}${ext}`;
  const fullFallback = path.join(DOWNLOADS_DIR, fallback);
  const fd = fs.openSync(fullFallback, 'wx', 0o600);
  fs.closeSync(fd);
  return fullFallback;
}

function resolveServiceForPartitionOrigin(partition: string, origin: string): ServiceInstance | undefined {
  const candidates = workspaceState.services.filter((s) => s.sessionPartition === partition);
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) {
    if (!origin) return candidates[0];
    return isSameAppOrOrigin(origin, candidates[0].url, partition) ? candidates[0] : undefined;
  }
  if (!origin) return undefined;
  const exactOrigin = candidates.find((s) => {
    try {
      return new URL(s.url).origin === origin;
    } catch {
      return false;
    }
  });
  if (exactOrigin) return exactOrigin;
  const sameApp = candidates.find((s) => isSameAppOrOrigin(origin, s.url, partition));
  return sameApp;
}

function promptUserForPermission(
  svc: ServiceInstance,
  origin: string,
  permission: 'media' | 'clipboard-read'
): Promise<boolean> {
  const cacheKey = `${svc.id}|${origin}|${permission}`;
  const cached = permissionGrantCache.get(cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);

  const inFlight = permissionPromptInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const label = permission === 'media' ? 'camera and microphone' : 'clipboard contents';
  const task = (async () => {
    try {
      const parentWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const res = parentWin
        ? await dialog.showMessageBox(parentWin, {
            type: 'question',
            buttons: ['Allow', 'Deny'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            title: 'Permission Request',
            message: `Allow ${svc.name} to access your ${label}?`,
            detail: `Origin: ${origin}\n\nThis choice will be remembered for this session.`,
          })
        : await dialog.showMessageBox({
            type: 'question',
            buttons: ['Allow', 'Deny'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            title: 'Permission Request',
            message: `Allow ${svc.name} to access your ${label}?`,
            detail: `Origin: ${origin}\n\nThis choice will be remembered for this session.`,
          });
      const granted = res.response === 0;
      permissionGrantCache.set(cacheKey, granted);
      return granted;
    } catch {
      return false;
    } finally {
      permissionPromptInFlight.delete(cacheKey);
    }
  })();

  permissionPromptInFlight.set(cacheKey, task);
  return task;
}

function installDockerLoopbackBlocker(ses: Electron.Session): void {
  if (!IS_DOCKER) return;
  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    if (isLoopbackUrl(details.url)) {
      callback({ cancel: true });
      return;
    }
    callback({});
  });
}

const geminiHygieneCheckedPartitions = new Set<string>();

function runOneTimeGeminiHygieneIfNeeded(ses: Electron.Session, partition: string, serviceUrl?: string): void {
  if (geminiHygieneCheckedPartitions.has(partition)) return;
  const isGoogle = shouldUseNativeGoogleUa(partition, serviceUrl, workspaceState.services);
  if (!isGoogle) return;
  geminiHygieneCheckedPartitions.add(partition);

  const safePartKey = partition.replace(/[^a-zA-Z0-9._-]/g, '_');
  const markerPath = path.join(CONFIG_DIR, `.gemini-hygiene-v1-${safePartKey}`);
  if (fs.existsSync(markerPath)) return;

  // One-time safe cleanup after upgrading from <= v1.4.1:
  // Clears ONLY host-scoped gemini.google.com cookies (which <= v1.4.0's cookie promoter could have
  // rewritten to 30-day persistent cookies) and gemini.google.com SW/CacheStorage, while leaving
  // .google.com / accounts.google.com login cookies 100% untouched so Gmail/Drive/Calendar stay signed in.
  void (async () => {
    try {
      const cookies = await ses.cookies.get({});
      let removedAny = false;
      for (const c of cookies) {
        const cleanDom = (c.domain || '').replace(/^\./, '').toLowerCase();
        if (cleanDom === 'gemini.google.com') {
          const proto = c.secure ? 'https' : 'http';
          const cookiePath = c.path || '/';
          const cookieUrl = `${proto}://${cleanDom}${cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`}`;
          await ses.cookies.remove(cookieUrl, c.name).catch(() => {});
          removedAny = true;
        }
      }
      await ses.clearStorageData({
        origin: 'https://gemini.google.com',
        storages: ['serviceworkers', 'cachestorage'],
      }).catch(() => {});
      if (removedAny) {
        await ses.cookies.flushStore().catch(() => {});
      }
      fs.writeFileSync(markerPath, new Date().toISOString(), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // non-fatal; retry on next startup if disk write failed
    }
  })();
}

function configurePartitionSession(partition: string, serviceUrl?: string): Electron.Session {
  const ses = session.fromPartition(partition);
  ses.setUserAgent(getUserAgentForPartition(partition, serviceUrl), getAcceptLanguages());
  if (configuredPartitions.has(partition)) return ses;
  configuredPartitions.add(partition);

  const isExternalPartition = partition === EXTERNAL_LINKS_PARTITION;
  installDockerLoopbackBlocker(ses);
  if (!isExternalPartition) {
    runOneTimeGeminiHygieneIfNeeded(ses, partition, serviceUrl);
  }

  // "Keep Session Cookies Across Restarts" (Electron 45 compatible):
  // Promotes newly inserted session-only cookies to 30-day persistent cookies via a race-free 200ms debounce
  // that re-reads the live cookie before setting (prevents stale OAuth overwrites or resurrecting deleted cookies)
  // while strictly preserving Secure/HttpOnly/SameSite/HostOnly invariants and excluding password vaults,
  // high-privilege admin portals, CHIPS partitioned cookies, & OIDC nonces.
  if (!isExternalPartition) {
    ses.cookies.on('changed', (_event, cookie, cause, removed) => {
      const cleanDomain = (cookie.domain || '').replace(/^\./, '');
      const cookiePath = cookie.path || '/';
      const dedupeKey = `${partition}|${cleanDomain}|${cookiePath}|${cookie.name}`;

      if (removed) {
        const pending = pendingCookiePromotions.get(dedupeKey);
        if (pending) {
          clearTimeout(pending);
          pendingCookiePromotions.delete(dedupeKey);
        }
        promotedCookieKeysByPartition.get(partition)?.delete(dedupeKey);
        schedulePartitionFlush(partition);
        return;
      }

      schedulePartitionFlush(partition);

      if (workspaceState.keepSessionCookies === false) return;
      if (!isCookieInsertCause(cause)) return;

      const initialPlan = buildPersistedCookieDetails(cookie, partition, workspaceState.services);
      if (!initialPlan) return;

      const prevTimer = pendingCookiePromotions.get(dedupeKey);
      if (prevTimer) clearTimeout(prevTimer);

      const expectedValue = cookie.value;
      const timer = setTimeout(() => {
        pendingCookiePromotions.delete(dedupeKey);
        if (workspaceState.keepSessionCookies === false) return;
        void (async () => {
          try {
            const liveMatches = await ses.cookies.get({
              domain: cookie.domain,
              name: cookie.name,
              path: cookiePath,
            });
            const live = liveMatches.find(
              (c) =>
                c.name === cookie.name &&
                (c.path || '/') === cookiePath &&
                c.domain === cookie.domain &&
                c.session === true &&
                !c.expirationDate &&
                c.value === expectedValue
            );
            if (!live) return;
            const livePlan = buildPersistedCookieDetails(live, partition, workspaceState.services);
            if (!livePlan) return;
            await ses.cookies.set(livePlan.details);
            recordPromotedCookie(partition, dedupeKey, livePlan.details.url, cookie.name);
          } catch {
            // ignore cookies rejected by browser prefix/SameSite rules
          }
        })();
      }, 200);
      pendingCookiePromotions.set(dedupeKey, timer);
    });
  }

  // Intercept ServiceWorker notifications & Badging API (Google Messages/SMS, Telegram, Outlook, WhatsApp push)
  // while strictly excluding Google Sign-In origins and ephemeral external links.
  if (!isExternalPartition) {
    try {
      if (typeof ses.registerPreloadScript === 'function') {
        ses.registerPreloadScript({
          id: `tabby-sw-${partition}`,
          type: 'service-worker',
          filePath: path.join(__dirname, 'swPreload.js'),
          excludeMatches: [...SW_PRELOAD_EXCLUDE_MATCHES],
        });
      }
      const attachedSwIds = new Set<number>();
      const boundSwIpcs = new WeakSet<object>();
      const bindWorker = (versionId: number) => {
        if (attachedSwIds.has(versionId)) return;
        const worker = ses.serviceWorkers?.getWorkerFromVersionID?.(versionId);
        if (!worker || worker.isDestroyed()) return;
        attachedSwIds.add(versionId);
        // Electron reuses the same worker.ipc EventEmitter across SW stop/restart cycles;
        // guard with a WeakSet so tabby:sw-notification / tabby:sw-badge-update listeners never stack.
        const ipcTarget = worker.ipc as unknown as object | undefined;
        if (!ipcTarget || boundSwIpcs.has(ipcTarget)) return;
        boundSwIpcs.add(ipcTarget);

        let trustedSwOrigin = '';
        try {
          const info = ses.serviceWorkers?.getInfoFromVersionID?.(versionId);
          if (info?.scope && isAllowedWebUrl(info.scope)) {
            trustedSwOrigin = new URL(info.scope).origin;
          }
        } catch {
          trustedSwOrigin = '';
        }

        const resolveOrigin = (payload: Record<string, unknown>): string => {
          if (trustedSwOrigin) return trustedSwOrigin;
          const claimed = typeof payload?.origin === 'string' ? payload.origin : '';
          return isAllowedWebUrl(claimed) ? new URL(claimed).origin : '';
        };

        worker.ipc.on('tabby:sw-notification', (_ev, payload: Record<string, unknown>) => {
          const origin = resolveOrigin(payload);
          if (!origin) return;
          const matched = resolveServiceForPartitionOrigin(partition, origin);
          if (!matched) return;
          let targetUrl: string | undefined;
          if (typeof payload?.targetUrl === 'string' && isAllowedWebUrl(payload.targetUrl)) {
            try {
              if (new URL(payload.targetUrl).origin === origin) {
                targetUrl = payload.targetUrl;
              }
            } catch {
              targetUrl = undefined;
            }
          }
          handleIncomingServiceNotification(matched, {
            notifId: typeof payload?.notifId === 'string' ? payload.notifId : undefined,
            title: typeof payload?.title === 'string' ? payload.title : undefined,
            body: typeof payload?.body === 'string' ? payload.body : undefined,
            tag: typeof payload?.tag === 'string' ? payload.tag : undefined,
            silent: Boolean(payload?.silent),
            targetUrl,
          });
        });
        worker.ipc.on('tabby:sw-badge-update', (_ev, payload: Record<string, unknown>) => {
          const origin = resolveOrigin(payload);
          if (!origin) return;
          const matched = resolveServiceForPartitionOrigin(partition, origin);
          if (!matched) return;
          if (isRateLimited(`sw-badge:${matched.id}`, 10, 2000)) return;
          handleServiceBadgeUpdate(matched.id, {
            unreadCount: Number(payload?.unreadCount) || 0,
            hasUnreadDot: Boolean(payload?.hasUnreadDot),
            source: 'badging-api',
          });
        });
      };
      ses.serviceWorkers?.on('running-status-changed', (details) => {
        if (details.runningStatus === 'running') {
          bindWorker(details.versionId);
        } else if (details.runningStatus === 'stopped') {
          attachedSwIds.delete(details.versionId);
        }
      });
    } catch {
      // non-fatal if runtime lacks service-worker preload hooks
    }
  }

  const resolveServiceForWc = (wc: Electron.WebContents | null): ServiceInstance | undefined => {
    if (!wc) return undefined;
    const svcId =
      webContentsToServiceId.get(wc.id) ??
      companionWebContentsToServiceId.get(wc.id) ??
      popupWebContentsToServiceId.get(wc.id);
    return svcId ? workspaceState.services.find((s) => s.id === svcId) : undefined;
  };

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const isMainFrame = details?.isMainFrame !== false;
    const requestingUrl = details?.requestingUrl || wc?.getURL() || '';
    const origin = (() => {
      try {
        return requestingUrl ? new URL(requestingUrl).origin : '';
      } catch {
        return '';
      }
    })();
    const reqHost = (() => {
      try {
        return requestingUrl ? new URL(requestingUrl).hostname : '';
      } catch {
        return '';
      }
    })();
    const svc = isExternalPartition
      ? undefined
      : (resolveServiceForWc(wc) ?? (origin ? resolveServiceForPartitionOrigin(partition, origin) : undefined));
    const isSameApp = Boolean(svc && origin && isSameAppOrOrigin(origin, svc.url, partition));
    const isOAuthHost = Boolean(requestingUrl && (isTrustedOAuthHost(requestingUrl) || isGoogleAuthUrl(requestingUrl)));

    // Always grant 'notifications' to registered web apps so DND never poisons Gmail/Outlook's own notification setting;
    // Tabby enforces DND + per-account mute inside handleIncomingServiceNotification().
    if (permission === 'notifications') {
      callback(!isExternalPartition && Boolean(svc) && (isMainFrame || isSameApp));
      return;
    }
    if (permission === 'clipboard-sanitized-write') {
      if (isVaultService(svc) || isVaultPartitionOrDomain(partition, workspaceState.services, reqHost)) {
        scheduleVaultClipboardClear();
      }
      callback(isMainFrame && (!svc || isSameApp || isOAuthHost));
      return;
    }
    if (permission === 'clipboard-read' || permission === 'media') {
      if (isExternalPartition || !svc || !isMainFrame || !isSameApp || !origin) {
        callback(false);
        return;
      }
      void promptUserForPermission(svc, origin, permission).then((granted) => callback(granted));
      return;
    }
    if (permission === 'openExternal') {
      const extUrl = (details as Electron.OpenExternalPermissionRequest | undefined)?.externalURL || '';
      callback(isMainFrame && isSafeExternalProtocol(extUrl) && checkExternalOpenRateLimit());
      return;
    }
    // Passkeys / Windows Hello / Bitwarden WebAuthn: allow on same-app OR trusted OAuth IdP (including embedded OAuth iframes, never external-links)
    const permName = String(permission);
    if (permName === 'publickey-credentials-get' || permName === 'publickey-credentials-create') {
      callback(!isExternalPartition && (isMainFrame ? isSameApp || isOAuthHost : Boolean(svc) && (isSameApp || isOAuthHost)));
      return;
    }
    // Storage access (Google One Tap / OAuth iframes / M365 silent token refresh) & background sync
    if (permission === 'storage-access' || permission === 'top-level-storage-access') {
      callback(!isExternalPartition && Boolean(svc) && (isSameApp || isOAuthHost));
      return;
    }
    if (
      permission === 'display-capture' ||
      permission === 'background-sync' ||
      permission === 'periodic-background-sync' ||
      permission === 'persistent-storage' ||
      permission === 'idle-detection'
    ) {
      callback(!isExternalPartition && Boolean(svc) && isMainFrame && isSameApp);
      return;
    }
    const basicAllowed = new Set(['mediaKeySystem', 'fullscreen', 'pointerLock', 'speaker-selection']);
    callback(basicAllowed.has(permission) && (isMainFrame || isSameApp));
  });

  // Feature detection for Passkeys / Windows Hello, Persistent Storage, Storage Access (OAuth/M365/Google silent refresh), & Media
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const isMainFrame = details?.isMainFrame !== false;
    const origin = requestingOrigin || '';
    const svc = isExternalPartition
      ? undefined
      : (resolveServiceForWc(wc) ?? (origin ? resolveServiceForPartitionOrigin(partition, origin) : undefined));
    const isSameApp = Boolean(svc && origin && isSameAppOrOrigin(origin, svc.url, partition));
    const isOAuthHost = Boolean(origin && (isTrustedOAuthHost(origin) || isGoogleAuthUrl(origin)));

    if (permission === 'notifications') {
      return !isExternalPartition && Boolean(svc) && (isMainFrame || isSameApp);
    }
    if (permission === 'clipboard-read' || permission === 'media') {
      if (isExternalPartition || !svc || !isMainFrame || !isSameApp) return false;
      const cached = permissionGrantCache.get(`${svc.id}|${origin}|${permission}`);
      return cached === true;
    }
    const permName = String(permission);
    if (permName === 'publickey-credentials-get' || permName === 'publickey-credentials-create') {
      return !isExternalPartition && (isMainFrame ? isSameApp || isOAuthHost : Boolean(svc) && (isSameApp || isOAuthHost));
    }
    if (permission === 'storage-access' || permission === 'top-level-storage-access') {
      return !isExternalPartition && Boolean(svc) && (isSameApp || isOAuthHost);
    }
    if (
      permission === 'display-capture' ||
      permission === 'background-sync' ||
      permission === 'periodic-background-sync' ||
      permission === 'persistent-storage' ||
      permission === 'idle-detection'
    ) {
      return !isExternalPartition && Boolean(svc) && isMainFrame && isSameApp;
    }
    const basicChecks = new Set([
      'mediaKeySystem',
      'clipboard-sanitized-write',
      'fullscreen',
      'pointerLock',
      'speaker-selection',
    ]);
    return basicChecks.has(permission) && (isMainFrame || isSameApp);
  });

  // Enable screen sharing in Discord, Google Meet, WhatsApp, Slack, and Teams via explicit user picker (never silent!)
  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    ses.setDisplayMediaRequestHandler((request, callback) => {
      void (async () => {
        try {
          if (isExternalPartition) {
            callback({});
            return;
          }
          const reqFrame = request?.frame;
          const secOrigin = request?.securityOrigin || '';
          if (!reqFrame || reqFrame !== reqFrame.top || !secOrigin || !isAllowedWebUrl(secOrigin)) {
            callback({});
            return;
          }
          if (!contentVisible && fullscreenServiceId === null) {
            callback({});
            return;
          }
          const activeId = fullscreenServiceId || activeViewServiceId;
          const activeView = getActiveDisplayView(activeId);
          const svc = activeId ? workspaceState.services.find((s) => s.id === activeId) : undefined;
          if (
            !svc ||
            svc.sessionPartition !== partition ||
            !activeView ||
            activeView.webContents.isDestroyed() ||
            activeView.webContents.mainFrame !== reqFrame ||
            !isSameAppOrOrigin(secOrigin, svc.url, partition)
          ) {
            callback({});
            return;
          }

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
            { label: `${svc.name} (${secOrigin}) — Share Screen`, enabled: false },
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

  ses.on('will-download', (_event, item, wc) => {
    if (!checkDownloadRateLimit(partition)) {
      item.cancel();
      return;
    }

    const rawName = item.getFilename() || 'download.bin';
    const ext = path.extname(rawName.trim()).toLowerCase();
    let dest: string;
    try {
      dest = uniqueDownloadPath(rawName);
    } catch {
      item.cancel();
      return;
    }
    item.setSavePath(dest);

    const cleanupIncompleteReservation = () => {
      try {
        if (fs.existsSync(dest)) {
          const st = fs.lstatSync(dest);
          if (st.isFile() && st.size === 0) {
            fs.unlinkSync(dest);
          }
        }
      } catch {
        // ignore cleanup error
      }
    };

    if (DANGEROUS_DOWNLOAD_EXTENSIONS.has(ext)) {
      item.pause();
      const sourceOrigin = (() => {
        try {
          const u = item.getURL() || wc?.getURL() || '';
          return u ? new URL(u).origin : 'unknown origin';
        } catch {
          return 'unknown origin';
        }
      })();
      void (async () => {
        try {
          const parentWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
          const promptOpts: Electron.MessageBoxOptions = {
            type: 'warning',
            buttons: ['Cancel Download', 'Keep File'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title: 'Potentially Dangerous File Download',
            message: `Allow downloading "${path.basename(dest)}"?`,
            detail: `Source: ${sourceOrigin}\n\nExecutable or script files (${ext}) can harm your computer if opened.`,
          };
          const res = parentWin
            ? await dialog.showMessageBox(parentWin, promptOpts)
            : await dialog.showMessageBox(promptOpts);
          if (res.response === 1) {
            if (!item.isPaused()) return;
            item.resume();
          } else {
            item.cancel();
            cleanupIncompleteReservation();
          }
        } catch {
          item.cancel();
          cleanupIncompleteReservation();
        }
      })();
    }

    item.once('done', (_doneEvt, state) => {
      if (state !== 'completed') {
        cleanupIncompleteReservation();
        return;
      }
      const rel = path.relative(FILES_DIR, dest).replace(/\\/g, '/');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:download-complete', {
          fileName: path.basename(dest),
          path: rel,
          ...(!IS_DOCKER ? { absPath: dest } : {}),
        });
      }
      if (process.env.TABBY_DOCKER === '1') {
        const token = readInternalToken();
        fetch(`${GATEWAY_INTERNAL_URL}/api/file-picker/download-ready`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { 'x-tabby-internal-token': token } : {}),
          },
          body: JSON.stringify({ path: rel }),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => {});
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

const EXPECTED_SHELL_INDEX_URL = pathToFileURL(path.resolve(__dirname, '../dist-renderer/index.html'));

function isAllowedShellUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      const normActual = process.platform === 'win32' ? parsed.pathname.toLowerCase() : parsed.pathname;
      const normExpected =
        process.platform === 'win32'
          ? EXPECTED_SHELL_INDEX_URL.pathname.toLowerCase()
          : EXPECTED_SHELL_INDEX_URL.pathname;
      return normActual === normExpected;
    }
    const devUrl = process.env.TABBY_DEV_URL;
    if (!devUrl) return false;
    return parsed.origin === new URL(devUrl).origin;
  } catch {
    return false;
  }
}

function assertMainWindowSender(event: Electron.IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) {
    throw new Error('Unauthorized IPC caller');
  }
  const frameUrl = event.senderFrame?.url || '';
  const isAllowedShellFrame =
    event.senderFrame === mainWindow.webContents.mainFrame && isAllowedShellUrl(frameUrl);
  if (!isAllowedShellFrame) {
    throw new Error('Unauthorized IPC frame origin');
  }
}

async function readResponseBufferLimited(res: Response, maxBytes: number): Promise<Buffer | null> {
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > maxBytes) return null;
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength <= maxBytes ? Buffer.from(ab) : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

async function readResponseTextPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

const iconFetchInFlight = new Set<string>();
let ephemeralIconSessionConfigured = false;

function getEphemeralIconSession(): Electron.Session {
  const ses = session.fromPartition('ephemeral-icon-fetch');
  if (!ephemeralIconSessionConfigured) {
    ephemeralIconSessionConfigured = true;
    installDockerLoopbackBlocker(ses);
  }
  return ses;
}

function isIconUrlAllowed(url: string, allowPrivateLan: boolean): boolean {
  if (!isAllowedWebUrl(url)) return false;
  if (IS_DOCKER && isLoopbackUrl(url)) return false;
  if (!allowPrivateLan && isPrivateLanHost(url)) return false;
  return true;
}

async function fetchWithSafeRedirects(
  ses: Electron.Session,
  startUrl: string,
  opts: { signal: AbortSignal; headers: Record<string, string> },
  allowPrivateLan: boolean
): Promise<{ res: Response; finalUrl: string } | null> {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= 5; hop += 1) {
    if (!isIconUrlAllowed(currentUrl, allowPrivateLan)) return null;
    const res = await ses.fetch(currentUrl, {
      signal: opts.signal,
      headers: opts.headers,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === 5) return null;
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return null;
      }
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  return null;
}

async function fetchIconAsDataUrl(
  ses: Electron.Session,
  iconUrl: string,
  allowPrivateLan: boolean
): Promise<string | null> {
  if (!isIconUrlAllowed(iconUrl, allowPrivateLan)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const fetched = await fetchWithSafeRedirects(
      ses,
      iconUrl,
      {
        signal: controller.signal,
        headers: { Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5' },
      },
      allowPrivateLan
    );
    if (!fetched || !fetched.res.ok) return null;
    const buf = await readResponseBufferLimited(fetched.res, MAX_ICON_BYTES);
    if (!buf || buf.length < 32) return null;
    const mime = detectSafeImageMime(buf, fetched.res.headers.get('content-type') || '');
    if (!mime) return null;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function extractManifestIcons(
  ses: Electron.Session,
  manifestUrl: string,
  allowPrivateLan: boolean
): Promise<Array<{ url: string; score: number }>> {
  if (!isIconUrlAllowed(manifestUrl, allowPrivateLan)) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const fetched = await fetchWithSafeRedirects(
      ses,
      manifestUrl,
      {
        signal: controller.signal,
        headers: { Accept: 'application/manifest+json,application/json;q=0.9,*/*;q=0.5' },
      },
      allowPrivateLan
    );
    if (!fetched || !fetched.res.ok) return [];
    const text = await readResponseTextPrefix(fetched.res, 32 * 1024);
    const json = JSON.parse(text) as { icons?: Array<{ src?: string; sizes?: string }> };
    if (!Array.isArray(json.icons)) return [];
    const out: Array<{ url: string; score: number }> = [];
    for (const ic of json.icons.slice(0, 10)) {
      if (typeof ic?.src !== 'string' || !ic.src || ic.src.startsWith('data:')) continue;
      try {
        const resolved = new URL(ic.src, fetched.finalUrl).toString();
        if (isIconUrlAllowed(resolved, allowPrivateLan)) {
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

async function extractHtmlIconCandidates(
  ses: Electron.Session,
  pageUrl: string,
  allowPrivateLan: boolean
): Promise<Array<{ url: string; score: number }>> {
  if (!isIconUrlAllowed(pageUrl, allowPrivateLan)) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const fetched = await fetchWithSafeRedirects(
      ses,
      pageUrl,
      {
        signal: controller.signal,
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
      },
      allowPrivateLan
    );
    if (!fetched || !fetched.res.ok) return [];
    const ct = (fetched.res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.includes('html') && !ct.includes('xml')) return [];
    const html = await readResponseTextPrefix(fetched.res, 96 * 1024);
    const baseUrl = fetched.finalUrl;
    const results: Array<{ url: string; score: number }> = [];
    let manifestHref: string | null = null;
    const linkRe = /<link\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(html)) !== null) {
      const tag = m[0];
      const relMatch = tag.match(/\brel\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i);
      const rel = relMatch?.[1] || relMatch?.[2] || '';
      const hrefMatch = tag.match(/\bhref\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i);
      const href = hrefMatch?.[1] || hrefMatch?.[2];
      if (!href || href.startsWith('data:')) continue;
      if (/^manifest$/i.test(rel.trim()) && !manifestHref) {
        manifestHref = href;
        continue;
      }
      if (!/icon/i.test(rel)) continue;
      const sizesMatch = tag.match(/\bsizes\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/i);
      const sizes = sizesMatch?.[1] || sizesMatch?.[2] || '';
      try {
        const resolved = new URL(href, baseUrl).toString();
        if (isIconUrlAllowed(resolved, allowPrivateLan)) {
          results.push({ url: resolved, score: scoreFaviconCandidate(resolved, rel, sizes) });
        }
      } catch {
        // ignore invalid href
      }
    }
    if (manifestHref) {
      try {
        const manifestUrl = new URL(manifestHref, baseUrl).toString();
        const manifestIcons = await extractManifestIcons(ses, manifestUrl, allowPrivateLan);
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
  targetUrl: string,
  extraCandidates: Array<{ url: string; rel?: string; sizes?: string }> = [],
  includeHtmlScan = true
): Promise<string | null> {
  if (!isAllowedWebUrl(targetUrl)) return null;
  const allowPrivateLan = isPrivateLanHost(targetUrl) && !(IS_DOCKER && isLoopbackUrl(targetUrl));
  if (!isIconUrlAllowed(targetUrl, allowPrivateLan)) return null;

  const ses = getEphemeralIconSession();
  const scored: Array<{ url: string; score: number }> = [];

  for (const c of extraCandidates) {
    if (isIconUrlAllowed(c.url, allowPrivateLan)) {
      scored.push({ url: c.url, score: scoreFaviconCandidate(c.url, c.rel, c.sizes) + 20 });
    }
  }

  if (includeHtmlScan || scored.length === 0) {
    const fromHtml = await extractHtmlIconCandidates(ses, targetUrl, allowPrivateLan);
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
    const dataUrl = await fetchIconAsDataUrl(ses, candidate.url, allowPrivateLan);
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
    const dataUrl = await resolveBestSiteIconDataUrl(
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

function isOutboundRedirectorUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if ((host === 'www.google.com' || host === 'google.com') && parsed.pathname === '/url') return true;
    if (host === 'l.facebook.com' || host === 'lm.facebook.com' || host === 't.co') return true;
    if (host.endsWith('.safelinks.protection.outlook.com')) return true;
    return false;
  } catch {
    return false;
  }
}

function isUrlAllowedInPartition(targetUrl: string, ownerUrl: string, partition: string): boolean {
  if (!isAllowedWebUrl(targetUrl)) return false;
  if (IS_DOCKER && isLoopbackUrl(targetUrl)) return false;
  if (partition === EXTERNAL_LINKS_PARTITION) return true;
  return (
    isSameAppOrOrigin(targetUrl, ownerUrl, partition) ||
    isTrustedOAuthHost(targetUrl) ||
    isGoogleAuthUrl(targetUrl)
  );
}

function attachChildWindowGuards(
  childWin: BrowserWindow,
  partition: string,
  ownerUrl: string,
  accountLabel?: string,
  ownerServiceId?: string,
  startedBlank = false,
  initialTargetUrl?: string
): void {
  const cwc = childWin.webContents;
  trackPopupWindow(childWin, partition, ownerServiceId);
  cwc.setUserAgent(getUserAgentForPopup(partition, initialTargetUrl, ownerUrl, startedBlank));
  attachRemoteFilePicker(cwc, {
    id: ownerServiceId || 'popup-child',
    name: accountLabel || 'Popup',
    url: initialTargetUrl || ownerUrl,
    isPopup: true,
    popupWindow: childWin,
  });

  // Track whether this popup is still waiting for its initial navigation out of about:blank,
  // and whether it has legitimately entered a trusted OAuth/IdP chain (so corporate SAML/ADFS
  // and multi-hop OAuth callbacks work without killing the popup!).
  let awaitingInitialBlankNav = startedBlank;
  let enteredTrustedIdp = Boolean(
    initialTargetUrl && (isTrustedOAuthHost(initialTargetUrl) || isGoogleAuthUrl(initialTargetUrl))
  );

  const guardNavigation = (event: Electron.Event, targetUrl: string) => {
    if (targetUrl === 'about:blank') return;
    if (!isAllowedWebUrl(targetUrl) || (IS_DOCKER && isLoopbackUrl(targetUrl))) {
      event.preventDefault();
      return;
    }
    if (partition !== EXTERNAL_LINKS_PARTITION) {
      if (isUrlAllowedInPartition(targetUrl, ownerUrl, partition)) {
        awaitingInitialBlankNav = false;
        if (isTrustedOAuthHost(targetUrl) || isGoogleAuthUrl(targetUrl)) {
          enteredTrustedIdp = true;
        }
        return;
      }
      // Allow corporate SAML/ADFS SSO hops ONLY once inside a trusted IdP chain (never directly from about:blank!)
      const currentUrl = cwc.getURL() || '';
      const fromTrustedIdp = Boolean(
        currentUrl &&
          currentUrl !== 'about:blank' &&
          (isTrustedOAuthHost(currentUrl) || isGoogleAuthUrl(currentUrl))
      );
      if (awaitingInitialBlankNav || (!fromTrustedIdp && !enteredTrustedIdp) || isOutboundRedirectorUrl(currentUrl)) {
        event.preventDefault();
        openExternalLink(targetUrl, partition, accountLabel);
        if (awaitingInitialBlankNav && !childWin.isDestroyed()) {
          childWin.close();
        }
      }
    }
  };

  cwc.on('will-navigate', guardNavigation);
  cwc.on('will-redirect', guardNavigation);
  cwc.setWindowOpenHandler(({ url: nestedUrl }) => {
    if (nestedUrl === 'about:blank' || nestedUrl === '') return { action: 'deny' };
    if (isSafeExternalProtocol(nestedUrl)) {
      openExternalLink(nestedUrl, partition, accountLabel);
      return { action: 'deny' };
    }
    if (!isAllowedWebUrl(nestedUrl) || (IS_DOCKER && isLoopbackUrl(nestedUrl))) {
      return { action: 'deny' };
    }
    if (isUrlAllowedInPartition(nestedUrl, ownerUrl, partition)) {
      cwc.loadURL(nestedUrl).catch(() => {});
    } else {
      openExternalLink(nestedUrl, partition, accountLabel);
    }
    return { action: 'deny' };
  });
  cwc.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.control || input.meta;
    const key = input.key.toLowerCase();
    if (mod && !input.alt && !input.shift && (key === 'c' || key === 'x')) {
      const currentHost = (() => {
        try {
          return new URL(cwc.getURL() || ownerUrl).hostname;
        } catch {
          return '';
        }
      })();
      if (isVaultPartitionOrDomain(partition, workspaceState.services, currentHost)) {
        scheduleVaultClipboardClear();
      }
    }
  });
}

function openExternalLink(url: string, _partition: string, accountLabel?: string): void {
  if (!checkExternalOpenRateLimit()) return;
  if (isSafeExternalProtocol(url)) {
    if (!IS_DOCKER) {
      void shell.openExternal(url).catch(() => {});
    }
    return;
  }
  if (!isAllowedWebUrl(url)) return;
  if (IS_DOCKER && isLoopbackUrl(url)) return;
  if (!IS_DOCKER && workspaceState.externalLinkMode !== 'popup') {
    void shell.openExternal(url).catch(() => {});
    return;
  }
  // Use an ephemeral (non-persist:) partition for cross-origin external links so cookies never persist or promote
  openPopupWindow(url, EXTERNAL_LINKS_PARTITION, accountLabel ? `${accountLabel} (External)` : 'External Link');
}

function openPopupWindow(
  url: string,
  partition: string,
  accountLabel?: string,
  ownerServiceId?: string
): void {
  if (!isAllowedWebUrl(url)) return;
  if (IS_DOCKER && isLoopbackUrl(url)) return;
  if (countOpenPopups() >= MAX_OPEN_POPUPS) return;

  configurePartitionSession(partition, url);
  const initialTitle = accountLabel ? `${accountLabel} — Tabby` : 'Tabby';
  const popup = new BrowserWindow({
    width: 1120,
    height: 800,
    title: initialTitle,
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
  trackPopupWindow(popup, partition, ownerServiceId);
  const pwc = popup.webContents;
  pwc.setUserAgent(getUserAgentForPopup(partition, url));
  attachRemoteFilePicker(pwc, {
    id: ownerServiceId || 'popup',
    name: accountLabel || 'Popup',
    url,
    isPopup: true,
    popupWindow: popup,
  });

  if (accountLabel) {
    pwc.on('page-title-updated', (event, pageTitle) => {
      event.preventDefault();
      if (!popup.isDestroyed()) {
        popup.setTitle(pageTitle ? `${accountLabel} · ${pageTitle}` : initialTitle);
      }
    });
  }

  let enteredTrustedIdp = Boolean(isTrustedOAuthHost(url) || isGoogleAuthUrl(url));
  const guardPopupNav = (event: Electron.Event, targetUrl: string) => {
    if (!isAllowedWebUrl(targetUrl) || (IS_DOCKER && isLoopbackUrl(targetUrl))) {
      event.preventDefault();
      return;
    }
    if (partition !== EXTERNAL_LINKS_PARTITION) {
      if (isUrlAllowedInPartition(targetUrl, url, partition)) {
        if (isTrustedOAuthHost(targetUrl) || isGoogleAuthUrl(targetUrl)) {
          enteredTrustedIdp = true;
        }
        return;
      }
      const currentUrl = pwc.getURL() || '';
      const fromTrustedIdp = Boolean(currentUrl && (isTrustedOAuthHost(currentUrl) || isGoogleAuthUrl(currentUrl)));
      if ((!fromTrustedIdp && !enteredTrustedIdp) || isOutboundRedirectorUrl(currentUrl)) {
        event.preventDefault();
        openExternalLink(targetUrl, partition, accountLabel);
      }
    }
  };
  pwc.on('will-navigate', guardPopupNav);
  pwc.on('will-redirect', guardPopupNav);

  let lastChildWasBlank = false;
  let lastChildUrl: string | undefined;
  pwc.setWindowOpenHandler(({ url: childUrl, disposition, features }) => {
    const isBlankPopup = childUrl === 'about:blank' || childUrl === '';
    if (!isBlankPopup && isSafeExternalProtocol(childUrl)) {
      openExternalLink(childUrl, partition, accountLabel);
      return { action: 'deny' };
    }
    if (!isBlankPopup && (!isAllowedWebUrl(childUrl) || (IS_DOCKER && isLoopbackUrl(childUrl)))) {
      return { action: 'deny' };
    }
    const isExplicitPopup =
      isBlankPopup ||
      disposition === 'new-window' ||
      /width=|height=|popup/i.test(features || '');
    const isSameApp = !isBlankPopup && isSameAppOrOrigin(childUrl, url, partition);
    const canSpawnOAuthChild =
      partition !== EXTERNAL_LINKS_PARTITION &&
      countOpenPopups() < MAX_OPEN_POPUPS &&
      (isBlankPopup || isTrustedOAuthHost(childUrl) || isGoogleAuthUrl(childUrl) || (isExplicitPopup && isSameApp));
    if (canSpawnOAuthChild) {
      lastChildWasBlank = isBlankPopup;
      lastChildUrl = isBlankPopup ? undefined : childUrl;
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 700,
          center: true,
          parent: popup,
          autoHideMenuBar: true,
          backgroundColor: '#0c0f14',
          icon: getWindowIconPath(),
          webPreferences: {
            partition,
            preload: path.join(__dirname, 'servicePreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (isSameApp) {
      if (disposition === 'foreground-tab' || disposition === 'background-tab') {
        openPopupWindow(childUrl, partition, accountLabel, ownerServiceId);
      } else {
        pwc.loadURL(childUrl).catch(() => {});
      }
      return { action: 'deny' };
    }
    if (!isBlankPopup) {
      openExternalLink(childUrl, partition, accountLabel);
    }
    return { action: 'deny' };
  });
  pwc.on('did-create-window', (childWin) => {
    const startedBlank = lastChildWasBlank;
    const childTargetUrl = lastChildUrl;
    lastChildWasBlank = false;
    lastChildUrl = undefined;
    attachChildWindowGuards(childWin, partition, url, accountLabel, ownerServiceId, startedBlank, childTargetUrl);
  });
  pwc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.control || input.meta;
    const key = input.key.toLowerCase();
    if (mod && !input.alt && !input.shift && (key === 'c' || key === 'x')) {
      const currentHost = (() => {
        try {
          return new URL(pwc.getURL() || url).hostname;
        } catch {
          return '';
        }
      })();
      if (isVaultPartitionOrDomain(partition, workspaceState.services, currentHost)) {
        scheduleVaultClipboardClear();
      }
      return;
    }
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
    if (params.linkURL && isAllowedWebUrl(params.linkURL) && !(IS_DOCKER && isLoopbackUrl(params.linkURL))) {
      if (!IS_DOCKER) {
        items.push({
          label: 'Open Link in Default Browser',
          click: () => {
            if (checkExternalOpenRateLimit()) void shell.openExternal(params.linkURL).catch(() => {});
          },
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
                if (isAllowedWebUrl(cur) && checkExternalOpenRateLimit()) void shell.openExternal(cur).catch(() => {});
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
 * Resolves and strictly validates relative paths inside FILES_DIR (no traversal, no symlinks).
 */
function resolveVerifiedSharedFilePaths(relPaths: string[]): string[] {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return [];
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(FILES_DIR);
  } catch {
    return [];
  }
  const absPaths: string[] = [];
  for (const rel of relPaths.slice(0, 25)) {
    if (typeof rel !== 'string' || rel.includes('\0')) continue;
    const resolved = path.resolve(FILES_DIR, rel);
    if (!isPathContainedIn(resolved, FILES_DIR) || !fs.existsSync(resolved)) continue;
    try {
      const lstat = fs.lstatSync(resolved);
      if (!lstat.isFile() || lstat.isSymbolicLink()) continue;
      const realTarget = fs.realpathSync(resolved);
      if (isPathContainedIn(realTarget, realRoot)) {
        absPaths.push(realTarget);
      }
    } catch {
      // ignore inaccessible file
    }
  }
  return absPaths;
}

/**
 * Dispatches a genuine, trusted Chromium OS file drag-and-drop sequence (dragEnter -> dragOver -> drop)
 * via CDP at normalized viewport coordinates (nx, ny) directly onto the active app WebContentsView.
 * Preserves the strict zero-CDP invariant on Google Sign-In pages (accounts.google.com).
 */
async function dispatchNativeFileDrop(relPaths: string[], nx: number, ny: number): Promise<boolean> {
  if (!IS_DOCKER || !mainWindow || mainWindow.isDestroyed()) return false;
  if (!contentVisible && fullscreenServiceId === null) return false;
  const targetServiceId = fullscreenServiceId || activeViewServiceId;
  if (!targetServiceId) return false;
  const view = getActiveDisplayView(targetServiceId);
  if (!view || view.webContents.isDestroyed()) return false;

  const wc = view.webContents;
  const liveSvc = workspaceState.services.find((s) => s.id === targetServiceId);
  const currentUrl = wc.getURL() || liveSvc?.url || '';
  if (isGoogleAuthUrl(currentUrl)) {
    return false;
  }

  const absPaths = resolveVerifiedSharedFilePaths(relPaths);
  if (absPaths.length === 0) return false;

  const [winWidth, winHeight] = mainWindow.getContentSize();
  const bounds =
    fullscreenServiceId === targetServiceId
      ? { x: 0, y: 0, width: Math.max(1, winWidth), height: Math.max(1, winHeight) }
      : {
          x: Math.round(contentBounds.x),
          y: Math.round(contentBounds.y),
          width: Math.max(1, Math.round(contentBounds.width)),
          height: Math.max(1, Math.round(contentBounds.height)),
        };

  const clampedNx = Number.isFinite(nx) ? Math.max(0, Math.min(1, nx)) : 0.5;
  const clampedNy = Number.isFinite(ny) ? Math.max(0, Math.min(1, ny)) : 0.5;
  const rawX = Math.round(clampedNx * winWidth - bounds.x);
  const rawY = Math.round(clampedNy * winHeight - bounds.y);
  const padX = Math.min(24, Math.floor(bounds.width / 4));
  const padY = Math.min(24, Math.floor(bounds.height / 4));
  const vx = Math.max(padX, Math.min(Math.max(padX, bounds.width - padX), rawX));
  const vy = Math.max(padY, Math.min(Math.max(padY, bounds.height - padY), rawY));

  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3');
    }
    wc.focus();
    const dragData = {
      items: [] as Array<{ mimeType: string; data: string }>,
      files: absPaths,
      dragOperationsMask: 1, // DRAG_COPY
    };
    await wc.debugger.sendCommand('Input.dispatchDragEvent', {
      type: 'dragEnter',
      x: vx,
      y: vy,
      data: dragData,
    });
    await new Promise((r) => setTimeout(r, 80));
    if (wc.isDestroyed() || !wc.debugger.isAttached()) return false;
    await wc.debugger.sendCommand('Input.dispatchDragEvent', {
      type: 'dragOver',
      x: vx,
      y: vy,
      data: dragData,
    });
    await new Promise((r) => setTimeout(r, 60));
    if (wc.isDestroyed() || !wc.debugger.isAttached()) return false;
    await wc.debugger.sendCommand('Input.dispatchDragEvent', {
      type: 'drop',
      x: vx,
      y: vy,
      data: dragData,
    });
    return true;
  } catch {
    return false;
  }
}

function handleRemoteNotificationClick(serviceId: string, notifId?: string): void {
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc) return;
  showPrimaryInboxView(svc.id);
  contentVisible = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:focus-service', svc.id);
  }
  activateService(svc.id);
  const view = serviceViews.get(svc.id);
  if (view && !view.webContents.isDestroyed()) {
    const targetWc = view.webContents;
    setTimeout(() => {
      if (targetWc.isDestroyed()) return;
      targetWc.focus();
      if (notifId) {
        targetWc.send('tabby:notification-clicked', notifId);
      }
    }, 80);
  }
}

let coreEventsAbort: AbortController | null = null;
let coreEventsRetryTimer: NodeJS.Timeout | null = null;

function stopCoreEventsBridge(): void {
  if (coreEventsRetryTimer) {
    clearTimeout(coreEventsRetryTimer);
    coreEventsRetryTimer = null;
  }
  if (coreEventsAbort) {
    coreEventsAbort.abort();
    coreEventsAbort = null;
  }
}

function startCoreEventsBridge(): void {
  if (!IS_DOCKER || isQuitting) return;
  let retryDelayMs = 1500;

  const connect = async (): Promise<void> => {
    if (isQuitting) return;
    const token = readInternalToken();
    if (!token) {
      coreEventsRetryTimer = setTimeout(() => void connect(), 2000);
      return;
    }

    const abort = new AbortController();
    coreEventsAbort = abort;
    try {
      const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/internal/core-events`, {
        headers: { 'x-tabby-internal-token': token, Accept: 'text/event-stream' },
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      retryDelayMs = 1500;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = '';

      while (!isQuitting) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
          buffer = buffer.slice(nlIdx + 1);
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const rawData = line.slice(5).trim();
            try {
              const payload = JSON.parse(rawData) as Record<string, unknown>;
              if (currentEvent === 'drop-files' && Array.isArray(payload.paths)) {
                void dispatchNativeFileDrop(
                  payload.paths as string[],
                  typeof payload.nx === 'number' ? payload.nx : 0.5,
                  typeof payload.ny === 'number' ? payload.ny : 0.5
                );
              } else if (currentEvent === 'focus-notification' && typeof payload.serviceId === 'string') {
                handleRemoteNotificationClick(
                  payload.serviceId,
                  typeof payload.notifId === 'string' ? payload.notifId : undefined
                );
              } else if (currentEvent === 'workspace-updated') {
                try {
                  const parsed = parseWorkspaceFileSafe(WORKSPACE_FILE);
                  if (parsed && parsed.updatedAt && parsed.updatedAt !== lastWrittenWorkspaceUpdatedAt) {
                    applyRemoteWorkspace(parsed);
                  }
                } catch {
                  // ignore transient file read during atomic rename
                }
              }
            } catch {
              // ignore malformed SSE payload
            }
          } else if (line === '') {
            currentEvent = '';
          }
          nlIdx = buffer.indexOf('\n');
        }
      }
    } catch {
      // Gateway restarting or shutting down; reconnect with bounded backoff
    } finally {
      if (coreEventsAbort === abort) {
        coreEventsAbort = null;
      }
      if (!isQuitting) {
        const delay = retryDelayMs;
        retryDelayMs = Math.min(10_000, Math.round(retryDelayMs * 1.5));
        coreEventsRetryTimer = setTimeout(() => void connect(), delay);
      }
    }
  };

  void connect();
}

interface RemoteFilePickerOwner {
  id: string;
  name: string;
  url: string;
  isPopup?: boolean;
  popupWindow?: BrowserWindow;
}

function findFrameUrlInTree(
  node: { frame?: { id?: string; url?: string }; childFrames?: unknown[] } | undefined,
  frameId: string
): string | null {
  if (!node) return null;
  if (node.frame?.id === frameId && typeof node.frame.url === 'string') {
    return node.frame.url;
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      const found = findFrameUrlInTree(
        child as { frame?: { id?: string; url?: string }; childFrames?: unknown[] },
        frameId
      );
      if (found) return found;
    }
  }
  return null;
}

/**
 * Intercepts <input type="file"> dialogs inside Docker via Chromium DevTools Protocol
 * so clicking Attach/Upload in WhatsApp, Telegram, Discord, Gmail, or SMS opens the
 * user's OWN computer's File Explorer instead of a Linux VM dialog (and prevents Linux GTK3 file chooser exposure).
 * Never attaches CDP while on Google Sign-In pages so accounts.google.com never sees a debugger.
 */
function attachRemoteFilePicker(wc: Electron.WebContents, owner: RemoteFilePickerOwner): void {
  if (process.env.TABBY_DOCKER !== '1') return;
  const serviceId = owner.id;
  const getLiveOwner = () => {
    const live = workspaceState.services.find((s) => s.id === serviceId);
    return live ? { id: live.id, name: live.name, url: live.url } : owner;
  };

  const isViewCurrentlyActive = (): boolean => {
    if (wc.isDestroyed()) return false;
    if (owner.isPopup) {
      return Boolean(
        owner.popupWindow &&
          !owner.popupWindow.isDestroyed() &&
          owner.popupWindow.isVisible() &&
          owner.popupWindow.isFocused()
      );
    }
    if (!contentVisible && fullscreenServiceId === null) return false;
    const activeId = fullscreenServiceId || activeViewServiceId;
    const activeView = getActiveDisplayView(activeId);
    return Boolean(activeView && !activeView.webContents.isDestroyed() && activeView.webContents.id === wc.id);
  };

  let activePickerAbort: AbortController | null = null;
  const abortActivePicker = () => {
    if (activePickerAbort) {
      activePickerAbort.abort();
      activePickerAbort = null;
    }
  };

  const detachIfAttached = () => {
    abortActivePicker();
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
    const liveOwner = getLiveOwner();
    const currentUrl = wc.getURL() || liveOwner.url;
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

  const resolveOriginForFrame = async (frameId?: string): Promise<string> => {
    let rawUrl = wc.getURL() || '';
    if (frameId && wc.debugger.isAttached()) {
      try {
        const tree = (await wc.debugger.sendCommand('Page.getFrameTree')) as {
          frameTree?: { frame?: { id?: string; url?: string }; childFrames?: unknown[] };
        };
        const found = findFrameUrlInTree(tree?.frameTree, frameId);
        if (found) rawUrl = found;
      } catch {
        // fallback to main URL
      }
    }
    if (!rawUrl || !isAllowedWebUrl(rawUrl) || isGoogleAuthUrl(rawUrl)) return '';
    try {
      return new URL(rawUrl).origin;
    } catch {
      return '';
    }
  };

  wc.debugger.on('message', async (_event, method, params) => {
    if (method !== 'Page.fileChooserOpened') return;
    const backendNodeId = typeof params?.backendNodeId === 'number' ? params.backendNodeId : undefined;
    if (backendNodeId === undefined) return;
    if (!isViewCurrentlyActive()) return;

    const frameId = typeof params?.frameId === 'string' ? params.frameId : undefined;
    const initialOrigin = await resolveOriginForFrame(frameId);
    if (!initialOrigin) return;

    const multiple = params?.mode === 'selectMultiple';
    const liveOwner = getLiveOwner();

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

    abortActivePicker();
    const pickerAbort = new AbortController();
    activePickerAbort = pickerAbort;
    const pickerTimeout = setTimeout(() => pickerAbort.abort(), 305_000);
    const onWcDestroyed = () => pickerAbort.abort();
    wc.once('destroyed', onWcDestroyed);
    try {
      const token = readInternalToken();
      const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/file-picker/request`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'x-tabby-internal-token': token } : {}),
        },
        body: JSON.stringify({
          serviceId: liveOwner.id,
          serviceName: liveOwner.name,
          origin: initialOrigin,
          multiple,
          accept,
        }),
        signal: pickerAbort.signal,
      });
      if (!res.ok) return;
      const data = (await res.json()) as { cancelled?: boolean; paths?: string[] };
      if (data.cancelled || !Array.isArray(data.paths) || data.paths.length === 0) return;
      if (pickerAbort.signal.aborted || !isViewCurrentlyActive()) return;

      // Re-verify frame origin did not navigate while the remote picker dialog was open
      const currentOrigin = await resolveOriginForFrame(frameId);
      if (!currentOrigin || currentOrigin !== initialOrigin) return;

      const absPaths = resolveVerifiedSharedFilePaths(data.paths);
      if (absPaths.length > 0 && !wc.isDestroyed() && wc.debugger.isAttached()) {
        await wc.debugger.sendCommand('DOM.setFileInputFiles', {
          files: absPaths,
          backendNodeId,
        });
      }
    } catch {
      // ignore cancelled/disconnected requests
    } finally {
      clearTimeout(pickerTimeout);
      if (activePickerAbort === pickerAbort) activePickerAbort = null;
      if (!wc.isDestroyed()) wc.removeListener('destroyed', onWcDestroyed);
    }
  });

  wc.on('did-start-navigation', (_e, targetUrl, _inPlace, isMainFrame) => {
    if (isMainFrame) {
      abortActivePicker();
      if (isGoogleAuthUrl(targetUrl)) {
        detachIfAttached();
      }
    }
  });
  wc.on('did-redirect-navigation', (_e, targetUrl, _inPlace, isMainFrame) => {
    if (isMainFrame) {
      abortActivePicker();
      if (isGoogleAuthUrl(targetUrl)) {
        detachIfAttached();
      }
    }
  });
  wc.on('did-finish-load', () => {
    void enableInterception();
  });
}

const failedServiceUrls = new Map<string, string>();
const serviceRetryTimers = new Map<string, NodeJS.Timeout>();
const serviceRetryAttempts = new Map<string, number>();
let wasFullScreenBeforeHtml = false;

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

function isSafeDownloadMediaUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  return isAllowedWebUrl(rawUrl) || rawUrl.startsWith('blob:') || rawUrl.startsWith('data:');
}

function ensureServiceView(
  initialService: ServiceInstance,
  options?: { backgroundPreload?: boolean }
): WebContentsView {
  const existing = serviceViews.get(initialService.id);
  if (existing) return existing;

  const serviceId = initialService.id;
  const isBackgroundPreload = Boolean(options?.backgroundPreload);
  const getLiveService = () => workspaceState.services.find((s) => s.id === serviceId) ?? initialService;

  configurePartitionSession(initialService.sessionPartition, initialService.url);

  const view = new WebContentsView({
    webPreferences: {
      partition: initialService.sessionPartition,
      preload: path.join(__dirname, 'servicePreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      // Keep backgroundThrottling enabled so hidden tabs compact V8 heaps & enter Windows Efficiency Mode;
      // background-preloaded tabs get a brief unthrottled hydration window before switching to throttled mode.
      backgroundThrottling: !isBackgroundPreload,
    },
  });

  view.setBackgroundColor('#0c0f14');
  const wc = view.webContents;
  wc.setUserAgent(getUserAgentForPartition(initialService.sessionPartition, initialService.url));
  wc.setAudioMuted(initialService.muted);
  wc.setZoomFactor(initialService.zoomFactor || 1);
  attachRemoteFilePicker(wc, initialService);

  if (isBackgroundPreload) {
    const enableThrottling = () => {
      clearPreloadThrottleTimer(serviceId);
      if (!wc.isDestroyed()) {
        try {
          wc.setBackgroundThrottling(true);
        } catch {
          // ignore if webContents already closing
        }
      }
    };
    const fallbackTimer = setTimeout(enableThrottling, 20_000);
    preloadThrottleTimers.set(serviceId, fallbackTimer);
    wc.once('did-finish-load', () => {
      clearPreloadThrottleTimer(serviceId);
      const settleTimer = setTimeout(enableThrottling, 6_000);
      preloadThrottleTimers.set(serviceId, settleTimer);
    });
    wc.once('destroyed', () => clearPreloadThrottleTimer(serviceId));
  }

  serviceLastActiveAt.set(serviceId, Date.now());
  webContentsToServiceId.set(wc.id, serviceId);
  const status = getOrCreateRuntimeStatus(initialService);
  status.loaded = true;
  status.loading = true;
  emitRuntimeStatus(serviceId);

  // Forward Find-in-Page match counts to renderer Find Bar
  wc.on('found-in-page', (_e, result) => {
    if (activeViewServiceId === serviceId && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:find-result', {
        activeMatchOrdinal: result.activeMatchOrdinal || 0,
        matches: result.matches || 0,
      });
    }
  });

  // Block dangerous schemes (file://, javascript:, chrome://), Docker loopback, and outbound redirector escapes
  const guardServiceNav = (event: Electron.Event, targetUrl: string) => {
    if (!isAllowedWebUrl(targetUrl) || (IS_DOCKER && isLoopbackUrl(targetUrl))) {
      event.preventDefault();
      return;
    }
    const svc = getLiveService();
    const cur = wc.getURL() || '';
    if (
      cur &&
      isOutboundRedirectorUrl(cur) &&
      !isSameAppOrOrigin(targetUrl, svc.url, svc.sessionPartition) &&
      !isTrustedOAuthHost(targetUrl)
    ) {
      event.preventDefault();
      openExternalLink(targetUrl, svc.sessionPartition, svc.name);
    }
  };
  wc.on('will-navigate', guardServiceNav);
  wc.on('will-redirect', guardServiceNav);

  // Smart link routing:
  // - Trusted OAuth / about:blank popups stay in an Electron child popup so window.opener sign-in works seamlessly.
  // - Safe mailto:/tel: links hand off to the OS on desktop.
  // - Same-origin / same-suite links (e.g. Gmail ↔ Google Admin/Drive, M365 Mail ↔ M365 Admin/Exchange/Entra/Teams)
  //   stay locked inside THAT account's isolated Tabby session!
  // - External links from WhatsApp, Telegram, Discord, Gmail, Outlook NEVER hijack your tab — they open in
  //   your Default Browser (or a standalone ephemeral Tabby Popup window if configured / in Docker).
  let lastServiceChildWasBlank = false;
  let lastServiceChildUrl: string | undefined;
  wc.setWindowOpenHandler(({ url, disposition, features }) => {
    const svc = getLiveService();
    const isBlankPopup = url === 'about:blank' || url === '';
    if (!isBlankPopup && isSafeExternalProtocol(url)) {
      openExternalLink(url, svc.sessionPartition, svc.name);
      return { action: 'deny' };
    }
    if (!isBlankPopup && (!isAllowedWebUrl(url) || (IS_DOCKER && isLoopbackUrl(url)))) {
      return { action: 'deny' };
    }

    const isExplicitPopup =
      isBlankPopup ||
      disposition === 'new-window' ||
      /width=|height=|popup/i.test(features || '');

    const isSameGoogleTabFlow =
      !isBlankPopup &&
      !isExplicitPopup &&
      shouldUseNativeGoogleUa(svc.sessionPartition, svc.url, workspaceState.services) &&
      (isGoogleAuthUrl(url) || isGoogleSuiteUrl(url));

    const isSameM365TabFlow =
      !isBlankPopup &&
      !isExplicitPopup &&
      isMicrosoft365Url(svc.url) &&
      isMicrosoft365Url(url);

    const isSameApp = !isBlankPopup && isSameAppOrOrigin(url, svc.url, svc.sessionPartition);

    const canSpawnOAuthOrSameAppPopup =
      !isSameGoogleTabFlow &&
      !isSameM365TabFlow &&
      countOpenPopups() < MAX_OPEN_POPUPS &&
      (isBlankPopup || isTrustedOAuthHost(url) || isGoogleAuthUrl(url) || (isExplicitPopup && isSameApp));

    if (canSpawnOAuthOrSameAppPopup) {
      lastServiceChildWasBlank = isBlankPopup;
      lastServiceChildUrl = isBlankPopup ? undefined : url;
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 700,
          center: true,
          parent: mainWindow ?? undefined,
          autoHideMenuBar: true,
          backgroundColor: '#0c0f14',
          icon: getWindowIconPath(),
          webPreferences: {
            partition: svc.sessionPartition,
            preload: path.join(__dirname, 'servicePreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }

    // Same-app / same-suite links (e.g. Gmail ↔ Google Admin/Drive, M365 ↔ Admin/Exchange/Entra/Teams, Discord sub-views)
    if (isSameApp) {
      // If a site explicitly opens a new tab inside the same suite (like Outlook 9-dot waffle opening M365 Admin,
      // Exchange, Entra, or Gmail opening Google Admin/Drive), open it right inside that account's in-view Companion
      // switcher so your Inbox stays 1 click away!
      if (disposition === 'foreground-tab' || disposition === 'background-tab') {
        if (isInViewCompanionTarget(url, svc.url, svc.sessionPartition)) {
          openCompanionView(svc.id, url);
        } else {
          openPopupWindow(url, svc.sessionPartition, svc.name, svc.id);
        }
      } else {
        wc.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    }

    // External link clicked in chat/email/SMS: open in Default Browser (or ephemeral Tabby Popup) — NEVER hijack the chat tab!
    if (!isBlankPopup) {
      openExternalLink(url, svc.sessionPartition, svc.name);
    }
    return { action: 'deny' };
  });

  wc.on('did-create-window', (childWin) => {
    const svc = getLiveService();
    const startedBlank = lastServiceChildWasBlank;
    const childTargetUrl = lastServiceChildUrl;
    lastServiceChildWasBlank = false;
    lastServiceChildUrl = undefined;
    attachChildWindowGuards(childWin, svc.sessionPartition, svc.url, svc.name, svc.id, startedBlank, childTargetUrl);
  });

  // True fullscreen video support (WhatsApp, Telegram, YouTube, Discord, X, Netflix, Twitch)
  wc.on('enter-html-full-screen', () => {
    fullscreenServiceId = serviceId;
    if (mainWindow && !mainWindow.isDestroyed()) {
      wasFullScreenBeforeHtml = mainWindow.isFullScreen();
      if (!wasFullScreenBeforeHtml) mainWindow.setFullScreen(true);
      layoutActiveView(true);
    }
  });
  wc.on('leave-html-full-screen', () => {
    if (fullscreenServiceId === serviceId) {
      fullscreenServiceId = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (!wasFullScreenBeforeHtml && mainWindow.isFullScreen()) {
          mainWindow.setFullScreen(false);
        }
        wasFullScreenBeforeHtml = false;
        layoutActiveView(true);
      }
    }
  });

  // Intercept Ctrl+K (Quick Switcher), Ctrl+, (Settings), Ctrl+F (Find), Ctrl++/-/0 (Zoom),
  // Ctrl+1..9 / Alt+1..9 / Ctrl+Tab (Switch Apps/Stack Tabs), Ctrl+Shift+B (Top Bar), and Ctrl+R / F5 (Reload)
  // Note: ArrowLeft, ArrowRight, Escape, Space are NEVER intercepted so WhatsApp/Telegram image lightboxes work natively!
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const svc = getLiveService();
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
      const currentZoom = svc.zoomFactor || 1;
      const nextZoom =
        key === '0' ? 1 : Math.round(Math.min(2, Math.max(0.5, currentZoom + (key === '-' ? -0.1 : 0.1))) * 100) / 100;
      svc.zoomFactor = nextZoom;
      wc.setZoomFactor(nextZoom);
      companionViews.get(svc.id)?.view.webContents.setZoomFactor(nextZoom);
      saveWorkspaceState(workspaceState, { deferDiskWrite: true });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:state-updated', workspaceState);
      }
      return;
    }
    if (mod && !input.alt && !input.shift && /^[1-9]$/.test(key)) {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', `switch-index:${Number(key) - 1}`);
      return;
    }
    if (input.alt && !mod && !input.shift && /^[1-9]$/.test(key)) {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', `switch-stack-index:${Number(key) - 1}`);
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
      reloadServiceView(svc, wc, input.shift);
      return;
    }
    if (mod && !input.alt && !input.shift && (key === 'c' || key === 'x')) {
      const currentHost = (() => {
        try {
          return new URL(wc.getURL() || svc.url).hostname;
        } catch {
          return '';
        }
      })();
      if (isVaultService(svc) || isVaultPartitionOrDomain(svc.sessionPartition, workspaceState.services, currentHost)) {
        scheduleVaultClipboardClear();
      }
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
        reloadServiceView(getLiveService(), wc, false);
      }
    }, 1500);
  });

  wc.on('did-start-loading', () => {
    const s = getOrCreateRuntimeStatus(getLiveService());
    s.loading = true;
    emitRuntimeStatus(serviceId);
  });

  wc.on('did-stop-loading', () => {
    const s = getOrCreateRuntimeStatus(getLiveService());
    s.loading = false;
    s.currentUrl = wc.getURL() || s.currentUrl;
    s.canGoBack = wc.navigationHistory.canGoBack();
    s.canGoForward = wc.navigationHistory.canGoForward();
    emitRuntimeStatus(serviceId);
  });

  wc.on('did-navigate', (_e, url) => {
    const s = getOrCreateRuntimeStatus(getLiveService());
    s.currentUrl = url;
    s.canGoBack = wc.navigationHistory.canGoBack();
    s.canGoForward = wc.navigationHistory.canGoForward();
    emitRuntimeStatus(serviceId);
  });

  wc.on('did-navigate-in-page', (_e, url) => {
    const s = getOrCreateRuntimeStatus(getLiveService());
    s.currentUrl = url;
    s.canGoBack = wc.navigationHistory.canGoBack();
    s.canGoForward = wc.navigationHistory.canGoForward();
    emitRuntimeStatus(serviceId);
  });

  wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED (normal redirect)
    if (validatedURL && validatedURL.startsWith('data:')) return;

    const svc = getLiveService();
    const s = getOrCreateRuntimeStatus(svc);
    s.loading = false;
    emitRuntimeStatus(serviceId);

    const targetUrl = validatedURL && isAllowedWebUrl(validatedURL) ? validatedURL : svc.url;
    failedServiceUrls.set(serviceId, targetUrl);
    clearServiceRetry(serviceId);

    // Automatically retry transient DNS/network blips (e.g. startup before Wi-Fi/VPN connects, wake from sleep)
    let autoRetryNote = '';
    if (TRANSIENT_NETWORK_ERRORS.has(errorCode)) {
      const attempt = serviceRetryAttempts.get(serviceId) ?? 0;
      if (attempt < RETRY_DELAYS_SEC.length) {
        const delaySec = RETRY_DELAYS_SEC[attempt];
        serviceRetryAttempts.set(serviceId, attempt + 1);
        autoRetryNote = `Automatically retrying in ${delaySec}s… (attempt ${attempt + 1} of ${RETRY_DELAYS_SEC.length})`;
        const timer = setTimeout(() => {
          serviceRetryTimers.delete(serviceId);
          if (wc.isDestroyed()) return;
          const cur = wc.getURL();
          if (!cur || cur.startsWith('data:') || cur === 'about:blank') {
            if (isAllowedWebUrl(targetUrl)) {
              wc.loadURL(targetUrl).catch(() => {});
            }
          }
        }, delaySec * 1000);
        serviceRetryTimers.set(serviceId, timer);
      }
    }

    const html = buildLoadErrorHtml({
      serviceName: svc.name,
      targetUrl,
      errorCode,
      errorDescription,
      isDocker: IS_DOCKER,
      autoRetryNote,
    });

    wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
  });

  wc.on('page-favicon-updated', (_e, favicons) => {
    if (favicons.length > 0) {
      const currentSvc = getLiveService();
      const s = getOrCreateRuntimeStatus(currentSvc);
      // Never pass raw HTTP(S) favicon URLs to the renderer (would trigger unisolated defaultSession network fetches)
      if (isSafeCustomIconUrl(favicons[0])) {
        s.faviconUrl = favicons[0];
        emitRuntimeStatus(serviceId);
      }
      if ((currentSvc.iconKey === 'globe' || currentSvc.presetId === 'custom') && !currentSvc.customIconUrl) {
        void discoverAndPersistServiceIcon(
          serviceId,
          favicons.map((url) => ({ url, rel: 'icon' }))
        );
      }
    }
  });

  wc.on('did-finish-load', () => {
    const currentUrl = wc.getURL();
    if (currentUrl && isAllowedWebUrl(currentUrl)) {
      failedServiceUrls.delete(serviceId);
      serviceRetryAttempts.delete(serviceId);
      clearServiceRetry(serviceId);
    }
    if (!currentUrl || isGoogleAuthUrl(currentUrl)) return;
    const currentSvc = workspaceState.services.find((item) => item.id === serviceId);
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
        void discoverAndPersistServiceIcon(serviceId, candidates);
      })
      .catch(() => {
        void discoverAndPersistServiceIcon(serviceId);
      });
  });

  wc.on('context-menu', (_e, params) => {
    const svc = getLiveService();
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
      if (isSafeDownloadMediaUrl(params.srcURL)) {
        menuItems.push({
          label: 'Save Image to My PC',
          click: () => wc.downloadURL(params.srcURL),
        });
      }
      menuItems.push({
        label: 'Copy Image',
        click: () => wc.copyImageAt(params.x, params.y),
      });
      menuItems.push({ type: 'separator' });
    } else if ((params.mediaType === 'video' || params.mediaType === 'audio') && params.srcURL && isSafeDownloadMediaUrl(params.srcURL)) {
      menuItems.push({
        label: 'Save Media to My PC',
        click: () => wc.downloadURL(params.srcURL),
      });
      menuItems.push({ type: 'separator' });
    }
    if (params.linkURL) {
      const allowedLink = isAllowedWebUrl(params.linkURL) && !(IS_DOCKER && isLoopbackUrl(params.linkURL));
      if (!IS_DOCKER && (allowedLink || isSafeExternalProtocol(params.linkURL))) {
        menuItems.push({
          label: 'Open Link in Default Browser',
          click: () => {
            if (checkExternalOpenRateLimit()) void shell.openExternal(params.linkURL).catch(() => {});
          },
        });
      }
      if (allowedLink) {
        const isSameBoundary = isSameAppOrOrigin(params.linkURL, svc.url, svc.sessionPartition);
        menuItems.push({
          label: 'Open Link in Tabby Popup',
          click: () =>
            openPopupWindow(
              params.linkURL,
              isSameBoundary ? svc.sessionPartition : EXTERNAL_LINKS_PARTITION,
              isSameBoundary ? svc.name : `${svc.name} (External)`,
              isSameBoundary ? svc.id : undefined
            ),
        });
        menuItems.push({
          label: 'Save Link to My PC',
          click: () => wc.downloadURL(params.linkURL),
        });
      }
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
          const currentHost = (() => {
            try {
              return new URL(wc.getURL() || svc.url).hostname;
            } catch {
              return '';
            }
          })();
          if (isVaultService(svc) || isVaultPartitionOrDomain(svc.sessionPartition, workspaceState.services, currentHost)) {
            scheduleVaultClipboardClear();
          }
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
      { label: 'Reload', click: () => reloadServiceView(getLiveService(), wc, false) },
      { label: 'Hard Reload (Clear Cache)', click: () => reloadServiceView(getLiveService(), wc, true) },
      {
        label: 'Fix Stuck App (Reset Workers & Cache — Keeps Login)',
        click: async () => {
          try {
            await wc.session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
            await wc.session.clearCache();
          } catch {
            // ignore partial clear failures
          }
          if (!wc.isDestroyed()) reloadServiceView(getLiveService(), wc, true);
        },
      },
      { label: 'Inspect Element', click: () => wc.inspectElement(params.x, params.y) }
    );
    Menu.buildFromTemplate(menuItems).popup();
  });

  serviceViews.set(serviceId, view);
  if (isAllowedWebUrl(initialService.url)) {
    wc.loadURL(initialService.url).catch(() => {
      // User may have an offline local site like Home Assistant before configuring URL
    });
  }
  return view;
}

function openCompanionView(serviceId: string, targetUrl: string, explicitKind?: string): boolean {
  if (!isAllowedWebUrl(targetUrl)) return false;
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc) return false;

  const kind = explicitKind || detectCompanionKind(targetUrl);
  const existing = companionViews.get(serviceId);
  if (existing && !existing.view.webContents.isDestroyed()) {
    existing.active = true;
    const currentHost = (() => {
      try {
        return new URL(existing.view.webContents.getURL() || existing.url).hostname.toLowerCase();
      } catch {
        return '';
      }
    })();
    const desiredHost = (() => {
      try {
        return new URL(targetUrl).hostname.toLowerCase();
      } catch {
        return '';
      }
    })();
    // Only navigate if switching to a different portal kind/host or page isn't loaded yet;
    // toggling back to the same Admin portal flips instantaneously without reloading!
    if (existing.kind !== kind || !currentHost || (desiredHost && currentHost !== desiredHost)) {
      existing.kind = kind;
      existing.url = targetUrl;
      existing.loading = true;
      configurePartitionSession(svc.sessionPartition, targetUrl);
      existing.view.webContents.setUserAgent(getUserAgentForPartition(svc.sessionPartition, targetUrl));
      existing.view.webContents.loadURL(targetUrl).catch(() => {});
    }
    existing.lastActiveAt = Date.now();
    emitCompanionStatus(serviceId);
    layoutActiveView(true);
    return true;
  }

  configurePartitionSession(svc.sessionPartition, targetUrl);
  const view = new WebContentsView({
    webPreferences: {
      partition: svc.sessionPartition,
      preload: path.join(__dirname, 'servicePreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: true,
    },
  });
  view.setBackgroundColor('#0c0f14');
  const cwc = view.webContents;
  cwc.setUserAgent(getUserAgentForPartition(svc.sessionPartition, targetUrl));
  cwc.setAudioMuted(svc.muted);
  cwc.setZoomFactor(svc.zoomFactor || 1);
  attachRemoteFilePicker(cwc, svc);
  companionWebContentsToServiceId.set(cwc.id, serviceId);
  cwc.once('destroyed', () => {
    companionWebContentsToServiceId.delete(cwc.id);
  });

  const entry: CompanionEntry = {
    view,
    active: true,
    url: targetUrl,
    kind,
    title: '',
    loading: true,
    canGoBack: false,
    canGoForward: false,
    lastActiveAt: Date.now(),
  };
  companionViews.set(serviceId, entry);

  const getLiveSvc = () => workspaceState.services.find((s) => s.id === serviceId) ?? svc;

  cwc.on('found-in-page', (_e, result) => {
    if (activeViewServiceId === serviceId && entry.active && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:find-result', {
        activeMatchOrdinal: result.activeMatchOrdinal || 0,
        matches: result.matches || 0,
      });
    }
  });

  const guardCompanionNav = (event: Electron.Event, navUrl: string) => {
    if (!isAllowedWebUrl(navUrl) || (IS_DOCKER && isLoopbackUrl(navUrl))) {
      event.preventDefault();
      return;
    }
    const live = getLiveSvc();
    const cur = cwc.getURL() || '';
    if (
      cur &&
      isOutboundRedirectorUrl(cur) &&
      !isSameAppOrOrigin(navUrl, live.url, live.sessionPartition) &&
      !isTrustedOAuthHost(navUrl)
    ) {
      event.preventDefault();
      openExternalLink(navUrl, live.sessionPartition, live.name);
    }
  };
  cwc.on('will-navigate', guardCompanionNav);
  cwc.on('will-redirect', guardCompanionNav);

  let lastCompChildWasBlank = false;
  let lastCompChildUrl: string | undefined;
  cwc.setWindowOpenHandler(({ url: childUrl, disposition, features }) => {
    const live = getLiveSvc();
    const isBlankPopup = childUrl === 'about:blank' || childUrl === '';
    if (!isBlankPopup && isSafeExternalProtocol(childUrl)) {
      openExternalLink(childUrl, live.sessionPartition, live.name);
      return { action: 'deny' };
    }
    if (!isBlankPopup && (!isAllowedWebUrl(childUrl) || (IS_DOCKER && isLoopbackUrl(childUrl)))) {
      return { action: 'deny' };
    }
    const isExplicitPopup =
      isBlankPopup ||
      disposition === 'new-window' ||
      /width=|height=|popup/i.test(features || '');
    const isSameApp = !isBlankPopup && isSameAppOrOrigin(childUrl, entry.url || live.url, live.sessionPartition);
    const canSpawnChild =
      countOpenPopups() < MAX_OPEN_POPUPS &&
      (isBlankPopup || isTrustedOAuthHost(childUrl) || isGoogleAuthUrl(childUrl) || (isExplicitPopup && isSameApp));
    if (canSpawnChild) {
      lastCompChildWasBlank = isBlankPopup;
      lastCompChildUrl = isBlankPopup ? undefined : childUrl;
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 700,
          center: true,
          parent: mainWindow ?? undefined,
          autoHideMenuBar: true,
          backgroundColor: '#0c0f14',
          icon: getWindowIconPath(),
          webPreferences: {
            partition: live.sessionPartition,
            preload: path.join(__dirname, 'servicePreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    if (isSameApp) {
      entry.url = childUrl;
      entry.kind = detectCompanionKind(childUrl);
      cwc.loadURL(childUrl).catch(() => {});
      emitCompanionStatus(serviceId);
      return { action: 'deny' };
    }
    if (!isBlankPopup) {
      openExternalLink(childUrl, live.sessionPartition, live.name);
    }
    return { action: 'deny' };
  });

  cwc.on('did-create-window', (childWin) => {
    const live = getLiveSvc();
    const startedBlank = lastCompChildWasBlank;
    const childTargetUrl = lastCompChildUrl;
    lastCompChildWasBlank = false;
    lastCompChildUrl = undefined;
    attachChildWindowGuards(
      childWin,
      live.sessionPartition,
      entry.url || live.url,
      live.name,
      live.id,
      startedBlank,
      childTargetUrl
    );
  });

  cwc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const live = getLiveSvc();
    const mod = input.control || input.meta;
    const key = input.key.toLowerCase();
    if (mod && !input.alt && !input.shift && (key === 'c' || key === 'x')) {
      const currentHost = (() => {
        try {
          return new URL(cwc.getURL() || entry.url).hostname;
        } catch {
          return '';
        }
      })();
      if (isVaultService(live) || isVaultPartitionOrDomain(live.sessionPartition, workspaceState.services, currentHost)) {
        scheduleVaultClipboardClear();
      }
      return;
    }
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
      const currentZoom = live.zoomFactor || 1;
      const nextZoom =
        key === '0' ? 1 : Math.round(Math.min(2, Math.max(0.5, currentZoom + (key === '-' ? -0.1 : 0.1))) * 100) / 100;
      live.zoomFactor = nextZoom;
      cwc.setZoomFactor(nextZoom);
      serviceViews.get(live.id)?.webContents.setZoomFactor(nextZoom);
      saveWorkspaceState(workspaceState, { deferDiskWrite: true });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:state-updated', workspaceState);
      }
      return;
    }
    if (mod && !input.alt && !input.shift && /^[1-9]$/.test(key)) {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', `switch-index:${Number(key) - 1}`);
      return;
    }
    if (input.alt && !mod && !input.shift && /^[1-9]$/.test(key)) {
      event.preventDefault();
      mainWindow?.webContents.send('tabby:shortcut', `switch-stack-index:${Number(key) - 1}`);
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
      if (input.shift) cwc.reloadIgnoringCache();
      else cwc.reload();
    }
  });

  cwc.on('did-start-loading', () => {
    entry.loading = true;
    emitCompanionStatus(serviceId);
  });
  cwc.on('did-stop-loading', () => {
    entry.loading = false;
    const liveUrl = cwc.getURL();
    if (liveUrl) {
      entry.url = liveUrl;
      entry.kind = detectCompanionKind(liveUrl);
    }
    entry.canGoBack = cwc.navigationHistory.canGoBack();
    entry.canGoForward = cwc.navigationHistory.canGoForward();
    emitCompanionStatus(serviceId);
  });
  cwc.on('did-navigate', (_e, navUrl) => {
    entry.url = navUrl;
    entry.kind = detectCompanionKind(navUrl);
    entry.canGoBack = cwc.navigationHistory.canGoBack();
    entry.canGoForward = cwc.navigationHistory.canGoForward();
    emitCompanionStatus(serviceId);
  });
  cwc.on('did-navigate-in-page', (_e, navUrl) => {
    entry.url = navUrl;
    entry.canGoBack = cwc.navigationHistory.canGoBack();
    entry.canGoForward = cwc.navigationHistory.canGoForward();
    emitCompanionStatus(serviceId);
  });
  cwc.on('page-title-updated', (_e, title) => {
    entry.title = title || '';
    emitCompanionStatus(serviceId);
  });

  cwc.on('context-menu', (_e, params) => {
    const live = getLiveSvc();
    const items: Electron.MenuItemConstructorOptions[] = [];
    items.push(
      { label: `← Return to ${live.name} Inbox`, click: () => showPrimaryInboxView(serviceId) },
      { label: 'Pop Out to Separate Window', click: () => popoutCompanionView(serviceId) },
      { type: 'separator' }
    );
    if (params.linkURL && isAllowedWebUrl(params.linkURL) && !(IS_DOCKER && isLoopbackUrl(params.linkURL))) {
      if (!IS_DOCKER) {
        items.push({
          label: 'Open Link in Default Browser',
          click: () => {
            if (checkExternalOpenRateLimit()) void shell.openExternal(params.linkURL).catch(() => {});
          },
        });
      }
      items.push({ label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) });
      items.push({ type: 'separator' });
    }
    if (params.selectionText) items.push({ role: 'copy' });
    if (params.isEditable) items.push({ role: 'cut' }, { role: 'paste' }, { role: 'selectAll' });
    items.push(
      { type: 'separator' },
      { label: 'Back', enabled: cwc.navigationHistory.canGoBack(), click: () => cwc.navigationHistory.goBack() },
      { label: 'Forward', enabled: cwc.navigationHistory.canGoForward(), click: () => cwc.navigationHistory.goForward() },
      { label: 'Reload', click: () => cwc.reload() },
      { label: 'Copy Page URL', click: () => clipboard.writeText(cwc.getURL() || entry.url) },
      { label: 'Close Admin View (Free RAM)', click: () => destroyCompanionView(serviceId) }
    );
    Menu.buildFromTemplate(items).popup();
  });

  cwc.loadURL(targetUrl).catch(() => {});
  emitCompanionStatus(serviceId);
  layoutActiveView(true);
  return true;
}

function showPrimaryInboxView(serviceId: string): void {
  const entry = companionViews.get(serviceId);
  if (!entry || !entry.active) return;
  entry.active = false;
  entry.lastActiveAt = Date.now();
  emitCompanionStatus(serviceId);
  if (activeViewServiceId === serviceId) {
    layoutActiveView(true);
  }
}

function destroyCompanionView(serviceId: string): void {
  const entry = companionViews.get(serviceId);
  if (!entry) return;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.contentView.children.includes(entry.view)) {
    mainWindow.contentView.removeChildView(entry.view);
  }
  if (!entry.view.webContents.isDestroyed()) {
    companionWebContentsToServiceId.delete(entry.view.webContents.id);
    forceCloseWebContents(entry.view.webContents);
  }
  companionViews.delete(serviceId);
  emitCompanionStatus(serviceId);
  if (activeViewServiceId === serviceId) {
    layoutActiveView(true);
  }
}

function popoutCompanionView(serviceId: string): void {
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  const entry = companionViews.get(serviceId);
  if (!svc || !entry) return;
  const targetUrl =
    (!entry.view.webContents.isDestroyed() ? entry.view.webContents.getURL() : '') || entry.url;
  destroyCompanionView(serviceId);
  if (isAllowedWebUrl(targetUrl) && !(IS_DOCKER && isLoopbackUrl(targetUrl))) {
    const isSameBoundary = isSameAppOrOrigin(targetUrl, svc.url, svc.sessionPartition);
    openPopupWindow(
      targetUrl,
      isSameBoundary ? svc.sessionPartition : EXTERNAL_LINKS_PARTITION,
      isSameBoundary ? svc.name : `${svc.name} (External)`,
      isSameBoundary ? svc.id : undefined
    );
  }
}

function layoutActiveView(shouldFocus = false): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [winWidth, winHeight] = mainWindow.getContentSize();
  const activeBounds = {
    x: Math.round(contentBounds.x),
    y: Math.round(contentBounds.y),
    width: Math.round(contentBounds.width),
    height: Math.round(contentBounds.height),
  };
  const windowShowing = IS_DOCKER || (!mainWindow.isMinimized() && mainWindow.isVisible());
  const hasVisibleBounds = windowShowing && contentVisible && contentBounds.width > 0 && contentBounds.height > 0;

  for (const [id, view] of serviceViews.entries()) {
    const isFullscreenTarget = windowShowing && fullscreenServiceId !== null && id === fullscreenServiceId;
    const compActive = Boolean(companionViews.get(id)?.active);
    const shouldShow =
      isFullscreenTarget ||
      (fullscreenServiceId === null && hasVisibleBounds && id === activeViewServiceId && !compActive);
    if (!mainWindow.contentView.children.includes(view)) {
      mainWindow.contentView.addChildView(view);
    }
    if (shouldShow) {
      if (isFullscreenTarget) {
        view.setBounds({ x: 0, y: 0, width: Math.max(1, winWidth), height: Math.max(1, winHeight) });
      } else {
        view.setBounds(activeBounds);
      }
      view.setVisible(true);
      if (shouldFocus) {
        view.webContents.focus();
      }
    } else {
      // Ensure background-preloaded views have real non-zero bounds so Gmail/Outlook SPA hydration never stalls at 0x0
      if (activeBounds.width > 0 && activeBounds.height > 0) {
        const cur = view.getBounds();
        if (cur.width === 0 || cur.height === 0) {
          view.setBounds(activeBounds);
        }
      }
      view.setVisible(false);
    }
  }

  for (const [id, entry] of companionViews.entries()) {
    if (entry.view.webContents.isDestroyed()) continue;
    const shouldShow =
      fullscreenServiceId === null && hasVisibleBounds && id === activeViewServiceId && entry.active;
    if (!mainWindow.contentView.children.includes(entry.view)) {
      mainWindow.contentView.addChildView(entry.view);
    }
    if (shouldShow) {
      entry.view.setBounds(activeBounds);
      entry.view.setVisible(true);
      if (shouldFocus) {
        entry.view.webContents.focus();
      }
    } else {
      entry.view.setVisible(false);
    }
  }
}

function runIdleTabAutoSleep(): void {
  const sleepMinutes = workspaceState.autoSleepMinutes ?? 60;
  if (sleepMinutes <= 0) return;
  const thresholdMs = sleepMinutes * 60_000;
  const companionThresholdMs = Math.min(15, sleepMinutes) * 60_000;
  const now = Date.now();

  // Auto-sleep hidden Admin/Companion views aggressively (max 15m idle) — logins stay persisted in the cookie jar
  for (const [id, entry] of Array.from(companionViews.entries())) {
    const isVisibleCompanion = id === activeViewServiceId && entry.active;
    if (isVisibleCompanion) continue;
    if (entry.lastActiveAt > 0 && now - entry.lastActiveAt >= companionThresholdMs) {
      destroyCompanionView(id);
    }
  }

  for (const id of Array.from(serviceViews.keys())) {
    if (id === activeViewServiceId) continue;
    const svc = workspaceState.services.find((s) => s.id === id);
    if (!svc || isProtectedFromAutoSleep(svc, workspaceState.stacks)) continue;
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
    layoutActiveView(false);
  }, 16);
}

function activateService(serviceId: string | null): void {
  const now = Date.now();
  if (activeViewServiceId) {
    serviceLastActiveAt.set(activeViewServiceId, now);
    const prevComp = companionViews.get(activeViewServiceId);
    if (prevComp && prevComp.active) {
      prevComp.lastActiveAt = now;
    }
  }
  activeViewServiceId = serviceId;
  workspaceState.activeServiceId = serviceId;
  // Store active tab in desktop window-state.json rather than rewriting workspace.json on every click
  // (also eliminates dual-writer races with tabby-gateway inside Docker)
  if (!IS_DOCKER) {
    scheduleSaveWindowState();
  }

  if (serviceId) {
    serviceLastActiveAt.set(serviceId, now);
    const nextComp = companionViews.get(serviceId);
    if (nextComp && nextComp.active) {
      nextComp.lastActiveAt = now;
    }
    const svc = workspaceState.services.find((s) => s.id === serviceId);
    if (svc) {
      ensureServiceView(svc);
    }
  }
  layoutActiveView(true);
}

function destroyServiceView(serviceId: string): void {
  destroyCompanionView(serviceId);
  clearPreloadThrottleTimer(serviceId);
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
  authoritativeBadgeAtByService.delete(serviceId);
  const view = serviceViews.get(serviceId);
  if (!view) return;
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.contentView.children.includes(view)) {
    mainWindow.contentView.removeChildView(view);
  }
  webContentsToServiceId.delete(view.webContents.id);
  forceCloseWebContents(view.webContents);
  serviceViews.delete(serviceId);
  const status = runtimeStatuses.get(serviceId);
  if (status) {
    status.loaded = false;
    status.loading = false;
    status.unreadCount = 0;
    status.hasUnreadDot = false;
    emitRuntimeStatus(serviceId);
  }
  updateAppUnreadIndicators();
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
  lastActiveServiceId?: string | null;
}

let windowStateSaveTimer: NodeJS.Timeout | null = null;

function loadWindowState(): SavedWindowState {
  const fallback: SavedWindowState = { width: 1520, height: 920, maximized: false };
  if (IS_DOCKER) return fallback;
  try {
    if (!fs.existsSync(WINDOW_STATE_FILE)) return fallback;
    const raw = JSON.parse(readFileWithRetry(WINDOW_STATE_FILE)) as Partial<SavedWindowState>;
    const width = Math.max(720, Math.min(4096, Number(raw.width) || 1520));
    const height = Math.max(500, Math.min(2560, Number(raw.height) || 920));
    const maximized = Boolean(raw.maximized);
    const lastActiveServiceId =
      typeof raw.lastActiveServiceId === 'string' && raw.lastActiveServiceId.trim()
        ? raw.lastActiveServiceId
        : undefined;
    if (typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      const candidate: Rectangle = { x: Math.round(raw.x), y: Math.round(raw.y), width, height };
      const display = screen.getDisplayMatching(candidate);
      const area = display.workArea;
      // Ensure at least 120x120px of the window is visible on an active monitor (handles disconnected monitors)
      const visibleX = Math.min(candidate.x + candidate.width, area.x + area.width) - Math.max(candidate.x, area.x);
      const visibleY = Math.min(candidate.y + candidate.height, area.y + area.height) - Math.max(candidate.y, area.y);
      if (visibleX >= 120 && visibleY >= 120) {
        return { x: candidate.x, y: candidate.y, width, height, maximized, lastActiveServiceId };
      }
    }
    return { width, height, maximized, lastActiveServiceId };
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
      lastActiveServiceId: activeViewServiceId,
    };
    writeFileAtomic(WINDOW_STATE_FILE, JSON.stringify(data));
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
  const rawPath = path.join(__dirname, '..', 'assets', fileName);
  const unpacked = rawPath.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
  if (unpacked !== rawPath && fs.existsSync(unpacked)) return unpacked;
  return rawPath;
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

// Crisp zero-dependency 24x24 PNG badge generator for Windows Taskbar Overlay Icon
const BADGE_GLYPHS: Record<string, string[]> = {
  '0': ['0110', '1001', '1001', '1001', '1001', '0110'],
  '1': ['0010', '0110', '0010', '0010', '0010', '0111'],
  '2': ['0110', '1001', '0010', '0100', '1000', '1111'],
  '3': ['1110', '0001', '0110', '0001', '0001', '1110'],
  '4': ['1001', '1001', '1111', '0001', '0001', '0001'],
  '5': ['1111', '1000', '1110', '0001', '0001', '1110'],
  '6': ['0110', '1000', '1110', '1001', '1001', '0110'],
  '7': ['1111', '0001', '0010', '0100', '0100', '0100'],
  '8': ['0110', '1001', '0110', '1001', '1001', '0110'],
  '9': ['0110', '1001', '0111', '0001', '0001', '0110'],
  '+': ['000', '010', '111', '010', '000', '000'],
};
const PNG_CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  let crc = 0xffffffff;
  for (const b of typeBuf) crc = PNG_CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  for (const b of data) crc = PNG_CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

const badgeOverlayCache = new Map<string, Electron.NativeImage>();

function getUnreadOverlayIcon(label: string): Electron.NativeImage {
  const cached = badgeOverlayCache.get(label);
  if (cached) return cached;

  const size = 24;
  const raw = Buffer.alloc((size * 4 + 1) * size, 0);
  const setPx = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const off = y * (size * 4 + 1) + 1 + x * 4;
    raw[off] = r;
    raw[off + 1] = g;
    raw[off + 2] = b;
    raw[off + 3] = a;
  };

  // Draw crisp red circular badge with subtle white outer edge
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= 10.6) {
        setPx(x, y, 239, 68, 68, 255); // #EF4444
      } else if (dist <= 11.7) {
        const alpha = Math.round(Math.max(0, Math.min(1, 11.7 - dist)) * 220);
        setPx(x, y, 255, 255, 255, alpha);
      }
    }
  }

  if (label === 'dot') {
    for (let y = 9; y <= 14; y += 1) {
      for (let x = 9; x <= 14; x += 1) {
        if (Math.hypot(x - cx, y - cy) <= 3.1) {
          setPx(x, y, 255, 255, 255, 255);
        }
      }
    }
  } else {
    const chars = label.split('').filter((c) => BADGE_GLYPHS[c]);
    const scale = chars.length <= 2 ? 2 : 1;
    const gap = scale;
    const totalW = chars.reduce((sum, ch, idx) => sum + BADGE_GLYPHS[ch][0].length * scale + (idx > 0 ? gap : 0), 0);
    const totalH = 6 * scale;
    let curX = Math.floor((size - totalW) / 2);
    const startY = Math.floor((size - totalH) / 2);
    for (const ch of chars) {
      const glyph = BADGE_GLYPHS[ch];
      for (let row = 0; row < glyph.length; row += 1) {
        for (let col = 0; col < glyph[row].length; col += 1) {
          if (glyph[row][col] === '1') {
            for (let sy = 0; sy < scale; sy += 1) {
              for (let sx = 0; sx < scale; sx += 1) {
                setPx(curX + col * scale + sx, startY + row * scale + sy, 255, 255, 255, 255);
              }
            }
          }
        }
      }
      curX += glyph[0].length * scale + gap;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlib.deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
  const img = nativeImage.createFromBuffer(png);
  if (badgeOverlayCache.size > 120) badgeOverlayCache.clear();
  badgeOverlayCache.set(label, img);
  return img;
}

let lastUnreadIndicatorKey = '';

function updateAppUnreadIndicators(): void {
  let totalUnread = 0;
  let anyUnreadDot = false;
  for (const svc of workspaceState.services) {
    if (NO_BADGE_PRESETS.has(svc.presetId)) continue;
    const status = runtimeStatuses.get(svc.id);
    if (!status) continue;
    if (status.unreadCount > 0) {
      totalUnread += status.unreadCount;
      anyUnreadDot = true;
    } else if (status.hasUnreadDot) {
      anyUnreadDot = true;
    }
  }

  const key = `${totalUnread}:${anyUnreadDot ? 1 : 0}`;
  if (key === lastUnreadIndicatorKey) return;
  lastUnreadIndicatorKey = key;

  if (mainWindow && !mainWindow.isDestroyed()) {
    const title = totalUnread > 0 ? `(${totalUnread > 999 ? '999+' : totalUnread}) Tabby` : anyUnreadDot ? '• Tabby' : 'Tabby';
    mainWindow.setTitle(title);

    if (!IS_DOCKER && process.platform === 'win32') {
      try {
        if (totalUnread > 0) {
          const badgeText = totalUnread > 99 ? '99+' : String(totalUnread);
          mainWindow.setOverlayIcon(getUnreadOverlayIcon(badgeText), `${totalUnread} unread messages`);
        } else if (anyUnreadDot) {
          mainWindow.setOverlayIcon(getUnreadOverlayIcon('dot'), 'Unread messages');
        } else {
          mainWindow.setOverlayIcon(null, '');
        }
      } catch {
        // ignore if OS shell rejects overlay icon
      }
    }
  }

  if (!IS_DOCKER && tray && !tray.isDestroyed()) {
    tray.setToolTip(
      totalUnread > 0
        ? `Tabby — ${totalUnread} unread (Alt+Shift+T)`
        : anyUnreadDot
          ? 'Tabby — New unread activity (Alt+Shift+T)'
          : 'Tabby — Personal Workspace (Alt+Shift+T)'
    );
  }

  if (!IS_DOCKER && typeof app.setBadgeCount === 'function') {
    try {
      app.setBadgeCount(totalUnread);
    } catch {
      // ignore unsupported platforms
    }
  }
}

let startupPreloadTimer: NodeJS.Timeout | null = null;
let startupPreloadRunning = false;

function scheduleStartupBackgroundPreload(initialDelayMs = 2500): void {
  if (isQuitting || workspaceState.autoStartMailAndChats === false) return;
  if (startupPreloadRunning || startupPreloadTimer) return;

  startupPreloadTimer = setTimeout(() => {
    startupPreloadTimer = null;
    if (isQuitting || workspaceState.autoStartMailAndChats === false) return;
    startupPreloadRunning = true;

    const queue = workspaceState.services
      .filter((svc) => isAutoStartService(svc, workspaceState.stacks) && !serviceViews.has(svc.id))
      .sort((a, b) => a.order - b.order)
      .map((s) => s.id);

    let index = 0;
    const step = () => {
      if (isQuitting || workspaceState.autoStartMailAndChats === false || index >= queue.length) {
        startupPreloadRunning = false;
        return;
      }

      // Limit concurrent loading views to 2 so startup stays snappy even with 7+ mailboxes
      let currentlyLoading = 0;
      for (const id of serviceViews.keys()) {
        if (runtimeStatuses.get(id)?.loading) currentlyLoading += 1;
      }
      if (currentlyLoading >= 2) {
        startupPreloadTimer = setTimeout(step, 900);
        return;
      }

      const nextId = queue[index++];
      const liveSvc = workspaceState.services.find((s) => s.id === nextId);
      if (liveSvc && isAutoStartService(liveSvc, workspaceState.stacks) && !serviceViews.has(liveSvc.id)) {
        ensureServiceView(liveSvc, { backgroundPreload: true });
        layoutActiveView(false);
      }

      if (index < queue.length) {
        startupPreloadTimer = setTimeout(step, 1500);
      } else {
        startupPreloadRunning = false;
      }
    };

    step();
  }, initialDelayMs);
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
  layoutActiveView(true);
}

function setupDesktopTray(): void {
  if (IS_DOCKER || tray) return;
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Tabby — Personal Workspace (Alt+Shift+T)');
  let lastDndLabel: boolean | null = null;
  const rebuildMenu = () => {
    if (!tray || tray.isDestroyed()) return;
    if (lastDndLabel === workspaceState.dndEnabled) return;
    lastDndLabel = workspaceState.dndEnabled;
    const menu = Menu.buildFromTemplate([
      { label: 'Show Tabby (Alt+Shift+T)', click: () => showAndFocusWindow() },
      {
        label: workspaceState.dndEnabled ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb',
        click: () => {
          workspaceState.dndEnabled = !workspaceState.dndEnabled;
          saveWorkspaceState(workspaceState);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('tabby:state-updated', workspaceState);
          }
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
    tray.setContextMenu(menu);
  };
  refreshTrayMenuHook = rebuildMenu;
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
    if (!isAllowedShellUrl(targetUrl)) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.on('leave-full-screen', () => {
    if (fullscreenServiceId !== null) {
      fullscreenServiceId = null;
      wasFullScreenBeforeHtml = false;
      layoutActiveView(true);
    }
  });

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
      layoutActiveView(true);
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
    // Flush workspace, window state, and SQLite cookies immediately on Windows sign-out / reboot
    mainWindow.on('session-end', () => {
      isQuitting = true;
      flushDeferredWorkspaceSave();
      saveWindowStateSync();
      void flushAllSessionStores(2500, true);
    });
    mainWindow.on('show', () => layoutActiveView(true));
    mainWindow.on('restore', () => layoutActiveView(true));
    mainWindow.on('hide', () => {
      layoutActiveView(false);
      trimAllRendererMemory(true);
    });
    mainWindow.on('minimize', () => {
      layoutActiveView(false);
      trimAllRendererMemory(true);
    });
    mainWindow.on('focus', () => {
      // Forward focus into active chat/app (or active companion view) so keyboard shortcuts work immediately after Alt-Tab
      if (contentVisible && activeViewServiceId) {
        const activeView = getActiveDisplayView(activeViewServiceId);
        if (activeView && !activeView.webContents.isDestroyed()) {
          activeView.webContents.focus();
        }
      }
    });
    mainWindow.on('app-command', (_e, cmd) => {
      if (!activeViewServiceId) return;
      const activeView = getActiveDisplayView(activeViewServiceId);
      if (!activeView || activeView.webContents.isDestroyed()) return;
      if (cmd === 'browser-backward' && activeView.webContents.navigationHistory.canGoBack()) {
        activeView.webContents.navigationHistory.goBack();
      } else if (cmd === 'browser-forward' && activeView.webContents.navigationHistory.canGoForward()) {
        activeView.webContents.navigationHistory.goForward();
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

  // Restore last active service immediately (prefer desktop window-state.json if valid)
  const initialActiveId =
    savedBounds.lastActiveServiceId && workspaceState.services.some((s) => s.id === savedBounds.lastActiveServiceId)
      ? savedBounds.lastActiveServiceId
      : workspaceState.activeServiceId;
  if (initialActiveId) {
    workspaceState.activeServiceId = initialActiveId;
    activateService(initialActiveId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:focus-service', initialActiveId);
    }
  }

  // Background-preload all Mail & Chat accounts staggered after startup so notifications & unread badges fire immediately
  scheduleStartupBackgroundPreload(2500);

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
ipcMain.handle('tabby:find-in-page', (event, payload: { query: string; forward?: boolean; findNext?: boolean }) => {
  assertMainWindowSender(event);
  if (!activeViewServiceId) return { ok: false };
  const view = getActiveDisplayView(activeViewServiceId);
  const query = String(payload?.query ?? '').slice(0, 200);
  if (!view || view.webContents.isDestroyed() || !query.trim()) return { ok: false };
  view.webContents.findInPage(query, {
    forward: payload?.forward !== false,
    findNext: Boolean(payload?.findNext),
  });
  return { ok: true };
});

ipcMain.handle('tabby:stop-find-in-page', (event) => {
  assertMainWindowSender(event);
  if (!activeViewServiceId) return { ok: false };
  const view = getActiveDisplayView(activeViewServiceId);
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
  if (!isPathContainedIn(resolved, DOWNLOADS_DIR)) {
    throw new Error('Path outside Downloads directory');
  }
  if (!fs.existsSync(resolved)) return { ok: false };
  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink()) {
    throw new Error('Symlinks are not permitted');
  }
  const realTarget = fs.realpathSync(resolved);
  const realRoot = fs.realpathSync(DOWNLOADS_DIR);
  if (!isPathContainedIn(realTarget, realRoot)) {
    throw new Error('Path outside Downloads directory');
  }
  shell.showItemInFolder(realTarget);
  return { ok: true };
});
function handleServiceBadgeUpdate(
  serviceId: string,
  data: { unreadCount?: number; hasUnreadDot?: boolean; source?: string }
): void {
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc) return;
  const status = getOrCreateRuntimeStatus(svc);
  if (NO_BADGE_PRESETS.has(svc.presetId)) {
    status.unreadCount = 0;
    status.hasUnreadDot = false;
  } else {
    const count = Math.max(0, Math.min(9999, Math.floor(Number(data?.unreadCount) || 0)));
    const hasDot = count > 0 || Boolean(data?.hasUnreadDot);
    if (data?.source === 'badging-api' || data?.source === 'dom-inbox') {
      authoritativeBadgeAtByService.set(serviceId, Date.now());
    }
    status.unreadCount = count;
    status.hasUnreadDot = hasDot;
  }
  emitRuntimeStatus(serviceId);
  updateAppUnreadIndicators();
}

function isTrustedServiceSenderFrame(event: Electron.IpcMainEvent, svc: ServiceInstance): boolean {
  const frameUrl = event.senderFrame?.url || '';
  if (!frameUrl || !isAllowedWebUrl(frameUrl)) return false;
  if (event.senderFrame === event.sender.mainFrame) return true;
  return isSameAppOrOrigin(frameUrl, svc.url, svc.sessionPartition);
}

ipcMain.on('tabby:service-clipboard-copy', (event) => {
  const wcId = event.sender.id;
  const svcId =
    webContentsToServiceId.get(wcId) ??
    companionWebContentsToServiceId.get(wcId) ??
    popupWebContentsToServiceId.get(wcId);
  const svc = svcId ? workspaceState.services.find((s) => s.id === svcId) : undefined;
  const partition = svc?.sessionPartition ?? popupWebContentsToPartition.get(wcId) ?? '';
  if (!partition) return;
  const currentHost = (() => {
    try {
      const u = event.senderFrame?.url || event.sender.getURL() || svc?.url || '';
      return u ? new URL(u).hostname : '';
    } catch {
      return '';
    }
  })();
  if (isVaultService(svc) || isVaultPartitionOrDomain(partition, workspaceState.services, currentHost)) {
    scheduleVaultClipboardClear();
  }
});

ipcMain.on(
  'tabby:service-badge-update',
  (event, data: { unreadCount?: number; hasUnreadDot?: boolean; source?: string }) => {
    const serviceId = webContentsToServiceId.get(event.sender.id);
    if (!serviceId) return;
    const svc = workspaceState.services.find((s) => s.id === serviceId);
    if (!svc || !isTrustedServiceSenderFrame(event, svc)) return;
    if (isRateLimited(`badge:${serviceId}`, 10, 2000)) return;
    handleServiceBadgeUpdate(serviceId, data);
  }
);

ipcMain.on('tabby:service-title-update', (event, data: { title: string; unreadCount: number; hasUnreadDot: boolean }) => {
  const serviceId = webContentsToServiceId.get(event.sender.id);
  if (!serviceId) return;
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc || !isTrustedServiceSenderFrame(event, svc)) return;
  if (isRateLimited(`title:${serviceId}`, 10, 2000)) return;
  const status = getOrCreateRuntimeStatus(svc);
  status.title = String(data?.title || svc.name).slice(0, 200);
  if (NO_BADGE_PRESETS.has(svc.presetId)) {
    status.unreadCount = 0;
    status.hasUnreadDot = false;
  } else {
    const incomingCount = Math.max(0, Math.min(9999, Math.floor(Number(data?.unreadCount) || 0)));
    const incomingDot = incomingCount > 0 || Boolean(data?.hasUnreadDot);
    const lastAuthAt = authoritativeBadgeAtByService.get(serviceId) ?? 0;
    // Do not let a plain title like "Mail - Outlook" overwrite a fresh Badging API / DOM inbox unread count
    if (
      incomingCount === 0 &&
      !incomingDot &&
      Date.now() - lastAuthAt < 120_000 &&
      (status.unreadCount > 0 || status.hasUnreadDot)
    ) {
      // preserve authoritative badge count
    } else {
      status.unreadCount = incomingCount;
      status.hasUnreadDot = incomingDot;
    }
  }
  emitRuntimeStatus(serviceId);
  updateAppUnreadIndicators();
});

// Hold strong references to live OS notifications so V8 GC never drops click events
const activeOsNotifications = new Map<string, { notif: Notification; serviceId: string; tagKey?: string }>();
const activeOsNotificationByTag = new Map<string, string>();
const serviceNotificationTimestamps = new Map<string, number[]>();

function isServiceNotificationRateLimited(serviceId: string): boolean {
  const now = Date.now();
  const windowMs = 10_000;
  const maxPerWindow = 10;
  const prev = serviceNotificationTimestamps.get(serviceId) ?? [];
  const recent = prev.filter((ts) => now - ts < windowMs);
  if (recent.length >= maxPerWindow) {
    serviceNotificationTimestamps.set(serviceId, recent);
    return true;
  }
  recent.push(now);
  serviceNotificationTimestamps.set(serviceId, recent);
  return false;
}

function cleanupOsNotification(key: string): void {
  const entry = activeOsNotifications.get(key);
  if (!entry) return;
  activeOsNotifications.delete(key);
  if (entry.tagKey && activeOsNotificationByTag.get(entry.tagKey) === key) {
    activeOsNotificationByTag.delete(entry.tagKey);
  }
}

function closeNotificationsForService(serviceId: string): void {
  for (const [key, entry] of Array.from(activeOsNotifications.entries())) {
    if (entry.serviceId !== serviceId) continue;
    cleanupOsNotification(key);
    try {
      entry.notif.close();
    } catch {
      // ignore already-closed notification
    }
  }
}

ipcMain.on('tabby:service-notification-close', (event, rawNotifId: unknown) => {
  const serviceId =
    webContentsToServiceId.get(event.sender.id) ?? companionWebContentsToServiceId.get(event.sender.id);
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

const recentNotificationDedup = new Map<string, number>();

function getNotificationIcon(): Electron.NativeImage | string {
  const pngPath = resolveAssetPath('icon.png');
  if (process.platform === 'win32' && fs.existsSync(pngPath)) {
    return pngPath;
  }
  return createTabbyIcon();
}

function formatServiceAccountPrefix(svc: ServiceInstance): string {
  const stack = svc.stackId ? workspaceState.stacks?.find((st) => st.id === svc.stackId) : undefined;
  const stackTag = stack?.badgeTag || (stack ? stack.name.slice(0, 14) : '');
  if (stackTag && svc.badgeTag && stackTag !== svc.badgeTag) {
    return `[${stackTag} · ${svc.badgeTag}] ${svc.name}`;
  }
  if (svc.badgeTag) {
    return `[${svc.badgeTag}] ${svc.name}`;
  }
  if (stackTag) {
    return `[${stackTag}] ${svc.name}`;
  }
  return svc.name;
}

function handleIncomingServiceNotification(
  svc: ServiceInstance,
  data: {
    notifId?: string;
    title?: string;
    body?: string;
    tag?: string;
    silent?: boolean;
    targetUrl?: string;
  },
  opts?: { fromCompanion?: boolean }
): void {
  if (workspaceState.dndEnabled) return;
  if (svc.notificationsEnabled === false) return;
  if (isServiceNotificationRateLimited(svc.id)) return;

  const notifId = String(data?.notifId || `srv_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`).slice(
    0,
    64
  );
  const title = String(data?.title || svc.name).slice(0, 180);
  const body = String(data?.body || '').slice(0, 500);
  const tag = String(data?.tag || '').slice(0, 120);
  const silent = Boolean(data?.silent);
  const targetUrl =
    typeof data?.targetUrl === 'string' && isAllowedWebUrl(data.targetUrl) ? data.targetUrl : undefined;

  // Always distinguish multi-account Gmail / Client O365 alerts with stack + account tag & name
  const accountPrefix = formatServiceAccountPrefix(svc);
  const otpEligible = isOtpAutoCopyEligible(svc);
  const otpCode = otpEligible ? extractOtpCode(title, body) : null;

  // Deduplicate rapid native + DOM-fallback alerts for the same email/OTP within 6s
  const nowMs = Date.now();
  const dedupKey = otpCode
    ? `${svc.id}:otp:${otpCode}`
    : `${svc.id}:msg:${`${title}|${body}`.toLowerCase().replace(/\s+/g, ' ').slice(0, 96)}`;
  const prevDedupAt = recentNotificationDedup.get(dedupKey);
  if (prevDedupAt && nowMs - prevDedupAt < 6000) return;
  recentNotificationDedup.set(dedupKey, nowMs);
  if (recentNotificationDedup.size > 120) {
    for (const [k, ts] of recentNotificationDedup.entries()) {
      if (nowMs - ts > 15_000) recentNotificationDedup.delete(k);
    }
  }

  if (!IS_DOCKER) {
    // Native Windows/macOS desktop mode:
    // 1. Auto-copy MFA/2FA codes ONLY from eligible messaging/mail services (and auto-clear after clipboardAutoClearSeconds!)
    // 2. Show ONE crisp native OS notification clearly labeled with stack + account/tenant
    // 3. Emit in-app OTP copy strip so users actively working inside Tabby can copy/open in 1 click
    if (otpCode) {
      clipboard.writeText(otpCode);
      scheduleVaultClipboardClearForText(otpCode);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:otp-detected', {
          code: otpCode,
          serviceId: svc.id,
          accountLabel: accountPrefix,
          preview: (body || title).slice(0, 140),
        });
      }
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
      ? `${accountPrefix} · Code Copied: ${otpCode}`
      : title.toLowerCase().includes(svc.name.toLowerCase()) && (!svc.badgeTag || title.includes(svc.badgeTag))
        ? title
        : `${accountPrefix} · ${title}`;

    const displayBody = otpCode
      ? `Copied to clipboard (click to re-copy & open) · ${body || title}`
      : body || title;

    const osNotif = new Notification({
      title: displayTitle,
      body: displayBody,
      icon: getNotificationIcon(),
      silent,
    });

    activeOsNotifications.set(key, { notif: osNotif, serviceId: svc.id, tagKey });
    if (tagKey) activeOsNotificationByTag.set(tagKey, key);

    // Keep map bounded in case OS suppresses close events
    if (activeOsNotifications.size > 60) {
      const oldest = activeOsNotifications.keys().next().value;
      if (oldest && oldest !== key) cleanupOsNotification(oldest);
    }

    const expectedPartition = svc.sessionPartition;
    osNotif.on('click', () => {
      cleanupOsNotification(key);
      const currentSvc = workspaceState.services.find((s) => s.id === svc.id);
      if (!currentSvc || currentSvc.sessionPartition !== expectedPartition) {
        return;
      }
      if (otpCode) {
        clipboard.writeText(otpCode);
        scheduleVaultClipboardClearForText(otpCode);
      }
      contentVisible = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:focus-service', currentSvc.id);
      }

      if (opts?.fromCompanion) {
        const comp = companionViews.get(currentSvc.id);
        activateService(currentSvc.id);
        if (comp && !comp.view.webContents.isDestroyed()) {
          comp.active = true;
          emitCompanionStatus(currentSvc.id);
          layoutActiveView(true);
        } else if (targetUrl && isSameAppOrOrigin(targetUrl, currentSvc.url, currentSvc.sessionPartition)) {
          openCompanionView(currentSvc.id, targetUrl);
        }
        showAndFocusWindow();
        const targetWc = companionViews.get(currentSvc.id)?.view.webContents;
        if (targetWc && !targetWc.isDestroyed()) {
          setTimeout(() => {
            if (targetWc.isDestroyed()) return;
            targetWc.focus();
            targetWc.send('tabby:notification-clicked', notifId);
          }, 80);
        }
        return;
      }

      // Switch sidebar & close any open overlays FIRST so the WebContentsView is immediately visible
      showPrimaryInboxView(currentSvc.id);
      activateService(currentSvc.id);
      showAndFocusWindow();

      // Dispatch click back to the web app's exact Notification instance so WhatsApp/Telegram/Discord/SMS/Gmail/Outlook
      // opens that specific conversation/thread!
      const view = serviceViews.get(currentSvc.id);
      if (view && !view.webContents.isDestroyed()) {
        const targetWc = view.webContents;
        setTimeout(() => {
          if (targetWc.isDestroyed()) return;
          targetWc.focus();
          targetWc.send('tabby:notification-clicked', notifId);
          if (targetUrl && isSameAppOrOrigin(targetUrl, currentSvc.url, currentSvc.sessionPartition)) {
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
      const targetWc = opts?.fromCompanion
        ? companionViews.get(svc.id)?.view.webContents
        : serviceViews.get(svc.id)?.webContents;
      if (targetWc && !targetWc.isDestroyed()) {
        targetWc.send('tabby:notification-closed', notifId);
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
      notifId,
      serviceId: svc.id,
      serviceName: accountPrefix,
      title,
      body,
      otpEligible,
    }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => {
    // ignore transient gateway disconnect
  });
}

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
    const primaryServiceId = webContentsToServiceId.get(event.sender.id);
    const companionServiceId = primaryServiceId ? undefined : companionWebContentsToServiceId.get(event.sender.id);
    const serviceId = primaryServiceId ?? companionServiceId;
    if (!serviceId) return;
    const svc = workspaceState.services.find((s) => s.id === serviceId);
    if (!svc || !isTrustedServiceSenderFrame(event, svc)) return;
    handleIncomingServiceNotification(svc, data, { fromCompanion: Boolean(companionServiceId) });
  }
);

function removeServiceById(serviceId: string): void {
  const existing = workspaceState.services.find((s) => s.id === serviceId);
  const oldPartition = existing?.sessionPartition || '';
  destroyServiceView(serviceId);
  closeNotificationsForService(serviceId);
  runtimeStatuses.delete(serviceId);
  workspaceState.services = workspaceState.services.filter((s) => s.id !== serviceId);
  const nextDeleted = { ...(workspaceState.deletedServiceIds || {}), [serviceId]: new Date().toISOString() };
  workspaceState.deletedServiceIds = sanitizeDeletedServiceIds(nextDeleted);
  if (workspaceState.activeServiceId === serviceId) {
    const next = workspaceState.services[0]?.id ?? null;
    activateService(next);
  }
  if (oldPartition) {
    cleanupOrphanedPartitionIfUnused(oldPartition);
  }
  // Always persist service deletion immediately (activateService no longer rewrites workspace.json)
  saveWorkspaceState(workspaceState);
  updateAppUnreadIndicators();
}

ipcMain.handle('tabby:get-state', (event) => {
  assertMainWindowSender(event);
  return workspaceState;
});

ipcMain.handle('tabby:save-state', (event, nextState: TabbyWorkspaceState) => {
  assertMainWindowSender(event);
  if (!nextState || !Array.isArray(nextState.services) || !Array.isArray(nextState.workspaces)) {
    throw new Error('Invalid workspace state');
  }
  const prevAutoStart = workspaceState.autoStartMailAndChats;
  const prevKeepCookies = workspaceState.keepSessionCookies !== false;
  const safeServices: ServiceInstance[] = [];
  for (const svc of nextState.services.slice(0, 200)) {
    if (!isAllowedWebUrl(svc.url) || !isValidSessionPartition(svc.sessionPartition)) {
      throw new Error('Invalid service URL or session partition');
    }
    if (svc.customIconUrl !== undefined && svc.customIconUrl !== '' && !isSafeCustomIconUrl(svc.customIconUrl)) {
      throw new Error('Invalid custom icon URL');
    }
    const clean = sanitizeIncomingService(svc);
    if (!clean) throw new Error('Invalid service entry');
    safeServices.push(clean);
  }
  const safeWorkspaces = sanitizeIncomingWorkspaces(nextState.workspaces);
  const sanitizedNext: TabbyWorkspaceState = {
    ...workspaceState,
    version: 1,
    workspaces: safeWorkspaces.length > 0 ? safeWorkspaces : workspaceState.workspaces,
    stacks: sanitizeIncomingStacks(nextState.stacks),
    services: safeServices,
    activeWorkspaceId:
      typeof nextState.activeWorkspaceId === 'string' && nextState.activeWorkspaceId.trim()
        ? nextState.activeWorkspaceId.trim().slice(0, 64)
        : workspaceState.activeWorkspaceId,
    activeServiceId:
      nextState.activeServiceId && safeServices.some((s) => s.id === nextState.activeServiceId)
        ? nextState.activeServiceId
        : safeServices[0]?.id ?? null,
    sidebarCollapsed: Boolean(nextState.sidebarCollapsed),
    showTopBar: Boolean(nextState.showTopBar),
    dndEnabled: Boolean(nextState.dndEnabled),
    theme: nextState.theme === 'light' ? 'light' : 'dark',
    keepSessionCookies: nextState.keepSessionCookies !== false,
    autoStartMailAndChats: nextState.autoStartMailAndChats !== false,
    autoSleepMinutes:
      typeof nextState.autoSleepMinutes === 'number' && Number.isFinite(nextState.autoSleepMinutes)
        ? Math.max(0, Math.min(1440, Math.round(nextState.autoSleepMinutes)))
        : workspaceState.autoSleepMinutes,
    clipboardAutoClearSeconds:
      typeof nextState.clipboardAutoClearSeconds === 'number' && Number.isFinite(nextState.clipboardAutoClearSeconds)
        ? Math.max(0, Math.min(600, Math.round(nextState.clipboardAutoClearSeconds)))
        : workspaceState.clipboardAutoClearSeconds,
    externalLinkMode: nextState.externalLinkMode === 'popup' ? 'popup' : 'browser',
    deletedServiceIds: sanitizeDeletedServiceIds(nextState.deletedServiceIds ?? workspaceState.deletedServiceIds),
  };
  saveWorkspaceState(sanitizedNext);
  if (prevKeepCookies && sanitizedNext.keepSessionCookies === false) {
    void demotePromotedSessionCookies();
  }
  if (prevAutoStart === false && sanitizedNext.autoStartMailAndChats !== false) {
    scheduleStartupBackgroundPreload(400);
  }
  return { ok: true };
});

ipcMain.handle('tabby:patch-state', (event, patch: Partial<TabbyWorkspaceState>) => {
  assertMainWindowSender(event);
  if (!patch || typeof patch !== 'object') {
    throw new Error('Invalid workspace patch');
  }
  const prevAutoStart = workspaceState.autoStartMailAndChats;
  const prevKeepCookies = workspaceState.keepSessionCookies !== false;
  const next: TabbyWorkspaceState = { ...workspaceState };

  if (patch.theme === 'dark' || patch.theme === 'light') next.theme = patch.theme;
  if (typeof patch.sidebarCollapsed === 'boolean') next.sidebarCollapsed = patch.sidebarCollapsed;
  if (typeof patch.showTopBar === 'boolean') next.showTopBar = patch.showTopBar;
  if (typeof patch.dndEnabled === 'boolean') next.dndEnabled = patch.dndEnabled;
  if (typeof patch.keepSessionCookies === 'boolean') next.keepSessionCookies = patch.keepSessionCookies;
  if (typeof patch.autoStartMailAndChats === 'boolean') next.autoStartMailAndChats = patch.autoStartMailAndChats;
  if (typeof patch.autoSleepMinutes === 'number' && Number.isFinite(patch.autoSleepMinutes)) {
    next.autoSleepMinutes = Math.max(0, Math.min(1440, Math.round(patch.autoSleepMinutes)));
  }
  if (typeof patch.clipboardAutoClearSeconds === 'number' && Number.isFinite(patch.clipboardAutoClearSeconds)) {
    next.clipboardAutoClearSeconds = Math.max(0, Math.min(600, Math.round(patch.clipboardAutoClearSeconds)));
  }
  if (patch.externalLinkMode === 'browser' || patch.externalLinkMode === 'popup') {
    next.externalLinkMode = patch.externalLinkMode;
  }
  if (typeof patch.activeWorkspaceId === 'string' && patch.activeWorkspaceId.trim()) {
    next.activeWorkspaceId = patch.activeWorkspaceId.trim().slice(0, 64);
  }
  if (Array.isArray(patch.workspaces)) {
    const cleanWorkspaces = sanitizeIncomingWorkspaces(patch.workspaces);
    if (cleanWorkspaces.length > 0) {
      next.workspaces = cleanWorkspaces;
    }
  }
  const prevStacks = workspaceState.stacks || [];
  if ('stacks' in patch) {
    next.stacks = sanitizeIncomingStacks(patch.stacks);
  }

  saveWorkspaceState(next);
  if (prevKeepCookies && workspaceState.keepSessionCookies === false) {
    void demotePromotedSessionCookies();
  }
  if ('stacks' in patch && Array.isArray(workspaceState.stacks)) {
    const newlyOnDemandIds = new Set<string>();
    for (const st of workspaceState.stacks) {
      if (st.keepAlive === false) {
        const prev = prevStacks.find((p) => p.id === st.id);
        if (!prev || prev.keepAlive !== false) {
          newlyOnDemandIds.add(st.id);
        }
      }
    }
    if (newlyOnDemandIds.size > 0) {
      for (const svc of workspaceState.services) {
        if (svc.stackId && newlyOnDemandIds.has(svc.stackId) && svc.id !== activeViewServiceId && serviceViews.has(svc.id)) {
          destroyServiceView(svc.id);
        }
      }
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabby:state-updated', workspaceState);
  }
  if (prevAutoStart === false && workspaceState.autoStartMailAndChats !== false) {
    scheduleStartupBackgroundPreload(400);
  }
  return { ok: true, state: workspaceState };
});

ipcMain.handle('tabby:activate-service', (event, serviceId: string | null) => {
  assertMainWindowSender(event);
  activateService(serviceId);
  return { ok: true };
});

ipcMain.handle(
  'tabby:update-service',
  (event, payload: ServiceInstance | { service: ServiceInstance; newStack?: ServiceStack }) => {
    assertMainWindowSender(event);
    const isEnvelope =
      Boolean(payload) &&
      typeof payload === 'object' &&
      'service' in payload &&
      typeof (payload as { service?: unknown }).service === 'object';
    const rawUpdated: ServiceInstance = isEnvelope
      ? (payload as { service: ServiceInstance }).service
      : (payload as ServiceInstance);
    const incomingStack = isEnvelope ? (payload as { newStack?: ServiceStack }).newStack : undefined;

    if (!rawUpdated || !isAllowedWebUrl(rawUpdated.url)) {
      throw new Error('Only http:// and https:// URLs are permitted');
    }
    if (!isValidSessionPartition(rawUpdated.sessionPartition)) {
      throw new Error('Invalid session partition');
    }
    if (
      rawUpdated.customIconUrl !== undefined &&
      rawUpdated.customIconUrl !== '' &&
      !isSafeCustomIconUrl(rawUpdated.customIconUrl)
    ) {
      throw new Error('Invalid custom icon URL');
    }
    const updated = sanitizeIncomingService(rawUpdated);
    if (!updated) {
      throw new Error('Invalid service configuration');
    }

    // Atomically register newStack only AFTER service validation succeeds
    if (incomingStack) {
      const sanitizedList = sanitizeIncomingStacks([...(workspaceState.stacks || []), incomingStack]);
      workspaceState.stacks = sanitizedList;
    }

    const idx = workspaceState.services.findIndex((s) => s.id === updated.id);
    const previous = idx >= 0 ? workspaceState.services[idx] : null;
    const urlChanged = Boolean(previous && previous.url !== updated.url);
    const partitionChanged = Boolean(previous && previous.sessionPartition !== updated.sessionPartition);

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
      if (workspaceState.services.length >= 200) {
        throw new Error('Maximum limit of 200 services reached');
      }
      workspaceState.services.push(updated);
      if (workspaceState.deletedServiceIds && updated.id in workspaceState.deletedServiceIds) {
        delete workspaceState.deletedServiceIds[updated.id];
      }
    }
    saveWorkspaceState(workspaceState);

    if ((updated.iconKey === 'globe' || updated.presetId === 'custom') && !updated.customIconUrl) {
      void discoverAndPersistServiceIcon(updated.id, [], urlChanged);
    }

    if (updated.notificationsEnabled === false || partitionChanged) {
      closeNotificationsForService(updated.id);
    }

    const view = serviceViews.get(updated.id);
    if (partitionChanged) {
      destroyServiceView(updated.id);
      if (previous?.sessionPartition) {
        cleanupOrphanedPartitionIfUnused(previous.sessionPartition);
      }
      if (activeViewServiceId === updated.id) {
        ensureServiceView(updated);
        layoutActiveView(true);
      }
    } else if (view) {
      view.webContents.setAudioMuted(updated.muted);
      view.webContents.setZoomFactor(updated.zoomFactor || 1);
      const comp = companionViews.get(updated.id);
      if (comp && !comp.view.webContents.isDestroyed()) {
        comp.view.webContents.setAudioMuted(updated.muted);
        comp.view.webContents.setZoomFactor(updated.zoomFactor || 1);
      }
      if (urlChanged) {
        view.webContents.loadURL(updated.url).catch(() => {});
      }
    }
    return workspaceState;
  }
);

ipcMain.handle('tabby:remove-service', (event, serviceId: string) => {
  assertMainWindowSender(event);
  removeServiceById(serviceId);
  return workspaceState;
});

ipcMain.handle('tabby:export-workspace-backup', async (event) => {
  assertMainWindowSender(event);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fileName = `tabby-workspace-backup-${stamp}.json`;
  const payload = {
    format: 'tabby-workspace-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    workspace: {
      version: 1,
      workspaces: workspaceState.workspaces,
      stacks: workspaceState.stacks,
      services: workspaceState.services,
      activeWorkspaceId: workspaceState.activeWorkspaceId,
      activeServiceId: workspaceState.activeServiceId,
      sidebarCollapsed: workspaceState.sidebarCollapsed,
      showTopBar: workspaceState.showTopBar,
      dndEnabled: workspaceState.dndEnabled,
      theme: workspaceState.theme,
      keepSessionCookies: workspaceState.keepSessionCookies,
      autoStartMailAndChats: workspaceState.autoStartMailAndChats,
      autoSleepMinutes: workspaceState.autoSleepMinutes,
      clipboardAutoClearSeconds: workspaceState.clipboardAutoClearSeconds,
      externalLinkMode: workspaceState.externalLinkMode,
    },
  };
  const json = JSON.stringify(payload, null, 2);

  if (!IS_DOCKER && mainWindow && !mainWindow.isDestroyed()) {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Tabby Workspace Backup',
      defaultPath: path.join(DOWNLOADS_DIR, fileName),
      filters: [{ name: 'Tabby Workspace Backup (JSON)', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true };
    }
    writeFileAtomic(res.filePath, json, 0o600);
    return { ok: true, fileName: path.basename(res.filePath), filePath: res.filePath };
  }

  return { ok: true, fileName, json };
});

ipcMain.handle(
  'tabby:import-workspace-backup',
  async (event, payload?: { json?: string; mode?: 'merge' | 'replace' }) => {
    assertMainWindowSender(event);
    const mode: 'merge' | 'replace' = payload?.mode === 'replace' ? 'replace' : 'merge';
    let rawJson = typeof payload?.json === 'string' ? payload.json : '';

    if (!rawJson) {
      if (IS_DOCKER || !mainWindow || mainWindow.isDestroyed()) {
        throw new Error('Select a backup JSON file to import');
      }
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: 'Import Tabby Workspace Backup',
        defaultPath: DOWNLOADS_DIR,
        properties: ['openFile'],
        filters: [{ name: 'Tabby Workspace Backup (JSON)', extensions: ['json'] }],
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: false, canceled: true };
      }
      const stat = fs.statSync(picked.filePaths[0]);
      if (stat.size > 2 * 1024 * 1024) {
        throw new Error('Backup file exceeds 2 MB limit');
      }
      rawJson = readFileWithRetry(picked.filePaths[0]);
    }

    if (rawJson.length > 2 * 1024 * 1024) {
      throw new Error('Backup JSON exceeds 2 MB limit');
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      throw new Error('Invalid JSON backup file');
    }

    const candidate = (
      parsed && typeof parsed === 'object' && 'workspace' in parsed && parsed.workspace && typeof parsed.workspace === 'object'
        ? parsed.workspace
        : parsed
    ) as Partial<TabbyWorkspaceState>;

    if (!candidate || !Array.isArray(candidate.services) || !Array.isArray(candidate.workspaces)) {
      throw new Error('File is not a valid Tabby workspace backup');
    }

    const safeServices = candidate.services
      .slice(0, 200)
      .map((s) => sanitizeIncomingService(s))
      .filter((s): s is ServiceInstance => s !== null);
    if (safeServices.length === 0) {
      throw new Error('Backup contains no valid apps or accounts');
    }

    const safeWorkspaces = sanitizeIncomingWorkspaces(candidate.workspaces);
    const safeStacks = sanitizeIncomingStacks(candidate.stacks);
    const safeDeleted = sanitizeDeletedServiceIds(candidate.deletedServiceIds);

    const importedState: TabbyWorkspaceState = {
      version: 1,
      workspaces: safeWorkspaces.length > 0 ? safeWorkspaces : workspaceState.workspaces,
      ...(safeStacks ? { stacks: safeStacks } : {}),
      services: safeServices,
      activeWorkspaceId:
        typeof candidate.activeWorkspaceId === 'string' && candidate.activeWorkspaceId.trim()
          ? candidate.activeWorkspaceId.trim().slice(0, 64)
          : workspaceState.activeWorkspaceId,
      activeServiceId:
        candidate.activeServiceId && safeServices.some((s) => s.id === candidate.activeServiceId)
          ? candidate.activeServiceId
          : safeServices[0]?.id ?? null,
      sidebarCollapsed:
        typeof candidate.sidebarCollapsed === 'boolean' ? candidate.sidebarCollapsed : workspaceState.sidebarCollapsed,
      showTopBar: typeof candidate.showTopBar === 'boolean' ? candidate.showTopBar : workspaceState.showTopBar,
      dndEnabled: typeof candidate.dndEnabled === 'boolean' ? candidate.dndEnabled : workspaceState.dndEnabled,
      theme: candidate.theme === 'light' || candidate.theme === 'dark' ? candidate.theme : workspaceState.theme,
      // Preserve current keepSessionCookies if omitted in backup (never silently re-enable cookie promotion)
      keepSessionCookies:
        typeof candidate.keepSessionCookies === 'boolean'
          ? candidate.keepSessionCookies
          : workspaceState.keepSessionCookies,
      autoStartMailAndChats:
        typeof candidate.autoStartMailAndChats === 'boolean'
          ? candidate.autoStartMailAndChats
          : workspaceState.autoStartMailAndChats,
      autoSleepMinutes:
        typeof candidate.autoSleepMinutes === 'number' && Number.isFinite(candidate.autoSleepMinutes)
          ? Math.max(0, Math.min(1440, Math.round(candidate.autoSleepMinutes)))
          : workspaceState.autoSleepMinutes,
      clipboardAutoClearSeconds:
        typeof candidate.clipboardAutoClearSeconds === 'number' && Number.isFinite(candidate.clipboardAutoClearSeconds)
          ? Math.max(0, Math.min(600, Math.round(candidate.clipboardAutoClearSeconds)))
          : workspaceState.clipboardAutoClearSeconds,
      externalLinkMode:
        candidate.externalLinkMode === 'browser' || candidate.externalLinkMode === 'popup'
          ? candidate.externalLinkMode
          : workspaceState.externalLinkMode,
      ...(safeDeleted ? { deletedServiceIds: safeDeleted } : {}),
    };

    // Always snapshot current workspace before applying import
    try {
      const preImportPath = path.join(CONFIG_DIR, `workspace.pre-import.${Date.now()}.json`);
      writeFileAtomic(preImportPath, JSON.stringify(workspaceState, null, 2), 0o600);
    } catch {
      // non-fatal
    }

    const beforeIds = new Set(workspaceState.services.map((s) => s.id));
    const finalState = mode === 'merge' ? mergeWorkspaceStates(workspaceState, importedState) : importedState;
    const addedCount = finalState.services.filter((s) => !beforeIds.has(s.id)).length;

    applyRemoteWorkspace(finalState);
    // Persist & push imported state to Server Sync (applyRemoteWorkspace skips push)
    saveWorkspaceState(workspaceState);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:state-updated', workspaceState);
    }
    scheduleStartupBackgroundPreload(400);

    return { ok: true, state: workspaceState, addedCount, totalCount: workspaceState.services.length };
  }
);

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

    if (action === 'open-popup') {
      if (typeof payload === 'string' && isAllowedWebUrl(payload) && !(IS_DOCKER && isLoopbackUrl(payload))) {
        const isSameBoundary = isSameAppOrOrigin(payload, svc.url, svc.sessionPartition);
        openPopupWindow(
          payload,
          isSameBoundary ? svc.sessionPartition : EXTERNAL_LINKS_PARTITION,
          isSameBoundary ? svc.name : `${svc.name} (External)`,
          isSameBoundary ? svc.id : undefined
        );
        return { ok: true };
      }
      return { ok: false };
    }

    if (action === 'open-companion') {
      if (typeof payload === 'string' && isAllowedWebUrl(payload) && !(IS_DOCKER && isLoopbackUrl(payload))) {
        return { ok: openCompanionView(svc.id, payload) };
      }
      return { ok: false };
    }

    const activeComp = companionViews.get(serviceId);
    if (activeComp?.active && !activeComp.view.webContents.isDestroyed()) {
      const cwc = activeComp.view.webContents;
      switch (action) {
        case 'reload':
          cwc.reload();
          return { ok: true, state: workspaceState };
        case 'hard-reload':
          cwc.reloadIgnoringCache();
          return { ok: true, state: workspaceState };
        case 'back':
          if (cwc.navigationHistory.canGoBack()) cwc.navigationHistory.goBack();
          return { ok: true, state: workspaceState };
        case 'forward':
          if (cwc.navigationHistory.canGoForward()) cwc.navigationHistory.goForward();
          return { ok: true, state: workspaceState };
        case 'home':
          showPrimaryInboxView(serviceId);
          return { ok: true, state: workspaceState };
        case 'navigate':
          if (typeof payload === 'string' && payload.trim()) {
            const target = /^https?:\/\//i.test(payload.trim()) ? payload.trim() : `https://${payload.trim()}`;
            if (isAllowedWebUrl(target) && !(IS_DOCKER && isLoopbackUrl(target))) {
              cwc.loadURL(target).catch(() => {});
            }
          }
          return { ok: true, state: workspaceState };
        case 'devtools':
          if (cwc.isDevToolsOpened()) cwc.closeDevTools();
          else cwc.openDevTools({ mode: 'detach' });
          return { ok: true, state: workspaceState };
        default:
          break;
      }
    }

    const hadView = serviceViews.has(serviceId);
    const view = ensureServiceView(svc);
    const wc = view.webContents;
    if (!hadView && activeViewServiceId === serviceId) {
      layoutActiveView(true);
    }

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
        if (isAllowedWebUrl(svc.url) && !(IS_DOCKER && isLoopbackUrl(svc.url))) wc.loadURL(svc.url).catch(() => {});
        break;
      case 'navigate':
        if (typeof payload === 'string' && payload.trim()) {
          const target = /^https?:\/\//i.test(payload.trim()) ? payload.trim() : `https://${payload.trim()}`;
          if (isAllowedWebUrl(target) && !(IS_DOCKER && isLoopbackUrl(target))) {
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
          companionViews.get(serviceId)?.view.webContents.setZoomFactor(clamped);
          saveWorkspaceState(workspaceState);
        }
        break;
      case 'toggle-mute':
        svc.muted = !svc.muted;
        wc.setAudioMuted(svc.muted);
        companionViews.get(serviceId)?.view.webContents.setAudioMuted(svc.muted);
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
    const wasVisible = contentVisible;
    contentBounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    contentVisible = bounds.visible;
    layoutActiveView(!wasVisible && bounds.visible);
    return { ok: true };
  }
);

ipcMain.handle('tabby:get-runtime-statuses', (event) => {
  assertMainWindowSender(event);
  return Array.from(runtimeStatuses.values());
});

ipcMain.handle('tabby:get-companions', (event) => {
  assertMainWindowSender(event);
  return Array.from(companionViews.keys()).map((id) => getCompanionStatusSnapshot(id));
});

ipcMain.handle(
  'tabby:companion-open',
  (event, payload: { serviceId: string; url: string; kind?: string }) => {
    assertMainWindowSender(event);
    if (!payload || typeof payload.serviceId !== 'string' || typeof payload.url !== 'string') {
      return { ok: false };
    }
    return { ok: openCompanionView(payload.serviceId, payload.url, payload.kind) };
  }
);

ipcMain.handle('tabby:companion-show-inbox', (event, serviceId: string) => {
  assertMainWindowSender(event);
  if (typeof serviceId !== 'string') return { ok: false };
  showPrimaryInboxView(serviceId);
  return { ok: true };
});

ipcMain.handle('tabby:companion-close', (event, serviceId: string) => {
  assertMainWindowSender(event);
  if (typeof serviceId !== 'string') return { ok: false };
  destroyCompanionView(serviceId);
  return { ok: true };
});

ipcMain.handle('tabby:companion-popout', (event, serviceId: string) => {
  assertMainWindowSender(event);
  if (typeof serviceId !== 'string') return { ok: false };
  popoutCompanionView(serviceId);
  return { ok: true };
});

ipcMain.handle('tabby:companion-menu', (event, serviceId: string) => {
  assertMainWindowSender(event);
  const svc = workspaceState.services.find((s) => s.id === serviceId);
  if (!svc || !mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const comp = companionViews.get(svc.id);
  const isM365 =
    isMicrosoft365Url(svc.url) || svc.presetId === 'microsoft-365' || svc.presetId === 'microsoft-365-admin';
  const isGoogle =
    isGoogleSuiteUrl(svc.url) || isGoogleSessionPartition(svc.sessionPartition) || svc.presetId === 'google-admin';

  const items: Electron.MenuItemConstructorOptions[] = [
    { label: `${svc.name}  •  Isolated Portals`, enabled: false },
    { type: 'separator' },
  ];

  if (isM365) {
    items.push(
      {
        label: 'Microsoft 365 Admin Center',
        click: () => openCompanionView(svc.id, 'https://admin.cloud.microsoft/', 'm365-admin'),
      },
      {
        label: 'Exchange Admin Center',
        click: () => openCompanionView(svc.id, 'https://admin.exchange.microsoft.com/', 'exchange'),
      },
      {
        label: 'Microsoft Entra ID (Azure AD)',
        click: () => openCompanionView(svc.id, 'https://entra.microsoft.com/', 'entra'),
      },
      {
        label: 'Microsoft Defender (Security)',
        click: () => openCompanionView(svc.id, 'https://security.microsoft.com/', 'security'),
      },
      {
        label: 'Microsoft Purview (Compliance)',
        click: () => openCompanionView(svc.id, 'https://purview.microsoft.com/', 'purview'),
      },
      {
        label: 'Microsoft Intune',
        click: () => openCompanionView(svc.id, 'https://intune.microsoft.com/', 'intune'),
      },
      { type: 'separator' },
      {
        label: 'Microsoft Teams',
        click: () => openCompanionView(svc.id, 'https://teams.microsoft.com/', 'teams'),
      },
      {
        label: 'Microsoft 365 Apps Home',
        click: () => openCompanionView(svc.id, 'https://m365.cloud.microsoft/', 'm365-home'),
      }
    );
  } else if (isGoogle) {
    items.push(
      {
        label: 'Google Admin Console',
        click: () => openCompanionView(svc.id, 'https://admin.google.com/', 'google-admin'),
      },
      {
        label: 'Google Drive',
        click: () => openCompanionView(svc.id, 'https://drive.google.com/', 'drive'),
      },
      {
        label: 'Google Calendar',
        click: () => openCompanionView(svc.id, 'https://calendar.google.com/', 'calendar'),
      }
    );
  }

  if (comp && !comp.view.webContents.isDestroyed()) {
    items.push(
      { type: 'separator' },
      {
        label: 'Reload Active Portal',
        click: () => comp.view.webContents.reload(),
      },
      {
        label: 'Pop Out to Separate Window',
        click: () => popoutCompanionView(svc.id),
      },
      {
        label: 'Close Admin View (Free RAM)',
        click: () => destroyCompanionView(svc.id),
      }
    );
  }

  Menu.buildFromTemplate(items).popup({ window: mainWindow });
  return { ok: true };
});

ipcMain.handle('tabby:stack-context-menu', (event, stackId: string) => {
  assertMainWindowSender(event);
  if (typeof stackId !== 'string' || !mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const members = workspaceState.services
    .filter((s) => s.stackId === stackId)
    .sort((a, b) => a.order - b.order);
  const stackMeta = workspaceState.stacks?.find((st) => st.id === stackId);
  const stackName = stackMeta?.name || (stackId === 'stack-mail' ? 'Mail' : stackId.replace(/^stack-/, ''));

  const syncStateToRenderer = () => {
    saveWorkspaceState(workspaceState);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:state-updated', workspaceState);
    }
  };

  const items: Electron.MenuItemConstructorOptions[] = [
    { label: `${stackName} Stack  •  ${members.length} Isolated Accounts`, enabled: false },
    { type: 'separator' },
    {
      label: `+ Add Account to ${stackName}…`,
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tabby:open-add-to-stack', stackId);
        }
      },
    },
    ...(members.length > 0
      ? [
          {
            label: 'Jump to Account',
            submenu: members.map((m) => {
              const unread = runtimeStatuses.get(m.id)?.unreadCount || 0;
              return {
                label: `${m.badgeTag ? `[${m.badgeTag}] ` : ''}${m.name}${unread > 0 ? ` (${unread})` : ''}`,
                click: () => {
                  if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('tabby:focus-service', m.id);
                  }
                  activateService(m.id);
                },
              };
            }),
          },
        ]
      : []),
    {
      label: 'Edit / Manage Stacks…',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tabby:open-settings-tab', 'general');
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Reload Active Account in Stack',
      enabled: members.some((m) => m.id === activeViewServiceId),
      click: () => {
        const active = members.find((m) => m.id === activeViewServiceId);
        if (!active) return;
        const view = ensureServiceView(active);
        reloadServiceView(active, view.webContents, false);
      },
    },
    {
      label: 'Sleep Inactive Accounts in Stack (Free RAM)',
      enabled: members.some((m) => m.id !== activeViewServiceId && serviceViews.has(m.id)),
      click: () => {
        for (const m of members) {
          if (m.id !== activeViewServiceId) {
            destroyServiceView(m.id);
          }
        }
      },
    },
    { type: 'separator' },
    {
      label: `Ungroup "${stackName}" (Restore Separate Sidebar Icons)`,
      click: () => {
        for (const svc of workspaceState.services) {
          if (svc.stackId === stackId) {
            svc.stackId = undefined;
          }
        }
        syncStateToRenderer();
      },
    },
  ];

  Menu.buildFromTemplate(items).popup({ window: mainWindow });
  return { ok: true };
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
    companionViews.get(svc.id)?.view.webContents.setZoomFactor(clamped);
    syncStateToRenderer();
  };
  const openAccountPortalInView = (targetUrl: string, kind: string) => {
    if (activeViewServiceId !== svc.id) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tabby:focus-service', svc.id);
      }
      activateService(svc.id);
    }
    openCompanionView(svc.id, targetUrl, kind);
  };

  const sessionTag = svc.sessionPartition.startsWith('persist:group-')
    ? `Shared (${svc.sessionPartition.replace('persist:group-', '')})`
    : 'Isolated Session';
  const zoomPct = Math.round((svc.zoomFactor || 1) * 100);
  const suiteMenuItems: Electron.MenuItemConstructorOptions[] = [];

  if (isMicrosoft365Url(svc.url) || svc.presetId === 'microsoft-365' || svc.presetId === 'microsoft-365-admin') {
    suiteMenuItems.push({
      label: 'Microsoft 365 Admin & Suite (This Account)',
      submenu: [
        {
          label: 'Microsoft 365 Admin Center',
          click: () => openAccountPortalInView('https://admin.cloud.microsoft/', 'm365-admin'),
        },
        {
          label: 'Exchange Admin Center',
          click: () => openAccountPortalInView('https://admin.exchange.microsoft.com/', 'exchange'),
        },
        {
          label: 'Microsoft Entra ID (Azure AD)',
          click: () => openAccountPortalInView('https://entra.microsoft.com/', 'entra'),
        },
        {
          label: 'Microsoft Defender (Security)',
          click: () => openAccountPortalInView('https://security.microsoft.com/', 'security'),
        },
        {
          label: 'Microsoft Purview (Compliance)',
          click: () => openAccountPortalInView('https://purview.microsoft.com/', 'purview'),
        },
        {
          label: 'Microsoft Intune',
          click: () => openAccountPortalInView('https://intune.microsoft.com/', 'intune'),
        },
        { type: 'separator' },
        {
          label: 'Microsoft Teams',
          click: () => openAccountPortalInView('https://teams.microsoft.com/', 'teams'),
        },
        {
          label: 'Microsoft 365 Apps Home',
          click: () => openAccountPortalInView('https://m365.cloud.microsoft/', 'm365-home'),
        },
        { type: 'separator' },
        {
          label: 'Open M365 Admin in Separate Window',
          click: () => openPopupWindow('https://admin.cloud.microsoft/', svc.sessionPartition, svc.name),
        },
      ],
    });
  } else if (
    isGoogleSuiteUrl(svc.url) ||
    isGoogleSessionPartition(svc.sessionPartition) ||
    svc.presetId === 'google-admin'
  ) {
    suiteMenuItems.push({
      label: 'Google Admin & Suite (This Account)',
      submenu: [
        {
          label: 'Google Admin Console',
          click: () => openAccountPortalInView('https://admin.google.com/', 'google-admin'),
        },
        {
          label: 'Google Drive',
          click: () => openAccountPortalInView('https://drive.google.com/', 'drive'),
        },
        {
          label: 'Google Calendar',
          click: () => openAccountPortalInView('https://calendar.google.com/', 'calendar'),
        },
        { type: 'separator' },
        {
          label: 'Open Google Admin in Separate Window',
          click: () => openPopupWindow('https://admin.google.com/', svc.sessionPartition, svc.name),
        },
      ],
    });
  }

  const isMailLike = (s: ServiceInstance) =>
    ['gmail', 'microsoft-365', 'outlook', 'proton-mail'].includes(s.presetId);
  const unstackedMailCount = workspaceState.services.filter((s) => isMailLike(s) && !s.stackId).length;
  const availableStacks: Array<{ id: string; name: string }> = [];
  const seenStackIds = new Set<string>();
  for (const st of workspaceState.stacks || []) {
    if (!seenStackIds.has(st.id)) {
      seenStackIds.add(st.id);
      availableStacks.push({ id: st.id, name: st.badgeTag ? `[${st.badgeTag}] ${st.name}` : st.name });
    }
  }
  if (!seenStackIds.has('stack-mail')) {
    availableStacks.unshift({ id: 'stack-mail', name: 'Mail (Default Stack)' });
  }

  const stackMenuItems: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'Move to Stack',
      submenu: [
        ...availableStacks.map((st) => ({
          label: st.name,
          type: 'radio' as const,
          checked: svc.stackId === st.id,
          click: () => {
            svc.stackId = st.id;
            syncStateToRenderer();
          },
        })),
        { type: 'separator' as const },
        {
          label: 'Separate Sidebar Icon (No Stack)',
          type: 'radio' as const,
          checked: !svc.stackId,
          click: () => {
            svc.stackId = undefined;
            syncStateToRenderer();
          },
        },
        { type: 'separator' as const },
        {
          label: 'Manage / Create Stacks…',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('tabby:open-settings-tab', 'general');
            }
          },
        },
      ],
    },
  ];
  if (!svc.stackId && isMailLike(svc) && unstackedMailCount >= 2) {
    stackMenuItems.push({
      label: `Group ${unstackedMailCount} Unstacked Mailboxes into Mail Stack`,
      click: () => {
        for (const item of workspaceState.services) {
          if (isMailLike(item) && !item.stackId) item.stackId = 'stack-mail';
        }
        syncStateToRenderer();
      },
    });
  }

  const menu = Menu.buildFromTemplate([
    { label: `${svc.name}${svc.badgeTag ? ` [${svc.badgeTag}]` : ''}  •  ${sessionTag}`, enabled: false },
    { type: 'separator' },
    ...(suiteMenuItems.length > 0 ? [...suiteMenuItems, { type: 'separator' as const }] : []),
    ...stackMenuItems,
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
        const partition = svc.sessionPartition;
        cancelPendingCookieOpsForPartition(partition);
        closePopupsForPartition(partition);
        const siblingServices = workspaceState.services.filter((s) => s.sessionPartition === partition);
        for (const sib of siblingServices) {
          closeNotificationsForService(sib.id);
          destroyServiceView(sib.id);
        }
        promotedCookieKeysByPartition.delete(partition);
        try {
          const ses = session.fromPartition(partition);
          await ses.clearStorageData();
          await ses.clearCache();
          await ses.clearAuthCache();
          await ses.cookies.flushStore().catch(() => {});
        } catch {
          // ignore partial clear failures
        }
        const liveSvc = workspaceState.services.find((s) => s.id === svc.id);
        if (liveSvc && activeViewServiceId === liveSvc.id) {
          ensureServiceView(liveSvc);
          layoutActiveView(true);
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
        showPrimaryInboxView(svc.id);
        if (isAllowedWebUrl(svc.url)) getOrCreateWc().loadURL(svc.url).catch(() => {});
      },
    },
    { type: 'separator' },
    {
      label: 'Desktop Notifications',
      type: 'checkbox',
      checked: svc.notificationsEnabled !== false,
      click: () => {
        svc.notificationsEnabled = svc.notificationsEnabled === false;
        if (svc.notificationsEnabled === false) {
          closeNotificationsForService(svc.id);
        }
        syncStateToRenderer();
      },
    },
    {
      label: 'Mute Audio',
      type: 'checkbox',
      checked: svc.muted,
      click: () => {
        svc.muted = !svc.muted;
        serviceViews.get(svc.id)?.webContents.setAudioMuted(svc.muted);
        companionViews.get(svc.id)?.view.webContents.setAudioMuted(svc.muted);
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
        removeServiceById(svc.id);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tabby:state-updated', workspaceState);
        }
      },
    },
  ]);

  menu.popup({ window: mainWindow });
  return { ok: true };
});

ipcMain.handle('tabby:vault-list', async (event) => {
  assertMainWindowSender(event);
  if (IS_DOCKER) {
    const token = readInternalToken();
    try {
      const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/files`, {
        headers: token ? { 'x-tabby-internal-token': token } : {},
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) return await res.json();
    } catch {
      // fall through to direct disk read
    }
  }
  const results: Array<{ path: string; name: string; folder: string; size: number; modifiedAt: string }> = [];
  for (const sub of ['Uploads', 'Downloads']) {
    const dir = path.join(FILES_DIR, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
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
      } catch {
        // ignore transient file removal
      }
    }
  }
  return { rootDir: FILES_DIR, files: results };
});

ipcMain.handle(
  'tabby:vault-share',
  async (event, payload: { filePath: string; expiresInMinutes?: number | null; password?: string }) => {
    assertMainWindowSender(event);
    const token = readInternalToken();
    try {
      const res = await fetch(`${GATEWAY_INTERNAL_URL}/api/shares`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'x-tabby-internal-token': token } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to create share link');
      return data;
    } catch (err) {
      if (err instanceof Error && !/fetch failed|abort|ECONNREFUSED/i.test(err.message)) {
        throw err;
      }
      throw new Error('Expiring share links require a running Tabby Docker server (Gateway).');
    }
  }
);

// --- Tabby Server Workspace Sync (DPAPI-encrypted revocable token; syncs apps, URLs, icons & workspaces) ---
interface StoredSyncConfig {
  serverUrl: string;
  username: string;
  encrypted: boolean;
  tokenData: string;
  lastSyncedAt: string | null;
  lastSyncedServerUpdatedAt?: string;
}

let syncConfig: StoredSyncConfig | null = null;
let syncInProgress = false;
let pendingPushAfterSync = false;
let lastFocusPullAt = 0;
let syncLastError: string | null = null;
let syncPushTimer: ReturnType<typeof setTimeout> | null = null;
let syncPollTimer: ReturnType<typeof setInterval> | null = null;

function normalizeServerBaseUrl(raw: string, allowLanHttp = false): string {
  return normalizeSyncServerUrl(raw, allowLanHttp);
}

function encryptSyncToken(plainToken: string): { encrypted: boolean; tokenData: string } {
  if (safeStorage.isEncryptionAvailable()) {
    return {
      encrypted: true,
      tokenData: safeStorage.encryptString(plainToken).toString('base64'),
    };
  }
  // Refuse silent plaintext downgrade on desktop OSes; only headless Docker containers lack an OS keyring
  if (!IS_DOCKER) {
    throw new Error('OS credential encryption (safeStorage) is unavailable — refusing to store sync token in plaintext.');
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
        ...(typeof parsed.lastSyncedServerUpdatedAt === 'string'
          ? { lastSyncedServerUpdatedAt: parsed.lastSyncedServerUpdatedAt }
          : {}),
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
  writeFileAtomic(SYNC_CONFIG_FILE, JSON.stringify(next, null, 2), 0o600);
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
  if (!remote || !Array.isArray(remote.services) || !Array.isArray(remote.workspaces)) return;

  const prevKeepCookies = workspaceState.keepSessionCookies !== false;
  const previousServices = workspaceState.services;

  // Strictly validate & cap every synced service before loading URLs or attaching partitions
  const safeServices = remote.services
    .slice(0, 200)
    .map((s) => sanitizeIncomingService(s))
    .filter((s): s is ServiceInstance => s !== null);
  const remoteById = new Map(safeServices.map((s) => [s.id, s]));

  // Clean up views, companions, notifications & orphaned partitions for services removed or reassigned
  const removedOrChangedPartitions = new Set<string>();
  for (const prevSvc of previousServices) {
    const nextSvc = remoteById.get(prevSvc.id);
    if (!nextSvc) {
      destroyServiceView(prevSvc.id);
      closeNotificationsForService(prevSvc.id);
      runtimeStatuses.delete(prevSvc.id);
      removedOrChangedPartitions.add(prevSvc.sessionPartition);
    } else if (prevSvc.sessionPartition !== nextSvc.sessionPartition) {
      destroyServiceView(prevSvc.id);
      closeNotificationsForService(prevSvc.id);
      removedOrChangedPartitions.add(prevSvc.sessionPartition);
    } else {
      if (nextSvc.notificationsEnabled === false) {
        closeNotificationsForService(prevSvc.id);
      }
      const view = serviceViews.get(prevSvc.id);
      if (view) {
        view.webContents.setAudioMuted(nextSvc.muted);
        view.webContents.setZoomFactor(nextSvc.zoomFactor || 1);
        const comp = companionViews.get(prevSvc.id);
        if (comp && !comp.view.webContents.isDestroyed()) {
          comp.view.webContents.setAudioMuted(nextSvc.muted);
          comp.view.webContents.setZoomFactor(nextSvc.zoomFactor || 1);
        }
        if (prevSvc.url !== nextSvc.url && isAllowedWebUrl(nextSvc.url)) {
          view.webContents.loadURL(nextSvc.url).catch(() => {});
        }
      }
    }
  }

  // Keep the user's currently focused tab if it still exists
  const keepActiveId =
    activeViewServiceId && remoteById.has(activeViewServiceId)
      ? activeViewServiceId
      : remote.activeServiceId && remoteById.has(remote.activeServiceId)
        ? remote.activeServiceId
        : safeServices[0]?.id ?? null;

  const safeWorkspaces = sanitizeIncomingWorkspaces(remote.workspaces);
  const safeStacks = sanitizeIncomingStacks(remote.stacks);
  const safeDeleted = sanitizeDeletedServiceIds(remote.deletedServiceIds);
  const merged: TabbyWorkspaceState = {
    version: 1,
    workspaces: safeWorkspaces.length > 0 ? safeWorkspaces : workspaceState.workspaces,
    ...(safeStacks ? { stacks: safeStacks } : {}),
    services: safeServices,
    activeWorkspaceId:
      typeof remote.activeWorkspaceId === 'string' && remote.activeWorkspaceId.trim()
        ? remote.activeWorkspaceId.trim().slice(0, 64)
        : workspaceState.activeWorkspaceId,
    activeServiceId: keepActiveId,
    sidebarCollapsed: workspaceState.sidebarCollapsed,
    showTopBar: workspaceState.showTopBar,
    dndEnabled: typeof remote.dndEnabled === 'boolean' ? remote.dndEnabled : workspaceState.dndEnabled,
    theme: remote.theme === 'light' || remote.theme === 'dark' ? remote.theme : workspaceState.theme,
    keepSessionCookies:
      typeof remote.keepSessionCookies === 'boolean' ? remote.keepSessionCookies : workspaceState.keepSessionCookies,
    autoStartMailAndChats:
      typeof remote.autoStartMailAndChats === 'boolean'
        ? remote.autoStartMailAndChats
        : workspaceState.autoStartMailAndChats,
    autoSleepMinutes:
      typeof remote.autoSleepMinutes === 'number' && Number.isFinite(remote.autoSleepMinutes)
        ? Math.max(0, Math.min(1440, Math.round(remote.autoSleepMinutes)))
        : workspaceState.autoSleepMinutes,
    clipboardAutoClearSeconds:
      typeof remote.clipboardAutoClearSeconds === 'number' && Number.isFinite(remote.clipboardAutoClearSeconds)
        ? Math.max(0, Math.min(600, Math.round(remote.clipboardAutoClearSeconds)))
        : workspaceState.clipboardAutoClearSeconds,
    externalLinkMode:
      remote.externalLinkMode === 'browser' || remote.externalLinkMode === 'popup'
        ? remote.externalLinkMode
        : workspaceState.externalLinkMode,
    startOnLogin: workspaceState.startOnLogin,
    ...(typeof remote.updatedAt === 'string' ? { updatedAt: remote.updatedAt } : {}),
    ...(safeDeleted ? { deletedServiceIds: safeDeleted } : {}),
  };

  saveWorkspaceState(merged, { skipSyncPush: true });

  for (const part of removedOrChangedPartitions) {
    cleanupOrphanedPartitionIfUnused(part);
  }
  if (prevKeepCookies && workspaceState.keepSessionCookies === false) {
    void demotePromotedSessionCookies();
  }

  // Ensure the active service view exists (covers both tab change and same-tab partition recreation)
  if (keepActiveId && (keepActiveId !== activeViewServiceId || !serviceViews.has(keepActiveId))) {
    activeViewServiceId = keepActiveId;
    const svc = merged.services.find((s) => s.id === keepActiveId);
    if (svc) ensureServiceView(svc);
    layoutActiveView(false);
  } else if (!keepActiveId && activeViewServiceId !== null) {
    activeViewServiceId = null;
    layoutActiveView(false);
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
  if (res.status >= 300 && res.status < 400) {
    throw new Error('Server Sync blocked an unexpected HTTP redirect — verify your HTTPS server URL.');
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    throw new Error(
      'Server returned a web page instead of the Tabby API. If Pangolin SSO sits in front, allow /api/workspace through or use your HTTPS Tabby URL.'
    );
  }
  const buf = await readResponseBufferLimited(res, 5 * 1024 * 1024);
  if (!buf) {
    throw new Error('Sync response exceeded 5 MB safety limit.');
  }
  return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
}

async function pushWorkspaceToServer(throwOnError = false, isConflictRetry = false): Promise<void> {
  if (IS_DOCKER || !syncConfig) return;
  if (workspaceRecoveryBlockedSync) {
    if (throwOnError) {
      throw new Error('Auto-push paused after workspace recovery — pull from server or make an edit first.');
    }
    return;
  }
  if (syncInProgress) {
    pendingPushAfterSync = true;
    if (throwOnError) {
      throw new Error('Sync already in progress — please try again in a moment.');
    }
    return;
  }
  const activeConfig = syncConfig;
  const token = decryptSyncToken(activeConfig);
  if (!token) return;

  syncInProgress = true;
  pendingPushAfterSync = false;
  emitSyncStatus();
  let retryingConflict = false;
  try {
    const res = await fetch(`${activeConfig.serverUrl}/api/workspace`, {
      method: 'PUT',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        workspace: workspaceState,
        ...(lastSyncedServerUpdatedAt ? { baseUpdatedAt: lastSyncedServerUpdatedAt } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (syncConfig !== activeConfig) return; // User disconnected while request was in flight
    if (res.status === 401) {
      syncLastError = 'Sync session expired or password changed — please reconnect in Server Sync.';
      persistSyncConfig(null);
      if (throwOnError) throw new Error(syncLastError);
      return;
    }
    const data = await parseSyncJsonResponse(res);
    if (res.status === 409 && !isConflictRetry && data.workspace && typeof data.workspace === 'object') {
      const serverWs = data.workspace as TabbyWorkspaceState;
      const merged = mergeWorkspaceStates(workspaceState, serverWs);
      lastSyncedServerUpdatedAt =
        typeof data.updatedAt === 'string'
          ? data.updatedAt
          : typeof serverWs.updatedAt === 'string'
            ? serverWs.updatedAt
            : '';
      applyRemoteWorkspace(merged);
      hasUnpushedWorkspaceChanges = true;
      retryingConflict = true;
      syncInProgress = false;
      await pushWorkspaceToServer(throwOnError, true);
      return;
    }
    if (!res.ok) {
      throw new Error(String(data.error || `Server error (${res.status})`));
    }
    const serverUpdatedAt = typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString();
    workspaceState.updatedAt = serverUpdatedAt;
    lastWrittenWorkspaceUpdatedAt = serverUpdatedAt;
    lastSyncedServerUpdatedAt = serverUpdatedAt;
    hasUnpushedWorkspaceChanges = false;
    writeWorkspaceFile(workspaceState);
    syncLastError = null;
    if (syncConfig === activeConfig) {
      persistSyncConfig({
        ...activeConfig,
        lastSyncedAt: serverUpdatedAt,
        lastSyncedServerUpdatedAt: serverUpdatedAt,
      });
    }
  } catch (err) {
    if (syncConfig === activeConfig) {
      syncLastError = err instanceof Error ? err.message : 'Failed to push workspace to server';
    }
    if (throwOnError) throw err;
  } finally {
    if (!retryingConflict) {
      syncInProgress = false;
      emitSyncStatus();
      if (pendingPushAfterSync && syncConfig) {
        pendingPushAfterSync = false;
        void pushWorkspaceToServer(false);
      }
    }
  }
}

async function pullWorkspaceFromServer(forceApply = false, throwOnError = false): Promise<void> {
  if (IS_DOCKER || !syncConfig) return;
  if (syncInProgress) {
    if (throwOnError) {
      throw new Error('Sync already in progress — please try again in a moment.');
    }
    return;
  }
  const activeConfig = syncConfig;
  const token = decryptSyncToken(activeConfig);
  if (!token) return;

  syncInProgress = true;
  emitSyncStatus();
  try {
    const res = await fetch(`${activeConfig.serverUrl}/api/workspace`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (syncConfig !== activeConfig) return; // User disconnected while request was in flight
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
    if (remote?.updatedAt) {
      lastSyncedServerUpdatedAt = remote.updatedAt;
    }
    const remoteTs = remote?.updatedAt ? Date.parse(remote.updatedAt) : 0;
    const localTs = workspaceState.updatedAt ? Date.parse(workspaceState.updatedAt) : 0;

    if (remote && (forceApply || remoteTs > localTs)) {
      if (!forceApply && (hasUnpushedWorkspaceChanges || syncPushTimer !== null)) {
        // Merge non-destructively instead of overwriting unpushed local edits
        const merged = mergeWorkspaceStates(workspaceState, remote);
        applyRemoteWorkspace(merged);
        hasUnpushedWorkspaceChanges = true;
        pendingPushAfterSync = true;
      } else {
        applyRemoteWorkspace(remote);
        hasUnpushedWorkspaceChanges = false;
        workspaceRecoveryBlockedSync = false;
      }
      scheduleStartupBackgroundPreload(600);
    }
    syncLastError = null;
    if (syncConfig === activeConfig) {
      persistSyncConfig({
        ...activeConfig,
        lastSyncedAt: new Date().toISOString(),
        ...(lastSyncedServerUpdatedAt ? { lastSyncedServerUpdatedAt } : {}),
      });
    }
  } catch (err) {
    if (syncConfig === activeConfig) {
      syncLastError = err instanceof Error ? err.message : 'Failed to pull workspace from server';
    }
    if (throwOnError) throw err;
  } finally {
    syncInProgress = false;
    emitSyncStatus();
    if (pendingPushAfterSync && syncConfig) {
      pendingPushAfterSync = false;
      void pushWorkspaceToServer(false);
    }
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
  async (event, payload: { serverUrl: string; username: string; password: string; allowLanHttp?: boolean }) => {
    assertMainWindowSender(event);
    const serverUrl = normalizeServerBaseUrl(payload.serverUrl, Boolean(payload.allowLanHttp));

    syncInProgress = true;
    syncLastError = null;
    emitSyncStatus();

    try {
      const res = await fetch(`${serverUrl}/api/workspace/pair`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: payload.username,
          password: payload.password,
          deviceName: os.hostname() || 'Windows Desktop',
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await parseSyncJsonResponse(res);
      if (!res.ok || !data.token) {
        throw new Error(String(data.error || `Sign-in failed (${res.status})`));
      }

      // Always snapshot local workspace before initial sync merge so nothing can ever be lost
      try {
        const preSyncPath = path.join(CONFIG_DIR, `workspace.pre-sync.${Date.now()}.json`);
        writeFileAtomic(preSyncPath, JSON.stringify(workspaceState, null, 2), 0o600);
      } catch {
        // non-fatal
      }

      const remote = data.workspace as TabbyWorkspaceState | null;
      if (remote?.updatedAt) {
        lastSyncedServerUpdatedAt = remote.updatedAt;
      }

      const enc = encryptSyncToken(String(data.token));
      persistSyncConfig({
        serverUrl,
        username: String(data.username || payload.username),
        encrypted: enc.encrypted,
        tokenData: enc.tokenData,
        lastSyncedAt: new Date().toISOString(),
        ...(lastSyncedServerUpdatedAt ? { lastSyncedServerUpdatedAt } : {}),
      });

      if (remote && Array.isArray(remote.services) && remote.services.length > 0) {
        if (workspaceState.services.length > 0 && !workspaceRecoveryBlockedSync) {
          // Non-destructive union merge: preserves locally added accounts/stacks AND pulls remote accounts
          const merged = mergeWorkspaceStates(workspaceState, remote);
          applyRemoteWorkspace(merged);
          hasUnpushedWorkspaceChanges = true;
          syncInProgress = false;
          await pushWorkspaceToServer(true);
        } else {
          applyRemoteWorkspace(remote);
          hasUnpushedWorkspaceChanges = false;
          workspaceRecoveryBlockedSync = false;
        }
      } else {
        // Server has no workspace yet — push this PC's workspace up immediately
        syncInProgress = false;
        await pushWorkspaceToServer(true);
      }
      scheduleStartupBackgroundPreload(600);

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
  const oldConfig = syncConfig;
  pendingPushAfterSync = false;
  if (syncPushTimer) {
    clearTimeout(syncPushTimer);
    syncPushTimer = null;
  }

  let serverRevoked = true;
  let warning: string | undefined;
  if (oldConfig) {
    const token = decryptSyncToken(oldConfig);
    if (token) {
      try {
        const res = await fetch(`${oldConfig.serverUrl}/api/workspace/unpair`, {
          method: 'POST',
          redirect: 'manual',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          serverRevoked = false;
          warning = `Disconnected locally, but server token revocation returned HTTP ${res.status}. Revoke the device token from your Tabby server settings.`;
        }
      } catch {
        serverRevoked = false;
        warning = 'Disconnected locally, but could not reach server to revoke token. Revoke the device token from your Tabby server settings.';
      }
    }
  }

  syncLastError = warning ?? null;
  lastSyncedServerUpdatedAt = '';
  persistSyncConfig(null);
  emitSyncStatus();
  return { ok: true, serverRevoked, ...(warning ? { warning } : {}), status: getSyncStatusSnapshot() };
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
    // Always fetch preview icons through the uncredentialed ephemeral session with redirect/SSRF checks
    const iconDataUrl = await resolveBestSiteIconDataUrl(normalized, [], true);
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

function trimAllRendererMemory(includeActive = false): number {
  let trimmed = 0;
  for (const [id, view] of serviceViews.entries()) {
    if (!includeActive && id === activeViewServiceId && mainWindow?.isVisible() && !mainWindow.isMinimized()) {
      continue;
    }
    if (!view.webContents.isDestroyed()) {
      try {
        view.webContents.send('tabby:trim-memory');
        trimmed += 1;
      } catch {
        // ignore
      }
    }
  }
  for (const [id, entry] of companionViews.entries()) {
    const isActiveCompanion =
      id === activeViewServiceId && entry.active && mainWindow?.isVisible() && !mainWindow.isMinimized();
    if (!includeActive && isActiveCompanion) continue;
    if (!entry.view.webContents.isDestroyed()) {
      try {
        entry.view.webContents.send('tabby:trim-memory');
        trimmed += 1;
      } catch {
        // ignore
      }
    }
  }
  if (badgeOverlayCache.size > 16) {
    badgeOverlayCache.clear();
  }
  return trimmed;
}

ipcMain.handle('tabby:sleep-inactive-tabs', (event) => {
  assertMainWindowSender(event);
  let slept = 0;
  for (const id of Array.from(serviceViews.keys())) {
    if (id !== activeViewServiceId) {
      destroyServiceView(id);
      slept += 1;
    }
  }
  for (const [id, entry] of Array.from(companionViews.entries())) {
    if (id !== activeViewServiceId || !entry.active) {
      destroyCompanionView(id);
      slept += 1;
    }
  }
  return { ok: true, slept };
});

ipcMain.handle('tabby:trim-memory', (event) => {
  assertMainWindowSender(event);
  const trimmed = trimAllRendererMemory(false);
  return { ok: true, trimmed };
});

ipcMain.handle('tabby:test-notification', (event) => {
  assertMainWindowSender(event);
  const sampleCode = String(crypto.randomInt(100000, 999999));
  const supported = Notification.isSupported();
  const activeSvc = workspaceState.services.find((s) => s.id === activeViewServiceId) ?? workspaceState.services[0];
  const label = activeSvc ? formatServiceAccountPrefix(activeSvc) : 'Tabby Mail';

  if (!IS_DOCKER) {
    clipboard.writeText(sampleCode);
    scheduleVaultClipboardClearForText(sampleCode);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('tabby:otp-detected', {
        code: sampleCode,
        serviceId: activeSvc?.id || '',
        accountLabel: `${label} (Test)`,
        preview: `Verification code ${sampleCode} copied to clipboard`,
      });
    }
    if (supported) {
      const testNotif = new Notification({
        title: `${label} · Code Copied: ${sampleCode}`,
        body: `Windows notifications & 2FA auto-copy are working! Click to re-copy ${sampleCode}.`,
        icon: getNotificationIcon(),
        silent: false,
      });
      testNotif.on('click', () => {
        clipboard.writeText(sampleCode);
        scheduleVaultClipboardClearForText(sampleCode);
        showAndFocusWindow();
      });
      testNotif.show();
    }
  }
  return { ok: true, supported, code: sampleCode };
});

ipcMain.handle('tabby:get-memory-stats', (event): TabbyMemorySnapshot => {
  assertMainWindowSender(event);
  const metrics = app.getAppMetrics();
  const memMbByPid = new Map<number, number>();
  let totalKb = 0;
  for (const m of metrics) {
    const kb = Math.max(0, Number(m.memory?.workingSetSize) || 0);
    totalKb += kb;
    memMbByPid.set(m.pid, Math.round(kb / 1024));
  }

  const services: ServiceMemoryUsage[] = workspaceState.services
    .map((svc) => {
      const view = serviceViews.get(svc.id);
      const comp = companionViews.get(svc.id);
      const loaded = Boolean(view && !view.webContents.isDestroyed());
      const hasCompanion = Boolean(comp && !comp.view.webContents.isDestroyed());
      let memoryMb = 0;
      let companionMemoryMb = 0;
      if (loaded && view) {
        try {
          const pid = view.webContents.getOSProcessId();
          memoryMb = memMbByPid.get(pid) ?? 0;
        } catch {
          memoryMb = 0;
        }
      }
      if (hasCompanion && comp) {
        try {
          const cpid = comp.view.webContents.getOSProcessId();
          companionMemoryMb = memMbByPid.get(cpid) ?? 0;
        } catch {
          companionMemoryMb = 0;
        }
      }
      return {
        serviceId: svc.id,
        name: svc.name,
        ...(svc.stackId ? { stackId: svc.stackId } : {}),
        loaded,
        active: svc.id === activeViewServiceId,
        memoryMb,
        companionMemoryMb,
        hasCompanion,
        protectedFromSleep: isProtectedFromAutoSleep(svc, workspaceState.stacks),
      };
    })
    .filter((item) => item.loaded || item.hasCompanion)
    .sort((a, b) => (b.memoryMb + b.companionMemoryMb) - (a.memoryMb + a.companionMemoryMb));

  return {
    totalMemoryMb: Math.round(totalKb / 1024),
    processCount: metrics.length,
    loadedTabCount: serviceViews.size,
    loadedCompanionCount: companionViews.size,
    services,
  };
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
    // Fallback watcher alongside SSE workspace-updated so pushes from Windows Tabby.exe appear live in Unraid
    fs.watchFile(WORKSPACE_FILE, { interval: 2000 }, () => {
      try {
        const parsed = parseWorkspaceFileSafe(WORKSPACE_FILE);
        if (parsed && parsed.updatedAt && parsed.updatedAt !== lastWrittenWorkspaceUpdatedAt) {
          applyRemoteWorkspace(parsed);
        }
      } catch {
        // ignore transient read during rename
      }
    });
    return;
  }

  syncConfig = loadSyncConfig();
  if (syncConfig?.lastSyncedServerUpdatedAt) {
    lastSyncedServerUpdatedAt = syncConfig.lastSyncedServerUpdatedAt;
  }
  emitSyncStatus();
  if (syncConfig) {
    void pullWorkspaceFromServer(false, false);
  }
  syncPollTimer = setInterval(() => {
    if (syncConfig) void pullWorkspaceFromServer(false, false);
  }, 45_000);
  mainWindow?.on('focus', () => {
    if (!syncConfig) return;
    const now = Date.now();
    if (now - lastFocusPullAt < 15_000) return;
    lastFocusPullAt = now;
    void pullWorkspaceFromServer(false, false);
  });
}

// ─── Built-in SHA-512 Verified Auto-Updater (GitHub Releases) ────────────────
const IS_PORTABLE = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);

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
let updateOpInFlight = false;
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

async function fetchVerifiedUpdateManifest(): Promise<{ notFound: true } | { notFound: false; manifest: ParsedUpdateManifest }> {
  const { res, finalUrl } = await fetchTrustedGitHubUrl(LATEST_YML_URL, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      'User-Agent': `Tabby-Desktop/${app.getVersion()}`,
      'Cache-Control': 'no-cache',
    },
  });

  if (res.status === 404) {
    return { notFound: true };
  }
  if (!res.ok) {
    throw new Error(`Update server responded with HTTP ${res.status}`);
  }
  if (!isTrustedGitHubHttpsUrl(finalUrl)) {
    throw new Error('Blocked update manifest from untrusted host');
  }

  const yamlText = await readResponseTextPrefix(res, 64 * 1024);
  const manifest = parseLatestYml(yamlText);
  if (!manifest) {
    throw new Error('Invalid update manifest (missing version, installer filename, or SHA-512)');
  }
  return { notFound: false, manifest };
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
  if (updateOpInFlight) {
    return { ...updateStatus };
  }

  updateOpInFlight = true;
  if (!silent) {
    setUpdateStatus({ status: 'checking', error: null, progress: 0 });
  }

  try {
    const result = await fetchVerifiedUpdateManifest();
    if (result.notFound) {
      pendingUpdateMeta = null;
      if (silent) {
        return setUpdateStatus({ status: 'idle', error: null });
      }
      return setUpdateStatus({
        status: 'error',
        error: 'No public update manifest found yet. Make sure the GitHub repo is Public and a v* release is published.',
      });
    }

    const { manifest } = result;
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
    updateOpInFlight = false;
  }
}

async function hashFileSha512(filePath: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest()));
    stream.on('error', reject);
  });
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
  if (updateOpInFlight) return { ok: false };

  updateOpInFlight = true;
  let destPath = '';

  try {
    setUpdateStatus({ status: 'checking', progress: 0, error: null });
    // Always re-fetch and re-verify LATEST_YML_URL immediately before downloading to avoid stale/TOCTOU manifest state
    const manifestResult = await fetchVerifiedUpdateManifest();
    if (manifestResult.notFound) {
      pendingUpdateMeta = null;
      throw new Error('No public update manifest found yet.');
    }
    const meta = manifestResult.manifest;
    const current = app.getVersion();
    const tagReleaseUrl = `${GITHUB_RELEASES_BASE}/tag/v${encodeURIComponent(meta.version)}`;
    if (!isNewerSemver(meta.version, current)) {
      pendingUpdateMeta = null;
      setUpdateStatus({
        currentVersion: current,
        latestVersion: meta.version,
        status: 'up-to-date',
        progress: 0,
        releaseUrl: tagReleaseUrl,
        error: null,
      });
      return { ok: false };
    }
    pendingUpdateMeta = meta;

    const updatesDir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
    destPath = path.join(
      updatesDir,
      `tabby-update-${meta.version.replace(/[^0-9A-Za-z._-]/g, '_')}-${crypto.randomBytes(6).toString('hex')}.exe`
    );

    setUpdateStatus({
      currentVersion: current,
      latestVersion: meta.version,
      releaseUrl: tagReleaseUrl,
      status: 'downloading',
      progress: 0,
      error: null,
    });

    const { res, finalUrl } = await fetchTrustedGitHubUrl(meta.downloadUrl, {
      signal: AbortSignal.timeout(10 * 60 * 1000),
      headers: { 'User-Agent': `Tabby-Desktop/${app.getVersion()}` },
    });

    if (!res.ok || !res.body) {
      throw new Error(`Failed to download update (HTTP ${res.status})`);
    }
    if (!isTrustedGitHubHttpsUrl(finalUrl)) {
      throw new Error('Blocked update binary from untrusted host');
    }

    const totalBytes = Number(res.headers.get('content-length') || 0);
    if (totalBytes > MAX_UPDATE_BYTES) {
      throw new Error('Update binary exceeds maximum allowed size');
    }

    const hash = crypto.createHash('sha512');
    const outStream = fs.createWriteStream(destPath, { flags: 'wx', mode: 0o700 });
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
            const onDrain = () => {
              outStream.off('error', onError);
              resolve();
            };
            const onError = (streamErr: Error) => {
              outStream.off('drain', onDrain);
              reject(streamErr);
            };
            outStream.once('drain', onDrain);
            outStream.once('error', onError);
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
        const onError = (streamErr: Error) => reject(streamErr);
        outStream.once('error', onError);
        outStream.end(() => {
          outStream.off('error', onError);
          resolve();
        });
      });
    } catch (streamErr) {
      outStream.destroy();
      throw streamErr;
    }

    const actualDigest = hash.digest();
    if (!verifySha512Digest(actualDigest, meta.sha512)) {
      throw new Error('SHA-512 integrity check failed — download was discarded for your security.');
    }

    setUpdateStatus({ status: 'installing', progress: 100, error: null });

    // Flush workspace, pending sync, & SQLite cookies BEFORE launching the installer
    flushDeferredWorkspaceSave();
    saveWindowStateSync();
    await Promise.allSettled([
      clearVaultClipboardIfUnchanged(),
      flushAllSessionStores(3000, true),
      syncConfig && hasUnpushedWorkspaceChanges
        ? Promise.race([pushWorkspaceToServer(false), new Promise<void>((r) => setTimeout(r, 1500))])
        : Promise.resolve(),
    ]);

    // Re-verify file type & SHA-512 immediately before exec to eliminate TOCTOU window
    const stat = fs.lstatSync(destPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Update installer file failed safety check');
    }
    const recheckDigest = await hashFileSha512(destPath);
    if (!verifySha512Digest(recheckDigest, meta.sha512)) {
      throw new Error('SHA-512 re-verification failed before launch — update aborted.');
    }

    const installer = spawn(destPath, ['--updated'], {
      detached: true,
      stdio: 'ignore',
      shell: false,
    });
    installer.unref();

    // Mark flushed only after installer spawned successfully, then quit immediately
    hasFlushedOnQuit = true;
    isQuitting = true;
    app.quit();

    return { ok: true };
  } catch (err) {
    if (destPath) {
      try {
        fs.rmSync(destPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    setUpdateStatus({
      status: 'error',
      progress: 0,
      error: err instanceof Error ? err.message : 'Update download failed',
    });
    return { ok: false };
  } finally {
    updateOpInFlight = false;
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
  if (
    isTrustedGitHubHttpsUrl(target) &&
    (target === GITHUB_RELEASES_BASE || target.startsWith(`${GITHUB_RELEASES_BASE}/`))
  ) {
    await shell.openExternal(target);
    return { ok: true };
  }
  await shell.openExternal(RELEASES_PAGE_URL);
  return { ok: true };
});

// Self-signed TLS certificates on private LAN services require one-time TOFU confirmation per host:port -> fingerprint,
// and are strictly disallowed for password vaults and Docker loopback targets.
app.on('certificate-error', (event, wc, url, error, cert, callback) => {
  if (!isPrivateLanHost(url) || (IS_DOCKER && isLoopbackUrl(url))) {
    callback(false);
    return;
  }

  let hostPort = '';
  let hostname = '';
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname.toLowerCase();
    hostPort = `${hostname}:${parsed.port || '443'}`;
  } catch {
    callback(false);
    return;
  }

  const wcId = wc?.id;
  const svcId =
    wcId !== undefined
      ? webContentsToServiceId.get(wcId) ??
        companionWebContentsToServiceId.get(wcId) ??
        popupWebContentsToServiceId.get(wcId)
      : undefined;
  const svc = svcId ? workspaceState.services.find((s) => s.id === svcId) : undefined;
  const partition = svc?.sessionPartition ?? (wcId !== undefined ? popupWebContentsToPartition.get(wcId) : '') ?? '';
  if (isVaultService(svc) || isVaultPartitionOrDomain(partition, workspaceState.services, hostname)) {
    callback(false);
    return;
  }

  const fingerprint = cert?.fingerprint || '';
  if (!fingerprint) {
    callback(false);
    return;
  }

  if (tofuApprovedCerts.get(hostPort) === fingerprint) {
    event.preventDefault();
    callback(true);
    return;
  }

  event.preventDefault();
  const promptKey = `${hostPort}|${fingerprint}`;
  let pending = tofuPromptInFlight.get(promptKey);
  if (!pending) {
    pending = (async () => {
      try {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        const res = await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          buttons: ['Block Connection', 'Trust for This Session'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          title: 'Untrusted Private LAN Certificate',
          message: `Accept self-signed certificate for ${hostPort}?`,
          detail: `Error: ${error}\nSubject: ${cert.subjectName || 'unknown'}\nIssuer: ${cert.issuerName || 'unknown'}\nFingerprint: ${fingerprint}\n\nOnly trust this if it is your own LAN server (e.g. Home Assistant, Unraid, Proxmox).`,
        });
        if (res.response === 1) {
          tofuApprovedCerts.set(hostPort, fingerprint);
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        tofuPromptInFlight.delete(promptKey);
      }
    })();
    tofuPromptInFlight.set(promptKey, pending);
  }
  void pending.then((trusted) => callback(trusted));
});

app.on('second-instance', () => {
  showAndFocusWindow();
});

let hasFlushedOnQuit = false;
let sessionFlushTimer: NodeJS.Timeout | null = null;
let autoSleepTimer: NodeJS.Timeout | null = null;

// Ensure Docker `docker stop` (SIGTERM) or Ctrl+C (SIGINT) runs graceful cookie & workspace flushing
const handleShutdownSignal = () => {
  if (isQuitting) return;
  isQuitting = true;
  app.quit();
};
process.on('SIGTERM', handleShutdownSignal);
process.on('SIGINT', handleShutdownSignal);

app.on('before-quit', (event) => {
  isQuitting = true;
  const hadPendingSync = Boolean(syncPushTimer) || hasUnpushedWorkspaceChanges;
  if (syncPollTimer) clearInterval(syncPollTimer);
  if (syncPushTimer) {
    clearTimeout(syncPushTimer);
    syncPushTimer = null;
  }
  if (startupPreloadTimer) {
    clearTimeout(startupPreloadTimer);
    startupPreloadTimer = null;
  }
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
  if (IS_DOCKER) {
    fs.unwatchFile(WORKSPACE_FILE);
    stopCoreEventsBridge();
  }

  flushDeferredWorkspaceSave();
  saveWindowStateSync();

  const shouldPushSync = !IS_DOCKER && Boolean(syncConfig) && hadPendingSync && !workspaceRecoveryBlockedSync;
  if (!hasFlushedOnQuit && (configuredPartitions.size > 0 || vaultClipboardHash || shouldPushSync)) {
    event.preventDefault();
    hasFlushedOnQuit = true;
    void Promise.allSettled([
      clearVaultClipboardIfUnchanged(),
      flushAllSessionStores(5000, true),
      shouldPushSync
        ? Promise.race([pushWorkspaceToServer(false), new Promise<void>((r) => setTimeout(r, 1500))])
        : Promise.resolve(),
    ]).finally(() => {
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
  if (IS_DOCKER) {
    startCoreEventsBridge();
  }

  // Refresh Windows/macOS login item registration on launch when Start on Login is enabled
  if (!IS_DOCKER && workspaceState.startOnLogin && (process.platform === 'win32' || process.platform === 'darwin')) {
    try {
      app.setLoginItemSettings({ openAtLogin: true });
    } catch {
      // ignore if OS restricts login item registration
    }
  }

  // Periodically flush SQLite cookie & storage buffers every 60s so crashes or sudden reboots never lose logins
  sessionFlushTimer = setInterval(() => {
    void flushAllSessionStores(2500, false);
  }, 60 * 1000);

  // Periodically hibernate idle non-chat/non-mail tabs to keep memory footprint lean
  autoSleepTimer = setInterval(() => {
    runIdleTabAutoSleep();
  }, 2 * 60 * 1000);

  if (!IS_DOCKER) {
    powerMonitor.on('shutdown', () => {
      isQuitting = true;
      flushDeferredWorkspaceSave();
      saveWindowStateSync();
      void flushAllSessionStores(2500, true);
    });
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
