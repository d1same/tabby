import RFB from '/vendor/novnc/core/rfb.js';

const $ = (id) => document.getElementById(id);

const state = {
  auth: null,
  rfb: null,
  reconnectTimer: null,
  reconnectAttempt: 0,
  idleTimer: null,
  vaultFolder: 'all',
  vaultEventSource: null,
  shareTargetPath: null,
  lastRemoteClipboard: '',
  dockPinned: false,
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
    $('unlock-secret').focus();
    return;
  }

  // Authorized & unlocked!
  $('dock-user-label').textContent = auth.username ? `Tabby (${auth.username})` : 'Tabby';
  $('admin-users-section').classList.toggle('hidden', auth.role !== 'admin');
  screen.classList.add('hidden');
  $('dock-anchor').classList.remove('hidden');
  resetIdleTimer();
  connectVnc();
  connectFileEvents();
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
    state.rfb.qualityLevel = 5;
    state.rfb.compressionLevel = 0;
  } else if (preset === 'crisp') {
    state.rfb.qualityLevel = 9;
    state.rfb.compressionLevel = 0;
  } else if (preset === 'saver') {
    state.rfb.qualityLevel = 3;
    state.rfb.compressionLevel = 2;
  } else {
    state.rfb.qualityLevel = 7;
    state.rfb.compressionLevel = 1;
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

  rfb.addEventListener('clipboard', async (e) => {
    const text = e.detail?.text ?? '';
    state.lastRemoteClipboard = text;
    $('clipboard-text').value = text;
    if (text && navigator.clipboard && document.hasFocus()) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        // Browser may restrict passive clipboard writes; user can open Clipboard modal
      }
    }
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

    actions.append(dlBtn, shareBtn, delBtn);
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
      if (state.rfb) state.rfb.clipboardPasteFrom(s.shareUrl);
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

async function uploadFiles(fileList) {
  if (!fileList || !fileList.length) return;
  const form = new FormData();
  for (const file of fileList) {
    form.append('files', file, file.name);
  }
  showToast(`Uploading ${fileList.length} file(s) to Tabby…`);
  try {
    const res = await fetch('/api/files/upload?folder=Uploads', {
      method: 'POST',
      credentials: 'same-origin',
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    const names = (data.files || []).map((f) => f.name).join(', ');
    showToast(`Uploaded: ${names || 'Done'} — ready in Shared Files/Uploads`);
    refreshVault();
  } catch (err) {
    showToast(err.message, 'error');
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

// Event Listeners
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
  if (!$('clipboard-text').value && navigator.clipboard) {
    try {
      const local = await navigator.clipboard.readText();
      if (local) $('clipboard-text').value = local;
    } catch {
      // ignore permission denial
    }
  }
});
$('close-clipboard-btn').addEventListener('click', () => {
  $('clipboard-modal').classList.add('hidden');
  state.rfb?.focus();
});
$('push-remote-btn').addEventListener('click', () => {
  const text = $('clipboard-text').value;
  if (state.rfb) {
    state.rfb.clipboardPasteFrom(text);
    showToast('Clipboard pushed to Tabby — press Ctrl+V inside your app!');
  }
  $('clipboard-modal').classList.add('hidden');
  state.rfb?.focus();
});
$('copy-local-btn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('clipboard-text').value);
    showToast('Copied to local device clipboard');
  } catch {
    $('clipboard-text').select();
    document.execCommand('copy');
    showToast('Copied to local clipboard');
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
    if (state.rfb) state.rfb.clipboardPasteFrom(data.share.shareUrl);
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

// Global Drag & Drop to Upload into File Vault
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
window.addEventListener('drop', (e) => {
  dragCounter = 0;
  $('drop-overlay').classList.add('hidden');
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if (e.dataTransfer?.files?.length) {
    e.preventDefault();
    uploadFiles(e.dataTransfer.files);
  }
});

// Keyboard Shortcuts
window.addEventListener('keydown', (e) => {
  if (!state.auth?.authenticated || state.auth?.locked) return;
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') {
    e.preventDefault();
    lockWorkspace();
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'u') {
    e.preventDefault();
    if ($('vault-drawer').classList.contains('hidden')) openVaultDrawer();
    else closeVaultDrawer();
  }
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
