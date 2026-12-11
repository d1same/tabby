import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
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

function isConfiguredOrigin(rawUrl: string): boolean {
  if (!rawUrl) return false;
  let candidateOrigin: string;
  try {
    candidateOrigin = new URL(rawUrl).origin;
  } catch {
    return false;
  }
  for (const configured of [config.remoteUrl, config.lanUrl]) {
    if (!configured) continue;
    try {
      if (new URL(configured).origin === candidateOrigin) return true;
    } catch {
      // ignore invalid configured URL
    }
  }
  return false;
}

async function isReachable(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
  if (!baseUrl) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    return res.ok || res.status === 401 || res.status === 302;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveBestUrl(cfg: DesktopConfig): Promise<string | null> {
  if (cfg.lanUrl) {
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
  mainWindow.loadFile(SETUP_HTML_PATH).catch(() => {});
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
            if (!mainWindow || mainWindow.isDestroyed()) return;
            if (isConfiguredOrigin(mainWindow.webContents.getURL())) {
              mainWindow.webContents.executeJavaScript('window.__tabbyPortal?.lock?.()').catch(() => {});
            }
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

  // Allow native Windows OS notifications & clipboard only for the user's configured Tabby server origin
  mainWindow.webContents.session.setPermissionRequestHandler((wc, permission, callback, details) => {
    const allowed = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'media']);
    const targetUrl = details?.requestingUrl || wc.getURL();
    callback(allowed.has(permission) && isConfiguredOrigin(targetUrl));
  });

  // Restrict main window navigation to http(s) destinations or the bundled setup screen
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isHttpOrHttps(targetUrl) && !isSetupPageUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && config.minimizeToTray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  // Strictly permit only http/https URLs for external shell launches (blocks file://, smb://, ms-msdt:, etc.)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpOrHttps(url)) {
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
    if (remoteUrl && !isHttpOrHttps(remoteUrl)) {
      throw new Error('Remote URL must use http:// or https://');
    }
    if (lanUrl && !isHttpOrHttps(lanUrl)) {
      throw new Error('LAN URL must use http:// or https://');
    }
    const next: DesktopConfig = {
      ...config,
      remoteUrl,
      lanUrl,
      minimizeToTray: Boolean(payload.minimizeToTray),
      startOnLogin: Boolean(payload.startOnLogin),
    };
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
  return { ok, message: ok ? `Connected to ${url}` : `Could not reach ${url}` };
});
