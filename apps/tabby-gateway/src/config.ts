import path from 'node:path';
import type { AuthMode } from '@tabby/shared';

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
  trustProxy: boolean;
  publicUrl: string;
  maxUploadBytes: number;
  idleLockMinutes: number;
  vncHost: string;
  vncPort: number;
  selkiesHost: string;
  selkiesPort: number;
  maxVncConnectionsPerUser: number;
}

function parseAuthMode(raw: string | undefined): AuthMode {
  if (raw === 'pangolin' || raw === 'standalone' || raw === 'hybrid') {
    return raw;
  }
  return 'hybrid';
}

export function loadGatewayConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  const dataDir = overrides.dataDir ?? process.env.TABBY_DATA_DIR ?? path.resolve(process.cwd(), 'data');
  const configDir = overrides.configDir ?? path.join(dataDir, 'config');
  const filesDir = overrides.filesDir ?? path.join(dataDir, 'shared-files');
  const maxUploadMb = Number(process.env.TABBY_MAX_UPLOAD_MB ?? 1024);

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
    trustProxy: overrides.trustProxy ?? (process.env.TABBY_TRUST_PROXY ?? 'true') !== 'false',
    publicUrl: (overrides.publicUrl ?? process.env.TABBY_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    maxUploadBytes:
      overrides.maxUploadBytes ?? (Number.isFinite(maxUploadMb) && maxUploadMb > 0 ? maxUploadMb : 1024) * 1024 * 1024,
    idleLockMinutes:
      overrides.idleLockMinutes ?? Math.max(0, Number(process.env.TABBY_IDLE_LOCK_MINUTES ?? 60) || 0),
    vncHost: overrides.vncHost ?? process.env.TABBY_VNC_HOST ?? '127.0.0.1',
    vncPort: overrides.vncPort ?? Number(process.env.TABBY_VNC_PORT ?? 5901),
    selkiesHost: overrides.selkiesHost ?? process.env.TABBY_SELKIES_HOST ?? '127.0.0.1',
    selkiesPort: overrides.selkiesPort ?? Number(process.env.TABBY_SELKIES_PORT ?? 8081),
    maxVncConnectionsPerUser: overrides.maxVncConnectionsPerUser ?? 12,
  };
}
