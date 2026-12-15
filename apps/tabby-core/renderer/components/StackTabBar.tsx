import React, { useRef, useState } from 'react';
import type {
  CompanionViewStatus,
  ServiceInstance,
  ServiceRuntimeStatus,
  ServiceStack,
} from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';
import { CloseIcon, ExternalLinkIcon, PlusIcon } from './UiIcons';

interface Props {
  stack: ServiceStack | null;
  members: ServiceInstance[];
  activeService: ServiceInstance | null;
  runtimeMap: Record<string, ServiceRuntimeStatus>;
  companion?: CompanionViewStatus;
  onSelectService: (serviceId: string) => void;
  onReorderServices: (fromServiceId: string, toServiceId: string) => void;
  onServiceContextMenu: (serviceId: string) => void;
  onAddToStack: (stackId: string) => void;
  onOpenCompanion: (serviceId: string, url: string, kind?: string) => void;
  onShowInbox: (serviceId: string) => void;
  onCloseCompanion: (serviceId: string) => void;
  onPopoutCompanion: (serviceId: string) => void;
  onOpenCompanionMenu: (serviceId: string) => void;
}

function detectSuiteForBar(service: ServiceInstance): 'm365' | 'google' | null {
  try {
    const host = new URL(service.url).hostname.toLowerCase();
    if (
      service.presetId === 'microsoft-365' ||
      service.presetId === 'microsoft-365-admin' ||
      host === 'office.com' ||
      host.endsWith('.office.com') ||
      host === 'office365.com' ||
      host.endsWith('.office365.com') ||
      host === 'microsoft365.com' ||
      host.endsWith('.microsoft365.com') ||
      host === 'cloud.microsoft' ||
      host.endsWith('.cloud.microsoft') ||
      host === 'sharepoint.com' ||
      host.endsWith('.sharepoint.com') ||
      host === 'teams.microsoft.com' ||
      host === 'outlook.live.com' ||
      host === 'admin.microsoft.com' ||
      host === 'admin.exchange.microsoft.com' ||
      host === 'entra.microsoft.com' ||
      host === 'security.microsoft.com' ||
      host === 'purview.microsoft.com' ||
      host === 'intune.microsoft.com'
    ) {
      return 'm365';
    }
    if (
      service.presetId === 'gmail' ||
      service.presetId === 'google-admin' ||
      host === 'google.com' ||
      host.endsWith('.google.com') ||
      service.sessionPartition === 'persist:group-google' ||
      service.sessionPartition.startsWith('persist:group-google-') ||
      service.sessionPartition.startsWith('persist:group-google_')
    ) {
      return 'google';
    }
    return null;
  } catch {
    return null;
  }
}

function getReadableInk(hex: string | undefined): string {
  const clean = (hex || '').replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return '#ffffff';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#0b0f17' : '#ffffff';
}

function formatCompanionLabel(kind: string): string {
  switch (kind) {
    case 'm365-admin':
      return 'M365 Admin';
    case 'exchange':
      return 'Exchange Admin';
    case 'entra':
      return 'Entra ID';
    case 'security':
      return 'Defender Security';
    case 'purview':
      return 'Purview';
    case 'intune':
      return 'Intune';
    case 'teams':
      return 'Teams';
    case 'm365-home':
      return 'M365 Apps';
    case 'google-admin':
      return 'Google Admin';
    case 'drive':
      return 'Google Drive';
    case 'calendar':
      return 'Calendar';
    default:
      return 'Admin View';
  }
}

export const StackTabBar: React.FC<Props> = ({
  stack,
  members,
  activeService,
  runtimeMap,
  companion,
  onSelectService,
  onReorderServices,
  onServiceContextMenu,
  onAddToStack,
  onOpenCompanion,
  onShowInbox,
  onCloseCompanion,
  onPopoutCompanion,
  onOpenCompanionMenu,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  if (!activeService) return null;

  const isCompanionActive = Boolean(companion?.active && companion?.open);
  const suiteKind = detectSuiteForBar(activeService);

  // Standalone (unstacked) service: only show slim companion return bar when viewing its in-view Admin/Companion
  if (!stack) {
    if (!isCompanionActive || !companion) return null;
    return (
      <div className="stack-tab-bar standalone-companion-bar">
        <div className="standalone-companion-left">
          <button
            className="companion-pill back-inbox"
            onClick={() => onShowInbox(activeService.id)}
            title={`Return to ${activeService.name} Inbox (keeps Admin open in background)`}
          >
            ← {activeService.name} Inbox
          </button>
          <span className="companion-active-crumb">
            <span className="companion-crumb-dot" style={{ background: activeService.accentColor || '#38BDF8' }} />
            <span>{formatCompanionLabel(companion.kind)}</span>
            {companion.loading && <span className="companion-loading-tag">Loading…</span>}
          </span>
        </div>

        <div className="stack-companion-controls">
          {suiteKind === 'm365' && (
            <>
              <button
                className={`companion-pill ${companion.kind === 'm365-admin' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://admin.cloud.microsoft/', 'm365-admin')}
              >
                M365 Admin
              </button>
              <button
                className={`companion-pill ${companion.kind === 'exchange' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://admin.exchange.microsoft.com/', 'exchange')}
              >
                Exchange
              </button>
              <button
                className={`companion-pill ${companion.kind === 'entra' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://entra.microsoft.com/', 'entra')}
              >
                Entra
              </button>
            </>
          )}
          {suiteKind === 'google' && (
            <>
              <button
                className={`companion-pill ${companion.kind === 'google-admin' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://admin.google.com/', 'google-admin')}
              >
                Google Admin
              </button>
              <button
                className={`companion-pill ${companion.kind === 'drive' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://drive.google.com/', 'drive')}
              >
                Drive
              </button>
            </>
          )}
          <button
            className="companion-icon-btn"
            onClick={() => onOpenCompanionMenu(activeService.id)}
            title="More Admin portals & actions"
          >
            ⋯
          </button>
          <button
            className="companion-icon-btn"
            onClick={() => onPopoutCompanion(activeService.id)}
            title="Pop out Admin to a separate window"
          >
            <ExternalLinkIcon size={13} />
          </button>
          <button
            className="companion-icon-btn"
            onClick={() => onCloseCompanion(activeService.id)}
            title="Close Admin view and return to Inbox"
          >
            <CloseIcon size={13} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="stack-tab-bar">
      <div
        ref={scrollRef}
        className="stack-tabs-scroll"
        onWheel={(e) => {
          if (scrollRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            scrollRef.current.scrollLeft += e.deltaY;
          }
        }}
      >
        {members.map((svc, idx) => {
          const rt = runtimeMap[svc.id];
          const isActive = svc.id === activeService.id;
          const isDragOver = dragOverId === svc.id && draggingId !== svc.id;
          const altHint = idx < 9 ? ` (Alt+${idx + 1})` : '';
          return (
            <button
              key={svc.id}
              type="button"
              draggable
              onDragStart={(e) => {
                setDraggingId(svc.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', svc.id);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverId !== svc.id) setDragOverId(svc.id);
              }}
              onDragLeave={() => {
                if (dragOverId === svc.id) setDragOverId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const fromId = draggingId || e.dataTransfer.getData('text/plain');
                setDraggingId(null);
                setDragOverId(null);
                if (fromId && fromId !== svc.id) {
                  onReorderServices(fromId, svc.id);
                }
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
              className={`stack-tab ${isActive ? 'active' : ''} ${draggingId === svc.id ? 'dragging' : ''} ${isDragOver ? 'drag-over' : ''}`}
              style={isActive ? ({ '--tab-accent': svc.accentColor || '#38BDF8' } as React.CSSProperties) : undefined}
              onClick={() => {
                if (isActive && isCompanionActive) {
                  onShowInbox(svc.id);
                } else {
                  onSelectService(svc.id);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                onServiceContextMenu(svc.id);
              }}
              title={`${svc.name}${altHint} — Isolated account · Right-click for Admin & settings, drag to reorder`}
            >
              <span className="stack-tab-icon">
                <ServiceIcon
                  iconKey={svc.iconKey}
                  accentColor={svc.accentColor}
                  customIconUrl={svc.customIconUrl}
                  faviconUrl={rt?.faviconUrl}
                  name={svc.name}
                  size={15}
                />
              </span>
              {svc.badgeTag && (
                <span
                  className="stack-tab-tag"
                  style={{
                    backgroundColor: svc.accentColor || '#38BDF8',
                    color: getReadableInk(svc.accentColor || '#38BDF8'),
                  }}
                >
                  {svc.badgeTag}
                </span>
              )}
              <span className="stack-tab-name">{svc.name}</span>
              {rt && rt.unreadCount > 0 ? (
                <span className="stack-tab-unread">{rt.unreadCount > 99 ? '99+' : rt.unreadCount}</span>
              ) : rt?.hasUnreadDot ? (
                <span className="stack-tab-dot" />
              ) : null}
            </button>
          );
        })}

        <button
          type="button"
          className="stack-add-btn"
          onClick={() => onAddToStack(stack.id)}
          title={`Add isolated account to ${stack.name}`}
          aria-label={`Add isolated account to ${stack.name}`}
        >
          <PlusIcon size={14} />
        </button>
      </div>

      {suiteKind && (
        <div className="stack-companion-controls">
          <div className="companion-divider" />
          <button
            type="button"
            className={`companion-pill ${!isCompanionActive ? 'active inbox' : ''}`}
            onClick={() => onShowInbox(activeService.id)}
            title={`View ${activeService.name} Inbox`}
          >
            Inbox
          </button>

          {suiteKind === 'm365' && (
            <>
              <button
                type="button"
                className={`companion-pill ${isCompanionActive && companion?.kind === 'm365-admin' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://admin.cloud.microsoft/', 'm365-admin')}
                title={`Open Microsoft 365 Admin Center inside ${activeService.name}'s isolated session`}
              >
                M365 Admin
              </button>
              <button
                type="button"
                className={`companion-pill ${isCompanionActive && companion?.kind === 'exchange' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://admin.exchange.microsoft.com/', 'exchange')}
                title={`Open Exchange Admin Center inside ${activeService.name}'s isolated session`}
              >
                Exchange
              </button>
              <button
                type="button"
                className={`companion-pill ${isCompanionActive && companion?.kind === 'entra' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://entra.microsoft.com/', 'entra')}
                title={`Open Microsoft Entra ID inside ${activeService.name}'s isolated session`}
              >
                Entra
              </button>
            </>
          )}

          {suiteKind === 'google' && (
            <>
              <button
                type="button"
                className={`companion-pill ${isCompanionActive && companion?.kind === 'google-admin' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://admin.google.com/', 'google-admin')}
                title={`Open Google Admin Console inside ${activeService.name}'s isolated session`}
              >
                Google Admin
              </button>
              <button
                type="button"
                className={`companion-pill ${isCompanionActive && companion?.kind === 'drive' ? 'active' : ''}`}
                onClick={() => onOpenCompanion(activeService.id, 'https://drive.google.com/', 'drive')}
                title={`Open Google Drive inside ${activeService.name}'s isolated session`}
              >
                Drive
              </button>
            </>
          )}

          {isCompanionActive &&
            companion &&
            !['m365-admin', 'exchange', 'entra', 'google-admin', 'drive'].includes(companion.kind) && (
              <span className="companion-pill active" title={companion.title || companion.url}>
                {formatCompanionLabel(companion.kind)}
              </span>
            )}

          <button
            type="button"
            className="companion-icon-btn"
            onClick={() => onOpenCompanionMenu(activeService.id)}
            title="More Admin portals (Security, Purview, Intune, Teams, Pop Out…)"
            aria-label="More Admin portals"
          >
            ⋯
          </button>

          {isCompanionActive && (
            <>
              <button
                type="button"
                className="companion-icon-btn"
                onClick={() => onPopoutCompanion(activeService.id)}
                title="Pop out Admin into a separate window"
                aria-label="Pop out Admin"
              >
                <ExternalLinkIcon size={13} />
              </button>
              <button
                type="button"
                className="companion-icon-btn"
                onClick={() => onCloseCompanion(activeService.id)}
                title="Close Admin view (free RAM) and return to Inbox"
                aria-label="Close Admin view"
              >
                <CloseIcon size={13} />
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
