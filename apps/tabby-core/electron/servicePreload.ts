import { contextBridge, ipcRenderer, webFrame } from 'electron';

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
  const numMatch = title.match(/^[\(\[](\d+)\+?[\)\]]/) || title.match(/\((\d+)\+?\)/);
  if (numMatch) {
    return { count: Number(numMatch[1]) || 0, hasDot: true };
  }
  if (/^[•●\*]/.test(title.trim())) {
    return { count: 0, hasDot: true };
  }
  return { count: 0, hasDot: false };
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

function forwardNotification(title: unknown, options?: NotificationOptions) {
  try {
    ipcRenderer.send('tabby:service-notification', {
      title: typeof title === 'string' ? title.slice(0, 180) : '',
      body: typeof options?.body === 'string' ? options.body.slice(0, 500) : '',
      tag: typeof options?.tag === 'string' ? options.tag.slice(0, 120) : '',
    });
  } catch {
    // ignore IPC errors
  }
}

// Bridge main-world Notification & ServiceWorkerRegistration.showNotification across contextIsolation
// so Android SMS (Google Messages), WhatsApp, Telegram, Discord & Gmail forward live alerts & MFA codes.
// Skip Google sign-in pages so accounts.google.com sees a 100% unmodified browser global environment.
if (!isGoogleAuthHost()) {
  try {
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const payload = event.data as { __tabbyNotif?: boolean; title?: unknown; body?: unknown; tag?: unknown } | null;
      if (!payload || payload.__tabbyNotif !== true) return;
      forwardNotification(payload.title, {
        body: typeof payload.body === 'string' ? payload.body : '',
        tag: typeof payload.tag === 'string' ? payload.tag : '',
      });
    });

    webFrame
      .executeJavaScript(
        `(() => {
          if (window.__tabbyNotifHooked) return;
          window.__tabbyNotifHooked = true;
          const relay = (title, options) => {
            try {
              window.postMessage({
                __tabbyNotif: true,
                title: typeof title === 'string' ? title : '',
                body: typeof options?.body === 'string' ? options.body : '',
                tag: typeof options?.tag === 'string' ? options.tag : '',
              }, window.location.origin);
            } catch {}
          };
          try {
            const NativeNotification = window.Notification;
            if (NativeNotification) {
              const WrappedNotification = function (title, options) {
                relay(title, options);
                return new NativeNotification(title, options);
              };
              WrappedNotification.prototype = NativeNotification.prototype;
              Object.defineProperty(WrappedNotification, 'permission', { get: () => NativeNotification.permission });
              WrappedNotification.requestPermission = NativeNotification.requestPermission.bind(NativeNotification);
              Object.defineProperty(window, 'Notification', {
                value: WrappedNotification,
                configurable: true,
                writable: true,
              });
            }
            if (typeof ServiceWorkerRegistration !== 'undefined' && ServiceWorkerRegistration.prototype?.showNotification) {
              const origShow = ServiceWorkerRegistration.prototype.showNotification;
              ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
                relay(title, options);
                return origShow.call(this, title, options);
              };
            }
          } catch {}
        })();`
      )
      .catch(() => {});
  } catch {
    // Never break page execution if site freezes globals
  }
}

window.addEventListener('DOMContentLoaded', () => {
  reportTitle();
  const titleEl = document.querySelector('title');
  if (titleEl) {
    const observer = new MutationObserver(() => reportTitle());
    observer.observe(titleEl, { subtree: true, characterData: true, childList: true });
  }
  setInterval(reportTitle, 3000);
});
