import { ipcRenderer } from 'electron';

// ServiceWorker preload script (Electron 45 session.registerPreloadScript type: 'service-worker').
// Intercepts self.registration.showNotification & navigator.setAppBadge inside ServiceWorkerGlobalScope
// (used by Google Messages / Android SMS, Telegram Web, Outlook Web & WhatsApp push) so Tabby can
// display account-tagged OS notifications, enforce DND/per-account mute, auto-copy OTPs, and relay alerts in Docker.
// Closures strictly contain ipcRenderer so untrusted SW code never gains direct IPC access.
(() => {
  // Capture pristine builtins & immutable SW origin BEFORE any untrusted service worker script executes
  const send = ipcRenderer.send.bind(ipcRenderer);
  const SafeURL = globalThis.URL;
  const SafeString = String;
  const SafeNumber = Number;
  const safeFloor = Math.floor;
  const safeMax = Math.max;
  const safeMin = Math.min;
  const safeNow = Date.now;
  const safeResolve = Promise.resolve.bind(Promise);
  const safeTest = Function.prototype.call.bind(RegExp.prototype.test);
  const httpProtoRe = /^https?:$/;

  const g = globalThis as unknown as {
    location?: { href?: string; origin?: string; hostname?: string };
    ServiceWorkerRegistration?: {
      prototype?: {
        showNotification?: (title: string, options?: NotificationOptions) => Promise<void>;
      };
    };
    navigator?: {
      setAppBadge?: (contents?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    __tabbySwHooked?: boolean;
  };

  if (g.__tabbySwHooked) return;
  try {
    Object.defineProperty(g, '__tabbySwHooked', { value: true, configurable: false, writable: false });
  } catch {
    g.__tabbySwHooked = true;
  }

  const lockedHost = SafeString(g.location?.hostname || '').toLowerCase();
  const lockedOrigin = SafeString(g.location?.origin || '').slice(0, 256);
  const lockedHref = SafeString(g.location?.href || '');

  const googleRegionalAuthRe = /^accounts\.google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;
  if (
    lockedHost === 'accounts.google.com' ||
    lockedHost.endsWith('.accounts.google.com') ||
    safeTest(googleRegionalAuthRe, lockedHost) ||
    lockedHost === 'accounts.youtube.com' ||
    lockedHost === 'oauth2.googleapis.com' ||
    lockedHost === 'gds.google.com' ||
    lockedHost === 'consent.google.com' ||
    lockedHost === 'gemini.google.com' ||
    lockedHost.endsWith('.gemini.google.com') ||
    lockedHost === 'aistudio.google.com' ||
    lockedHost.endsWith('.aistudio.google.com') ||
    lockedHost === 'notebooklm.google.com' ||
    lockedHost.endsWith('.notebooklm.google.com') ||
    lockedHost === 'labs.google' ||
    lockedHost.endsWith('.labs.google') ||
    lockedHost === 'jules.google.com' ||
    lockedHost === 'stitch.withgoogle.com' ||
    lockedHost === 'opal.google' ||
    lockedHost === 'admin.google.com' ||
    lockedHost === 'chatgpt.com' ||
    lockedHost.endsWith('.chatgpt.com') ||
    lockedHost === 'chat.openai.com' ||
    lockedHost === 'auth.openai.com' ||
    lockedHost === 'claude.ai' ||
    lockedHost.endsWith('.claude.ai') ||
    lockedHost === 'auth.anthropic.com' ||
    lockedHost === 'perplexity.ai' ||
    lockedHost === 'www.perplexity.ai' ||
    lockedHost === 'grok.com' ||
    lockedHost === 'deepseek.com' ||
    lockedHost === 'chat.deepseek.com'
  ) {
    return;
  }

  let seq = 0;
  const extractTargetUrl = (options?: NotificationOptions): string | undefined => {
    try {
      const data = options?.data as Record<string, unknown> | undefined;
      if (!data || typeof data !== 'object') return undefined;
      const raw = data.url || data.click_action || data.link || data.href;
      if (typeof raw !== 'string' || !raw.trim()) return undefined;
      const resolved = new SafeURL(raw, lockedHref);
      if (resolved.origin === lockedOrigin && safeTest(httpProtoRe, resolved.protocol)) {
        return resolved.href.slice(0, 1024);
      }
    } catch {
      // ignore malformed target URL
    }
    return undefined;
  };

  try {
    const swProto = g.ServiceWorkerRegistration?.prototype;
    if (swProto && typeof swProto.showNotification === 'function') {
      const origShow = swProto.showNotification;
      swProto.showNotification = function (title: string, options?: NotificationOptions) {
        try {
          const notifId = `sw_${++seq}_${safeNow().toString(36)}`;
          send('tabby:sw-notification', {
            notifId,
            origin: lockedOrigin,
            title: typeof title === 'string' ? title.slice(0, 180) : '',
            body: typeof options?.body === 'string' ? options.body.slice(0, 500) : '',
            tag: typeof options?.tag === 'string' ? options.tag.slice(0, 120) : '',
            silent: Boolean(options?.silent),
            targetUrl: extractTargetUrl(options),
          });
          // Suppress duplicate raw Chromium toast on Desktop; keep original fallback only if send threw
          return safeResolve();
        } catch {
          return origShow.call(this, title, options);
        }
      };
    }
  } catch {
    // ignore if SW prototype is frozen
  }

  try {
    const nav = g.navigator;
    if (nav) {
      const origSet = typeof nav.setAppBadge === 'function' ? nav.setAppBadge.bind(nav) : null;
      const origClear = typeof nav.clearAppBadge === 'function' ? nav.clearAppBadge.bind(nav) : null;
      if (origSet) {
        nav.setAppBadge = (contents?: number) => {
          try {
            const hasArg = contents !== undefined && contents !== null;
            const num = hasArg ? safeMax(0, safeMin(9999, safeFloor(SafeNumber(contents) || 0))) : 0;
            send('tabby:sw-badge-update', {
              origin: lockedOrigin,
              unreadCount: num,
              hasUnreadDot: !hasArg || num > 0,
            });
          } catch {
            // ignore
          }
          return origSet(contents).catch(() => {});
        };
      }
      if (origClear) {
        nav.clearAppBadge = () => {
          try {
            send('tabby:sw-badge-update', {
              origin: lockedOrigin,
              unreadCount: 0,
              hasUnreadDot: false,
            });
          } catch {
            // ignore
          }
          return origClear().catch(() => {});
        };
      }
    }
  } catch {
    // ignore
  }
})();
