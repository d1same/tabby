import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('tabbyAPI', {
  getState: () => ipcRenderer.invoke('tabby:get-state'),
  saveState: (state: unknown) => ipcRenderer.invoke('tabby:save-state', state),
  patchState: (patch: unknown) => ipcRenderer.invoke('tabby:patch-state', patch),
  activateService: (serviceId: string) => ipcRenderer.invoke('tabby:activate-service', serviceId),
  updateService: (payload: unknown) => ipcRenderer.invoke('tabby:update-service', payload),
  removeService: (serviceId: string) => ipcRenderer.invoke('tabby:remove-service', serviceId),
  exportWorkspaceBackup: () => ipcRenderer.invoke('tabby:export-workspace-backup'),
  importWorkspaceBackup: (payload?: { json?: string; mode?: 'merge' | 'replace' }) =>
    ipcRenderer.invoke('tabby:import-workspace-backup', payload),
  serviceAction: (serviceId: string, action: string, payload?: unknown) =>
    ipcRenderer.invoke('tabby:service-action', { serviceId, action, payload }),
  setContentBounds: (bounds: { x: number; y: number; width: number; height: number; visible: boolean }) =>
    ipcRenderer.invoke('tabby:set-content-bounds', bounds),
  getRuntimeStatuses: () => ipcRenderer.invoke('tabby:get-runtime-statuses'),
  listVaultFiles: () => ipcRenderer.invoke('tabby:vault-list'),
  createShareLink: (payload: { filePath: string; expiresInMinutes?: number | null; password?: string }) =>
    ipcRenderer.invoke('tabby:vault-share', payload),
  copyText: (text: string) => ipcRenderer.invoke('tabby:copy-text', text),
  openServiceContextMenu: (serviceId: string) => ipcRenderer.invoke('tabby:service-context-menu', serviceId),
  openStackContextMenu: (stackId: string) => ipcRenderer.invoke('tabby:stack-context-menu', stackId),
  openCompanion: (payload: { serviceId: string; url: string; kind?: string }) =>
    ipcRenderer.invoke('tabby:companion-open', payload),
  showCompanionInbox: (serviceId: string) => ipcRenderer.invoke('tabby:companion-show-inbox', serviceId),
  closeCompanion: (serviceId: string) => ipcRenderer.invoke('tabby:companion-close', serviceId),
  popoutCompanion: (serviceId: string) => ipcRenderer.invoke('tabby:companion-popout', serviceId),
  openCompanionMenu: (serviceId: string) => ipcRenderer.invoke('tabby:companion-menu', serviceId),
  getCompanionStatuses: () => ipcRenderer.invoke('tabby:get-companions'),
  syncGetStatus: () => ipcRenderer.invoke('tabby:sync-get-status'),
  syncConnect: (payload: { serverUrl: string; username: string; password: string; allowLanHttp?: boolean }) =>
    ipcRenderer.invoke('tabby:sync-connect', payload),
  syncDisconnect: () => ipcRenderer.invoke('tabby:sync-disconnect'),
  syncPull: () => ipcRenderer.invoke('tabby:sync-pull'),
  syncPush: () => ipcRenderer.invoke('tabby:sync-push'),
  previewSiteIcon: (payload: { url: string; partition?: string }) =>
    ipcRenderer.invoke('tabby:preview-site-icon', payload),
  refreshAllIcons: () => ipcRenderer.invoke('tabby:refresh-all-icons'),
  sleepInactiveTabs: () => ipcRenderer.invoke('tabby:sleep-inactive-tabs'),
  trimMemory: () => ipcRenderer.invoke('tabby:trim-memory'),
  testNotification: () => ipcRenderer.invoke('tabby:test-notification'),
  getMemoryStats: () => ipcRenderer.invoke('tabby:get-memory-stats'),
  setStartOnLogin: (enabled: boolean) => ipcRenderer.invoke('tabby:set-start-on-login', enabled),
  updateGetStatus: () => ipcRenderer.invoke('tabby:update-get-status'),
  updateCheck: () => ipcRenderer.invoke('tabby:update-check'),
  updateDownloadAndInstall: () => ipcRenderer.invoke('tabby:update-download-and-install'),
  updateOpenReleases: () => ipcRenderer.invoke('tabby:update-open-releases'),
  findInPage: (query: string, forward = true, findNext = false) =>
    ipcRenderer.invoke('tabby:find-in-page', { query, forward, findNext }),
  stopFindInPage: () => ipcRenderer.invoke('tabby:stop-find-in-page'),
  revealDownload: (filePath: string) => ipcRenderer.invoke('tabby:reveal-download', filePath),
  onRuntimeUpdate: (cb: (status: unknown) => void) => {
    const handler = (_e: unknown, status: unknown) => cb(status);
    ipcRenderer.on('tabby:runtime-update', handler);
    return () => ipcRenderer.removeListener('tabby:runtime-update', handler);
  },
  onCompanionUpdate: (cb: (status: unknown) => void) => {
    const handler = (_e: unknown, status: unknown) => cb(status);
    ipcRenderer.on('tabby:companion-update', handler);
    return () => ipcRenderer.removeListener('tabby:companion-update', handler);
  },
  onOpenAddToStack: (cb: (stackId: string) => void) => {
    const handler = (_e: unknown, stackId: string) => cb(stackId);
    ipcRenderer.on('tabby:open-add-to-stack', handler);
    return () => ipcRenderer.removeListener('tabby:open-add-to-stack', handler);
  },
  onOpenSettingsTab: (cb: (tab: string) => void) => {
    const handler = (_e: unknown, tab: string) => cb(tab);
    ipcRenderer.on('tabby:open-settings-tab', handler);
    return () => ipcRenderer.removeListener('tabby:open-settings-tab', handler);
  },
  onFindResult: (cb: (result: { activeMatchOrdinal: number; matches: number }) => void) => {
    const handler = (_e: unknown, result: { activeMatchOrdinal: number; matches: number }) => cb(result);
    ipcRenderer.on('tabby:find-result', handler);
    return () => ipcRenderer.removeListener('tabby:find-result', handler);
  },
  onDownloadComplete: (cb: (info: { fileName: string; path: string; absPath?: string }) => void) => {
    const handler = (_e: unknown, info: { fileName: string; path: string; absPath?: string }) => cb(info);
    ipcRenderer.on('tabby:download-complete', handler);
    return () => ipcRenderer.removeListener('tabby:download-complete', handler);
  },
  onShortcut: (cb: (shortcut: string) => void) => {
    const handler = (_e: unknown, shortcut: string) => cb(shortcut);
    ipcRenderer.on('tabby:shortcut', handler);
    return () => ipcRenderer.removeListener('tabby:shortcut', handler);
  },
  onOpenEditService: (cb: (serviceId: string) => void) => {
    const handler = (_e: unknown, serviceId: string) => cb(serviceId);
    ipcRenderer.on('tabby:open-edit-service', handler);
    return () => ipcRenderer.removeListener('tabby:open-edit-service', handler);
  },
  onStateUpdated: (cb: (state: unknown) => void) => {
    const handler = (_e: unknown, state: unknown) => cb(state);
    ipcRenderer.on('tabby:state-updated', handler);
    return () => ipcRenderer.removeListener('tabby:state-updated', handler);
  },
  onSyncStatus: (cb: (status: unknown) => void) => {
    const handler = (_e: unknown, status: unknown) => cb(status);
    ipcRenderer.on('tabby:sync-status', handler);
    return () => ipcRenderer.removeListener('tabby:sync-status', handler);
  },
  onUpdateStatus: (cb: (status: unknown) => void) => {
    const handler = (_e: unknown, status: unknown) => cb(status);
    ipcRenderer.on('tabby:update-status', handler);
    return () => ipcRenderer.removeListener('tabby:update-status', handler);
  },
  onFocusService: (cb: (serviceId: string) => void) => {
    const handler = (_e: unknown, serviceId: string) => cb(serviceId);
    ipcRenderer.on('tabby:focus-service', handler);
    return () => ipcRenderer.removeListener('tabby:focus-service', handler);
  },
  onOtpDetected: (
    cb: (info: { code: string; serviceId: string; accountLabel: string; preview: string }) => void
  ) => {
    const handler = (
      _e: unknown,
      info: { code: string; serviceId: string; accountLabel: string; preview: string }
    ) => cb(info);
    ipcRenderer.on('tabby:otp-detected', handler);
    return () => ipcRenderer.removeListener('tabby:otp-detected', handler);
  },
});
