import React, { useMemo, useState } from 'react';
import type { ServiceInstance } from '@tabby/shared';
import { ServiceIcon } from './ServiceIcon';

interface Props {
  services: ServiceInstance[];
  onSelectService: (id: string) => void;
  onOpenAdd: () => void;
  onOpenVault: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

export const QuickSwitcher: React.FC<Props> = ({
  services,
  onSelectService,
  onOpenAdd,
  onOpenVault,
  onOpenSettings,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchedServices = [...services]
      .sort((a, b) => a.order - b.order)
      .filter(
        (s) =>
          !q ||
          s.name.toLowerCase().includes(q) ||
          s.url.toLowerCase().includes(q) ||
          (s.badgeTag ? s.badgeTag.toLowerCase().includes(q) : false)
      )
      .map((s) => ({
        id: s.id,
        label: s.name,
        badgeTag: s.badgeTag,
        sub: s.url,
        iconKey: s.iconKey,
        accentColor: s.accentColor,
        customIconUrl: s.customIconUrl,
        run: () => onSelectService(s.id),
      }));

    const actions = [
      {
        id: '__add',
        label: 'Add App or Favorite Website…',
        badgeTag: undefined as string | undefined,
        sub: 'Pin any app, self-hosted tool, or custom URL',
        iconKey: 'globe',
        accentColor: '#F59E0B',
        customIconUrl: undefined,
        run: onOpenAdd,
      },
      {
        id: '__settings',
        label: 'Tabby Settings & Server Sync…',
        badgeTag: undefined as string | undefined,
        sub: 'Theme, startup, sync, shortcuts & refresh website icons (Ctrl+,)',
        iconKey: 'server',
        accentColor: '#38BDF8',
        customIconUrl: undefined,
        run: onOpenSettings,
      },
      {
        id: '__vault',
        label: 'Open Shared File Vault',
        badgeTag: undefined as string | undefined,
        sub: 'Browse shared files & create expiring share links',
        iconKey: 'cloud',
        accentColor: '#2DD4BF',
        customIconUrl: undefined,
        run: onOpenVault,
      },
    ].filter((a) => !q || a.label.toLowerCase().includes(q) || a.sub.toLowerCase().includes(q));

    return [...matchedServices, ...actions];
  }, [query, services, onSelectService, onOpenAdd, onOpenVault, onOpenSettings]);

  const safeSelectedIdx = items.length > 0 ? Math.min(selectedIdx, items.length - 1) : 0;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length > 0) {
        setSelectedIdx((i) => Math.min(items.length - 1, i + 1));
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && items[safeSelectedIdx]) {
      e.preventDefault();
      items[safeSelectedIdx].run();
      onClose();
    }
  };

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div className="modal-panel narrow" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <div className="modal-body">
          <input
            className="search-input"
            autoFocus
            placeholder="Jump by app name, URL, or 2-letter account tag (e.g. AC, NS, Gmail)…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
          />
          <div className="qs-list">
            {items.length === 0 ? (
              <p style={{ color: 'var(--text-secondary)', fontSize: 13, textAlign: 'center', padding: '18px 0' }}>
                No matching apps or commands
              </p>
            ) : (
              items.map((item, idx) => (
                <button
                  key={item.id}
                  className={`qs-item ${idx === safeSelectedIdx ? 'selected' : ''}`}
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <ServiceIcon
                      iconKey={item.iconKey}
                      accentColor={item.accentColor}
                      customIconUrl={item.customIconUrl}
                      name={item.label}
                      size={17}
                    />
                    <span>{item.label}</span>
                    {item.badgeTag && (
                      <span
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: 10,
                          fontWeight: 700,
                          padding: '1px 5px',
                          borderRadius: 4,
                          border: `1px solid ${item.accentColor}`,
                          color: item.accentColor,
                        }}
                      >
                        {item.badgeTag}
                      </span>
                    )}
                  </span>
                  <span className="qs-sub">{item.sub}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
