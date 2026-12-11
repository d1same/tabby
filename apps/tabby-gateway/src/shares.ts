import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ShareLinkRecord } from '@tabby/shared';
import { hashSecret, verifySecret, MAX_PASSWORD_LENGTH } from './auth.js';

interface StoredShare {
  token: string;
  filePath: string;
  fileName: string;
  createdAt: string;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  passwordHash: string | null;
}

export class ShareManager {
  private readonly storeFile: string;
  private shares: Map<string, StoredShare>;

  constructor(configDir: string) {
    fs.mkdirSync(configDir, { recursive: true });
    this.storeFile = path.join(configDir, 'shares.json');
    this.shares = this.load();
  }

  private load(): Map<string, StoredShare> {
    if (!fs.existsSync(this.storeFile)) {
      return new Map();
    }
    try {
      const list = JSON.parse(fs.readFileSync(this.storeFile, 'utf8')) as StoredShare[];
      return new Map(list.map((item) => [item.token, item]));
    } catch {
      return new Map();
    }
  }

  private save(): void {
    const list = Array.from(this.shares.values());
    const tmp = `${this.storeFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.storeFile);
  }

  private pruneExpired(): void {
    const now = Date.now();
    let changed = false;
    for (const [token, share] of this.shares.entries()) {
      const expired = share.expiresAt ? Date.parse(share.expiresAt) <= now : false;
      const exhausted = share.maxDownloads !== null && share.downloadCount >= share.maxDownloads;
      if (expired || exhausted) {
        this.shares.delete(token);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  public toPublicRecord(share: StoredShare, baseUrl: string): ShareLinkRecord {
    return {
      token: share.token,
      filePath: share.filePath,
      fileName: share.fileName,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      maxDownloads: share.maxDownloads,
      downloadCount: share.downloadCount,
      hasPassword: Boolean(share.passwordHash),
      shareUrl: `${baseUrl.replace(/\/+$/, '')}/s/${share.token}`,
    };
  }

  public createShare(
    options: {
      filePath: string;
      fileName: string;
      expiresInMinutes?: number | null;
      maxDownloads?: number | null;
      password?: string;
    },
    baseUrl: string
  ): ShareLinkRecord {
    this.pruneExpired();
    const trimmedPassword = typeof options.password === 'string' ? options.password.trim() : '';
    if (trimmedPassword.length > MAX_PASSWORD_LENGTH) {
      throw new Error(`Share password must be at most ${MAX_PASSWORD_LENGTH} characters`);
    }

    const token = crypto.randomBytes(24).toString('base64url');
    const now = new Date();
    const expiresAt =
      options.expiresInMinutes && options.expiresInMinutes > 0
        ? new Date(now.getTime() + options.expiresInMinutes * 60_000).toISOString()
        : null;
    const maxDownloads =
      options.maxDownloads && options.maxDownloads > 0 ? Math.floor(options.maxDownloads) : null;

    const record: StoredShare = {
      token,
      filePath: options.filePath,
      fileName: options.fileName,
      createdAt: now.toISOString(),
      expiresAt,
      maxDownloads,
      downloadCount: 0,
      passwordHash: trimmedPassword ? hashSecret(trimmedPassword) : null,
    };

    this.shares.set(token, record);
    this.save();
    return this.toPublicRecord(record, baseUrl);
  }

  public listShares(baseUrl: string): ShareLinkRecord[] {
    this.pruneExpired();
    return Array.from(this.shares.values())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((s) => this.toPublicRecord(s, baseUrl));
  }

  public getValidShare(token: string): StoredShare | null {
    this.pruneExpired();
    return this.shares.get(token) ?? null;
  }

  public verifyPassword(share: StoredShare, password?: string): boolean {
    if (!share.passwordHash) return true;
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    return verifySecret(password, share.passwordHash);
  }

  public recordDownload(token: string): void {
    const share = this.shares.get(token);
    if (!share) return;
    share.downloadCount += 1;
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      this.shares.delete(token);
    }
    this.save();
  }

  public revokeShare(token: string): boolean {
    const deleted = this.shares.delete(token);
    if (deleted) this.save();
    return deleted;
  }

  public revokeForFile(filePath: string): void {
    let changed = false;
    for (const [token, share] of this.shares.entries()) {
      if (share.filePath === filePath) {
        this.shares.delete(token);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  public updateFilePath(oldFilePath: string, newFilePath: string, newFileName: string): void {
    let changed = false;
    for (const share of this.shares.values()) {
      if (share.filePath === oldFilePath) {
        share.filePath = newFilePath;
        share.fileName = newFileName;
        changed = true;
      }
    }
    if (changed) this.save();
  }
}
