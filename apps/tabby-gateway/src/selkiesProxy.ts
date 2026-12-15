import http, { type IncomingMessage } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { Express, Request, Response } from 'express';
import type { AuthManager } from './auth.js';
import type { GatewayConfig } from './config.js';
import { isAllowedFetchSite, isAllowedOrigin } from './vncProxy.js';

interface TrackedStreamSocket {
  clientSocket: Duplex;
  upstreamSocket: Duplex;
  sid: string;
  userId: string;
  trackedSids: string[];
  trackedUserIds: string[];
}

// Selkies 2.2.1 loads AudioFrameProcessor & MicWorkletProcessor via audioWorklet.addModule('data:text/javascript;...')
// and a data: Worker fallback; omitting `data:` from script-src/worker-src silently kills all audio playback & mic capture.
const STREAM_CSP =
  "default-src 'self' blob: data:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: data: mediastream:; connect-src 'self' ws: wss: blob: data:; worker-src 'self' blob: data:; child-src 'self' blob: data:; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

const STRIPPED_UPSTREAM_RESPONSE_HEADERS = new Set([
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'set-cookie',
  'www-authenticate',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'x-content-type-options',
  'referrer-policy',
  'strict-transport-security',
]);

function stripSensitiveInboundHeaders(headers: http.OutgoingHttpHeaders, extraAuthHeader?: string): void {
  const customHeader = extraAuthHeader?.trim().toLowerCase();
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === 'cookie' ||
      lower === 'authorization' ||
      lower === 'remote-user' ||
      lower === 'x-auth-user' ||
      lower === 'x-forwarded-user' ||
      lower === 'x-pangolin-user' ||
      (customHeader && lower === customHeader) ||
      lower.startsWith('x-tabby-') ||
      lower.startsWith('cf-')
    ) {
      delete headers[key];
    }
  }
}

export function isSafeStreamPath(rawUrl: string): boolean {
  const rawPath = (rawUrl || '').split('?')[0];
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return false;
  let decoded = rawPath;
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return false;
    }
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return false;
  if (/(^|\/)\.\.(\/|$)/.test(rawPath) || /(^|\/)\.\.(\/|$)/.test(decoded)) return false;
  const normalized = path.posix.normalize(decoded);
  return normalized === '/stream' || normalized.startsWith('/stream/');
}

/**
 * Authenticated HTTP + WebSocket reverse proxy for internal Selkies (127.0.0.1:8081) under /stream/*.
 * Enforces Tabby auth, path traversal blocking, CSWSH full-Origin checks, header sanitization,
 * per-boot Selkies loopback Basic Auth injection, pending+active per-user connection limits,
 * and immediate revocation & expiry teardown.
 */
export function createSelkiesProxy(
  config: GatewayConfig,
  auth: AuthManager
): {
  mountHttp: (app: Express) => void;
  attachUpgrade: (server: http.Server) => void;
  closeAll: () => void;
} {
  const tracked = new Set<TrackedStreamSocket>();
  const pendingByUser = new Map<string, number>();
  const selkiesAuthHeader = config.selkiesAuthToken
    ? `Basic ${Buffer.from(`tabby:${config.selkiesAuthToken}`, 'utf8').toString('base64')}`
    : null;

  const unsubscribe = auth.onSessionRevoked(({ sid, userId }) => {
    for (const item of Array.from(tracked)) {
      const sidMatch = Boolean(sid && item.trackedSids.includes(sid));
      const userMatch = Boolean(userId && item.trackedUserIds.includes(userId));
      if (sidMatch || userMatch) {
        item.clientSocket.destroy();
        item.upstreamSocket.destroy();
        tracked.delete(item);
      }
    }
  });

  // Periodically close Selkies WebSockets whose sessions expired or idle-locked
  const expiryReaper = setInterval(() => {
    for (const item of Array.from(tracked)) {
      if (!item.trackedSids.every((s) => auth.isSessionActive(s))) {
        item.clientSocket.destroy();
        item.upstreamSocket.destroy();
        tracked.delete(item);
      }
    }
  }, 60_000);
  expiryReaper.unref();

  const mountHttp = (app: Express) => {
    app.use('/stream', (req: Request, res: Response) => {
      if (!auth.isAuthorized(req)) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      if (!isSafeStreamPath(req.originalUrl || '')) {
        res.status(400).json({ error: 'Invalid stream path' });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        if (!isAllowedFetchSite(req) || !isAllowedOrigin(req, config)) {
          res.status(403).json({ error: 'Cross-site stream request blocked' });
          return;
        }
      }

      const [rawPath, rawQuery] = (req.originalUrl || '/stream/').split('?');
      if (rawPath === '/stream') {
        res.redirect(302, rawQuery ? `/stream/?${rawQuery}` : '/stream/');
        return;
      }

      const upstreamPath = req.originalUrl || '/stream/';
      const upstreamOrigin = `http://${config.selkiesHost}:${config.selkiesPort}`;
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: `${config.selkiesHost}:${config.selkiesPort}`,
      };
      if (headers.origin) {
        headers.origin = upstreamOrigin;
      }
      stripSensitiveInboundHeaders(headers, config.proxyAuthHeader);
      if (selkiesAuthHeader) {
        headers.authorization = selkiesAuthHeader;
      }

      const proxyReq = http.request(
        {
          hostname: config.selkiesHost,
          port: config.selkiesPort,
          path: upstreamPath,
          method: req.method,
          headers,
        },
        (proxyRes) => {
          const outHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
          for (const key of Object.keys(outHeaders)) {
            if (STRIPPED_UPSTREAM_RESPONSE_HEADERS.has(key.toLowerCase())) {
              delete outHeaders[key];
            }
          }
          res.status(proxyRes.statusCode || 502);
          for (const [k, v] of Object.entries(outHeaders)) {
            if (v !== undefined) res.setHeader(k, v);
          }
          res.setHeader('X-Frame-Options', 'SAMEORIGIN');
          res.setHeader('Content-Security-Policy', STREAM_CSP);
          proxyRes.on('error', () => {
            if (!res.destroyed) res.destroy();
          });
          proxyRes.pipe(res);
        }
      );

      proxyReq.on('error', () => {
        if (!res.headersSent) {
          res
            .status(503)
            .setHeader('X-Frame-Options', 'SAMEORIGIN')
            .setHeader('Content-Security-Policy', STREAM_CSP)
            .send(
              '<!doctype html><html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0c0f14;color:#eef2f7;font-family:system-ui">Starting 60fps Selkies display engine…</body></html>'
            );
        } else {
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded) proxyReq.destroy();
      });
      req.pipe(proxyReq);
    });
  };

  const attachUpgrade = (server: http.Server) => {
    server.on('upgrade', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
      const urlPath = (req.url || '').split('?')[0];
      if (urlPath !== '/stream' && !urlPath.startsWith('/stream/')) {
        return;
      }

      if (!isSafeStreamPath(req.url || '')) {
        clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      if (!isAllowedFetchSite(req) || !isAllowedOrigin(req, config, { requireOrigin: true })) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      const authz = auth.authorizeUpgrade(req);
      if (!authz.authorized) {
        clientSocket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      let userConnections = pendingByUser.get(authz.userId) || 0;
      for (const item of tracked) {
        if (item.userId === authz.userId) userConnections += 1;
      }
      if (userConnections >= config.maxVncConnectionsPerUser) {
        clientSocket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      pendingByUser.set(authz.userId, (pendingByUser.get(authz.userId) || 0) + 1);
      let pendingReleased = false;
      const releasePending = () => {
        if (pendingReleased) return;
        pendingReleased = true;
        const next = (pendingByUser.get(authz.userId) || 1) - 1;
        if (next <= 0) pendingByUser.delete(authz.userId);
        else pendingByUser.set(authz.userId, next);
      };

      // Gateway already validated the browser Origin against our CSWSH allowlist;
      // normalize Host + Origin to loopback so Selkies' own same-origin guard passes cleanly.
      const upstreamOrigin = `http://${config.selkiesHost}:${config.selkiesPort}`;
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: `${config.selkiesHost}:${config.selkiesPort}`,
      };
      if (headers.origin) {
        headers.origin = upstreamOrigin;
      }
      stripSensitiveInboundHeaders(headers, config.proxyAuthHeader);
      if (selkiesAuthHeader) {
        headers.authorization = selkiesAuthHeader;
      }

      const proxyReq = http.request({
        hostname: config.selkiesHost,
        port: config.selkiesPort,
        path: req.url || '/stream/',
        method: 'GET',
        headers,
      });

      let upgraded = false;
      const onPreUpgradeClose = () => {
        releasePending();
        if (!upgraded) proxyReq.destroy();
      };
      clientSocket.once('close', onPreUpgradeClose);
      clientSocket.once('error', onPreUpgradeClose);

      proxyReq.on('upgrade', (proxyRes, upstreamSocket, upstreamHead) => {
        upgraded = true;
        releasePending();
        clientSocket.off('close', onPreUpgradeClose);
        clientSocket.off('error', onPreUpgradeClose);

        const activeSids = authz.trackedSids.length > 0 ? authz.trackedSids : [authz.sid];
        if (clientSocket.destroyed || !activeSids.every((s) => auth.isSessionActive(s))) {
          upstreamSocket.destroy();
          if (!clientSocket.destroyed) clientSocket.destroy();
          return;
        }

        if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') {
          clientSocket.setNoDelay(true);
        }
        if ('setNoDelay' in upstreamSocket && typeof upstreamSocket.setNoDelay === 'function') {
          upstreamSocket.setNoDelay(true);
        }

        const entry: TrackedStreamSocket = {
          clientSocket,
          upstreamSocket,
          sid: authz.sid,
          userId: authz.userId,
          trackedSids: activeSids,
          trackedUserIds: authz.trackedUserIds.length > 0 ? authz.trackedUserIds : [authz.userId],
        };
        tracked.add(entry);

        let responseHead = `HTTP/1.1 ${proxyRes.statusCode || 101} ${proxyRes.statusMessage || 'Switching Protocols'}\r\n`;
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (STRIPPED_UPSTREAM_RESPONSE_HEADERS.has(k.toLowerCase())) continue;
          if (Array.isArray(v)) {
            for (const item of v) responseHead += `${k}: ${item}\r\n`;
          } else if (v !== undefined) {
            responseHead += `${k}: ${v}\r\n`;
          }
        }
        responseHead += '\r\n';
        clientSocket.write(responseHead);

        if (upstreamHead && upstreamHead.length > 0) clientSocket.write(upstreamHead);
        if (head && head.length > 0) upstreamSocket.write(head);

        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);

        const cleanup = () => {
          tracked.delete(entry);
          if (!clientSocket.destroyed) clientSocket.destroy();
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        };

        clientSocket.on('close', cleanup);
        clientSocket.on('error', cleanup);
        upstreamSocket.on('close', cleanup);
        upstreamSocket.on('error', cleanup);
      });

      proxyReq.on('response', (proxyRes) => {
        releasePending();
        proxyRes.resume();
        clientSocket.off('close', onPreUpgradeClose);
        clientSocket.off('error', onPreUpgradeClose);
        if (!clientSocket.destroyed) {
          clientSocket.write(
            `HTTP/1.1 ${proxyRes.statusCode || 502} ${proxyRes.statusMessage || 'Bad Gateway'}\r\nConnection: close\r\n\r\n`
          );
          clientSocket.destroy();
        }
      });

      proxyReq.on('error', () => {
        releasePending();
        clientSocket.off('close', onPreUpgradeClose);
        clientSocket.off('error', onPreUpgradeClose);
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        }
      });

      proxyReq.end();
    });
  };

  const closeAll = () => {
    unsubscribe();
    clearInterval(expiryReaper);
    pendingByUser.clear();
    for (const item of tracked) {
      item.clientSocket.destroy();
      item.upstreamSocket.destroy();
    }
    tracked.clear();
  };

  return { mountHttp, attachUpgrade, closeAll };
}
