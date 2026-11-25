import { ipcRenderer, webFrame } from 'electron';

// When running under Firefox Desktop UA (Google Sign-In session), remove Chromium-only
// navigator.userAgentData and vendor in the page's main world so there is no UA contradiction.
try {
  if (/Firefox\//.test(navigator.userAgent)) {
    webFrame
      .executeJavaScript(
        `(() => {
          try {
            Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined, configurable: true });
            Object.defineProperty(Navigator.prototype, 'vendor', { get: () => '', configurable: true });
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

// Intercept both window.Notification and ServiceWorkerRegistration.showNotification
// so Android SMS (Google Messages), WhatsApp, Telegram, Discord & Gmail forward live alerts & MFA codes!
try {
  const NativeNotification = window.Notification;
  if (NativeNotification) {
    const WrappedNotification = function (this: unknown, title: string, options?: NotificationOptions) {
      forwardNotification(title, options);
      return new NativeNotification(title, options);
    } as unknown as typeof Notification;

    WrappedNotification.prototype = NativeNotification.prototype;
    Object.defineProperty(WrappedNotification, 'permission', {
      get: () => NativeNotification.permission,
    });
    WrappedNotification.requestPermission = NativeNotification.requestPermission.bind(NativeNotification);

    Object.defineProperty(window, 'Notification', {
      value: WrappedNotification,
      configurable: true,
      writable: true,
    });
  }

  if (typeof ServiceWorkerRegistration !== 'undefined' && ServiceWorkerRegistration.prototype?.showNotification) {
    const origShow = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = function (title: string, options?: NotificationOptions) {
      forwardNotification(title, options);
      return origShow.call(this, title, options);
    };
  }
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
