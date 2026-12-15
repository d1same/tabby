import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ShareLinkRecord } from '@tabby/shared';
import { hashSecretAsync, verifySecretAsync, MAX_PASSWORD_LENGTH } from './auth.js';
import type { VaultFileStat } from './files.js';

export const MIN_SHARE_PASSWORD_LENGTH = 6;

export interface StoredShare {
  token: string;
  filePath: string;
  fileName: string;
  createdByUserId?: string | null;
  fileDev?: number;
  fileIno?: number;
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
    let fd: number | null = null;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeFileSync(fd, JSON.stringify(list, null, 2), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, this.storeFile);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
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

  public isMatchingFile(share: StoredShare, currentStat: VaultFileStat | null): boolean {
    if (!currentStat) return false;
    if (typeof share.fileIno === 'number' && currentStat.ino !== share.fileIno) {
      return false;
    }
    if (typeof share.fileDev === 'number' && currentStat.dev !== share.fileDev) {
      return false;
    }
    return true;
  }

  public async createShare(
    options: {
      filePath: string;
      fileName: string;
      createdByUserId?: string | null;
      fileStat?: VaultFileStat;
      verifyStillValid?: () => boolean;
      expiresInMinutes?: number | null;
      maxDownloads?: number | null;
      password?: string;
    },
    baseUrl: string
  ): Promise<ShareLinkRecord> {
    this.pruneExpired();
    const trimmedPassword = typeof options.password === 'string' ? options.password.trim() : '';
    if (trimmedPassword.length > 0 && trimmedPassword.length < MIN_SHARE_PASSWORD_LENGTH) {
      throw new Error(`Share password must be at least ${MIN_SHARE_PASSWORD_LENGTH} characters`);
    }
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

    const passwordHash = trimmedPassword ? await hashSecretAsync(trimmedPassword) : null;

    // Re-check file identity & caller validity after async scrypt hashing
    if (options.verifyStillValid && !options.verifyStillValid()) {
      throw new Error('File or caller session changed while creating share link');
    }

    const record: StoredShare = {
      token,
      filePath: options.filePath,
      fileName: options.fileName,
      createdByUserId: options.createdByUserId ?? null,
      ...(options.fileStat ? { fileDev: options.fileStat.dev, fileIno: options.fileStat.ino } : {}),
      createdAt: now.toISOString(),
      expiresAt,
      maxDownloads,
      downloadCount: 0,
      passwordHash,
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

  public async verifyPassword(share: StoredShare, password?: string): Promise<boolean> {
    if (!share.passwordHash) return true;
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    return verifySecretAsync(password, share.passwordHash);
  }

  /**
   * Atomically validates share expiry, remaining download quota, and pinned file inode right before streaming.
   * Eliminates concurrent maxDownloads TOCTOU races and prevents path-rebound file exposure.
   */
  public tryConsumeDownload(token: string, currentStat: VaultFileStat | null): boolean {
    const share = this.shares.get(token);
    if (!share) return false;
    const now = Date.now();
    if (share.expiresAt && Date.parse(share.expiresAt) <= now) {
      this.shares.delete(token);
      this.save();
      return false;
    }
    if (!this.isMatchingFile(share, currentStat)) {
      this.shares.delete(token);
      this.save();
      return false;
    }
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      this.shares.delete(token);
      this.save();
      return false;
    }
    share.downloadCount += 1;
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      this.shares.delete(token);
    }
    this.save();
    return true;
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

  public revokeForUser(userId: string): void {
    if (!userId) return;
    let changed = false;
    for (const [token, share] of this.shares.entries()) {
      if (share.createdByUserId === userId) {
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
