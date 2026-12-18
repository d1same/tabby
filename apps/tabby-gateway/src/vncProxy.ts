import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { AuthManager } from './auth.js';
import type { GatewayConfig } from './config.js';
import { isPrivateOrLoopbackIp, isProxiedHttps, isProxiedRequest, isTrustedProxyIp } from './ipUtils.js';

interface TrackedSocket {
  ws: WebSocket;
  target: net.Socket;
  sid: string;
  userId: string;
  trackedSids: string[];
  trackedUserIds: string[];
  alive: boolean;
}

const SAFE_HOST_RE = /^[a-z0-9.\[\]-]+(?::\d{1,5})?$/i;
const SAFE_LAN_DNS_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function extractHostHeaderHostname(rawHost: string): string {
  const host = rawHost.trim().toLowerCase();
  if (!host || !SAFE_HOST_RE.test(host)) return '';
  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx <= 1) return '';
    return host.slice(1, closeIdx);
  }
  const colonIdx = host.indexOf(':');
  return colonIdx >= 0 ? host.slice(0, colonIdx) : host;
}

function isPrivateLanHostHeader(rawHost: string): boolean {
  const hostname = extractHostHeaderHostname(rawHost);
  if (!hostname) return false;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname.endsWith('.local') || hostname.endsWith('.lan')) {
    return SAFE_LAN_DNS_RE.test(hostname);
  }
  return isPrivateOrLoopbackIp(hostname);
}

export function isAllowedFetchSite(req: IncomingMessage): boolean {
  const raw = req.headers['sec-fetch-site'];
  const val = (Array.isArray(raw) ? raw[0] : raw || '').trim().toLowerCase();
  if (!val) return true;
  // Block both cross-site and sibling-subdomain same-site state-changing/WS requests
  return val === 'same-origin' || val === 'none';
}

function buildAllowedOrigins(req: IncomingMessage, config: GatewayConfig): Set<string> {
  const allowed = new Set<string>();
  const expectedProto = isProxiedHttps(req, config) ? 'https:' : 'http:';

  const addHost = (rawHost: string | string[] | undefined) => {
    const val = (Array.isArray(rawHost) ? rawHost[0] : rawHost || '').split(',')[0].trim().toLowerCase();
    if (!val || !SAFE_HOST_RE.test(val)) return;
    try {
      allowed.add(new URL(`${expectedProto}//${val}`).origin.toLowerCase());
    } catch {
      // ignore malformed host header
    }
  };

  // When TABBY_PUBLIC_URL is explicitly pinned, strictly allow that origin (prevents public Host header reflection /
  // DNS rebinding), while still permitting direct non-proxied private-LAN access to a private IP / localhost / .local
  // host so servers behind a public domain remain usable directly on the local network.
  if (config.publicUrl) {
    try {
      const pub = new URL(config.publicUrl);
      allowed.add(pub.origin.toLowerCase());
      const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host || '';
      const cleanedHost = rawHost.split(',')[0].trim().toLowerCase();
      if (
        cleanedHost &&
        isPrivateOrLoopbackIp(req.socket?.remoteAddress) &&
        !isProxiedRequest(req, config) &&
        isPrivateLanHostHeader(cleanedHost)
      ) {
        addHost(cleanedHost);
      }
      return allowed;
    } catch {
      // fall through if publicUrl is malformed
    }
  }

  addHost(req.headers.host);

  // Only consider X-Forwarded-Host from a verified trusted proxy when publicUrl is not pinned
  if (isTrustedProxyIp(req.socket?.remoteAddress, config)) {
    addHost(req.headers['x-forwarded-host']);
  }

  return allowed;
}

export function isAllowedOrigin(
  req: IncomingMessage,
  config: GatewayConfig,
  options?: { requireOrigin?: boolean }
): boolean {
  const rawOrigin = req.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  const allowedOrigins = buildAllowedOrigins(req, config);

  if (!origin) {
    if (options?.requireOrigin) return false;
    // Fallback to Referer verification on HTTP mutations when Origin is omitted
    const rawReferer = req.headers.referer;
    const referer = Array.isArray(rawReferer) ? rawReferer[0] : rawReferer;
    if (referer) {
      try {
        const refUrl = new URL(referer);
        return allowedOrigins.has(refUrl.origin.toLowerCase());
      } catch {
        return false;
      }
    }
    return true;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  return allowedOrigins.has(originUrl.origin.toLowerCase());
}

/**
 * Authenticated, full-Origin-validated WebSocket-to-RFB TCP bridge for noVNC <-> internal Xtigervnc.
 * Enforces CSWSH full-Origin + Sec-Fetch-Site checks, server-side session revocation & expiry reaping,
 * per-user connection caps, TCP backpressure, and keepalive cleanup.
 */
export function attachVncWebSocketProxy(
  server: import('node:http').Server,
  config: GatewayConfig,
  auth: AuthManager
): { wss: WebSocketServer; closeAll: () => void } {
  const tracked = new Set<TrackedSocket>();

  const forceCloseItem = (item: TrackedSocket, reason: string) => {
    tracked.delete(item);
    if (!item.target.destroyed) {
      item.target.destroy();
    }
    try {
      item.ws.close(4001, reason);
    } catch {
      item.ws.terminate();
      return;
    }
    const killTimer = setTimeout(() => {
      if (item.ws.readyState !== WebSocket.CLOSED) {
        try {
          item.ws.terminate();
        } catch {
          // ignore
        }
      }
    }, 500);
    killTimer.unref();
  };

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024 * 1024,
    handleProtocols: (protocols) => {
      if (protocols.has('binary')) return 'binary';
      return false;
    },
  });

  // Immediately drop active VNC streams & upstream RFB sockets on lock, logout, password change, or account disable
  const unsubscribe = auth.onSessionRevoked(({ sid, userId }) => {
    for (const item of Array.from(tracked)) {
      const sidMatch = Boolean(sid && item.trackedSids.includes(sid));
      const userMatch = Boolean(userId && item.trackedUserIds.includes(userId));
      if (sidMatch || userMatch) {
        forceCloseItem(item, 'Session locked or revoked');
      }
    }
  });

  // Periodic keepalive ping + session-expiry reaper
  const heartbeat = setInterval(() => {
    for (const item of Array.from(tracked)) {
      if (!item.trackedSids.every((s) => auth.isSessionActive(s))) {
        forceCloseItem(item, 'Session expired');
        continue;
      }
      if (!item.alive) {
        tracked.delete(item);
        if (!item.target.destroyed) item.target.destroy();
        item.ws.terminate();
        continue;
      }
      item.alive = false;
      try {
        item.ws.ping();
      } catch {
        tracked.delete(item);
        if (!item.target.destroyed) item.target.destroy();
        item.ws.terminate();
      }
    }
  }, 30_000);
  heartbeat.unref();

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath !== '/vnc/ws') {
      return;
    }

    if (!isAllowedFetchSite(req) || !isAllowedOrigin(req, config, { requireOrigin: true })) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const authz = auth.authorizeUpgrade(req);
    if (!authz.authorized) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let userConnections = 0;
    for (const item of tracked) {
      if (item.userId === authz.userId) userConnections += 1;
    }
    if (userConnections >= config.maxVncConnectionsPerUser) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, authz);
    });
  });

  wss.on(
    'connection',
    (
      ws: WebSocket,
      _req: IncomingMessage,
      authz: { sid: string; userId: string; trackedSids: string[]; trackedUserIds: string[] }
    ) => {
      const target = net.createConnection({ host: config.vncHost, port: config.vncPort });
      target.setNoDelay(true);

      const entry: TrackedSocket = {
        ws,
        target,
        sid: authz.sid,
        userId: authz.userId,
        trackedSids: authz.trackedSids.length > 0 ? authz.trackedSids : [authz.sid],
        trackedUserIds: authz.trackedUserIds.length > 0 ? authz.trackedUserIds : [authz.userId],
        alive: true,
      };
      tracked.add(entry);

      ws.on('pong', () => {
        entry.alive = true;
      });

      const HIGH_WATER_MARK = 128 * 1024;
      const LOW_WATER_MARK = 32 * 1024;
      let paused = false;

      target.on('data', (chunk: Buffer) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          if (!paused && ws.bufferedAmount > HIGH_WATER_MARK) {
            paused = true;
            target.pause();
          }
          ws.send(chunk, { binary: true, compress: false }, () => {
            if (paused && ws.bufferedAmount < LOW_WATER_MARK && !target.destroyed) {
              paused = false;
              target.resume();
            }
          });
        } catch {
          target.destroy();
        }
      });

      target.on('error', () => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1011, 'Display server unavailable');
        }
      });

      target.on('close', () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1000, 'Display closed');
        }
      });

      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        entry.alive = true;
        if (ws.readyState !== WebSocket.OPEN || target.destroyed) return;
        if (!entry.trackedSids.every((s) => auth.isSessionActive(s))) {
          forceCloseItem(entry, 'Session locked or expired');
          return;
        }
        for (const s of entry.trackedSids) {
          if (!s.startsWith('pangolin:')) auth.touchSessionActivity(s);
        }
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        if (!target.write(buf)) {
          ws.pause();
          target.once('drain', () => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.resume();
            }
          });
        }
      });

      const cleanup = () => {
        tracked.delete(entry);
        if (!target.destroyed) target.destroy();
      };

      ws.on('close', cleanup);
      ws.on('error', () => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        cleanup();
      });
    }
  );

  const closeAll = () => {
    unsubscribe();
    clearInterval(heartbeat);
    for (const item of tracked) {
      if (!item.target.destroyed) item.target.destroy();
      item.ws.terminate();
    }
    tracked.clear();
  };

  return { wss, closeAll };
}
