import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import Busboy from 'busboy';
import type { VaultFileItem } from '@tabby/shared';
import { AuthManager } from './auth.js';
import { loadGatewayConfig, type GatewayConfig } from './config.js';
import { FileVaultManager } from './files.js';
import { ShareManager } from './shares.js';
import { attachVncWebSocketProxy } from './vncProxy.js';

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
  close: () => Promise<void>;
}

function getClientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function resolveRequestBaseUrl(req: Request, config: GatewayConfig): string {
  if (config.publicUrl) return config.publicUrl;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const host = (req.get('x-forwarded-host') || req.get('host') || `localhost:${config.port}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function checkTcpReachable(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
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

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  app.use(cookieParser());
  app.use(express.json({ limit: '2mb' }));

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

  // --- Health ---
  app.get('/api/health', async (_req, res) => {
    const displayOnline = await checkTcpReachable(config.vncHost, config.vncPort);
    res.json({
      status: 'ok',
      displayOnline,
      authMode: config.authMode,
      timestamp: new Date().toISOString(),
    });
  });

  // --- Auth Routes ---
  app.get('/api/auth/status', (req, res) => {
    res.json(auth.getRequestAuthStatus(req));
  });

  app.post('/api/auth/setup', (req, res) => {
    const { password, pin } = (req.body ?? {}) as { password?: string; pin?: string };
    try {
      auth.setupPassword(password ?? '', pin);
      auth.setSessionCookie(req, res, false);
      res.json({ ok: true, status: auth.getRequestAuthStatus(req) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Setup failed' });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    const clientKey = getClientKey(req);
    const limit = auth.checkRateLimit(clientKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({ error: `Too many login attempts. Try again in ${limit.retryAfterSec}s.` });
      return;
    }

    if (auth.needsSetup()) {
      res.status(400).json({ error: 'Initial password setup is required first.' });
      return;
    }

    const { password } = (req.body ?? {}) as { password?: string };
    if (!password || !auth.verifyPassword(password)) {
      auth.recordFailedAttempt(clientKey);
      res.status(401).json({ error: 'Invalid password' });
      return;
    }

    auth.clearRateLimit(clientKey);
    auth.setSessionCookie(req, res, false);
    res.json({ ok: true, status: auth.getRequestAuthStatus(req) });
  });

  app.post('/api/auth/lock', (req, res) => {
    const status = auth.getRequestAuthStatus(req);
    if (!status.authenticated) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    auth.setSessionCookie(req, res, true);
    res.json({ ok: true, locked: true });
  });

  app.post('/api/auth/unlock', (req, res) => {
    const clientKey = getClientKey(req);
    const limit = auth.checkRateLimit(clientKey);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({ error: `Too many attempts. Try again in ${limit.retryAfterSec}s.` });
      return;
    }

    const { secret } = (req.body ?? {}) as { secret?: string };
    if (config.authMode === 'pangolin' && !secret) {
      // In pangolin mode without a configured PIN/password, unlock directly
      auth.setSessionCookie(req, res, false);
      res.json({ ok: true, locked: false });
      return;
    }

    if (!secret || !auth.verifyUnlockSecret(secret)) {
      auth.recordFailedAttempt(clientKey);
      res.status(401).json({ error: 'Incorrect password or PIN' });
      return;
    }

    auth.clearRateLimit(clientKey);
    auth.setSessionCookie(req, res, false);
    res.json({ ok: true, locked: false });
  });

  app.post('/api/auth/logout', (_req, res) => {
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.post('/api/auth/credentials', requireAuth, (req, res) => {
    const { currentPassword, newPassword, newPin } = (req.body ?? {}) as {
      currentPassword?: string;
      newPassword?: string;
      newPin?: string | null;
    };
    try {
      auth.changeCredentials(currentPassword ?? '', newPassword, newPin);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Update failed' });
    }
  });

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
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendUpdate = () => {
      res.write(`event: files\ndata: ${JSON.stringify({ updatedAt: Date.now() })}\n\n`);
    };

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25_000);

    files.on('changed', sendUpdate);
    req.on('close', () => {
      clearInterval(heartbeat);
      files.off('changed', sendUpdate);
    });
  });

  app.post('/api/files/upload', requireAuth, (req, res) => {
    const targetFolder = typeof req.query.folder === 'string' && req.query.folder.trim()
      ? req.query.folder.trim()
      : 'Uploads';

    try {
      files.resolveSafePath(targetFolder);
    } catch {
      res.status(400).json({ error: 'Invalid upload folder' });
      return;
    }

    const busboy = Busboy({
      headers: req.headers,
      limits: {
        fileSize: config.maxUploadBytes,
        files: 25,
      },
    });

    const uploaded: VaultFileItem[] = [];
    const writePromises: Promise<void>[] = [];
    let uploadError: string | null = null;

    busboy.on('file', (_fieldName, stream, info) => {
      const { filename } = info;
      const allocated = files.allocateUniqueFilePath(targetFolder, filename || 'upload.bin');
      const out = fs.createWriteStream(allocated.absPath);
      let truncated = false;

      stream.on('limit', () => {
        truncated = true;
        uploadError = `File exceeds maximum size limit of ${Math.round(config.maxUploadBytes / (1024 * 1024))} MB`;
      });

      const done = new Promise<void>((resolve) => {
        out.on('finish', () => {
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
          uploadError = err.message;
          resolve();
        });
      });

      writePromises.push(done);
      stream.pipe(out);
    });

    busboy.on('error', (err) => {
      uploadError = err instanceof Error ? err.message : 'Upload stream error';
    });

    busboy.on('finish', async () => {
      await Promise.all(writePromises);
      if (uploadError) {
        res.status(413).json({ error: uploadError, uploaded });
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
      res.setHeader('Content-Type', found.item.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(found.item.name)}`
      );
      fs.createReadStream(found.absPath).pipe(res);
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
      const deleted = files.deleteFile(relPath);
      if (!deleted) {
        res.status(404).json({ error: 'File not found' });
        return;
      }
      shares.revokeForFile(relPath);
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
      const item = files.renameFile(relPath, newName);
      res.json({ ok: true, file: item });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Rename failed' });
    }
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
    } catch {
      res.status(400).json({ error: 'Invalid filePath' });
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

  // --- Public Share Download Routes (optionally bypassed in Pangolin for external sharing) ---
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
    const providedPassword =
      (req.body as { password?: string } | undefined)?.password ??
      (typeof req.query.password === 'string' ? req.query.password : undefined);

    if (!shares.verifyPassword(share, providedPassword)) {
      res.status(401).json({ error: 'Incorrect share password' });
      return;
    }

    const found = files.getFileInfo(share.filePath);
    if (!found) {
      res.status(404).json({ error: 'Shared file is no longer available.' });
      return;
    }

    shares.recordDownload(share.token);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(found.item.name)}`
    );
    fs.createReadStream(found.absPath).pipe(res);
  };

  app.get('/api/public/share/:token/download', handlePublicShareDownload);
  app.post('/api/public/share/:token/download', handlePublicShareDownload);

  // Static Portal UI
  app.use(express.static(publicDir, { index: 'index.html' }));

  const server = http.createServer(app);
  const wss = attachVncWebSocketProxy(server, config, auth);

  const close = async () => {
    files.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { app, server, config, auth, files, shares, close };
}
