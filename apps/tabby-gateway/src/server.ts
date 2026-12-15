import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import Busboy from 'busboy';
import type { ServiceInstance, TabbyWorkspaceState, UserRole, VaultFileItem, Workspace } from '@tabby/shared';
import { AuthManager } from './auth.js';
import { X11ClipboardBridge, MAX_CLIPBOARD_IMAGE_BYTES } from './clipboard.js';
import { loadGatewayConfig, type GatewayConfig } from './config.js';
import { CoreBridge, type CoreBridgeEvent } from './coreBridge.js';
import { FileVaultManager } from './files.js';
import { FilePickerHub } from './filePicker.js';
import { NotificationHub, type IncomingNotificationEvent } from './notifications.js';
import { createSelkiesProxy } from './selkiesProxy.js';
import { ShareManager } from './shares.js';
import { attachVncWebSocketProxy, isAllowedOrigin } from './vncProxy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

export interface GatewayInstance {
  app: express.Express;
  server: http.Server;
  config: GatewayConfig;
  auth: AuthManager;
  files: FileVaultManager;
  shares: ShareManager;
  notifications: NotificationHub;
  filePicker: FilePickerHub;
  coreBridge: CoreBridge;
  close: () => Promise<void>;
}

function getClientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function resolveRequestBaseUrl(req: Request, config: GatewayConfig): string {
  if (config.publicUrl) return config.publicUrl;
  const proto = (
    (config.trustProxy ? req.get('x-forwarded-proto') : undefined) ||
    req.protocol ||
    'http'
  )
    .split(',')[0]
    .trim();
  const host = (
    (config.trustProxy ? req.get('x-forwarded-host') : undefined) ||
    req.get('host') ||
    `localhost:${config.port}`
  )
    .split(',')[0]
    .trim();
  return `${proto}://${host}`;
}

function resolveNoVncDir(): string | null {
  try {
    const entryPath = require.resolve('@novnc/novnc');
    const rootDir = path.resolve(path.dirname(entryPath), '..');
    if (fs.existsSync(path.join(rootDir, 'core', 'rfb.js'))) {
      return rootDir;
    }
  } catch {
    // fallback to directory walk
  }
  let dir = __dirname;
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, 'node_modules', '@novnc', 'novnc');
    if (fs.existsSync(path.join(candidate, 'core', 'rfb.js'))) {
      return candidate;
    }
    dir = path.dirname(dir);
  }
  return null;
}

export function createGatewayServer(overrides: Partial<GatewayConfig> = {}): GatewayInstance {
  const config = loadGatewayConfig(overrides);
  const auth = new AuthManager(config);
  const files = new FileVaultManager(config.filesDir);
  const shares = new ShareManager(config.configDir);
  const notifications = new NotificationHub();
  const filePicker = new FilePickerHub();
  const coreBridge = new CoreBridge();
  const clipboardBridge = new X11ClipboardBridge(process.env.DISPLAY || ':1');

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  // Strict security headers + zero unsafe-inline CSP (frame-src 'self' hosts authenticated /stream/ Selkies iframe)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; manifest-src 'self'; frame-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"
    );
    const isHttps =
      req.secure ||
      (config.trustProxy && (req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase() === 'https');
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use(cookieParser());
  // Keep large JSON limits restricted to workspace sync & clipboard text; cap general API routes at 256 KB
  app.use('/api/workspace', express.json({ limit: '5mb' }));
  app.use('/api/clipboard/text', express.json({ limit: '3mb' }));
  app.use('/api', express.json({ limit: '256kb' }));

  // CSRF & Cross-Site Origin guard for all state-changing API requests
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    if (auth.isInternalRequest(req)) {
      next();
      return;
    }
    const fetchSite = (req.get('sec-fetch-site') || '').toLowerCase();
    if (fetchSite === 'cross-site') {
      res.status(403).json({ error: 'Cross-site request blocked' });
      return;
    }
    if (!isAllowedOrigin(req, config)) {
      res.status(403).json({ error: 'Origin mismatch blocked' });
      return;
    }
    next();
  });

  const publicDir = path.resolve(__dirname, '../public');
  const novncDir = resolveNoVncDir();
  if (novncDir) {
    app.use('/vendor/novnc', express.static(novncDir, { maxAge: '7d' }));
  }

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!auth.isAuthorized(req)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  };

  const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
    if (!auth.isAdmin(req)) {
      res.status(403).json({ error: 'Admin privileges required' });
      return;
    }
    next();
  };

  // --- Minimal Healthcheck (no auth internals leaked; never probes Xtigervnc TCP to avoid VNC blacklisting) ---
  app.get('/api/health', (_req, res) => {
    const displayNum = (process.env.DISPLAY || ':1').replace(/^:/, '').split('.')[0] || '1';
    const displayOnline = fs.existsSync(`/tmp/.X11-unix/X${displayNum}`);
    res.json({
      status: 'ok',
      displayOnline,
    });
  });

  // --- Auth Routes ---
  app.get('/api/auth/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(auth.getRequestAuthStatus(req));
  });

  app.post('/api/auth/setup', (req, res) => {
    const { username, password, pin } = (req.body ?? {}) as {
      username?: string;
      password?: string;
      pin?: string;
    };
    try {
      const admin = auth.setupAdmin(username ?? 'admin', password ?? '', pin);
      const session = auth.createSessionCookie(req, res, admin, false);
      res.json({ ok: true, status: auth.getRequestAuthStatus(req, session) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Setup failed' });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    const clientKey = `login:${getClientKey(req)}`;
    const limit = auth.checkRateLimit(clientKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({ error: `Too many login attempts. Try again in ${limit.retryAfterSec}s.` });
      return;
    }

    if (auth.needsSetup()) {
      res.status(400).json({ error: 'Initial admin account setup is required first.' });
      return;
    }

    const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
    const user = auth.authenticateUser(username ?? '', password ?? '');
    if (!user) {
      auth.recordFailedAttempt(clientKey);
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    auth.clearRateLimit(clientKey);
    const session = auth.createSessionCookie(req, res, user, false);
    res.json({ ok: true, status: auth.getRequestAuthStatus(req, session) });
  });

  app.post('/api/auth/lock', (req, res) => {
    const session = auth.getRequestSession(req);
    if (!session) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    auth.lockSession(session.sid);
    res.json({ ok: true, locked: true });
  });

  app.post('/api/auth/unlock', (req, res) => {
    const clientKey = `unlock:${getClientKey(req)}`;
    const limit = auth.checkRateLimit(clientKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({ error: `Too many attempts. Try again in ${limit.retryAfterSec}s.` });
      return;
    }

    const session = auth.getRequestSession(req);
    if (!session) {
      res.status(401).json({ error: 'Session expired. Please sign in again.' });
      return;
    }

    const { secret } = (req.body ?? {}) as { secret?: string };
    if (!secret || !auth.verifyUnlockSecret(session.userId, secret)) {
      auth.recordFailedAttempt(clientKey);
      res.status(401).json({ error: 'Incorrect password or PIN' });
      return;
    }

    auth.clearRateLimit(clientKey);
    const rotated = auth.unlockAndRotateSession(req, res, session.sid);
    if (!rotated) {
      res.status(401).json({ error: 'Session expired. Please sign in again.' });
      return;
    }
    res.json({ ok: true, locked: false });
  });

  app.post('/api/auth/logout', (req, res) => {
    const session = auth.getRequestSession(req);
    if (session) {
      auth.revokeSession(session.sid);
    }
    auth.clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.post('/api/auth/credentials', requireAuth, (req, res) => {
    const session = auth.getRequestSession(req);
    if (!session) {
      res.status(401).json({ error: 'Active session required' });
      return;
    }
    const { currentPassword, newPassword, newPin } = (req.body ?? {}) as {
      currentPassword?: string;
      newPassword?: string;
      newPin?: string | null;
    };
    try {
      const updatedUser = auth.changeCredentials(session.userId, currentPassword ?? '', newPassword, newPin);
      if (newPassword !== undefined) {
        // Re-issue a fresh rotated session for this device after invalidating all prior sessions
        auth.createSessionCookie(req, res, updatedUser, false);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

  // --- Admin User Management Routes (each user has their own login) ---
  app.get('/api/users', requireAdmin, (_req, res) => {
    res.json({ users: auth.listUsers() });
  });

  app.post('/api/users', requireAdmin, (req, res) => {
    const { username, password, role, pin } = (req.body ?? {}) as {
      username?: string;
      password?: string;
      role?: UserRole;
      pin?: string;
    };
    try {
      const user = auth.createUser(username ?? '', password ?? '', role ?? 'user', pin);
      res.status(201).json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create user' });
    }
  });

  app.patch('/api/users/:id', requireAdmin, (req, res) => {
    const session = auth.getRequestSession(req);
    const { disabled } = (req.body ?? {}) as { disabled?: boolean };
    try {
      const user = auth.setUserDisabled(String(req.params.id ?? ''), Boolean(disabled), session?.userId ?? '');
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update user' });
    }
  });

  app.delete('/api/users/:id', requireAdmin, (req, res) => {
    const session = auth.getRequestSession(req);
    try {
      auth.deleteUser(String(req.params.id ?? ''), session?.userId ?? '');
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete user' });
    }
  });

  // --- Workspace Layout Sync Routes (apps, websites, icons, workspaces — NEVER cookies or passwords) ---
  const workspaceFilePath = path.join(config.configDir, 'workspace.json');
  const VALID_PARTITION_RE = /^persist:[A-Za-z0-9._-]{1,100}$/;

  const isSafeHttpUrl = (raw: unknown): boolean => {
    if (typeof raw !== 'string' || raw.length > 2048) return false;
    try {
      const u = new URL(raw);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const isSafeCustomIconUrl = (raw: unknown): raw is string => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 400_000) return false;
    if (isSafeHttpUrl(raw)) return true;
    const match = raw.match(
      /^data:image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,([A-Za-z0-9+/=]+)$/
    );
    if (!match) return false;
    if (match[1] === 'svg+xml') {
      try {
        const decoded = Buffer.from(match[2], 'base64').toString('utf8');
        if (!/<svg[\s>]/i.test(decoded)) return false;
        if (
          /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|javascript:|vbscript:|data:text\/html|\bon[a-z]+\s*=|&#/i.test(
            decoded
          )
        ) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  };

  const readWorkspaceFile = (): TabbyWorkspaceState | null => {
    try {
      if (!fs.existsSync(workspaceFilePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(workspaceFilePath, 'utf8')) as TabbyWorkspaceState;
      if (Array.isArray(parsed.services) && Array.isArray(parsed.workspaces)) {
        return parsed;
      }
    } catch {
      // ignore corrupted file
    }
    return null;
  };

  const sanitizeWorkspacePayload = (raw: unknown): TabbyWorkspaceState | null => {
    if (!raw || typeof raw !== 'object') return null;
    const input = raw as Partial<TabbyWorkspaceState>;
    if (!Array.isArray(input.workspaces) || !Array.isArray(input.services)) return null;
    if (input.workspaces.length === 0 || input.workspaces.length > 30 || input.services.length > 200) {
      return null;
    }

    const workspaces: Workspace[] = [];
    for (const w of input.workspaces) {
      if (!w || typeof w !== 'object') return null;
      const id = String(w.id ?? '').trim().slice(0, 64);
      const name = String(w.name ?? '').trim().slice(0, 64);
      const icon = String(w.icon ?? 'grid').trim().slice(0, 32);
      const order = Number.isFinite(Number(w.order)) ? Number(w.order) : workspaces.length;
      if (!id || !name) return null;
      workspaces.push({ id, name, icon, order });
    }

    const validCategories = new Set([
      'messaging',
      'mail-calendar',
      'social',
      'home-tools',
      'ai',
      'media',
      'custom',
    ]);
    const services: ServiceInstance[] = [];
    for (const s of input.services) {
      if (!s || typeof s !== 'object') return null;
      const id = String(s.id ?? '').trim().slice(0, 96);
      const name = String(s.name ?? '').trim().slice(0, 100);
      if (!id || !name || typeof s.url !== 'string' || !isSafeHttpUrl(s.url)) return null;
      const partition = String(s.sessionPartition ?? `persist:service-${id}`).trim().slice(0, 120);
      if (!VALID_PARTITION_RE.test(partition) || partition.includes('..')) return null;
      const category = validCategories.has(String(s.category)) ? (s.category as ServiceInstance['category']) : 'custom';
      const customIconUrl =
        s.customIconUrl === undefined || s.customIconUrl === ''
          ? undefined
          : isSafeCustomIconUrl(s.customIconUrl)
            ? s.customIconUrl
            : null;
      if (customIconUrl === null) return null;

      const badgeTagRaw = typeof s.badgeTag === 'string' ? s.badgeTag.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) : '';
      const stackIdRaw = typeof s.stackId === 'string' ? s.stackId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48) : '';

      services.push({
        id,
        presetId: String(s.presetId ?? 'custom').trim().slice(0, 64),
        name,
        url: s.url,
        category,
        workspaceIds: Array.isArray(s.workspaceIds)
          ? Array.from(new Set(s.workspaceIds.map((x) => String(x).slice(0, 64)))).slice(0, 30)
          : ['all'],
        accentColor: typeof s.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(s.accentColor) ? s.accentColor : '#38BDF8',
        iconKey: String(s.iconKey ?? 'globe').trim().slice(0, 40),
        ...(customIconUrl ? { customIconUrl } : {}),
        ...(badgeTagRaw ? { badgeTag: badgeTagRaw } : {}),
        ...(stackIdRaw ? { stackId: stackIdRaw } : {}),
        sessionPartition: partition,
        muted: Boolean(s.muted),
        notificationsEnabled: s.notificationsEnabled !== false,
        pinned: s.pinned !== false,
        zoomFactor: Number.isFinite(Number(s.zoomFactor)) ? Math.min(2, Math.max(0.5, Number(s.zoomFactor))) : 1,
        order: Number.isFinite(Number(s.order)) ? Number(s.order) : services.length,
        createdAt: typeof s.createdAt === 'string' ? s.createdAt.slice(0, 64) : new Date().toISOString(),
      });
    }

    const stacks = Array.isArray(input.stacks)
      ? input.stacks
          .filter((st): st is NonNullable<TabbyWorkspaceState['stacks']>[number] => Boolean(st && typeof st === 'object'))
          .slice(0, 20)
          .map((st, idx) => ({
            id: String(st.id ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48),
            name: String(st.name ?? '').trim().slice(0, 32),
            iconKey: String(st.iconKey ?? 'mail').trim().slice(0, 40) || 'mail',
            accentColor:
              typeof st.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(st.accentColor)
                ? st.accentColor
                : '#38BDF8',
            order: Number.isFinite(Number(st.order)) ? Number(st.order) : idx,
          }))
          .filter((st) => st.id && st.name)
      : undefined;

    const allowedSleep = new Set([0, 30, 60, 120]);
    const autoSleepMinutes = allowedSleep.has(Number(input.autoSleepMinutes))
      ? Number(input.autoSleepMinutes)
      : 60;
    const clipboardAutoClearSeconds =
      input.clipboardAutoClearSeconds === 0 ? 0 : 45;

    return {
      version: 1,
      workspaces,
      services,
      ...(stacks && stacks.length > 0 ? { stacks } : {}),
      activeWorkspaceId: typeof input.activeWorkspaceId === 'string' ? input.activeWorkspaceId.slice(0, 64) : 'all',
      activeServiceId: typeof input.activeServiceId === 'string' ? input.activeServiceId.slice(0, 96) : services[0]?.id ?? null,
      sidebarCollapsed: input.sidebarCollapsed !== false,
      showTopBar: Boolean(input.showTopBar),
      dndEnabled: Boolean(input.dndEnabled),
      theme: input.theme === 'light' ? 'light' : 'dark',
      keepSessionCookies: input.keepSessionCookies !== false,
      autoSleepMinutes,
      clipboardAutoClearSeconds,
      externalLinkMode: input.externalLinkMode === 'popup' ? 'popup' : 'browser',
      updatedAt: new Date().toISOString(),
    };
  };

  const requireWorkspaceAuth = (req: Request, res: Response, next: NextFunction) => {
    if (auth.isAuthorized(req) || auth.verifySyncToken(req)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };

  app.post('/api/workspace/pair', (req, res) => {
    const clientKey = `login:${getClientKey(req)}`;
    const limit = auth.checkRateLimit(clientKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({ error: `Too many login attempts. Try again in ${limit.retryAfterSec}s.` });
      return;
    }
    if (auth.needsSetup()) {
      res.status(400).json({ error: 'Please complete initial setup on your Tabby server first.' });
      return;
    }
    const { username, password, deviceName } = (req.body ?? {}) as {
      username?: string;
      password?: string;
      deviceName?: string;
    };
    const user = auth.authenticateUser(username ?? '', password ?? '');
    if (!user) {
      auth.recordFailedAttempt(clientKey);
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }
    auth.clearRateLimit(clientKey);
    const { token } = auth.createSyncToken(user, deviceName);
    const workspace = readWorkspaceFile();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      token,
      username: user.username,
      workspace,
      updatedAt: workspace?.updatedAt ?? null,
    });
  });

  app.post('/api/workspace/unpair', (req, res) => {
    auth.revokeSyncToken(req);
    res.json({ ok: true });
  });

  app.get('/api/workspace', requireWorkspaceAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const workspace = readWorkspaceFile();
    res.json({
      workspace,
      updatedAt: workspace?.updatedAt ?? null,
    });
  });

  app.put('/api/workspace', requireWorkspaceAuth, (req, res) => {
    const body = (req.body ?? {}) as { workspace?: unknown };
    const sanitized = sanitizeWorkspacePayload(body.workspace ?? req.body);
    if (!sanitized) {
      res.status(400).json({ error: 'Invalid workspace payload' });
      return;
    }
    const tmp = `${workspaceFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sanitized, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, workspaceFilePath);
    res.json({ ok: true, updatedAt: sanitized.updatedAt });
  });

  const streamFileDownload = (res: Response, absPath: string, fileName: string, size: number) => {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`
    );
    const stream = fs.createReadStream(absPath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(404).json({ error: 'File is no longer available' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    stream.pipe(res);
  };

  const activeSseResponses = new Set<Response>();

  // --- File Vault Routes ---
  app.get('/api/files', requireAuth, (req, res) => {
    const folder = typeof req.query.folder === 'string' ? req.query.folder : undefined;
    try {
      const items = files.listFiles(folder);
      res.json({
        rootDir: files.rootDir,
        maxUploadBytes: config.maxUploadBytes,
        files: items,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list files' });
    }
  });

  app.get('/api/files/events', requireAuth, (req, res) => {
    const session = auth.getRequestSession(req);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    activeSseResponses.add(res);

    const sendUpdate = () => {
      res.write(`event: files\ndata: ${JSON.stringify({ updatedAt: Date.now() })}\n\n`);
    };

    const unsubscribePicker = filePicker.subscribe((evt) => {
      res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
    });

    const unsubRevoke = auth.onSessionRevoked(({ sid, userId }) => {
      if (session && ((sid && sid === session.sid) || (userId && userId === session.userId))) {
        res.end();
      }
    });

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25_000);

    files.on('changed', sendUpdate);
    req.on('close', () => {
      activeSseResponses.delete(res);
      clearInterval(heartbeat);
      unsubRevoke();
      files.off('changed', sendUpdate);
      unsubscribePicker();
    });
  });

  app.post('/api/files/upload', requireAuth, (req, res) => {
    const targetFolder =
      typeof req.query.folder === 'string' && req.query.folder.trim() ? req.query.folder.trim() : 'Uploads';

    try {
      files.resolveSafePath(targetFolder);
    } catch {
      res.status(400).json({ error: 'Invalid upload folder' });
      return;
    }

    let busboy: ReturnType<typeof Busboy>;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: {
          fileSize: config.maxUploadBytes,
          files: 25,
        },
      });
    } catch {
      res.status(400).json({ error: 'Expected multipart/form-data upload' });
      return;
    }

    const uploaded: VaultFileItem[] = [];
    const activeWrites = new Map<string, fs.WriteStream>();
    const writePromises: Promise<void>[] = [];
    let uploadError: string | null = null;
    let uploadStatusCode = 400;
    let finished = false;

    const cleanupIncomplete = () => {
      for (const [absPath, stream] of activeWrites.entries()) {
        stream.destroy();
        try {
          fs.unlinkSync(absPath);
        } catch {
          // ignore
        }
      }
      activeWrites.clear();
    };

    res.on('close', () => {
      if (!finished) {
        req.unpipe(busboy);
        cleanupIncomplete();
      }
    });

    busboy.on('file', (_fieldName, stream, info) => {
      const { filename } = info;
      let allocated: { absPath: string; relPath: string; fileName: string };
      try {
        allocated = files.allocateUniqueFilePath(targetFolder, filename || 'upload.bin');
      } catch (err) {
        uploadError = err instanceof Error ? err.message : 'Could not allocate destination file';
        uploadStatusCode = 500;
        stream.resume();
        return;
      }

      const out = fs.createWriteStream(allocated.absPath);
      activeWrites.set(allocated.absPath, out);
      let truncated = false;

      stream.on('limit', () => {
        truncated = true;
        uploadError = `File exceeds maximum size limit of ${Math.round(config.maxUploadBytes / (1024 * 1024))} MB`;
        uploadStatusCode = 413;
      });

      const done = new Promise<void>((resolve) => {
        out.on('finish', () => {
          activeWrites.delete(allocated.absPath);
          if (truncated) {
            try {
              fs.unlinkSync(allocated.absPath);
            } catch {
              // ignore cleanup failure
            }
          } else {
            const infoRes = files.getFileInfo(allocated.relPath);
            if (infoRes) uploaded.push(infoRes.item);
          }
          resolve();
        });
        out.on('error', (err) => {
          activeWrites.delete(allocated.absPath);
          try {
            fs.unlinkSync(allocated.absPath);
          } catch {
            // ignore cleanup failure
          }
          uploadError = err.message;
          uploadStatusCode = 500;
          resolve();
        });
      });

      writePromises.push(done);
      stream.pipe(out);
    });

    busboy.on('error', (err) => {
      uploadError = err instanceof Error ? err.message : 'Upload stream error';
      uploadStatusCode = 400;
      finished = true;
      req.unpipe(busboy);
      cleanupIncomplete();
      if (!res.headersSent) {
        res.status(uploadStatusCode).json({ error: uploadError, uploaded });
      }
    });

    busboy.on('finish', async () => {
      if (finished) return;
      finished = true;
      await Promise.all(writePromises);
      if (res.headersSent) return;
      if (uploadError) {
        res.status(uploadStatusCode).json({ error: uploadError, uploaded });
        return;
      }
      files.notifyChanged();
      res.status(201).json({ ok: true, files: uploaded });
    });

    req.pipe(busboy);
  });

  app.get('/api/files/download', requireAuth, (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!relPath) {
      res.status(400).json({ error: 'Missing path parameter' });
      return;
    }
    try {
      const found = files.getFileInfo(relPath);
      if (!found) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
      streamFileDownload(res, found.absPath, found.item.name, found.item.size);
    } catch {
      res.status(400).json({ error: 'Invalid file path' });
    }
  });

  app.delete('/api/files', requireAuth, (req, res) => {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!relPath) {
      res.status(400).json({ error: 'Missing path parameter' });
      return;
    }
    try {
      const found = files.getFileInfo(relPath);
      const deleted = files.deleteFile(relPath);
      if (!deleted) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
      shares.revokeForFile(found ? found.item.path : relPath);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  app.patch('/api/files/rename', requireAuth, (req, res) => {
    const { path: relPath, newName } = (req.body ?? {}) as { path?: string; newName?: string };
    if (!relPath || !newName) {
      res.status(400).json({ error: 'Missing path or newName' });
      return;
    }
    try {
      const before = files.getFileInfo(relPath);
      const item = files.renameFile(relPath, newName);
      if (before) {
        shares.updateFilePath(before.item.path, item.path, item.name);
      }
      res.json({ ok: true, file: item });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Rename failed' });
    }
  });

  // --- Local-Computer File Picker & Auto-Download Bridge ---
  // Internal loopback-only endpoint invoked by tabby-core when a web app opens a file chooser
  app.post('/api/file-picker/request', async (req, res) => {
    if (!auth.isInternalRequest(req)) {
      res.status(403).json({ error: 'Internal loopback token required' });
      return;
    }
    res.setTimeout(310_000);
    const body = (req.body ?? {}) as {
      serviceId?: string;
      serviceName?: string;
      multiple?: boolean;
      accept?: string;
    };
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    const result = await filePicker.requestFiles({
      serviceId: body.serviceId,
      serviceName: body.serviceName,
      multiple: Boolean(body.multiple),
      accept: body.accept,
      signal: ac.signal,
    });
    if (!res.headersSent) {
      res.json(result);
    }
  });

  // Internal loopback-only endpoint invoked by tabby-core when a remote app finishes downloading a file
  app.post('/api/file-picker/download-ready', (req, res) => {
    if (!auth.isInternalRequest(req)) {
      res.status(403).json({ error: 'Internal loopback token required' });
      return;
    }
    const { path: relPath } = (req.body ?? {}) as { path?: string };
    if (!relPath || typeof relPath !== 'string') {
      res.status(400).json({ error: 'Missing path' });
      return;
    }
    try {
      const info = files.getFileInfo(relPath);
      if (!info) {
        res.status(404).json({ error: 'Downloaded file not found' });
        return;
      }
      filePicker.emitDownloadReady({
        fileName: info.item.name,
        path: info.item.path,
        size: info.item.size,
      });
      res.status(202).json({ ok: true });
    } catch {
      res.status(400).json({ error: 'Invalid file path' });
    }
  });

  app.post('/api/file-picker/:id/resolve', requireAuth, (req, res) => {
    const requestId = String(req.params.id ?? '');
    if (!filePicker.hasPending(requestId)) {
      res.status(404).json({ error: 'File picker request expired or already completed' });
      return;
    }
    const { paths } = (req.body ?? {}) as { paths?: string[] };
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 25) {
      res.status(400).json({ error: 'Provide between 1 and 25 valid uploaded file paths' });
      return;
    }
    try {
      const verifiedRelPaths: string[] = [];
      for (const rel of paths) {
        if (typeof rel !== 'string') throw new Error('Invalid path');
        const info = files.getFileInfo(rel);
        if (!info) throw new Error('Uploaded file not found');
        verifiedRelPaths.push(info.item.path);
      }
      filePicker.resolveRequest(requestId, verifiedRelPaths);
      res.json({ ok: true, count: verifiedRelPaths.length });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid file paths' });
    }
  });

  app.post('/api/file-picker/:id/cancel', requireAuth, (req, res) => {
    const requestId = String(req.params.id ?? '');
    filePicker.cancelRequest(requestId, 'user-cancelled');
    res.json({ ok: true });
  });

  // --- Expiring Share Link Routes ---
  app.get('/api/shares', requireAuth, (req, res) => {
    const baseUrl = resolveRequestBaseUrl(req, config);
    res.json({ shares: shares.listShares(baseUrl) });
  });

  app.post('/api/shares', requireAuth, (req, res) => {
    const { filePath, expiresInMinutes, maxDownloads, password } = (req.body ?? {}) as {
      filePath?: string;
      expiresInMinutes?: number | null;
      maxDownloads?: number | null;
      password?: string;
    };
    if (!filePath) {
      res.status(400).json({ error: 'Missing filePath' });
      return;
    }
    try {
      const found = files.getFileInfo(filePath);
      if (!found) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
      const baseUrl = resolveRequestBaseUrl(req, config);
      const record = shares.createShare(
        {
          filePath: found.item.path,
          fileName: found.item.name,
          expiresInMinutes: expiresInMinutes ?? 1440,
          maxDownloads: maxDownloads ?? null,
          password,
        },
        baseUrl
      );
      res.status(201).json({ ok: true, share: record });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid filePath' });
    }
  });

  app.delete('/api/shares/:token', requireAuth, (req, res) => {
    const token = String(req.params.token ?? '');
    const revoked = shares.revokeShare(token);
    if (!revoked) {
      res.status(404).json({ error: 'Share link not found' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Bi-directional X11 Clipboard Bridge (UTF-8 Text, PNG Images & File Vault URIs) ---
  app.get('/api/clipboard', requireAuth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await clipboardBridge.readClipboard();
      if (result.kind === 'image') {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('X-Tabby-Clipboard-Kind', 'image');
        res.send(result.data);
        return;
      }
      res.setHeader('X-Tabby-Clipboard-Kind', result.kind);
      res.json(result);
    } catch {
      res.json({ kind: 'empty' });
    }
  });

  app.post('/api/clipboard/text', requireAuth, async (req, res) => {
    const { text } = (req.body ?? {}) as { text?: string };
    if (typeof text !== 'string') {
      res.status(400).json({ error: 'Missing text string' });
      return;
    }
    try {
      await clipboardBridge.setText(text);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to write clipboard text' });
    }
  });

  app.post(
    '/api/clipboard/image',
    requireAuth,
    express.raw({ type: 'image/png', limit: MAX_CLIPBOARD_IMAGE_BYTES }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: 'Expected PNG image body' });
        return;
      }
      try {
        await clipboardBridge.setPngImage(req.body);
        res.json({ ok: true });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to write clipboard image' });
      }
    }
  );

  app.post('/api/clipboard/files', requireAuth, async (req, res) => {
    const { paths } = (req.body ?? {}) as { paths?: string[] };
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 25) {
      res.status(400).json({ error: 'Provide between 1 and 25 File Vault paths' });
      return;
    }
    try {
      const resolvedAbs: string[] = [];
      for (const rel of paths) {
        if (typeof rel !== 'string') throw new Error('Invalid path');
        const info = files.getFileInfo(rel);
        if (!info) throw new Error('File not found in File Vault');
        resolvedAbs.push(info.absPath);
      }
      await clipboardBridge.setFileUris(resolvedAbs);
      res.json({ ok: true, count: resolvedAbs.length });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid file paths' });
    }
  });

  // --- Incoming Notifications & MFA / OTP Push Relay ---
  app.post('/api/notifications/emit', (req, res) => {
    // Strictly internal loopback-only endpoint from tabby-core (prevents external spoofed MFA popups)
    if (!auth.isInternalRequest(req)) {
      res.status(403).json({ error: 'Internal relay only' });
      return;
    }
    const { notifId, serviceId, serviceName, title, body, otpCode } = (req.body ?? {}) as {
      notifId?: string;
      serviceId?: string;
      serviceName?: string;
      title?: string;
      body?: string;
      otpCode?: string | null;
    };
    const event = notifications.publish({ notifId, serviceId, serviceName, title, body, otpCode });
    res.status(201).json({ ok: true, id: event.id, hasOtp: Boolean(event.otpCode) });
  });

  // Focus the originating app & chat inside Docker tabby-core when a user clicks a browser OS notification
  app.post('/api/notifications/click', requireAuth, (req, res) => {
    const { serviceId, notifId } = (req.body ?? {}) as { serviceId?: string; notifId?: string };
    const cleanServiceId = typeof serviceId === 'string' ? serviceId.trim().slice(0, 80) : '';
    if (!cleanServiceId) {
      res.status(400).json({ error: 'Missing serviceId' });
      return;
    }
    const cleanNotifId = typeof notifId === 'string' && notifId.trim() ? notifId.trim().slice(0, 64) : undefined;
    const dispatched = coreBridge.dispatchFocusNotification({
      serviceId: cleanServiceId,
      ...(cleanNotifId ? { notifId: cleanNotifId } : {}),
    });
    res.json({ ok: true, dispatched });
  });

  // Direct native drag-and-drop injection: browser uploads dropped files then requests CDP drop at normalized (nx, ny)
  app.post('/api/files/drop', requireAuth, (req, res) => {
    const { paths, nx, ny } = (req.body ?? {}) as { paths?: string[]; nx?: number; ny?: number };
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > 25) {
      res.status(400).json({ error: 'Provide between 1 and 25 valid uploaded file paths' });
      return;
    }
    const normX = typeof nx === 'number' && Number.isFinite(nx) ? Math.max(0, Math.min(1, nx)) : 0.5;
    const normY = typeof ny === 'number' && Number.isFinite(ny) ? Math.max(0, Math.min(1, ny)) : 0.5;
    try {
      const verifiedRelPaths: string[] = [];
      for (const rel of paths) {
        if (typeof rel !== 'string') throw new Error('Invalid path');
        const info = files.getFileInfo(rel);
        if (!info) throw new Error('Uploaded file not found');
        verifiedRelPaths.push(info.item.path);
      }
      const dispatched = coreBridge.dispatchDropFiles({ paths: verifiedRelPaths, nx: normX, ny: normY });
      res.json({ ok: true, dispatched, count: verifiedRelPaths.length });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid file paths' });
    }
  });

  // Strictly internal loopback-only SSE stream consumed by tabby-core inside Docker for instant native drop & focus events
  app.get('/api/internal/core-events', (req, res) => {
    if (!auth.isInternalRequest(req)) {
      res.status(403).json({ error: 'Internal loopback token required' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    activeSseResponses.add(res);
    res.write(': connected\n\n');

    const unsub = coreBridge.subscribe((evt: CoreBridgeEvent) => {
      res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
    });
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25_000);

    req.on('close', () => {
      activeSseResponses.delete(res);
      clearInterval(heartbeat);
      unsub();
    });
  });

  app.get('/api/notifications/recent', requireAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ notifications: notifications.getRecent() });
  });

  app.post('/api/notifications/clear', requireAuth, (_req, res) => {
    notifications.clearRecent();
    res.json({ ok: true });
  });

  app.get('/api/notifications/events', requireAuth, (req, res) => {
    const session = auth.getRequestSession(req);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    activeSseResponses.add(res);

    const onNotif = (event: IncomingNotificationEvent) => {
      res.write(`event: notification\ndata: ${JSON.stringify(event)}\n\n`);
    };

    const unsubRevoke = auth.onSessionRevoked(({ sid, userId }) => {
      if (session && ((sid && sid === session.sid) || (userId && userId === session.userId))) {
        res.end();
      }
    });

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25_000);

    notifications.on('notification', onNotif);
    req.on('close', () => {
      activeSseResponses.delete(res);
      clearInterval(heartbeat);
      unsubRevoke();
      notifications.off('notification', onNotif);
    });
  });

  // --- Public Share Download Routes ---
  app.get('/s/:token', (_req, res) => {
    res.sendFile(path.join(publicDir, 'share.html'));
  });

  app.get('/api/public/share/:token', (req, res) => {
    const token = String(req.params.token ?? '');
    const share = shares.getValidShare(token);
    if (!share) {
      res.status(404).json({ error: 'This share link is invalid or has expired.' });
      return;
    }
    const found = files.getFileInfo(share.filePath);
    if (!found) {
      res.status(404).json({ error: 'Shared file is no longer available.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      fileName: found.item.name,
      size: found.item.size,
      mimeType: found.item.mimeType,
      expiresAt: share.expiresAt,
      maxDownloads: share.maxDownloads,
      downloadCount: share.downloadCount,
      hasPassword: Boolean(share.passwordHash),
    });
  });

  const handlePublicShareDownload = (req: Request, res: Response) => {
    const token = String(req.params.token ?? '');
    const share = shares.getValidShare(token);
    if (!share) {
      res.status(404).json({ error: 'This share link is invalid or has expired.' });
      return;
    }

    if (share.passwordHash) {
      if (req.method !== 'POST') {
        res.status(405).json({ error: 'Password-protected shares require POST download' });
        return;
      }
      const clientKey = `share:${token}:${getClientKey(req)}`;
      const limit = auth.checkRateLimit(clientKey);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ error: `Too many password attempts. Try again in ${limit.retryAfterSec}s.` });
        return;
      }
      const providedPassword = (req.body as { password?: string } | undefined)?.password;
      if (!shares.verifyPassword(share, providedPassword)) {
        auth.recordFailedAttempt(clientKey);
        res.status(401).json({ error: 'Incorrect share password' });
        return;
      }
      auth.clearRateLimit(clientKey);
    }

    const found = files.getFileInfo(share.filePath);
    if (!found) {
      res.status(404).json({ error: 'Shared file is no longer available.' });
      return;
    }

    shares.recordDownload(share.token);
    res.setHeader('Cache-Control', 'no-store');
    streamFileDownload(res, found.absPath, found.item.name, found.item.size);
  };

  app.get('/api/public/share/:token/download', handlePublicShareDownload);
  app.post('/api/public/share/:token/download', handlePublicShareDownload);

  // Return clean JSON errors on /api instead of Express default HTML pages (e.g. malformed JSON or >256KB body)
  app.use('/api', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const errorObj = err as { status?: number; statusCode?: number; type?: string; message?: string };
    const status = errorObj.status || errorObj.statusCode || 500;
    if (errorObj.type === 'entity.too.large' || status === 413) {
      res.status(413).json({ error: 'Request payload is too large' });
      return;
    }
    if (errorObj.type === 'entity.parse.failed' || status === 400) {
      res.status(400).json({ error: 'Malformed JSON request body' });
      return;
    }
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: 'Internal server error' });
  });

  // Authenticated Selkies 60fps WebCodecs/WebSockets streaming proxy (/stream/*)
  const selkiesProxy = createSelkiesProxy(config, auth);
  selkiesProxy.mountHttp(app);

  // Static Portal UI
  app.use(express.static(publicDir, { index: 'index.html' }));

  const server = http.createServer(app);
  selkiesProxy.attachUpgrade(server);
  const { wss, closeAll } = attachVncWebSocketProxy(server, config, auth);

  const close = async () => {
    filePicker.closeAll();
    coreBridge.closeAll();
    for (const sseRes of activeSseResponses) {
      try {
        sseRes.end();
      } catch {
        // ignore already-closed response
      }
    }
    activeSseResponses.clear();
    selkiesProxy.closeAll();
    closeAll();
    files.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await serverClosed;
  };

  return { app, server, config, auth, files, shares, notifications, filePicker, coreBridge, close };
}
