import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import type { AuthStatus, UserAccountPublic, UserRole } from '@tabby/shared';
import type { GatewayConfig } from './config.js';
import {
  hasProxyForwardingHeaders,
  isLoopbackIp,
  isPrivateOrLoopbackIp,
  isProxiedHttps,
  isProxiedRequest,
  isTrustedProxyIp,
} from './ipUtils.js';

export const HOST_SESSION_COOKIE = '__Host-tabby_session';
export const SESSION_COOKIE = 'tabby_session';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const SYNC_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (auto-renewed on active use)
const SYNC_TOKEN_MAX_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000; // 1 year absolute cap
const SYNC_TOKEN_RENEW_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 8;
export const MAX_UNLOCK_FAILURES_PER_SESSION = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_RATE_BUCKETS = 10_000;
const MAX_ACTIVE_SESSIONS = 2_000;
const MAX_SESSIONS_PER_USER = 50;
const ACTIVITY_PERSIST_INTERVAL_MS = 30_000;
const USERNAME_REGEX = /^[a-z0-9._-]{2,32}$/;
export const MAX_PASSWORD_LENGTH = 256;
export const MAX_PIN_LENGTH = 64;

const MAX_CONCURRENT_SCRYPT = 8;
const MAX_QUEUED_SCRYPT = 32;
let activeScryptCount = 0;
const scryptQueue: Array<() => void> = [];

function runWithScryptPermit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeScryptCount >= MAX_CONCURRENT_SCRYPT && scryptQueue.length >= MAX_QUEUED_SCRYPT) {
    return Promise.reject(new Error('Authentication service busy — please retry shortly'));
  }
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeScryptCount += 1;
      const release = () => {
        activeScryptCount = Math.max(0, activeScryptCount - 1);
        const next = scryptQueue.shift();
        if (next) next();
      };
      fn().then(
        (val) => {
          release();
          resolve(val);
        },
        (err) => {
          release();
          reject(err);
        }
      );
    };
    if (activeScryptCount < MAX_CONCURRENT_SCRYPT) {
      start();
    } else {
      scryptQueue.push(start);
    }
  });
}

function writeFileDurableSync(filePath: string, data: string, mode = 0o600): void {
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmp = `${filePath}.${suffix}`;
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
        // ignore close failure
      }
    }
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

const DUMMY_HASH = hashSecret('tabby-timing-equalization-dummy-secret-v1');

export interface StoredUser {
  id: string;
  username: string;
  passwordHash: string;
  pinHash: string | null;
  role: UserRole;
  disabled: boolean;
  tokenVersion: number;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface StoredSyncToken {
  id: string;
  userId: string;
  tokenHash: string;
  tokenVersion: number;
  deviceName: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt: string | null;
}

export interface PublicSyncToken {
  id: string;
  userId: string;
  deviceName: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

interface StoredAuth {
  version: number;
  users: StoredUser[];
  syncTokens?: StoredSyncToken[];
  sessionSecret: string;
  updatedAt: string;
}

interface SessionPayload {
  sid: string;
  uid: string;
  ver: number;
  iat: number;
  exp: number;
}

export interface ServerSession {
  sid: string;
  userId: string;
  username: string;
  role: UserRole;
  tokenVersion: number;
  locked: boolean;
  failedUnlockAttempts: number;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

export function hashSecret(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifySecret(plain: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(plain, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function verifySecretRaw(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return Promise.resolve(false);
  const [, salt, expectedHex] = parts;
  const expected = Buffer.from(expectedHex, 'hex');
  if (expected.length !== 64) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    crypto.scrypt(plain, salt, 64, (err, derived) => {
      if (err) {
        reject(err);
        return;
      }
      if (derived.length !== expected.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(derived, expected));
    });
  });
}

export function hashSecretAsync(plain: string): Promise<string> {
  return runWithScryptPermit(
    () =>
      new Promise<string>((resolve, reject) => {
        const salt = crypto.randomBytes(16).toString('hex');
        crypto.scrypt(plain, salt, 64, (err, derived) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(`scrypt$${salt}$${derived.toString('hex')}`);
        });
      })
  );
}

export function verifySecretAsync(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return Promise.resolve(false);
  const [, , expectedHex] = parts;
  if (Buffer.from(expectedHex, 'hex').length !== 64) return Promise.resolve(false);
  return runWithScryptPermit(() => verifySecretRaw(plain, stored));
}

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

function safeTimingEqual(aStr: string, bStr: string): boolean {
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class AuthManager {
  private readonly authFile: string;
  private readonly sessionsFile: string;
  private readonly internalTokenFile: string;
  private readonly setupTokenFile: string;
  // Ephemeral per-boot token: written ONLY to .internal-token (0600), never persisted in auth.json
  private readonly internalToken: string;
  private state: StoredAuth;
  private readonly sessions = new Map<string, ServerSession>();
  private readonly lockedPangolinUsers = new Set<string>();
  private readonly rateBuckets = new Map<string, RateBucket>();
  private readonly metaRateBuckets = new Map<string, RateBucket>();
  private readonly unlockInFlight = new Set<string>();
  private readonly revokeListeners = new Set<(event: { sid?: string; userId?: string }) => void>();
  private readonly publicUrlHost: string | null;
  private readonly publicUrlIsHttps: boolean;
  private bootSetupToken: string | null = null;
  private lastActivityPersistAt = 0;

  constructor(private readonly config: GatewayConfig) {
    fs.mkdirSync(config.configDir, { recursive: true });
    this.authFile = path.join(config.configDir, 'auth.json');
    this.sessionsFile = path.join(config.configDir, 'sessions.json');
    this.internalTokenFile = path.join(config.configDir, '.internal-token');
    this.setupTokenFile = path.join(config.configDir, '.setup-token');
    this.internalToken = crypto.randomBytes(32).toString('hex');

    let parsedHost: string | null = null;
    let parsedHttps = false;
    if (config.publicUrl) {
      try {
        const u = new URL(config.publicUrl);
        parsedHost = u.host.toLowerCase();
        parsedHttps = u.protocol === 'https:';
      } catch {
        // ignore invalid publicUrl
      }
    }
    this.publicUrlHost = parsedHost;
    this.publicUrlIsHttps = parsedHttps;

    this.state = this.loadOrInit();
    writeFileDurableSync(this.internalTokenFile, this.internalToken, 0o600);
    this.loadPersistedSessions();
    this.initSetupToken();
  }

  private initSetupToken(): void {
    if (!this.needsSetup()) {
      this.bootSetupToken = null;
      try {
        if (fs.existsSync(this.setupTokenFile)) fs.unlinkSync(this.setupTokenFile);
      } catch {
        // ignore cleanup error
      }
      return;
    }
    if (this.config.setupToken) {
      this.bootSetupToken = this.config.setupToken;
      return;
    }
    // Reuse an existing .setup-token if present, else generate a fresh high-entropy one-time setup token
    try {
      if (fs.existsSync(this.setupTokenFile)) {
        const existing = fs.readFileSync(this.setupTokenFile, 'utf8').trim();
        if (existing.length >= 16) {
          this.bootSetupToken = existing;
          return;
        }
      }
    } catch {
      // regenerate below
    }
    this.bootSetupToken = crypto.randomBytes(18).toString('base64url');
    try {
      writeFileDurableSync(this.setupTokenFile, this.bootSetupToken, 0o600);
    } catch {
      // ignore non-fatal token file write error
    }
    if (process.env.NODE_ENV !== 'test' && !process.execArgv.includes('--test')) {
      console.log(
        `[tabby-gateway] First-run setup token (required when completing setup remotely over Cloudflare/proxy): ${this.bootSetupToken}`
      );
    }
  }

  public getSetupToken(): string | null {
    return this.bootSetupToken;
  }

  public isSetupTokenRequired(req: Request): boolean {
    if (!this.needsSetup()) return false;
    if (this.config.setupToken) return true;
    // Fail-closed whenever any reverse-proxy forwarding header is present (even if proxy CIDR is not configured)
    if (isProxiedRequest(req, this.config)) return true;
    return !isPrivateOrLoopbackIp(req.socket?.remoteAddress);
  }

  public verifySetupToken(provided: string | undefined): boolean {
    if (!this.bootSetupToken || typeof provided !== 'string') return false;
    const cleaned = provided.trim();
    if (!cleaned) return false;
    return safeTimingEqual(cleaned, this.bootSetupToken);
  }

  public onSessionRevoked(listener: (event: { sid?: string; userId?: string }) => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  private emitRevocation(event: { sid?: string; userId?: string }): void {
    for (const listener of this.revokeListeners) {
      try {
        listener(event);
      } catch {
        // isolate listener errors
      }
    }
  }

  private seedAdminFromEnv(users: StoredUser[]): void {
    if (users.length === 0 && this.config.adminPassword) {
      const uname = USERNAME_REGEX.test(this.config.adminUsername) ? this.config.adminUsername : 'admin';
      users.push({
        id: crypto.randomUUID(),
        username: uname,
        passwordHash: hashSecret(this.config.adminPassword),
        pinHash: null,
        role: 'admin',
        disabled: false,
        tokenVersion: 1,
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
      });
    }
  }

  private loadOrInit(): StoredAuth {
    const now = Date.now();
    if (fs.existsSync(this.authFile)) {
      const parsed = JSON.parse(fs.readFileSync(this.authFile, 'utf8')) as Partial<StoredAuth> & {
        passwordHash?: string | null;
        pinHash?: string | null;
      };

      let users: StoredUser[] = Array.isArray(parsed.users) ? parsed.users : [];
      // Migrate legacy v1 single-password auth.json smoothly
      if (users.length === 0 && parsed.passwordHash) {
        users = [
          {
            id: crypto.randomUUID(),
            username: this.config.adminUsername || 'admin',
            passwordHash: parsed.passwordHash,
            pinHash: parsed.pinHash ?? null,
            role: 'admin',
            disabled: false,
            tokenVersion: 1,
            createdAt: new Date().toISOString(),
            lastLoginAt: null,
          },
        ];
      }
      // Seed admin from TABBY_ADMIN_PASSWORD even if an empty auth.json was created previously
      this.seedAdminFromEnv(users);

      // Backfill missing expiresAt on legacy sync tokens and enforce absolute lifetime cap
      const syncTokens: StoredSyncToken[] = Array.isArray(parsed.syncTokens)
        ? parsed.syncTokens
            .filter((t) => t && typeof t.id === 'string' && typeof t.tokenHash === 'string')
            .map((t) => {
              const createdMs = Date.parse(t.createdAt) || now;
              const maxExp = createdMs + SYNC_TOKEN_MAX_LIFETIME_MS;
              const existingExp = t.expiresAt ? Date.parse(t.expiresAt) : createdMs + SYNC_TOKEN_TTL_MS;
              const boundedExp = Math.min(Number.isFinite(existingExp) ? existingExp : maxExp, maxExp);
              return {
                ...t,
                expiresAt: new Date(boundedExp).toISOString(),
              };
            })
            .filter((t) => Date.parse(t.expiresAt!) > now)
        : [];

      const state: StoredAuth = {
        version: 2,
        users,
        syncTokens,
        sessionSecret: this.config.sessionSecret || parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
      this.writeState(state);
      return state;
    }

    const users: StoredUser[] = [];
    this.seedAdminFromEnv(users);

    const state: StoredAuth = {
      version: 2,
      users,
      syncTokens: [],
      sessionSecret: this.config.sessionSecret || crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };
    this.writeState(state);
    return state;
  }

  private writeState(state: StoredAuth): void {
    writeFileDurableSync(this.authFile, JSON.stringify(state, null, 2), 0o600);
  }

  private loadPersistedSessions(): void {
    if (!fs.existsSync(this.sessionsFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8')) as {
        sessions?: Partial<ServerSession>[];
        lockedPangolinUsers?: string[];
      };
      const now = Date.now();
      let pruned = false;
      if (Array.isArray(raw.sessions)) {
        for (const item of raw.sessions) {
          if (
            !item ||
            typeof item.sid !== 'string' ||
            typeof item.userId !== 'string' ||
            typeof item.username !== 'string' ||
            typeof item.expiresAt !== 'number' ||
            item.expiresAt <= now
          ) {
            pruned = true;
            continue;
          }
          const user = this.state.users.find((u) => u.id === item.userId);
          if (!user || user.disabled || user.tokenVersion !== item.tokenVersion) {
            pruned = true;
            continue;
          }
          const createdAt = Number(item.createdAt) || now;
          const lastActivityAt = Number(item.lastActivityAt) || createdAt;
          let locked = Boolean(item.locked);
          if (
            !locked &&
            this.config.idleLockMinutes > 0 &&
            now - lastActivityAt > this.config.idleLockMinutes * 60_000
          ) {
            locked = true;
            pruned = true;
          }
          this.sessions.set(item.sid, {
            sid: item.sid,
            userId: item.userId,
            username: item.username,
            role: user.role,
            tokenVersion: user.tokenVersion,
            locked,
            failedUnlockAttempts: Number(item.failedUnlockAttempts) || 0,
            createdAt,
            lastActivityAt,
            expiresAt: item.expiresAt,
          });
        }
      }
      if (Array.isArray(raw.lockedPangolinUsers)) {
        for (const u of raw.lockedPangolinUsers) {
          if (typeof u === 'string' && u.trim()) {
            this.lockedPangolinUsers.add(normalizeUsername(u));
          }
        }
      }
      if (pruned) this.persistSessions();
    } catch {
      // ignore corrupted sessions.json — users simply sign in cleanly
    }
  }

  private persistSessions(): void {
    try {
      const payload = {
        version: 1,
        sessions: Array.from(this.sessions.values()),
        lockedPangolinUsers: Array.from(this.lockedPangolinUsers),
      };
      writeFileDurableSync(this.sessionsFile, JSON.stringify(payload), 0o600);
    } catch {
      // non-fatal; sessions remain active in memory
    }
  }

  public getInternalToken(): string {
    return this.internalToken;
  }

  public isInternalRequest(req: Request): boolean {
    if (!isLoopbackIp(req.socket?.remoteAddress)) return false;
    // Reject requests arriving through any loopback reverse proxy (e.g. cloudflared/nginx/traefik)
    if (hasProxyForwardingHeaders(req) || req.headers['x-tabby-proxy-secret']) {
      return false;
    }
    const header = req.get('x-tabby-internal-token');
    if (!header) return false;
    return safeTimingEqual(header, this.internalToken);
  }

  public needsSetup(): boolean {
    if (this.config.authMode === 'pangolin') return false;
    return this.state.users.length === 0;
  }

  public getPangolinUser(req: IncomingMessage | Request): string | null {
    // Only trust forward-auth identity headers from an explicitly trusted proxy peer
    if (!this.config.trustProxy || !isTrustedProxyIp(req.socket?.remoteAddress, this.config)) {
      return null;
    }
    // Optional shared proxy secret prevents LAN clients from spoofing forward-auth headers
    if (this.config.proxySharedSecret) {
      const rawSecret = req.headers['x-tabby-proxy-secret'];
      const secretVal = Array.isArray(rawSecret) ? rawSecret[0] : rawSecret;
      if (!secretVal || typeof secretVal !== 'string' || !safeTimingEqual(secretVal, this.config.proxySharedSecret)) {
        return null;
      }
    }
    // Single configured forward-auth header only (default: remote-user) — never fall back across multiple spoofable headers
    const raw = req.headers[this.config.proxyAuthHeader];
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (!val || typeof val !== 'string') return null;
    const cleaned = val.trim();
    return cleaned.length > 0 && cleaned.length <= 128 ? cleaned : null;
  }

  private resolvePangolinIdentity(
    rawUser: string | null
  ): { allowed: boolean; normalized: string; role: UserRole; userId: string } | null {
    if (!rawUser) return null;
    const normalized = normalizeUsername(rawUser);
    if (!normalized) return null;
    const matched = this.state.users.find((u) => u.username === normalized);
    if (matched) {
      if (matched.disabled) {
        return { allowed: false, normalized, role: matched.role, userId: matched.id };
      }
      return { allowed: true, normalized, role: matched.role, userId: matched.id };
    }
    // Pure proxy-only deployment with no local accounts grants admin; if local accounts exist, default unknown proxy users to standard 'user'
    const role: UserRole = this.state.users.length === 0 ? 'admin' : 'user';
    return { allowed: true, normalized, role, userId: `pangolin:${normalized}` };
  }

  private getBucketMap(clientKey: string): Map<string, RateBucket> {
    return clientKey.startsWith('share-meta:') ? this.metaRateBuckets : this.rateBuckets;
  }

  private pruneRateBuckets(map: Map<string, RateBucket>, now: number): void {
    if (map.size < MAX_RATE_BUCKETS) return;
    for (const [k, v] of map.entries()) {
      if (now > v.resetAt) map.delete(k);
    }
    if (map.size >= MAX_RATE_BUCKETS) {
      // Never evict an active locked-out attacker bucket: evict the lowest-count (earliest-expiring) entry instead
      let victimKey: string | null = null;
      let victimCount = Infinity;
      let victimReset = Infinity;
      for (const [k, v] of map.entries()) {
        if (v.count < victimCount || (v.count === victimCount && v.resetAt < victimReset)) {
          victimKey = k;
          victimCount = v.count;
          victimReset = v.resetAt;
          if (victimCount <= 1) break;
        }
      }
      if (victimKey) map.delete(victimKey);
    }
  }

  public checkRateLimit(clientKey: string, maxAttempts = MAX_ATTEMPTS): { allowed: boolean; retryAfterSec: number } {
    const map = this.getBucketMap(clientKey);
    const now = Date.now();
    const bucket = map.get(clientKey);
    if (!bucket || now > bucket.resetAt) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (bucket.count >= maxAttempts) {
      return { allowed: false, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  /**
   * Atomically checks and reserves one attempt slot BEFORE running async scrypt work so concurrent
   * bursts cannot bypass per-IP or per-account rate limits. Call releaseRateAttempt() on success/503.
   */
  public reserveRateAttempt(
    clientKey: string,
    maxAttempts = MAX_ATTEMPTS,
    windowMs = ATTEMPT_WINDOW_MS
  ): { allowed: boolean; retryAfterSec: number } {
    const map = this.getBucketMap(clientKey);
    const now = Date.now();
    const existing = map.get(clientKey);
    if (existing && now <= existing.resetAt) {
      if (existing.count >= maxAttempts) {
        return { allowed: false, retryAfterSec: Math.ceil((existing.resetAt - now) / 1000) };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSec: 0 };
    }
    this.pruneRateBuckets(map, now);
    map.set(clientKey, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  public releaseRateAttempt(clientKey: string): void {
    const map = this.getBucketMap(clientKey);
    const bucket = map.get(clientKey);
    if (!bucket) return;
    bucket.count -= 1;
    if (bucket.count <= 0) {
      map.delete(clientKey);
    }
  }

  public recordFailedAttempt(clientKey: string, windowMs = ATTEMPT_WINDOW_MS): void {
    const map = this.getBucketMap(clientKey);
    const now = Date.now();
    // Look up existing active bucket BEFORE pruning so a full map never drops the active bucket first
    const existing = map.get(clientKey);
    if (existing && now <= existing.resetAt) {
      existing.count += 1;
      return;
    }
    this.pruneRateBuckets(map, now);
    map.set(clientKey, { count: 1, resetAt: now + windowMs });
  }

  public clearRateLimit(clientKey: string): void {
    this.getBucketMap(clientKey).delete(clientKey);
  }

  public toPublicUser(user: StoredUser): UserAccountPublic {
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      disabled: user.disabled,
      hasPin: Boolean(user.pinHash),
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
    };
  }

  public listUsers(): UserAccountPublic[] {
    return this.state.users.map((u) => this.toPublicUser(u));
  }

  public async setupAdmin(usernameRaw: string, password: string, pin?: string): Promise<StoredUser> {
    if (!this.needsSetup()) {
      throw new Error('Initial admin account is already configured');
    }
    const username = normalizeUsername(usernameRaw || 'admin');
    if (!USERNAME_REGEX.test(username)) {
      throw new Error('Username must be 2–32 characters (letters, numbers, ., _, -)');
    }
    if (!password || password.length < 10) {
      throw new Error('Master password must be at least 10 characters');
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new Error(`Master password must be at most ${MAX_PASSWORD_LENGTH} characters`);
    }
    const trimmedPin = typeof pin === 'string' ? pin.trim() : '';
    if (trimmedPin.length > 0 && (trimmedPin.length < 4 || trimmedPin.length > MAX_PIN_LENGTH)) {
      throw new Error(`Quick-lock PIN must be 4–${MAX_PIN_LENGTH} characters`);
    }

    const passwordHash = await hashSecretAsync(password);
    const pinHash = trimmedPin.length >= 4 ? await hashSecretAsync(trimmedPin) : null;

    // Re-check after async hashing to prevent concurrent setup race
    if (!this.needsSetup()) {
      throw new Error('Initial admin account is already configured');
    }

    const admin: StoredUser = {
      id: crypto.randomUUID(),
      username,
      passwordHash,
      pinHash,
      role: 'admin',
      disabled: false,
      tokenVersion: 1,
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
    };
    this.state.users.push(admin);
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    this.bootSetupToken = null;
    try {
      if (fs.existsSync(this.setupTokenFile)) fs.unlinkSync(this.setupTokenFile);
    } catch {
      // ignore cleanup error
    }
    return admin;
  }

  public async createUser(
    usernameRaw: string,
    password: string,
    role: UserRole = 'user',
    pin?: string
  ): Promise<UserAccountPublic> {
    const username = normalizeUsername(usernameRaw);
    if (!USERNAME_REGEX.test(username)) {
      throw new Error('Username must be 2–32 characters (letters, numbers, ., _, -)');
    }
    if (this.state.users.some((u) => u.username === username)) {
      throw new Error('A user with that username already exists');
    }
    if (!password || password.length < 10) {
      throw new Error('Password must be at least 10 characters');
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
    }
    const trimmedPin = typeof pin === 'string' ? pin.trim() : '';
    if (trimmedPin.length > 0 && (trimmedPin.length < 4 || trimmedPin.length > MAX_PIN_LENGTH)) {
      throw new Error(`Quick-lock PIN must be 4–${MAX_PIN_LENGTH} characters`);
    }
    const passwordHash = await hashSecretAsync(password);
    const pinHash = trimmedPin.length >= 4 ? await hashSecretAsync(trimmedPin) : null;
    if (this.state.users.some((u) => u.username === username)) {
      throw new Error('A user with that username already exists');
    }
    const user: StoredUser = {
      id: crypto.randomUUID(),
      username,
      passwordHash,
      pinHash,
      role: role === 'admin' ? 'admin' : 'user',
      disabled: false,
      tokenVersion: 1,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
    };
    this.state.users.push(user);
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return this.toPublicUser(user);
  }

  public setUserDisabled(userId: string, disabled: boolean, actorUserId: string): UserAccountPublic {
    const user = this.state.users.find((u) => u.id === userId);
    if (!user) throw new Error('User not found');
    if (user.id === actorUserId && disabled) {
      throw new Error('You cannot disable your own active account');
    }
    user.disabled = disabled;
    if (disabled) {
      user.tokenVersion += 1;
      this.revokeAllUserSessions(user.id);
      this.emitRevocation({ sid: `pangolin:${user.username}`, userId: `pangolin:${user.username}` });
      this.state.syncTokens = (this.state.syncTokens || []).filter((t) => t.userId !== user.id);
    }
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return this.toPublicUser(user);
  }

  public deleteUser(userId: string, actorUserId: string): void {
    if (userId === actorUserId) {
      throw new Error('You cannot delete your own active account');
    }
    const idx = this.state.users.findIndex((u) => u.id === userId);
    if (idx < 0) throw new Error('User not found');
    const [removed] = this.state.users.splice(idx, 1);
    this.revokeAllUserSessions(removed.id);
    this.emitRevocation({ sid: `pangolin:${removed.username}`, userId: `pangolin:${removed.username}` });
    this.state.syncTokens = (this.state.syncTokens || []).filter((t) => t.userId !== removed.id);
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
  }

  public async authenticateUser(usernameRaw: string, password: string): Promise<StoredUser | null> {
    if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
      return null;
    }
    const username = normalizeUsername(usernameRaw || '');
    const user = this.state.users.find((u) => u.username === username);
    if (!user || user.disabled) {
      // Equalize scrypt work so invalid usernames do not fast-fail
      await verifySecretAsync(password || '', DUMMY_HASH);
      return null;
    }
    const expectedHash = user.passwordHash;
    const expectedVersion = user.tokenVersion;
    if (!(await verifySecretAsync(password, expectedHash))) {
      return null;
    }
    // Re-verify live user state after async scrypt to prevent TOCTOU across concurrent disable/delete/password-change
    const liveUser = this.state.users.find((u) => u.id === user.id);
    if (
      !liveUser ||
      liveUser.disabled ||
      liveUser.passwordHash !== expectedHash ||
      liveUser.tokenVersion !== expectedVersion
    ) {
      return null;
    }
    liveUser.lastLoginAt = new Date().toISOString();
    this.writeState(this.state);
    return liveUser;
  }

  public async changeCredentials(
    userId: string,
    currentPassword: string,
    newPassword?: string,
    newPin?: string | null
  ): Promise<StoredUser> {
    const user = this.state.users.find((u) => u.id === userId);
    if (!user || user.disabled) throw new Error('Account not found');

    // Validate ALL inputs before performing scrypt or mutating any state
    if (newPassword !== undefined) {
      if (typeof newPassword !== 'string' || newPassword.length < 10) {
        throw new Error('New password must be at least 10 characters');
      }
      if (newPassword.length > MAX_PASSWORD_LENGTH) {
        throw new Error(`New password must be at most ${MAX_PASSWORD_LENGTH} characters`);
      }
    }
    let cleanedPin: string | null | undefined = undefined;
    if (newPin === null) {
      cleanedPin = null;
    } else if (typeof newPin === 'string' && newPin.trim().length > 0) {
      const trimmedPin = newPin.trim();
      if (trimmedPin.length < 4 || trimmedPin.length > MAX_PIN_LENGTH) {
        throw new Error(`Quick-lock PIN must be 4–${MAX_PIN_LENGTH} characters`);
      }
      cleanedPin = trimmedPin;
    }

    const expectedHash = user.passwordHash;
    const expectedVersion = user.tokenVersion;
    if (
      typeof currentPassword !== 'string' ||
      currentPassword.length > MAX_PASSWORD_LENGTH ||
      !(await verifySecretAsync(currentPassword, expectedHash))
    ) {
      throw new Error('Current password is incorrect');
    }

    const nextPasswordHash = newPassword !== undefined ? await hashSecretAsync(newPassword) : undefined;
    const nextPinHash = typeof cleanedPin === 'string' ? await hashSecretAsync(cleanedPin) : cleanedPin;

    // Re-verify live user state after all async scrypt operations
    const liveUser = this.state.users.find((u) => u.id === userId);
    if (
      !liveUser ||
      liveUser.disabled ||
      liveUser.passwordHash !== expectedHash ||
      liveUser.tokenVersion !== expectedVersion
    ) {
      throw new Error('Account state changed — please retry');
    }

    if (nextPasswordHash !== undefined) {
      liveUser.passwordHash = nextPasswordHash;
      // Invalidate all existing sessions & sync tokens across all devices on password change
      liveUser.tokenVersion += 1;
      this.revokeAllUserSessions(liveUser.id);
      this.state.syncTokens = (this.state.syncTokens || []).filter((t) => t.userId !== liveUser.id);
    }
    if (nextPinHash === null) {
      liveUser.pinHash = null;
    } else if (typeof nextPinHash === 'string') {
      liveUser.pinHash = nextPinHash;
    }
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return liveUser;
  }

  public async verifyUnlockSecret(userId: string, secret: string): Promise<boolean> {
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const user = this.state.users.find((u) => u.id === userId && !u.disabled);
    if (!user) {
      await verifySecretAsync(secret || '', DUMMY_HASH);
      return false;
    }
    const pinHash = user.pinHash;
    const passwordHash = user.passwordHash;
    const expectedVersion = user.tokenVersion;
    // Run both PIN and password verification inside a SINGLE scrypt permit acquisition to prevent 503 PIN oracle
    const matched = await runWithScryptPermit(async () => {
      if (pinHash && secret.length <= MAX_PIN_LENGTH && (await verifySecretRaw(secret, pinHash))) {
        return true;
      }
      return verifySecretRaw(secret, passwordHash);
    });
    if (!matched) return false;
    const liveUser = this.state.users.find((u) => u.id === userId);
    return Boolean(liveUser && !liveUser.disabled && liveUser.tokenVersion === expectedVersion);
  }

  public async verifyPangolinUnlockSecret(pangolinUser: string, secret: string): Promise<boolean> {
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const normalized = normalizeUsername(pangolinUser);
    const matched =
      this.state.users.find((u) => !u.disabled && u.username === normalized) ??
      this.state.users.find((u) => !u.disabled && u.role === 'admin');
    if (!matched) {
      await verifySecretAsync(secret, DUMMY_HASH);
      return false;
    }
    return this.verifyUnlockSecret(matched.id, secret);
  }

  public canLockPangolinUser(pangolinUser: string): boolean {
    const normalized = normalizeUsername(pangolinUser);
    return this.state.users.some((u) => !u.disabled && (u.username === normalized || u.role === 'admin'));
  }

  public lockPangolinUser(pangolinUser: string): void {
    const normalized = normalizeUsername(pangolinUser);
    if (!normalized) return;
    this.lockedPangolinUsers.add(normalized);
    this.persistSessions();
    this.emitRevocation({ sid: `pangolin:${normalized}`, userId: `pangolin:${normalized}` });
  }

  public unlockPangolinUser(pangolinUser: string): void {
    const normalized = normalizeUsername(pangolinUser);
    if (normalized && this.lockedPangolinUsers.delete(normalized)) {
      this.persistSessions();
    }
  }

  public isPangolinUserLocked(pangolinUser: string | null): boolean {
    if (!pangolinUser) return false;
    return this.lockedPangolinUsers.has(normalizeUsername(pangolinUser));
  }

  public revokePangolinStreams(pangolinUser: string): void {
    const normalized = normalizeUsername(pangolinUser);
    if (!normalized) return;
    this.emitRevocation({ sid: `pangolin:${normalized}`, userId: `pangolin:${normalized}` });
  }

  private signToken(payload: SessionPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.state.sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyTokenSignature(token: unknown): SessionPayload | null {
    if (typeof token !== 'string' || !token) return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto.createHmac('sha256', this.state.sessionSecret).update(encoded).digest('base64url');
    if (!safeTimingEqual(sig, expectedSig)) {
      return null;
    }
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
      if (!payload.sid || !payload.uid || !payload.exp || Date.now() > payload.exp) return null;
      return payload;
    } catch {
      return null;
    }
  }

  public parseCookieToken(cookieHeader: string | undefined, requireHostCookie = false): string | undefined {
    if (!cookieHeader || typeof cookieHeader !== 'string') return undefined;
    let fallback: string | undefined;
    const parts = cookieHeader.split(';');
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0) continue;
      const rawKey = part.slice(0, eqIdx).trim();
      const rawVal = part.slice(eqIdx + 1).trim();
      if (rawKey === HOST_SESSION_COOKIE) {
        try {
          return decodeURIComponent(rawVal);
        } catch {
          return undefined;
        }
      }
      if (!requireHostCookie && rawKey === SESSION_COOKIE && fallback === undefined) {
        try {
          fallback = decodeURIComponent(rawVal);
        } catch {
          fallback = undefined;
        }
      }
    }
    return fallback;
  }

  public isHttpsRequest(req?: IncomingMessage | Request): boolean {
    if (this.config.forceSecureCookies) return true;
    if (!req) return false;
    if (isProxiedHttps(req, this.config)) return true;
    // If TABBY_PUBLIC_URL is an https:// origin and the incoming Host matches it, treat as HTTPS
    // even if a reverse proxy omitted X-Forwarded-Proto (prevents cookie downgrade on public HTTPS host).
    if (this.publicUrlIsHttps && this.publicUrlHost) {
      const rawHost = req.headers.host;
      const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost || '').split(',')[0].trim().toLowerCase();
      if (host && host === this.publicUrlHost) {
        return true;
      }
    }
    return false;
  }

  private checkIdleLock(session: ServerSession, now: number): boolean {
    if (session.locked) return true;
    if (this.config.idleLockMinutes <= 0) return false;
    const idleMs = now - (session.lastActivityAt || session.createdAt);
    if (idleMs > this.config.idleLockMinutes * 60_000) {
      session.locked = true;
      this.persistSessions();
      this.emitRevocation({ sid: session.sid });
      return true;
    }
    return false;
  }

  public touchSessionActivity(sid: string): void {
    const session = this.sessions.get(sid);
    if (!session || session.locked) return;
    const now = Date.now();
    if (now - session.lastActivityAt < 10_000) return;
    session.lastActivityAt = now;
    if (now - this.lastActivityPersistAt >= ACTIVITY_PERSIST_INTERVAL_MS) {
      this.lastActivityPersistAt = now;
      this.persistSessions();
    }
  }

  private pruneSessions(targetUserId?: string): void {
    const now = Date.now();
    let changed = false;
    for (const [sid, session] of this.sessions.entries()) {
      if (now > session.expiresAt) {
        this.sessions.delete(sid);
        changed = true;
      }
    }
    if (targetUserId) {
      const userSids: string[] = [];
      for (const [sid, session] of this.sessions.entries()) {
        if (session.userId === targetUserId) userSids.push(sid);
      }
      while (userSids.length >= MAX_SESSIONS_PER_USER) {
        const oldest = userSids.shift();
        if (!oldest) break;
        this.sessions.delete(oldest);
        this.emitRevocation({ sid: oldest });
        changed = true;
      }
    }
    while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      // Evict oldest non-admin session first so standard users cannot evict active admin sessions
      let victimSid: string | undefined;
      for (const [sid, s] of this.sessions.entries()) {
        if (s.role !== 'admin') {
          victimSid = sid;
          break;
        }
      }
      if (!victimSid) {
        victimSid = this.sessions.keys().next().value;
      }
      if (!victimSid) break;
      this.sessions.delete(victimSid);
      this.emitRevocation({ sid: victimSid });
      changed = true;
    }
    if (changed) this.persistSessions();
  }

  public createSessionCookie(req: Request, res: Response, user: StoredUser, locked = false): ServerSession {
    this.pruneSessions(user.id);
    const now = Date.now();
    const sid = crypto.randomBytes(24).toString('base64url');
    const session: ServerSession = {
      sid,
      userId: user.id,
      username: user.username,
      role: user.role,
      tokenVersion: user.tokenVersion,
      locked,
      failedUnlockAttempts: 0,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(sid, session);
    this.persistSessions();

    const token = this.signToken({
      sid,
      uid: user.id,
      ver: user.tokenVersion,
      iat: now,
      exp: session.expiresAt,
    });
    const isHttps = this.isHttpsRequest(req);
    if (isHttps) {
      res.cookie(HOST_SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: true,
        path: '/',
        maxAge: SESSION_TTL_MS,
      });
      res.clearCookie(SESSION_COOKIE, {
        httpOnly: true,
        sameSite: 'lax',
        secure: true,
        path: '/',
      });
    } else {
      res.cookie(SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: false,
        path: '/',
        maxAge: SESSION_TTL_MS,
      });
    }
    return session;
  }

  public lockSession(sid: string): boolean {
    const session = this.sessions.get(sid);
    if (!session) return false;
    // Idempotent lock: NEVER reset failedUnlockAttempts on an already-locked session
    if (session.locked) {
      return true;
    }
    session.locked = true;
    session.failedUnlockAttempts = 0;
    this.persistSessions();
    this.emitRevocation({ sid });
    return true;
  }

  public tryBeginSessionUnlock(sid: string): boolean {
    if (this.unlockInFlight.has(sid)) return false;
    this.unlockInFlight.add(sid);
    return true;
  }

  public endSessionUnlock(sid: string): void {
    this.unlockInFlight.delete(sid);
  }

  public recordFailedSessionUnlock(sid: string): { revoked: boolean; attempts: number } {
    const session = this.sessions.get(sid);
    if (!session) return { revoked: true, attempts: MAX_UNLOCK_FAILURES_PER_SESSION };
    session.failedUnlockAttempts = (session.failedUnlockAttempts || 0) + 1;
    if (session.failedUnlockAttempts >= MAX_UNLOCK_FAILURES_PER_SESSION) {
      this.revokeSession(sid);
      return { revoked: true, attempts: session.failedUnlockAttempts };
    }
    this.persistSessions();
    return { revoked: false, attempts: session.failedUnlockAttempts };
  }

  public unlockAndRotateSession(req: Request, res: Response, oldSid: string): ServerSession | null {
    const oldSession = this.sessions.get(oldSid);
    if (!oldSession) return null;
    const user = this.state.users.find((u) => u.id === oldSession.userId && !u.disabled);
    if (!user) return null;
    this.sessions.delete(oldSid);
    return this.createSessionCookie(req, res, user, false);
  }

  public revokeSession(sid: string): void {
    if (this.sessions.delete(sid)) {
      this.persistSessions();
      this.emitRevocation({ sid });
    }
  }

  public revokeAllUserSessions(userId: string): void {
    let changed = false;
    for (const [sid, session] of this.sessions.entries()) {
      if (session.userId === userId) {
        this.sessions.delete(sid);
        changed = true;
      }
    }
    if (changed) this.persistSessions();
    this.emitRevocation({ userId });
  }

  public clearSessionCookie(res: Response, req?: Request): void {
    const isHttps = this.isHttpsRequest(req);
    if (isHttps) {
      res.clearCookie(HOST_SESSION_COOKIE, {
        httpOnly: true,
        sameSite: 'lax',
        secure: true,
        path: '/',
      });
    }
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
      path: '/',
    });
  }

  public isSessionActive(sid: string): boolean {
    if (!sid) return false;
    if (sid.startsWith('pangolin:')) {
      const normalized = normalizeUsername(sid.slice('pangolin:'.length));
      if (!normalized || this.lockedPangolinUsers.has(normalized)) return false;
      const matched = this.state.users.find((u) => u.username === normalized);
      if (matched && matched.disabled) return false;
      return true;
    }
    const session = this.sessions.get(sid);
    const now = Date.now();
    if (!session || now > session.expiresAt) {
      if (session && now > session.expiresAt) {
        this.sessions.delete(sid);
        this.persistSessions();
      }
      return false;
    }
    if (this.checkIdleLock(session, now)) {
      return false;
    }
    const user = this.state.users.find((u) => u.id === session.userId);
    return Boolean(user && !user.disabled && user.tokenVersion === session.tokenVersion);
  }

  public resolveSessionFromToken(token: unknown): ServerSession | null {
    const payload = this.verifyTokenSignature(token);
    if (!payload) return null;
    const session = this.sessions.get(payload.sid);
    if (!session) return null;
    const now = Date.now();
    if (now > session.expiresAt) {
      this.sessions.delete(payload.sid);
      this.persistSessions();
      return null;
    }
    const user = this.state.users.find((u) => u.id === session.userId);
    if (!user || user.disabled || user.tokenVersion !== payload.ver || user.tokenVersion !== session.tokenVersion) {
      this.sessions.delete(payload.sid);
      this.persistSessions();
      return null;
    }
    this.checkIdleLock(session, now);
    return session;
  }

  public getRequestSession(req: Request): ServerSession | null {
    const requireHostCookie = this.isHttpsRequest(req);
    const rawHost = req.cookies?.[HOST_SESSION_COOKIE];
    const rawPlain = !requireHostCookie ? req.cookies?.[SESSION_COOKIE] : undefined;
    const token =
      (typeof rawHost === 'string' && rawHost ? rawHost : undefined) ??
      (typeof rawPlain === 'string' && rawPlain ? rawPlain : undefined) ??
      this.parseCookieToken(req.headers.cookie, requireHostCookie);
    return this.resolveSessionFromToken(token);
  }

  public getRequestAuthStatus(req: Request, overrideSession?: ServerSession | null): AuthStatus {
    const pangolinUser = this.getPangolinUser(req);
    const session = overrideSession !== undefined ? overrideSession : this.getRequestSession(req);

    if (this.config.authMode === 'pangolin') {
      // Fail-closed: require a non-empty identity header from a verified trusted proxy and check local disabled/role state
      const identity = this.resolvePangolinIdentity(pangolinUser);
      const authenticated = Boolean(identity?.allowed);
      const locked = Boolean(this.isPangolinUserLocked(pangolinUser) || session?.locked);
      return {
        mode: 'pangolin',
        needsSetup: false,
        authenticated,
        locked,
        username: authenticated ? pangolinUser : null,
        role: authenticated && identity ? identity.role : null,
        pangolinUser,
        idleLockMinutes: this.config.idleLockMinutes,
        publicUrl: this.config.publicUrl || undefined,
      };
    }

    const needsSetup = this.needsSetup();
    const authenticated = !needsSetup && Boolean(session);
    const locked = Boolean(session?.locked);

    return {
      mode: this.config.authMode,
      needsSetup,
      ...(needsSetup ? { setupTokenRequired: this.isSetupTokenRequired(req) } : {}),
      authenticated,
      locked,
      username: session?.username ?? null,
      role: session?.role ?? null,
      pangolinUser,
      idleLockMinutes: this.config.idleLockMinutes,
      publicUrl: this.config.publicUrl || undefined,
    };
  }

  public isAuthorized(req: Request): boolean {
    const status = this.getRequestAuthStatus(req);
    if (!status.authenticated || status.locked) return false;
    const session = this.getRequestSession(req);
    if (session && !session.locked) {
      this.touchSessionActivity(session.sid);
    }
    return true;
  }

  public isAdmin(req: Request): boolean {
    const status = this.getRequestAuthStatus(req);
    if (!status.authenticated || status.locked || status.role !== 'admin') return false;
    const session = this.getRequestSession(req);
    if (session && !session.locked) {
      this.touchSessionActivity(session.sid);
    }
    return true;
  }

  public getRequestActor(req: Request): {
    userId: string;
    role: UserRole;
    trackedSids: string[];
    trackedUserIds: string[];
  } | null {
    const status = this.getRequestAuthStatus(req);
    if (!status.authenticated || status.locked || !status.role) return null;
    const session = this.getRequestSession(req);
    const trackedSids: string[] = [];
    const trackedUserIds: string[] = [];
    if (session) {
      trackedSids.push(session.sid);
      trackedUserIds.push(session.userId);
    }
    if (this.config.authMode === 'pangolin') {
      const pangolinUser = this.getPangolinUser(req);
      const identity = this.resolvePangolinIdentity(pangolinUser);
      if (identity?.allowed) {
        const key = `pangolin:${identity.normalized}`;
        trackedSids.push(key);
        trackedUserIds.push(key);
        if (identity.userId !== key) {
          trackedUserIds.push(identity.userId);
        }
        return { userId: identity.userId, role: identity.role, trackedSids, trackedUserIds };
      }
      return null;
    }
    if (!session) return null;
    return { userId: session.userId, role: session.role, trackedSids, trackedUserIds };
  }

  public authorizeUpgrade(req: IncomingMessage): {
    authorized: boolean;
    sid: string;
    userId: string;
    trackedSids: string[];
    trackedUserIds: string[];
  } {
    const requireHostCookie = this.isHttpsRequest(req);
    if (this.config.authMode === 'pangolin') {
      const pangolinUser = this.getPangolinUser(req);
      const identity = this.resolvePangolinIdentity(pangolinUser);
      if (!identity?.allowed || this.isPangolinUserLocked(pangolinUser)) {
        return { authorized: false, sid: '', userId: '', trackedSids: [], trackedUserIds: [] };
      }
      const token = this.parseCookieToken(req.headers.cookie, requireHostCookie);
      const session = this.resolveSessionFromToken(token);
      if (session?.locked) {
        return { authorized: false, sid: '', userId: '', trackedSids: [], trackedUserIds: [] };
      }
      const pKey = `pangolin:${identity.normalized}`;
      const trackedSids = session ? [pKey, session.sid] : [pKey];
      const trackedUserIds = session ? [pKey, identity.userId, session.userId] : [pKey, identity.userId];
      return {
        authorized: true,
        sid: pKey,
        userId: identity.userId,
        trackedSids,
        trackedUserIds,
      };
    }
    if (this.needsSetup()) {
      return { authorized: false, sid: '', userId: '', trackedSids: [], trackedUserIds: [] };
    }
    const token = this.parseCookieToken(req.headers.cookie, requireHostCookie);
    const session = this.resolveSessionFromToken(token);
    if (!session || session.locked) {
      return { authorized: false, sid: '', userId: '', trackedSids: [], trackedUserIds: [] };
    }
    this.touchSessionActivity(session.sid);
    return {
      authorized: true,
      sid: session.sid,
      userId: session.userId,
      trackedSids: [session.sid],
      trackedUserIds: [session.userId],
    };
  }

  private extractBearerSyncToken(req: Request): string | null {
    const raw = req.get('authorization') || '';
    if (!raw.startsWith('Bearer ')) return null;
    const token = raw.slice(7).trim();
    if (!token.startsWith('tabby_sync_') || token.length < 32 || token.length > 200) return null;
    return token;
  }

  public createSyncToken(user: StoredUser, deviceName?: string): { token: string; id: string } {
    const raw = `tabby_sync_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');
    const id = crypto.randomUUID();
    const cleanedDevice = String(deviceName || 'Desktop').trim().slice(0, 64) || 'Desktop';

    const now = Date.now();
    // Prune expired tokens before enforcing the per-user cap
    const list = (Array.isArray(this.state.syncTokens) ? this.state.syncTokens : []).filter(
      (t) => !t.expiresAt || Date.parse(t.expiresAt) > now
    );
    // Keep at most 20 active sync tokens per user (FIFO eviction)
    const userTokens = list.filter((t) => t.userId === user.id);
    while (userTokens.length >= 20) {
      const oldest = userTokens.shift();
      if (!oldest) break;
      const idx = list.findIndex((t) => t.id === oldest.id);
      if (idx >= 0) list.splice(idx, 1);
    }

    list.push({
      id,
      userId: user.id,
      tokenHash,
      tokenVersion: user.tokenVersion,
      deviceName: cleanedDevice,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SYNC_TOKEN_TTL_MS).toISOString(),
      lastUsedAt: null,
    });
    this.state.syncTokens = list;
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return { token: raw, id };
  }

  public verifySyncToken(req: Request): StoredUser | null {
    // In pangolin mode, require verified unlocked forward-auth identity even for sync tokens
    if (this.config.authMode === 'pangolin') {
      const pUser = this.getPangolinUser(req);
      const identity = this.resolvePangolinIdentity(pUser);
      if (!identity?.allowed || this.isPangolinUserLocked(pUser)) {
        return null;
      }
    }
    const raw = this.extractBearerSyncToken(req);
    if (!raw) return null;
    const candidateHash = Buffer.from(crypto.createHash('sha256').update(raw).digest('hex'), 'hex');
    const list = Array.isArray(this.state.syncTokens) ? this.state.syncTokens : [];
    const now = Date.now();
    for (const entry of list) {
      const storedHash = Buffer.from(entry.tokenHash, 'hex');
      if (storedHash.length !== candidateHash.length) continue;
      if (crypto.timingSafeEqual(storedHash, candidateHash)) {
        const createdMs = Date.parse(entry.createdAt) || 0;
        const maxExpMs = createdMs > 0 ? createdMs + SYNC_TOKEN_MAX_LIFETIME_MS : Infinity;
        const expMs = Math.min(entry.expiresAt ? Date.parse(entry.expiresAt) : maxExpMs, maxExpMs);
        if (now > expMs) {
          return null;
        }
        const user = this.state.users.find((u) => u.id === entry.userId);
        if (!user || user.disabled || user.tokenVersion !== entry.tokenVersion) {
          return null;
        }
        entry.lastUsedAt = new Date(now).toISOString();
        // Sliding renewal bounded by SYNC_TOKEN_MAX_LIFETIME_MS
        if (Number.isFinite(expMs) && expMs - now < SYNC_TOKEN_RENEW_THRESHOLD_MS) {
          const nextExp = Math.min(now + SYNC_TOKEN_TTL_MS, maxExpMs);
          if (nextExp > expMs) {
            entry.expiresAt = new Date(nextExp).toISOString();
            this.state.updatedAt = new Date(now).toISOString();
            this.writeState(this.state);
          }
        }
        return user;
      }
    }
    return null;
  }

  public listSyncTokens(actorUserId: string, isAdmin: boolean): PublicSyncToken[] {
    const now = Date.now();
    const list = (Array.isArray(this.state.syncTokens) ? this.state.syncTokens : []).filter(
      (t) => !t.expiresAt || Date.parse(t.expiresAt) > now
    );
    return list
      .filter((t) => isAdmin || t.userId === actorUserId)
      .map((t) => ({
        id: t.id,
        userId: t.userId,
        deviceName: t.deviceName,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt ?? null,
        lastUsedAt: t.lastUsedAt,
      }));
  }

  public revokeSyncTokenById(id: string, actorUserId: string, isAdmin: boolean): boolean {
    const list = Array.isArray(this.state.syncTokens) ? this.state.syncTokens : [];
    const idx = list.findIndex((t) => t.id === id && (isAdmin || t.userId === actorUserId));
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.state.syncTokens = list;
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return true;
  }

  public revokeSyncToken(req: Request): boolean {
    const raw = this.extractBearerSyncToken(req);
    if (!raw) return false;
    const candidateHash = Buffer.from(crypto.createHash('sha256').update(raw).digest('hex'), 'hex');
    const list = Array.isArray(this.state.syncTokens) ? this.state.syncTokens : [];
    const idx = list.findIndex((entry) => {
      const storedHash = Buffer.from(entry.tokenHash, 'hex');
      return storedHash.length === candidateHash.length && crypto.timingSafeEqual(storedHash, candidateHash);
    });
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.state.syncTokens = list;
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return true;
  }
}
