import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppUpdateStatus,
  CompanionViewStatus,
  ServerSyncStatus,
  ServiceInstance,
  ServiceRuntimeStatus,
  ServiceStack,
  TabbyWorkspaceState,
} from '@tabby/shared';
import './types';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { StackTabBar } from './components/StackTabBar';
import { AddServiceModal } from './components/AddServiceModal';
import { QuickSwitcher } from './components/QuickSwitcher';
import { FileVaultModal } from './components/FileVaultModal';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { buildSidebarEntries, resolveStackMeta } from './stackUtils';

const DEFAULT_SYNC_STATUS: ServerSyncStatus = {
  connected: false,
  serverUrl: '',
  username: null,
  lastSyncedAt: null,
  syncing: false,
  lastError: null,
};

const DEFAULT_UPDATE_STATUS: AppUpdateStatus = {
  currentVersion: '1.4.0',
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
  const [companionMap, setCompanionMap] = useState<Record<string, CompanionViewStatus>>({});
  const [lastActiveByStack, setLastActiveByStack] = useState<Record<string, string>>({});
  const [syncStatus, setSyncStatus] = useState<ServerSyncStatus>(DEFAULT_SYNC_STATUS);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus>(DEFAULT_UPDATE_STATUS);
  const [showAddModal, setShowAddModal] = useState(false);
  const [addToStackId, setAddToStackId] = useState<string | null>(null);
  const [editingService, setEditingService] = useState<ServiceInstance | null>(null);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);
  const [showFileVault, setShowFileVault] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [showFindBar, setShowFindBar] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatch, setFindMatch] = useState<{ activeMatchOrdinal: number; matches: number } | null>(null);
  const [downloadBanner, setDownloadBanner] = useState<{ fileName: string; absPath?: string } | null>(null);
  const [otpBanner, setOtpBanner] = useState<{
    code: string;
    serviceId: string;
    accountLabel: string;
    preview: string;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef<TabbyWorkspaceState | null>(null);
  const lastActiveByStackRef = useRef<Record<string, string>>({});
  const companionMapRef = useRef<Record<string, CompanionViewStatus>>({});
  const showFindBarRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const otpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastedUpdateVersionRef = useRef<string | null>(null);
  stateRef.current = state;
  lastActiveByStackRef.current = lastActiveByStack;
  companionMapRef.current = companionMap;
  showFindBarRef.current = showFindBar;

  const showToast = useCallback((msg: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(msg);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (downloadTimerRef.current) clearTimeout(downloadTimerRef.current);
      if (otpTimerRef.current) clearTimeout(otpTimerRef.current);
    };
  }, []);

  const hasOverlayOpen =
    showAddModal || Boolean(editingService) || showQuickSwitcher || showFileVault || settingsTab !== null;

  // Apply Dark / Light theme attribute to document root
  useEffect(() => {
    document.documentElement.dataset.theme = state?.theme === 'light' ? 'light' : 'dark';
  }, [state?.theme]);

  const activeService = useMemo(
    () => state?.services.find((s) => s.id === state.activeServiceId) ?? null,
    [state?.services, state?.activeServiceId]
  );
  const activeCompanion = activeService ? companionMap[activeService.id] : undefined;
  const activeStack = useMemo(() => {
    if (!state || !activeService?.stackId) return null;
    return resolveStackMeta(activeService.stackId, state.stacks);
  }, [state, activeService?.stackId]);

  const activeStackMembers = useMemo(() => {
    if (!state || !activeStack) return [];
    const allInStack = state.services
      .filter((s) => s.stackId === activeStack.id)
      .sort((a, b) => a.order - b.order);
    if (state.activeWorkspaceId === 'all') return allInStack;
    const wsFiltered = allInStack.filter((s) => s.workspaceIds.includes(state.activeWorkspaceId));
    if (wsFiltered.length > 0 && (!activeService || wsFiltered.some((s) => s.id === activeService.id))) {
      return wsFiltered;
    }
    return allInStack;
  }, [state, activeStack, activeService]);

  const hasStackBar = Boolean(activeStack || (activeCompanion?.active && activeCompanion?.open));

  useEffect(() => {
    if (activeService?.stackId) {
      setLastActiveByStack((prev) =>
        prev[activeService.stackId!] === activeService.id
          ? prev
          : { ...prev, [activeService.stackId!]: activeService.id }
      );
    }
  }, [activeService?.id, activeService?.stackId]);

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
    setFindMatch(null);
    window.tabbyAPI?.stopFindInPage().catch(() => {});
  }, []);

  const patchState = useCallback(
    async (patch: Partial<TabbyWorkspaceState>) => {
      const prev = stateRef.current;
      if (prev) setState({ ...prev, ...patch });
      try {
        const res = await window.tabbyAPI.patchState(patch);
        if (res?.state) setState(res.state);
      } catch (err) {
        if (prev) setState(prev);
        showToast(err instanceof Error ? err.message : 'Could not save settings');
      }
    },
    [showToast]
  );

  const toggleTopBar = useCallback(() => {
    const current = stateRef.current;
    if (!current) return;
    void patchState({ showTopBar: !current.showTopBar });
  }, [patchState]);

  const handleSelectService = useCallback(async (serviceId: string) => {
    if (showFindBarRef.current) {
      window.tabbyAPI?.stopFindInPage().catch(() => {});
    }
    setShowFindBar(false);
    setFindQuery('');
    setFindMatch(null);
    const current = stateRef.current;
    const targetSvc = current?.services.find((s) => s.id === serviceId);
    if (targetSvc?.stackId) {
      setLastActiveByStack((prev) => ({ ...prev, [targetSvc.stackId!]: targetSvc.id }));
    }
    if (current?.activeServiceId === serviceId && companionMapRef.current[serviceId]?.active) {
      await window.tabbyAPI.showCompanionInbox(serviceId);
      return;
    }
    setState((prev) => (prev ? { ...prev, activeServiceId: serviceId } : prev));
    await window.tabbyAPI.activateService(serviceId);
  }, []);

  const handleSelectStack = useCallback(
    async (stackId: string, members: ServiceInstance[]) => {
      if (members.length === 0) return;
      const current = stateRef.current;
      const activeMember = members.find((m) => m.id === current?.activeServiceId);
      if (activeMember) {
        if (companionMapRef.current[activeMember.id]?.active) {
          await window.tabbyAPI.showCompanionInbox(activeMember.id);
        }
        return;
      }
      const rememberedId = lastActiveByStackRef.current[stackId];
      const target = members.find((m) => m.id === rememberedId) ?? members[0];
      if (target) {
        await handleSelectService(target.id);
      }
    },
    [handleSelectService]
  );

  const switchServiceByShortcut = useCallback(
    (action: string) => {
      const current = stateRef.current;
      if (!current) return;
      const visible = current.services
        .filter((s) => current.activeWorkspaceId === 'all' || s.workspaceIds.includes(current.activeWorkspaceId))
        .sort((a, b) => a.order - b.order);
      if (visible.length === 0) return;

      if (action.startsWith('switch-stack-index:')) {
        const idx = Number(action.slice('switch-stack-index:'.length));
        const activeSvc = current.services.find((s) => s.id === current.activeServiceId);
        if (!activeSvc?.stackId) return;
        const allInStack = current.services
          .filter((s) => s.stackId === activeSvc.stackId)
          .sort((a, b) => a.order - b.order);
        const wsFiltered =
          current.activeWorkspaceId === 'all'
            ? allInStack
            : allInStack.filter((s) => s.workspaceIds.includes(current.activeWorkspaceId));
        const members = wsFiltered.some((s) => s.id === activeSvc.id) ? wsFiltered : allInStack;
        if (members[idx]) {
          void handleSelectService(members[idx].id);
        }
        return;
      }

      if (action.startsWith('switch-index:')) {
        const idx = Number(action.slice('switch-index:'.length));
        const entries = buildSidebarEntries(visible, current.stacks);
        const entry = entries[idx];
        if (!entry) return;
        if (entry.kind === 'stack') {
          void handleSelectStack(entry.stack.id, entry.members);
        } else {
          void handleSelectService(entry.service.id);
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
    [handleSelectService, handleSelectStack]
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
    window.tabbyAPI
      .getCompanionStatuses()
      .then((list) => {
        const map: Record<string, CompanionViewStatus> = {};
        for (const item of list) map[item.serviceId] = item;
        setCompanionMap(map);
      })
      .catch(() => {});

    const offRuntime = window.tabbyAPI.onRuntimeUpdate((status) => {
      setRuntimeMap((prev) => ({ ...prev, [status.serviceId]: status }));
    });

    const offCompanion = window.tabbyAPI.onCompanionUpdate((status) => {
      setCompanionMap((prev) => ({ ...prev, [status.serviceId]: status }));
    });

    const offAddToStack = window.tabbyAPI.onOpenAddToStack((stackId) => {
      setEditingService(null);
      setAddToStackId(stackId);
      setShowAddModal(true);
    });

    const offOpenSettingsTab = window.tabbyAPI.onOpenSettingsTab((tab) => {
      if (tab === 'sync' || tab === 'shortcuts' || tab === 'general') {
        setSettingsTab(tab);
      } else {
        setSettingsTab('general');
      }
    });

    const offFindResult = window.tabbyAPI.onFindResult((result) => {
      setFindMatch(result);
    });

    const offDownload = window.tabbyAPI.onDownloadComplete((info) => {
      if (downloadTimerRef.current) clearTimeout(downloadTimerRef.current);
      const entry = { fileName: info.fileName, absPath: info.absPath };
      setDownloadBanner(entry);
      downloadTimerRef.current = setTimeout(() => {
        downloadTimerRef.current = null;
        setDownloadBanner(null);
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
        toggleTopBar();
      } else if (shortcut.startsWith('switch-')) {
        switchServiceByShortcut(shortcut);
      }
    });

    const offEdit = window.tabbyAPI.onOpenEditService((serviceId) => {
      const current = stateRef.current;
      if (!current) return;
      const found = current.services.find((s) => s.id === serviceId) ?? null;
      if (found) setEditingService(found);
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
      if (showFindBarRef.current) {
        window.tabbyAPI?.stopFindInPage().catch(() => {});
      }
      setShowAddModal(false);
      setAddToStackId(null);
      setEditingService(null);
      setShowQuickSwitcher(false);
      setShowFileVault(false);
      setSettingsTab(null);
      setShowFindBar(false);
      setFindQuery('');
      setFindMatch(null);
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

    const offOtpDetected = window.tabbyAPI.onOtpDetected((info) => {
      if (otpTimerRef.current) clearTimeout(otpTimerRef.current);
      setOtpBanner(info);
      otpTimerRef.current = setTimeout(() => {
        otpTimerRef.current = null;
        setOtpBanner(null);
      }, 45_000);
    });

    return () => {
      offRuntime();
      offCompanion();
      offAddToStack();
      offOpenSettingsTab();
      offFindResult();
      offDownload();
      offShortcut();
      offEdit();
      offStateUpdated();
      offSyncStatus();
      offUpdateStatus();
      offFocusService();
      offOtpDetected();
    };
  }, [showToast, switchServiceByShortcut, toggleTopBar]);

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
  }, [syncBounds, state?.sidebarCollapsed, state?.showTopBar, hasStackBar, showFindBar, downloadBanner, otpBanner, toast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (key === 'escape') {
        if (showQuickSwitcher) {
          e.preventDefault();
          setShowQuickSwitcher(false);
        } else if (showAddModal || editingService) {
          e.preventDefault();
          setShowAddModal(false);
          setAddToStackId(null);
          setEditingService(null);
        } else if (showFileVault) {
          e.preventDefault();
          setShowFileVault(false);
        } else if (settingsTab !== null) {
          e.preventDefault();
          setSettingsTab(null);
        } else if (showFindBar) {
          e.preventDefault();
          closeFindBar();
        }
        return;
      }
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
      } else if (mod && e.shiftKey && key === 'b') {
        e.preventDefault();
        toggleTopBar();
      } else if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(key)) {
        e.preventDefault();
        switchServiceByShortcut(`switch-index:${Number(key) - 1}`);
      } else if (e.altKey && !mod && !e.shiftKey && /^[1-9]$/.test(key)) {
        e.preventDefault();
        switchServiceByShortcut(`switch-stack-index:${Number(key) - 1}`);
      } else if (mod && !e.altKey && key === 'tab') {
        e.preventDefault();
        switchServiceByShortcut(e.shiftKey ? 'switch-prev' : 'switch-next');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    switchServiceByShortcut,
    showFindBar,
    closeFindBar,
    toggleTopBar,
    showQuickSwitcher,
    showAddModal,
    editingService,
    showFileVault,
    settingsTab,
  ]);

  if (!state) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ color: 'var(--text-secondary)' }}>Loading Tabby Workspace…</p>
      </div>
    );
  }

  const persistState = async (next: TabbyWorkspaceState) => {
    const prev = stateRef.current;
    setState(next);
    try {
      await window.tabbyAPI.saveState(next);
    } catch (err) {
      if (prev) setState(prev);
      showToast(err instanceof Error ? err.message : 'Could not save settings');
    }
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

  const handleReorderSidebarEntries = async (fromEntryId: string, toEntryId: string) => {
    const entries = buildSidebarEntries(state.services, state.stacks);
    const fromIdx = entries.findIndex((e) => e.id === fromEntryId);
    const toIdx = entries.findIndex((e) => e.id === toEntryId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const [moved] = entries.splice(fromIdx, 1);
    entries.splice(toIdx, 0, moved);
    const flattened: ServiceInstance[] = [];
    for (const entry of entries) {
      if (entry.kind === 'stack') {
        flattened.push(...entry.members);
      } else {
        flattened.push(entry.service);
      }
    }
    const reindexed = flattened.map((svc, i) => ({ ...svc, order: i }));
    await persistState({ ...state, services: reindexed });
  };

  const handleSaveService = async (svc: ServiceInstance, newStack?: ServiceStack) => {
    const updatedState = await window.tabbyAPI.updateService(newStack ? { service: svc, newStack } : svc);
    setState(updatedState);
    setShowAddModal(false);
    setAddToStackId(null);
    setEditingService(null);
    if (svc.stackId) {
      setLastActiveByStack((prev) => ({ ...prev, [svc.stackId!]: svc.id }));
    }
    await window.tabbyAPI.activateService(svc.id);
    showToast(`Saved ${svc.name}`);
  };

  const handleDeleteService = async (serviceId: string) => {
    try {
      const updatedState = await window.tabbyAPI.removeService(serviceId);
      setState(updatedState);
      setEditingService(null);
      showToast('App removed');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to remove app');
    }
  };

  const handleServiceAction = async (action: string, payload?: unknown) => {
    if (!activeService) return;
    try {
      const res = await window.tabbyAPI.serviceAction(activeService.id, action, payload);
      if (res.state) setState(res.state);
      if (action === 'hibernate') showToast(`${activeService.name} put to sleep — click to wake`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Action failed');
    }
  };

  return (
    <div className="app-shell">
      <Sidebar
        workspaces={state.workspaces}
        activeWorkspaceId={state.activeWorkspaceId}
        services={state.services}
        stacks={state.stacks}
        activeServiceId={state.activeServiceId}
        lastActiveByStack={lastActiveByStack}
        runtimeMap={runtimeMap}
        collapsed={state.sidebarCollapsed}
        dndEnabled={state.dndEnabled}
        syncConnected={syncStatus.connected}
        updateAvailable={updateStatus.status === 'available'}
        onToggleCollapse={() => void patchState({ sidebarCollapsed: !state.sidebarCollapsed })}
        onSelectWorkspace={(wsId) => void patchState({ activeWorkspaceId: wsId })}
        onSelectService={handleSelectService}
        onSelectStack={handleSelectStack}
        onReorderSidebarEntries={handleReorderSidebarEntries}
        onServiceContextMenu={(serviceId) => {
          void window.tabbyAPI.openServiceContextMenu(serviceId);
        }}
        onStackContextMenu={(stackId) => {
          void window.tabbyAPI.openStackContextMenu(stackId);
        }}
        onOpenAdd={() => {
          setAddToStackId(null);
          setShowAddModal(true);
        }}
        onOpenQuickSwitcher={() => setShowQuickSwitcher(true)}
        onOpenFileVault={() => setShowFileVault(true)}
        onOpenSync={() => setSettingsTab('sync')}
        onOpenSettings={() => setSettingsTab('general')}
        onToggleDnd={() => {
          const next = !state.dndEnabled;
          void patchState({ dndEnabled: next });
          showToast(next ? 'Do Not Disturb enabled' : 'Notifications enabled');
        }}
      />

      <div className="main-column">
        {state.showTopBar && (
          <TopBar
            service={activeService}
            runtime={activeService ? runtimeMap[activeService.id] : undefined}
            companion={activeCompanion}
            partitionPeerCount={
              activeService
                ? state.services.filter((s) => s.sessionPartition === activeService.sessionPartition).length
                : 1
            }
            onAction={handleServiceAction}
            onEditService={() => activeService && setEditingService(activeService)}
            onOpenVault={() => setShowFileVault(true)}
          />
        )}

        <StackTabBar
          stack={activeStack}
          members={activeStackMembers}
          activeService={activeService}
          runtimeMap={runtimeMap}
          companion={activeCompanion}
          onSelectService={handleSelectService}
          onReorderServices={handleReorderServices}
          onServiceContextMenu={(serviceId) => {
            void window.tabbyAPI.openServiceContextMenu(serviceId);
          }}
          onAddToStack={(stackId) => {
            setEditingService(null);
            setAddToStackId(stackId);
            setShowAddModal(true);
          }}
          onOpenCompanion={(serviceId, url, kind) => {
            void window.tabbyAPI.openCompanion({ serviceId, url, kind });
          }}
          onShowInbox={(serviceId) => {
            void window.tabbyAPI.showCompanionInbox(serviceId);
          }}
          onCloseCompanion={(serviceId) => {
            void window.tabbyAPI.closeCompanion(serviceId);
          }}
          onPopoutCompanion={(serviceId) => {
            void window.tabbyAPI.popoutCompanion(serviceId);
          }}
          onOpenCompanionMenu={(serviceId) => {
            void window.tabbyAPI.openCompanionMenu(serviceId);
          }}
        />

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
                    void window.tabbyAPI.findInPage(val, true, false);
                  } else {
                    setFindMatch(null);
                    void window.tabbyAPI.stopFindInPage();
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && findQuery.trim()) {
                    e.preventDefault();
                    void window.tabbyAPI.findInPage(findQuery, !e.shiftKey, true);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    closeFindBar();
                  }
                }}
              />
              {findQuery.trim() && findMatch && (
                <span className="find-match-count">
                  {findMatch.matches > 0 ? `${findMatch.activeMatchOrdinal} / ${findMatch.matches}` : '0 / 0'}
                </span>
              )}
              <button
                className="utility-mini-btn"
                onClick={() => findQuery.trim() && void window.tabbyAPI.findInPage(findQuery, false, true)}
                title="Previous match (Shift+Enter)"
              >
                ↑ Prev
              </button>
              <button
                className="utility-mini-btn"
                onClick={() => findQuery.trim() && void window.tabbyAPI.findInPage(findQuery, true, true)}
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

        {otpBanner && !hasOverlayOpen && (
          <div className="utility-strip toast-strip" role="status" aria-live="polite">
            <span className="download-strip-text">
              2FA Code <strong style={{ fontFamily: 'var(--font-mono)', letterSpacing: '0.06em' }}>{otpBanner.code}</strong> copied from{' '}
              <strong>{otpBanner.accountLabel}</strong>
              {otpBanner.preview ? ` — ${otpBanner.preview}` : ''}
            </span>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button
                className="utility-mini-btn accent"
                onClick={() => {
                  void window.tabbyAPI.copyText(otpBanner.code);
                  showToast(`Copied code ${otpBanner.code} to clipboard`);
                }}
              >
                Copy {otpBanner.code}
              </button>
              {otpBanner.serviceId && (
                <button
                  className="utility-mini-btn"
                  onClick={() => {
                    handleSelectService(otpBanner.serviceId);
                    setOtpBanner(null);
                  }}
                >
                  Open
                </button>
              )}
              <button className="utility-mini-btn" onClick={() => setOtpBanner(null)}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {toast && !hasOverlayOpen && (
          <div className="utility-strip toast-strip" role="status" aria-live="polite">
            <span className="download-strip-text">{toast}</span>
            <button className="utility-mini-btn" onClick={() => setToast(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div ref={stageRef} className="content-stage">
          {!activeService && (
            <div className="empty-stage">
              <h2>Welcome to Tabby</h2>
              <p>
                Sign in once to WhatsApp, Telegram, Android SMS, Discord, Gmail, Calendar, X, Home Assistant, or any favorite website — and keep your apps &amp; icons synced effortlessly.
              </p>
              <button
                className="btn btn-primary"
                onClick={() => {
                  setAddToStackId(null);
                  setShowAddModal(true);
                }}
              >
                + Add Your First App
              </button>
            </div>
          )}
        </div>
      </div>

      {(showAddModal || editingService) && (
        <AddServiceModal
          key={editingService?.id ?? addToStackId ?? 'add'}
          workspaces={state.workspaces}
          services={state.services}
          stacks={state.stacks}
          defaultStackId={addToStackId}
          editingService={editingService}
          onClose={() => {
            setShowAddModal(false);
            setAddToStackId(null);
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
          onOpenAdd={() => {
            setAddToStackId(null);
            setShowAddModal(true);
          }}
          onOpenVault={() => setShowFileVault(true)}
          onOpenSettings={() => setSettingsTab('general')}
          onClose={() => setShowQuickSwitcher(false)}
        />
      )}

      {showFileVault && <FileVaultModal onClose={() => setShowFileVault(false)} onToast={showToast} />}

      {settingsTab !== null && (
        <SettingsModal
          key={settingsTab}
          initialTab={settingsTab}
          state={state}
          syncStatus={syncStatus}
          updateStatus={updateStatus}
          onClose={() => setSettingsTab(null)}
          onUpdateState={persistState}
          onPatchState={patchState}
          onSyncStateReplaced={(next) => setState(next)}
          onSyncStatusUpdated={(st) => setSyncStatus(st)}
          onUpdateStatusChanged={(st) => setUpdateStatus(st)}
          onToast={showToast}
        />
      )}

      {toast && hasOverlayOpen && (
        <div className="toast-banner" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
};
