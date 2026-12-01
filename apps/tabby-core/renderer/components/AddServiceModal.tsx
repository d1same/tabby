import React, { useMemo, useState } from 'react';
import { SERVICE_CATALOG, type ServiceInstance, type ServicePreset, type Workspace } from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';

interface Props {
  workspaces: Workspace[];
  editingService: ServiceInstance | null;
  onClose: () => void;
  onSave: (service: ServiceInstance) => void;
  onDelete?: (serviceId: string) => void;
}

export const AddServiceModal: React.FC<Props> = ({
  workspaces,
  editingService,
  onClose,
  onSave,
  onDelete,
}) => {
  const [step, setStep] = useState<'catalog' | 'form'>(editingService ? 'form' : 'catalog');
  const [query, setQuery] = useState('');

  const [presetId, setPresetId] = useState(editingService?.presetId ?? 'custom');
  const [name, setName] = useState(editingService?.name ?? '');
  const [url, setUrl] = useState(editingService?.url ?? 'https://');
  const [accentColor, setAccentColor] = useState(editingService?.accentColor ?? '#F59E0B');
  const [iconKey, setIconKey] = useState(editingService?.iconKey ?? 'globe');
  const [category, setCategory] = useState<ServiceInstance['category']>(editingService?.category ?? 'custom');
  const [selectedWorkspaces, setSelectedWorkspaces] = useState<string[]>(
    editingService?.workspaceIds ?? ['all', 'home']
  );

  const initialSessionMode = editingService
    ? editingService.sessionPartition.startsWith('persist:group-')
      ? editingService.sessionPartition.replace('persist:group-', '')
      : 'isolated'
    : 'isolated';
  const [sessionMode, setSessionMode] = useState(initialSessionMode);

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SERVICE_CATALOG;
    return SERVICE_CATALOG.filter(
      (p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q) || p.category.includes(q)
    );
  }, [query]);

  const choosePreset = (preset: ServicePreset) => {
    setPresetId(preset.id);
    setName(preset.id === 'custom' ? '' : preset.name);
    setUrl(preset.url);
    setAccentColor(preset.accentColor);
    setIconKey(preset.iconKey);
    setCategory(preset.category);
    setSessionMode(preset.defaultSessionGroup ?? 'isolated');
    const ws =
      preset.category === 'messaging'
        ? ['all', 'chats']
        : preset.category === 'mail-calendar'
          ? ['all', 'mail']
          : preset.category === 'social'
            ? ['all', 'social']
            : ['all', 'home'];
    setSelectedWorkspaces(ws);
    setStep('form');
  };

  const toggleWorkspace = (wsId: string) => {
    if (wsId === 'all') return;
    setSelectedWorkspaces((prev) =>
      prev.includes(wsId) ? prev.filter((id) => id !== wsId) : [...prev, wsId]
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = url.trim();
    const normalizedUrl = /^https?:\/\//i.test(trimmedUrl) ? trimmedUrl : `https://${trimmedUrl}`;
    const id = editingService?.id ?? `svc-${presetId}-${Date.now().toString(36)}`;
    const sessionPartition =
      sessionMode === 'isolated' ? `persist:service-${id}` : `persist:group-${sessionMode}`;
    const urlChanged = editingService && editingService.url !== normalizedUrl;

    let fallbackName = 'Website';
    try {
      const host = new URL(normalizedUrl).hostname.replace(/^www\./i, '');
      const label = host.split('.')[0];
      if (label) fallbackName = label.charAt(0).toUpperCase() + label.slice(1);
    } catch {
      // keep default
    }

    const instance: ServiceInstance = {
      id,
      presetId,
      name: name.trim() || fallbackName,
      url: normalizedUrl,
      category,
      workspaceIds: Array.from(new Set(['all', ...selectedWorkspaces])),
      accentColor,
      iconKey,
      customIconUrl: urlChanged ? undefined : editingService?.customIconUrl,
      sessionPartition,
      muted: editingService?.muted ?? false,
      notificationsEnabled: editingService?.notificationsEnabled ?? true,
      pinned: true,
      zoomFactor: editingService?.zoomFactor ?? 1,
      order: editingService?.order ?? Date.now(),
      createdAt: editingService?.createdAt ?? new Date().toISOString(),
    };
    onSave(instance);
  };

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{editingService ? `Edit ${editingService.name}` : step === 'catalog' ? 'Add App or Favorite Site' : 'Configure App'}</h2>
          <button className="icon-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="modal-body">
          {step === 'catalog' ? (
            <>
              <input
                className="search-input"
                autoFocus
                placeholder="Search WhatsApp, Telegram, Discord, Home Assistant, Gmail, X, or Custom Website…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="catalog-grid">
                {filteredCatalog.map((preset) => (
                  <button key={preset.id} className="catalog-card" onClick={() => choosePreset(preset)}>
                    <span className="service-icon-wrap" style={{ marginTop: 2 }}>
                      <ServiceIcon iconKey={preset.iconKey} accentColor={preset.accentColor} size={18} />
                    </span>
                    <div>
                      <div className="catalog-card-name">{preset.name}</div>
                      <div className="catalog-card-desc">{preset.description}</div>
                    </div>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <form id="service-config-form" onSubmit={handleSubmit}>
              <div className="form-field">
                <label htmlFor="svc-name">Display Name</label>
                <input
                  id="svc-name"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Home Assistant, Work Gmail, My Blog"
                />
              </div>
              <div className="form-field">
                <label htmlFor="svc-url">Website URL</label>
                <input
                  id="svc-url"
                  required
                  value={url}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    setUrl(nextUrl);
                    if (!editingService && presetId === 'custom' && !name.trim()) {
                      try {
                        const parsed = new URL(/^https?:\/\//i.test(nextUrl.trim()) ? nextUrl.trim() : `https://${nextUrl.trim()}`);
                        const host = parsed.hostname.replace(/^www\./i, '');
                        if (host.includes('.')) {
                          const label = host.split('.')[0];
                          if (label) setName(label.charAt(0).toUpperCase() + label.slice(1));
                        }
                      } catch {
                        // wait until valid URL
                      }
                    }
                  }}
                  placeholder="https://ha.yourdomain.com or https://..."
                />
                <p className="form-hint">
                  Tabby automatically detects and saves the website&apos;s icon in the sidebar.
                </p>
              </div>
              <div className="form-field">
                <label htmlFor="svc-session">Login Session Profile</label>
                <select id="svc-session" value={sessionMode} onChange={(e) => setSessionMode(e.target.value)}>
                  <option value="google">Shared: Google (Gmail, Calendar, Android SMS, YouTube, Gemini)</option>
                  <option value="personal">Shared: Personal (share cookies across personal sites)</option>
                  <option value="work">Shared: Work (keep work accounts grouped together)</option>
                  <option value="isolated">Isolated Account (separate cookies — ideal for 2nd account)</option>
                </select>
                <p className="form-hint">
                  Apps in the same Shared profile automatically reuse your sign-in so you only log in once.
                </p>
              </div>
              <div className="form-field">
                <label>Workspaces</label>
                <div className="checkbox-row">
                  {workspaces
                    .filter((w) => w.id !== 'all')
                    .map((ws) => (
                      <label key={ws.id} className="ws-check">
                        <input
                          type="checkbox"
                          checked={selectedWorkspaces.includes(ws.id)}
                          onChange={() => toggleWorkspace(ws.id)}
                        />
                        {ws.name}
                      </label>
                    ))}
                </div>
              </div>
            </form>
          )}
        </div>

        <div className="modal-foot">
          <div>
            {editingService && onDelete ? (
              <button className="btn btn-danger" onClick={() => onDelete(editingService.id)}>
                Remove App
              </button>
            ) : step === 'form' ? (
              <button className="btn btn-secondary" onClick={() => setStep('catalog')}>
                ← Back to Catalog
              </button>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            {step === 'form' && (
              <button type="submit" form="service-config-form" className="btn btn-primary">
                {editingService ? 'Save Changes' : 'Add to Tabby'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
