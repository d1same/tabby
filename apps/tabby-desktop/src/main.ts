import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  shell,
} from 'electron';

interface DesktopConfig {
  remoteUrl: string;
  lanUrl: string;
  minimizeToTray: boolean;
  startOnLogin: boolean;
  hotkey: string;
}

const DEFAULT_CONFIG: DesktopConfig = {
  remoteUrl: '',
  lanUrl: '',
  minimizeToTray: true,
  startOnLogin: false,
  hotkey: 'Alt+Shift+T',
};

const CONFIG_PATH = path.join(app.getPath('userData'), 'desktop-config.json');
const SETUP_HTML_PATH = path.join(__dirname, 'connect.html');
const SETUP_HTML_URL = pathToFileURL(SETUP_HTML_PATH).href;

let config: DesktopConfig = loadConfig();
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let isOpeningSetup = false;

const permissionGrantCache = new Map<string, boolean>();
const permissionPromptInFlight = new Map<string, Promise<boolean>>();
const externalOpenTimestamps: number[] = [];

function checkExternalOpenRateLimit(): boolean {
  const now = Date.now();
  while (externalOpenTimestamps.length > 0 && now - externalOpenTimestamps[0] >= 10_000) {
    externalOpenTimestamps.shift();
  }
  if (externalOpenTimestamps.length >= 5) return false;
  externalOpenTimestamps.push(now);
  return true;
}

function loadConfig(): DesktopConfig {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
    }
  } catch {
    // fallback to defaults
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(next: DesktopConfig): void {
  config = next;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = `${CONFIG_PATH}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

function applyLoginItemSetting(openAtLogin: boolean): void {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  try {
    app.setLoginItemSettings({ openAtLogin });
  } catch {
    // ignore unsupported desktop environments
  }
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function isLoopbackHost(rawUrl: string): boolean {
  try {
    const rawHost = new URL(rawUrl).hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

function isPrivateLanHost(rawUrl: string): boolean {
  try {
    const rawHost = new URL(rawUrl).hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (isLoopbackHost(rawUrl) || host.endsWith('.local') || host.endsWith('.lan')) return true;
    if (host.includes(':')) {
      return /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host);
    }
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!m) return false;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = octets;
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  } catch {
    return false;
  }
}

function getConfiguredOrigins(cfg: DesktopConfig = config): string[] {
  const origins: string[] = [];
  for (const configured of [cfg.remoteUrl, cfg.lanUrl]) {
    if (!configured) continue;
    try {
      const origin = new URL(configured).origin;
      if (!origins.includes(origin)) origins.push(origin);
    } catch {
      // ignore invalid configured URL
    }
  }
  return origins;
}

function isConfiguredOrigin(rawUrl: string): boolean {
  if (!rawUrl) return false;
  let candidateOrigin: string;
  try {
    candidateOrigin = new URL(rawUrl).origin;
  } catch {
    return false;
  }
  return getConfiguredOrigins(config).includes(candidateOrigin);
}

async function isReachable(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
  if (!baseUrl) return false;
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(baseUrl).origin;
  } catch {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: controller.signal,
      redirect: 'manual',
      headers: { Accept: 'application/json' },
    });
    if (res.status >= 300 && res.status < 400) {
      return false;
    }
    if (res.url) {
      try {
        if (new URL(res.url).origin !== expectedOrigin) return false;
      } catch {
        return false;
      }
    }
    if (res.status === 401) return true;
    if (!res.ok) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('application/json')) return false;
    const data = (await res.json().catch(() => null)) as { ok?: unknown } | null;
    return Boolean(data && data.ok === true);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBestUrl(cfg: DesktopConfig): Promise<string | null> {
  // Never silently downgrade an HTTPS remoteUrl to an unencrypted plaintext HTTP lanUrl
  const remoteIsHttps = Boolean(cfg.remoteUrl && cfg.remoteUrl.toLowerCase().startsWith('https://'));
  const lanIsPlaintextNonLoopback = Boolean(
    cfg.lanUrl && cfg.lanUrl.toLowerCase().startsWith('http://') && !isLoopbackHost(cfg.lanUrl)
  );
  if (cfg.lanUrl && !(remoteIsHttps && lanIsPlaintextNonLoopback)) {
    const lanOk = await isReachable(cfg.lanUrl, 1200);
    if (lanOk) return cfg.lanUrl;
  }
  if (cfg.remoteUrl) return cfg.remoteUrl;
  if (cfg.lanUrl) return cfg.lanUrl;
  return null;
}

function createTrayIcon(): Electron.NativeImage {
  // Crisp embedded 16x16 SVG icon rendered to nativeImage so tray always works on Windows/Linux/macOS
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 64 64">
    <rect width="64" height="64" rx="16" fill="#14171D"/>
    <rect x="13" y="15" width="12" height="34" rx="4" fill="#F59E0B"/>
    <rect x="29" y="15" width="22" height="15" rx="4" fill="#E6EDF3"/>
    <rect x="29" y="34" width="22" height="15" rx="4" fill="#38BDF8"/>
  </svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
}

function showSetupScreen(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  isOpeningSetup = true;
  mainWindow
    .loadFile(SETUP_HTML_PATH)
    .catch(() => {})
    .finally(() => {
      isOpeningSetup = false;
    });
}

async function connectToTabby(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const target = await resolveBestUrl(config);
  if (!target) {
    showSetupScreen();
    return;
  }
  mainWindow.loadURL(target).catch(() => {
    showSetupScreen();
  });
}

function toggleWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

async function lockAllConfiguredOrigins(): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const currentUrl = mainWindow.webContents.getURL();
  if (isConfiguredOrigin(currentUrl)) {
    mainWindow.webContents.executeJavaScript('window.__tabbyPortal?.lock?.()').catch(() => {});
  }
  const ses = mainWindow.webContents.session;
  for (const origin of getConfiguredOrigins(config)) {
    try {
      await ses.fetch(`${origin}/api/auth/lock`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // ignore unreachable alternate origin (e.g. LAN while away)
    }
  }
}

function setupTray(): void {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Tabby Workspace');
  tray.on('click', toggleWindow);

  const rebuildMenu = () => {
    if (!tray) return;
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show / Hide Tabby (Alt+Shift+T)', click: toggleWindow },
        {
          label: 'Open File Vault',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.show();
            if (isConfiguredOrigin(mainWindow.webContents.getURL())) {
              mainWindow.webContents.executeJavaScript('window.__tabbyPortal?.openVault?.()').catch(() => {});
            }
          },
        },
        {
          label: 'Lock Workspace',
          click: () => {
            void lockAllConfiguredOrigins();
          },
        },
        { type: 'separator' },
        {
          label: 'Reconnect / Switch Server…',
          click: () => {
            mainWindow?.show();
            showSetupScreen();
          },
        },
        {
          label: 'Launch on Windows Startup',
          type: 'checkbox',
          checked: config.startOnLogin,
          click: (item) => {
            saveConfig({ ...config, startOnLogin: item.checked });
            applyLoginItemSetting(item.checked);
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
      ])
    );
  };

  rebuildMenu();
}

function isHttpOrHttps(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSetupPageUrl(raw: string): boolean {
  return raw === SETUP_HTML_URL || raw.startsWith(`${SETUP_HTML_URL}?`) || raw.startsWith(`${SETUP_HTML_URL}#`);
}

function assertLocalSetupCaller(event: Electron.IpcMainInvokeEvent): void {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender.id !== mainWindow.webContents.id ||
    event.senderFrame !== mainWindow.webContents.mainFrame
  ) {
    throw new Error('Desktop configuration IPC is only allowed from the main setup window');
  }
  const callerUrl = event.senderFrame?.url || '';
  if (!isSetupPageUrl(callerUrl)) {
    throw new Error('Desktop configuration IPC is only allowed from the local setup screen');
  }
}

function promptDesktopPermission(origin: string, permission: 'media' | 'clipboard-read'): Promise<boolean> {
  const key = `${origin}|${permission}`;
  const cached = permissionGrantCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const pending = permissionPromptInFlight.get(key);
  if (pending) return pending;

  const label = permission === 'media' ? 'camera and microphone' : 'clipboard contents';
  const task = (async () => {
    try {
      const parentWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const opts: Electron.MessageBoxOptions = {
        type: 'question',
        buttons: ['Allow', 'Deny'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Permission Request',
        message: `Allow Tabby server to access your ${label}?`,
        detail: `Origin: ${origin}\n\nThis choice will be remembered for this session.`,
      };
      const res = parentWin ? await dialog.showMessageBox(parentWin, opts) : await dialog.showMessageBox(opts);
      const granted = res.response === 0;
      permissionGrantCache.set(key, granted);
      return granted;
    } catch {
      return false;
    } finally {
      permissionPromptInFlight.delete(key);
    }
  })();

  permissionPromptInFlight.set(key, task);
  return task;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 820,
    minHeight: 540,
    title: 'Tabby',
    backgroundColor: '#0c0f14',
    autoHideMenuBar: true,
    icon: createTrayIcon(),
    webPreferences: {
      partition: 'persist:tabby-desktop',
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const ses = mainWindow.webContents.session;

  // Allow native Windows OS notifications & clipboard only for the user's configured Tabby server main frame;
  // prompt explicitly before granting camera/mic or clipboard-read.
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const isMainFrame = details?.isMainFrame !== false;
    const targetUrl = details?.requestingUrl || wc.getURL() || '';
    if (!isMainFrame || !isConfiguredOrigin(targetUrl)) {
      callback(false);
      return;
    }
    const origin = (() => {
      try {
        return new URL(targetUrl).origin;
      } catch {
        return '';
      }
    })();
    if (permission === 'media' || permission === 'clipboard-read') {
      if (!origin) {
        callback(false);
        return;
      }
      void promptDesktopPermission(origin, permission).then((granted) => callback(granted));
      return;
    }
    const allowed = new Set(['notifications', 'clipboard-sanitized-write', 'fullscreen']);
    callback(allowed.has(permission));
  });

  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const isMainFrame = details?.isMainFrame !== false;
    const origin = requestingOrigin || '';
    if (!isMainFrame || !origin || !isConfiguredOrigin(origin)) return false;
    if (permission === 'media' || permission === 'clipboard-read') {
      return permissionGrantCache.get(`${origin}|${permission}`) === true;
    }
    const allowed = new Set(['notifications', 'clipboard-sanitized-write', 'fullscreen']);
    return allowed.has(permission);
  });

  // Restrict main window navigation & redirects to http(s) destinations or the bundled setup screen
  const guardNavigation = (event: Electron.Event, targetUrl: string) => {
    if (!isHttpOrHttps(targetUrl) && !isSetupPageUrl(targetUrl)) {
      event.preventDefault();
    }
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  mainWindow.webContents.on('will-redirect', guardNavigation);

  // Allow main-process Quit or Reconnect/Switch Server to override renderer beforeunload prompts
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (isQuitting || isOpeningSetup) {
      event.preventDefault();
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && config.minimizeToTray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  // Strictly permit only http/https URLs for external shell launches (rate-limited, blocks file://, smb://, ms-msdt:, etc.)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpOrHttps(url) && checkExternalOpenRateLimit()) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  connectToTabby();
}

// Single-instance lock on Windows
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    setupTray();
    try {
      globalShortcut.register(config.hotkey || 'Alt+Shift+T', toggleWindow);
    } catch {
      // ignore shortcut registration failure if already claimed by OS
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}

ipcMain.handle('desktop:get-config', (event) => {
  assertLocalSetupCaller(event);
  return config;
});

ipcMain.handle(
  'desktop:save-connect',
  async (
    event,
    payload: { remoteUrl: string; lanUrl?: string; minimizeToTray: boolean; startOnLogin: boolean }
  ) => {
    assertLocalSetupCaller(event);
    const remoteUrl = normalizeUrl(payload.remoteUrl);
    const lanUrl = normalizeUrl(payload.lanUrl || '');
    if (remoteUrl) {
      if (!isHttpOrHttps(remoteUrl)) {
        throw new Error('Remote URL must use https://');
      }
      if (remoteUrl.toLowerCase().startsWith('http://') && !isLoopbackHost(remoteUrl)) {
        throw new Error('HTTPS is required for remote server URLs (HTTP is only allowed for localhost/127.0.0.1).');
      }
    }
    if (lanUrl) {
      if (!isHttpOrHttps(lanUrl)) {
        throw new Error('LAN URL must use http:// or https://');
      }
      if (lanUrl.toLowerCase().startsWith('http://') && !isPrivateLanHost(lanUrl)) {
        throw new Error('Plaintext HTTP LAN URL is only allowed for private LAN or localhost addresses.');
      }
    }

    const oldOrigins = getConfiguredOrigins(config);
    const next: DesktopConfig = {
      ...config,
      remoteUrl,
      lanUrl,
      minimizeToTray: Boolean(payload.minimizeToTray),
      startOnLogin: Boolean(payload.startOnLogin),
    };
    const newOrigins = new Set(getConfiguredOrigins(next));

    // Clear cookies, storage, and service workers for removed/changed origins & wipe navigation history
    if (mainWindow && !mainWindow.isDestroyed()) {
      const ses = mainWindow.webContents.session;
      for (const oldOrigin of oldOrigins) {
        if (!newOrigins.has(oldOrigin)) {
          try {
            await ses.clearStorageData({ origin: oldOrigin });
          } catch {
            // ignore partial clear failure
          }
          for (const key of Array.from(permissionGrantCache.keys())) {
            if (key.startsWith(`${oldOrigin}|`)) permissionGrantCache.delete(key);
          }
        }
      }
      try {
        mainWindow.webContents.navigationHistory.clear();
      } catch {
        // ignore history clear error
      }
    }

    saveConfig(next);
    applyLoginItemSetting(next.startOnLogin);
    await connectToTabby();
    return { ok: true };
  }
);

ipcMain.handle('desktop:test-url', async (event, rawUrl: string) => {
  assertLocalSetupCaller(event);
  const url = normalizeUrl(rawUrl);
  if (!url || !isHttpOrHttps(url)) return { ok: false, message: 'Enter a valid http:// or https:// URL first' };
  const ok = await isReachable(url, 3000);
  return { ok, message: ok ? `Connected to ${url}` : `Could not reach Tabby Gateway at ${url}` };
});
