import type {
  ServiceInstance,
  ServiceRuntimeStatus,
  ShareLinkRecord,
  TabbyWorkspaceState,
  VaultFileItem,
} from '@tabby/shared';

export interface TabbyBridgeAPI {
  getState: () => Promise<TabbyWorkspaceState>;
  saveState: (state: TabbyWorkspaceState) => Promise<{ ok: boolean }>;
  activateService: (serviceId: string | null) => Promise<{ ok: boolean }>;
  updateService: (service: ServiceInstance) => Promise<TabbyWorkspaceState>;
  removeService: (serviceId: string) => Promise<TabbyWorkspaceState>;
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
  onRuntimeUpdate: (cb: (status: ServiceRuntimeStatus) => void) => () => void;
  onDownloadComplete: (cb: (info: { fileName: string; path: string }) => void) => () => void;
  onShortcut: (cb: (shortcut: string) => void) => () => void;
  onOpenEditService: (cb: (serviceId: string) => void) => () => void;
  onStateUpdated: (cb: (state: TabbyWorkspaceState) => void) => () => void;
}

declare global {
  interface Window {
    tabbyAPI: TabbyBridgeAPI;
  }
}
