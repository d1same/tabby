import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ServiceInstance, ServiceRuntimeStatus, TabbyWorkspaceState } from '@tabby/shared';
import './types';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { AddServiceModal } from './components/AddServiceModal';
import { QuickSwitcher } from './components/QuickSwitcher';
import { FileVaultModal } from './components/FileVaultModal';

export const App: React.FC = () => {
  const [state, setState] = useState<TabbyWorkspaceState | null>(null);
  const [runtimeMap, setRuntimeMap] = useState<Record<string, ServiceRuntimeStatus>>({});
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingService, setEditingService] = useState<ServiceInstance | null>(null);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);
  const [showFileVault, setShowFileVault] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 3600);
  }, []);

  const hasOverlayOpen = showAddModal || Boolean(editingService) || showQuickSwitcher || showFileVault;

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

  useEffect(() => {
    if (!window.tabbyAPI) return;
    window.tabbyAPI.getState().then((loaded) => setState(loaded));
    window.tabbyAPI.getRuntimeStatuses().then((list) => {
      const map: Record<string, ServiceRuntimeStatus> = {};
      for (const item of list) map[item.serviceId] = item;
      setRuntimeMap(map);
    });

    const offRuntime = window.tabbyAPI.onRuntimeUpdate((status) => {
      setRuntimeMap((prev) => ({ ...prev, [status.serviceId]: status }));
    });

    const offDownload = window.tabbyAPI.onDownloadComplete((info) => {
      showToast(`Saved "${info.fileName}" to Shared Files/Downloads`);
    });

    const offShortcut = window.tabbyAPI.onShortcut((shortcut) => {
      if (shortcut === 'quick-switcher') {
        setShowQuickSwitcher((open) => !open);
      } else if (shortcut === 'toggle-topbar') {
        setState((prev) => {
          if (!prev) return prev;
          const next = { ...prev, showTopBar: !prev.showTopBar };
          window.tabbyAPI.saveState(next);
          return next;
        });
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

    return () => {
      offRuntime();
      offDownload();
      offShortcut();
      offEdit();
      offStateUpdated();
    };
  }, [showToast]);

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
  }, [syncBounds, state?.sidebarCollapsed, state?.showTopBar]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.shiftKey && key === 'k') {
        e.preventDefault();
        setShowQuickSwitcher((open) => !open);
      } else if (mod && e.shiftKey && key === 'b') {
        e.preventDefault();
        setState((prev) => {
          if (!prev) return prev;
          const next = { ...prev, showTopBar: !prev.showTopBar };
          window.tabbyAPI.saveState(next);
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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

  const handleSelectService = async (serviceId: string) => {
    setState((prev) => (prev ? { ...prev, activeServiceId: serviceId } : prev));
    await window.tabbyAPI.activateService(serviceId);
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
        onToggleCollapse={() => persistState({ ...state, sidebarCollapsed: !state.sidebarCollapsed })}
        onSelectWorkspace={(wsId) => persistState({ ...state, activeWorkspaceId: wsId })}
        onSelectService={handleSelectService}
        onServiceContextMenu={(serviceId) => {
          window.tabbyAPI.openServiceContextMenu(serviceId);
        }}
        onOpenAdd={() => setShowAddModal(true)}
        onOpenQuickSwitcher={() => setShowQuickSwitcher(true)}
        onOpenFileVault={() => setShowFileVault(true)}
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

        <div ref={stageRef} className="content-stage">
          {!activeService && (
            <div className="empty-stage">
              <h2>Welcome to Tabby</h2>
              <p>
                Sign in once to WhatsApp, Telegram, Android SMS, Discord, Gmail, Calendar, X, Home Assistant, or any favorite website — and resume from Windows or any browser right where you left off.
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
          onClose={() => setShowQuickSwitcher(false)}
        />
      )}

      {showFileVault && <FileVaultModal onClose={() => setShowFileVault(false)} onToast={showToast} />}

      {toast && <div className="toast-banner">{toast}</div>}
    </div>
  );
};
