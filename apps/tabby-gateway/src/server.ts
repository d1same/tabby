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
import { AuthManager, normalizeUsername } from './auth.js';
import { ClipboardBusyError, X11ClipboardBridge, MAX_CLIPBOARD_IMAGE_BYTES } from './clipboard.js';
import { loadGatewayConfig, type GatewayConfig } from './config.js';
import { CoreBridge, type CoreBridgeEvent } from './coreBridge.js';
import { FileVaultManager } from './files.js';
import { FilePickerHub } from './filePicker.js';
import { NotificationHub, type IncomingNotificationEvent } from './notifications.js';
import { isProxiedHttps, isTrustedProxyIp, normalizeRateLimitIp, resolveClientIp } from './ipUtils.js';
import { createSelkiesProxy } from './selkiesProxy.js';
import { ShareManager } from './shares.js';
import { attachVncWebSocketProxy, isAllowedFetchSite, isAllowedOrigin } from './vncProxy.js';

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

const SAFE_HOST_HEADER_RE = /^[a-z0-9.\[\]-]+(?::\d{1,5})?$/i;
// RFC 2046 multipart boundary: 1..70 safe characters (prevents O(N*M) Busboy search DoS and header crash)
const MULTIPART_BOUNDARY_RE = /^[A-Za-z0-9'()+_,\-./:=? ]{1,70}$/;

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function getClientKey(req: Request, config: GatewayConfig): string {
  return normalizeRateLimitIp(resolveClientIp(req, config));
}

function validateMultipartHeader(contentType: string | undefined): boolean {
  if (!contentType || typeof contentType !== 'string' || contentType.length > 512) return false;
  if (!/^multipart\/form-data\s*;/i.test(contentType.trim())) return false;
  const match = contentType.match(/;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) return false;
  const boundary = (match[1] ?? match[2] ?? '').trim();
  if (!boundary || boundary.length > 70) return false;
  return MULTIPART_BOUNDARY_RE.test(boundary);
}

function resolveRequestBaseUrl(req: Request, config: GatewayConfig): string {
  if (config.publicUrl) return config.publicUrl;
  const proto = isProxiedHttps(req, config) ? 'https' : 'http';
  const rawHost = (req.get('host') || '').split(',')[0].trim();
  const rawForwardedHost = isTrustedProxyIp(req.socket?.remoteAddress, config)
    ? (req.get('x-forwarded-host') || '').split(',')[0].trim()
    : '';
  const candidateHost =
    (rawHost && SAFE_HOST_HEADER_RE.test(rawHost) ? rawHost : '') ||
    (rawForwardedHost && SAFE_HOST_HEADER_RE.test(rawForwardedHost) ? rawForwardedHost : '') ||
    `localhost:${config.port}`;
  return `${proto}://${candidateHost}`;
}

function writeFileDurableWithBackup(filePath: string, data: string, mode = 0o600): void {
  const backupPath = `${filePath}.bak`;
  try {
    if (fs.existsSync(filePath)) {
      const existing = fs.readFileSync(filePath);
      if (existing.length > 0) {
        const bakTmp = `${backupPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        const bfd = fs.openSync(bakTmp, 'w', mode);
        try {
          fs.writeFileSync(bfd, existing);
          fs.fsyncSync(bfd);
        } finally {
          fs.closeSync(bfd);
        }
        fs.renameSync(bakTmp, backupPath);
      }
    }
  } catch {
    // non-fatal backup error
  }

  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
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
    app.set('trust proxy', (ip: string) => isTrustedProxyIp(ip, config));
  } else {
    app.set('trust proxy', false);
  }

  // Strict security headers + zero unsafe-inline CSP (frame-src 'self' hosts authenticated /stream/ Selkies iframe)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Permissions-Policy',
      'geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), microphone=(self), camera=(self), fullscreen=(self), autoplay=(self), display-capture=(self), clipboard-read=(self), clipboard-write=(self)'
    );
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; manifest-src 'self'; frame-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"
    );
    if (auth.isHttpsRequest(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Never allow Cloudflare or intermediate proxies to cache authenticated/dynamic /api responses
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  app.use(cookieParser());

  // CSRF & Cross-Site Origin guard for all state-changing API requests (runs BEFORE body parsing)
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    if (auth.isInternalRequest(req)) {
      next();
      return;
    }
    if (!isAllowedFetchSite(req)) {
      res.status(403).json({ error: 'Cross-site request blocked' });
      return;
    }
    if (!isAllowedOrigin(req, config)) {
      res.status(403).json({ error: 'Origin mismatch blocked' });
      return;
    }
    next();
  });

  // Skip JSON body parsing on GET/HEAD/OPTIONS and defer large 5MB/3MB parsers until AFTER auth middleware
  const generalJsonParser = express.json({ limit: '256kb' });
  const workspaceJsonParser = express.json({ limit: '5mb' });
  const clipboardJsonParser = express.json({ limit: '3mb' });
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    if (req.path === '/workspace' || req.path === '/clipboard/text') {
      next();
      return;
    }
    generalJsonParser(req, res, next);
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

  // Least-privilege helper ONLY for routes that internal loopback tabby-core genuinely calls (GET /api/files, POST /api/shares)
  const requireAuthOrInternal = (req: Request, res: Response, next: NextFunction) => {
    if (auth.isAuthorized(req) || auth.isInternalRequest(req)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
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
    res.json(auth.getRequestAuthStatus(req));
  });

  app.post(
    '/api/auth/setup',
    asyncRoute(async (req, res) => {
      const clientKey = `setup:${getClientKey(req, config)}`;
      const limit = auth.reserveRateAttempt(clientKey);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ error: `Too many setup attempts. Try again in ${limit.retryAfterSec}s.` });
        return;
      }

      const { username, password, pin, setupToken } = (req.body ?? {}) as {
        username?: string;
        password?: string;
        pin?: string;
        setupToken?: string;
      };

      if (auth.isSetupTokenRequired(req)) {
        const providedToken = req.get('x-tabby-setup-token') || setupToken;
        if (!auth.verifySetupToken(providedToken)) {
          res.status(403).json({
            error:
              'A valid first-run Setup Token is required for remote setup. Check your container logs or /data/config/.setup-token.',
          });
          return;
        }
      }

      try {
        const admin = await auth.setupAdmin(username ?? 'admin', password ?? '', pin);
        auth.clearRateLimit(clientKey);
        const session = auth.createSessionCookie(req, res, admin, false);
        res.json({ ok: true, status: auth.getRequestAuthStatus(req, session) });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Setup failed' });
      }
    })
  );

  app.post(
    '/api/auth/login',
    asyncRoute(async (req, res) => {
      if (config.authMode === 'pangolin') {
        const pUser = auth.getPangolinUser(req);
        if (!pUser || auth.isPangolinUserLocked(pUser)) {
          res.status(401).json({ error: 'Proxy authentication required' });
          return;
        }
      }

      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      const clientIp = getClientKey(req, config);
      const normUser = normalizeUsername(typeof username === 'string' ? username : '');
      const userIpKey = `login-user:${normUser || '_'}:${clientIp}`;
      const acctKey = `login-acct:${normUser || '_'}`;
      const ipKey = `login-ip:${clientIp}`;

      const userIpLimit = auth.reserveRateAttempt(userIpKey, 8);
      if (!userIpLimit.allowed) {
        res.setHeader('Retry-After', String(userIpLimit.retryAfterSec));
        res.status(429).json({ error: `Too many login attempts. Try again in ${userIpLimit.retryAfterSec}s.` });
        return;
      }
      const acctLimit = auth.reserveRateAttempt(acctKey, 16);
      if (!acctLimit.allowed) {
        auth.releaseRateAttempt(userIpKey);
        res.setHeader('Retry-After', String(acctLimit.retryAfterSec));
        res.status(429).json({ error: `Too many login attempts. Try again in ${acctLimit.retryAfterSec}s.` });
        return;
      }
      const ipLimit = auth.reserveRateAttempt(ipKey, 24);
      if (!ipLimit.allowed) {
        auth.releaseRateAttempt(userIpKey);
        auth.releaseRateAttempt(acctKey);
        res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
        res.status(429).json({ error: `Too many login attempts. Try again in ${ipLimit.retryAfterSec}s.` });
        return;
      }

      if (auth.needsSetup()) {
        auth.releaseRateAttempt(userIpKey);
        auth.releaseRateAttempt(acctKey);
        auth.releaseRateAttempt(ipKey);
        res.status(400).json({ error: 'Initial admin account setup is required first.' });
        return;
      }

      try {
        const user = await auth.authenticateUser(username ?? '', password ?? '');
        if (!user) {
          res.status(401).json({ error: 'Invalid username or password' });
          return;
        }

        // Clear only this user+IP bucket; release reservations on shared acct/IP buckets without wiping other failures
        auth.clearRateLimit(userIpKey);
        auth.releaseRateAttempt(acctKey);
        auth.releaseRateAttempt(ipKey);
        const session = auth.createSessionCookie(req, res, user, false);
        res.json({ ok: true, status: auth.getRequestAuthStatus(req, session) });
      } catch (err) {
        auth.releaseRateAttempt(userIpKey);
        auth.releaseRateAttempt(acctKey);
        auth.releaseRateAttempt(ipKey);
        res.status(503).json({ error: err instanceof Error ? err.message : 'Authentication busy' });
      }
    })
  );

  app.post('/api/auth/lock', (req, res) => {
    const session = auth.getRequestSession(req);
    if (config.authMode === 'pangolin') {
      const pangolinUser = auth.getPangolinUser(req);
      if (!pangolinUser) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      if (!auth.canLockPangolinUser(pangolinUser)) {
        res.status(400).json({
          error: 'Workspace lock in pangolin mode requires a configured Tabby user password or PIN (switch to hybrid mode or set TABBY_ADMIN_PASSWORD).',
        });
        return;
      }
      auth.lockPangolinUser(pangolinUser);
      if (session) auth.lockSession(session.sid);
      res.json({ ok: true, locked: true });
      return;
    }
    if (session) {
      auth.lockSession(session.sid);
      res.json({ ok: true, locked: true });
      return;
    }
    res.status(401).json({ error: 'Not authenticated' });
  });

  app.post(
    '/api/auth/unlock',
    asyncRoute(async (req, res) => {
      const clientIp = getClientKey(req, config);
      const ipKey = `unlock-ip:${clientIp}`;
      const { secret } = (req.body ?? {}) as { secret?: string };
      const session = auth.getRequestSession(req);

      if (config.authMode === 'pangolin' && (!session || !session.locked)) {
        const pangolinUser = auth.getPangolinUser(req);
        if (!pangolinUser || !auth.isPangolinUserLocked(pangolinUser)) {
          res.status(401).json({ error: 'Not locked or not authenticated' });
          return;
        }
        const normP = normalizeUsername(pangolinUser);
        const userKey = `unlock-pangolin:${normP}`;
        const ipLimit = auth.reserveRateAttempt(ipKey, 16);
        if (!ipLimit.allowed) {
          res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
          res.status(429).json({ error: `Too many attempts. Try again in ${ipLimit.retryAfterSec}s.` });
          return;
        }
        const userLimit = auth.reserveRateAttempt(userKey, 5);
        if (!userLimit.allowed) {
          auth.releaseRateAttempt(ipKey);
          res.setHeader('Retry-After', String(userLimit.retryAfterSec));
          res.status(429).json({ error: `Too many attempts. Try again in ${userLimit.retryAfterSec}s.` });
          return;
        }
        try {
          const ok = Boolean(secret) && (await auth.verifyPangolinUnlockSecret(pangolinUser, secret!));
          if (!ok) {
            res.status(401).json({ error: 'Incorrect password or PIN' });
            return;
          }
          auth.releaseRateAttempt(ipKey);
          auth.clearRateLimit(userKey);
          auth.unlockPangolinUser(pangolinUser);
          if (session) {
            auth.unlockAndRotateSession(req, res, session.sid);
          }
          res.json({ ok: true, locked: false });
          return;
        } catch (err) {
          auth.releaseRateAttempt(ipKey);
          auth.releaseRateAttempt(userKey);
          res.status(503).json({ error: err instanceof Error ? err.message : 'Authentication busy' });
          return;
        }
      }

      if (!session) {
        res.status(401).json({ error: 'Session expired. Please sign in again.' });
        return;
      }
      if (!session.locked) {
        res.status(400).json({ error: 'Session is not locked' });
        return;
      }

      const userIpKey = `unlock-user:${session.userId}:${clientIp}`;
      const ipLimit = auth.reserveRateAttempt(ipKey, 16);
      if (!ipLimit.allowed) {
        res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
        res.status(429).json({ error: `Too many attempts. Try again in ${ipLimit.retryAfterSec}s.` });
        return;
      }
      const userIpLimit = auth.reserveRateAttempt(userIpKey, 8);
      if (!userIpLimit.allowed) {
        auth.releaseRateAttempt(ipKey);
        res.setHeader('Retry-After', String(userIpLimit.retryAfterSec));
        res.status(429).json({ error: `Too many attempts. Try again in ${userIpLimit.retryAfterSec}s.` });
        return;
      }

      // Serialize unlock attempts per session so concurrent bursts cannot exceed MAX_UNLOCK_FAILURES_PER_SESSION
      if (!auth.tryBeginSessionUnlock(session.sid)) {
        auth.releaseRateAttempt(ipKey);
        auth.releaseRateAttempt(userIpKey);
        res.status(429).json({ error: 'Unlock already in progress — please wait' });
        return;
      }

      try {
        if (!secret || !(await auth.verifyUnlockSecret(session.userId, secret))) {
          const failure = auth.recordFailedSessionUnlock(session.sid);
          if (failure.revoked) {
            auth.clearSessionCookie(res, req);
            res.status(401).json({ error: 'Too many incorrect unlock attempts — session revoked. Please sign in again.' });
            return;
          }
          res.status(401).json({ error: 'Incorrect password or PIN' });
          return;
        }
      } catch (err) {
        auth.releaseRateAttempt(ipKey);
        auth.releaseRateAttempt(userIpKey);
        res.status(503).json({ error: err instanceof Error ? err.message : 'Authentication busy' });
        return;
      } finally {
        auth.endSessionUnlock(session.sid);
      }

      auth.releaseRateAttempt(ipKey);
      auth.clearRateLimit(userIpKey);
      if (config.authMode === 'pangolin') {
        const pangolinUser = auth.getPangolinUser(req);
        if (pangolinUser) auth.unlockPangolinUser(pangolinUser);
      }
      const rotated = auth.unlockAndRotateSession(req, res, session.sid);
      if (!rotated) {
        res.status(401).json({ error: 'Session expired. Please sign in again.' });
        return;
      }
      res.json({ ok: true, locked: false });
    })
  );

  app.post('/api/auth/logout', (req, res) => {
    const session = auth.getRequestSession(req);
    if (session) {
      auth.revokeSession(session.sid);
    }
    if (config.authMode === 'pangolin') {
      const pangolinUser = auth.getPangolinUser(req);
      if (pangolinUser) {
        auth.revokePangolinStreams(pangolinUser);
        if (auth.canLockPangolinUser(pangolinUser)) {
          auth.lockPangolinUser(pangolinUser);
        }
      }
    }
    auth.clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.post(
    '/api/auth/credentials',
    requireAuth,
    asyncRoute(async (req, res) => {
      const session = auth.getRequestSession(req);
      if (!session) {
        res.status(401).json({ error: 'Active session required' });
        return;
      }
      const clientKey = `creds:${session.userId}:${getClientKey(req, config)}`;
      const limit = auth.reserveRateAttempt(clientKey);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ error: `Too many password attempts. Try again in ${limit.retryAfterSec}s.` });
        return;
      }
      const { currentPassword, newPassword, newPin } = (req.body ?? {}) as {
        currentPassword?: string;
        newPassword?: string;
        newPin?: string | null;
      };
      try {
        const updatedUser = await auth.changeCredentials(session.userId, currentPassword ?? '', newPassword, newPin);
        auth.clearRateLimit(clientKey);
        if (newPassword !== undefined) {
          shares.revokeForUser(session.userId);
          // Re-issue a fresh rotated session for this device after invalidating all prior sessions
          auth.createSessionCookie(req, res, updatedUser, false);
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
      }
    })
  );

  // --- Admin User Management Routes (each user has their own login) ---
  app.get('/api/users', requireAdmin, (_req, res) => {
    res.json({ users: auth.listUsers() });
  });

  app.post(
    '/api/users',
    requireAdmin,
    asyncRoute(async (req, res) => {
      const { username, password, role, pin } = (req.body ?? {}) as {
        username?: string;
        password?: string;
        role?: UserRole;
        pin?: string;
      };
      try {
        const user = await auth.createUser(username ?? '', password ?? '', role ?? 'user', pin);
        res.status(201).json({ ok: true, user });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create user' });
      }
    })
  );

  app.patch('/api/users/:id', requireAdmin, (req, res) => {
    const actor = auth.getRequestActor(req);
    const { disabled } = (req.body ?? {}) as { disabled?: boolean };
    const targetId = String(req.params.id ?? '');
    try {
      const user = auth.setUserDisabled(targetId, Boolean(disabled), actor?.userId ?? '');
      if (disabled) {
        shares.revokeForUser(targetId);
      }
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update user' });
    }
  });

  app.delete('/api/users/:id', requireAdmin, (req, res) => {
    const actor = auth.getRequestActor(req);
    const targetId = String(req.params.id ?? '');
    try {
      auth.deleteUser(targetId, actor?.userId ?? '');
      shares.revokeForUser(targetId);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete user' });
    }
  });

  // --- Workspace Layout Sync Routes (apps, websites, icons, workspaces — NEVER cookies or passwords) ---
  const workspaceFilePath = path.join(config.configDir, 'workspace.json');
  const VALID_PARTITION_RE = /^persist:[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

  const isSafeHttpUrl = (raw: unknown): boolean => {
    if (typeof raw !== 'string' || raw.length > 4096) return false;
    try {
      const u = new URL(raw);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const isSafeCustomIconUrl = (raw: unknown): raw is string => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 400_000) return false;
    // Allow only embedded image data URLs (prevents remote icon tracking/SSRF in renderer)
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
          .map((st, idx) => {
            const stBadgeTag =
              typeof st.badgeTag === 'string'
                ? st.badgeTag.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3)
                : '';
            return {
              id: String(st.id ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 48),
              name: String(st.name ?? '').trim().slice(0, 32),
              iconKey: String(st.iconKey ?? 'mail').trim().slice(0, 40) || 'mail',
              accentColor:
                typeof st.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(st.accentColor)
                  ? st.accentColor
                  : '#38BDF8',
              ...(stBadgeTag ? { badgeTag: stBadgeTag } : {}),
              ...(st.keepAlive === false ? { keepAlive: false } : {}),
              order: Number.isFinite(Number(st.order)) ? Number(st.order) : idx,
            };
          })
          .filter((st) => st.id && st.name)
      : undefined;

    const allowedSleep = new Set([0, 15, 30, 60, 120]);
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
      autoStartMailAndChats: input.autoStartMailAndChats !== false,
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

  const requireWorkspaceAdmin = (req: Request, res: Response, next: NextFunction) => {
    if (auth.isAdmin(req)) {
      next();
      return;
    }
    const syncUser = auth.verifySyncToken(req);
    if (syncUser) {
      if (syncUser.role === 'admin') {
        next();
        return;
      }
      res.status(403).json({ error: 'Admin privileges required to modify shared workspace' });
      return;
    }
    if (auth.isAuthorized(req)) {
      res.status(403).json({ error: 'Admin privileges required to modify shared workspace' });
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };

  app.post(
    '/api/workspace/pair',
    asyncRoute(async (req, res) => {
      if (config.authMode === 'pangolin') {
        const pUser = auth.getPangolinUser(req);
        if (!pUser || auth.isPangolinUserLocked(pUser)) {
          res.status(401).json({ error: 'Proxy authentication required' });
          return;
        }
      }
      const { username, password, deviceName } = (req.body ?? {}) as {
        username?: string;
        password?: string;
        deviceName?: string;
      };
      const clientIp = getClientKey(req, config);
      const normUser = normalizeUsername(typeof username === 'string' ? username : '');
      const userIpKey = `login-user:${normUser || '_'}:${clientIp}`;
      const acctKey = `login-acct:${normUser || '_'}`;
      const ipKey = `login-ip:${clientIp}`;

      const userIpLimit = auth.reserveRateAttempt(userIpKey, 8);
      if (!userIpLimit.allowed) {
        res.setHeader('Retry-After', String(userIpLimit.retryAfterSec));
        res.status(429).json({ error: `Too many login attempts. Try again in ${userIpLimit.retryAfterSec}s.` });
        return;
      }
      const acctLimit = auth.reserveRateAttempt(acctKey, 16);
      if (!acctLimit.allowed) {
        auth.releaseRateAttempt(userIpKey);
        res.setHeader('Retry-After', String(acctLimit.retryAfterSec));
        res.status(429).json({ error: `Too many login attempts. Try again in ${acctLimit.retryAfterSec}s.` });
        return;
      }
      const ipLimit = auth.reserveRateAttempt(ipKey, 24);
      if (!ipLimit.allowed) {
        auth.releaseRateAttempt(userIpKey);
        auth.releaseRateAttempt(acctKey);
        res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
        res.status(429).json({ error: `Too many login attempts. Try again in ${ipLimit.retryAfterSec}s.` });
        return;
      }

      if (auth.needsSetup()) {
        auth.releaseRateAttempt(userIpKey);
        auth.releaseRateAttempt(acctKey);
        auth.releaseRateAttempt(ipKey);
        res.status(400).json({ error: 'Please complete initial setup on your Tabby server first.' });
        return;
      }
      try {
        const user = await auth.authenticateUser(username ?? '', password ?? '');
        if (!user) {
          res.status(401).json({ error: 'Invalid username or password' });
          return;
        }
        auth.clearRateLimit(userIpKey);
        auth.releaseRateAttempt(acctKey);
        auth.releaseRateAttempt(ipKey);
        const { token, id } = auth.createSyncToken(user, deviceName);
        const workspace = readWorkspaceFile();
        res.json({
          ok: true,
          token,
          tokenId: id,
          username: user.username,
          workspace,
          updatedAt: workspace?.updatedAt ?? null,
        });
      } catch (err) {
        auth.releaseRateAttempt(userIpKey);
        auth.releaseRateAttempt(acctKey);
        auth.releaseRateAttempt(ipKey);
        res.status(503).json({ error: err instanceof Error ? err.message : 'Authentication busy' });
      }
    })
  );

  app.post('/api/workspace/unpair', (req, res) => {
    const revoked = auth.revokeSyncToken(req);
    res.json({ ok: true, revoked });
  });

  app.get('/api/workspace/tokens', requireAuth, (req, res) => {
    const actor = auth.getRequestActor(req);
    if (!actor) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    res.json({ tokens: auth.listSyncTokens(actor.userId, actor.role === 'admin') });
  });

  app.delete('/api/workspace/tokens/:id', requireAuth, (req, res) => {
    const actor = auth.getRequestActor(req);
    if (!actor) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const revoked = auth.revokeSyncTokenById(String(req.params.id ?? ''), actor.userId, actor.role === 'admin');
    if (!revoked) {
      res.status(404).json({ error: 'Sync token not found' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/workspace', requireWorkspaceAuth, (_req, res) => {
    const workspace = readWorkspaceFile();
    res.json({
      workspace,
      updatedAt: workspace?.updatedAt ?? null,
    });
  });

  app.put('/api/workspace', requireWorkspaceAdmin, workspaceJsonParser, (req, res) => {
    const body = (req.body ?? {}) as { workspace?: unknown; baseUpdatedAt?: string };
    const sanitized = sanitizeWorkspacePayload(body.workspace ?? req.body);
    if (!sanitized) {
      res.status(400).json({ error: 'Invalid workspace payload' });
      return;
    }
    // Optimistic concurrency guard: if client supplies baseUpdatedAt and server changed meanwhile, return 409 with latest
    if (typeof body.baseUpdatedAt === 'string' && body.baseUpdatedAt) {
      const existing = readWorkspaceFile();
      if (existing?.updatedAt && existing.updatedAt !== body.baseUpdatedAt) {
        res.status(409).json({
          error: 'Workspace changed on server since last sync',
          workspace: existing,
          updatedAt: existing.updatedAt,
        });
        return;
      }
    }
    writeFileDurableWithBackup(workspaceFilePath, JSON.stringify(sanitized, null, 2), 0o600);
    if (sanitized.updatedAt) {
      coreBridge.dispatchWorkspaceUpdated(sanitized.updatedAt);
    }
    res.json({ ok: true, updatedAt: sanitized.updatedAt });
  });

  const streamFileDownload = (
    res: Response,
    absPath: string,
    fileName: string,
    size: number,
    actor?: { trackedSids: string[]; trackedUserIds: string[] } | null
  ) => {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(size));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`
    );
    const stream = fs.createReadStream(absPath);
    let unsubRevoke: (() => void) | null = null;
    const cleanup = () => {
      if (unsubRevoke) {
        unsubRevoke();
        unsubRevoke = null;
      }
    };
    if (actor && (actor.trackedSids.length > 0 || actor.trackedUserIds.length > 0)) {
      unsubRevoke = auth.onSessionRevoked(({ sid, userId }) => {
        const sidMatch = Boolean(sid && actor.trackedSids.includes(sid));
        const userMatch = Boolean(userId && actor.trackedUserIds.includes(userId));
        if (sidMatch || userMatch) {
          cleanup();
          stream.destroy();
          if (!res.destroyed) res.destroy();
        }
      });
    }
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.status(404).json({ error: 'File is no longer available' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    stream.on('close', cleanup);
    res.on('close', () => {
      cleanup();
      if (!res.writableEnded) stream.destroy();
    });
    stream.pipe(res);
  };

  const activeSseResponses = new Set<Response>();
  const activeSseCountByUser = new Map<string, number>();

  const registerSseSlot = (userId: string): (() => void) | null => {
    const current = activeSseCountByUser.get(userId) || 0;
    if (current >= config.maxVncConnectionsPerUser) {
      return null;
    }
    activeSseCountByUser.set(userId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (activeSseCountByUser.get(userId) || 1) - 1;
      if (next <= 0) activeSseCountByUser.delete(userId);
      else activeSseCountByUser.set(userId, next);
    };
  };

  // --- File Vault Routes ---
  app.get('/api/files', requireAuthOrInternal, (req, res) => {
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
    const actor = auth.getRequestActor(req);
    if (!actor) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const releaseSlot = registerSseSlot(actor.userId);
    if (!releaseSlot) {
      res.status(429).json({ error: 'Too many active event streams' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    activeSseResponses.add(res);

    let closed = false;
    let heartbeat: NodeJS.Timeout | null = null;
    let unsubRevoke: (() => void) | null = null;
    let unsubscribePicker: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSseResponses.delete(res);
      releaseSlot();
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubRevoke) {
        unsubRevoke();
        unsubRevoke = null;
      }
      if (unsubscribePicker) {
        unsubscribePicker();
        unsubscribePicker = null;
      }
      files.off('changed', sendUpdate);
    };

    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };

    const closeStream = () => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    };

    const sendUpdate = () => {
      safeWrite(`event: files\ndata: ${JSON.stringify({ updatedAt: Date.now() })}\n\n`);
    };

    unsubscribePicker = filePicker.subscribe((evt) => {
      safeWrite(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
    });

    unsubRevoke = auth.onSessionRevoked(({ sid, userId }) => {
      const sidMatch = Boolean(sid && actor.trackedSids.includes(sid));
      const userMatch = Boolean(userId && actor.trackedUserIds.includes(userId));
      if (sidMatch || userMatch) {
        closeStream();
      }
    });

    heartbeat = setInterval(() => {
      if (!actor.trackedSids.every((s) => auth.isSessionActive(s))) {
        closeStream();
        return;
      }
      safeWrite(': heartbeat\n\n');
    }, 25_000);

    files.on('changed', sendUpdate);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  app.post('/api/files/upload', requireAuth, (req, res) => {
    const actor = auth.getRequestActor(req);
    if (!actor) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const targetFolder =
      typeof req.query.folder === 'string' && req.query.folder.trim() ? req.query.folder.trim() : 'Uploads';

    try {
      files.resolveSafePath(targetFolder);
    } catch {
      res.status(400).json({ error: 'Invalid upload folder' });
      return;
    }

    if (!validateMultipartHeader(req.headers['content-type'])) {
      res.status(400).json({ error: 'Expected valid multipart/form-data upload with RFC 2046 boundary' });
      return;
    }

    let busboy: ReturnType<typeof Busboy>;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: {
          fileSize: config.maxUploadBytes,
          files: 25,
          fields: 20,
          parts: 45,
          headerPairs: 64,
        },
      });
    } catch {
      res.status(400).json({ error: 'Expected multipart/form-data upload' });
      return;
    }

    const uploaded: VaultFileItem[] = [];
    const stagedWrites = new Map<string, fs.WriteStream>();
    const stagedCompleted: Array<{ stagedPath: string; fileName: string }> = [];
    const writePromises: Promise<void>[] = [];
    let uploadError: string | null = null;
    let uploadStatusCode = 400;
    let finished = false;
    let aborted = false;

    const cleanupStaged = () => {
      for (const [stagedPath, stream] of stagedWrites.entries()) {
        stream.destroy();
        try {
          fs.unlinkSync(stagedPath);
        } catch {
          // ignore
        }
      }
      stagedWrites.clear();
      for (const item of stagedCompleted) {
        try {
          fs.unlinkSync(item.stagedPath);
        } catch {
          // ignore
        }
      }
      stagedCompleted.length = 0;
    };

    const unsubRevoke = auth.onSessionRevoked(({ sid, userId }) => {
      const sidMatch = Boolean(sid && actor.trackedSids.includes(sid));
      const userMatch = Boolean(userId && actor.trackedUserIds.includes(userId));
      if ((sidMatch || userMatch) && !finished) {
        aborted = true;
        finished = true;
        uploadError = 'Session locked or revoked during upload';
        uploadStatusCode = 401;
        req.unpipe(busboy);
        busboy.destroy();
        cleanupStaged();
        if (!res.headersSent) {
          res.status(401).json({ error: uploadError });
        }
      }
    });

    res.on('close', () => {
      unsubRevoke();
      if (!finished) {
        aborted = true;
        req.unpipe(busboy);
        busboy.destroy();
        cleanupStaged();
      }
    });

    busboy.on('file', (_fieldName, stream, info) => {
      stream.on('error', (err) => {
        uploadError = err instanceof Error ? err.message : 'File part stream error';
        uploadStatusCode = 400;
      });

      if (finished || aborted) {
        stream.resume();
        return;
      }

      const rawFilename = info.filename || 'upload.bin';
      let stagedPath: string;
      try {
        stagedPath = files.createStagedUploadPath();
      } catch (err) {
        uploadError = err instanceof Error ? err.message : 'Could not allocate staging file';
        uploadStatusCode = 500;
        stream.resume();
        return;
      }

      const out = fs.createWriteStream(stagedPath);
      stagedWrites.set(stagedPath, out);
      let truncated = false;
      let streamFailed = false;

      stream.on('limit', () => {
        truncated = true;
        uploadError = `File exceeds maximum size limit of ${Math.round(config.maxUploadBytes / (1024 * 1024))} MB`;
        uploadStatusCode = 413;
      });
      stream.on('error', () => {
        streamFailed = true;
        out.destroy();
      });

      const done = new Promise<void>((resolve) => {
        let settled = false;
        const finishOne = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        out.on('finish', () => {
          stagedWrites.delete(stagedPath);
          if (truncated || streamFailed || aborted) {
            try {
              fs.unlinkSync(stagedPath);
            } catch {
              // ignore cleanup failure
            }
          } else {
            stagedCompleted.push({ stagedPath, fileName: rawFilename });
          }
          finishOne();
        });
        out.on('error', (err) => {
          stagedWrites.delete(stagedPath);
          try {
            fs.unlinkSync(stagedPath);
          } catch {
            // ignore cleanup failure
          }
          if (!uploadError) {
            uploadError = err.message;
            uploadStatusCode = 500;
          }
          finishOne();
        });
        out.on('close', finishOne);
      });

      writePromises.push(done);
      stream.pipe(out);
    });

    busboy.on('error', (err) => {
      if (finished) return;
      uploadError = err instanceof Error ? err.message : 'Upload stream error';
      uploadStatusCode = 400;
      finished = true;
      aborted = true;
      unsubRevoke();
      req.unpipe(busboy);
      busboy.destroy();
      cleanupStaged();
      if (!res.headersSent) {
        res.status(uploadStatusCode).json({ error: uploadError, uploaded });
      }
    });

    busboy.on('finish', () => {
      if (finished) return;
      finished = true;
      Promise.all(writePromises)
        .then(() => {
          unsubRevoke();
          if (res.headersSent) {
            cleanupStaged();
            return;
          }
          if (aborted || !actor.trackedSids.every((s) => auth.isSessionActive(s))) {
            cleanupStaged();
            res.status(401).json({ error: 'Session locked or expired during upload' });
            return;
          }
          if (uploadError) {
            cleanupStaged();
            res.status(uploadStatusCode).json({ error: uploadError, uploaded });
            return;
          }
          // Atomically commit completed staged files into the File Vault only after upload succeeds
          for (const entry of stagedCompleted) {
            try {
              const committed = files.commitStagedFile(entry.stagedPath, targetFolder, entry.fileName);
              const infoRes = files.getFileInfo(committed.relPath);
              if (infoRes) uploaded.push(infoRes.item);
            } catch (err) {
              try {
                fs.unlinkSync(entry.stagedPath);
              } catch {
                // ignore
              }
              uploadError = err instanceof Error ? err.message : 'Failed to finalize uploaded file';
              uploadStatusCode = 500;
            }
          }
          stagedCompleted.length = 0;
          if (uploadError) {
            res.status(uploadStatusCode).json({ error: uploadError, uploaded });
            return;
          }
          files.notifyChanged();
          res.status(201).json({ ok: true, files: uploaded });
        })
        .catch(() => {
          unsubRevoke();
          cleanupStaged();
          if (!res.headersSent) {
            res.status(500).json({ error: 'Upload finalization failed' });
          }
        });
    });

    req.pipe(busboy);
  });

  app.get('/api/files/download', requireAuth, (req, res) => {
    const actor = auth.getRequestActor(req);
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
      streamFileDownload(res, found.absPath, found.item.name, found.item.size, actor);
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
  app.post(
    '/api/file-picker/request',
    asyncRoute(async (req, res) => {
      if (!auth.isInternalRequest(req)) {
        res.status(403).json({ error: 'Internal loopback token required' });
        return;
      }
      res.setTimeout(310_000);
      const body = (req.body ?? {}) as {
        serviceId?: string;
        serviceName?: string;
        origin?: string;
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
        origin: body.origin,
        multiple: Boolean(body.multiple),
        accept: body.accept,
        signal: ac.signal,
      });
      if (!res.headersSent) {
        res.json(result);
      }
    })
  );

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

  // Internal loopback-only notification when tabby-core auto-clears a sensitive vault clipboard secret
  app.post('/api/internal/clipboard-cleared', (req, res) => {
    if (!auth.isInternalRequest(req)) {
      res.status(403).json({ error: 'Internal loopback token required' });
      return;
    }
    filePicker.emitClipboardCleared();
    res.status(202).json({ ok: true });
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

  app.post(
    '/api/shares',
    requireAuthOrInternal,
    asyncRoute(async (req, res) => {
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
      const actor = auth.isInternalRequest(req) ? null : auth.getRequestActor(req);
      try {
        const found = files.getFileInfo(filePath);
        if (!found) {
          res.status(404).json({ error: 'File not found' });
          return;
        }
        const pinnedDev = found.stat.dev;
        const pinnedIno = found.stat.ino;
        const baseUrl = resolveRequestBaseUrl(req, config);
        const record = await shares.createShare(
          {
            filePath: found.item.path,
            fileName: found.item.name,
            createdByUserId: actor?.userId ?? null,
            fileStat: found.stat,
            verifyStillValid: () => {
              if (actor && !actor.trackedSids.every((s) => auth.isSessionActive(s))) {
                return false;
              }
              const latest = files.getFileInfo(found.item.path);
              return Boolean(latest && latest.stat.dev === pinnedDev && latest.stat.ino === pinnedIno);
            },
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
    })
  );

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
  app.get(
    '/api/clipboard',
    requireAuth,
    asyncRoute(async (_req, res) => {
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });
      try {
        const result = await clipboardBridge.readClipboard(ac.signal);
        if (res.writableEnded || res.destroyed) return;
        if (result.kind === 'image') {
          res.setHeader('Content-Type', 'image/png');
          res.setHeader('X-Tabby-Clipboard-Kind', 'image');
          res.send(result.data);
          return;
        }
        res.setHeader('X-Tabby-Clipboard-Kind', result.kind);
        res.json(result);
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        if (err instanceof ClipboardBusyError) {
          res.status(429).json({ error: err.message });
          return;
        }
        res.json({ kind: 'empty' });
      }
    })
  );

  app.post(
    '/api/clipboard/text',
    requireAuth,
    clipboardJsonParser,
    asyncRoute(async (req, res) => {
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
    })
  );

  app.post(
    '/api/clipboard/image',
    requireAuth,
    express.raw({ type: 'image/png', limit: MAX_CLIPBOARD_IMAGE_BYTES }),
    asyncRoute(async (req, res) => {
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
    })
  );

  app.post(
    '/api/clipboard/files',
    requireAuth,
    asyncRoute(async (req, res) => {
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
    })
  );

  // --- Incoming Notifications & MFA / OTP Push Relay ---
  app.post('/api/notifications/emit', (req, res) => {
    // Strictly internal loopback-only endpoint from tabby-core (prevents external spoofed MFA popups)
    if (!auth.isInternalRequest(req)) {
      res.status(403).json({ error: 'Internal relay only' });
      return;
    }
    const { notifId, serviceId, serviceName, title, body, otpCode, otpEligible } = (req.body ?? {}) as {
      notifId?: string;
      serviceId?: string;
      serviceName?: string;
      title?: string;
      body?: string;
      otpCode?: string | null;
      otpEligible?: boolean;
    };
    const event = notifications.publish({ notifId, serviceId, serviceName, title, body, otpCode, otpEligible });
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

    let closed = false;
    let heartbeat: NodeJS.Timeout | null = null;
    let unsub: (() => void) | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSseResponses.delete(res);
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
    };
    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };

    safeWrite(': connected\n\n');
    unsub = coreBridge.subscribe((evt: CoreBridgeEvent) => {
      safeWrite(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`);
    });
    heartbeat = setInterval(() => {
      safeWrite(': heartbeat\n\n');
    }, 25_000);

    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  app.get('/api/notifications/recent', requireAuth, (_req, res) => {
    res.json({ notifications: notifications.getRecent() });
  });

  app.post('/api/notifications/clear', requireAuth, (_req, res) => {
    notifications.clearRecent();
    res.json({ ok: true });
  });

  app.get('/api/notifications/events', requireAuth, (req, res) => {
    const actor = auth.getRequestActor(req);
    if (!actor) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const releaseSlot = registerSseSlot(actor.userId);
    if (!releaseSlot) {
      res.status(429).json({ error: 'Too many active event streams' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    activeSseResponses.add(res);

    let closed = false;
    let heartbeat: NodeJS.Timeout | null = null;
    let unsubRevoke: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSseResponses.delete(res);
      releaseSlot();
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubRevoke) {
        unsubRevoke();
        unsubRevoke = null;
      }
      notifications.off('notification', onNotif);
    };

    const safeWrite = (chunk: string) => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };

    const closeStream = () => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    };

    const onNotif = (event: IncomingNotificationEvent) => {
      safeWrite(`event: notification\ndata: ${JSON.stringify(event)}\n\n`);
    };

    unsubRevoke = auth.onSessionRevoked(({ sid, userId }) => {
      const sidMatch = Boolean(sid && actor.trackedSids.includes(sid));
      const userMatch = Boolean(userId && actor.trackedUserIds.includes(userId));
      if (sidMatch || userMatch) {
        closeStream();
      }
    });

    heartbeat = setInterval(() => {
      if (!actor.trackedSids.every((s) => auth.isSessionActive(s))) {
        closeStream();
        return;
      }
      safeWrite(': heartbeat\n\n');
    }, 25_000);

    notifications.on('notification', onNotif);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  // --- Public Share Download Routes ---
  app.get('/s/:token', (_req, res) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"
    );
    res.sendFile(path.join(publicDir, 'share.html'));
  });

  app.get('/api/public/share/:token', (req, res) => {
    const metaKey = `share-meta:${getClientKey(req, config)}`;
    const metaLimit = auth.checkRateLimit(metaKey, 40);
    if (!metaLimit.allowed) {
      res.setHeader('Retry-After', String(metaLimit.retryAfterSec));
      res.status(429).json({ error: `Too many share lookups. Try again in ${metaLimit.retryAfterSec}s.` });
      return;
    }

    const token = String(req.params.token ?? '');
    const share = shares.getValidShare(token);
    if (!share) {
      auth.recordFailedAttempt(metaKey);
      res.status(404).json({ error: 'This share link is invalid or has expired.' });
      return;
    }
    const found = files.getFileInfo(share.filePath);
    if (!found || !shares.isMatchingFile(share, found.stat)) {
      shares.revokeShare(share.token);
      res.status(404).json({ error: 'Shared file is no longer available.' });
      return;
    }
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

  const handlePublicShareDownload = asyncRoute(async (req: Request, res: Response) => {
    if (req.method === 'HEAD') {
      res.status(405).json({ error: 'HEAD is not supported on share downloads' });
      return;
    }

    // Prevent cross-site subresource requests (<img>, <script>, fetch) from burning single-use GET downloads
    if (req.method === 'GET') {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      const fetchMode = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none' && fetchMode !== 'navigate') {
        res.status(403).json({ error: 'Cross-site subresource share download blocked' });
        return;
      }
    }

    const metaKey = `share-meta:${getClientKey(req, config)}`;
    const metaLimit = auth.checkRateLimit(metaKey, 40);
    if (!metaLimit.allowed) {
      res.setHeader('Retry-After', String(metaLimit.retryAfterSec));
      res.status(429).json({ error: `Too many share lookups. Try again in ${metaLimit.retryAfterSec}s.` });
      return;
    }

    const token = String(req.params.token ?? '');
    const share = shares.getValidShare(token);
    if (!share) {
      auth.recordFailedAttempt(metaKey);
      res.status(404).json({ error: 'This share link is invalid or has expired.' });
      return;
    }

    if (share.passwordHash) {
      if (req.method !== 'POST') {
        res.status(405).json({ error: 'Password-protected shares require POST download' });
        return;
      }
      const clientKey = `share:${token}:${getClientKey(req, config)}`;
      const globalTokenKey = `share-token:${token}`;
      const limit = auth.reserveRateAttempt(clientKey, 8);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.status(429).json({ error: `Too many password attempts. Try again in ${limit.retryAfterSec}s.` });
        return;
      }
      const tokenLimit = auth.reserveRateAttempt(globalTokenKey, 20);
      if (!tokenLimit.allowed) {
        auth.releaseRateAttempt(clientKey);
        res.setHeader('Retry-After', String(tokenLimit.retryAfterSec));
        res.status(429).json({ error: `Too many password attempts. Try again in ${tokenLimit.retryAfterSec}s.` });
        return;
      }
      const providedPassword = (req.body as { password?: string } | undefined)?.password;
      try {
        if (!(await shares.verifyPassword(share, providedPassword))) {
          res.status(401).json({ error: 'Incorrect share password' });
          return;
        }
      } catch (err) {
        auth.releaseRateAttempt(clientKey);
        auth.releaseRateAttempt(globalTokenKey);
        res.status(503).json({ error: err instanceof Error ? err.message : 'Authentication busy' });
        return;
      }
      auth.clearRateLimit(clientKey);
      auth.releaseRateAttempt(globalTokenKey);
    }

    const found = files.getFileInfo(share.filePath);
    if (!found || !shares.tryConsumeDownload(share.token, found.stat)) {
      res.status(404).json({ error: 'This share link is invalid, exhausted, or the file changed.' });
      return;
    }

    streamFileDownload(res, found.absPath, found.item.name, found.item.size);
  });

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

  // Cleanly reject any unrecognized WebSocket upgrade path instead of leaking an open socket
  server.on('upgrade', (req, socket) => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath === '/vnc/ws' || urlPath === '/stream' || urlPath.startsWith('/stream/')) {
      return;
    }
    if (!socket.destroyed) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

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
