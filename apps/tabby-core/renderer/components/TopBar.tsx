import React, { useEffect, useRef, useState } from 'react';
import type { CompanionViewStatus, ServiceInstance, ServiceRuntimeStatus } from '@tabby/shared';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  HomeIcon,
  MoonIcon,
  RefreshIcon,
  SettingsIcon,
  VolumeIcon,
  VolumeOffIcon,
} from './UiIcons';

interface Props {
  service: ServiceInstance | null;
  runtime?: ServiceRuntimeStatus;
  companion?: CompanionViewStatus;
  partitionPeerCount?: number;
  onAction: (action: string, payload?: unknown) => void;
  onEditService: () => void;
  onOpenVault: () => void;
}

function detectSuiteKind(service: ServiceInstance): 'm365' | 'm365-admin' | 'google' | 'google-admin' | null {
  try {
    const host = new URL(service.url).hostname.toLowerCase();
    if (
      host === 'admin.cloud.microsoft' ||
      host === 'admin.microsoft.com' ||
      host === 'admin.exchange.microsoft.com' ||
      host === 'entra.microsoft.com' ||
      host === 'security.microsoft.com' ||
      host === 'purview.microsoft.com' ||
      host === 'intune.microsoft.com' ||
      service.presetId === 'microsoft-365-admin'
    ) {
      return 'm365-admin';
    }
    if (
      host === 'office.com' ||
      host.endsWith('.office.com') ||
      host === 'office365.com' ||
      host.endsWith('.office365.com') ||
      host === 'microsoft365.com' ||
      host.endsWith('.microsoft365.com') ||
      host === 'cloud.microsoft' ||
      host.endsWith('.cloud.microsoft') ||
      host === 'teams.microsoft.com' ||
      host === 'outlook.live.com' ||
      service.presetId === 'microsoft-365'
    ) {
      return 'm365';
    }
    if (host === 'admin.google.com' || service.presetId === 'google-admin') {
      return 'google-admin';
    }
    if (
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

export const TopBar: React.FC<Props> = ({
  service,
  runtime,
  companion,
  partitionPeerCount = 1,
  onAction,
  onEditService,
  onOpenVault,
}) => {
  const activeUrl = companion?.active && companion?.open && companion.url ? companion.url : runtime?.currentUrl || service?.url || '';
  const [urlValue, setUrlValue] = useState(activeUrl);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastServiceIdRef = useRef<string | undefined>(service?.id);

  useEffect(() => {
    const switchedService = lastServiceIdRef.current !== service?.id;
    lastServiceIdRef.current = service?.id;
    // Never clobber an address the user is actively editing unless they switched tabs
    if (!switchedService && inputRef.current && document.activeElement === inputRef.current) {
      return;
    }
    setUrlValue(activeUrl);
  }, [service?.id, activeUrl]);

  if (!service) {
    return (
      <header className="topbar">
        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          Select an app or add a favorite site to begin
        </span>
      </header>
    );
  }

  const isSharedPartition = partitionPeerCount > 1 || service.sessionPartition.startsWith('persist:group-');
  const sessionLabel = service.sessionPartition.startsWith('persist:group-')
    ? `Shared: ${service.sessionPartition.replace('persist:group-', '')}`
    : isSharedPartition
      ? `Shared (${partitionPeerCount} apps)`
      : 'Isolated Session';
  const suiteKind = detectSuiteKind(service);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlValue.trim();
    if (!trimmed) return;
    inputRef.current?.blur();
    onAction('navigate', trimmed);
  };

  return (
    <header className="topbar">
      <div className="nav-group">
        <button
          className="icon-btn"
          disabled={companion?.active ? !companion.canGoBack : !runtime?.canGoBack}
          onClick={() => onAction('back')}
          title="Back"
        >
          <ArrowLeftIcon size={16} />
        </button>
        <button
          className="icon-btn"
          disabled={companion?.active ? !companion.canGoForward : !runtime?.canGoForward}
          onClick={() => onAction('forward')}
          title="Forward"
        >
          <ArrowRightIcon size={16} />
        </button>
        <button className="icon-btn" onClick={() => onAction('reload')} title="Reload">
          <RefreshIcon size={15} className={(companion?.active ? companion.loading : runtime?.loading) ? 'spin' : undefined} />
        </button>
        <button className="icon-btn" onClick={() => onAction('home')} title="Return to app home URL">
          <HomeIcon size={15} />
        </button>
      </div>

      <form className="url-bar-form" onSubmit={handleSubmit}>
        <input
          ref={inputRef}
          className="url-input"
          value={urlValue}
          onChange={(e) => setUrlValue(e.target.value)}
          onBlur={() => setUrlValue(activeUrl)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setUrlValue(activeUrl);
              inputRef.current?.blur();
            }
          }}
          aria-label="Current URL"
        />
        <span className="session-pill" title="Services in the same shared group stay logged in together">
          {service.badgeTag ? `${service.badgeTag} · ${sessionLabel}` : sessionLabel}
        </span>
      </form>

      <div className="topbar-right">
        {(suiteKind === 'm365' || suiteKind === 'm365-admin') && (
          <>
            {suiteKind === 'm365' ? (
              <button
                className="topbar-chip suite-chip"
                onClick={() => onAction('open-companion', 'https://admin.cloud.microsoft/')}
                title={`Open Microsoft 365 Admin Center in ${service.name}'s isolated session`}
              >
                M365 Admin
              </button>
            ) : (
              <button
                className="topbar-chip suite-chip"
                onClick={() => onAction('open-companion', 'https://outlook.office.com/mail/')}
                title={`Open Outlook Webmail in ${service.name}'s isolated session`}
              >
                Mail
              </button>
            )}
            <button
              className="topbar-chip suite-chip"
              onClick={() => onAction('open-companion', 'https://admin.exchange.microsoft.com/')}
              title={`Open Exchange Admin Center in ${service.name}'s isolated session`}
            >
              Exchange
            </button>
            <button
              className="topbar-chip suite-chip"
              onClick={() => onAction('open-companion', 'https://entra.microsoft.com/')}
              title={`Open Microsoft Entra ID in ${service.name}'s isolated session`}
            >
              Entra
            </button>
          </>
        )}
        {(suiteKind === 'google' || suiteKind === 'google-admin') && (
          <>
            {suiteKind === 'google' ? (
              <button
                className="topbar-chip suite-chip"
                onClick={() => onAction('open-companion', 'https://admin.google.com/')}
                title={`Open Google Admin Console in ${service.name}'s isolated session`}
              >
                Google Admin
              </button>
            ) : (
              <button
                className="topbar-chip suite-chip"
                onClick={() => onAction('open-companion', 'https://mail.google.com/')}
                title={`Open Gmail in ${service.name}'s isolated session`}
              >
                Gmail
              </button>
            )}
            <button
              className="topbar-chip suite-chip"
              onClick={() => onAction('open-companion', 'https://drive.google.com/')}
              title={`Open Google Drive in ${service.name}'s isolated session`}
            >
              Drive
            </button>
          </>
        )}
        <button
          className="icon-btn"
          onClick={() => onAction('zoom', Number(((service.zoomFactor || 1) - 0.1).toFixed(2)))}
          title="Zoom out"
        >
          −
        </button>
        <button
          className="icon-btn"
          onClick={() => onAction('zoom', Number(((service.zoomFactor || 1) + 0.1).toFixed(2)))}
          title="Zoom in"
        >
          +
        </button>
        <button
          className={`icon-btn ${service.muted ? 'active' : ''}`}
          onClick={() => onAction('toggle-mute')}
          title={service.muted ? 'Unmute app audio' : 'Mute app audio'}
        >
          {service.muted ? <VolumeOffIcon size={16} /> : <VolumeIcon size={16} />}
        </button>
        <button className="topbar-chip" onClick={onEditService} title="Edit app URL, icon, workspace, or session">
          Edit App
        </button>
        <button className="topbar-chip" onClick={onOpenVault} title="Shared Files & Expiring Links">
          Files
        </button>
        <button
          className="icon-btn"
          onClick={() => onAction('devtools')}
          title="Open DevTools inspector for this app"
        >
          <SettingsIcon size={15} />
        </button>
        <button
          className="icon-btn"
          onClick={() => onAction('hibernate')}
          title="Sleep tab to free memory (keeps login cookies)"
        >
          <MoonIcon size={15} />
        </button>
      </div>
    </header>
  );
};
