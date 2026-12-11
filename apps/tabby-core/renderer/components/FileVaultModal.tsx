import React, { useEffect, useState } from 'react';
import type { VaultFileItem } from '@tabby/shared';
import { CloseIcon } from './UiIcons';

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

export const FileVaultModal: React.FC<Props> = ({ onClose, onToast }) => {
  const [rootDir, setRootDir] = useState('/data/shared-files');
  const [files, setFiles] = useState<VaultFileItem[]>([]);
  const [loading, setLoading] = useState(true);

  const loadFiles = async () => {
    setLoading(true);
    try {
      const res = await window.tabbyAPI.listVaultFiles();
      setRootDir(res.rootDir);
      setFiles(res.files || []);
    } catch {
      setFiles([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFiles();
  }, []);

  const handleCopyPath = async (item: VaultFileItem) => {
    const isWindowsPath = /^[a-zA-Z]:\\/.test(rootDir) || rootDir.includes('\\');
    const sep = isWindowsPath ? '\\' : '/';
    const cleanRoot = rootDir.replace(/[\\/]+$/, '');
    const cleanRel = isWindowsPath ? item.path.replace(/\//g, '\\') : item.path;
    const full = `${cleanRoot}${sep}${cleanRel}`;
    await window.tabbyAPI.copyText(full);
    onToast(`Copied file path: ${full}`);
  };

  const handleShare = async (item: VaultFileItem) => {
    try {
      const res = await window.tabbyAPI.createShareLink({
        filePath: item.path,
        expiresInMinutes: 1440,
      });
      await window.tabbyAPI.copyText(res.share.shareUrl);
      onToast(`24h share link copied! Paste directly into any chat.`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Share links require Tabby Gateway');
    }
  };

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2>Shared File Vault</h2>
            <p className="form-hint" style={{ marginTop: 2 }}>
              Drag & drop files onto the outer Tabby window to upload here — attach from <code>{rootDir}</code> in any app.
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} title="Close">
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="modal-body">
          {loading ? (
            <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>Loading shared files…</p>
          ) : files.length === 0 ? (
            <p style={{ color: 'var(--text-secondary)', fontSize: 13.5, textAlign: 'center', padding: '28px 0' }}>
              No files yet. Upload from your phone/Windows via the top "Files Vault" pill, or download a file inside any chat!
            </p>
          ) : (
            files.map((f) => (
              <div key={f.path} className="vault-item">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {f.name}
                  </div>
                  <div className="qs-sub">
                    {f.folder} • {formatBytes(f.size)} • {new Date(f.modifiedAt).toLocaleString()}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="btn btn-secondary" onClick={() => handleCopyPath(f)}>
                    Copy Path
                  </button>
                  <button className="btn btn-primary" onClick={() => handleShare(f)}>
                    24h Link
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
        <div className="modal-foot">
          <button className="btn btn-secondary" onClick={loadFiles}>
            Refresh
          </button>
          <button className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
