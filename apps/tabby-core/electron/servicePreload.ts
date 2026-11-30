import { ipcRenderer, webFrame } from 'electron';

// Keep JS navigator properties 100% consistent with our Firefox Desktop HTTP headers
// on persist:group-google AND on third-party Google OAuth popups (accounts.google.com).
try {
  const host = (window.location?.hostname || '').toLowerCase();
  const isGoogleHost =
    host === 'accounts.google.com' ||
    host === 'accounts.youtube.com' ||
    host.endsWith('.accounts.google.com');
  const isFirefoxUa = /Firefox\//.test(navigator.userAgent);

  if (isFirefoxUa || isGoogleHost) {
    const firefoxUa =
      navigator.platform && /Win/i.test(navigator.platform)
        ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0'
        : navigator.platform && /Mac/i.test(navigator.platform)
          ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0'
          : 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
    webFrame
      .executeJavaScript(
        `(() => {
          try {
            Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined, configurable: true });
            Object.defineProperty(Navigator.prototype, 'vendor', { get: () => '', configurable: true });
            if (!/Firefox\\//.test(navigator.userAgent)) {
              Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => ${JSON.stringify(firefoxUa)}, configurable: true });
              Object.defineProperty(Navigator.prototype, 'appVersion', { get: () => '5.0', configurable: true });
            }
          } catch {}
        })();`
      )
      .catch(() => {});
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
// so Android SMS (Google Messages), WhatsApp, Telegram, Discord & Gmail forward live alerts & MFA codes!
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
            }, '*');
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

window.addEventListener('DOMContentLoaded', () => {
  reportTitle();
  const titleEl = document.querySelector('title');
  if (titleEl) {
    const observer = new MutationObserver(() => reportTitle());
    observer.observe(titleEl, { subtree: true, characterData: true, childList: true });
  }
  setInterval(reportTitle, 3000);
});
