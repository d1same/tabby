// Minimal pass-through Service Worker enabling Chromium/Edge "Install as Desktop App" (standalone PWA window)
// without caching authenticated API calls, SSE streams, or live Selkies WebSockets.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  // Always let the browser handle network requests directly (zero stale session or stream cache)
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request));
  }
});
