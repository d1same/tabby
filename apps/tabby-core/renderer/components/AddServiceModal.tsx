import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  SERVICE_CATALOG,
  type ServiceCategory,
  type ServiceInstance,
  type ServicePreset,
  type ServiceStack,
  type Workspace,
} from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';
import { CloseIcon, GlobeIcon, PlusIcon, RefreshIcon } from './UiIcons';
import {
  MAIL_STACK_ID,
  MAILBOX_PRESET_IDS,
  isMailStack,
  isMailboxService,
  listAvailableStacks,
  slugifyStackId,
} from '../stackUtils';

interface Props {
  workspaces: Workspace[];
  services: ServiceInstance[];
  stacks?: ServiceStack[];
  defaultStackId?: string | null;
  editingService: ServiceInstance | null;
  onClose: () => void;
  onSave: (service: ServiceInstance, newStack?: ServiceStack) => Promise<void> | void;
  onDelete?: (serviceId: string) => void;
}

const BUILTIN_SESSION_GROUPS = new Set(['google', 'microsoft', 'proton', 'personal', 'work', 'isolated', '__new__']);

function slugifyProfileName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.{2,}/g, '-')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
}

function sanitizeBadgeTagInput(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
}

function getBadgeTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return '#ffffff';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#0b0f17' : '#ffffff';
}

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
  services,
  stacks,
  defaultStackId = null,
  editingService,
  onClose,
  onSave,
  onDelete,
}) => {
  const [step, setStep] = useState<'catalog' | 'form'>(editingService ? 'form' : 'catalog');
  const [query, setQuery] = useState('');
  const [activeCat, setActiveCat] = useState<'all' | ServiceCategory>(
    !editingService && isMailStack(defaultStackId, stacks, services) ? 'mail-calendar' : 'all'
  );
  const [quickUrl, setQuickUrl] = useState('');

  const [presetId, setPresetId] = useState(editingService?.presetId ?? 'custom');
  const [name, setName] = useState(editingService?.name ?? '');
  const [badgeTag, setBadgeTag] = useState(editingService?.badgeTag ?? '');
  const [url, setUrl] = useState(editingService?.url ?? 'https://');
  const [accentColor, setAccentColor] = useState(editingService?.accentColor ?? '#F59E0B');
  const [iconKey, setIconKey] = useState(editingService?.iconKey ?? 'globe');
  const [customIconUrl, setCustomIconUrl] = useState<string | undefined>(editingService?.customIconUrl);
  const [fetchingIcon, setFetchingIcon] = useState(false);
  const [iconHint, setIconHint] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [category, setCategory] = useState<ServiceInstance['category']>(editingService?.category ?? 'custom');
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(
    editingService?.notificationsEnabled !== false
  );
  const [selectedWorkspaces, setSelectedWorkspaces] = useState<string[]>(
    editingService?.workspaceIds ?? ['all', 'home']
  );

  const initialSessionMode = editingService
    ? editingService.sessionPartition.startsWith('persist:group-')
      ? editingService.sessionPartition.replace('persist:group-', '')
      : 'isolated'
    : 'isolated';
  const [sessionMode, setSessionMode] = useState(initialSessionMode);
  const [customProfileName, setCustomProfileName] = useState('');
  const [stackSelection, setStackSelection] = useState<string>(
    editingService?.stackId ?? defaultStackId ?? 'none'
  );
  const [newStackName, setNewStackName] = useState('');
  const [newStackTag, setNewStackTag] = useState('');

  const availableStacks = useMemo(() => listAvailableStacks(services, stacks), [services, stacks]);

  const existingCustomProfiles = useMemo(() => {
    const discovered = new Set<string>();
    for (const svc of services) {
      if (svc.sessionPartition.startsWith('persist:group-')) {
        const slug = svc.sessionPartition.replace('persist:group-', '');
        if (slug && !BUILTIN_SESSION_GROUPS.has(slug)) {
          discovered.add(slug);
        }
      }
    }
    if (sessionMode && !BUILTIN_SESSION_GROUPS.has(sessionMode)) {
      discovered.add(sessionMode);
    }
    return Array.from(discovered).sort();
  }, [services, sessionMode]);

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
    setBadgeTag('');
    setUrl(preset.url);
    setAccentColor(preset.accentColor);
    setIconKey(preset.iconKey);
    setCustomIconUrl(undefined);
    setIconHint(null);
    setCategory(preset.category);
    setCustomProfileName('');
    // If adding into a stack or the user already has a Gmail/Outlook/Proton/M365 account, default to Isolated
    // so adding a 2nd/3rd/7th email account never collides with the first account's login cookies!
    const alreadyHasMailPreset =
      Boolean(defaultStackId) ||
      ((preset.id === 'gmail' ||
        preset.id === 'outlook' ||
        preset.id === 'microsoft-365' ||
        preset.id === 'proton-mail') &&
        services.some(
          (s) => s.presetId === preset.id && s.sessionPartition === `persist:group-${preset.defaultSessionGroup}`
        ));
    setSessionMode(alreadyHasMailPreset ? 'isolated' : (preset.defaultSessionGroup ?? 'isolated'));
    setNotificationsEnabled(true);

    // Auto-default mailboxes into the single Mail icon stack if opened from a stack OR if user already has another mailbox
    if (defaultStackId) {
      setStackSelection(defaultStackId);
    } else if (
      MAILBOX_PRESET_IDS.has(preset.id) &&
      (services.some((s) => s.stackId === MAIL_STACK_ID) || services.some((s) => isMailboxService(s)))
    ) {
      setStackSelection(MAIL_STACK_ID);
    } else {
      setStackSelection('none');
    }
    setNewStackName('');
    setNewStackTag('');

    const ws =
      preset.category === 'messaging'
        ? ['all', 'chats']
        : preset.category === 'mail-calendar'
          ? ['all', 'mail']
          : preset.category === 'social'
            ? ['all', 'social']
            : ['all', 'home'];
    setSelectedWorkspaces(ws.filter((id) => id === 'all' || workspaces.some((w) => w.id === id)));
    setStep('form');
  };

  const handleQuickAddWebsite = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const raw = quickUrl.trim();
    const normalized = raw ? (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) : 'https://';
    setPresetId('custom');
    setName(raw ? guessNameFromUrl(normalized) : '');
    setBadgeTag('');
    setUrl(normalized);
    setAccentColor('#F59E0B');
    setIconKey('globe');
    setCustomIconUrl(undefined);
    setIconHint(null);
    setCategory('custom');
    setSessionMode('isolated');
    setCustomProfileName('');
    setNotificationsEnabled(true);
    setStackSelection(defaultStackId ?? 'none');
    setNewStackName('');
    setNewStackTag('');
    setSelectedWorkspaces(['all', ...(workspaces.some((w) => w.id === 'home') ? ['home'] : [])]);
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

    let resolvedGroupSlug = sessionMode;
    if (sessionMode === '__new__') {
      resolvedGroupSlug = slugifyProfileName(customProfileName);
      if (!resolvedGroupSlug) {
        setFormError('Enter a short custom profile name (letters, numbers, hyphens — e.g. tenant-acme).');
        return;
      }
    }

    let resolvedStackId: string | undefined;
    let createdStack: ServiceStack | undefined;
    if (stackSelection === '__new_stack__') {
      const label = newStackName.trim().slice(0, 32);
      const slug = slugifyStackId(label);
      if (!label || !slug) {
        setFormError('Enter a name for the new sidebar stack (e.g. Personal Mail, Client O365, AI Tools).');
        return;
      }
      resolvedStackId = slug;
      if (!availableStacks.some((st) => st.id === slug)) {
        const cleanStackTag = sanitizeBadgeTagInput(newStackTag);
        createdStack = {
          id: slug,
          name: label,
          iconKey: category === 'mail-calendar' ? 'mail' : iconKey || 'globe',
          accentColor,
          ...(cleanStackTag ? { badgeTag: cleanStackTag } : {}),
          order: (stacks?.length ?? 0) + 1,
        };
      }
    } else if (stackSelection && stackSelection !== 'none') {
      resolvedStackId = stackSelection;
    }

    const id = editingService?.id ?? `svc-${presetId}-${Date.now().toString(36)}`;
    const sessionPartition =
      resolvedGroupSlug === 'isolated' ? `persist:service-${id}` : `persist:group-${resolvedGroupSlug}`;
    const fallbackName = guessNameFromUrl(normalizedUrl) || 'Website';
    const cleanBadgeTag = sanitizeBadgeTagInput(badgeTag);

    const instance: ServiceInstance = {
      id,
      presetId,
      name: name.trim() || fallbackName,
      url: normalizedUrl,
      category,
      workspaceIds: Array.from(new Set(['all', ...selectedWorkspaces])),
      accentColor,
      badgeTag: cleanBadgeTag || undefined,
      stackId: resolvedStackId,
      iconKey,
      customIconUrl,
      sessionPartition,
      muted: editingService?.muted ?? false,
      notificationsEnabled,
      pinned: true,
      zoomFactor: editingService?.zoomFactor ?? 1,
      order: editingService?.order ?? Date.now(),
      createdAt: editingService?.createdAt ?? new Date().toISOString(),
    };
    setSaving(true);
    try {
      await onSave(instance, createdStack);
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
                  placeholder="Filter popular apps (Microsoft 365, Gmail, M365 Admin, WhatsApp, Discord…)"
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
                  {badgeTag && (
                    <span
                      className="service-tag-badge preview"
                      style={{
                        backgroundColor: accentColor,
                        color: getBadgeTextColor(accentColor),
                      }}
                    >
                      {badgeTag}
                    </span>
                  )}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 650 }}>
                    {name.trim() || guessNameFromUrl(url) || 'Website Icon'}
                  </div>
                  <div className="form-hint" style={{ marginTop: 2 }}>
                    {iconHint || 'Automatically picks up the site favicon — or pick a color & short badge tag.'}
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

              <div className="form-grid-name-tag">
                <div className="form-field">
                  <label htmlFor="svc-name">Display Name</label>
                  <input
                    id="svc-name"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g., Acme O365, Work Gmail, Personal Mail"
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="svc-badge-tag">Sidebar Tag (optional)</label>
                  <input
                    id="svc-badge-tag"
                    maxLength={3}
                    value={badgeTag}
                    onChange={(e) => setBadgeTag(sanitizeBadgeTagInput(e.target.value))}
                    placeholder="AC"
                    style={{ textTransform: 'uppercase', fontFamily: 'var(--font-mono)', fontWeight: 700 }}
                  />
                </div>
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
                  placeholder="https://outlook.office.com/mail/ or https://..."
                />
              </div>

              <div className="form-field">
                <label htmlFor="svc-session">Login Session Profile (Cookie Isolation)</label>
                <select id="svc-session" value={sessionMode} onChange={(e) => setSessionMode(e.target.value)}>
                  <option value="isolated">Isolated Account (separate cookies — best for separate Gmail / O365)</option>
                  <option value="google">Shared: Google (primary Gmail, Calendar, SMS, YouTube, Drive)</option>
                  <option value="microsoft">Shared: Microsoft (primary Outlook, Teams, OneDrive)</option>
                  <option value="proton">Shared: Proton (Proton Mail, Drive, Calendar)</option>
                  <option value="personal">Shared: Personal (share cookies across personal sites)</option>
                  <option value="work">Shared: Work (keep work accounts grouped together)</option>
                  {existingCustomProfiles.map((slug) => (
                    <option key={slug} value={slug}>
                      Shared Tenant: {slug}
                    </option>
                  ))}
                  <option value="__new__">+ Create Custom Named Profile (e.g. tenant-acme, google-work)…</option>
                </select>
                {sessionMode === '__new__' && (
                  <div style={{ marginTop: 8 }}>
                    <input
                      id="svc-custom-profile"
                      value={customProfileName}
                      onChange={(e) => {
                        setCustomProfileName(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder="e.g. tenant-acme, client-northstar, google-work"
                      autoFocus
                    />
                    <p className="form-hint">
                      Partition ID:{' '}
                      <code>
                        persist:group-{slugifyProfileName(customProfileName) || 'your-profile-name'}
                      </code>{' '}
                      — any other app (like M365 Admin or Google Drive) assigned to this profile shares the exact same login!
                    </p>
                  </div>
                )}
                {sessionMode !== '__new__' && (
                  <p className="form-hint">
                    Use <strong>Isolated Account</strong> for each separate email account (right-click its icon anytime to open its own M365 Admin or Google Admin), or create a <strong>Custom Named Profile</strong> to link Mail + Admin + Teams icons for the same tenant.
                  </p>
                )}
              </div>

              <div className="form-field">
                <label htmlFor="svc-stack">Sidebar Grouping (Single Icon + Top Account Tabs)</label>
                <select id="svc-stack" value={stackSelection} onChange={(e) => setStackSelection(e.target.value)}>
                  <option value="none">Separate Sidebar Icon (standalone)</option>
                  {availableStacks.map((st) => (
                    <option key={st.id} value={st.id}>
                      Group inside &ldquo;{st.badgeTag ? `[${st.badgeTag}] ` : ''}{st.name}&rdquo; (1 sidebar icon + top tabs)
                    </option>
                  ))}
                  <option value="__new_stack__">+ Create New Sidebar Stack (e.g. Personal Mail, Client O365)…</option>
                </select>
                {stackSelection === '__new_stack__' && (
                  <div className="form-grid-name-tag" style={{ marginTop: 8 }}>
                    <input
                      id="svc-new-stack-name"
                      value={newStackName}
                      maxLength={32}
                      onChange={(e) => {
                        setNewStackName(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder="e.g., Personal Mail, Client O365"
                      autoFocus
                    />
                    <input
                      id="svc-new-stack-tag"
                      value={newStackTag}
                      maxLength={3}
                      onChange={(e) => setNewStackTag(sanitizeBadgeTagInput(e.target.value))}
                      placeholder="Tag (CLI)"
                      style={{ textTransform: 'uppercase', fontFamily: 'var(--font-mono)', fontWeight: 700 }}
                    />
                  </div>
                )}
                {stackSelection === '__new_stack__' ? (
                  <p className="form-hint">
                    Every app placed in this stack collapses into 1 sidebar icon with top account tabs and combined unread count.
                  </p>
                ) : (
                  <p className="form-hint">
                    Keep your sidebar ultra-clean with separate stacks like <strong>Personal Mail [PER]</strong> and <strong>Client O365 [CLI]</strong> — manage stacks anytime in Settings.
                  </p>
                )}
              </div>

              <div className="form-field">
                <label>Desktop Notifications &amp; Workspaces</label>
                <div className="checkbox-row" style={{ marginBottom: 8 }}>
                  <label className="ws-check">
                    <input
                      type="checkbox"
                      checked={notificationsEnabled}
                      onChange={(e) => setNotificationsEnabled(e.target.checked)}
                    />
                    Enable Desktop Notifications (Windows / macOS / Browser alerts for this account)
                  </label>
                </div>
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
