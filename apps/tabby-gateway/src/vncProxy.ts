import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { AuthManager } from './auth.js';
import type { GatewayConfig } from './config.js';

/**
 * Authenticated WebSocket-to-RFB TCP bridge for noVNC <-> internal Xtigervnc.
 * Eliminates external websockify processes and enforces Tabby auth on every upgrade.
 */
export function attachVncWebSocketProxy(
  server: import('node:http').Server,
  config: GatewayConfig,
  auth: AuthManager
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      if (protocols.has('binary')) return 'binary';
      return false;
    },
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath !== '/vnc/ws') {
      return;
    }

    if (!auth.isAuthorizedCookieHeader(req.headers.cookie)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket) => {
    const target = net.createConnection({ host: config.vncHost, port: config.vncPort });
    target.setNoDelay(true);

    target.on('data', (chunk: Buffer) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(chunk, { binary: true });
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
      if (target.destroyed) return;
      if (Buffer.isBuffer(data)) {
        target.write(data);
      } else if (Array.isArray(data)) {
        target.write(Buffer.concat(data));
      } else {
        target.write(Buffer.from(data));
      }
    });

    ws.on('close', () => {
      if (!target.destroyed) target.end();
    });

    ws.on('error', () => {
      if (!target.destroyed) target.destroy();
    });
  });

  return wss;
}
