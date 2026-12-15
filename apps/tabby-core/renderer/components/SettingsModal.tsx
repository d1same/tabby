import React, { useEffect, useState } from 'react';
import type { AppUpdateStatus, ServerSyncStatus, TabbyWorkspaceState } from '@tabby/shared';
import { MAIL_STACK_ID, isMailboxService } from '../stackUtils';
import {
  CloseIcon,
  CloudCheckIcon,
  CloudIcon,
  DownloadIcon,
  ExternalLinkIcon,
  MoonIcon,
  RefreshIcon,
  SettingsIcon,
} from './UiIcons';

export type SettingsTab = 'general' | 'sync' | 'shortcuts';

interface Props {
  initialTab?: SettingsTab;
  state: TabbyWorkspaceState;
  syncStatus: ServerSyncStatus;
  updateStatus: AppUpdateStatus;
  onClose: () => void;
  onUpdateState: (next: TabbyWorkspaceState) => void;
  onSyncStateReplaced: (next: TabbyWorkspaceState) => void;
  onSyncStatusUpdated: (status: ServerSyncStatus) => void;
  onUpdateStatusChanged: (status: AppUpdateStatus) => void;
  onToast: (msg: string) => void;
}

const SHORTCUT_ITEMS: Array<{ keys: string; desc: string }> = [
  { keys: 'Ctrl + 1 … 9', desc: 'Jump directly to sidebar slot #1 – #9 (including Mail stack)' },
  { keys: 'Alt + 1 … 9', desc: 'Switch between account tabs #1 – #9 inside the active Mail stack' },
  { keys: 'Ctrl + Tab', desc: 'Cycle to next app (Shift for previous)' },
  { keys: 'Ctrl + F', desc: 'Find text inside current chat, email, or Admin page' },
  { keys: 'Ctrl + K', desc: 'Open Quick Switcher (search by name, URL, or 2-letter tag)' },
  { keys: 'Ctrl + ,', desc: 'Open Tabby Settings' },
  { keys: 'Ctrl + + / - / 0', desc: 'Zoom in, zoom out, or reset zoom in active app' },
  { keys: 'Ctrl + Shift + B', desc: 'Show or hide top address bar' },
  { keys: 'Ctrl + R / F5', desc: 'Reload current app or Admin view (Shift = hard reload)' },
  { keys: 'Alt + Shift + T', desc: 'Show or hide Tabby window globally (Windows)' },
  { keys: 'Right-click app / tab', desc: 'Open M365/Google Admin, Group into Mail Stack, Zoom, Mute, Reset Login' },
];

export const SettingsModal: React.FC<Props> = ({
  initialTab = 'general',
  state,
  syncStatus,
  updateStatus,
  onClose,
  onUpdateState,
  onSyncStateReplaced,
  onSyncStatusUpdated,
  onUpdateStatusChanged,
  onToast,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [serverUrl, setServerUrl] = useState(syncStatus.serverUrl || '');
  const [username, setUsername] = useState(syncStatus.username || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(syncStatus.lastError);
  const [newWorkspaceName, setNewWorkspaceName] = useState('');

  useEffect(() => {
    setSyncError(syncStatus.lastError);
  }, [syncStatus.lastError]);

  const handleAddWorkspace = (e: React.FormEvent) => {
    e.preventDefault();
    const label = newWorkspaceName.trim().slice(0, 24);
    if (!label) return;
    if (state.workspaces.length >= 16) {
      onToast('Maximum of 16 workspaces reached');
      return;
    }
    const baseSlug = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
    let id = `ws-${baseSlug || Date.now().toString(36)}`;
    let suffix = 2;
    while (state.workspaces.some((w) => w.id === id)) {
      id = `ws-${baseSlug || 'custom'}-${suffix++}`;
    }
    const maxOrder = state.workspaces.reduce((max, w) => Math.max(max, w.order), 0);
    const nextWorkspaces = [...state.workspaces, { id, name: label, icon: 'folder', order: maxOrder + 1 }];
    onUpdateState({ ...state, workspaces: nextWorkspaces });
    setNewWorkspaceName('');
    onToast(`Added "${label}" workspace`);
  };

  const handleRemoveWorkspace = (wsId: string, wsName: string) => {
    if (wsId === 'all') return;
    const nextWorkspaces = state.workspaces.filter((w) => w.id !== wsId);
    const nextServices = state.services.map((svc) => ({
      ...svc,
      workspaceIds: svc.workspaceIds.filter((id) => id !== wsId),
    }));
    const nextActiveWs = state.activeWorkspaceId === wsId ? 'all' : state.activeWorkspaceId;
    onUpdateState({
      ...state,
      workspaces: nextWorkspaces,
      services: nextServices,
      activeWorkspaceId: nextActiveWs,
    });
    onToast(`Removed "${wsName}" workspace`);
  };

  const handleToggleStartOnLogin = async () => {
    const next = !state.startOnLogin;
    try {
      await window.tabbyAPI.setStartOnLogin(next);
      onSyncStateReplaced({ ...state, startOnLogin: next });
      onToast(next ? 'Tabby will launch on startup' : 'Startup launch disabled');
    } catch {
      onToast('Could not update OS startup preference');
    }
  };

  const handleSleepInactive = async () => {
    try {
      const res = await window.tabbyAPI.sleepInactiveTabs();
      onToast(res.slept > 0 ? `Put ${res.slept} inactive tab${res.slept === 1 ? '' : 's'} to sleep` : 'No inactive tabs running');
    } catch {
      onToast('Could not sleep inactive tabs');
    }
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
    } catch {
      onToast('Could not refresh website icons');
    } finally {
      setBusy(false);
    }
  };

  const handleCheckUpdates = async () => {
    try {
      const next = await window.tabbyAPI.updateCheck();
      onUpdateStatusChanged(next);
      if (next.status === 'available' && next.latestVersion) {
        onToast(`Tabby v${next.latestVersion} is available!`);
      } else if (next.status === 'up-to-date') {
        onToast(`You're on the latest version (v${next.currentVersion})`);
      }
    } catch {
      onToast('Could not check for updates');
    }
  };

  const handleDownloadAndInstall = async () => {
    try {
      await window.tabbyAPI.updateDownloadAndInstall();
    } catch {
      onToast('Could not start update download');
    }
  };

  const handleOpenReleases = async () => {
    try {
      await window.tabbyAPI.updateOpenReleases();
    } catch {
      onToast('Could not open releases page');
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

  const isCheckingOrBusy =
    updateStatus.status === 'checking' ||
    updateStatus.status === 'downloading' ||
    updateStatus.status === 'installing';

  const getUpdateSummary = (): string => {
    if (updateStatus.isDocker) {
      return 'Running in Docker — update by pulling the latest container image in Unraid.';
    }
    switch (updateStatus.status) {
      case 'checking':
        return 'Checking GitHub Releases for a newer version…';
      case 'available':
        return updateStatus.isPortable
          ? `Tabby v${updateStatus.latestVersion} is available. Download the new Portable .exe from GitHub Releases.`
          : `Tabby v${updateStatus.latestVersion} is ready to download & install (SHA-512 verified; keeps all logins & settings).`;
      case 'downloading':
        return `Downloading Tabby v${updateStatus.latestVersion || ''} & verifying SHA-512 checksum…`;
      case 'installing':
        return 'Verified! Launching installer and closing Tabby…';
      case 'up-to-date':
        return `You're up to date with the latest release.`;
      case 'error':
        return updateStatus.error || 'Could not reach GitHub Releases.';
      default:
        return 'Tabby checks automatically on startup and every 6 hours.';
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

              {!updateStatus.isDocker && (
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
              )}

              <div className="settings-divider" />

              {!updateStatus.isDocker && (
                <div className="setting-row">
                  <div>
                    <div className="setting-title">Open Chat &amp; Email Links In</div>
                    <div className="setting-desc">
                      External links never leave your chat. Open them in your default browser or a standalone Tabby window.
                    </div>
                  </div>
                  <div className="segmented-control">
                    <button
                      className={state.externalLinkMode !== 'popup' ? 'active' : ''}
                      onClick={() => onUpdateState({ ...state, externalLinkMode: 'browser' })}
                    >
                      Default Browser
                    </button>
                    <button
                      className={state.externalLinkMode === 'popup' ? 'active' : ''}
                      onClick={() => onUpdateState({ ...state, externalLinkMode: 'popup' })}
                    >
                      Tabby Popup
                    </button>
                  </div>
                </div>
              )}

              <div className="setting-row">
                <div>
                  <div className="setting-title">Keep Session Cookies Across Restarts</div>
                  <div className="setting-desc">
                    Prevents apps &amp; portals from signing out on reboot. Password vaults (Bitwarden) stay excluded for security.
                  </div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={state.keepSessionCookies !== false}
                    onChange={() =>
                      onUpdateState({ ...state, keepSessionCookies: state.keepSessionCookies === false })
                    }
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Auto-Sleep Idle Tabs</div>
                  <div className="setting-desc">
                    Frees RAM on idle websites while keeping logins. Never sleeps chat or email apps.
                  </div>
                </div>
                <div className="segmented-control">
                  {[
                    { value: 0, label: 'Off' },
                    { value: 30, label: '30m' },
                    { value: 60, label: '1h' },
                    { value: 120, label: '2h' },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      className={(state.autoSleepMinutes ?? 60) === opt.value ? 'active' : ''}
                      onClick={() => onUpdateState({ ...state, autoSleepMinutes: opt.value })}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Auto-Clear Vault Clipboard (45s)</div>
                  <div className="setting-desc">
                    Clears passwords copied from Bitwarden / Vaultwarden after 45 seconds if unchanged.
                  </div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={(state.clipboardAutoClearSeconds ?? 45) > 0}
                    onChange={() =>
                      onUpdateState({
                        ...state,
                        clipboardAutoClearSeconds: (state.clipboardAutoClearSeconds ?? 45) > 0 ? 0 : 45,
                      })
                    }
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="settings-divider" />

              {(() => {
                const mailboxes = state.services.filter((s) => isMailboxService(s));
                const stackedMailCount = mailboxes.filter((s) => s.stackId === MAIL_STACK_ID).length;
                const unstackedMailCount = mailboxes.length - stackedMailCount;
                return (
                  <div className="setting-row">
                    <div>
                      <div className="setting-title">Single Mail Icon (Container Tabs)</div>
                      <div className="setting-desc">
                        {mailboxes.length === 0
                          ? 'Add Gmail or Microsoft 365 accounts and group them under 1 sidebar icon with top account tabs.'
                          : stackedMailCount > 0 && unstackedMailCount === 0
                            ? `${stackedMailCount} mailbox${stackedMailCount === 1 ? '' : 'es'} grouped cleanly under 1 Mail sidebar icon.`
                            : `Collapse all ${mailboxes.length} mailboxes into 1 Mail sidebar icon with top isolated tabs & 1-click Admin.`}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                      {unstackedMailCount > 0 && (
                        <button
                          className="btn btn-primary"
                          onClick={() => {
                            const nextServices = state.services.map((s) =>
                              isMailboxService(s) ? { ...s, stackId: MAIL_STACK_ID } : s
                            );
                            onUpdateState({ ...state, services: nextServices });
                            onToast(`Grouped ${mailboxes.length} mailboxes into 1 Mail icon`);
                          }}
                        >
                          Group All ({mailboxes.length})
                        </button>
                      )}
                      {stackedMailCount > 0 && (
                        <button
                          className="btn btn-secondary"
                          onClick={() => {
                            const nextServices = state.services.map((s) =>
                              s.stackId === MAIL_STACK_ID ? { ...s, stackId: undefined } : s
                            );
                            onUpdateState({ ...state, services: nextServices });
                            onToast('Restored mailboxes to separate sidebar icons');
                          }}
                        >
                          Ungroup
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}

              <div className="settings-divider" />

              <div className="workspace-manager-card">
                <div>
                  <div className="setting-title">Workspaces</div>
                  <div className="setting-desc">
                    Group your apps and email accounts into custom sidebar views (e.g. Clients, Personal, Office 365).
                  </div>
                </div>
                <div className="workspace-chip-list">
                  {[...state.workspaces]
                    .sort((a, b) => a.order - b.order)
                    .map((ws) => (
                      <span key={ws.id} className="workspace-manage-chip">
                        <span>{ws.name}</span>
                        {ws.id !== 'all' && (
                          <button
                            type="button"
                            className="workspace-chip-del"
                            onClick={() => handleRemoveWorkspace(ws.id, ws.name)}
                            title={`Remove ${ws.name} workspace`}
                            aria-label={`Remove ${ws.name} workspace`}
                          >
                            ×
                          </button>
                        )}
                      </span>
                    ))}
                </div>
                <form className="workspace-add-form" onSubmit={handleAddWorkspace}>
                  <input
                    className="workspace-add-input"
                    value={newWorkspaceName}
                    onChange={(e) => setNewWorkspaceName(e.target.value)}
                    maxLength={24}
                    placeholder="New workspace name (e.g. Clients, Admin, Personal)…"
                  />
                  <button
                    type="submit"
                    className="btn btn-secondary"
                    disabled={!newWorkspaceName.trim()}
                    style={{ height: 34, padding: '0 12px', whiteSpace: 'nowrap' }}
                  >
                    + Add Workspace
                  </button>
                </form>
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

              <div className="settings-divider" />

              <div className={`update-card ${updateStatus.status === 'available' ? 'available' : ''}`}>
                <div className="update-card-top">
                  <div>
                    <div className="setting-title">
                      App Updates
                      <span className="update-version-pill">v{updateStatus.currentVersion}</span>
                      {updateStatus.status === 'available' && updateStatus.latestVersion && (
                        <span className="update-version-pill">→ v{updateStatus.latestVersion}</span>
                      )}
                    </div>
                    <div className="setting-desc">{getUpdateSummary()}</div>
                  </div>
                  {!updateStatus.isDocker && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      {updateStatus.status === 'available' && !updateStatus.isPortable && (
                        <button
                          className="btn btn-primary"
                          disabled={isCheckingOrBusy}
                          onClick={handleDownloadAndInstall}
                        >
                          <DownloadIcon size={14} />
                          <span>Download &amp; Install</span>
                        </button>
                      )}
                      {updateStatus.status === 'available' && updateStatus.isPortable && (
                        <button className="btn btn-primary" onClick={handleOpenReleases}>
                          <ExternalLinkIcon size={14} />
                          <span>Open Release Page</span>
                        </button>
                      )}
                      <button
                        className="btn btn-secondary"
                        disabled={isCheckingOrBusy}
                        onClick={handleCheckUpdates}
                      >
                        <RefreshIcon size={14} className={updateStatus.status === 'checking' ? 'spin' : undefined} />
                        <span>{updateStatus.status === 'checking' ? 'Checking…' : 'Check for Updates'}</span>
                      </button>
                    </div>
                  )}
                </div>

                {(updateStatus.status === 'downloading' || updateStatus.status === 'installing') && (
                  <div className="update-progress-wrap">
                    <div className="update-progress-bar">
                      <div className="update-progress-fill" style={{ width: `${updateStatus.progress}%` }} />
                    </div>
                    <div className="update-progress-label">
                      <span>{updateStatus.status === 'installing' ? 'SHA-512 verified — starting installer…' : 'Downloading installer…'}</span>
                      <span>{updateStatus.progress}%</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'sync' && (
            <div>
              {updateStatus.isDocker ? (
                <div className="sync-connected-card">
                  <div className="sync-connected-title">
                    <CloudCheckIcon size={16} />
                    <span>Running as Tabby Sync Server</span>
                  </div>
                  <div className="sync-connected-meta">
                    This Docker container hosts your shared workspace configuration. Connect your Windows Tabby
                    desktop app under <strong>Settings → Server Sync</strong> using this server&apos;s URL and your
                    Tabby login — changes sync automatically in both directions.
                  </div>
                </div>
              ) : (
                <>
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
                            ? ` · Last synced ${new Date(syncStatus.lastSyncedAt).toLocaleString()}`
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
                </>
              )}
            </div>
          )}

          {tab === 'shortcuts' && (
            <div className="shortcut-list">
              <div className="passkey-tip-card">
                <div className="setting-title">Bitwarden &amp; 1-Tap Passkeys on Windows 11</div>
                <div className="setting-desc">
                  Want 1-tap Windows Hello Passkeys across every app in Tabby without browser extensions? Install{' '}
                  <strong>Bitwarden from the Microsoft Store</strong> → open Bitwarden{' '}
                  <strong>Settings → App settings → Passkey provider → Manage in system settings</strong> and enable
                  Bitwarden. You can also pin <strong>Bitwarden / Vaultwarden</strong> in your sidebar via{' '}
                  <strong>+ Add App / Site</strong>.
                </div>
              </div>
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
