import React, { useState } from 'react';
import type { ServiceInstance, ServiceRuntimeStatus, ServiceStack, Workspace } from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';
import { buildSidebarEntries } from '../stackUtils';
import {
  BellIcon,
  BellOffIcon,
  CloudCheckIcon,
  CloudIcon,
  FolderIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
} from './UiIcons';

interface Props {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  services: ServiceInstance[];
  stacks?: ServiceStack[];
  activeServiceId: string | null;
  lastActiveByStack: Record<string, string>;
  runtimeMap: Record<string, ServiceRuntimeStatus>;
  collapsed: boolean;
  dndEnabled: boolean;
  syncConnected: boolean;
  updateAvailable?: boolean;
  onToggleCollapse: () => void;
  onSelectWorkspace: (wsId: string) => void;
  onSelectService: (serviceId: string) => void;
  onSelectStack: (stackId: string, members: ServiceInstance[]) => void;
  onReorderSidebarEntries: (fromEntryId: string, toEntryId: string) => void;
  onServiceContextMenu: (serviceId: string) => void;
  onStackContextMenu: (stackId: string) => void;
  onOpenAdd: () => void;
  onOpenQuickSwitcher: () => void;
  onOpenFileVault: () => void;
  onOpenSync: () => void;
  onOpenSettings: () => void;
  onToggleDnd: () => void;
}

function formatPartitionLabel(partition: string): string | null {
  if (partition.startsWith('persist:group-')) {
    return `Shared: ${partition.replace('persist:group-', '')}`;
  }
  return null;
}

function getBadgeTextColor(hex: string | undefined): string {
  const clean = (hex || '').replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return '#ffffff';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? '#0b0f17' : '#ffffff';
}

export const Sidebar: React.FC<Props> = ({
  workspaces,
  activeWorkspaceId,
  services,
  stacks,
  activeServiceId,
  lastActiveByStack,
  runtimeMap,
  collapsed,
  dndEnabled,
  syncConnected,
  updateAvailable = false,
  onToggleCollapse,
  onSelectWorkspace,
  onSelectService,
  onSelectStack,
  onReorderSidebarEntries,
  onServiceContextMenu,
  onStackContextMenu,
  onOpenAdd,
  onOpenQuickSwitcher,
  onOpenFileVault,
  onOpenSync,
  onOpenSettings,
  onToggleDnd,
}) => {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const visibleServices = services
    .filter((s) => activeWorkspaceId === 'all' || s.workspaceIds.includes(activeWorkspaceId))
    .sort((a, b) => a.order - b.order);

  const sidebarEntries = buildSidebarEntries(visibleServices, stacks);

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
          {collapsed ? <PanelLeftOpenIcon size={17} /> : <PanelLeftCloseIcon size={17} />}
        </button>
      </div>

      <div className="workspace-strip">
        {[...workspaces]
          .sort((a, b) => a.order - b.order)
          .map((ws) => (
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
        {sidebarEntries.map((entry, idx) => {
          const shortcutHint = idx < 9 ? ` (Ctrl+${idx + 1})` : '';
          const isDragOver = dragOverId === entry.id && draggingId !== entry.id;

          if (entry.kind === 'stack') {
            const { stack, members } = entry;
            const activeMember =
              members.find((m) => m.id === activeServiceId) ||
              members.find((m) => m.id === lastActiveByStack[stack.id]) ||
              members[0];
            const isActive = members.some((m) => m.id === activeServiceId);
            const totalUnread = members.reduce((sum, m) => sum + (runtimeMap[m.id]?.unreadCount || 0), 0);
            const anyUnreadDot = members.some((m) => Boolean(runtimeMap[m.id]?.hasUnreadDot));
            const stackPillText =
              isActive && activeMember?.badgeTag
                ? activeMember.badgeTag
                : stack.badgeTag
                  ? stack.badgeTag
                  : String(members.length);
            const stackPillColor =
              isActive && activeMember?.badgeTag ? activeMember.accentColor || stack.accentColor : stack.accentColor;
            const stackTagHint = stack.badgeTag ? ` [${stack.badgeTag}]` : '';

            return (
              <button
                key={entry.id}
                draggable
                onDragStart={(e) => {
                  setDraggingId(entry.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', entry.id);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverId !== entry.id) setDragOverId(entry.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === entry.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const fromId = draggingId || e.dataTransfer.getData('text/plain');
                  setDraggingId(null);
                  setDragOverId(null);
                  if (fromId && fromId !== entry.id) {
                    onReorderSidebarEntries(fromId, entry.id);
                  }
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDragOverId(null);
                }}
                className={`service-item stack-entry ${isActive ? 'active' : ''} ${draggingId === entry.id ? 'dragging' : ''} ${isDragOver ? 'drag-over' : ''}`}
                onClick={() => onSelectStack(stack.id, members)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onStackContextMenu(stack.id);
                }}
                title={`${stack.name}${stackTagHint} (${members.length} isolated accounts${shortcutHint}) — Click to open tabs, right-click for Stack options`}
              >
                <span className="service-icon-wrap stack-icon-wrap">
                  <ServiceIcon
                    iconKey={stack.iconKey}
                    accentColor={stack.accentColor}
                    name={stack.name}
                    size={collapsed ? 28 : 22}
                  />
                  <span
                    className="service-tag-badge"
                    style={{
                      backgroundColor: stackPillColor,
                      color: getBadgeTextColor(stackPillColor),
                    }}
                  >
                    {stackPillText}
                  </span>
                </span>
                <span className="service-label">
                  {stack.name}
                  <span className="service-meta-tag">
                    {members.length} {members.length === 1 ? 'account' : 'accounts'}
                    {isActive && activeMember ? ` · ${activeMember.name}` : ''}
                  </span>
                </span>
                {totalUnread > 0 ? (
                  <span className="unread-badge">{totalUnread > 99 ? '99+' : totalUnread}</span>
                ) : anyUnreadDot ? (
                  <span className="unread-dot" />
                ) : null}
              </button>
            );
          }

          const svc = entry.service;
          const rt = runtimeMap[svc.id];
          const isActive = activeServiceId === svc.id;
          const groupLabel = formatPartitionLabel(svc.sessionPartition);
          const tagHint = svc.badgeTag ? ` [${svc.badgeTag}]` : '';

          return (
            <button
              key={entry.id}
              draggable
              onDragStart={(e) => {
                setDraggingId(entry.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', entry.id);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverId !== entry.id) setDragOverId(entry.id);
              }}
              onDragLeave={() => {
                if (dragOverId === entry.id) setDragOverId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const fromId = draggingId || e.dataTransfer.getData('text/plain');
                setDraggingId(null);
                setDragOverId(null);
                if (fromId && fromId !== entry.id) {
                  onReorderSidebarEntries(fromId, entry.id);
                }
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
              className={`service-item ${isActive ? 'active' : ''} ${draggingId === entry.id ? 'dragging' : ''} ${isDragOver ? 'drag-over' : ''}`}
              onClick={() => onSelectService(svc.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                onServiceContextMenu(svc.id);
              }}
              title={`${svc.name}${tagHint}${shortcutHint}${groupLabel ? ` · ${groupLabel}` : ' · Isolated'} — Right-click for Admin & options, drag to reorder`}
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
                {svc.badgeTag ? (
                  <span
                    className="service-tag-badge"
                    style={{
                      backgroundColor: svc.accentColor || '#38BDF8',
                      color: getBadgeTextColor(svc.accentColor || '#38BDF8'),
                    }}
                  >
                    {svc.badgeTag}
                  </span>
                ) : (
                  !collapsed && rt?.loaded && <span className="loaded-dot" title="Running in background" />
                )}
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
        <button className="sidebar-action primary" onClick={onOpenAdd} title="Add App or Website">
          <PlusIcon size={18} />
          <span>Add App / Site</span>
        </button>
        <button className="sidebar-action" onClick={onOpenQuickSwitcher} title="Quick Switcher (Ctrl+K)">
          <SearchIcon size={17} />
          <span>Quick Switch</span>
        </button>
        <button
          className={`sidebar-action ${syncConnected ? 'synced' : ''}`}
          onClick={onOpenSync}
          title={syncConnected ? 'Server Sync Connected — click to manage' : 'Connect to Tabby Server Sync'}
        >
          {syncConnected ? <CloudCheckIcon size={18} /> : <CloudIcon size={18} />}
          <span>{syncConnected ? 'Server Synced' : 'Server Sync'}</span>
        </button>
        <button className="sidebar-action" onClick={onOpenFileVault} title="Shared File Vault">
          <FolderIcon size={17} />
          <span>File Vault</span>
        </button>
        <button
          className={`sidebar-action ${dndEnabled ? 'primary' : ''}`}
          onClick={onToggleDnd}
          title={dndEnabled ? 'Do Not Disturb is ON — click to resume alerts' : 'Toggle Do Not Disturb'}
        >
          {dndEnabled ? <BellOffIcon size={17} /> : <BellIcon size={17} />}
          <span>{dndEnabled ? 'DND Active' : 'Notifications'}</span>
        </button>
        <button
          className={`sidebar-action ${updateAvailable ? 'has-update' : ''}`}
          onClick={onOpenSettings}
          title={updateAvailable ? 'Settings — Update Available!' : 'Settings (Ctrl+,)'}
        >
          <span className="sidebar-icon-badge-wrap">
            <SettingsIcon size={17} />
            {updateAvailable && <span className="update-dot" />}
          </span>
          <span>{updateAvailable ? 'Update Ready' : 'Settings'}</span>
        </button>
      </div>
    </aside>
  );
};
