import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { AuthStatus } from '@tabby/shared';
import type { GatewayConfig } from './config.js';

const SESSION_COOKIE = 'tabby_session';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

interface StoredAuth {
  passwordHash: string | null;
  pinHash: string | null;
  sessionSecret: string;
  internalToken: string;
  updatedAt: string;
}

interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  locked: boolean;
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

export class AuthManager {
  private readonly authFile: string;
  private readonly internalTokenFile: string;
  private state: StoredAuth;
  private readonly rateBuckets = new Map<string, RateBucket>();

  constructor(private readonly config: GatewayConfig) {
    fs.mkdirSync(config.configDir, { recursive: true });
    this.authFile = path.join(config.configDir, 'auth.json');
    this.internalTokenFile = path.join(config.configDir, '.internal-token');
    this.state = this.loadOrInit();
  }

  private loadOrInit(): StoredAuth {
    if (fs.existsSync(this.authFile)) {
      const parsed = JSON.parse(fs.readFileSync(this.authFile, 'utf8')) as Partial<StoredAuth>;
      const state: StoredAuth = {
        passwordHash: parsed.passwordHash ?? null,
        pinHash: parsed.pinHash ?? null,
        sessionSecret: this.config.sessionSecret || parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
        internalToken: parsed.internalToken || crypto.randomBytes(32).toString('hex'),
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      };
      this.writeState(state);
      return state;
    }

    const initialPasswordHash = this.config.adminPassword ? hashSecret(this.config.adminPassword) : null;
    const state: StoredAuth = {
      passwordHash: initialPasswordHash,
      pinHash: null,
      sessionSecret: this.config.sessionSecret || crypto.randomBytes(32).toString('hex'),
      internalToken: crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };
    this.writeState(state);
    return state;
  }

  private writeState(state: StoredAuth): void {
    fs.writeFileSync(this.authFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.writeFileSync(this.internalTokenFile, state.internalToken, { mode: 0o600 });
  }

  public getInternalToken(): string {
    return this.state.internalToken;
  }

  public isInternalRequest(req: Request): boolean {
    const header = req.get('x-tabby-internal-token');
    if (!header) return false;
    const a = Buffer.from(header);
    const b = Buffer.from(this.state.internalToken);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  public needsSetup(): boolean {
    if (this.config.authMode === 'pangolin') return false;
    return !this.state.passwordHash;
  }

  public getPangolinUser(req: Request): string | null {
    return (
      req.get('remote-user') ||
      req.get('x-auth-user') ||
      req.get('x-forwarded-user') ||
      req.get('x-pangolin-user') ||
      null
    );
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

  public setupPassword(password: string, pin?: string): void {
    if (!this.needsSetup()) {
      throw new Error('Password is already configured');
    }
    if (!password || password.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }
    this.state.passwordHash = hashSecret(password);
    if (pin && pin.trim().length >= 4) {
      this.state.pinHash = hashSecret(pin.trim());
    }
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
  }

  public changeCredentials(currentPassword: string, newPassword?: string, newPin?: string | null): void {
    if (this.state.passwordHash && !verifySecret(currentPassword, this.state.passwordHash)) {
      throw new Error('Current password is incorrect');
    }
    if (newPassword !== undefined) {
      if (newPassword.length < 8) {
        throw new Error('New password must be at least 8 characters');
      }
      this.state.passwordHash = hashSecret(newPassword);
    }
    if (newPin === null) {
      this.state.pinHash = null;
    } else if (typeof newPin === 'string' && newPin.trim().length > 0) {
      if (newPin.trim().length < 4) {
        throw new Error('Quick-lock PIN must be at least 4 characters');
      }
      this.state.pinHash = hashSecret(newPin.trim());
    }
    this.state.updatedAt = new Date().toISOString();
    this.writeState(this.state);
  }

  public verifyPassword(password: string): boolean {
    if (!this.state.passwordHash) return false;
    return verifySecret(password, this.state.passwordHash);
  }

  public verifyUnlockSecret(secret: string): boolean {
    if (this.state.pinHash && verifySecret(secret, this.state.pinHash)) {
      return true;
    }
    if (this.state.passwordHash && verifySecret(secret, this.state.passwordHash)) {
      return true;
    }
    return false;
  }

  public signSession(payload: SessionPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.state.sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  public verifySessionToken(token: string | undefined): SessionPayload | null {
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
      if (!payload.exp || Date.now() > payload.exp) return null;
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
        return decodeURIComponent(rest.join('='));
      }
    }
    return undefined;
  }

  public setSessionCookie(req: Request, res: Response, locked = false): void {
    const now = Date.now();
    const token = this.signSession({
      sub: this.getPangolinUser(req) ?? 'owner',
      iat: now,
      exp: now + SESSION_TTL_MS,
      locked,
    });
    const isHttps = req.secure || req.get('x-forwarded-proto') === 'https';
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
      path: '/',
      maxAge: SESSION_TTL_MS,
    });
  }

  public clearSessionCookie(res: Response): void {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  public getRequestAuthStatus(req: Request): AuthStatus {
    const pangolinUser = this.getPangolinUser(req);
    const token = (req.cookies?.[SESSION_COOKIE] as string | undefined) ?? this.parseCookieToken(req.headers.cookie);
    const session = this.verifySessionToken(token);

    if (this.config.authMode === 'pangolin') {
      return {
        mode: 'pangolin',
        needsSetup: false,
        authenticated: true,
        locked: session?.locked ?? false,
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

  public isAuthorizedCookieHeader(cookieHeader: string | undefined): boolean {
    if (this.config.authMode === 'pangolin') {
      const token = this.parseCookieToken(cookieHeader);
      const session = this.verifySessionToken(token);
      return !(session?.locked ?? false);
    }
    if (this.needsSetup()) return false;
    const token = this.parseCookieToken(cookieHeader);
    const session = this.verifySessionToken(token);
    return Boolean(session && !session.locked);
  }
}
