import { contextBridge, ipcRenderer } from 'electron';

function isGoogleAuthHost(): boolean {
  try {
    const host = (window.location?.hostname || '').toLowerCase();
    return (
      host === 'accounts.google.com' ||
      host === 'accounts.youtube.com' ||
      host === 'oauth2.googleapis.com' ||
      host.endsWith('.accounts.google.com')
    );
  } catch {
    return false;
  }
}

// For non-Google sessions using a cleaned Chrome UA (for WhatsApp/Cloudflare compatibility),
// provide the standard window.chrome.{csi,loadTimes,app} stubs that Google Sign-In expects
// when a browser presents a stock Chrome User-Agent (matches camber@ddf6935, Nov 2026).
// On persist:group-google (untouched native Electron UA), leave globals 100% untouched.
try {
  if (/^https?:$/.test(window.location?.protocol || '') && !/Electron\//i.test(navigator.userAgent)) {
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
  const leadingMatch = title.match(/^\s*[\(\[](\d+)\+?[\)\]]/);
  if (leadingMatch) {
    const n = Number(leadingMatch[1]) || 0;
    return n > 0 ? { count: n, hasDot: true } : { count: 0, hasDot: false };
  }
  const inlineMatches = [...title.matchAll(/\((\d+)\+?\)/g)];
  for (const m of inlineMatches) {
    const raw = m[1];
    const n = Number(raw) || 0;
    if (n <= 0) continue;
    // Skip plausible years such as "(2026)" inside document/video titles
    if (raw.length === 4 && n >= 1900 && n <= 2099) continue;
    return { count: n, hasDot: true };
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

interface ForwardedNotificationPayload {
  notifId: string;
  title: string;
  body: string;
  tag: string;
  silent: boolean;
  targetUrl?: string;
}

function forwardNotification(payload: ForwardedNotificationPayload) {
  try {
    ipcRenderer.send('tabby:service-notification', {
      notifId: String(payload.notifId || '').slice(0, 64),
      title: String(payload.title || '').slice(0, 180),
      body: String(payload.body || '').slice(0, 500),
      tag: String(payload.tag || '').slice(0, 120),
      silent: Boolean(payload.silent),
      ...(payload.targetUrl ? { targetUrl: String(payload.targetUrl).slice(0, 1024) } : {}),
    });
  } catch {
    // ignore IPC errors
  }
}

// Bridge main-world Notification & ServiceWorkerRegistration.showNotification across contextIsolation
// so Android SMS (Google Messages), WhatsApp, Telegram, Discord, Slack & Gmail show native Windows
// notifications AND clicking a notification brings Tabby to front, switches to the app, and fires
// the web app's own notification click handler to open that exact chat/thread!
// Skip Google sign-in pages so accounts.google.com sees a 100% unmodified browser global environment.
if (!isGoogleAuthHost()) {
  try {
    const IS_DOCKER_RUNTIME = typeof process !== 'undefined' && process.env?.TABBY_DOCKER === '1';
    const bridgeNonce = generateBridgeNonce();

    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || msg.__tabbyNonce !== bridgeNonce) return;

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
      }
    });

    const postOrigin = () =>
      window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*';

    ipcRenderer.on('tabby:notification-clicked', (_e, notifId: string) => {
      try {
        window.postMessage(
          { __tabbyNonce: bridgeNonce, __tabbyNotifClicked: true, notifId: String(notifId || '') },
          postOrigin()
        );
      } catch {
        // ignore postMessage errors
      }
    });

    ipcRenderer.on('tabby:notification-closed', (_e, notifId: string) => {
      try {
        window.postMessage(
          { __tabbyNonce: bridgeNonce, __tabbyNotifClosed: true, notifId: String(notifId || '') },
          postOrigin()
        );
      } catch {
        // ignore postMessage errors
      }
    });

    contextBridge.executeInMainWorld({
      args: [bridgeNonce, IS_DOCKER_RUNTIME],
      func: (NONCE: string, IS_DOCKER: boolean) => {
        const w = window as unknown as Record<string, unknown>;
        if (w.__tabbyNotifHooked) return;
        w.__tabbyNotifHooked = true;

        const activeNotifs = new Map<string, EventTarget & { tag: string }>();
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
            window.postMessage(Object.assign({ __tabbyNonce: NONCE }, payload), targetOrigin());
          } catch {
            // ignore
          }
        };

        window.addEventListener('message', (event) => {
          if (event.source !== window) return;
          const msg = event.data as Record<string, unknown> | null;
          if (!msg || msg.__tabbyNonce !== NONCE) return;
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
          const NativeNotification = window.Notification;
          if (NativeNotification) {
            if (IS_DOCKER) {
              const DockerNotification = function (title: string, options?: NotificationOptions) {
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
                return new NativeNotification(title, options);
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

                  // Spec-compliant tag deduplication: replace any live notification with the same tag
                  if (this.tag) {
                    for (const [oldId, oldNotif] of activeNotifs.entries()) {
                      if (oldNotif.tag === this.tag) {
                        activeNotifs.delete(oldId);
                      }
                    }
                  }

                  if (activeNotifs.size >= 80) {
                    const oldestKey = activeNotifs.keys().next().value;
                    if (oldestKey) activeNotifs.delete(oldestKey);
                  }
                  activeNotifs.set(this._notifId, this);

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

function startTitleReporting() {
  reportTitle();
  let titleObserver: MutationObserver | null = null;
  const attachTitleObserver = () => {
    titleObserver?.disconnect();
    const titleEl = document.querySelector('title');
    if (titleEl) {
      titleObserver = new MutationObserver(() => reportTitle());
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
  setInterval(reportTitle, 3000);
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startTitleReporting, { once: true });
} else {
  startTitleReporting();
}
