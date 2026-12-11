import React, { useEffect, useRef, useState } from 'react';
import type { ServiceInstance, ServiceRuntimeStatus } from '@tabby/shared';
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
  onAction: (action: string, payload?: unknown) => void;
  onEditService: () => void;
  onOpenVault: () => void;
}

export const TopBar: React.FC<Props> = ({ service, runtime, onAction, onEditService, onOpenVault }) => {
  const [urlValue, setUrlValue] = useState(service?.url ?? '');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastServiceIdRef = useRef<string | undefined>(service?.id);

  useEffect(() => {
    const switchedService = lastServiceIdRef.current !== service?.id;
    lastServiceIdRef.current = service?.id;
    // Never clobber an address the user is actively editing unless they switched tabs
    if (!switchedService && inputRef.current && document.activeElement === inputRef.current) {
      return;
    }
    setUrlValue(runtime?.currentUrl || service?.url || '');
  }, [service?.id, service?.url, runtime?.currentUrl]);

  if (!service) {
    return (
      <header className="topbar">
        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          Select an app or add a favorite site to begin
        </span>
      </header>
    );
  }

  const sessionLabel = service.sessionPartition.startsWith('persist:group-')
    ? `Shared: ${service.sessionPartition.replace('persist:group-', '')}`
    : 'Isolated Session';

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
          disabled={!runtime?.canGoBack}
          onClick={() => onAction('back')}
          title="Back"
        >
          <ArrowLeftIcon size={16} />
        </button>
        <button
          className="icon-btn"
          disabled={!runtime?.canGoForward}
          onClick={() => onAction('forward')}
          title="Forward"
        >
          <ArrowRightIcon size={16} />
        </button>
        <button className="icon-btn" onClick={() => onAction('reload')} title="Reload">
          <RefreshIcon size={15} className={runtime?.loading ? 'spin' : undefined} />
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
          aria-label="Current URL"
        />
        <span className="session-pill" title="Services in the same shared group stay logged in together">
          {sessionLabel}
        </span>
      </form>

      <div className="topbar-right">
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
