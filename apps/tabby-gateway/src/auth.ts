import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import type { AuthStatus, UserAccountPublic, UserRole } from '@tabby/shared';
import type { GatewayConfig } from './config.js';

const SESSION_COOKIE = 'tabby_session';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_RATE_BUCKETS = 10_000;
const MAX_ACTIVE_SESSIONS = 2_000;
const USERNAME_REGEX = /^[a-z0-9._-]{2,32}$/;
export const MAX_PASSWORD_LENGTH = 256;
export const MAX_PIN_LENGTH = 64;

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

interface StoredAuth {
  version: number;
  users: StoredUser[];
  syncTokens?: StoredSyncToken[];
  sessionSecret: string;
  internalToken: string;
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
  createdAt: number;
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

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export class AuthManager {
  private readonly authFile: string;
  private readonly internalTokenFile: string;
  private state: StoredAuth;
  private readonly sessions = new Map<string, ServerSession>();
  private readonly rateBuckets = new Map<string, RateBucket>();
  private readonly revokeListeners = new Set<(event: { sid?: string; userId?: string }) => void>();

  constructor(private readonly config: GatewayConfig) {
    fs.mkdirSync(config.configDir, { recursive: true });
    this.authFile = path.join(config.configDir, 'auth.json');
    this.internalTokenFile = path.join(config.configDir, '.internal-token');
    this.state = this.loadOrInit();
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

  private loadOrInit(): StoredAuth {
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

      const state: StoredAuth = {
        version: 2,
        users,
        syncTokens: Array.isArray(parsed.syncTokens) ? parsed.syncTokens : [],
        sessionSecret: this.config.sessionSecret || parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
        internalToken: parsed.internalToken || crypto.randomBytes(32).toString('hex'),
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
      this.writeState(state);
      return state;
    }

    const users: StoredUser[] = [];
    if (this.config.adminPassword) {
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

    const state: StoredAuth = {
      version: 2,
      users,
      syncTokens: [],
      sessionSecret: this.config.sessionSecret || crypto.randomBytes(32).toString('hex'),
      internalToken: crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };
    this.writeState(state);
    return state;
  }

  private writeState(state: StoredAuth): void {
    const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const tmp = `${this.authFile}.${suffix}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.authFile);
    const tokenTmp = `${this.internalTokenFile}.${suffix}`;
    fs.writeFileSync(tokenTmp, state.internalToken, { mode: 0o600 });
    fs.renameSync(tokenTmp, this.internalTokenFile);
  }

  public getInternalToken(): string {
    return this.state.internalToken;
  }

  public isInternalRequest(req: Request): boolean {
    const remote = req.socket.remoteAddress || '';
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) return false;
    const header = req.get('x-tabby-internal-token');
    if (!header) return false;
    const a = Buffer.from(header);
    const b = Buffer.from(this.state.internalToken);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  public needsSetup(): boolean {
    if (this.config.authMode === 'pangolin') return false;
    return this.state.users.length === 0;
  }

  public getPangolinUser(req: IncomingMessage | Request): string | null {
    // Never trust spoofable proxy identity headers when trustProxy is disabled
    if (!this.config.trustProxy) return null;
    const headers = req.headers;
    const raw =
      headers['remote-user'] ||
      headers['x-auth-user'] ||
      headers['x-forwarded-user'] ||
      headers['x-pangolin-user'];
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (!val || typeof val !== 'string') return null;
    const cleaned = val.trim();
    return cleaned.length > 0 && cleaned.length <= 128 ? cleaned : null;
  }

  private pruneRateBuckets(now: number): void {
    if (this.rateBuckets.size < MAX_RATE_BUCKETS) return;
    for (const [k, v] of this.rateBuckets.entries()) {
      if (now > v.resetAt) this.rateBuckets.delete(k);
    }
    if (this.rateBuckets.size >= MAX_RATE_BUCKETS) {
      const firstKey = this.rateBuckets.keys().next().value;
      if (firstKey) this.rateBuckets.delete(firstKey);
    }
  }

  public checkRateLimit(clientKey: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const bucket = this.rateBuckets.get(clientKey);
    if (!bucket || now > bucket.resetAt) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (bucket.count >= MAX_ATTEMPTS) {
      return { allowed: false, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  public recordFailedAttempt(clientKey: string): void {
    const now = Date.now();
    this.pruneRateBuckets(now);
    const bucket = this.rateBuckets.get(clientKey);
    if (!bucket || now > bucket.resetAt) {
      this.rateBuckets.set(clientKey, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    } else {
      bucket.count += 1;
    }
  }

  public clearRateLimit(clientKey: string): void {
    this.rateBuckets.delete(clientKey);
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

  public setupAdmin(usernameRaw: string, password: string, pin?: string): StoredUser {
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

    const admin: StoredUser = {
      id: crypto.randomUUID(),
      username,
      passwordHash: hashSecret(password),
      pinHash: trimmedPin.length >= 4 ? hashSecret(trimmedPin) : null,
      role: 'admin',
      disabled: false,
      tokenVersion: 1,
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
    };
    this.state.users.push(admin);
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return admin;
  }

  public createUser(usernameRaw: string, password: string, role: UserRole = 'user', pin?: string): UserAccountPublic {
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
    const user: StoredUser = {
      id: crypto.randomUUID(),
      username,
      passwordHash: hashSecret(password),
      pinHash: trimmedPin.length >= 4 ? hashSecret(trimmedPin) : null,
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
    this.state.syncTokens = (this.state.syncTokens || []).filter((t) => t.userId !== removed.id);
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
  }

  public authenticateUser(usernameRaw: string, password: string): StoredUser | null {
    if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
      return null;
    }
    const username = normalizeUsername(usernameRaw || '');
    const user = this.state.users.find((u) => u.username === username);
    if (!user || user.disabled) {
      // Equalize scrypt work so invalid usernames do not fast-fail
      verifySecret(password || '', DUMMY_HASH);
      return null;
    }
    if (!verifySecret(password, user.passwordHash)) {
      return null;
    }
    user.lastLoginAt = new Date().toISOString();
    this.writeState(this.state);
    return user;
  }

  public changeCredentials(
    userId: string,
    currentPassword: string,
    newPassword?: string,
    newPin?: string | null
  ): StoredUser {
    const user = this.state.users.find((u) => u.id === userId);
    if (!user || user.disabled) throw new Error('Account not found');
    if (
      typeof currentPassword !== 'string' ||
      currentPassword.length > MAX_PASSWORD_LENGTH ||
      !verifySecret(currentPassword, user.passwordHash)
    ) {
      throw new Error('Current password is incorrect');
    }
    if (newPassword !== undefined) {
      if (newPassword.length < 10) {
        throw new Error('New password must be at least 10 characters');
      }
      if (newPassword.length > MAX_PASSWORD_LENGTH) {
        throw new Error(`New password must be at most ${MAX_PASSWORD_LENGTH} characters`);
      }
      user.passwordHash = hashSecret(newPassword);
      // Invalidate all existing sessions & sync tokens across all devices on password change
      user.tokenVersion += 1;
      this.revokeAllUserSessions(user.id);
      this.state.syncTokens = (this.state.syncTokens || []).filter((t) => t.userId !== user.id);
    }
    if (newPin === null) {
      user.pinHash = null;
    } else if (typeof newPin === 'string' && newPin.trim().length > 0) {
      const trimmedPin = newPin.trim();
      if (trimmedPin.length < 4 || trimmedPin.length > MAX_PIN_LENGTH) {
        throw new Error(`Quick-lock PIN must be 4–${MAX_PIN_LENGTH} characters`);
      }
      user.pinHash = hashSecret(trimmedPin);
    }
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return user;
  }

  public verifyUnlockSecret(userId: string, secret: string): boolean {
    if (typeof secret !== 'string' || secret.length === 0 || secret.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const user = this.state.users.find((u) => u.id === userId && !u.disabled);
    if (!user) {
      verifySecret(secret || '', DUMMY_HASH);
      return false;
    }
    if (user.pinHash && secret.length <= MAX_PIN_LENGTH && verifySecret(secret, user.pinHash)) return true;
    return verifySecret(secret, user.passwordHash);
  }

  private signToken(payload: SessionPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.state.sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyTokenSignature(token: string | undefined): SessionPayload | null {
    if (!token) return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto.createHmac('sha256', this.state.sessionSecret).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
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

  public parseCookieToken(cookieHeader: string | undefined): string | undefined {
    if (!cookieHeader) return undefined;
    const parts = cookieHeader.split(';');
    for (const part of parts) {
      const [rawKey, ...rest] = part.trim().split('=');
      if (rawKey === SESSION_COOKIE) {
        try {
          return decodeURIComponent(rest.join('='));
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  private isHttpsRequest(req?: Request): boolean {
    if (!req) return false;
    if (req.secure) return true;
    if (!this.config.trustProxy) return false;
    const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
    return forwardedProto === 'https';
  }

  private pruneSessions(): void {
    const now = Date.now();
    for (const [sid, session] of this.sessions.entries()) {
      if (now > session.expiresAt) this.sessions.delete(sid);
    }
    while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
      this.emitRevocation({ sid: oldest });
    }
  }

  public createSessionCookie(req: Request, res: Response, user: StoredUser, locked = false): ServerSession {
    this.pruneSessions();
    const now = Date.now();
    const sid = crypto.randomBytes(24).toString('base64url');
    const session: ServerSession = {
      sid,
      userId: user.id,
      username: user.username,
      role: user.role,
      tokenVersion: user.tokenVersion,
      locked,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(sid, session);

    const token = this.signToken({
      sid,
      uid: user.id,
      ver: user.tokenVersion,
      iat: now,
      exp: session.expiresAt,
    });
    const isHttps = this.isHttpsRequest(req);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
      path: '/',
      maxAge: SESSION_TTL_MS,
    });
    return session;
  }

  public lockSession(sid: string): boolean {
    const session = this.sessions.get(sid);
    if (!session) return false;
    session.locked = true;
    this.emitRevocation({ sid });
    return true;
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
      this.emitRevocation({ sid });
    }
  }

  public revokeAllUserSessions(userId: string): void {
    for (const [sid, session] of this.sessions.entries()) {
      if (session.userId === userId) {
        this.sessions.delete(sid);
      }
    }
    this.emitRevocation({ userId });
  }

  public clearSessionCookie(res: Response, req?: Request): void {
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.isHttpsRequest(req),
      path: '/',
    });
  }

  public resolveSessionFromToken(token: string | undefined): ServerSession | null {
    const payload = this.verifyTokenSignature(token);
    if (!payload) return null;
    const session = this.sessions.get(payload.sid);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      this.sessions.delete(payload.sid);
      return null;
    }
    const user = this.state.users.find((u) => u.id === session.userId);
    if (!user || user.disabled || user.tokenVersion !== payload.ver || user.tokenVersion !== session.tokenVersion) {
      this.sessions.delete(payload.sid);
      return null;
    }
    return session;
  }

  public getRequestSession(req: Request): ServerSession | null {
    const token = (req.cookies?.[SESSION_COOKIE] as string | undefined) ?? this.parseCookieToken(req.headers.cookie);
    return this.resolveSessionFromToken(token);
  }

  public getRequestAuthStatus(req: Request, overrideSession?: ServerSession | null): AuthStatus {
    const pangolinUser = this.getPangolinUser(req);
    const session = overrideSession !== undefined ? overrideSession : this.getRequestSession(req);

    if (this.config.authMode === 'pangolin') {
      // Fail-closed: require a non-empty Pangolin identity header from the trusted proxy
      const authenticated = Boolean(pangolinUser);
      return {
        mode: 'pangolin',
        needsSetup: false,
        authenticated,
        locked: Boolean(session?.locked),
        username: pangolinUser,
        role: authenticated ? 'admin' : null,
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
    if (this.isInternalRequest(req)) return true;
    const status = this.getRequestAuthStatus(req);
    return status.authenticated && !status.locked;
  }

  public isAdmin(req: Request): boolean {
    if (this.isInternalRequest(req)) return true;
    const status = this.getRequestAuthStatus(req);
    return status.authenticated && !status.locked && status.role === 'admin';
  }

  public authorizeUpgrade(req: IncomingMessage): { authorized: boolean; sid: string; userId: string } {
    if (this.config.authMode === 'pangolin') {
      const pangolinUser = this.getPangolinUser(req);
      if (!pangolinUser) return { authorized: false, sid: '', userId: '' };
      const token = this.parseCookieToken(req.headers.cookie);
      const session = this.resolveSessionFromToken(token);
      if (session?.locked) return { authorized: false, sid: '', userId: '' };
      return { authorized: true, sid: `pangolin:${pangolinUser}`, userId: `pangolin:${pangolinUser}` };
    }
    if (this.needsSetup()) return { authorized: false, sid: '', userId: '' };
    const token = this.parseCookieToken(req.headers.cookie);
    const session = this.resolveSessionFromToken(token);
    if (!session || session.locked) return { authorized: false, sid: '', userId: '' };
    return { authorized: true, sid: session.sid, userId: session.userId };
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
      expiresAt: new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString(),
      lastUsedAt: null,
    });
    this.state.syncTokens = list;
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
    return { token: raw, id };
  }

  public verifySyncToken(req: Request): StoredUser | null {
    const raw = this.extractBearerSyncToken(req);
    if (!raw) return null;
    const candidateHash = Buffer.from(crypto.createHash('sha256').update(raw).digest('hex'), 'hex');
    const list = Array.isArray(this.state.syncTokens) ? this.state.syncTokens : [];
    for (const entry of list) {
      const storedHash = Buffer.from(entry.tokenHash, 'hex');
      if (storedHash.length !== candidateHash.length) continue;
      if (crypto.timingSafeEqual(storedHash, candidateHash)) {
        if (entry.expiresAt && Date.now() > Date.parse(entry.expiresAt)) {
          return null;
        }
        const user = this.state.users.find((u) => u.id === entry.userId);
        if (!user || user.disabled || user.tokenVersion !== entry.tokenVersion) {
          return null;
        }
        entry.lastUsedAt = new Date().toISOString();
        return user;
      }
    }
    return null;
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
