import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { AuthManager } from './auth.js';
import type { GatewayConfig } from './config.js';

interface TrackedSocket {
  ws: WebSocket;
  sid: string;
  userId: string;
  alive: boolean;
}

export function isAllowedOrigin(req: IncomingMessage, config: GatewayConfig): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients / native wrappers without Origin

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  const allowedHosts = new Set<string>();
  const rawHost =
    (config.trustProxy ? req.headers['x-forwarded-host'] : undefined) || req.headers.host || '';
  const reqHost = rawHost.toString().split(',')[0].trim();
  if (reqHost) allowedHosts.add(reqHost.toLowerCase());

  if (config.publicUrl) {
    try {
      const pub = new URL(config.publicUrl);
      allowedHosts.add(pub.host.toLowerCase());
    } catch {
      // ignore invalid publicUrl
    }
  }

  return allowedHosts.has(originUrl.host.toLowerCase());
}

/**
 * Authenticated, Origin-validated WebSocket-to-RFB TCP bridge for noVNC <-> internal Xtigervnc.
 * Enforces CSWSH Origin checks, server-side session revocation, per-user connection caps, and keepalive cleanup.
 */
export function attachVncWebSocketProxy(
  server: import('node:http').Server,
  config: GatewayConfig,
  auth: AuthManager
): { wss: WebSocketServer; closeAll: () => void } {
  const tracked = new Set<TrackedSocket>();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024 * 1024,
    handleProtocols: (protocols) => {
      if (protocols.has('binary')) return 'binary';
      return false;
    },
  });

  // Immediately drop active VNC streams on lock, logout, password change, or account disable
  const unsubscribe = auth.onSessionRevoked(({ sid, userId }) => {
    for (const item of tracked) {
      if ((sid && item.sid === sid) || (userId && item.userId === userId)) {
        try {
          item.ws.close(4001, 'Session locked or revoked');
        } catch {
          item.ws.terminate();
        }
      }
    }
  });

  // Periodic keepalive ping to reclaim leaked sockets
  const heartbeat = setInterval(() => {
    for (const item of tracked) {
      if (!item.alive) {
        item.ws.terminate();
        continue;
      }
      item.alive = false;
      try {
        item.ws.ping();
      } catch {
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

    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site' || !isAllowedOrigin(req, config)) {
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

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage, authz: { sid: string; userId: string }) => {
    const entry: TrackedSocket = { ws, sid: authz.sid, userId: authz.userId, alive: true };
    tracked.add(entry);

    ws.on('pong', () => {
      entry.alive = true;
    });

    const target = net.createConnection({ host: config.vncHost, port: config.vncPort });
    target.setNoDelay(true);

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
      if (target.destroyed) return;
      if (Buffer.isBuffer(data)) {
        target.write(data);
      } else if (Array.isArray(data)) {
        target.write(Buffer.concat(data));
      } else {
        target.write(Buffer.from(data));
      }
    });

    const cleanup = () => {
      tracked.delete(entry);
      if (!target.destroyed) target.destroy();
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const closeAll = () => {
    unsubscribe();
    clearInterval(heartbeat);
    for (const item of tracked) {
      item.ws.terminate();
    }
    tracked.clear();
  };

  return { wss, closeAll };
}
