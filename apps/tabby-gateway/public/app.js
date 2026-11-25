import RFB from '/vendor/novnc/core/rfb.js';

const $ = (id) => document.getElementById(id);

const XK_CONTROL_L = 0xffe3;
const XK_V = 0x0076;

const state = {
  auth: null,
  rfb: null,
  reconnectTimer: null,
  reconnectAttempt: 0,
  idleTimer: null,
  vaultFolder: 'all',
  vaultEventSource: null,
  notifEventSource: null,
  autoCopyMfa: localStorage.getItem('tabby_auto_copy_mfa') !== 'false',
  shareTargetPath: null,
  lastRemoteClipboard: '',
  lastRemoteImageBlob: null,
  lastRemoteImageUrl: null,
  dockPinned: false,
  clipboardSyncBusy: false,
};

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
  if (!state.auth?.authenticated || state.auth?.locked || !state.rfb) return false;
  if (!$('vault-drawer').classList.contains('hidden')) return false;
  if (!$('clipboard-modal').classList.contains('hidden')) return false;
  if (!$('share-modal').classList.contains('hidden')) return false;
  if (!$('security-modal').classList.contains('hidden')) return false;
  if (!$('alerts-modal').classList.contains('hidden')) return false;
  return !isPortalInputFocused();
}

function sendRemoteCtrlV() {
  if (!state.rfb) return;
  state.rfb.focus();
  state.rfb.sendKey(XK_CONTROL_L, 'ControlLeft', true);
  state.rfb.sendKey(XK_V, 'KeyV', true);
  state.rfb.sendKey(XK_V, 'KeyV', false);
  state.rfb.sendKey(XK_CONTROL_L, 'ControlLeft', false);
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
  // Also keep RFB cutbuffer updated for ASCII fallback
  if (state.rfb) {
    try {
      state.rfb.clipboardPasteFrom(text);
    } catch {
      // ignore RFB fallback errors
    }
  }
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

async function uploadAndPushFilesToRemoteClipboard(fileList, autoPaste = true) {
  if (!fileList || !fileList.length) return;
  const filesArr = Array.from(fileList);

  // Single image pasted -> send directly as image/png clipboard so chats paste it inline!
  if (filesArr.length === 1 && filesArr[0].type.startsWith('image/')) {
    showToast('Pasting image into Tabby…');
    await pushImageToRemoteClipboard(filesArr[0]);
    if (autoPaste) sendRemoteCtrlV();
    showToast('Image pasted!');
    return;
  }

  // Videos, PDFs, ZIPs, or multiple files -> upload to File Vault & load as X11 file URIs!
  const uploaded = await uploadFiles(filesArr, false);
  if (uploaded && uploaded.length > 0) {
    await apiJson('/api/clipboard/files', {
      method: 'POST',
      body: JSON.stringify({ paths: uploaded.map((f) => f.path) }),
    });
    if (autoPaste) sendRemoteCtrlV();
    showToast(`Uploaded ${uploaded.length} file(s) & pasted into Tabby (also in Shared Files/Uploads)`);
  }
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
    } else if (showNotifications) {
      showToast('Tabby clipboard is currently empty');
    }
  } catch {
    // ignore transient sync failures
  }
}

async function handleSeamlessLocalToRemotePaste() {
  if (state.clipboardSyncBusy) return;
  state.clipboardSyncBusy = true;
  try {
    // Prefer modern Async Clipboard API (supports screenshots, images & full UTF-8 text on HTTPS)
    if (navigator.clipboard?.read) {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const imgBlob = await item.getType(imgType);
            await pushImageToRemoteClipboard(imgBlob);
            sendRemoteCtrlV();
            return;
          }
        }
        for (const item of items) {
          if (item.types.includes('text/plain')) {
            const txtBlob = await item.getType('text/plain');
            const text = await txtBlob.text();
            if (text) {
              await pushTextToRemoteClipboard(text);
            }
            sendRemoteCtrlV();
            return;
          }
        }
      } catch {
        // Permission denied or unsupported -> try readText fallback below
      }
    }

    if (navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          await pushTextToRemoteClipboard(text);
        }
      } catch {
        // Fallback: still send Ctrl+V for in-Tabby copy/paste
      }
    }

    sendRemoteCtrlV();
  } finally {
    state.clipboardSyncBusy = false;
  }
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
    $('auth-heading').textContent = 'Set up your Tabby Admin Account';
    $('auth-description').textContent =
      'Create your admin username and master password. You can add additional user logins anytime in Security.';
    setupForm.classList.remove('hidden');
    screen.classList.remove('hidden');
    $('dock-anchor').classList.add('hidden');
    disconnectVnc();
    $('setup-username').focus();
    return;
  }

  if (!auth.authenticated) {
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
    disconnectVnc();
    disconnectNotificationEvents();
    return;
  }

  if (auth.locked) {
    $('auth-heading').textContent = 'Workspace Locked';
    $('auth-description').textContent =
      'Your apps remain running safely in Docker. Enter your PIN or account password to resume.';
    unlockForm.classList.remove('hidden');
    screen.classList.remove('hidden');
    $('dock-anchor').classList.add('hidden');
    disconnectVnc();
    disconnectNotificationEvents();
    $('unlock-secret').focus();
    return;
  }

  $('dock-user-label').textContent = auth.username ? `Tabby (${auth.username})` : 'Tabby';
  $('admin-users-section').classList.toggle('hidden', auth.role !== 'admin');
  screen.classList.add('hidden');
  $('dock-anchor').classList.remove('hidden');
  resetIdleTimer();
  connectVnc();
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

function applyQualityPreset(preset) {
  if (!state.rfb) return;
  if (preset === 'fast') {
    // Optimal for Pangolin WAN tunnels: compact TightJPEG + light zlib prevents TCP buffer bloat
    state.rfb.qualityLevel = 4;
    state.rfb.compressionLevel = 2;
  } else if (preset === 'crisp') {
    state.rfb.qualityLevel = 8;
    state.rfb.compressionLevel = 1;
  } else if (preset === 'saver') {
    state.rfb.qualityLevel = 2;
    state.rfb.compressionLevel = 4;
  } else {
    state.rfb.qualityLevel = 6;
    state.rfb.compressionLevel = 2;
  }
}

function disconnectVnc() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.rfb) {
    try {
      state.rfb.disconnect();
    } catch {
      // ignore disconnect errors
    }
    state.rfb = null;
  }
  $('vnc-screen').textContent = '';
}

function connectVnc() {
  if (state.rfb) return;
  if (!state.auth || !state.auth.authenticated || state.auth.locked) return;

  const target = $('vnc-screen');
  target.textContent = '';
  setStatusDot('connecting');
  showConnectBanner(
    'Connecting to your workspace…',
    'Restoring your live Telegram, WhatsApp, Gmail, SMS, Discord & Home Assistant session.'
  );

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/vnc/ws`;

  const rfb = new RFB(target, wsUrl, {
    wsProtocols: ['binary'],
  });
  rfb.scaleViewport = true;
  rfb.resizeSession = true;
  rfb.clipViewport = false;
  rfb.showDotCursor = false;
  rfb.background = '#0a0d12';
  applyQualityPreset($('quality-select').value);

  rfb.addEventListener('connect', () => {
    state.reconnectAttempt = 0;
    setStatusDot('connected');
    hideConnectBanner();
    rfb.focus();
  });

  rfb.addEventListener('disconnect', (e) => {
    state.rfb = null;
    if (!state.auth || !state.auth.authenticated || state.auth.locked) {
      return;
    }
    setStatusDot('error');
    const clean = Boolean(e.detail?.clean);
    state.reconnectAttempt += 1;
    const delayMs = Math.min(10_000, 1200 * state.reconnectAttempt);
    showConnectBanner(
      clean ? 'Workspace display restarted' : 'Connection interrupted',
      `Reconnecting automatically in ${Math.round(delayMs / 1000)}s…`,
      true
    );
    state.reconnectTimer = setTimeout(() => {
      connectVnc();
    }, delayMs);
  });

  rfb.addEventListener('clipboard', () => {
    // Pull full UTF-8 text or PNG image from X11 clipboard via gateway bridge
    setTimeout(() => pullRemoteClipboardToLocal(false), 120);
  });

  state.rfb = rfb;
}

// Idle Auto-Lock
function resetIdleTimer() {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  const mins = state.auth?.idleLockMinutes ?? 0;
  if (!mins || mins <= 0 || !state.auth?.authenticated || state.auth?.locked) return;
  state.idleTimer = setTimeout(() => {
    lockWorkspace();
  }, mins * 60_000);
}

['pointerdown', 'keydown', 'wheel'].forEach((evt) => {
  window.addEventListener(evt, () => resetIdleTimer(), { passive: true });
});

async function lockWorkspace() {
  try {
    await apiJson('/api/auth/lock', { method: 'POST' });
    const status = await apiJson('/api/auth/status');
    renderAuthState(status);
  } catch (err) {
    showToast(err.message, 'error');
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

// File Vault Logic
function connectFileEvents() {
  if (state.vaultEventSource) return;
  const es = new EventSource('/api/files/events');
  es.addEventListener('files', () => {
    if (!$('vault-drawer').classList.contains('hidden')) {
      refreshVault();
    }
  });
  es.onerror = () => {
    // Browser will automatically reconnect
  };
  state.vaultEventSource = es;
}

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
        setTimeout(() => sendRemoteCtrlV(), 120);
        showToast(`Loaded "${item.name}" — pasted into active chat!`);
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
      await apiJson(`/api/shares/${encodeURIComponent(s.token)}`, { method: 'DELETE' });
      showToast('Share link revoked');
      refreshVault();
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
  state.rfb?.focus();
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
  if (password !== confirmPw) {
    setAuthError('Passwords do not match.');
    return;
  }
  try {
    const data = await apiJson('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, password, pin: pin || undefined }),
    });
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

$('quality-select').addEventListener('change', (e) => {
  applyQualityPreset(e.target.value);
  showToast(`Stream quality set to ${e.target.options[e.target.selectedIndex].text}`);
});

$('fullscreen-btn').addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

$('lock-btn').addEventListener('click', lockWorkspace);
$('reconnect-btn').addEventListener('click', () => {
  disconnectVnc();
  connectVnc();
});

// Clipboard Modal
$('open-clipboard-btn').addEventListener('click', async () => {
  $('clipboard-modal').classList.remove('hidden');
  await pullRemoteClipboardToLocal(false);
});
$('close-clipboard-btn').addEventListener('click', () => {
  $('clipboard-modal').classList.add('hidden');
  state.rfb?.focus();
});
$('pull-remote-btn').addEventListener('click', () => pullRemoteClipboardToLocal(true));
$('push-remote-btn').addEventListener('click', async () => {
  const text = $('clipboard-text').value;
  try {
    await pushTextToRemoteClipboard(text);
    showToast('Clipboard pushed to Tabby — press Ctrl+V inside your app!');
    $('clipboard-modal').classList.add('hidden');
    state.rfb?.focus();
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
      await uploadAndPushFilesToRemoteClipboard(files, false);
      $('clipboard-modal').classList.add('hidden');
      setTimeout(() => sendRemoteCtrlV(), 100);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Share Modal
$('close-share-btn').addEventListener('click', () => $('share-modal').classList.add('hidden'));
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
  await apiJson('/api/auth/logout', { method: 'POST' });
  $('security-modal').classList.add('hidden');
  const status = await apiJson('/api/auth/status');
  renderAuthState(status);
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
window.addEventListener('drop', async (e) => {
  dragCounter = 0;
  $('drop-overlay').classList.add('hidden');
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    try {
      await uploadAndPushFilesToRemoteClipboard(e.dataTransfer.files, false);
      showToast('Files uploaded to Shared Files/Uploads & ready to Ctrl+V into any chat!');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Native Paste Event (handles copied videos/files from Windows Explorer & screenshots!)
window.addEventListener('paste', async (e) => {
  if (!isWorkspaceInteractive()) return;
  const files = e.clipboardData?.files;
  if (files && files.length > 0) {
    e.preventDefault();
    try {
      await uploadAndPushFilesToRemoteClipboard(files, true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Seamless Ctrl+V (Local -> Tabby) & Ctrl+C (Tabby -> Local) + Portal Shortcuts
window.addEventListener(
  'keydown',
  (e) => {
    if (!state.auth?.authenticated || state.auth?.locked) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (mod && e.shiftKey && key === 'l') {
      e.preventDefault();
      lockWorkspace();
      return;
    }
    if (mod && e.shiftKey && key === 'u') {
      e.preventDefault();
      if ($('vault-drawer').classList.contains('hidden')) openVaultDrawer();
      else closeVaultDrawer();
      return;
    }

    // Intercept Ctrl+V / Cmd+V on the VNC canvas so text, screenshots & images sync BEFORE pasting!
    if (mod && !e.shiftKey && !e.altKey && key === 'v' && isWorkspaceInteractive()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handleSeamlessLocalToRemotePaste();
    }
  },
  true
);

// After Ctrl+C / Ctrl+X inside Tabby, pull UTF-8 text or PNG image straight to local device clipboard!
window.addEventListener('keyup', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if ((key === 'c' || key === 'x') && (mod || isWorkspaceInteractive())) {
    if (state.auth?.authenticated && !state.auth?.locked) {
      setTimeout(() => pullRemoteClipboardToLocal(false), 180);
    }
  }
});

// --- Windows OS Notifications & Incoming SMS / MFA Code Quick-Copy Popups ---
function disconnectNotificationEvents() {
  if (state.notifEventSource) {
    state.notifEventSource.close();
    state.notifEventSource = null;
  }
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

  const head = document.createElement('div');
  head.className = 'notif-head';
  const appEl = document.createElement('span');
  appEl.className = 'notif-app';
  appEl.textContent = evt.otpCode ? `${evt.serviceName} • MFA Code` : evt.serviceName;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => card.remove());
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
    copyBtn.addEventListener('click', async () => {
      await copyMfaCodeEverywhere(evt.otpCode);
      copyBtn.textContent = 'Copied!';
      showToast(`Copied MFA code ${evt.otpCode} to Windows & Tabby clipboard`);
    });
    otpBar.append(codeSpan, copyBtn);
    card.appendChild(otpBar);
  }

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
        icon: '/icons/tabby.svg',
        tag: evt.id,
      });
      osNotif.onclick = async () => {
        window.focus();
        if (evt.otpCode) {
          await copyMfaCodeEverywhere(evt.otpCode);
          showToast(`Copied MFA code ${evt.otpCode}`);
        }
        osNotif.close();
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
  state.rfb?.focus();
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
  refreshAlertsHistory();
});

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
