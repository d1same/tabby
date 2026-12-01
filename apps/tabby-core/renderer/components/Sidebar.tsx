import React from 'react';
import type { ServiceInstance, ServiceRuntimeStatus, Workspace } from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';

interface Props {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  services: ServiceInstance[];
  activeServiceId: string | null;
  runtimeMap: Record<string, ServiceRuntimeStatus>;
  collapsed: boolean;
  dndEnabled: boolean;
  onToggleCollapse: () => void;
  onSelectWorkspace: (wsId: string) => void;
  onSelectService: (serviceId: string) => void;
  onServiceContextMenu: (serviceId: string) => void;
  onOpenAdd: () => void;
  onOpenQuickSwitcher: () => void;
  onOpenFileVault: () => void;
  onToggleDnd: () => void;
}

function formatPartitionLabel(partition: string): string | null {
  if (partition.startsWith('persist:group-')) {
    return `Shared: ${partition.replace('persist:group-', '')}`;
  }
  return null;
}

export const Sidebar: React.FC<Props> = ({
  workspaces,
  activeWorkspaceId,
  services,
  activeServiceId,
  runtimeMap,
  collapsed,
  dndEnabled,
  onToggleCollapse,
  onSelectWorkspace,
  onSelectService,
  onServiceContextMenu,
  onOpenAdd,
  onOpenQuickSwitcher,
  onOpenFileVault,
  onToggleDnd,
}) => {
  const visibleServices = services
    .filter((s) => activeWorkspaceId === 'all' || s.workspaceIds.includes(activeWorkspaceId))
    .sort((a, b) => a.order - b.order);

  return (
    <aside className={`sidebar ${collapsed ? 'collapsed' : ''}`}>
      <div className="sidebar-header">
        {!collapsed && (
          <div className="brand-mark">
            <svg className="brand-icon" viewBox="0 0 64 64" fill="none">
              <rect width="64" height="64" rx="16" fill="#181E28" />
              <rect x="13" y="15" width="12" height="34" rx="4" fill="#F59E0B" />
              <rect x="29" y="15" width="22" height="15" rx="4" fill="#E6EDF3" />
              <rect x="29" y="34" width="22" height="15" rx="4" fill="#38BDF8" fillOpacity="0.88" />
            </svg>
            <span>Tabby</span>
          </div>
        )}
        <button
          className="icon-btn"
          onClick={onToggleCollapse}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? '»' : '«'}
        </button>
      </div>

      <div className="workspace-strip">
        {workspaces.map((ws) => (
          <button
            key={ws.id}
            className={`ws-pill ${activeWorkspaceId === ws.id ? 'active' : ''}`}
            onClick={() => onSelectWorkspace(ws.id)}
          >
            {ws.name}
          </button>
        ))}
      </div>

      <div className="service-list">
        {visibleServices.map((svc) => {
          const rt = runtimeMap[svc.id];
          const isActive = activeServiceId === svc.id;
          const groupLabel = formatPartitionLabel(svc.sessionPartition);
          return (
            <button
              key={svc.id}
              className={`service-item ${isActive ? 'active' : ''}`}
              onClick={() => onSelectService(svc.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                onServiceContextMenu(svc.id);
              }}
              title={`${svc.name}${groupLabel ? ` (${groupLabel})` : ''} — Right-click for Refresh, Settings & More`}
            >
              <span className="service-icon-wrap">
                <ServiceIcon
                  iconKey={svc.iconKey}
                  accentColor={svc.accentColor}
                  customIconUrl={svc.customIconUrl}
                  faviconUrl={rt?.faviconUrl}
                  name={svc.name}
                  size={collapsed ? 28 : 22}
                />
                {!collapsed && rt?.loaded && <span className="loaded-dot" title="Running in background" />}
              </span>
              <span className="service-label">
                {svc.name}
                {groupLabel && <span className="service-meta-tag">{groupLabel}</span>}
              </span>
              {rt && rt.unreadCount > 0 ? (
                <span className="unread-badge">{rt.unreadCount > 99 ? '99+' : rt.unreadCount}</span>
              ) : rt?.hasUnreadDot ? (
                <span className="unread-dot" />
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="sidebar-footer">
        <button className="sidebar-action primary" onClick={onOpenAdd} title="Add app or favorite website">
          <strong>+</strong>
          <span>Add App / Site</span>
        </button>
        <button className="sidebar-action" onClick={onOpenFileVault} title="Open Shared File Vault">
          <strong>↓↑</strong>
          <span>File Vault</span>
        </button>
        <button className="sidebar-action" onClick={onOpenQuickSwitcher} title="Quick Switcher (Ctrl+K)">
          <strong>⌘</strong>
          <span>Quick Switch (Ctrl+K)</span>
        </button>
        <button
          className={`sidebar-action ${dndEnabled ? 'primary' : ''}`}
          onClick={onToggleDnd}
          title="Toggle Do Not Disturb"
        >
          <strong>{dndEnabled ? '🔕' : '🔔'}</strong>
          <span>{dndEnabled ? 'DND Active' : 'Notifications On'}</span>
        </button>
      </div>
    </aside>
  );
};
