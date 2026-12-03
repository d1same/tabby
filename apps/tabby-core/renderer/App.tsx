import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppUpdateStatus,
  ServerSyncStatus,
  ServiceInstance,
  ServiceRuntimeStatus,
  TabbyWorkspaceState,
} from '@tabby/shared';
import './types';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { AddServiceModal } from './components/AddServiceModal';
import { QuickSwitcher } from './components/QuickSwitcher';
import { FileVaultModal } from './components/FileVaultModal';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';

const DEFAULT_SYNC_STATUS: ServerSyncStatus = {
  connected: false,
  serverUrl: '',
  username: null,
  lastSyncedAt: null,
  syncing: false,
  lastError: null,
};

const DEFAULT_UPDATE_STATUS: AppUpdateStatus = {
  currentVersion: '1.3.1',
  latestVersion: null,
  status: 'idle',
  progress: 0,
  releaseUrl: null,
  error: null,
  isPortable: false,
  isDocker: false,
};

export const App: React.FC = () => {
  const [state, setState] = useState<TabbyWorkspaceState | null>(null);
  const [runtimeMap, setRuntimeMap] = useState<Record<string, ServiceRuntimeStatus>>({});
  const [syncStatus, setSyncStatus] = useState<ServerSyncStatus>(DEFAULT_SYNC_STATUS);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus>(DEFAULT_UPDATE_STATUS);
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingService, setEditingService] = useState<ServiceInstance | null>(null);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);
  const [showFileVault, setShowFileVault] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [showFindBar, setShowFindBar] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [downloadBanner, setDownloadBanner] = useState<{ fileName: string; absPath?: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef<TabbyWorkspaceState | null>(null);
  const toastedUpdateVersionRef = useRef<string | null>(null);
  stateRef.current = state;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 3600);
  }, []);

  const hasOverlayOpen =
    showAddModal || Boolean(editingService) || showQuickSwitcher || showFileVault || settingsTab !== null;

  // Apply Dark / Light theme attribute to document root
  useEffect(() => {
    document.documentElement.dataset.theme = state?.theme === 'light' ? 'light' : 'dark';
  }, [state?.theme]);

  const syncBounds = useCallback(() => {
    const el = stageRef.current;
    if (!el || !window.tabbyAPI) return;
    const rect = el.getBoundingClientRect();
    window.tabbyAPI.setContentBounds({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      visible: !hasOverlayOpen && Boolean(state?.activeServiceId),
    });
  }, [hasOverlayOpen, state?.activeServiceId]);

  const closeFindBar = useCallback(() => {
    setShowFindBar(false);
    setFindQuery('');
    window.tabbyAPI?.stopFindInPage().catch(() => {});
  }, []);

  const handleSelectService = useCallback(async (serviceId: string) => {
    setShowFindBar(false);
    setFindQuery('');
    setState((prev) => (prev ? { ...prev, activeServiceId: serviceId } : prev));
    await window.tabbyAPI.activateService(serviceId);
  }, []);

  const switchServiceByShortcut = useCallback(
    (action: string) => {
      const current = stateRef.current;
      if (!current) return;
      const visible = current.services
        .filter((s) => current.activeWorkspaceId === 'all' || s.workspaceIds.includes(current.activeWorkspaceId))
        .sort((a, b) => a.order - b.order);
      if (visible.length === 0) return;

      if (action.startsWith('switch-index:')) {
        const idx = Number(action.slice('switch-index:'.length));
        if (visible[idx]) {
          void handleSelectService(visible[idx].id);
        }
        return;
      }
      const currIdx = visible.findIndex((s) => s.id === current.activeServiceId);
      if (action === 'switch-next') {
        const next = visible[(currIdx + 1) % visible.length];
        if (next) void handleSelectService(next.id);
      } else if (action === 'switch-prev') {
        const prev = visible[(currIdx - 1 + visible.length) % visible.length];
        if (prev) void handleSelectService(prev.id);
      }
    },
    [handleSelectService]
  );

  useEffect(() => {
    if (!window.tabbyAPI) return;
    window.tabbyAPI.getState().then((loaded) => setState(loaded));
    window.tabbyAPI.syncGetStatus().then((st) => setSyncStatus(st)).catch(() => {});
    window.tabbyAPI.updateGetStatus().then((st) => setUpdateStatus(st)).catch(() => {});
    window.tabbyAPI.getRuntimeStatuses().then((list) => {
      const map: Record<string, ServiceRuntimeStatus> = {};
      for (const item of list) map[item.serviceId] = item;
      setRuntimeMap(map);
    });

    const offRuntime = window.tabbyAPI.onRuntimeUpdate((status) => {
      setRuntimeMap((prev) => ({ ...prev, [status.serviceId]: status }));
    });

    const offDownload = window.tabbyAPI.onDownloadComplete((info) => {
      const entry = { fileName: info.fileName, absPath: info.absPath };
      setDownloadBanner(entry);
      setTimeout(() => {
        setDownloadBanner((curr) => (curr === entry ? null : curr));
      }, 7000);
    });

    const offShortcut = window.tabbyAPI.onShortcut((shortcut) => {
      if (shortcut === 'quick-switcher') {
        setShowQuickSwitcher((open) => !open);
      } else if (shortcut === 'open-settings') {
        setSettingsTab((curr) => (curr ? null : 'general'));
      } else if (shortcut === 'find-in-page') {
        setShowFindBar(true);
        setTimeout(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        }, 30);
      } else if (shortcut === 'toggle-topbar') {
        setState((prev) => {
          if (!prev) return prev;
          const next = { ...prev, showTopBar: !prev.showTopBar };
          window.tabbyAPI.saveState(next);
          return next;
        });
      } else if (shortcut.startsWith('switch-')) {
        switchServiceByShortcut(shortcut);
      }
    });

    const offEdit = window.tabbyAPI.onOpenEditService((serviceId) => {
      setState((prev) => {
        if (!prev) return prev;
        const found = prev.services.find((s) => s.id === serviceId) ?? null;
        if (found) setEditingService(found);
        return prev;
      });
    });

    const offStateUpdated = window.tabbyAPI.onStateUpdated((nextState) => {
      setState(nextState);
    });

    const offSyncStatus = window.tabbyAPI.onSyncStatus((nextSync) => {
      setSyncStatus(nextSync);
    });

    const offUpdateStatus = window.tabbyAPI.onUpdateStatus((nextUpdate) => {
      setUpdateStatus(nextUpdate);
      if (
        nextUpdate.status === 'available' &&
        nextUpdate.latestVersion &&
        toastedUpdateVersionRef.current !== nextUpdate.latestVersion
      ) {
        toastedUpdateVersionRef.current = nextUpdate.latestVersion;
        showToast(`Tabby v${nextUpdate.latestVersion} is available — open Settings to update`);
      }
    });

    const offFocusService = window.tabbyAPI.onFocusService((serviceId) => {
      setShowAddModal(false);
      setEditingService(null);
      setShowQuickSwitcher(false);
      setShowFileVault(false);
      setSettingsTab(null);
      setShowFindBar(false);
      setFindQuery('');
      setState((prev) => {
        if (!prev) return prev;
        const svc = prev.services.find((s) => s.id === serviceId);
        if (!svc) return prev;
        const isVisibleInWorkspace =
          prev.activeWorkspaceId === 'all' || svc.workspaceIds.includes(prev.activeWorkspaceId);
        return {
          ...prev,
          activeServiceId: serviceId,
          activeWorkspaceId: isVisibleInWorkspace ? prev.activeWorkspaceId : 'all',
        };
      });
    });

    return () => {
      offRuntime();
      offDownload();
      offShortcut();
      offEdit();
      offStateUpdated();
      offSyncStatus();
      offUpdateStatus();
      offFocusService();
    };
  }, [showToast, switchServiceByShortcut]);

  useEffect(() => {
    syncBounds();
    const el = stageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => syncBounds());
    observer.observe(el);
    window.addEventListener('resize', syncBounds);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', syncBounds);
    };
  }, [syncBounds, state?.sidebarCollapsed, state?.showTopBar, showFindBar, downloadBanner]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.shiftKey && key === 'k') {
        e.preventDefault();
        setShowQuickSwitcher((open) => !open);
      } else if (mod && !e.shiftKey && key === ',') {
        e.preventDefault();
        setSettingsTab((curr) => (curr ? null : 'general'));
      } else if (mod && !e.shiftKey && key === 'f') {
        e.preventDefault();
        setShowFindBar(true);
        setTimeout(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        }, 30);
      } else if (key === 'escape' && showFindBar) {
        e.preventDefault();
        closeFindBar();
      } else if (mod && e.shiftKey && key === 'b') {
        e.preventDefault();
        setState((prev) => {
          if (!prev) return prev;
          const next = { ...prev, showTopBar: !prev.showTopBar };
          window.tabbyAPI.saveState(next);
          return next;
        });
      } else if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(key)) {
        e.preventDefault();
        switchServiceByShortcut(`switch-index:${Number(key) - 1}`);
      } else if (mod && !e.altKey && key === 'tab') {
        e.preventDefault();
        switchServiceByShortcut(e.shiftKey ? 'switch-prev' : 'switch-next');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [switchServiceByShortcut, showFindBar, closeFindBar]);

  if (!state) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ color: 'var(--text-secondary)' }}>Loading Tabby Workspace…</p>
      </div>
    );
  }

  const activeService = state.services.find((s) => s.id === state.activeServiceId) ?? null;

  const persistState = async (next: TabbyWorkspaceState) => {
    setState(next);
    await window.tabbyAPI.saveState(next);
  };

  const handleReorderServices = async (fromId: string, toId: string) => {
    const ordered = [...state.services].sort((a, b) => a.order - b.order);
    const fromIdx = ordered.findIndex((s) => s.id === fromId);
    const toIdx = ordered.findIndex((s) => s.id === toId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const [moved] = ordered.splice(fromIdx, 1);
    ordered.splice(toIdx, 0, moved);
    const reindexed = ordered.map((svc, i) => ({ ...svc, order: i }));
    await persistState({ ...state, services: reindexed });
  };

  const handleSaveService = async (svc: ServiceInstance) => {
    const updatedState = await window.tabbyAPI.updateService(svc);
    setState(updatedState);
    setShowAddModal(false);
    setEditingService(null);
    await window.tabbyAPI.activateService(svc.id);
    showToast(`Saved ${svc.name}`);
  };

  const handleDeleteService = async (serviceId: string) => {
    const updatedState = await window.tabbyAPI.removeService(serviceId);
    setState(updatedState);
    setEditingService(null);
    showToast('App removed');
  };

  const handleServiceAction = async (action: string, payload?: unknown) => {
    if (!activeService) return;
    const res = await window.tabbyAPI.serviceAction(activeService.id, action, payload);
    if (res.state) setState(res.state);
    if (action === 'hibernate') showToast(`${activeService.name} put to sleep — click to wake`);
  };

  return (
    <div className="app-shell">
      <Sidebar
        workspaces={state.workspaces}
        activeWorkspaceId={state.activeWorkspaceId}
        services={state.services}
        activeServiceId={state.activeServiceId}
        runtimeMap={runtimeMap}
        collapsed={state.sidebarCollapsed}
        dndEnabled={state.dndEnabled}
        syncConnected={syncStatus.connected}
        updateAvailable={updateStatus.status === 'available'}
        onToggleCollapse={() => persistState({ ...state, sidebarCollapsed: !state.sidebarCollapsed })}
        onSelectWorkspace={(wsId) => persistState({ ...state, activeWorkspaceId: wsId })}
        onSelectService={handleSelectService}
        onReorderServices={handleReorderServices}
        onServiceContextMenu={(serviceId) => {
          window.tabbyAPI.openServiceContextMenu(serviceId);
        }}
        onOpenAdd={() => setShowAddModal(true)}
        onOpenQuickSwitcher={() => setShowQuickSwitcher(true)}
        onOpenFileVault={() => setShowFileVault(true)}
        onOpenSync={() => setSettingsTab('sync')}
        onOpenSettings={() => setSettingsTab('general')}
        onToggleDnd={() => {
          const next = !state.dndEnabled;
          persistState({ ...state, dndEnabled: next });
          showToast(next ? 'Do Not Disturb enabled' : 'Notifications enabled');
        }}
      />

      <div className="main-column">
        {state.showTopBar && (
          <TopBar
            service={activeService}
            runtime={activeService ? runtimeMap[activeService.id] : undefined}
            onAction={handleServiceAction}
            onEditService={() => activeService && setEditingService(activeService)}
            onOpenVault={() => setShowFileVault(true)}
          />
        )}

        {showFindBar && (
          <div className="utility-strip">
            <div className="find-bar-group">
              <input
                ref={findInputRef}
                className="find-bar-input"
                value={findQuery}
                placeholder={`Find in ${activeService?.name || 'page'}…`}
                onChange={(e) => {
                  const val = e.target.value;
                  setFindQuery(val);
                  if (val.trim()) {
                    void window.tabbyAPI.findInPage(val, true);
                  } else {
                    void window.tabbyAPI.stopFindInPage();
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && findQuery.trim()) {
                    e.preventDefault();
                    void window.tabbyAPI.findInPage(findQuery, !e.shiftKey);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    closeFindBar();
                  }
                }}
              />
              <button
                className="utility-mini-btn"
                onClick={() => findQuery.trim() && void window.tabbyAPI.findInPage(findQuery, false)}
                title="Previous match (Shift+Enter)"
              >
                ↑ Prev
              </button>
              <button
                className="utility-mini-btn"
                onClick={() => findQuery.trim() && void window.tabbyAPI.findInPage(findQuery, true)}
                title="Next match (Enter)"
              >
                ↓ Next
              </button>
            </div>
            <button className="utility-mini-btn" onClick={closeFindBar} title="Close Find (Esc)">
              Done
            </button>
          </div>
        )}

        {downloadBanner && (
          <div className="utility-strip">
            <span className="download-strip-text">Saved “{downloadBanner.fileName}” to Downloads</span>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              {downloadBanner.absPath && (
                <button
                  className="utility-mini-btn accent"
                  onClick={() => {
                    if (downloadBanner.absPath) void window.tabbyAPI.revealDownload(downloadBanner.absPath);
                    setDownloadBanner(null);
                  }}
                >
                  Show in Folder
                </button>
              )}
              <button className="utility-mini-btn" onClick={() => setDownloadBanner(null)}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        <div ref={stageRef} className="content-stage">
          {!activeService && (
            <div className="empty-stage">
              <h2>Welcome to Tabby</h2>
              <p>
                Sign in once to WhatsApp, Telegram, Android SMS, Discord, Gmail, Calendar, X, Home Assistant, or any favorite website — and keep your apps &amp; icons synced effortlessly.
              </p>
              <button className="btn btn-primary" onClick={() => setShowAddModal(true)}>
                + Add Your First App
              </button>
            </div>
          )}
        </div>
      </div>

      {(showAddModal || editingService) && (
        <AddServiceModal
          workspaces={state.workspaces}
          editingService={editingService}
          onClose={() => {
            setShowAddModal(false);
            setEditingService(null);
          }}
          onSave={handleSaveService}
          onDelete={handleDeleteService}
        />
      )}

      {showQuickSwitcher && (
        <QuickSwitcher
          services={state.services}
          onSelectService={handleSelectService}
          onOpenAdd={() => setShowAddModal(true)}
          onOpenVault={() => setShowFileVault(true)}
          onOpenSettings={() => setSettingsTab('general')}
          onClose={() => setShowQuickSwitcher(false)}
        />
      )}

      {showFileVault && <FileVaultModal onClose={() => setShowFileVault(false)} onToast={showToast} />}

      {settingsTab !== null && (
        <SettingsModal
          initialTab={settingsTab}
          state={state}
          syncStatus={syncStatus}
          updateStatus={updateStatus}
          onClose={() => setSettingsTab(null)}
          onUpdateState={persistState}
          onSyncStateReplaced={(next) => setState(next)}
          onSyncStatusUpdated={(st) => setSyncStatus(st)}
          onUpdateStatusChanged={(st) => setUpdateStatus(st)}
          onToast={showToast}
        />
      )}

      {toast && <div className="toast-banner">{toast}</div>}
    </div>
  );
};
