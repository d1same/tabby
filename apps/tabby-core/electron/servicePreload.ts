import { contextBridge, ipcRenderer, webFrame } from 'electron';

const GOOGLE_REGIONAL_AUTH_HOST_RE = /^accounts\.google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;

function isGoogleAuthHost(): boolean {
  try {
    const host = (window.location?.hostname || '').toLowerCase();
    return (
      host === 'accounts.google.com' ||
      host.endsWith('.accounts.google.com') ||
      GOOGLE_REGIONAL_AUTH_HOST_RE.test(host) ||
      host === 'accounts.youtube.com' ||
      host === 'oauth2.googleapis.com' ||
      host === 'gds.google.com' ||
      host === 'consent.google.com'
    );
  } catch {
    return false;
  }
}

// Keep main-world JS prototypes (Notification, Navigator.setAppBadge, ServiceWorkerRegistration,
// and window.chrome) 100% untouched on Google Sign-In, Google AI (Gemini / AI Studio / NotebookLM /
// Labs running Google Web App Attestation / BotGuard), Google Admin, and AI assistant apps so
// anti-bot / integrity checks never flag monkey-patched globals.
function isUntouchedMainWorldHost(): boolean {
  try {
    if (isGoogleAuthHost()) return true;
    const host = (window.location?.hostname || '').toLowerCase();
    if (!host) return false;
    return (
      host === 'gemini.google.com' ||
      host.endsWith('.gemini.google.com') ||
      host === 'aistudio.google.com' ||
      host.endsWith('.aistudio.google.com') ||
      host === 'notebooklm.google.com' ||
      host.endsWith('.notebooklm.google.com') ||
      host === 'labs.google' ||
      host.endsWith('.labs.google') ||
      host === 'jules.google.com' ||
      host === 'stitch.withgoogle.com' ||
      host === 'opal.google' ||
      host === 'admin.google.com' ||
      host === 'chatgpt.com' ||
      host.endsWith('.chatgpt.com') ||
      host === 'chat.openai.com' ||
      host === 'auth.openai.com' ||
      host === 'claude.ai' ||
      host.endsWith('.claude.ai') ||
      host === 'auth.anthropic.com' ||
      host === 'perplexity.ai' ||
      host === 'www.perplexity.ai' ||
      host === 'grok.com' ||
      host === 'deepseek.com' ||
      host === 'chat.deepseek.com'
    );
  } catch {
    return false;
  }
}

// For non-untouched web apps (e.g. WhatsApp/Cloudflare compatibility), provide the standard
// window.chrome.{csi,loadTimes,app} stubs. Strictly skip untouched hosts (Google Sign-In,
// Gemini/WAA, ChatGPT, Claude) so their main JS world stays 100% unmodified.
try {
  if (
    /^https?:$/.test(window.location?.protocol || '') &&
    !/Electron\//i.test(navigator.userAgent) &&
    !isUntouchedMainWorldHost()
  ) {
    contextBridge.executeInMainWorld({
      func: () => {
        try {
          const w = window as unknown as { chrome?: Record<string, unknown> };
          const c = (w.chrome ??= {});
          const t = performance.timing;
          const s = (ms: number) => ms / 1000;
          const nav = () =>
            performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
          const kind = (): [string, number] => {
            const type = nav()?.type;
            if (type === 'reload') return ['Reload', 16];
            if (type === 'back_forward') return ['BackForward', 6];
            return ['Other', 15];
          };
          if (!c.csi) {
            c.csi = () => ({
              startE: t?.navigationStart || 0,
              onloadT: t?.domContentLoadedEventEnd || 0,
              pageT: performance.now(),
              tran: kind()[1],
            });
          }
          if (!c.loadTimes) {
            c.loadTimes = () => {
              const paint = performance.getEntriesByName('first-paint', 'paint')[0];
              const proto = nav()?.nextHopProtocol || 'unknown';
              const navStart = t?.navigationStart || 0;
              return {
                requestTime: s(navStart),
                startLoadTime: s(navStart),
                commitLoadTime: s(t?.responseStart || navStart),
                finishDocumentLoadTime: s(t?.domContentLoadedEventEnd || navStart),
                finishLoadTime: s(t?.loadEventEnd || navStart),
                firstPaintTime: paint ? s(navStart + paint.startTime) : 0,
                firstPaintAfterLoadTime: 0,
                navigationType: kind()[0],
                wasFetchedViaSpdy: /^h[23]/i.test(proto),
                wasNpnNegotiated: window.location.protocol === 'https:' && proto !== 'unknown',
                npnNegotiatedProtocol: proto,
                wasAlternateProtocolAvailable: false,
                connectionInfo: proto,
              };
            };
          }
          if (!c.app) {
            c.app = {
              isInstalled: false,
              InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
              RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
              getDetails: () => null,
              getIsInstalled: () => false,
              runningState: () => 'cannot_run',
              installState: (cb?: (state: string) => void) => {
                setTimeout(() => cb?.('not_installed'), 0);
              },
            };
          }
        } catch {
          // ignore
        }
      },
    });
  }
} catch {
  // ignore
}

function extractBadgeFromTitle(title: string): { count: number; hasDot: boolean } {
  if (!title) return { count: 0, hasDot: false };
  const parseDigits = (raw: string): number => Number(raw.replace(/[,\s]/g, '')) || 0;

  const leadingMatch = title.match(/^\s*[\(\[](\d[\d,]*)\+?[\)\]]/);
  if (leadingMatch) {
    const n = parseDigits(leadingMatch[1]);
    return n > 0 ? { count: n, hasDot: true } : { count: 0, hasDot: false };
  }
  const inlineMatches = [...title.matchAll(/\((\d[\d,]*)\+?\)/g)];
  for (const m of inlineMatches) {
    const raw = m[1];
    const cleanDigits = raw.replace(/,/g, '');
    const n = Number(cleanDigits) || 0;
    if (n <= 0) continue;
    // Skip plausible years such as "(2026)" inside document/video titles
    if (!raw.includes(',') && cleanDigits.length === 4 && n >= 1900 && n <= 2099) continue;
    return { count: n, hasDot: true };
  }
  const unreadPhrase = title.match(/\b(\d[\d,]*)\s+(?:unread|new)\s+messages?\b/i);
  if (unreadPhrase) {
    const n = parseDigits(unreadPhrase[1]);
    return n > 0 ? { count: n, hasDot: true } : { count: 0, hasDot: false };
  }
  if (/^[•●\*]/.test(title.trim())) {
    return { count: 0, hasDot: true };
  }
  return { count: 0, hasDot: false };
}

function generateBridgeNonce(): string {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // fallback below
  }
  return `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

let lastTitle = '';
function reportTitle() {
  const title = document.title || '';
  if (title === lastTitle) return;
  lastTitle = title;
  const badge = extractBadgeFromTitle(title);
  ipcRenderer.send('tabby:service-title-update', {
    title,
    unreadCount: badge.count,
    hasUnreadDot: badge.hasDot,
  });
}

// Lightweight read-only DOM unread probe specifically for Outlook Web (M365/OWA) and Gmail
// (keeps unread counts accurate on Outlook which omits counts from <title>, and on Gmail while viewing an open thread)
let lastDomBadgeCount: number | null = null;
function probeWebmailInboxUnread(): void {
  if (isGoogleAuthHost()) return;
  try {
    const host = (window.location?.hostname || '').toLowerCase();
    let count: number | null = null;

    if (host === 'mail.google.com') {
      const inboxLink =
        document.querySelector('a[href*="#inbox"][aria-label]') ||
        document.querySelector('[data-tooltip="Inbox"], [aria-label^="Inbox"]');
      if (inboxLink) {
        const aria = inboxLink.getAttribute('aria-label') || '';
        const ariaMatch = aria.match(/Inbox[^\d]*(\d[\d,]*)\s+unread/i);
        if (ariaMatch) {
          count = Number(ariaMatch[1].replace(/,/g, '')) || 0;
        } else {
          const container = inboxLink.closest('[role="treeitem"], .aim, .TO') || inboxLink.parentElement;
          const badgeEl = container?.querySelector('.bsU');
          if (badgeEl) {
            const raw = (badgeEl.textContent || '').trim().replace(/,/g, '');
            if (/^\d+$/.test(raw)) count = Number(raw) || 0;
          } else if (/\bInbox\b/i.test(aria) && !/\bunread\b/i.test(aria)) {
            count = 0;
          }
        }
      }
    } else if (
      host === 'outlook.office.com' ||
      host === 'outlook.office365.com' ||
      host === 'outlook.cloud.microsoft' ||
      host === 'outlook.live.com'
    ) {
      const inboxNode =
        document.querySelector('[role="treeitem"][data-folder-name="inbox" i]') ||
        document.querySelector('[role="treeitem"][title^="Inbox" i]') ||
        document.querySelector('[role="treeitem"][aria-label^="Inbox" i]');
      if (inboxNode) {
        const label =
          inboxNode.getAttribute('aria-label') ||
          inboxNode.getAttribute('title') ||
          inboxNode.textContent ||
          '';
        const unreadMatch = label.match(/(\d[\d,]*)\s+unread/i);
        if (unreadMatch) {
          count = Number(unreadMatch[1].replace(/,/g, '')) || 0;
        } else {
          const spans = inboxNode.querySelectorAll('span');
          let foundNum: number | null = null;
          for (const sp of Array.from(spans)) {
            const txt = (sp.textContent || '').trim().replace(/,/g, '');
            if (/^\d{1,5}$/.test(txt)) {
              foundNum = Number(txt) || 0;
              break;
            }
          }
          count = foundNum !== null ? foundNum : 0;
        }
      }
    }

    if (count !== null && count !== lastDomBadgeCount) {
      lastDomBadgeCount = count;
      ipcRenderer.send('tabby:service-badge-update', {
        unreadCount: Math.max(0, Math.min(9999, count)),
        hasUnreadDot: count > 0,
        source: 'dom-inbox',
      });
    }
  } catch {
    // ignore DOM probe errors on dynamically changing webmail shells
  }
}

interface ForwardedNotificationPayload {
  notifId: string;
  title: string;
  body: string;
  tag: string;
  silent: boolean;
  targetUrl?: string;
}

function validateSameOriginTargetUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const resolved = new URL(raw, window.location.href);
    if (
      (resolved.protocol === 'https:' || resolved.protocol === 'http:') &&
      resolved.origin === window.location.origin
    ) {
      return resolved.href.slice(0, 1024);
    }
  } catch {
    // ignore invalid URL
  }
  return undefined;
}

let lastNativeNotifAt = 0;

function forwardNotification(payload: ForwardedNotificationPayload, isDomFallback = false) {
  try {
    if (!isDomFallback) {
      lastNativeNotifAt = Date.now();
    }
    const safeTargetUrl = validateSameOriginTargetUrl(payload.targetUrl);
    ipcRenderer.send('tabby:service-notification', {
      notifId: String(payload.notifId || '').slice(0, 64),
      title: String(payload.title || '').slice(0, 180),
      body: String(payload.body || '').slice(0, 500),
      tag: String(payload.tag || '').slice(0, 120),
      silent: Boolean(payload.silent),
      ...(safeTargetUrl ? { targetUrl: safeTargetUrl } : {}),
    });
  } catch {
    // ignore IPC errors
  }
}

// Notify main process on copy/cut events in the isolated preload world so password vault auto-clear
// covers context-menu Copy, Ctrl+X Cut, and programmatic copy actions (never touches accounts.google.com).
if (!isGoogleAuthHost()) {
  try {
    const notifyCopyActivity = () => {
      try {
        ipcRenderer.send('tabby:service-clipboard-copy');
      } catch {
        // ignore
      }
    };
    document.addEventListener('copy', notifyCopyActivity, true);
    document.addEventListener('cut', notifyCopyActivity, true);
  } catch {
    // ignore
  }
}

// Bridge main-world Notification, ServiceWorkerRegistration.showNotification, and Web Badging API
// (navigator.setAppBadge / clearAppBadge) across contextIsolation so Outlook Web (M365), Gmail,
// Android SMS, WhatsApp, Telegram, Discord & Slack show live unread badges AND native Windows
// notifications where clicking opens that exact chat/thread!
// Strictly skip Google Sign-In, Google AI (Gemini / AI Studio / NotebookLM / Labs), Google Admin,
// and AI assistant hosts so anti-bot / WAA BotGuard checks see a 100% unmodified browser environment.
if (!isUntouchedMainWorldHost()) {
  try {
    const IS_DOCKER_RUNTIME = typeof process !== 'undefined' && process.env?.TABBY_DOCKER === '1';
    // Use separate directional nonces so preload-to-main click events never broadcast the main-to-preload nonce
    const toPreloadNonce = generateBridgeNonce();
    const toMainNonce = generateBridgeNonce();

    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || msg.__tabbyNonce !== toPreloadNonce) return;

      if (msg.__tabbyNotif === true) {
        forwardNotification({
          notifId: typeof msg.notifId === 'string' ? msg.notifId : '',
          title: typeof msg.title === 'string' ? msg.title : '',
          body: typeof msg.body === 'string' ? msg.body : '',
          tag: typeof msg.tag === 'string' ? msg.tag : '',
          silent: Boolean(msg.silent),
          targetUrl: typeof msg.targetUrl === 'string' ? msg.targetUrl : undefined,
        });
      } else if (msg.__tabbyNotifClose === true && typeof msg.notifId === 'string') {
        try {
          ipcRenderer.send('tabby:service-notification-close', msg.notifId.slice(0, 64));
        } catch {
          // ignore IPC errors
        }
      } else if (msg.__tabbyBadge === true) {
        try {
          const count = Math.max(0, Math.min(9999, Number(msg.unreadCount) || 0));
          ipcRenderer.send('tabby:service-badge-update', {
            unreadCount: count,
            hasUnreadDot: count > 0 || Boolean(msg.hasUnreadDot),
            source: 'badging-api',
          });
        } catch {
          // ignore IPC errors
        }
      }
    });

    const postOrigin = () =>
      window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*';

    ipcRenderer.on('tabby:notification-clicked', (_e, notifId: string) => {
      try {
        window.postMessage(
          { __tabbyNonce: toMainNonce, __tabbyNotifClicked: true, notifId: String(notifId || '') },
          postOrigin()
        );
      } catch {
        // ignore postMessage errors
      }
    });

    ipcRenderer.on('tabby:notification-closed', (_e, notifId: string) => {
      try {
        window.postMessage(
          { __tabbyNonce: toMainNonce, __tabbyNotifClosed: true, notifId: String(notifId || '') },
          postOrigin()
        );
      } catch {
        // ignore postMessage errors
      }
    });

    contextBridge.executeInMainWorld({
      args: [toPreloadNonce, toMainNonce, IS_DOCKER_RUNTIME],
      func: (OUT_NONCE: string, IN_NONCE: string, IS_DOCKER: boolean) => {
        const w = window as unknown as Record<string, unknown>;
        if (w.__tabbyNotifHooked) return;
        w.__tabbyNotifHooked = true;

        const activeNotifs = new Map<string, EventTarget & { tag?: string }>();
        let seq = 0;
        const nextId = () => `n_${++seq}_${Date.now().toString(36)}`;
        const targetOrigin = () =>
          window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*';

        const extractTargetUrl = (options?: NotificationOptions): string | undefined => {
          try {
            const data = options?.data as Record<string, unknown> | undefined;
            if (!data || typeof data !== 'object') return undefined;
            const raw = data.url || data.click_action || data.link || data.href;
            if (typeof raw !== 'string' || !raw.trim()) return undefined;
            const resolved = new URL(raw, window.location.href);
            if (resolved.origin === window.location.origin && /^https?:$/.test(resolved.protocol)) {
              return resolved.href;
            }
          } catch {
            // ignore malformed data URLs
          }
          return undefined;
        };

        const postToPreload = (payload: Record<string, unknown>) => {
          try {
            window.postMessage(Object.assign({ __tabbyNonce: OUT_NONCE }, payload), targetOrigin());
          } catch {
            // ignore
          }
        };

        const trackNotif = (id: string, target: EventTarget & { tag?: string }, tag: string) => {
          if (tag) {
            for (const [oldId, oldNotif] of activeNotifs.entries()) {
              if (oldNotif.tag === tag) {
                activeNotifs.delete(oldId);
              }
            }
          }
          if (activeNotifs.size >= 80) {
            const oldestKey = activeNotifs.keys().next().value;
            if (oldestKey) activeNotifs.delete(oldestKey);
          }
          activeNotifs.set(id, target);
        };

        window.addEventListener('message', (event) => {
          if (event.source !== window) return;
          const msg = event.data as Record<string, unknown> | null;
          if (!msg || msg.__tabbyNonce !== IN_NONCE) return;
          if (msg.__tabbyNotifClicked === true && typeof msg.notifId === 'string') {
            const target = activeNotifs.get(msg.notifId);
            if (target) {
              activeNotifs.delete(msg.notifId);
              try {
                target.dispatchEvent(new Event('click'));
              } catch {
                // ignore page handler errors
              }
            }
          } else if (msg.__tabbyNotifClosed === true && typeof msg.notifId === 'string') {
            const target = activeNotifs.get(msg.notifId);
            if (target) {
              activeNotifs.delete(msg.notifId);
              try {
                target.dispatchEvent(new Event('close'));
              } catch {
                // ignore
              }
            }
          }
        });

        try {
          // Hook Web Badging API (Outlook Web / M365, Teams, WhatsApp, Telegram, Discord)
          const navProto = typeof Navigator !== 'undefined' ? (Navigator.prototype as unknown as Record<string, unknown>) : null;
          if (navProto) {
            const origSetBadge = typeof navProto.setAppBadge === 'function' ? (navProto.setAppBadge as (n?: number) => Promise<void>) : null;
            const origClearBadge = typeof navProto.clearAppBadge === 'function' ? (navProto.clearAppBadge as () => Promise<void>) : null;

            navProto.setAppBadge = function (contents?: number) {
              const hasArg = arguments.length > 0 && contents !== undefined && contents !== null;
              const num = hasArg ? Math.max(0, Math.floor(Number(contents) || 0)) : 0;
              postToPreload({
                __tabbyBadge: true,
                unreadCount: num,
                hasUnreadDot: !hasArg || num > 0,
              });
              if (origSetBadge) {
                try {
                  return origSetBadge.apply(this, arguments as unknown as [number?]);
                } catch {
                  return Promise.resolve();
                }
              }
              return Promise.resolve();
            };

            navProto.clearAppBadge = function () {
              postToPreload({
                __tabbyBadge: true,
                unreadCount: 0,
                hasUnreadDot: false,
              });
              if (origClearBadge) {
                try {
                  return origClearBadge.apply(this);
                } catch {
                  return Promise.resolve();
                }
              }
              return Promise.resolve();
            };
          }

          const NativeNotification = window.Notification;
          if (NativeNotification) {
            if (IS_DOCKER) {
              const DockerNotification = function (title: string, options?: NotificationOptions) {
                const id = nextId();
                const tag = typeof options?.tag === 'string' ? options.tag : '';
                const instance = new NativeNotification(title, options);
                // Track live instance so clicking a relayed browser toast dispatches click to open that exact chat/thread
                trackNotif(id, instance, tag);
                postToPreload({
                  __tabbyNotif: true,
                  notifId: id,
                  title: typeof title === 'string' ? title : '',
                  body: typeof options?.body === 'string' ? options.body : '',
                  tag,
                  silent: Boolean(options?.silent),
                  targetUrl: extractTargetUrl(options),
                });
                return instance;
              };
              DockerNotification.prototype = NativeNotification.prototype;
              Object.defineProperty(DockerNotification, 'permission', {
                get: () => NativeNotification.permission,
              });
              (DockerNotification as unknown as { requestPermission: typeof NativeNotification.requestPermission }).requestPermission =
                NativeNotification.requestPermission.bind(NativeNotification);
              Object.defineProperty(window, 'Notification', {
                value: DockerNotification,
                configurable: true,
                writable: true,
              });
            } else {
              class TabbyDesktopNotification extends EventTarget {
                private _notifId: string;
                private _onclick: ((e: Event) => void) | null = null;
                private _onclose: ((e: Event) => void) | null = null;
                private _onshow: ((e: Event) => void) | null = null;
                private _onerror: ((e: Event) => void) | null = null;
                title: string;
                body: string;
                tag: string;
                icon: string;
                dir: NotificationDirection;
                lang: string;
                silent: boolean;
                data: unknown;
                timestamp: number;

                constructor(title: string, options?: NotificationOptions) {
                  super();
                  const opts = options || {};
                  this._notifId = nextId();
                  this.title = typeof title === 'string' ? title : String(title ?? '');
                  this.body = typeof opts.body === 'string' ? opts.body : '';
                  this.tag = typeof opts.tag === 'string' ? opts.tag : '';
                  this.icon = typeof opts.icon === 'string' ? opts.icon : '';
                  this.dir = opts.dir || 'auto';
                  this.lang = opts.lang || '';
                  this.silent = Boolean(opts.silent);
                  this.data = opts.data ?? null;
                  this.timestamp = Date.now();

                  trackNotif(this._notifId, this, this.tag);

                  postToPreload({
                    __tabbyNotif: true,
                    notifId: this._notifId,
                    title: this.title,
                    body: this.body,
                    tag: this.tag,
                    silent: this.silent,
                    targetUrl: extractTargetUrl(opts),
                  });

                  setTimeout(() => {
                    try {
                      this.dispatchEvent(new Event('show'));
                    } catch {
                      // ignore
                    }
                  }, 0);
                }

                get onclick(): ((e: Event) => void) | null {
                  return this._onclick;
                }
                set onclick(fn: ((e: Event) => void) | null) {
                  if (this._onclick) this.removeEventListener('click', this._onclick);
                  this._onclick = typeof fn === 'function' ? fn : null;
                  if (this._onclick) this.addEventListener('click', this._onclick);
                }

                get onclose(): ((e: Event) => void) | null {
                  return this._onclose;
                }
                set onclose(fn: ((e: Event) => void) | null) {
                  if (this._onclose) this.removeEventListener('close', this._onclose);
                  this._onclose = typeof fn === 'function' ? fn : null;
                  if (this._onclose) this.addEventListener('close', this._onclose);
                }

                get onshow(): ((e: Event) => void) | null {
                  return this._onshow;
                }
                set onshow(fn: ((e: Event) => void) | null) {
                  if (this._onshow) this.removeEventListener('show', this._onshow);
                  this._onshow = typeof fn === 'function' ? fn : null;
                  if (this._onshow) this.addEventListener('show', this._onshow);
                }

                get onerror(): ((e: Event) => void) | null {
                  return this._onerror;
                }
                set onerror(fn: ((e: Event) => void) | null) {
                  if (this._onerror) this.removeEventListener('error', this._onerror);
                  this._onerror = typeof fn === 'function' ? fn : null;
                  if (this._onerror) this.addEventListener('error', this._onerror);
                }

                close() {
                  if (activeNotifs.has(this._notifId)) {
                    activeNotifs.delete(this._notifId);
                    postToPreload({ __tabbyNotifClose: true, notifId: this._notifId });
                  }
                }

                static get permission(): NotificationPermission {
                  return NativeNotification.permission || 'granted';
                }

                static get maxActions(): number {
                  return 2;
                }

                static requestPermission(cb?: NotificationPermissionCallback): Promise<NotificationPermission> {
                  const p = NativeNotification.requestPermission
                    ? NativeNotification.requestPermission()
                    : Promise.resolve('granted' as NotificationPermission);
                  if (typeof cb === 'function') {
                    p.then(cb).catch(() => cb('granted'));
                  }
                  return p;
                }
              }

              Object.defineProperty(window, 'Notification', {
                value: TabbyDesktopNotification,
                configurable: true,
                writable: true,
              });
            }
          }

          if (
            typeof ServiceWorkerRegistration !== 'undefined' &&
            ServiceWorkerRegistration.prototype?.showNotification
          ) {
            const origShow = ServiceWorkerRegistration.prototype.showNotification;
            ServiceWorkerRegistration.prototype.showNotification = function (
              title: string,
              options?: NotificationOptions
            ) {
              const id = nextId();
              postToPreload({
                __tabbyNotif: true,
                notifId: id,
                title: typeof title === 'string' ? title : '',
                body: typeof options?.body === 'string' ? options.body : '',
                tag: typeof options?.tag === 'string' ? options.tag : '',
                silent: Boolean(options?.silent),
                targetUrl: extractTargetUrl(options),
              });
              if (!IS_DOCKER) {
                return Promise.resolve();
              }
              return origShow.call(this, title, options);
            };
          }
        } catch {
          // ignore if page froze globals
        }
      },
    });
  } catch {
    // Never break page execution if site freezes globals
  }
}

function isSupportedWebmailHost(): boolean {
  try {
    const host = (window.location?.hostname || '').toLowerCase();
    return (
      host === 'mail.google.com' ||
      host === 'outlook.office.com' ||
      host === 'outlook.office365.com' ||
      host === 'outlook.cloud.microsoft' ||
      host === 'outlook.live.com'
    );
  } catch {
    return false;
  }
}

interface DetectedInboxEmail {
  fingerprint: string;
  sender: string;
  subject: string;
  snippet: string;
}

function normalizeEmailFingerprint(raw: string): string {
  return raw
    .replace(/\b\d{1,2}:\d{2}\s*(?:AM|PM)?\b/gi, '')
    .replace(/\b(?:just now|\d+\s*(?:s|m|min|mins|h|hr|hrs)\s*ago)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 140);
}

function extractTopUnreadWebmailItems(): DetectedInboxEmail[] {
  if (isGoogleAuthHost()) return [];
  const items: DetectedInboxEmail[] = [];
  try {
    const host = (window.location?.hostname || '').toLowerCase();
    if (host === 'mail.google.com') {
      const rows = Array.from(document.querySelectorAll('[role="main"] tr.zE, tr.zE')).slice(0, 8);
      for (const row of rows) {
        const senderEl = row.querySelector('.yW span[email], .yW .zF, .yW');
        const subjectEl = row.querySelector('.bog, .bqe');
        const snippetEl = row.querySelector('.y2');
        const sender = (senderEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const subject = (subjectEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        const snippet = (snippetEl?.textContent || '')
          .replace(/^\s*[-–—]\s*/, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 260);
        if (!sender && !subject) continue;
        const fp = normalizeEmailFingerprint(`${sender}|${subject}|${snippet.slice(0, 60)}`);
        if (fp) items.push({ fingerprint: fp, sender, subject, snippet });
      }
    } else if (
      host === 'outlook.office.com' ||
      host === 'outlook.office365.com' ||
      host === 'outlook.cloud.microsoft' ||
      host === 'outlook.live.com'
    ) {
      const rows = Array.from(
        document.querySelectorAll(
          '[role="option"][aria-label*="Unread" i], [data-convid][aria-label*="Unread" i], div[role="listbox"] [aria-label^="Unread" i]'
        )
      ).slice(0, 8);
      for (const row of rows) {
        const aria = (row.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!aria) continue;
        const cleaned = aria.replace(/^unread\s+/i, '').trim();
        if (!cleaned) continue;
        const senderEl = row.querySelector('span[title*="@"], span[title]');
        const sender = (senderEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const subject = cleaned.slice(0, 140);
        const snippet = cleaned.slice(0, 320);
        const fp = normalizeEmailFingerprint(cleaned.slice(0, 140));
        if (fp) items.push({ fingerprint: fp, sender, subject, snippet });
      }
    }
  } catch {
    // ignore transient DOM mutations in Gmail / Outlook SPAs
  }
  return items;
}

// Baseline existing unread emails on page load so we NEVER spam notifications for old inbox items,
// then fire Windows popup notifications & OTP auto-copy for brand-new emails even if webmail's own
// internal "Desktop notifications" toggle was never enabled!
const webmailBootAt = Date.now();
let webmailBaselineReady = false;
const seenWebmailFingerprints = new Set<string>();

function rememberWebmailFingerprint(fp: string): void {
  if (seenWebmailFingerprints.size >= 250) {
    const oldest = seenWebmailFingerprints.values().next().value;
    if (oldest) seenWebmailFingerprints.delete(oldest);
  }
  seenWebmailFingerprints.add(fp);
}

function scanWebmailNewEmails(): void {
  if (!isSupportedWebmailHost() || isGoogleAuthHost()) return;
  const items = extractTopUnreadWebmailItems();
  if (items.length === 0) return;

  if (!webmailBaselineReady) {
    for (const item of items) rememberWebmailFingerprint(item.fingerprint);
    // Allow 12s after boot for SPA hydration before emitting new-mail notifications
    if (Date.now() - webmailBootAt >= 12_000) {
      webmailBaselineReady = true;
    }
    return;
  }

  const fresh: DetectedInboxEmail[] = [];
  for (const item of items.slice(0, 3)) {
    if (!seenWebmailFingerprints.has(item.fingerprint)) {
      rememberWebmailFingerprint(item.fingerprint);
      fresh.push(item);
    }
  }
  // Record remaining visible rows silently
  for (const item of items.slice(3)) {
    rememberWebmailFingerprint(item.fingerprint);
  }

  if (fresh.length === 0) return;

  // Wait 1.5s so if Gmail/Outlook's own Notification fired natively, we skip the fallback (zero duplicates)
  for (const item of fresh.slice(0, 2)) {
    const detectedAt = Date.now();
    setTimeout(() => {
      if (lastNativeNotifAt >= detectedAt - 4000) return;
      const title = item.sender && item.subject && !item.subject.toLowerCase().startsWith(item.sender.toLowerCase())
        ? `${item.sender} — ${item.subject}`
        : item.subject || item.sender || 'New Email';
      const body = item.snippet && item.snippet !== item.subject
        ? (item.subject ? `${item.subject} — ${item.snippet}` : item.snippet)
        : item.subject || item.sender;
      forwardNotification(
        {
          notifId: `dom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          title: title.slice(0, 180),
          body: body.slice(0, 500),
          tag: `dom-mail:${item.fingerprint.slice(0, 64)}`,
          silent: false,
        },
        true
      );
    }, 1500);
  }
}

function setupRendererMemoryTrimmer(): void {
  if (isGoogleAuthHost()) return;
  let hiddenTrimTimer: ReturnType<typeof setTimeout> | null = null;

  const trimBlinkCache = () => {
    try {
      webFrame.clearCache();
    } catch {
      // ignore if webFrame unavailable
    }
  };

  ipcRenderer.on('tabby:trim-memory', () => {
    if (document.hidden) {
      trimBlinkCache();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (hiddenTrimTimer) {
      clearTimeout(hiddenTrimTimer);
      hiddenTrimTimer = null;
    }
    if (document.hidden) {
      // Purge Blink decoded image/font/CSS cache 20s after tab is backgrounded (~40–100 MB freed per heavy SPA)
      hiddenTrimTimer = setTimeout(() => {
        hiddenTrimTimer = null;
        if (document.hidden) trimBlinkCache();
      }, 20_000);
    }
  });

  // Periodic gentle cache purge while backgrounded so long-running mail/chat tabs don't bloat indefinitely
  setInterval(() => {
    if (document.hidden) trimBlinkCache();
  }, 8 * 60 * 1000);
}

function startTitleReporting() {
  reportTitle();
  setupRendererMemoryTrimmer();
  const trackWebmailDom = isSupportedWebmailHost();
  if (trackWebmailDom) {
    probeWebmailInboxUnread();
    scanWebmailNewEmails();
  }
  let titleObserver: MutationObserver | null = null;
  const attachTitleObserver = () => {
    titleObserver?.disconnect();
    const titleEl = document.querySelector('title');
    if (titleEl) {
      titleObserver = new MutationObserver(() => {
        reportTitle();
        if (trackWebmailDom) {
          probeWebmailInboxUnread();
          scanWebmailNewEmails();
        }
      });
      titleObserver.observe(titleEl, { subtree: true, characterData: true, childList: true });
    }
  };
  attachTitleObserver();
  if (document.head) {
    const headObserver = new MutationObserver(() => {
      attachTitleObserver();
      reportTitle();
    });
    headObserver.observe(document.head, { childList: true });
  }
  // MutationObserver catches real-time title updates immediately; keep a gentle fallback timer only when visible
  setInterval(() => {
    if (!document.hidden) reportTitle();
  }, 15_000);

  if (trackWebmailDom) {
    let hiddenTick = 0;
    setInterval(() => {
      if (document.hidden) {
        hiddenTick = (hiddenTick + 1) % 3;
        if (hiddenTick !== 0) return;
      } else {
        hiddenTick = 0;
      }
      probeWebmailInboxUnread();
      scanWebmailNewEmails();
    }, 5000);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      reportTitle();
      if (trackWebmailDom) {
        probeWebmailInboxUnread();
        scanWebmailNewEmails();
      }
    }
  });
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startTitleReporting, { once: true });
} else {
  startTitleReporting();
}
