import React, { useState } from 'react';
import type { ServerSyncStatus, TabbyWorkspaceState } from '@tabby/shared';
import { CloseIcon, CloudCheckIcon, CloudIcon, MoonIcon, RefreshIcon, SettingsIcon } from './UiIcons';

export type SettingsTab = 'general' | 'sync' | 'shortcuts';

interface Props {
  initialTab?: SettingsTab;
  state: TabbyWorkspaceState;
  syncStatus: ServerSyncStatus;
  onClose: () => void;
  onUpdateState: (next: TabbyWorkspaceState) => void;
  onSyncStateReplaced: (next: TabbyWorkspaceState) => void;
  onSyncStatusUpdated: (status: ServerSyncStatus) => void;
  onToast: (msg: string) => void;
}

const SHORTCUT_ITEMS: Array<{ keys: string; desc: string }> = [
  { keys: 'Ctrl + 1 … 9', desc: 'Jump directly to app #1 – #9 in sidebar' },
  { keys: 'Ctrl + Tab', desc: 'Cycle to next app (Shift for previous)' },
  { keys: 'Ctrl + K', desc: 'Open Quick Switcher' },
  { keys: 'Ctrl + ,', desc: 'Open Tabby Settings' },
  { keys: 'Ctrl + Shift + B', desc: 'Show or hide top address bar' },
  { keys: 'Ctrl + R / F5', desc: 'Reload current app (Shift = hard reload)' },
  { keys: 'Alt + Shift + T', desc: 'Show or hide Tabby window globally (Windows)' },
  { keys: 'Right-click app icon', desc: 'Refresh, Zoom, Mute, Edit, Reset Login & more' },
];

export const SettingsModal: React.FC<Props> = ({
  initialTab = 'general',
  state,
  syncStatus,
  onClose,
  onUpdateState,
  onSyncStateReplaced,
  onSyncStatusUpdated,
  onToast,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [serverUrl, setServerUrl] = useState(syncStatus.serverUrl || '');
  const [username, setUsername] = useState(syncStatus.username || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(syncStatus.lastError);

  const handleToggleStartOnLogin = async () => {
    const next = !state.startOnLogin;
    onUpdateState({ ...state, startOnLogin: next });
    try {
      await window.tabbyAPI.setStartOnLogin(next);
      onToast(next ? 'Tabby will launch on startup' : 'Startup launch disabled');
    } catch {
      onToast('Could not update OS startup preference');
    }
  };

  const handleSleepInactive = async () => {
    const res = await window.tabbyAPI.sleepInactiveTabs();
    onToast(res.slept > 0 ? `Put ${res.slept} inactive tab${res.slept === 1 ? '' : 's'} to sleep` : 'No inactive tabs running');
  };

  const handleRefreshIcons = async () => {
    setBusy(true);
    try {
      const res = await window.tabbyAPI.refreshAllIcons();
      onSyncStateReplaced(res.state);
      onToast(
        res.count > 0
          ? `Refreshed icons for ${res.count} custom website${res.count === 1 ? '' : 's'}`
          : 'No custom websites to refresh'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setSyncError(null);
    setBusy(true);
    try {
      const res = await window.tabbyAPI.syncConnect({
        serverUrl: serverUrl.trim(),
        username: username.trim(),
        password,
      });
      setPassword('');
      onSyncStatusUpdated(res.status);
      onSyncStateReplaced(res.state);
      onToast('Connected & synced workspace with your Tabby server');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to connect to Tabby server');
    } finally {
      setBusy(false);
    }
  };

  const handlePull = async () => {
    setSyncError(null);
    setBusy(true);
    try {
      const res = await window.tabbyAPI.syncPull();
      onSyncStatusUpdated(res.status);
      onSyncStateReplaced(res.state);
      onToast('Pulled latest apps & icons from server');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Pull failed');
    } finally {
      setBusy(false);
    }
  };

  const handlePush = async () => {
    setSyncError(null);
    setBusy(true);
    try {
      const res = await window.tabbyAPI.syncPush();
      onSyncStatusUpdated(res.status);
      onToast('Pushed this PC workspace to server');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Push failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setSyncError(null);
    setBusy(true);
    try {
      const res = await window.tabbyAPI.syncDisconnect();
      onSyncStatusUpdated(res.status);
      onToast('Disconnected from server sync');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Disconnect failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div className="modal-panel settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <SettingsIcon size={18} />
            <h2>Tabby Settings</h2>
          </div>
          <button className="icon-btn" onClick={onClose} title="Close">
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="settings-tabs">
          <button className={`settings-tab ${tab === 'general' ? 'active' : ''}`} onClick={() => setTab('general')}>
            General &amp; Appearance
          </button>
          <button className={`settings-tab ${tab === 'sync' ? 'active' : ''}`} onClick={() => setTab('sync')}>
            {syncStatus.connected ? <CloudCheckIcon size={15} /> : <CloudIcon size={15} />}
            <span>Server Sync</span>
            {syncStatus.connected && <span className="sync-dot-inline" />}
          </button>
          <button className={`settings-tab ${tab === 'shortcuts' ? 'active' : ''}`} onClick={() => setTab('shortcuts')}>
            Shortcuts &amp; Tips
          </button>
        </div>

        <div className="modal-body">
          {tab === 'general' && (
            <div className="settings-section-list">
              <div className="setting-row">
                <div>
                  <div className="setting-title">Theme</div>
                  <div className="setting-desc">Switch sidebar &amp; modal appearance between Dark and Light.</div>
                </div>
                <div className="segmented-control">
                  <button
                    className={state.theme !== 'light' ? 'active' : ''}
                    onClick={() => onUpdateState({ ...state, theme: 'dark' })}
                  >
                    Dark
                  </button>
                  <button
                    className={state.theme === 'light' ? 'active' : ''}
                    onClick={() => onUpdateState({ ...state, theme: 'light' })}
                  >
                    Light
                  </button>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Compact Icon Sidebar</div>
                  <div className="setting-desc">Slim 56px icon-only rail for maximum app space. Drag icons to reorder.</div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={state.sidebarCollapsed}
                    onChange={() => onUpdateState({ ...state, sidebarCollapsed: !state.sidebarCollapsed })}
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Show Top Address Bar</div>
                  <div className="setting-desc">Off by default — right-click any sidebar app icon for refresh, back &amp; settings.</div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={Boolean(state.showTopBar)}
                    onChange={() => onUpdateState({ ...state, showTopBar: !state.showTopBar })}
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Do Not Disturb</div>
                  <div className="setting-desc">Pause desktop notification popups across all apps.</div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={state.dndEnabled}
                    onChange={() => onUpdateState({ ...state, dndEnabled: !state.dndEnabled })}
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Launch on Windows Startup</div>
                  <div className="setting-desc">Start Tabby automatically when you sign into Windows.</div>
                </div>
                <label className="toggle-switch">
                  <input type="checkbox" checked={Boolean(state.startOnLogin)} onChange={handleToggleStartOnLogin} />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="settings-divider" />

              <div className="setting-row">
                <div>
                  <div className="setting-title">Memory &amp; Website Icons</div>
                  <div className="setting-desc">Free RAM by sleeping unused tabs (keeps logins) or re-fetch site favicons.</div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <button className="btn btn-secondary" onClick={handleSleepInactive}>
                    <MoonIcon size={14} />
                    <span>Sleep Inactive Tabs</span>
                  </button>
                  <button className="btn btn-secondary" disabled={busy} onClick={handleRefreshIcons}>
                    <RefreshIcon size={14} />
                    <span>{busy ? 'Refreshing…' : 'Refresh Site Icons'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'sync' && (
            <div>
              <p className="form-hint" style={{ marginTop: 0, marginBottom: 14 }}>
                Syncs your apps, custom websites, auto-fetched icons, and workspaces with your Tabby server.
                Website logins &amp; cookies stay encrypted locally on each device for maximum speed and security.
              </p>

              {syncError && <div className="inline-error">{syncError}</div>}

              {syncStatus.connected ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div className="sync-connected-card">
                    <div className="sync-connected-title">
                      <CloudCheckIcon size={16} />
                      <span>Connected to {syncStatus.serverUrl}</span>
                    </div>
                    <div className="sync-connected-meta">
                      Account: <strong>{syncStatus.username}</strong>
                      {syncStatus.lastSyncedAt
                        ? ` · Last synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()}`
                        : ''}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button className="btn btn-primary" disabled={busy} onClick={handlePull}>
                        {busy ? 'Syncing…' : '↓ Pull from Server'}
                      </button>
                      <button className="btn btn-secondary" disabled={busy} onClick={handlePush}>
                        ↑ Push This PC to Server
                      </button>
                    </div>
                    <button className="btn btn-danger" disabled={busy} onClick={handleDisconnect}>
                      Disconnect
                    </button>
                  </div>
                </div>
              ) : (
                <form id="settings-sync-form" onSubmit={handleConnect}>
                  <div className="form-field">
                    <label htmlFor="sync-url">Tabby Server URL</label>
                    <input
                      id="sync-url"
                      required
                      value={serverUrl}
                      onChange={(e) => setServerUrl(e.target.value)}
                      placeholder="https://tabby.yourdomain.com or http://192.168.1.x:8080"
                    />
                  </div>
                  <div className="form-grid-2">
                    <div className="form-field">
                      <label htmlFor="sync-user">Username</label>
                      <input
                        id="sync-user"
                        required
                        autoComplete="username"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="Your Tabby username"
                      />
                    </div>
                    <div className="form-field">
                      <label htmlFor="sync-pass">Password</label>
                      <input
                        id="sync-pass"
                        type="password"
                        required
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Your Tabby password"
                      />
                    </div>
                  </div>
                  <p className="form-hint" style={{ marginBottom: 14 }}>
                    Your password is never saved — Tabby stores a revocable sync token encrypted with Windows DPAPI.
                  </p>
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    {busy ? 'Connecting…' : 'Connect & Sync Now'}
                  </button>
                </form>
              )}
            </div>
          )}

          {tab === 'shortcuts' && (
            <div className="shortcut-list">
              {SHORTCUT_ITEMS.map((item) => (
                <div key={item.keys} className="shortcut-row">
                  <span className="shortcut-desc">{item.desc}</span>
                  <kbd className="shortcut-kbd">{item.keys}</kbd>
                </div>
              ))}
              <p className="form-hint" style={{ marginTop: 12 }}>
                Tip: Drag and drop any icon in the left sidebar to reorder your apps — your order syncs automatically too.
              </p>
            </div>
          )}
        </div>

        <div className="modal-foot">
          <span className="form-hint" style={{ marginTop: 0 }}>
            Tabby Workspace · {state.services.length} apps configured
          </span>
          <button className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
