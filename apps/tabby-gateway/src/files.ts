import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import mime from 'mime-types';
import type { VaultFileItem } from '@tabby/shared';

export class FileVaultManager extends EventEmitter {
  private readonly watchers: fs.FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private readonly realRootDir: string;

  constructor(public readonly rootDir: string) {
    super();
    this.ensureDefaultFolders();
    this.realRootDir = fs.realpathSync(this.rootDir);
    this.startWatching();
  }

  private ensureDefaultFolders(): void {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.mkdirSync(path.join(this.rootDir, 'Uploads'), { recursive: true });
    fs.mkdirSync(path.join(this.rootDir, 'Downloads'), { recursive: true });
  }

  private startWatching(): void {
    const dirs = [this.rootDir, path.join(this.rootDir, 'Uploads'), path.join(this.rootDir, 'Downloads')];
    for (const dir of dirs) {
      try {
        const watcher = fs.watch(dir, () => this.scheduleBroadcast());
        watcher.on('error', () => {
          // Ignore transient watcher errors
        });
        this.watchers.push(watcher);
      } catch {
        // Watching may not be supported on some virtual filesystems
      }
    }
  }

  public close(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const w of this.watchers) {
      w.close();
    }
    this.watchers.length = 0;
  }

  public notifyChanged(): void {
    this.scheduleBroadcast();
  }

  private scheduleBroadcast(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.emit('changed');
    }, 200);
  }

  private assertWithinRealRoot(candidateReal: string): void {
    if (candidateReal !== this.realRootDir && !candidateReal.startsWith(this.realRootDir + path.sep)) {
      throw new Error('Path traversal or symlink escape blocked');
    }
  }

  public resolveSafePath(relativePath: string): string {
    if (relativePath.includes('\0')) {
      throw new Error('Invalid path');
    }
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const rootResolved = path.resolve(this.rootDir);
    const target = path.resolve(rootResolved, normalized);
    if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
      throw new Error('Path traversal blocked');
    }

    // Verify no symlink escape on existing path or nearest existing ancestor
    if (fs.existsSync(target)) {
      const lstat = fs.lstatSync(target);
      if (lstat.isSymbolicLink()) {
        throw new Error('Symlinks are not permitted inside File Vault');
      }
      this.assertWithinRealRoot(fs.realpathSync(target));
    } else {
      let ancestor = path.dirname(target);
      while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
        ancestor = path.dirname(ancestor);
      }
      if (fs.existsSync(ancestor)) {
        this.assertWithinRealRoot(fs.realpathSync(ancestor));
      }
    }
    return target;
  }

  public sanitizeFilename(rawName: string): string {
    const base = path.basename(rawName || 'file');
    const cleaned = base
      .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
      .replace(/^\.+/, '')
      .trim();
    return cleaned.length > 0 ? cleaned.slice(0, 180) : `file-${Date.now()}`;
  }

  public allocateUniqueFilePath(
    folder: string,
    rawFileName: string
  ): { absPath: string; relPath: string; fileName: string } {
    const safeFolder = folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'Uploads';
    const folderAbs = this.resolveSafePath(safeFolder);
    fs.mkdirSync(folderAbs, { recursive: true });

    const cleanName = this.sanitizeFilename(rawFileName);
    const ext = path.extname(cleanName);
    const stem = ext ? cleanName.slice(0, -ext.length) : cleanName;

    let candidate = cleanName;
    let counter = 1;
    // Atomically reserve the destination file with O_CREAT|O_EXCL ('wx') so concurrent uploads cannot overwrite each other
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const absPath = path.join(folderAbs, candidate);
      try {
        const fd = fs.openSync(absPath, 'wx', 0o644);
        fs.closeSync(fd);
        const relPath = path.relative(this.rootDir, absPath).replace(/\\/g, '/');
        return { absPath, relPath, fileName: candidate };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          candidate = `${stem} (${counter})${ext}`;
          counter += 1;
          continue;
        }
        throw err;
      }
    }
    throw new Error('Could not allocate unique upload filename');
  }

  public listFiles(folderFilter?: string): VaultFileItem[] {
    this.ensureDefaultFolders();
    const results: VaultFileItem[] = [];

    const walk = (absDir: string, relPrefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const entryAbs = path.join(absDir, entry.name);
        const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(entryAbs, entryRel);
        } else if (entry.isFile()) {
          try {
            const stat = fs.lstatSync(entryAbs);
            if (!stat.isFile() || stat.isSymbolicLink()) continue;
            const mimeType = (mime.lookup(entry.name) || 'application/octet-stream') as string;
            results.push({
              path: entryRel,
              name: entry.name,
              folder: relPrefix || 'Root',
              size: stat.size,
              mimeType,
              modifiedAt: stat.mtime.toISOString(),
              createdAt: stat.birthtime.toISOString(),
              isDirectory: false,
            });
          } catch {
            // File may have been deleted mid-scan
          }
        }
      }
    };

    if (folderFilter && folderFilter !== 'all') {
      const targetDir = this.resolveSafePath(folderFilter);
      if (fs.existsSync(targetDir) && fs.lstatSync(targetDir).isDirectory()) {
        walk(targetDir, folderFilter.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
      }
    } else {
      walk(this.rootDir, '');
    }

    results.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
    return results;
  }

  public getFileInfo(relativePath: string): { absPath: string; item: VaultFileItem } | null {
    const absPath = this.resolveSafePath(relativePath);
    if (!fs.existsSync(absPath)) return null;
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;

    const rel = path.relative(this.rootDir, absPath).replace(/\\/g, '/');
    const folder = path.dirname(rel) === '.' ? 'Root' : path.dirname(rel);
    const name = path.basename(absPath);
    return {
      absPath,
      item: {
        path: rel,
        name,
        folder,
        size: stat.size,
        mimeType: (mime.lookup(name) || 'application/octet-stream') as string,
        modifiedAt: stat.mtime.toISOString(),
        createdAt: stat.birthtime.toISOString(),
        isDirectory: false,
      },
    };
  }

  public deleteFile(relativePath: string): boolean {
    const absPath = this.resolveSafePath(relativePath);
    if (!fs.existsSync(absPath)) return false;
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Cannot delete directories or symlinks via file endpoint');
    }
    fs.unlinkSync(absPath);
    this.notifyChanged();
    return true;
  }

  public renameFile(relativePath: string, newName: string): VaultFileItem {
    const absPath = this.resolveSafePath(relativePath);
    if (!fs.existsSync(absPath)) {
      throw new Error('File not found');
    }
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('File not found');
    }
    const safeName = this.sanitizeFilename(newName);
    const targetAbs = path.join(path.dirname(absPath), safeName);
    let targetExists = false;
    try {
      fs.lstatSync(targetAbs);
      targetExists = true;
    } catch {
      targetExists = false;
    }
    if (targetExists) {
      throw new Error('A file with that name already exists');
    }
    fs.renameSync(absPath, targetAbs);
    this.notifyChanged();
    const rel = path.relative(this.rootDir, targetAbs).replace(/\\/g, '/');
    const info = this.getFileInfo(rel);
    if (!info) throw new Error('Failed to read renamed file');
    return info.item;
  }
}
