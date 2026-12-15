const $ = (id) => document.getElementById(id);

const BASE_DOC_TITLE = 'Tabby — Personal Workspace';

const state = {
  auth: null,
  streamActive: false,
  reconnectTimer: null,
  reconnectAttempt: 0,
  idleTimer: null,
  idleCheckInterval: null,
  lastActivityAt: Date.now(),
  lockInFlight: false,
  activeOsNotifications: new Set(),
  vaultFolder: 'all',
  vaultEventSource: null,
  notifEventSource: null,
  autoCopyMfa: localStorage.getItem('tabby_auto_copy_mfa') === 'true',
  autoDownloadToPc: localStorage.getItem('tabby_auto_download_pc') === 'true',
  activePicker: null,
  shareTargetPath: null,
  lastRemoteClipboard: '',
  lastRemoteImageBlob: null,
  lastRemoteImageUrl: null,
  dockPinned: false,
  audioMuted: false,
  micActive: false,
  unreadCount: 0,
  deferredInstallPrompt: null,
};

function postToSelkies(msg) {
  const frame = $('stream-frame');
  if (!frame || !state.streamActive) return false;
  try {
    frame.contentWindow?.postMessage(msg, window.location.origin);
    return true;
  } catch {
    return false;
  }
}

function updateAudioUi() {
  const btn = $('audio-toggle-btn');
  const label = $('audio-btn-label');
  if (!btn || !label) return;
  btn.classList.toggle('muted', state.audioMuted);
  btn.classList.toggle('active-live', !state.audioMuted);
  label.textContent = state.audioMuted ? 'Muted' : 'Sound On';
}

function updateMicUi() {
  const btn = $('mic-toggle-btn');
  const label = $('mic-btn-label');
  if (!btn || !label) return;
  btn.classList.toggle('active-live', state.micActive);
  label.textContent = state.micActive ? 'Mic Live' : 'Mic Off';
}

function updateUnreadBadge(count) {
  state.unreadCount = Math.max(0, count);
  document.title = state.unreadCount > 0 ? `(${state.unreadCount}) ${BASE_DOC_TITLE}` : BASE_DOC_TITLE;
  try {
    if (state.unreadCount > 0 && typeof navigator.setAppBadge === 'function') {
      void navigator.setAppBadge(state.unreadCount).catch(() => {});
    } else if (state.unreadCount === 0 && typeof navigator.clearAppBadge === 'function') {
      void navigator.clearAppBadge().catch(() => {});
    }
  } catch {
    // App Badging API unsupported in this browser
  }
}

function computeNormalizedDropPoint(clientX, clientY, fromIframe) {
  const frame = $('stream-frame');
  if (!frame) return { nx: 0.5, ny: 0.5 };
  if (fromIframe) {
    const w = Math.max(1, frame.clientWidth || window.innerWidth || 1);
    const h = Math.max(1, frame.clientHeight || window.innerHeight || 1);
    return {
      nx: Math.max(0, Math.min(1, clientX / w)),
      ny: Math.max(0, Math.min(1, clientY / h)),
    };
  }
  const rect = frame.getBoundingClientRect();
  const w = Math.max(1, rect.width || window.innerWidth || 1);
  const h = Math.max(1, rect.height || window.innerHeight || 1);
  return {
    nx: Math.max(0, Math.min(1, (clientX - rect.left) / w)),
    ny: Math.max(0, Math.min(1, (clientY - rect.top) / h)),
  };
}

function showToast(message, type = 'success') {
  const stack = $('toast-stack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3600);
}

function setEmptyMessage(container, text) {
  container.textContent = '';
  const el = document.createElement('div');
  el.className = 'empty-state';
  el.textContent = text;
  container.appendChild(el);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[i]}`;
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function isPortalInputFocused() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable;
}

function isWorkspaceInteractive() {
  if (!state.auth?.authenticated || state.auth?.locked || !state.streamActive) return false;
  if (!$('vault-drawer').classList.contains('hidden')) return false;
  if (!$('clipboard-modal').classList.contains('hidden')) return false;
  if (!$('share-modal').classList.contains('hidden')) return false;
  if (!$('security-modal').classList.contains('hidden')) return false;
  if (!$('alerts-modal').classList.contains('hidden')) return false;
  if (!$('local-picker-modal').classList.contains('hidden')) return false;
  return !isPortalInputFocused();
}

function focusStream() {
  const frame = $('stream-frame');
  if (!frame || !state.streamActive) return;
  try {
    frame.contentWindow?.focus();
  } catch {
    frame.focus();
  }
}

async function blobToPngBlob(blob) {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return new Promise((resolve, reject) => {
    canvas.toBlob((out) => (out ? resolve(out) : reject(new Error('Failed to encode PNG'))), 'image/png');
  });
}

async function pushTextToRemoteClipboard(text) {
  await apiJson('/api/clipboard/text', {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

async function pushImageToRemoteClipboard(imageBlob) {
  const pngBlob = await blobToPngBlob(imageBlob);
  const res = await fetch('/api/clipboard/image', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'image/png' },
    body: pngBlob,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to sync image clipboard');
  }
}

async function uploadAndPushFilesToRemoteClipboard(fileList) {
  if (!fileList || !fileList.length) return;
  const filesArr = Array.from(fileList);

  // Single image -> push directly as image/png to X11 clipboard so Ctrl+V pastes it inline
  if (filesArr.length === 1 && filesArr[0].type.startsWith('image/')) {
    showToast('Sending image to Tabby clipboard…');
    await pushImageToRemoteClipboard(filesArr[0]);
    focusStream();
    showToast('Image ready — press Ctrl+V in your chat!');
    return;
  }

  // Videos, PDFs, ZIPs, or multiple files -> upload to File Vault & load as X11 file URIs
  const uploaded = await uploadFiles(filesArr, false);
  if (uploaded && uploaded.length > 0) {
    await apiJson('/api/clipboard/files', {
      method: 'POST',
      body: JSON.stringify({ paths: uploaded.map((f) => f.path) }),
    });
    focusStream();
    showToast(`Uploaded ${uploaded.length} file(s) — press Ctrl+V in your chat (also in Shared Files/Uploads)`);
  }
}

async function dropFilesDirectly(fileList, nx = 0.5, ny = 0.5) {
  if (!fileList || !fileList.length) return;
  const filesArr = Array.from(fileList);
  const label = filesArr.length === 1 ? filesArr[0].name : `${filesArr.length} files`;

  const pill = $('drop-progress-pill');
  const progressLabel = $('drop-progress-label');
  const progressBar = $('drop-progress-bar');
  progressBar.style.width = '8%';
  progressLabel.textContent = `Uploading ${label}…`;
  pill.classList.remove('hidden');

  try {
    const uploaded = await uploadFilesWithProgress(filesArr, (pct) => {
      progressBar.style.width = `${Math.max(8, pct)}%`;
      progressLabel.textContent = pct >= 100 ? `Dropping ${label} into app…` : `Uploading ${label}… ${pct}%`;
    });
    if (!uploaded.length) {
      throw new Error('No files were uploaded');
    }
    if (!$('vault-drawer').classList.contains('hidden')) {
      refreshVault();
    }

    const dropRes = await apiJson('/api/files/drop', {
      method: 'POST',
      body: JSON.stringify({
        paths: uploaded.map((f) => f.path),
        nx,
        ny,
      }),
    }).catch(() => ({ dispatched: false }));

    if (dropRes.dispatched) {
      focusStream();
      showToast(`Dropped ${label} directly into your app!`);
      return;
    }

    // Seamless fallback if active view is a protected page (e.g. Google Sign-In) or core bridge is disconnected
    if (filesArr.length === 1 && filesArr[0].type.startsWith('image/')) {
      await pushImageToRemoteClipboard(filesArr[0]).catch(() => {});
    } else {
      await apiJson('/api/clipboard/files', {
        method: 'POST',
        body: JSON.stringify({ paths: uploaded.map((f) => f.path) }),
      }).catch(() => {});
    }
    focusStream();
    showToast(`Uploaded ${label} — press Ctrl+V in your app (saved in Shared Files/Uploads)`);
  } finally {
    pill.classList.add('hidden');
    progressBar.style.width = '0%';
  }
}

async function focusRemoteNotification(evt) {
  if (!evt?.serviceId) return;
  window.focus();
  updateUnreadBadge(0);
  await apiJson('/api/notifications/click', {
    method: 'POST',
    body: JSON.stringify({
      serviceId: evt.serviceId,
      notifId: evt.notifId,
    }),
  }).catch(() => {});
  focusStream();
}

function updateClipboardImagePreview(blob) {
  if (state.lastRemoteImageUrl) {
    URL.revokeObjectURL(state.lastRemoteImageUrl);
    state.lastRemoteImageUrl = null;
  }
  state.lastRemoteImageBlob = blob;
  const box = $('clipboard-image-box');
  if (!blob) {
    box.classList.add('hidden');
    return;
  }
  const url = URL.createObjectURL(blob);
  state.lastRemoteImageUrl = url;
  $('clipboard-image-preview').src = url;
  $('download-image-btn').href = url;
  box.classList.remove('hidden');
}

async function pullRemoteClipboardToLocal(showNotifications = false) {
  if (!state.auth?.authenticated || state.auth?.locked) return;
  try {
    const res = await fetch('/api/clipboard', { credentials: 'same-origin' });
    if (!res.ok) return;
    const kind = res.headers.get('x-tabby-clipboard-kind');
    if (kind === 'image') {
      const blob = await res.blob();
      updateClipboardImagePreview(blob);
      if (navigator.clipboard && window.ClipboardItem && document.hasFocus()) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          if (showNotifications) showToast('Copied image from Tabby to your device clipboard!');
          return;
        } catch {
          if (showNotifications) showToast('Image loaded in Clipboard panel — click Copy Image');
          return;
        }
      }
      if (showNotifications) showToast('Image pulled from Tabby!');
      return;
    }

    const data = await res.json().catch(() => ({ kind: 'empty' }));
    if (data.kind === 'text' && typeof data.text === 'string') {
      updateClipboardImagePreview(null);
      state.lastRemoteClipboard = data.text;
      $('clipboard-text').value = data.text;
      if (navigator.clipboard && document.hasFocus()) {
        try {
          await navigator.clipboard.writeText(data.text);
          if (showNotifications) showToast('Copied text from Tabby to your device clipboard!');
          return;
        } catch {
          // Browser restricted background clipboard write
        }
      }
      if (showNotifications) showToast('Text pulled from Tabby into Clipboard panel');
    } else {
      updateClipboardImagePreview(null);
      state.lastRemoteClipboard = '';
      $('clipboard-text').value = '';
      if (showNotifications) {
        showToast('Tabby clipboard is currently empty');
      }
    }
  } catch {
    // ignore transient sync failures
  }
}

function clearPortalClipboardState() {
  state.lastRemoteClipboard = '';
  $('clipboard-text').value = '';
  updateClipboardImagePreview(null);
}

function stopIdleTracking() {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
  if (state.idleCheckInterval) {
    clearInterval(state.idleCheckInterval);
    state.idleCheckInterval = null;
  }
}

function clearSensitivePortalState() {
  stopIdleTracking();
  clearPortalClipboardState();
  $('vault-list').textContent = '';
  $('alerts-history-list').textContent = '';
  $('users-list').textContent = '';
  $('notif-stack').textContent = '';
  $('share-url-output').textContent = '';
  $('share-result').classList.add('hidden');
  $('share-password').value = '';
  state.shareTargetPath = null;
  $('sec-current-pw').value = '';
  $('sec-new-pw').value = '';
  $('sec-new-pin').value = '';
  $('new-user-pw').value = '';
  for (const n of state.activeOsNotifications) {
    try {
      n.close();
    } catch {
      // ignore
    }
  }
  state.activeOsNotifications.clear();
}

function setAuthError(msg) {
  const el = $('auth-error');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function closeAllPortalOverlays() {
  $('vault-backdrop').classList.add('hidden');
  $('vault-drawer').classList.add('hidden');
  $('clipboard-modal').classList.add('hidden');
  $('share-modal').classList.add('hidden');
  $('security-modal').classList.add('hidden');
  $('alerts-modal').classList.add('hidden');
  $('drop-overlay').classList.add('hidden');
}

function renderAuthState(auth) {
  state.auth = auth;
  const screen = $('auth-screen');
  const setupForm = $('setup-form');
  const loginForm = $('login-form');
  const unlockForm = $('unlock-form');
  const pangolinBadge = $('pangolin-badge');

  setupForm.classList.add('hidden');
  loginForm.classList.add('hidden');
  unlockForm.classList.add('hidden');
  setAuthError('');

  if (auth.pangolinUser) {
    pangolinBadge.textContent = `Protected by Pangolin • ${auth.pangolinUser}`;
    pangolinBadge.classList.remove('hidden');
  } else {
    pangolinBadge.classList.add('hidden');
  }

  if (auth.needsSetup) {
    closeAllPortalOverlays();
    clearSensitivePortalState();
    $('auth-heading').textContent = 'Set up your Tabby Admin Account';
    $('auth-description').textContent = auth.setupTokenRequired
      ? 'Remote first-run setup requires the one-time Setup Token printed in your Tabby container logs (or /data/config/.setup-token).'
      : 'Create your admin username and master password. You can add additional user logins anytime in Security.';
    $('setup-token-field').classList.toggle('hidden', !auth.setupTokenRequired);
    $('setup-token').required = Boolean(auth.setupTokenRequired);
    setupForm.classList.remove('hidden');
    screen.classList.remove('hidden');
    $('dock-anchor').classList.add('hidden');
    disconnectStream();
    $('setup-username').focus();
    return;
  }

  if (!auth.authenticated) {
    closeAllPortalOverlays();
    clearSensitivePortalState();
    $('auth-heading').textContent = auth.mode === 'pangolin' ? 'Pangolin Authentication Required' : 'Sign in to Tabby';
    $('auth-description').textContent =
      auth.mode === 'pangolin'
        ? 'Direct access without a verified Pangolin identity header is blocked. Open Tabby through your Pangolin domain.'
        : 'Sign in with your Tabby account to resume Telegram, WhatsApp, Gmail, SMS, Discord & Home Assistant.';
    if (auth.mode !== 'pangolin') {
      loginForm.classList.remove('hidden');
      $('login-username').focus();
    }
    screen.classList.remove('hidden');
    $('dock-anchor').classList.add('hidden');
    disconnectStream();
    disconnectFileEvents();
    disconnectNotificationEvents();
    return;
  }

  if (auth.locked) {
    closeAllPortalOverlays();
    clearSensitivePortalState();
    $('auth-heading').textContent = 'Workspace Locked';
    $('auth-description').textContent =
      'Your apps remain running safely in Docker. Enter your PIN or account password to resume.';
    unlockForm.classList.remove('hidden');
    screen.classList.remove('hidden');
    $('dock-anchor').classList.add('hidden');
    disconnectStream();
    disconnectFileEvents();
    disconnectNotificationEvents();
    $('unlock-secret').focus();
    return;
  }

  $('dock-user-label').textContent = auth.username ? `Tabby (${auth.username})` : 'Tabby';
  $('admin-users-section').classList.toggle('hidden', auth.role !== 'admin');
  screen.classList.add('hidden');
  $('dock-anchor').classList.remove('hidden');
  resetIdleTimer();
  connectStream();
  connectFileEvents();
  connectNotificationEvents();
  updateNotificationPermissionUi();
}

function setStatusDot(mode) {
  const dot = $('status-dot');
  dot.className = `status-dot ${mode}`;
}

function showConnectBanner(title, detail, showRetry = false) {
  $('connect-title').textContent = title;
  $('connect-detail').textContent = detail;
  $('connect-spinner').classList.toggle('hidden', showRetry);
  $('reconnect-btn').classList.toggle('hidden', !showRetry);
  $('connect-banner').classList.remove('hidden');
}

function hideConnectBanner() {
  $('connect-banner').classList.add('hidden');
}

let lastAuthRecheckAt = 0;
async function recheckAuthAfterDisconnect() {
  const now = Date.now();
  if (now - lastAuthRecheckAt < 3000) return;
  lastAuthRecheckAt = now;
  try {
    const status = await apiJson('/api/auth/status');
    if (!status.authenticated || status.locked) {
      renderAuthState(status);
    }
  } catch {
    // gateway temporarily unreachable; browser SSE will retry
  }
}

function wireStreamFrameBridge(frame) {
  try {
    const win = frame.contentWindow;
    if (!win || win.__tabbyBridged) return;
    win.__tabbyBridged = true;

    ['pointerdown', 'keydown', 'wheel'].forEach((evt) => {
      win.addEventListener(evt, () => resetIdleTimer(), { passive: true });
    });

    // Prevent mouse side buttons (Back/Forward: buttons 3 & 4) from navigating the host browser tab away
    ['mousedown', 'mouseup', 'auxclick'].forEach((evt) => {
      win.addEventListener(
        evt,
        (e) => {
          if (e.button === 3 || e.button === 4) {
            e.preventDefault();
          }
        },
        true
      );
    });

    // Sync dock Sound & Mic buttons if toggled inside Selkies' own side panel
    win.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin || !e.data || typeof e.data !== 'object') return;
      if (e.data.type === 'pipelineStatusUpdate') {
        if (typeof e.data.audio === 'boolean') {
          state.audioMuted = !e.data.audio;
          updateAudioUi();
        }
        if (typeof e.data.microphone === 'boolean') {
          state.micActive = e.data.microphone;
          updateMicUi();
        }
      }
    });

    win.addEventListener(
      'keydown',
      (e) => {
        if (!state.auth?.authenticated || state.auth?.locked) return;
        const mod = e.ctrlKey || e.metaKey;
        const key = (e.key || '').toLowerCase();
        if (mod && e.shiftKey && key === 'l') {
          e.preventDefault();
          lockWorkspace();
        } else if (mod && e.shiftKey && key === 'u') {
          e.preventDefault();
          if ($('vault-drawer').classList.contains('hidden')) openVaultDrawer();
          else closeVaultDrawer();
        }
      },
      true
    );

    // True native drag-and-drop over the Selkies iframe directly into the active remote app at cursor coordinates
    let iframeDragCounter = 0;
    win.addEventListener('dragenter', (e) => {
      if (!state.auth?.authenticated || state.auth?.locked) return;
      if (!e.dataTransfer?.types?.includes('Files')) return;
      iframeDragCounter += 1;
      $('drop-overlay').classList.remove('hidden');
    });
    win.addEventListener('dragover', (e) => {
      if (!state.auth?.authenticated || state.auth?.locked) return;
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
      }
    });
    win.addEventListener('dragleave', () => {
      iframeDragCounter = Math.max(0, iframeDragCounter - 1);
      if (iframeDragCounter === 0) $('drop-overlay').classList.add('hidden');
    });
    win.addEventListener('dragend', () => {
      iframeDragCounter = 0;
      $('drop-overlay').classList.add('hidden');
    });
    win.addEventListener('drop', async (e) => {
      iframeDragCounter = 0;
      $('drop-overlay').classList.add('hidden');
      if (!state.auth?.authenticated || state.auth?.locked) return;
      if (e.dataTransfer?.files?.length) {
        e.preventDefault();
        const { nx, ny } = computeNormalizedDropPoint(e.clientX, e.clientY, true);
        try {
          await dropFilesDirectly(e.dataTransfer.files, nx, ny);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });
  } catch {
    // ignore cross-document errors during navigation
  }
}

function disconnectStream() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  state.streamActive = false;
  state.audioMuted = false;
  state.micActive = false;
  updateAudioUi();
  updateMicUi();
  const frame = $('stream-frame');
  if (frame) {
    frame.onload = null;
    frame.src = 'about:blank';
  }
}

function connectStream() {
  if (state.streamActive) return;
  if (!state.auth || !state.auth.authenticated || state.auth.locked) return;

  const frame = $('stream-frame');
  state.streamActive = true;
  setStatusDot('connecting');
  showConnectBanner(
    'Connecting to your 60fps workspace…',
    'Starting Selkies H.264 video & audio stream for your live Telegram, WhatsApp, Gmail, SMS, Discord & Home Assistant session.'
  );

  frame.onload = () => {
    if (!state.streamActive) return;
    let bodyText = '';
    try {
      bodyText = frame.contentDocument?.body?.textContent || '';
    } catch {
      bodyText = '';
    }

    // Retry smoothly if Selkies is still finishing container startup (gateway 503 placeholder)
    if (bodyText.includes('Starting 60fps Selkies display engine')) {
      state.reconnectAttempt += 1;
      const delayMs = Math.min(5_000, 1200 + state.reconnectAttempt * 400);
      showConnectBanner(
        'Starting 60fps display engine…',
        'Warming up Selkies video & audio — connecting automatically in a moment.',
        state.reconnectAttempt > 6
      );
      state.reconnectTimer = setTimeout(() => {
        if (!state.streamActive) return;
        frame.src = `/stream/?t=${Date.now()}`;
      }, delayMs);
      return;
    }

    state.reconnectAttempt = 0;
    setStatusDot('connected');
    hideConnectBanner();
    wireStreamFrameBridge(frame);
    focusStream();
  };

  frame.src = '/stream/';
}

// Idle Auto-Lock (wall-clock based so sleep/background-tab throttling cannot bypass auto-lock)
function checkIdleExpired() {
  const mins = state.auth?.idleLockMinutes ?? 0;
  if (!mins || mins <= 0 || !state.auth?.authenticated || state.auth?.locked) return false;
  if (Date.now() - state.lastActivityAt >= mins * 60_000) {
    void lockWorkspace();
    return true;
  }
  return false;
}

function resetIdleTimer() {
  stopIdleTracking();
  const mins = state.auth?.idleLockMinutes ?? 0;
  if (!mins || mins <= 0 || !state.auth?.authenticated || state.auth?.locked) return;
  state.lastActivityAt = Date.now();
  state.idleTimer = setTimeout(() => {
    void checkIdleExpired();
  }, mins * 60_000);
  state.idleCheckInterval = setInterval(() => {
    checkIdleExpired();
  }, 15_000);
}

['pointerdown', 'keydown', 'wheel'].forEach((evt) => {
  window.addEventListener(evt, () => resetIdleTimer(), { passive: true });
});

async function lockWorkspace() {
  if (!state.auth?.authenticated || state.auth?.locked || state.lockInFlight) return;
  state.lockInFlight = true;
  try {
    await apiJson('/api/auth/lock', { method: 'POST' });
    const status = await apiJson('/api/auth/status');
    renderAuthState(status);
  } catch (err) {
    // Fail-closed locally even if the network/gateway is unreachable
    renderAuthState({ ...(state.auth || {}), authenticated: true, locked: true });
    showToast(err.message || 'Workspace locked locally', 'error');
  } finally {
    state.lockInFlight = false;
  }
}

// Admin Users Management
async function refreshUsersList() {
  if (state.auth?.role !== 'admin') return;
  const list = $('users-list');
  try {
    const data = await apiJson('/api/users');
    list.textContent = '';
    for (const u of data.users || []) {
      const row = document.createElement('div');
      row.className = 'file-row';

      const meta = document.createElement('div');
      meta.className = 'file-meta';
      const nameEl = document.createElement('div');
      nameEl.className = 'file-name';
      nameEl.textContent = `${u.username} (${u.role})${u.disabled ? ' — Disabled' : ''}`;
      const det = document.createElement('div');
      det.className = 'file-details';
      det.textContent = u.lastLoginAt
        ? `Last login: ${new Date(u.lastLoginAt).toLocaleString()}`
        : 'Never signed in yet';
      meta.append(nameEl, det);

      const actions = document.createElement('div');
      actions.className = 'file-actions';

      if (u.username !== state.auth?.username) {
        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'btn btn-secondary btn-sm';
        toggleBtn.textContent = u.disabled ? 'Enable' : 'Disable';
        toggleBtn.addEventListener('click', async () => {
          try {
            await apiJson(`/api/users/${encodeURIComponent(u.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ disabled: !u.disabled }),
            });
            showToast(`${u.username} ${u.disabled ? 'enabled' : 'disabled & signed out'}`);
            refreshUsersList();
          } catch (err) {
            showToast(err.message, 'error');
          }
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-danger btn-sm';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Delete user "${u.username}"?`)) return;
          try {
            await apiJson(`/api/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' });
            showToast(`Deleted user ${u.username}`);
            refreshUsersList();
          } catch (err) {
            showToast(err.message, 'error');
          }
        });
        actions.append(toggleBtn, delBtn);
      }

      row.append(meta, actions);
      list.appendChild(row);
    }
  } catch (err) {
    setEmptyMessage(list, err.message);
  }
}

// File Vault & Local-Computer File Picker / Auto-Download Bridge
function closeLocalPickerUi() {
  state.activePicker = null;
  $('local-picker-modal').classList.add('hidden');
  $('local-picker-progress-wrap').classList.add('hidden');
  $('local-picker-progress-bar').style.width = '0%';
  $('local-picker-browse-btn').disabled = false;
}

async function cancelLocalFilePicker() {
  const active = state.activePicker;
  closeLocalPickerUi();
  focusStream();
  if (active?.requestId) {
    await apiJson(`/api/file-picker/${encodeURIComponent(active.requestId)}/cancel`, {
      method: 'POST',
    }).catch(() => {});
  }
}

function uploadFilesWithProgress(fileList, onProgress) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const file of fileList) {
      form.append('files', file, file.name);
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files/upload?folder=Uploads');
    xhr.withCredentials = true;
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && typeof onProgress === 'function') {
        onProgress(Math.round((evt.loaded / evt.total) * 100));
      }
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data.files || []);
      } else {
        reject(new Error(data.error || `Upload failed (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('Network error while uploading file'));
    xhr.send(form);
  });
}

async function completeLocalFilePicker(fileList) {
  const active = state.activePicker;
  if (!active || !fileList || !fileList.length) return;
  const filesArr = active.multiple ? Array.from(fileList) : [fileList[0]];

  $('local-picker-browse-btn').disabled = true;
  $('local-picker-progress-wrap').classList.remove('hidden');
  $('local-picker-progress-bar').style.width = '5%';
  $('local-picker-progress-label').textContent =
    filesArr.length === 1 ? `Uploading ${filesArr[0].name}…` : `Uploading ${filesArr.length} files…`;

  try {
    const uploaded = await uploadFilesWithProgress(filesArr, (pct) => {
      $('local-picker-progress-bar').style.width = `${Math.max(5, pct)}%`;
      $('local-picker-progress-label').textContent =
        pct >= 100 ? `Attaching to ${active.serviceName}…` : `Uploading… ${pct}%`;
    });
    if (!uploaded.length) {
      throw new Error('No files were uploaded');
    }
    await apiJson(`/api/file-picker/${encodeURIComponent(active.requestId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ paths: uploaded.map((f) => f.path) }),
    });
    const label = uploaded.length === 1 ? uploaded[0].name : `${uploaded.length} files`;
    closeLocalPickerUi();
    focusStream();
    showToast(`Attached ${label} to ${active.serviceName}!`);
  } catch (err) {
    $('local-picker-browse-btn').disabled = false;
    $('local-picker-progress-wrap').classList.add('hidden');
    showToast(err.message, 'error');
  }
}

function openLocalFilePicker(evt) {
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (state.activePicker && state.activePicker.requestId && state.activePicker.requestId !== evt.requestId) {
    showToast('Another file attachment dialog is already open — finish or cancel it first', 'error');
    return;
  }
  state.activePicker = evt;

  const input = $('local-picker-input');
  input.multiple = Boolean(evt.multiple);
  input.accept = evt.accept || '';
  input.value = '';

  const serviceLabel = evt.serviceName || 'Tabby';
  const originSuffix = evt.origin ? ` (${evt.origin})` : '';
  $('local-picker-title').textContent = `Attach ${evt.multiple ? 'Files' : 'File'} to ${serviceLabel}`;
  $('local-picker-desc').textContent = `Choose ${evt.multiple ? 'one or more files' : 'a file'} directly from your computer — it will upload and attach straight into ${serviceLabel}${originSuffix}.`;
  $('local-picker-progress-wrap').classList.add('hidden');
  $('local-picker-progress-bar').style.width = '0%';
  $('local-picker-browse-btn').disabled = false;
  $('local-picker-modal').classList.remove('hidden');

  // Immediately invoke native OS File Explorer while user-click activation from the stream iframe is active
  try {
    input.click();
  } catch {
    // Fallback modal with Browse This Computer button is already visible
  }
}

function triggerLocalDownload(evt) {
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (!state.autoDownloadToPc) {
    showToast(`Downloaded "${evt.fileName}" into File Vault`);
    return;
  }
  const link = document.createElement('a');
  link.href = `/api/files/download?path=${encodeURIComponent(evt.path)}`;
  link.download = evt.fileName || '';
  link.className = 'hidden';
  document.body.appendChild(link);
  link.click();
  link.remove();
  showToast(`Saved "${evt.fileName}" to your computer!`);
}

function disconnectFileEvents() {
  if (state.vaultEventSource) {
    state.vaultEventSource.close();
    state.vaultEventSource = null;
  }
  closeLocalPickerUi();
}

function connectFileEvents() {
  const autoDlToggle = $('auto-download-toggle');
  if (autoDlToggle) autoDlToggle.checked = state.autoDownloadToPc;
  if (state.vaultEventSource) return;

  const es = new EventSource('/api/files/events');
  es.addEventListener('files', () => {
    if (!$('vault-drawer').classList.contains('hidden')) {
      refreshVault();
    }
  });
  es.addEventListener('file-picker', (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      openLocalFilePicker(evt);
    } catch {
      // ignore malformed picker event
    }
  });
  es.addEventListener('file-picker-closed', (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      if (state.activePicker?.requestId === evt.requestId) {
        closeLocalPickerUi();
      }
    } catch {
      // ignore
    }
  });
  es.addEventListener('download-ready', (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      triggerLocalDownload(evt);
    } catch {
      // ignore
    }
  });
  es.addEventListener('clipboard-cleared', () => {
    clearPortalClipboardState();
    if (navigator.clipboard?.writeText && document.hasFocus()) {
      void navigator.clipboard.writeText('').catch(() => {});
    }
  });
  es.onerror = () => {
    // Re-check auth state in case session was locked/revoked on another device
    recheckAuthAfterDisconnect();
  };
  state.vaultEventSource = es;
}

$('auto-download-toggle').addEventListener('change', (e) => {
  state.autoDownloadToPc = Boolean(e.target.checked);
  localStorage.setItem('tabby_auto_download_pc', String(state.autoDownloadToPc));
  showToast(
    state.autoDownloadToPc
      ? 'Remote downloads will auto-save to your computer'
      : 'Remote downloads will stay in File Vault until saved'
  );
});

$('local-picker-browse-btn').addEventListener('click', () => {
  $('local-picker-input').click();
});
$('local-picker-dropzone').addEventListener('click', () => {
  if (!$('local-picker-browse-btn').disabled) {
    $('local-picker-input').click();
  }
});
$('local-picker-dropzone').addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
  }
});
$('local-picker-dropzone').addEventListener('drop', (e) => {
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    e.stopPropagation();
    completeLocalFilePicker(e.dataTransfer.files);
  }
});
$('local-picker-input').addEventListener('change', (e) => {
  if (e.target.files && e.target.files.length > 0) {
    completeLocalFilePicker(e.target.files);
  }
});
$('local-picker-input').addEventListener('cancel', () => {
  cancelLocalFilePicker();
});
$('cancel-local-picker-btn').addEventListener('click', () => {
  cancelLocalFilePicker();
});

async function refreshVault() {
  const list = $('vault-list');
  try {
    if (state.vaultFolder === 'shares') {
      const data = await apiJson('/api/shares');
      renderSharesList(data.shares || []);
      return;
    }
    const query = state.vaultFolder === 'all' ? '' : `?folder=${encodeURIComponent(state.vaultFolder)}`;
    const data = await apiJson(`/api/files${query}`);
    renderFilesList(data.files || []);
  } catch (err) {
    setEmptyMessage(list, err.message);
  }
}

function renderFilesList(items) {
  const list = $('vault-list');
  list.textContent = '';
  if (!items.length) {
    setEmptyMessage(
      list,
      'No files here yet. Drop files anywhere on this window or download something inside WhatsApp, Telegram, Discord, or Gmail.'
    );
    return;
  }

  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'file-row';

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'file-name';
    nameEl.title = item.path;
    nameEl.textContent = item.name;
    const detailsEl = document.createElement('div');
    detailsEl.className = 'file-details';
    detailsEl.textContent = `${item.folder} • ${formatBytes(item.size)} • ${new Date(item.modifiedAt).toLocaleString()}`;
    meta.append(nameEl, detailsEl);

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    const pasteBtn = document.createElement('button');
    pasteBtn.className = 'btn btn-primary btn-sm';
    pasteBtn.textContent = 'Paste';
    pasteBtn.title = 'Load into Tabby clipboard so Ctrl+V attaches it in your chat';
    pasteBtn.addEventListener('click', async () => {
      try {
        await apiJson('/api/clipboard/files', {
          method: 'POST',
          body: JSON.stringify({ paths: [item.path] }),
        });
        closeVaultDrawer();
        focusStream();
        showToast(`Loaded "${item.name}" — press Ctrl+V in your chat!`);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    const dlBtn = document.createElement('a');
    dlBtn.className = 'btn btn-secondary btn-sm';
    dlBtn.href = `/api/files/download?path=${encodeURIComponent(item.path)}`;
    dlBtn.textContent = 'Save';
    dlBtn.title = 'Download to this device';

    const shareBtn = document.createElement('button');
    shareBtn.className = 'btn btn-secondary btn-sm';
    shareBtn.textContent = 'Share';
    shareBtn.addEventListener('click', () => openShareModal(item));

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-ghost btn-sm';
    delBtn.textContent = '×';
    delBtn.title = 'Delete file';
    delBtn.addEventListener('click', async () => {
      if (!confirm(`Delete "${item.name}" from File Vault?`)) return;
      try {
        await apiJson(`/api/files?path=${encodeURIComponent(item.path)}`, { method: 'DELETE' });
        showToast(`Deleted ${item.name}`);
        refreshVault();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    actions.append(pasteBtn, dlBtn, shareBtn, delBtn);
    row.append(meta, actions);
    list.appendChild(row);
  }
}

function renderSharesList(shares) {
  const list = $('vault-list');
  list.textContent = '';
  if (!shares.length) {
    setEmptyMessage(list, 'No active share links. Click "Share" on any file to create an expiring link.');
    return;
  }

  for (const s of shares) {
    const row = document.createElement('div');
    row.className = 'file-row';

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'file-name';
    nameEl.textContent = s.fileName;
    const exp = s.expiresAt ? `Expires ${new Date(s.expiresAt).toLocaleString()}` : 'No expiry';
    const detailsEl = document.createElement('div');
    detailsEl.className = 'file-details';
    detailsEl.textContent = `${exp} • ${s.downloadCount}${s.maxDownloads ? '/' + s.maxDownloads : ''} downloads${s.hasPassword ? ' • Protected' : ''}`;
    meta.append(nameEl, detailsEl);

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn btn-secondary btn-sm';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      await navigator.clipboard?.writeText(s.shareUrl).catch(() => {});
      await pushTextToRemoteClipboard(s.shareUrl).catch(() => {});
      showToast('Share link copied to clipboard & Tabby!');
    });

    const revokeBtn = document.createElement('button');
    revokeBtn.className = 'btn btn-danger btn-sm';
    revokeBtn.textContent = 'Revoke';
    revokeBtn.addEventListener('click', async () => {
      try {
        await apiJson(`/api/shares/${encodeURIComponent(s.token)}`, { method: 'DELETE' });
        showToast('Share link revoked');
        refreshVault();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    actions.append(copyBtn, revokeBtn);
    row.append(meta, actions);
    list.appendChild(row);
  }
}

async function uploadFiles(fileList, announce = true) {
  if (!fileList || !fileList.length) return [];
  const form = new FormData();
  for (const file of fileList) {
    form.append('files', file, file.name);
  }
  if (announce) showToast(`Uploading ${fileList.length} file(s) to Tabby…`);
  try {
    const res = await fetch('/api/files/upload?folder=Uploads', {
      method: 'POST',
      credentials: 'same-origin',
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    const uploaded = data.files || [];
    if (announce) {
      const names = uploaded.map((f) => f.name).join(', ');
      showToast(`Uploaded: ${names || 'Done'} — ready in Shared Files/Uploads`);
    }
    refreshVault();
    return uploaded;
  } catch (err) {
    showToast(err.message, 'error');
    return [];
  }
}

function openVaultDrawer() {
  $('vault-backdrop').classList.remove('hidden');
  $('vault-drawer').classList.remove('hidden');
  refreshVault();
}

function closeVaultDrawer() {
  $('vault-backdrop').classList.add('hidden');
  $('vault-drawer').classList.add('hidden');
  focusStream();
}

function openShareModal(fileItem) {
  state.shareTargetPath = fileItem.path;
  $('share-file-label').textContent = `Sharing: ${fileItem.name} (${formatBytes(fileItem.size)})`;
  $('share-result').classList.add('hidden');
  $('share-password').value = '';
  $('share-max-dl').value = '';
  $('share-modal').classList.remove('hidden');
}

// Auth Events
$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setAuthError('');
  const username = $('setup-username').value;
  const password = $('setup-password').value;
  const confirmPw = $('setup-confirm').value;
  const pin = $('setup-pin').value;
  const setupToken = $('setup-token').value.trim();
  if (password !== confirmPw) {
    setAuthError('Passwords do not match.');
    return;
  }
  try {
    const data = await apiJson('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        pin: pin || undefined,
        setupToken: setupToken || undefined,
      }),
    });
    $('setup-password').value = '';
    $('setup-confirm').value = '';
    $('setup-pin').value = '';
    $('setup-token').value = '';
    renderAuthState(data.status);
    showToast('Tabby Admin account created!');
  } catch (err) {
    setAuthError(err.message);
  }
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setAuthError('');
  try {
    const data = await apiJson('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('login-username').value,
        password: $('login-password').value,
      }),
    });
    $('login-password').value = '';
    renderAuthState(data.status);
  } catch (err) {
    setAuthError(err.message);
  }
});

$('unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setAuthError('');
  try {
    await apiJson('/api/auth/unlock', {
      method: 'POST',
      body: JSON.stringify({ secret: $('unlock-secret').value }),
    });
    $('unlock-secret').value = '';
    const status = await apiJson('/api/auth/status');
    renderAuthState(status);
  } catch (err) {
    setAuthError(err.message);
  }
});

$('dock-pin-btn').addEventListener('click', () => {
  state.dockPinned = !state.dockPinned;
  $('portal-dock').classList.toggle('pinned', state.dockPinned);
  $('portal-dock').classList.toggle('tucked', !state.dockPinned);
});

$('open-vault-btn').addEventListener('click', openVaultDrawer);
$('close-vault-btn').addEventListener('click', closeVaultDrawer);
$('vault-backdrop').addEventListener('click', closeVaultDrawer);

$('vault-file-input').addEventListener('change', (e) => {
  uploadFiles(e.target.files);
  e.target.value = '';
});

document.querySelectorAll('.tab-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-chip').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.vaultFolder = btn.dataset.folder;
    refreshVault();
  });
});

$('audio-toggle-btn').addEventListener('click', () => {
  state.audioMuted = !state.audioMuted;
  if (!state.audioMuted) {
    postToSelkies({ type: 'pipelineControl', pipeline: 'audio', enabled: true });
  }
  postToSelkies({ type: 'setMute', value: state.audioMuted });
  updateAudioUi();
  focusStream();
  showToast(state.audioMuted ? 'Workspace sound muted' : 'Workspace sound enabled');
});

$('mic-toggle-btn').addEventListener('click', () => {
  state.micActive = !state.micActive;
  postToSelkies({ type: 'pipelineControl', pipeline: 'microphone', enabled: state.micActive });
  updateMicUi();
  focusStream();
  showToast(
    state.micActive
      ? 'Microphone live — voice messages & calls can use your mic'
      : 'Microphone muted'
  );
});

const RDP_LOCKED_KEYS = [
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'Tab',
  'KeyW',
  'KeyT',
  'KeyN',
  'Escape',
];

async function toggleRdpFullscreen() {
  if (!document.fullscreenElement) {
    try {
      await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' });
    } catch {
      await document.documentElement.requestFullscreen?.().catch(() => {});
    }
  } else {
    await document.exitFullscreen?.().catch(() => {});
  }
}

$('fullscreen-btn').addEventListener('click', () => {
  void toggleRdpFullscreen();
});

document.addEventListener('fullscreenchange', () => {
  const inFs = Boolean(document.fullscreenElement);
  const label = $('fullscreen-btn-label');
  const btn = $('fullscreen-btn');
  if (label) label.textContent = inFs ? 'Exit RDP' : 'Fullscreen';
  if (btn) btn.classList.toggle('active-live', inFs);
  if (inFs) {
    if (navigator.keyboard && typeof navigator.keyboard.lock === 'function') {
      navigator.keyboard
        .lock(RDP_LOCKED_KEYS)
        .then(() => {
          showToast('RDP Fullscreen active — hold Esc to exit (Ctrl+W, Ctrl+Tab & Esc stay inside Tabby)');
        })
        .catch(() => {});
    }
    focusStream();
  } else if (navigator.keyboard && typeof navigator.keyboard.unlock === 'function') {
    try {
      navigator.keyboard.unlock();
    } catch {
      // ignore
    }
  }
});

$('install-app-btn').addEventListener('click', async () => {
  const promptEvt = state.deferredInstallPrompt;
  if (!promptEvt) return;
  state.deferredInstallPrompt = null;
  try {
    promptEvt.prompt();
    const choice = await promptEvt.userChoice;
    if (choice?.outcome === 'accepted') {
      $('install-app-btn').classList.add('hidden');
      showToast('Installing Tabby as a standalone desktop app…');
    }
  } catch {
    // ignore cancelled prompt
  }
});

$('lock-btn').addEventListener('click', lockWorkspace);
$('reconnect-btn').addEventListener('click', () => {
  disconnectStream();
  connectStream();
});

// Clipboard Modal
$('open-clipboard-btn').addEventListener('click', async () => {
  $('clipboard-modal').classList.remove('hidden');
  await pullRemoteClipboardToLocal(false);
});
$('close-clipboard-btn').addEventListener('click', () => {
  $('clipboard-modal').classList.add('hidden');
  focusStream();
});
$('clipboard-modal').addEventListener('click', (e) => {
  if (e.target === $('clipboard-modal')) {
    $('clipboard-modal').classList.add('hidden');
    focusStream();
  }
});
$('pull-remote-btn').addEventListener('click', () => pullRemoteClipboardToLocal(true));
$('push-remote-btn').addEventListener('click', async () => {
  const text = $('clipboard-text').value;
  try {
    await pushTextToRemoteClipboard(text);
    showToast('Clipboard pushed to Tabby — press Ctrl+V inside your app!');
    $('clipboard-modal').classList.add('hidden');
    focusStream();
  } catch (err) {
    showToast(err.message, 'error');
  }
});
$('copy-local-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('clipboard-text').value);
    showToast('Copied text to your device clipboard');
  } catch {
    $('clipboard-text').select();
    document.execCommand('copy');
    showToast('Copied text to local clipboard');
  }
});
$('copy-image-local-btn').addEventListener('click', async () => {
  if (!state.lastRemoteImageBlob) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': state.lastRemoteImageBlob })]);
    showToast('Copied image to your device clipboard!');
  } catch {
    showToast('Browser blocked direct image copy — click Save PNG instead', 'error');
  }
});

// Allow pasting screenshots, images, or video files directly inside Clipboard textarea!
$('clipboard-text').addEventListener('paste', async (e) => {
  const files = e.clipboardData?.files;
  if (files && files.length > 0) {
    e.preventDefault();
    try {
      await uploadAndPushFilesToRemoteClipboard(files);
      $('clipboard-modal').classList.add('hidden');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Share Modal
$('close-share-btn').addEventListener('click', () => $('share-modal').classList.add('hidden'));
$('share-modal').addEventListener('click', (e) => {
  if (e.target === $('share-modal')) $('share-modal').classList.add('hidden');
});
$('share-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.shareTargetPath) return;
  try {
    const expiresVal = Number($('share-expiry').value);
    const maxDlRaw = $('share-max-dl').value.trim();
    const password = $('share-password').value;
    const data = await apiJson('/api/shares', {
      method: 'POST',
      body: JSON.stringify({
        filePath: state.shareTargetPath,
        expiresInMinutes: expiresVal > 0 ? expiresVal : null,
        maxDownloads: maxDlRaw ? Number(maxDlRaw) : null,
        password: password || undefined,
      }),
    });
    $('share-url-output').textContent = data.share.shareUrl;
    $('share-result').classList.remove('hidden');
    await pushTextToRemoteClipboard(data.share.shareUrl).catch(() => {});
    showToast('Share link created & copied to Tabby clipboard!');
  } catch (err) {
    showToast(err.message, 'error');
  }
});
$('copy-share-url-btn').addEventListener('click', async () => {
  const url = $('share-url-output').textContent;
  await navigator.clipboard?.writeText(url).catch(() => {});
  showToast('Share URL copied!');
});

// Security & Users Modal
$('settings-btn').addEventListener('click', () => {
  $('security-modal').classList.remove('hidden');
  refreshUsersList();
});
$('close-security-btn').addEventListener('click', () => $('security-modal').classList.add('hidden'));
$('security-modal').addEventListener('click', (e) => {
  if (e.target === $('security-modal')) $('security-modal').classList.add('hidden');
});
$('credentials-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await apiJson('/api/auth/credentials', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: $('sec-current-pw').value,
        newPassword: $('sec-new-pw').value || undefined,
        newPin: $('sec-new-pin').value || undefined,
      }),
    });
    $('sec-current-pw').value = '';
    $('sec-new-pw').value = '';
    $('sec-new-pin').value = '';
    $('security-modal').classList.add('hidden');
    showToast('Credentials updated — other sessions revoked');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

$('create-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await apiJson('/api/users', {
      method: 'POST',
      body: JSON.stringify({
        username: $('new-user-name').value,
        password: $('new-user-pw').value,
        role: $('new-user-role').value,
      }),
    });
    $('new-user-name').value = '';
    $('new-user-pw').value = '';
    showToast(`Created user "${res.user.username}"`);
    refreshUsersList();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

$('logout-btn').addEventListener('click', async () => {
  try {
    await apiJson('/api/auth/logout', { method: 'POST' });
    $('security-modal').classList.add('hidden');
    const status = await apiJson('/api/auth/status');
    renderAuthState(status);
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Global Drag & Drop to Upload into File Vault + Load into Tabby Clipboard!
let dragCounter = 0;
window.addEventListener('dragenter', (e) => {
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragCounter += 1;
  $('drop-overlay').classList.remove('hidden');
});
window.addEventListener('dragover', (e) => {
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
  }
});
window.addEventListener('dragleave', () => {
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) $('drop-overlay').classList.add('hidden');
});
window.addEventListener('dragend', () => {
  dragCounter = 0;
  $('drop-overlay').classList.add('hidden');
});
window.addEventListener('blur', () => {
  dragCounter = 0;
  $('drop-overlay').classList.add('hidden');
});
window.addEventListener('drop', async (e) => {
  dragCounter = 0;
  $('drop-overlay').classList.add('hidden');
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    const drawer = $('vault-drawer');
    if (drawer && !drawer.classList.contains('hidden')) {
      await uploadFiles(e.dataTransfer.files);
      return;
    }
    if (!isWorkspaceInteractive()) {
      return;
    }
    const { nx, ny } = computeNormalizedDropPoint(e.clientX, e.clientY, false);
    try {
      await dropFilesDirectly(e.dataTransfer.files, nx, ny);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Prevent mouse side buttons (Back/Forward: buttons 3 & 4) on the portal shell from leaving Tabby
['mousedown', 'mouseup', 'auxclick'].forEach((evt) => {
  window.addEventListener(
    evt,
    (e) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
      }
    },
    true
  );
});

// Prevent accidental tab close / reload while a live remote workspace session is open
window.addEventListener('beforeunload', (e) => {
  if (state.streamActive && state.auth?.authenticated && !state.auth?.locked) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Clear unread badges and instantly return keyboard focus to the stream when Alt-Tabbing back to Tabby
function handleWindowReturn() {
  if (checkIdleExpired()) return;
  updateUnreadBadge(0);
  if (isWorkspaceInteractive()) {
    focusStream();
  }
}

window.addEventListener('focus', handleWindowReturn);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    handleWindowReturn();
  }
});

// Native Paste Event (handles copied videos/files from Windows Explorer & screenshots!)
window.addEventListener('paste', async (e) => {
  if (!isWorkspaceInteractive()) return;
  const files = e.clipboardData?.files;
  if (files && files.length > 0) {
    e.preventDefault();
    try {
      await uploadAndPushFilesToRemoteClipboard(files);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Portal Shortcuts (Selkies handles native two-way text & image clipboard directly inside the stream)
window.addEventListener(
  'keydown',
  (e) => {
    if (!state.auth?.authenticated || state.auth?.locked) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.key === 'Escape') {
      if (!$('drop-overlay').classList.contains('hidden')) {
        dragCounter = 0;
        $('drop-overlay').classList.add('hidden');
      }
      if (!$('local-picker-modal').classList.contains('hidden')) {
        e.preventDefault();
        cancelLocalFilePicker();
        return;
      }
      if (!$('share-modal').classList.contains('hidden')) {
        e.preventDefault();
        $('share-modal').classList.add('hidden');
        return;
      }
      if (!$('clipboard-modal').classList.contains('hidden')) {
        e.preventDefault();
        $('clipboard-modal').classList.add('hidden');
        focusStream();
        return;
      }
      if (!$('security-modal').classList.contains('hidden')) {
        e.preventDefault();
        $('security-modal').classList.add('hidden');
        focusStream();
        return;
      }
      if (!$('alerts-modal').classList.contains('hidden')) {
        e.preventDefault();
        $('alerts-modal').classList.add('hidden');
        focusStream();
        return;
      }
      if (!$('vault-drawer').classList.contains('hidden')) {
        e.preventDefault();
        closeVaultDrawer();
        return;
      }
    }

    if (mod && e.shiftKey && key === 'l') {
      e.preventDefault();
      lockWorkspace();
      return;
    }
    if (mod && e.shiftKey && key === 'u') {
      e.preventDefault();
      if ($('vault-drawer').classList.contains('hidden')) openVaultDrawer();
      else closeVaultDrawer();
    }
  },
  true
);

// --- Windows OS Notifications & Incoming SMS / MFA Code Quick-Copy Popups ---
function disconnectNotificationEvents() {
  if (state.notifEventSource) {
    state.notifEventSource.close();
    state.notifEventSource = null;
  }
  updateUnreadBadge(0);
  $('notif-stack').textContent = '';
}

function updateNotificationPermissionUi() {
  const btn = $('enable-os-notif-btn');
  const label = $('alerts-btn-label');
  const toggle = $('auto-copy-mfa-toggle');
  if (toggle) toggle.checked = state.autoCopyMfa;

  if (!('Notification' in window)) {
    btn.textContent = 'OS Alerts Unsupported';
    btn.disabled = true;
    return;
  }

  if (Notification.permission === 'granted') {
    btn.textContent = 'Windows Alerts Active';
    btn.className = 'btn btn-secondary btn-sm';
    label.textContent = 'Alerts On';
  } else if (Notification.permission === 'denied') {
    btn.textContent = 'Blocked in Browser Settings';
    btn.className = 'btn btn-danger btn-sm';
    label.textContent = 'Alerts Off';
  } else {
    btn.textContent = 'Enable Windows Notifications';
    btn.className = 'btn btn-primary btn-sm';
    label.textContent = 'Alerts';
  }
}

async function copyMfaCodeEverywhere(code) {
  let copiedLocal = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(code);
      copiedLocal = true;
    } catch {
      // ignore if window unfocused
    }
  }
  await pushTextToRemoteClipboard(code).catch(() => {});
  return copiedLocal;
}

function showNotificationPopup(evt, autoCopied) {
  const stack = $('notif-stack');
  const card = document.createElement('div');
  card.className = evt.otpCode ? 'notif-card has-otp' : 'notif-card';
  card.title = `Click to open ${evt.serviceName}`;

  const head = document.createElement('div');
  head.className = 'notif-head';
  const appEl = document.createElement('span');
  appEl.className = 'notif-app';
  appEl.textContent = evt.otpCode ? `${evt.serviceName} • MFA Code` : evt.serviceName;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    card.remove();
  });
  head.append(appEl, closeBtn);

  const titleEl = document.createElement('div');
  titleEl.className = 'notif-title';
  titleEl.textContent = evt.title || evt.serviceName;

  card.append(head, titleEl);

  if (evt.body) {
    const bodyEl = document.createElement('div');
    bodyEl.className = 'notif-body';
    bodyEl.textContent = evt.body;
    card.appendChild(bodyEl);
  }

  if (evt.otpCode) {
    const otpBar = document.createElement('div');
    otpBar.className = 'otp-bar';
    const codeSpan = document.createElement('span');
    codeSpan.className = 'otp-code';
    codeSpan.textContent = evt.otpCode;
    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn btn-primary btn-sm';
    copyBtn.textContent = autoCopied ? 'Copied!' : 'Copy Code';
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await copyMfaCodeEverywhere(evt.otpCode);
      copyBtn.textContent = 'Copied!';
      showToast(`Copied MFA code ${evt.otpCode} to Windows & Tabby clipboard`);
    });
    otpBar.append(codeSpan, copyBtn);
    card.appendChild(otpBar);
  }

  card.addEventListener('click', () => {
    card.remove();
    void focusRemoteNotification(evt);
  });

  stack.prepend(card);
  // Keep stack compact (max 4 visible popups)
  while (stack.children.length > 4) {
    stack.lastElementChild?.remove();
  }

  const ttlMs = evt.otpCode ? 45_000 : 8_000;
  setTimeout(() => {
    card.remove();
  }, ttlMs);
}

async function handleIncomingNotification(evt) {
  let autoCopied = false;
  if (evt.otpCode && state.autoCopyMfa) {
    autoCopied = await copyMfaCodeEverywhere(evt.otpCode);
  }

  if (document.hidden || !document.hasFocus()) {
    updateUnreadBadge(state.unreadCount + 1);
  }

  showNotificationPopup(evt, autoCopied);

  // Trigger native Windows 10/11 / Browser OS Notification (works even when Tabby is minimized or in another window!)
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const osTitle = evt.otpCode
        ? `[${evt.serviceName}] Code: ${evt.otpCode}`
        : `${evt.serviceName}: ${evt.title || 'New message'}`;
      const osBody = evt.otpCode
        ? `${evt.body || evt.title} (Click to copy ${evt.otpCode})`
        : evt.body || '';
      const osNotif = new Notification(osTitle, {
        body: osBody,
        icon: '/icons/tabby-192.png',
        tag: evt.id,
      });
      state.activeOsNotifications.add(osNotif);
      osNotif.onclose = () => {
        state.activeOsNotifications.delete(osNotif);
      };
      osNotif.onclick = async () => {
        osNotif.close();
        if (!state.auth?.authenticated || state.auth?.locked) return;
        window.focus();
        if (evt.otpCode) {
          await copyMfaCodeEverywhere(evt.otpCode);
          showToast(`Copied MFA code ${evt.otpCode}`);
        }
        await focusRemoteNotification(evt);
      };
    } catch {
      // ignore OS notification error
    }
  }

  if (!$('alerts-modal').classList.contains('hidden')) {
    refreshAlertsHistory();
  }
}

function connectNotificationEvents() {
  if (state.notifEventSource) return;
  const es = new EventSource('/api/notifications/events');
  es.addEventListener('notification', (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      handleIncomingNotification(evt);
    } catch {
      // ignore malformed event
    }
  });
  es.onerror = () => {
    recheckAuthAfterDisconnect();
  };
  state.notifEventSource = es;
}

async function refreshAlertsHistory() {
  const list = $('alerts-history-list');
  try {
    const data = await apiJson('/api/notifications/recent');
    const items = data.notifications || [];
    list.textContent = '';
    if (!items.length) {
      setEmptyMessage(
        list,
        'No incoming notifications yet. Incoming Android SMS, WhatsApp, Telegram, Discord & Gmail messages (and MFA codes) will appear here.'
      );
      return;
    }

    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'file-row';

      const meta = document.createElement('div');
      meta.className = 'file-meta';
      const title = document.createElement('div');
      title.className = 'file-name';
      title.textContent = `${item.serviceName} — ${item.title}`;
      const det = document.createElement('div');
      det.className = 'file-details';
      det.textContent = `${item.body || '(No preview)'} • ${new Date(item.timestamp).toLocaleTimeString()}`;
      meta.append(title, det);

      const actions = document.createElement('div');
      actions.className = 'file-actions';
      if (item.serviceId && item.serviceId !== 'unknown') {
        const openBtn = document.createElement('button');
        openBtn.className = 'btn btn-secondary btn-sm';
        openBtn.textContent = 'Open';
        openBtn.addEventListener('click', () => {
          $('alerts-modal').classList.add('hidden');
          void focusRemoteNotification(item);
        });
        actions.appendChild(openBtn);
      }
      if (item.otpCode) {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'btn btn-primary btn-sm';
        copyBtn.textContent = `Copy ${item.otpCode}`;
        copyBtn.addEventListener('click', async () => {
          await copyMfaCodeEverywhere(item.otpCode);
          showToast(`Copied MFA code ${item.otpCode}`);
        });
        actions.appendChild(copyBtn);
      }

      row.append(meta, actions);
      list.appendChild(row);
    }
  } catch (err) {
    setEmptyMessage(list, err.message);
  }
}

$('open-alerts-btn').addEventListener('click', () => {
  $('alerts-modal').classList.remove('hidden');
  updateNotificationPermissionUi();
  refreshAlertsHistory();
});
$('close-alerts-btn').addEventListener('click', () => {
  $('alerts-modal').classList.add('hidden');
  focusStream();
});
$('alerts-modal').addEventListener('click', (e) => {
  if (e.target === $('alerts-modal')) {
    $('alerts-modal').classList.add('hidden');
    focusStream();
  }
});
$('enable-os-notif-btn').addEventListener('click', async () => {
  if (!('Notification' in window)) return;
  const perm = await Notification.requestPermission();
  updateNotificationPermissionUi();
  if (perm === 'granted') {
    showToast('Windows notifications enabled!');
  } else {
    showToast('Notification permission was not granted', 'error');
  }
});
$('auto-copy-mfa-toggle').addEventListener('change', (e) => {
  state.autoCopyMfa = Boolean(e.target.checked);
  localStorage.setItem('tabby_auto_copy_mfa', String(state.autoCopyMfa));
  showToast(state.autoCopyMfa ? 'Auto-copy MFA codes enabled' : 'Auto-copy MFA codes disabled');
});
$('clear-alerts-btn').addEventListener('click', async () => {
  await apiJson('/api/notifications/clear', { method: 'POST' }).catch(() => {});
  updateUnreadBadge(0);
  refreshAlertsHistory();
});

// PWA Standalone Desktop App Registration (Chrome / Edge frameless window + taskbar icon)
const isStandalonePwa =
  window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true;

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  if (isStandalonePwa) return;
  state.deferredInstallPrompt = e;
  $('install-app-btn').classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  $('install-app-btn').classList.add('hidden');
});

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // ignore service worker registration error on HTTP/self-signed origins
  });
}

// Expose minimal hook for Tabby Desktop (Windows wrapper)
window.__tabbyPortal = {
  openVault: openVaultDrawer,
  lock: lockWorkspace,
};

// Bootstrap
(async () => {
  try {
    const status = await apiJson('/api/auth/status');
    renderAuthState(status);
  } catch (err) {
    showToast(`Failed to reach Tabby Gateway: ${err.message}`, 'error');
  }
})();
