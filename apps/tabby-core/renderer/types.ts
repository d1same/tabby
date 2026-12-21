import type {
  AppUpdateStatus,
  CompanionViewStatus,
  ServerSyncStatus,
  ServiceInstance,
  ServiceRuntimeStatus,
  ServiceStack,
  ShareLinkRecord,
  TabbyMemorySnapshot,
  TabbyWorkspaceState,
  VaultFileItem,
} from '@tabby/shared';

export interface TabbyBridgeAPI {
  getState: () => Promise<TabbyWorkspaceState>;
  saveState: (state: TabbyWorkspaceState) => Promise<{ ok: boolean }>;
  patchState: (patch: Partial<TabbyWorkspaceState>) => Promise<{ ok: boolean; state: TabbyWorkspaceState }>;
  activateService: (serviceId: string | null) => Promise<{ ok: boolean }>;
  updateService: (
    payload: ServiceInstance | { service: ServiceInstance; newStack?: ServiceStack }
  ) => Promise<TabbyWorkspaceState>;
  removeService: (serviceId: string) => Promise<TabbyWorkspaceState>;
  exportWorkspaceBackup: () => Promise<{
    ok: boolean;
    canceled?: boolean;
    fileName?: string;
    filePath?: string;
    json?: string;
  }>;
  importWorkspaceBackup: (payload?: { json?: string; mode?: 'merge' | 'replace' }) => Promise<{
    ok: boolean;
    canceled?: boolean;
    state?: TabbyWorkspaceState;
    addedCount?: number;
    totalCount?: number;
  }>;
  serviceAction: (
    serviceId: string,
    action: string,
    payload?: unknown
  ) => Promise<{ ok: boolean; state?: TabbyWorkspaceState }>;
  setContentBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    visible: boolean;
  }) => Promise<{ ok: boolean }>;
  getRuntimeStatuses: () => Promise<ServiceRuntimeStatus[]>;
  listVaultFiles: () => Promise<{ rootDir: string; files: VaultFileItem[] }>;
  createShareLink: (payload: {
    filePath: string;
    expiresInMinutes?: number | null;
    password?: string;
  }) => Promise<{ ok: boolean; share: ShareLinkRecord }>;
  copyText: (text: string) => Promise<{ ok: boolean }>;
  openServiceContextMenu: (serviceId: string) => Promise<{ ok: boolean }>;
  openStackContextMenu: (stackId: string) => Promise<{ ok: boolean }>;
  openCompanion: (payload: { serviceId: string; url: string; kind?: string }) => Promise<{ ok: boolean }>;
  showCompanionInbox: (serviceId: string) => Promise<{ ok: boolean }>;
  closeCompanion: (serviceId: string) => Promise<{ ok: boolean }>;
  popoutCompanion: (serviceId: string) => Promise<{ ok: boolean }>;
  openCompanionMenu: (serviceId: string) => Promise<{ ok: boolean }>;
  getCompanionStatuses: () => Promise<CompanionViewStatus[]>;
  syncGetStatus: () => Promise<ServerSyncStatus>;
  syncConnect: (payload: {
    serverUrl: string;
    username: string;
    password: string;
    allowLanHttp?: boolean;
  }) => Promise<{ ok: boolean; status: ServerSyncStatus; state: TabbyWorkspaceState }>;
  syncDisconnect: () => Promise<{ ok: boolean; status: ServerSyncStatus }>;
  syncPull: () => Promise<{ ok: boolean; status: ServerSyncStatus; state: TabbyWorkspaceState }>;
  syncPush: () => Promise<{ ok: boolean; status: ServerSyncStatus }>;
  previewSiteIcon: (payload: {
    url: string;
    partition?: string;
  }) => Promise<{ iconDataUrl: string | null; brandIconKey: string | null }>;
  refreshAllIcons: () => Promise<{ ok: boolean; count: number; state: TabbyWorkspaceState }>;
  sleepInactiveTabs: () => Promise<{ ok: boolean; slept: number }>;
  trimMemory: () => Promise<{ ok: boolean; trimmed: number }>;
  testNotification: () => Promise<{ ok: boolean; supported: boolean; code: string }>;
  getMemoryStats: () => Promise<TabbyMemorySnapshot>;
  setStartOnLogin: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean }>;
  updateGetStatus: () => Promise<AppUpdateStatus>;
  updateCheck: () => Promise<AppUpdateStatus>;
  updateDownloadAndInstall: () => Promise<{ ok: boolean }>;
  updateOpenReleases: () => Promise<{ ok: boolean }>;
  findInPage: (query: string, forward?: boolean, findNext?: boolean) => Promise<{ ok: boolean }>;
  stopFindInPage: () => Promise<{ ok: boolean }>;
  revealDownload: (filePath: string) => Promise<{ ok: boolean }>;
  onRuntimeUpdate: (cb: (status: ServiceRuntimeStatus) => void) => () => void;
  onCompanionUpdate: (cb: (status: CompanionViewStatus) => void) => () => void;
  onOpenAddToStack: (cb: (stackId: string) => void) => () => void;
  onOpenSettingsTab: (cb: (tab: string) => void) => () => void;
  onFindResult: (cb: (result: { activeMatchOrdinal: number; matches: number }) => void) => () => void;
  onDownloadComplete: (cb: (info: { fileName: string; path: string; absPath?: string }) => void) => () => void;
  onShortcut: (cb: (shortcut: string) => void) => () => void;
  onOpenEditService: (cb: (serviceId: string) => void) => () => void;
  onStateUpdated: (cb: (state: TabbyWorkspaceState) => void) => () => void;
  onSyncStatus: (cb: (status: ServerSyncStatus) => void) => () => void;
  onUpdateStatus: (cb: (status: AppUpdateStatus) => void) => () => void;
  onFocusService: (cb: (serviceId: string) => void) => () => void;
  onOtpDetected: (
    cb: (info: { code: string; serviceId: string; accountLabel: string; preview: string }) => void
  ) => () => void;
}

declare global {
  interface Window {
    tabbyAPI: TabbyBridgeAPI;
  }
}
