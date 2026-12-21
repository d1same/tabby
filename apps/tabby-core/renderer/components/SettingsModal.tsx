import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppUpdateStatus,
  ServerSyncStatus,
  ServiceStack,
  TabbyMemorySnapshot,
  TabbyWorkspaceState,
} from '@tabby/shared';
import { MAIL_STACK_ID, isMailboxService, listAvailableStacks, slugifyStackId } from '../stackUtils';
import { ServiceIcon } from './ServiceIcon';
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
  onPatchState: (patch: Partial<TabbyWorkspaceState>) => Promise<void> | void;
  onSyncStateReplaced: (next: TabbyWorkspaceState) => void;
  onSyncStatusUpdated: (status: ServerSyncStatus) => void;
  onUpdateStatusChanged: (status: AppUpdateStatus) => void;
  onToast: (msg: string) => void;
}

const STACK_ICON_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'mail', label: 'Mail' },
  { value: 'microsoft-365', label: 'Microsoft 365' },
  { value: 'admin', label: 'Admin Shield' },
  { value: 'gmail', label: 'Gmail' },
  { value: 'globe', label: 'Web / Group' },
  { value: 'server', label: 'Server / Homelab' },
];

const STACK_ACCENTS = ['#38BDF8', '#F59E0B', '#22C55E', '#A855F7', '#EF4444', '#EC4899', '#14B8A6', '#6366F1'];

function sanitizeStackTagInput(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
}

const SHORTCUT_ITEMS: Array<{ keys: string; desc: string }> = [
  { keys: 'Ctrl + 1 … 9', desc: 'Jump directly to sidebar slot #1 – #9 (including Mail stacks)' },
  { keys: 'Alt + 1 … 9', desc: 'Switch between account tabs #1 – #9 inside the active Mail stack' },
  { keys: 'Ctrl + Tab', desc: 'Cycle to next app (Shift for previous)' },
  { keys: 'Ctrl + F', desc: 'Find text inside current chat, email, or Admin page' },
  { keys: 'Ctrl + K', desc: 'Open Quick Switcher (search by name, URL, or 2-letter tag)' },
  { keys: 'Ctrl + ,', desc: 'Open Tabby Settings' },
  { keys: 'Ctrl + + / - / 0', desc: 'Zoom in, zoom out, or reset zoom in active app' },
  { keys: 'Ctrl + Shift + B', desc: 'Show or hide top address bar' },
  { keys: 'Ctrl + R / F5', desc: 'Reload current app or Admin view (Shift = hard reload)' },
  { keys: 'Alt + Shift + T', desc: 'Show or hide Tabby window globally (Windows)' },
  { keys: 'Right-click app / tab', desc: 'Move between Mail Stacks, open M365/Google Admin, Notifications, Zoom, Reset Login' },
];

export const SettingsModal: React.FC<Props> = ({
  initialTab = 'general',
  state,
  syncStatus,
  updateStatus,
  onClose,
  onUpdateState,
  onPatchState,
  onSyncStateReplaced,
  onSyncStatusUpdated,
  onUpdateStatusChanged,
  onToast,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [serverUrl, setServerUrl] = useState(syncStatus.serverUrl || '');
  const [allowLanHttp, setAllowLanHttp] = useState(false);
  const [username, setUsername] = useState(syncStatus.username || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(syncStatus.lastError);
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  const [newStackName, setNewStackName] = useState('');
  const [newStackTag, setNewStackTag] = useState('');
  const [newStackIcon, setNewStackIcon] = useState('mail');
  const [newStackColor, setNewStackColor] = useState('#38BDF8');
  const [editingStackId, setEditingStackId] = useState<string | null>(null);
  const [editStackName, setEditStackName] = useState('');
  const [editStackTag, setEditStackTag] = useState('');
  const [editStackIcon, setEditStackIcon] = useState('mail');
  const [editStackColor, setEditStackColor] = useState('#38BDF8');
  const [pendingImportMode, setPendingImportMode] = useState<'merge' | 'replace'>('merge');
  const [memoryStats, setMemoryStats] = useState<TabbyMemorySnapshot | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const refreshMemoryStats = useCallback(async () => {
    try {
      const snap = await window.tabbyAPI.getMemoryStats();
      setMemoryStats(snap);
    } catch {
      // ignore if IPC unavailable
    }
  }, []);

  useEffect(() => {
    if (tab !== 'general') return;
    void refreshMemoryStats();
    const timer = window.setInterval(() => {
      void refreshMemoryStats();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [tab, refreshMemoryStats]);

  const formatIpcError = (err: unknown, fallback: string): string => {
    if (!(err instanceof Error) || !err.message) return fallback;
    return err.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '');
  };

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
    void onPatchState({ workspaces: nextWorkspaces });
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

  const definedStacks = listAvailableStacks(state.services, state.stacks);
  const hasPersonalStack = definedStacks.some((st) => st.id === 'stack-personal-mail');
  const hasClientO365Stack = definedStacks.some((st) => st.id === 'stack-client-o365');

  const handleCreateTwoMailStacksPreset = () => {
    const existing = [...(state.stacks || [])];
    const addIfMissing = (st: ServiceStack) => {
      if (!existing.some((x) => x.id === st.id)) existing.push(st);
    };
    addIfMissing({
      id: 'stack-personal-mail',
      name: 'Personal Mail',
      iconKey: 'mail',
      accentColor: '#38BDF8',
      badgeTag: 'PER',
      order: 1,
    });
    addIfMissing({
      id: 'stack-client-o365',
      name: 'Client O365',
      iconKey: 'microsoft-365',
      accentColor: '#F59E0B',
      badgeTag: 'CLI',
      keepAlive: false,
      order: 2,
    });
    void onPatchState({ stacks: existing });
    onToast('Created "Personal Mail [PER]" and "Client O365 [CLI]" (On-Demand Low RAM) stacks!');
  };

  const handleToggleStackKeepAlive = (st: ServiceStack) => {
    const currentlyKeepAlive = st.keepAlive !== false;
    const nextKeepAlive = !currentlyKeepAlive;
    const baseList = [...(state.stacks || [])];
    const idx = baseList.findIndex((x) => x.id === st.id);
    const updated: ServiceStack = {
      ...(idx >= 0 ? baseList[idx] : st),
      ...(nextKeepAlive ? { keepAlive: undefined } : { keepAlive: false }),
    };
    if (nextKeepAlive) delete updated.keepAlive;
    if (idx >= 0) baseList[idx] = updated;
    else baseList.push(updated);
    void onPatchState({ stacks: baseList });
    onToast(
      nextKeepAlive
        ? `"${st.name}" will stay awake in background for instant notifications`
        : `"${st.name}" set to On-Demand — accounts load when clicked & auto-sleep when idle`
    );
  };

  const handleCreateStack = (e: React.FormEvent) => {
    e.preventDefault();
    const label = newStackName.trim().slice(0, 32);
    const slug = slugifyStackId(label);
    if (!label || !slug) return;
    const existing = [...(state.stacks || [])];
    if (existing.some((st) => st.id === slug)) {
      onToast(`A stack named "${label}" already exists`);
      return;
    }
    const cleanTag = sanitizeStackTagInput(newStackTag);
    existing.push({
      id: slug,
      name: label,
      iconKey: newStackIcon,
      accentColor: newStackColor,
      ...(cleanTag ? { badgeTag: cleanTag } : {}),
      order: existing.length + 1,
    });
    void onPatchState({ stacks: existing });
    setNewStackName('');
    setNewStackTag('');
    onToast(`Created "${label}" sidebar stack`);
  };

  const handleStartEditStack = (st: ServiceStack) => {
    setEditingStackId(st.id);
    setEditStackName(st.name);
    setEditStackTag(st.badgeTag || '');
    setEditStackIcon(st.iconKey || 'mail');
    setEditStackColor(st.accentColor || '#38BDF8');
  };

  const handleSaveEditStack = (stackId: string) => {
    const label = editStackName.trim().slice(0, 32);
    if (!label) return;
    const cleanTag = sanitizeStackTagInput(editStackTag);
    const baseList = [...(state.stacks || [])];
    const idx = baseList.findIndex((st) => st.id === stackId);
    const existingKeepAlive = idx >= 0 ? baseList[idx].keepAlive : undefined;
    const updated: ServiceStack = {
      id: stackId,
      name: label,
      iconKey: editStackIcon,
      accentColor: editStackColor,
      ...(cleanTag ? { badgeTag: cleanTag } : {}),
      ...(existingKeepAlive === false ? { keepAlive: false } : {}),
      order: idx >= 0 ? baseList[idx].order : baseList.length,
    };
    if (idx >= 0) baseList[idx] = updated;
    else baseList.push(updated);
    void onPatchState({ stacks: baseList });
    setEditingStackId(null);
    onToast(`Updated "${label}" stack`);
  };

  const handleDeleteStack = (st: ServiceStack) => {
    const nextStacks = (state.stacks || []).filter((x) => x.id !== st.id);
    const hasMembers = state.services.some((s) => s.stackId === st.id);
    if (hasMembers) {
      const nextServices = state.services.map((s) => (s.stackId === st.id ? { ...s, stackId: undefined } : s));
      onUpdateState({ ...state, stacks: nextStacks.length > 0 ? nextStacks : undefined, services: nextServices });
    } else {
      void onPatchState({ stacks: nextStacks.length > 0 ? nextStacks : undefined });
    }
    if (editingStackId === st.id) setEditingStackId(null);
    onToast(`Removed "${st.name}" stack (accounts kept as standalone icons)`);
  };

  const handleExportBackup = async () => {
    setBusy(true);
    try {
      const res = await window.tabbyAPI.exportWorkspaceBackup();
      if (res.canceled) return;
      if (res.json && res.fileName) {
        // Docker / browser download fallback
        const blob = new Blob([res.json], { type: 'application/json' });
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = res.fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
      }
      onToast(`Exported workspace backup (${res.fileName || 'JSON'})`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to export backup');
    } finally {
      setBusy(false);
    }
  };

  const handleImportBackup = async (mode: 'merge' | 'replace') => {
    if (updateStatus.isDocker) {
      setPendingImportMode(mode);
      fileInputRef.current?.click();
      return;
    }
    setBusy(true);
    try {
      const res = await window.tabbyAPI.importWorkspaceBackup({ mode });
      if (res.canceled) return;
      if (res.state) onSyncStateReplaced(res.state);
      onToast(
        mode === 'merge'
          ? `Merged backup (${res.addedCount ?? 0} accounts added · ${res.totalCount ?? state.services.length} total)`
          : `Restored backup (${res.totalCount ?? state.services.length} accounts)`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to import backup');
    } finally {
      setBusy(false);
    }
  };

  const handleDockerBackupFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      onToast('Backup file is too large (max 2 MB)');
      return;
    }
    setBusy(true);
    try {
      const text = await file.text();
      const res = await window.tabbyAPI.importWorkspaceBackup({ json: text, mode: pendingImportMode });
      if (res.state) onSyncStateReplaced(res.state);
      onToast(
        pendingImportMode === 'merge'
          ? `Merged backup (${res.addedCount ?? 0} accounts added · ${res.totalCount ?? state.services.length} total)`
          : `Restored backup (${res.totalCount ?? state.services.length} accounts)`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to import backup');
    } finally {
      setBusy(false);
    }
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
      onToast(
        res.slept > 0
          ? `Put ${res.slept} inactive view${res.slept === 1 ? '' : 's'} to sleep`
          : 'No inactive tabs running'
      );
      window.setTimeout(() => void refreshMemoryStats(), 350);
    } catch {
      onToast('Could not sleep inactive tabs');
    }
  };

  const handleSleepSingleService = async (serviceId: string, name: string) => {
    try {
      await window.tabbyAPI.serviceAction(serviceId, 'hibernate');
      onToast(`Put "${name}" to sleep (login kept)`);
      window.setTimeout(() => void refreshMemoryStats(), 350);
    } catch {
      onToast(`Could not sleep "${name}"`);
    }
  };

  const handleCloseSingleCompanion = async (serviceId: string, name: string) => {
    try {
      await window.tabbyAPI.closeCompanion(serviceId);
      onToast(`Closed Admin view for "${name}"`);
      window.setTimeout(() => void refreshMemoryStats(), 350);
    } catch {
      onToast(`Could not close Admin view for "${name}"`);
    }
  };

  const handleTrimMemory = async () => {
    try {
      const res = await window.tabbyAPI.trimMemory();
      onToast(
        res.trimmed > 0
          ? `Trimmed Blink caches on ${res.trimmed} background view${res.trimmed === 1 ? '' : 's'} (all accounts kept awake)`
          : 'No background tabs to trim'
      );
      window.setTimeout(() => void refreshMemoryStats(), 500);
    } catch {
      onToast('Could not trim memory caches');
    }
  };

  const handleTestNotification = async () => {
    try {
      const res = await window.tabbyAPI.testNotification();
      if (!res.supported) {
        onToast('OS notifications are disabled or unsupported on this system');
      } else {
        onToast(`Sent Windows test popup · sample code ${res.code} copied to clipboard`);
      }
    } catch {
      onToast('Could not send test notification');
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
        allowLanHttp,
      });
      setPassword('');
      onSyncStatusUpdated(res.status);
      onSyncStateReplaced(res.state);
      onToast('Connected & merged workspace with your Tabby server');
    } catch (err) {
      setSyncError(formatIpcError(err, 'Failed to connect to Tabby server'));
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
      setSyncError(formatIpcError(err, 'Pull failed'));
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
      setSyncError(formatIpcError(err, 'Push failed'));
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
      setSyncError(formatIpcError(err, 'Disconnect failed'));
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
            General &amp; Stacks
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
                    onClick={() => void onPatchState({ theme: 'dark' })}
                  >
                    Dark
                  </button>
                  <button
                    className={state.theme === 'light' ? 'active' : ''}
                    onClick={() => void onPatchState({ theme: 'light' })}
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
                    onChange={() => void onPatchState({ sidebarCollapsed: !state.sidebarCollapsed })}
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
                    onChange={() => void onPatchState({ showTopBar: !state.showTopBar })}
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
                    onChange={() => void onPatchState({ dndEnabled: !state.dndEnabled })}
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Auto-Start Mail &amp; Chats in Background</div>
                  <div className="setting-desc">
                    Automatically loads all Gmail, Office 365 &amp; chat accounts staggered on startup so Windows notifications &amp; unread badges fire immediately after reboot.
                  </div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={state.autoStartMailAndChats !== false}
                    onChange={() =>
                      void onPatchState({ autoStartMailAndChats: state.autoStartMailAndChats === false })
                    }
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
                      onClick={() => void onPatchState({ externalLinkMode: 'browser' })}
                    >
                      Default Browser
                    </button>
                    <button
                      className={state.externalLinkMode === 'popup' ? 'active' : ''}
                      onClick={() => void onPatchState({ externalLinkMode: 'popup' })}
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
                    Promotes session-only cookies to 30-day persistent cookies so Gmail &amp; Microsoft 365 stay signed in across reboots. Password vaults (Bitwarden) stay excluded.
                  </div>
                </div>
                <label className="toggle-switch">
                  <input
                    type="checkbox"
                    checked={state.keepSessionCookies !== false}
                    onChange={() =>
                      void onPatchState({ keepSessionCookies: state.keepSessionCookies === false })
                    }
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-title">Auto-Sleep Idle Tabs</div>
                  <div className="setting-desc">
                    Frees RAM on idle websites, hidden Admin portals (15m), muted accounts, and On-Demand stacks while keeping logins.
                  </div>
                </div>
                <div className="segmented-control">
                  {[
                    { value: 0, label: 'Off' },
                    { value: 15, label: '15m' },
                    { value: 30, label: '30m' },
                    { value: 60, label: '1h' },
                    { value: 120, label: '2h' },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      className={(state.autoSleepMinutes ?? 60) === opt.value ? 'active' : ''}
                      onClick={() => void onPatchState({ autoSleepMinutes: opt.value })}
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
                      void onPatchState({
                        clipboardAutoClearSeconds: (state.clipboardAutoClearSeconds ?? 45) > 0 ? 0 : 45,
                      })
                    }
                  />
                  <span className="toggle-track" />
                </label>
              </div>

              <div className="settings-divider" />

              {/* Sidebar Stacks Manager (supports 2+ mail stacks like Personal Mail [PER] & Client O365 [CLI]) */}
              <div className="workspace-manager-card">
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div>
                    <div className="setting-title">Sidebar Stacks (Mail Groups &amp; Container Tabs)</div>
                    <div className="setting-desc">
                      Organize isolated mailboxes into separate sidebar icons (e.g., <strong>Personal Mail [PER]</strong> and <strong>Client O365 [CLI]</strong>) — each icon opens its own top tab bar with 1-click Admin portals.
                    </div>
                  </div>
                  {(!hasPersonalStack || !hasClientO365Stack) && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ whiteSpace: 'nowrap', fontSize: 12 }}
                      onClick={handleCreateTwoMailStacksPreset}
                    >
                      + Personal Mail &amp; Client O365 Preset
                    </button>
                  )}
                </div>

                <div className="stack-manager-list">
                  {definedStacks.map((st) => {
                    const count = state.services.filter((s) => s.stackId === st.id).length;
                    const isEditing = editingStackId === st.id;
                    return (
                      <div key={st.id} className="stack-manage-row">
                        {isEditing ? (
                          <div className="stack-edit-inline">
                            <input
                              className="workspace-add-input"
                              value={editStackName}
                              maxLength={32}
                              onChange={(e) => setEditStackName(e.target.value)}
                              placeholder="Stack name"
                              style={{ flex: 2 }}
                            />
                            <input
                              className="workspace-add-input"
                              value={editStackTag}
                              maxLength={3}
                              onChange={(e) => setEditStackTag(sanitizeStackTagInput(e.target.value))}
                              placeholder="TAG"
                              style={{ width: 64, flex: 'none', textTransform: 'uppercase', fontFamily: 'var(--font-mono)' }}
                            />
                            <select
                              className="workspace-add-input"
                              value={editStackIcon}
                              onChange={(e) => setEditStackIcon(e.target.value)}
                              style={{ width: 120, flex: 'none' }}
                            >
                              {STACK_ICON_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            <div style={{ display: 'flex', gap: 4 }}>
                              {STACK_ACCENTS.slice(0, 6).map((c) => (
                                <button
                                  key={c}
                                  type="button"
                                  className={`color-swatch ${editStackColor === c ? 'active' : ''}`}
                                  style={{ background: c, width: 18, height: 18 }}
                                  onClick={() => setEditStackColor(c)}
                                />
                              ))}
                            </div>
                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                              onClick={() => handleSaveEditStack(st.id)}
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                              onClick={() => setEditingStackId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                              <ServiceIcon iconKey={st.iconKey} accentColor={st.accentColor} name={st.name} size={20} />
                              <span style={{ fontWeight: 650, fontSize: 13 }}>{st.name}</span>
                              {st.badgeTag && (
                                <span
                                  className="stack-tab-tag"
                                  style={{ backgroundColor: st.accentColor, color: '#0b0f17' }}
                                >
                                  {st.badgeTag}
                                </span>
                              )}
                              <span className="setting-desc" style={{ margin: 0 }}>
                                {count} {count === 1 ? 'account' : 'accounts'}
                              </span>
                            </div>
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="utility-mini-btn"
                                style={{
                                  borderColor: st.keepAlive === false ? 'rgba(56, 189, 248, 0.45)' : 'rgba(34, 197, 94, 0.45)',
                                  color: st.keepAlive === false ? '#7dd3fc' : '#86efac',
                                }}
                                onClick={() => handleToggleStackKeepAlive(st)}
                                title={
                                  st.keepAlive === false
                                    ? 'On-Demand (Low RAM): accounts load only when clicked and auto-sleep when idle. Click to keep awake for background notifications.'
                                    : 'Keep Awake: accounts auto-start and stay running for instant notifications. Click to switch to On-Demand to save RAM.'
                                }
                              >
                                {st.keepAlive === false ? 'On-Demand (Low RAM)' : 'Keep Awake'}
                              </button>
                              <button
                                type="button"
                                className="utility-mini-btn"
                                onClick={() => handleStartEditStack(st)}
                              >
                                Edit
                              </button>
                              {st.id !== MAIL_STACK_ID && (
                                <button
                                  type="button"
                                  className="utility-mini-btn"
                                  onClick={() => handleDeleteStack(st)}
                                  title="Remove stack (accounts remain as standalone icons)"
                                >
                                  Remove
                                </button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>

                <form className="stack-create-grid" onSubmit={handleCreateStack}>
                  <input
                    className="workspace-add-input"
                    value={newStackName}
                    onChange={(e) => setNewStackName(e.target.value)}
                    maxLength={32}
                    placeholder="New stack name (e.g., Personal Mail, Client O365)…"
                  />
                  <input
                    className="workspace-add-input"
                    value={newStackTag}
                    onChange={(e) => setNewStackTag(sanitizeStackTagInput(e.target.value))}
                    maxLength={3}
                    placeholder="Tag (CLI)"
                    style={{ width: 82, flex: 'none', textTransform: 'uppercase', fontFamily: 'var(--font-mono)' }}
                  />
                  <select
                    className="workspace-add-input"
                    value={newStackIcon}
                    onChange={(e) => setNewStackIcon(e.target.value)}
                    style={{ width: 126, flex: 'none' }}
                  >
                    {STACK_ICON_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="submit"
                    className="btn btn-secondary"
                    disabled={!newStackName.trim()}
                    style={{ height: 34, padding: '0 12px', whiteSpace: 'nowrap' }}
                  >
                    + Add Stack
                  </button>
                </form>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="setting-desc" style={{ margin: 0 }}>New stack color:</span>
                  {STACK_ACCENTS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`color-swatch ${newStackColor === c ? 'active' : ''}`}
                      style={{ background: c, width: 18, height: 18 }}
                      onClick={() => setNewStackColor(c)}
                    />
                  ))}
                </div>

                {(() => {
                  const unstackedMailboxes = state.services.filter((s) => isMailboxService(s) && !s.stackId);
                  if (unstackedMailboxes.length === 0) return null;
                  return (
                    <div className="setting-row" style={{ marginTop: 4 }}>
                      <div>
                        <div className="setting-title" style={{ fontSize: 12.5 }}>
                          {unstackedMailboxes.length} Unstacked Mailbox{unstackedMailboxes.length === 1 ? '' : 'es'}
                        </div>
                        <div className="setting-desc">
                          Group unstacked mailboxes into the default Mail stack without touching your custom stacks.
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          const nextServices = state.services.map((s) =>
                            isMailboxService(s) && !s.stackId ? { ...s, stackId: MAIL_STACK_ID } : s
                          );
                          onUpdateState({ ...state, services: nextServices });
                          onToast(`Grouped ${unstackedMailboxes.length} unstacked mailbox${unstackedMailboxes.length === 1 ? '' : 'es'} into Mail stack`);
                        }}
                      >
                        Group Unstacked ({unstackedMailboxes.length})
                      </button>
                    </div>
                  );
                })()}
              </div>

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

              {/* Workspace Backup & Restore (Export / Import JSON) */}
              <div className="setting-row">
                <div>
                  <div className="setting-title">Workspace Backup &amp; Restore</div>
                  <div className="setting-desc">
                    Export all {state.services.length} accounts, mail stacks, tags &amp; workspaces to JSON (no cookies or passwords), or restore/merge anytime so you never re-add accounts.
                  </div>
                </div>
                <div className="backup-card-actions">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={handleDockerBackupFilePicked}
                  />
                  <button type="button" className="btn btn-secondary" disabled={busy} onClick={handleExportBackup}>
                    <DownloadIcon size={14} />
                    <span>Export JSON</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => void handleImportBackup('merge')}
                    title="Adds missing accounts & stacks from a backup without removing current ones"
                  >
                    Merge Backup
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => void handleImportBackup('replace')}
                    title="Replaces current app list with the backup (saves an automatic pre-import snapshot first)"
                  >
                    Replace…
                  </button>
                </div>
              </div>

              <div className="settings-divider" />

              <div className="setting-row">
                <div>
                  <div className="setting-title">Memory &amp; Website Icons</div>
                  <div className="setting-desc">
                    {memoryStats
                      ? `Live usage: ${memoryStats.totalMemoryMb} MB across ${memoryStats.processCount} processes (${memoryStats.loadedTabCount} loaded tab${memoryStats.loadedTabCount === 1 ? '' : 's'}${memoryStats.loadedCompanionCount > 0 ? ` · ${memoryStats.loadedCompanionCount} Admin view${memoryStats.loadedCompanionCount === 1 ? '' : 's'}` : ''}).`
                      : 'Free RAM by sleeping unused tabs (keeps logins) or re-fetch site favicons.'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <button
                    className="btn btn-secondary"
                    onClick={handleTrimMemory}
                    title="Clears Blink image/font caches on hidden tabs to free RAM while keeping all accounts awake for notifications"
                  >
                    <span>Trim RAM (Keep Awake)</span>
                  </button>
                  <button className="btn btn-secondary" onClick={handleSleepInactive}>
                    <MoonIcon size={14} />
                    <span>Sleep Inactive Tabs</span>
                  </button>
                  {!updateStatus.isDocker && (
                    <button
                      className="btn btn-secondary"
                      onClick={handleTestNotification}
                      title="Send a test Windows popup notification and verify 2FA/OTP auto-copy"
                    >
                      <span>Test Popup &amp; 2FA Copy</span>
                    </button>
                  )}
                  <button className="btn btn-secondary" disabled={busy} onClick={handleRefreshIcons}>
                    <RefreshIcon size={14} />
                    <span>{busy ? 'Refreshing…' : 'Refresh Site Icons'}</span>
                  </button>
                </div>
              </div>

              {memoryStats && memoryStats.services.length > 0 && (
                <div className="workspace-manager-card" style={{ marginTop: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div className="setting-title" style={{ fontSize: 12 }}>
                      Loaded Tabs RAM Breakdown (Top Memory Users)
                    </div>
                    <button
                      type="button"
                      className="utility-mini-btn"
                      onClick={() => void refreshMemoryStats()}
                      title="Refresh live memory readout"
                    >
                      Refresh
                    </button>
                  </div>
                  <div className="stack-manager-list" style={{ maxHeight: 190, overflowY: 'auto' }}>
                    {memoryStats.services.map((item) => {
                      const combinedMb = item.memoryMb + item.companionMemoryMb;
                      return (
                        <div key={item.serviceId} className="stack-manage-row" style={{ padding: '6px 10px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            <span style={{ fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {item.name}
                            </span>
                            {item.active && (
                              <span className="stack-tab-tag" style={{ backgroundColor: '#22c55e', color: '#0b0f17' }}>
                                ACTIVE
                              </span>
                            )}
                            {item.hasCompanion && (
                              <span className="stack-tab-tag" style={{ backgroundColor: '#f59e0b', color: '#0b0f17' }}>
                                +ADMIN
                              </span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, opacity: 0.9 }}>
                              {combinedMb > 0 ? `${combinedMb} MB` : '—'}
                            </span>
                            {item.hasCompanion && (
                              <button
                                type="button"
                                className="utility-mini-btn"
                                onClick={() => void handleCloseSingleCompanion(item.serviceId, item.name)}
                                title="Close Admin companion view to free RAM"
                              >
                                Close Admin
                              </button>
                            )}
                            {!item.active && item.loaded && (
                              <button
                                type="button"
                                className="utility-mini-btn"
                                onClick={() => void handleSleepSingleService(item.serviceId, item.name)}
                                title="Sleep this tab to free RAM (keeps login)"
                              >
                                Sleep
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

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
                          placeholder="https://tabby.yourdomain.com or http://10.x.x.x:8080"
                        />
                        <label
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            marginTop: 8,
                            fontSize: 12,
                            fontWeight: 500,
                            color: serverUrl.trim().toLowerCase().startsWith('http://')
                              ? '#fbbf24'
                              : 'var(--text-muted)',
                            cursor: 'pointer',
                            textTransform: 'none',
                            letterSpacing: 0,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={allowLanHttp}
                            onChange={(e) => setAllowLanHttp(e.target.checked)}
                            style={{ width: 14, height: 14, accentColor: '#f59e0b', margin: 0 }}
                          />
                          <span>
                            Allow HTTP on private LAN (10.x / 192.168.x / 172.16–31.x / .local) — HTTPS is still required for public internet servers
                          </span>
                        </label>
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
