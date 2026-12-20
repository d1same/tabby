export type ServiceCategory =
  | 'messaging'
  | 'mail-calendar'
  | 'social'
  | 'home-tools'
  | 'ai'
  | 'media'
  | 'custom';

export interface ServicePreset {
  id: string;
  name: string;
  url: string;
  category: ServiceCategory;
  accentColor: string;
  iconKey: string;
  description: string;
  /** Default shared session group (e.g., "google" shares login across Gmail, Calendar & Google Messages) */
  defaultSessionGroup?: string;
  /** True if the user should customize the URL (e.g., Home Assistant, Nextcloud) */
  requiresCustomUrl?: boolean;
  urlPlaceholder?: string;
  /** Whether to include in the starter workspace on first boot */
  defaultEnabled?: boolean;
  /** Custom unread badge CSS/JS hint */
  badgeMode?: 'title-count' | 'title-dot' | 'none';
}

export interface ServiceInstance {
  id: string;
  presetId: string;
  name: string;
  url: string;
  category: ServiceCategory;
  workspaceIds: string[];
  accentColor: string;
  iconKey: string;
  customIconUrl?: string;
  /** Optional 1-3 character badge overlaid on the sidebar icon to distinguish multiple accounts (e.g., "AC", "PR", "WK") */
  badgeTag?: string;
  /** Optional sidebar stack ID (e.g. "stack-mail") to collapse multiple accounts under 1 sidebar icon with top Container Tabs */
  stackId?: string;
  /** Partition key: "persist:group-<name>" for shared login or "persist:service-<id>" for isolated session */
  sessionPartition: string;
  muted: boolean;
  notificationsEnabled: boolean;
  pinned: boolean;
  zoomFactor: number;
  hibernated?: boolean;
  order: number;
  createdAt: string;
}

export interface ServiceStack {
  id: string;
  name: string;
  iconKey: string;
  accentColor: string;
  /** Optional 1-3 character badge overlaid on the collapsed sidebar stack icon (e.g., "PER", "CLI") */
  badgeTag?: string;
  /** When false, accounts in this stack load on-demand and auto-sleep when idle instead of staying awake in RAM */
  keepAlive?: boolean;
  order: number;
}

export interface Workspace {
  id: string;
  name: string;
  icon: string;
  order: number;
}

export interface TabbyWorkspaceState {
  version: number;
  workspaces: Workspace[];
  services: ServiceInstance[];
  /** Optional named sidebar stacks (e.g. "Mail", "Client O365") that group multiple accounts under one sidebar icon */
  stacks?: ServiceStack[];
  activeWorkspaceId: string;
  activeServiceId: string | null;
  sidebarCollapsed: boolean;
  /** Hidden by default for maximum vertical space; toggle via right-click menu or Ctrl+Shift+B */
  showTopBar?: boolean;
  dndEnabled: boolean;
  theme: 'dark' | 'light';
  /** Launch Tabby automatically on OS login (native desktop mode) */
  startOnLogin?: boolean;
  /** Keep session-only cookies across app restarts (password vaults excluded for security) */
  keepSessionCookies?: boolean;
  /** Gradually warm up mail & messaging tabs in the background after launch so desktop notifications fire without clicking each tab */
  autoStartMailAndChats?: boolean;
  /** Auto-sleep idle non-chat/non-mail tabs after N minutes (0 = disabled) */
  autoSleepMinutes?: number;
  /** Auto-clear clipboard after N seconds when copying from Bitwarden/Vaultwarden (0 = disabled) */
  clipboardAutoClearSeconds?: number;
  /** How external links clicked inside chats & emails open on desktop ('browser' = OS default browser, 'popup' = Tabby window) */
  externalLinkMode?: 'browser' | 'popup';
  /** Base URL of local tabby-gateway inside container (or remote gateway) */
  gatewayUrl?: string;
  /** Optional tombstone map of deleted service IDs -> ISO deletion timestamp to prevent sync resurrection */
  deletedServiceIds?: Record<string, string>;
  /** ISO timestamp of last workspace modification (used for server sync) */
  updatedAt?: string;
}

export interface ServerSyncStatus {
  connected: boolean;
  serverUrl: string;
  username: string | null;
  lastSyncedAt: string | null;
  syncing: boolean;
  lastError: string | null;
}

export interface AppUpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  status: 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'installing' | 'error';
  progress: number;
  releaseUrl: string | null;
  error: string | null;
  isPortable: boolean;
  isDocker: boolean;
}

export interface ServiceRuntimeStatus {
  serviceId: string;
  loaded: boolean;
  loading: boolean;
  title: string;
  currentUrl: string;
  unreadCount: number;
  hasUnreadDot: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  faviconUrl?: string;
}

export interface CompanionViewStatus {
  serviceId: string;
  /** True when the in-view companion (e.g. M365 Admin) is currently displayed instead of the primary inbox */
  active: boolean;
  /** True when a companion WebContentsView is loaded in memory for instant toggling */
  open: boolean;
  url: string;
  kind: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface ServiceMemoryUsage {
  serviceId: string;
  name: string;
  stackId?: string;
  loaded: boolean;
  active: boolean;
  memoryMb: number;
  companionMemoryMb: number;
  hasCompanion: boolean;
  protectedFromSleep: boolean;
}

export interface TabbyMemorySnapshot {
  totalMemoryMb: number;
  processCount: number;
  loadedTabCount: number;
  loadedCompanionCount: number;
  services: ServiceMemoryUsage[];
}

export interface VaultFileItem {
  /** Relative path inside /data/shared-files, forward-slash separated */
  path: string;
  name: string;
  folder: string;
  size: number;
  mimeType: string;
  modifiedAt: string;
  createdAt: string;
  isDirectory: boolean;
}

export interface ShareLinkRecord {
  token: string;
  filePath: string;
  fileName: string;
  createdAt: string;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloadCount: number;
  hasPassword: boolean;
  shareUrl: string;
}

export type AuthMode = 'hybrid' | 'pangolin' | 'standalone';

export type UserRole = 'admin' | 'user';

export interface UserAccountPublic {
  id: string;
  username: string;
  role: UserRole;
  disabled: boolean;
  hasPin: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AuthStatus {
  mode: AuthMode;
  needsSetup: boolean;
  setupTokenRequired?: boolean;
  authenticated: boolean;
  locked: boolean;
  username?: string | null;
  role?: UserRole | null;
  pangolinUser?: string | null;
  idleLockMinutes: number;
  publicUrl?: string;
}
