import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SERVICE_CATALOG, type ServiceCategory, type ServiceInstance, type ServicePreset, type Workspace } from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';
import { CloseIcon, GlobeIcon, PlusIcon, RefreshIcon } from './UiIcons';

interface Props {
  workspaces: Workspace[];
  editingService: ServiceInstance | null;
  onClose: () => void;
  onSave: (service: ServiceInstance) => Promise<void> | void;
  onDelete?: (serviceId: string) => void;
}

const KNOWN_SESSION_GROUPS = new Set(['google', 'microsoft', 'proton', 'personal', 'work', 'isolated']);

const CATEGORY_TABS: Array<{ id: 'all' | ServiceCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'messaging', label: 'Chats' },
  { id: 'mail-calendar', label: 'Mail' },
  { id: 'ai', label: 'AI' },
  { id: 'home-tools', label: 'Home & Tools' },
  { id: 'media', label: 'Media' },
  { id: 'social', label: 'Social' },
];

const ACCENT_SWATCHES = ['#F59E0B', '#38BDF8', '#22C55E', '#A855F7', '#EF4444', '#EC4899', '#14B8A6', '#6366F1'];

function guessNameFromUrl(rawUrl: string): string {
  try {
    const normalized = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
    const host = new URL(normalized).hostname.replace(/^www\./i, '');
    if (!host) return '';
    const label = host.split('.')[0];
    if (!label) return '';
    return label.charAt(0).toUpperCase() + label.slice(1);
  } catch {
    return '';
  }
}

function isValidHttpUrlInput(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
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
  const [activeCat, setActiveCat] = useState<'all' | ServiceCategory>('all');
  const [quickUrl, setQuickUrl] = useState('');

  const [presetId, setPresetId] = useState(editingService?.presetId ?? 'custom');
  const [name, setName] = useState(editingService?.name ?? '');
  const [url, setUrl] = useState(editingService?.url ?? 'https://');
  const [accentColor, setAccentColor] = useState(editingService?.accentColor ?? '#F59E0B');
  const [iconKey, setIconKey] = useState(editingService?.iconKey ?? 'globe');
  const [customIconUrl, setCustomIconUrl] = useState<string | undefined>(editingService?.customIconUrl);
  const [fetchingIcon, setFetchingIcon] = useState(false);
  const [iconHint, setIconHint] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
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

  const previewSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const lastFetchedUrlRef = useRef<string>('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
    };
  }, []);

  const fetchPreviewIcon = async (targetUrl: string, allowBrandUpgrade = true) => {
    const trimmed = targetUrl.trim();
    if (!trimmed || trimmed === 'https://' || trimmed === 'http://') return;
    lastFetchedUrlRef.current = trimmed;
    const seq = ++previewSeqRef.current;
    setFetchingIcon(true);
    setIconHint('Fetching website icon…');
    try {
      const res = await window.tabbyAPI.previewSiteIcon({
        url: trimmed,
        partition: editingService?.sessionPartition,
      });
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      if (allowBrandUpgrade && res.brandIconKey) {
        setIconKey(res.brandIconKey);
        setCustomIconUrl(undefined);
        setIconHint('Matched crisp built-in brand icon');
      } else if (res.iconDataUrl) {
        setIconKey('globe');
        setCustomIconUrl(res.iconDataUrl);
        setIconHint('Website icon loaded');
      } else {
        setIconHint('No favicon found yet — will also check when the page opens');
      }
    } catch {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setIconHint('Could not reach site yet — will retry when opened');
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setFetchingIcon(false);
      }
    }
  };

  // Auto-preview website favicon as user types/pastes a custom URL
  useEffect(() => {
    if (step !== 'form') return;
    if (presetId !== 'custom' && iconKey !== 'globe') return;
    const trimmed = url.trim();
    if (!trimmed || trimmed === 'https://' || trimmed === 'http://') return;
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (normalized === lastFetchedUrlRef.current) return;
    try {
      const u = new URL(normalized);
      if (!u.hostname || (!u.hostname.includes('.') && u.hostname !== 'localhost')) return;
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      void fetchPreviewIcon(normalized, true);
    }, 550);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, step]);

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    return SERVICE_CATALOG.filter((p) => {
      if (p.id === 'custom') return false; // Featured in the Quick Add Custom Website bar at the top!
      if (activeCat !== 'all' && p.category !== activeCat) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.category.includes(q)
      );
    });
  }, [query, activeCat]);

  const choosePreset = (preset: ServicePreset) => {
    setFormError(null);
    lastFetchedUrlRef.current = '';
    setPresetId(preset.id);
    setName(preset.id === 'custom' ? '' : preset.name);
    setUrl(preset.url);
    setAccentColor(preset.accentColor);
    setIconKey(preset.iconKey);
    setCustomIconUrl(undefined);
    setIconHint(null);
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

  const handleQuickAddWebsite = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const raw = quickUrl.trim();
    const normalized = raw ? (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) : 'https://';
    setPresetId('custom');
    setName(raw ? guessNameFromUrl(normalized) : '');
    setUrl(normalized);
    setAccentColor('#F59E0B');
    setIconKey('globe');
    setCustomIconUrl(undefined);
    setIconHint(null);
    setCategory('custom');
    setSessionMode('isolated');
    setSelectedWorkspaces(['all', 'home']);
    setStep('form');
    if (raw) {
      void fetchPreviewIcon(normalized, true);
    }
  };

  const toggleWorkspace = (wsId: string) => {
    if (wsId === 'all') return;
    setSelectedWorkspaces((prev) =>
      prev.includes(wsId) ? prev.filter((id) => id !== wsId) : [...prev, wsId]
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedUrl = url.trim();
    if (!trimmedUrl || trimmedUrl === 'https://' || trimmedUrl === 'http://') {
      setFormError('Please enter a valid website URL (e.g. https://example.com).');
      return;
    }
    const normalizedUrl = /^https?:\/\//i.test(trimmedUrl) ? trimmedUrl : `https://${trimmedUrl}`;
    if (!isValidHttpUrlInput(normalizedUrl)) {
      setFormError('URL must be a valid http:// or https:// web address.');
      return;
    }
    const id = editingService?.id ?? `svc-${presetId}-${Date.now().toString(36)}`;
    const sessionPartition =
      sessionMode === 'isolated' ? `persist:service-${id}` : `persist:group-${sessionMode}`;
    const fallbackName = guessNameFromUrl(normalizedUrl) || 'Website';

    const instance: ServiceInstance = {
      id,
      presetId,
      name: name.trim() || fallbackName,
      url: normalizedUrl,
      category,
      workspaceIds: Array.from(new Set(['all', ...selectedWorkspaces])),
      accentColor,
      iconKey,
      customIconUrl,
      sessionPartition,
      muted: editingService?.muted ?? false,
      notificationsEnabled: editingService?.notificationsEnabled ?? true,
      pinned: true,
      zoomFactor: editingService?.zoomFactor ?? 1,
      order: editingService?.order ?? Date.now(),
      createdAt: editingService?.createdAt ?? new Date().toISOString(),
    };
    setSaving(true);
    try {
      await onSave(instance);
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : 'Failed to save app');
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>
            {editingService
              ? `Edit ${editingService.name}`
              : step === 'catalog'
                ? 'Add App or Website'
                : 'Configure App'}
          </h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="modal-body">
          {step === 'catalog' ? (
            <>
              <form className="quick-url-banner" onSubmit={handleQuickAddWebsite}>
                <div className="quick-url-icon">
                  <GlobeIcon size={18} />
                </div>
                <input
                  className="quick-url-input"
                  value={quickUrl}
                  onChange={(e) => setQuickUrl(e.target.value)}
                  placeholder="Paste any website URL (e.g. notion.so, unraid.local, plex.tv) — auto-grabs its icon…"
                />
                <button type="submit" className="btn btn-primary" style={{ whiteSpace: 'nowrap' }}>
                  <PlusIcon size={15} />
                  <span>Add Site</span>
                </button>
              </form>

              <div className="catalog-toolbar">
                <input
                  className="search-input"
                  style={{ marginBottom: 0, flex: 1 }}
                  autoFocus
                  placeholder="Filter popular apps (WhatsApp, Discord, Unraid, Notion, Netflix…)"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              <div className="category-pills">
                {CATEGORY_TABS.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    className={`ws-pill ${activeCat === cat.id ? 'active' : ''}`}
                    onClick={() => setActiveCat(cat.id)}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>

              <div className="catalog-grid">
                {filteredCatalog.map((preset) => (
                  <button key={preset.id} className="catalog-card" onClick={() => choosePreset(preset)}>
                    <span className="service-icon-wrap" style={{ marginTop: 1 }}>
                      <ServiceIcon iconKey={preset.iconKey} accentColor={preset.accentColor} size={26} />
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div className="catalog-card-name">{preset.name}</div>
                      <div className="catalog-card-desc">{preset.description}</div>
                    </div>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <form id="service-config-form" onSubmit={handleSubmit}>
              {formError && <div className="inline-error">{formError}</div>}

              <div className="icon-preview-card">
                <div className="icon-preview-box">
                  <ServiceIcon
                    iconKey={iconKey}
                    accentColor={accentColor}
                    customIconUrl={customIconUrl}
                    name={name || guessNameFromUrl(url)}
                    size={36}
                  />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 650 }}>
                    {name.trim() || guessNameFromUrl(url) || 'Website Icon'}
                  </div>
                  <div className="form-hint" style={{ marginTop: 2 }}>
                    {iconHint || 'Automatically picks up the site favicon — or click Fetch Icon anytime.'}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                    {ACCENT_SWATCHES.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        className={`color-swatch ${accentColor === swatch ? 'active' : ''}`}
                        style={{ background: swatch }}
                        onClick={() => setAccentColor(swatch)}
                        title={`Accent color ${swatch}`}
                      />
                    ))}
                  </div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={fetchingIcon}
                    onClick={() => void fetchPreviewIcon(url, false)}
                  >
                    <RefreshIcon size={14} />
                    <span>{fetchingIcon ? 'Fetching…' : 'Fetch Icon'}</span>
                  </button>
                  {customIconUrl && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: 11.5, padding: '5px 10px' }}
                      onClick={() => {
                        setCustomIconUrl(undefined);
                        setIconHint('Using letter badge / built-in icon');
                      }}
                    >
                      Clear Icon
                    </button>
                  )}
                </div>
              </div>

              <div className="form-grid-2">
                <div className="form-field">
                  <label htmlFor="svc-name">Display Name</label>
                  <input
                    id="svc-name"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g., Home Assistant, Work Gmail, Unraid"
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
                      if (formError) setFormError(null);
                      if (!editingService && presetId === 'custom' && !name.trim()) {
                        const guessed = guessNameFromUrl(nextUrl);
                        if (guessed) setName(guessed);
                      }
                    }}
                    placeholder="https://ha.yourdomain.com or https://..."
                  />
                </div>
              </div>

              <div className="form-field">
                <label htmlFor="svc-session">Login Session Profile</label>
                <select id="svc-session" value={sessionMode} onChange={(e) => setSessionMode(e.target.value)}>
                  <option value="google">Shared: Google (Gmail, Calendar, Android SMS, YouTube, Gemini, Drive)</option>
                  <option value="microsoft">Shared: Microsoft (Outlook, Teams, OneDrive)</option>
                  <option value="proton">Shared: Proton (Proton Mail, Drive, Calendar)</option>
                  <option value="personal">Shared: Personal (share cookies across personal sites)</option>
                  <option value="work">Shared: Work (keep work accounts grouped together)</option>
                  {!KNOWN_SESSION_GROUPS.has(sessionMode) && (
                    <option value={sessionMode}>Shared: {sessionMode}</option>
                  )}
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
              <button type="submit" form="service-config-form" className="btn btn-primary" disabled={saving}>
                {saving ? 'Saving…' : editingService ? 'Save Changes' : 'Add to Tabby'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
