import fs from 'node:fs';
import path from 'node:path';
import type { AuthMode } from '@tabby/shared';
import { DEFAULT_TRUSTED_PROXIES } from './ipUtils.js';

export interface GatewayConfig {
  port: number;
  host: string;
  dataDir: string;
  configDir: string;
  filesDir: string;
  authMode: AuthMode;
  adminUsername: string;
  adminPassword?: string;
  sessionSecret?: string;
  setupToken?: string;
  trustProxy: boolean;
  trustedProxies: string[];
  trustCfConnectingIp: boolean;
  proxyAuthHeader: string;
  proxySharedSecret?: string;
  forceSecureCookies: boolean;
  publicUrl: string;
  maxUploadBytes: number;
  idleLockMinutes: number;
  vncHost: string;
  vncPort: number;
  selkiesHost: string;
  selkiesPort: number;
  selkiesAuthToken?: string;
  maxVncConnectionsPerUser: number;
}

function parseAuthMode(raw: string | undefined): AuthMode {
  if (raw === 'pangolin' || raw === 'standalone' || raw === 'hybrid') {
    return raw;
  }
  return 'hybrid';
}

function parseTrustedProxies(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [...DEFAULT_TRUSTED_PROXIES];
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_TRUSTED_PROXIES];
}

function parseProxyAuthHeader(raw: string | undefined): string {
  const cleaned = (raw || 'remote-user').trim().toLowerCase();
  return /^[a-z0-9-]+$/.test(cleaned) ? cleaned : 'remote-user';
}

function loadSelkiesAuthToken(): string | undefined {
  const fromEnv = process.env.TABBY_SELKIES_AUTH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const tokenFile = process.env.TABBY_SELKIES_TOKEN_FILE || '/tmp/runtime-tabby/.selkies-token';
  try {
    if (fs.existsSync(tokenFile)) {
      const val = fs.readFileSync(tokenFile, 'utf8').trim();
      if (val.length >= 16) return val;
    }
  } catch {
    // ignore missing/unreadable token file outside Docker
  }
  return undefined;
}

export function loadGatewayConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const dataDir = overrides.dataDir ?? process.env.TABBY_DATA_DIR ?? path.resolve(process.cwd(), 'data');
  const configDir = overrides.configDir ?? path.join(dataDir, 'config');
  const filesDir = overrides.filesDir ?? path.join(dataDir, 'shared-files');
  const maxUploadMb = Number(process.env.TABBY_MAX_UPLOAD_MB ?? 1024);
  const trustProxy = overrides.trustProxy ?? (process.env.TABBY_TRUST_PROXY ?? 'true') !== 'false';

  return {
    port: overrides.port ?? Number(process.env.TABBY_GATEWAY_PORT ?? process.env.PORT ?? 8080),
    host: overrides.host ?? process.env.TABBY_GATEWAY_HOST ?? '0.0.0.0',
    dataDir,
    configDir,
    filesDir,
    authMode: overrides.authMode ?? parseAuthMode(process.env.TABBY_AUTH_MODE),
    adminUsername: (overrides.adminUsername ?? process.env.TABBY_ADMIN_USERNAME ?? 'admin').trim().toLowerCase(),
    adminPassword: overrides.adminPassword ?? (process.env.TABBY_ADMIN_PASSWORD || undefined),
    sessionSecret: overrides.sessionSecret ?? (process.env.TABBY_SESSION_SECRET || undefined),
    setupToken: overrides.setupToken ?? (process.env.TABBY_SETUP_TOKEN || undefined),
    trustProxy,
    trustedProxies: overrides.trustedProxies ?? parseTrustedProxies(process.env.TABBY_TRUSTED_PROXIES),
    // Fail-closed: only trust CF-Connecting-IP / CF-Visitor when explicitly opted in for Cloudflare Tunnel deployments
    trustCfConnectingIp:
      overrides.trustCfConnectingIp ?? process.env.TABBY_TRUST_CF_CONNECTING_IP === 'true',
    proxyAuthHeader: parseProxyAuthHeader(overrides.proxyAuthHeader ?? process.env.TABBY_PROXY_AUTH_HEADER),
    proxySharedSecret: overrides.proxySharedSecret ?? (process.env.TABBY_PROXY_SHARED_SECRET || undefined),
    forceSecureCookies: overrides.forceSecureCookies ?? process.env.TABBY_FORCE_SECURE_COOKIES === 'true',
    publicUrl: (overrides.publicUrl ?? process.env.TABBY_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    maxUploadBytes:
      overrides.maxUploadBytes ?? (Number.isFinite(maxUploadMb) && maxUploadMb > 0 ? maxUploadMb : 1024) * 1024 * 1024,
    idleLockMinutes:
      overrides.idleLockMinutes ?? Math.max(0, Number(process.env.TABBY_IDLE_LOCK_MINUTES ?? 60) || 0),
    vncHost: overrides.vncHost ?? process.env.TABBY_VNC_HOST ?? '127.0.0.1',
    vncPort: overrides.vncPort ?? Number(process.env.TABBY_VNC_PORT ?? 5901),
    selkiesHost: overrides.selkiesHost ?? process.env.TABBY_SELKIES_HOST ?? '127.0.0.1',
    selkiesPort: overrides.selkiesPort ?? Number(process.env.TABBY_SELKIES_PORT ?? 8081),
    selkiesAuthToken: overrides.selkiesAuthToken ?? loadSelkiesAuthToken(),
    maxVncConnectionsPerUser: overrides.maxVncConnectionsPerUser ?? 12,
  };
}
