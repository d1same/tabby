(() => {
  const token = window.location.pathname.split('/').filter(Boolean).pop() || '';
  const formatBytes = (b) => {
    if (b < 1024) return `${b} B`;
    const u = ['KB', 'MB', 'GB'];
    let v = b / 1024;
    let i = 0;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(1)} ${u[i]}`;
  };

  let shareMeta = null;

  (async () => {
    try {
      const res = await fetch('/api/public/share/' + encodeURIComponent(token));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Share not found');
      shareMeta = data;
      document.getElementById('share-loading').classList.add('hidden');
      document.getElementById('file-title').textContent = data.fileName;
      const exp = data.expiresAt ? 'Expires ' + new Date(data.expiresAt).toLocaleString() : 'No expiration';
      document.getElementById('file-meta').textContent = `${formatBytes(data.size)} • ${exp}`;
      if (data.hasPassword) {
        document.getElementById('pw-field').classList.remove('hidden');
      }
      document.getElementById('share-content').classList.remove('hidden');
    } catch (err) {
      document.getElementById('share-loading').classList.add('hidden');
      const el = document.getElementById('share-error');
      el.textContent = err.message;
      el.classList.remove('hidden');
    }
  })();

  document.getElementById('download-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('share-error');
    errEl.classList.add('hidden');
    const password = document.getElementById('dl-password').value;

    if (!shareMeta?.hasPassword) {
      window.location.href = '/api/public/share/' + encodeURIComponent(token) + '/download';
      return;
    }

    try {
      const res = await fetch('/api/public/share/' + encodeURIComponent(token) + '/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Download failed');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = shareMeta.fileName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
})();
