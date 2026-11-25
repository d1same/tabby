import { ipcRenderer } from 'electron';

function extractBadgeFromTitle(title: string): { count: number; hasDot: boolean } {
  if (!title) return { count: 0, hasDot: false };
  // Matches patterns like "(3) WhatsApp", "(12) Inbox - Gmail", "[5] Slack"
  const numMatch = title.match(/^[\(\[](\d+)\+?[\)\]]/) || title.match(/\((\d+)\+?\)/);
  if (numMatch) {
    return { count: Number(numMatch[1]) || 0, hasDot: true };
  }
  // Matches bullet or asterisk unread markers like "• Discord", "* Slack"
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

window.addEventListener('DOMContentLoaded', () => {
  reportTitle();
  const titleEl = document.querySelector('title');
  if (titleEl) {
    const observer = new MutationObserver(() => reportTitle());
    observer.observe(titleEl, { subtree: true, characterData: true, childList: true });
  }
  setInterval(reportTitle, 3000);
});
