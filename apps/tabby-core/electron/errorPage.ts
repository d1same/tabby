export const TRANSIENT_NETWORK_ERRORS = new Set([
  -2, // ERR_FAILED
  -7, // ERR_TIMED_OUT
  -21, // ERR_NETWORK_CHANGED
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -109, // ERR_ADDRESS_UNREACHABLE
  -118, // ERR_CONNECTION_TIMED_OUT
  -137, // ERR_NAME_RESOLUTION_FAILED
]);

export const RETRY_DELAYS_SEC = [3, 6, 12, 20, 30] as const;

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeRetryHref(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface LoadErrorPageOptions {
  serviceName: string;
  targetUrl: string;
  errorCode: number;
  errorDescription: string;
  isDocker: boolean;
  autoRetryNote?: string;
}

export function buildLoadErrorHtml(opts: LoadErrorPageOptions): string {
  const safeUrl = escapeHtml(opts.targetUrl);
  const safeErr = escapeHtml(`${opts.errorDescription || 'LOAD_FAILED'} (${opts.errorCode})`);
  const isLocalMdns = /\.local\b/i.test(opts.targetUrl);
  const hint = opts.isDocker
    ? isLocalMdns
      ? 'mDNS (.local) hostnames do not resolve inside Docker bridge networking. Right-click this app in the sidebar → Edit App and enter your LAN IP (e.g. http://192.168.1.x:8123) or HTTPS URL.'
      : 'Check that your Docker container has working internet & DNS resolution (e.g. container DNS settings), or right-click this app in the sidebar → Edit App to verify the URL.'
    : 'Check your internet connection, VPN, or DNS settings. You can click Retry Now below, press Ctrl+R, or right-click the app in the sidebar → Edit App.';
  const retryControl = isSafeRetryHref(opts.targetUrl)
    ? `<a class="retry-btn" href="${safeUrl}">↻ Retry Now</a>`
    : `<span class="retry-note">Edit App in the sidebar to set a valid http:// or https:// URL.</span>`;

  return `<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0c0f14;color:#eef2f7;font-family:system-ui,-apple-system,sans-serif;padding:24px;box-sizing:border-box}
      .card{max-width:520px;width:100%;background:#141922;border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:26px}
      h1{font-size:18px;margin:0 0 10px}
      p{font-size:13.5px;color:#9aa6b8;line-height:1.5;margin:0 0 12px}
      code{display:block;background:#0c0f14;border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:9px 11px;font-size:12px;color:#f59e0b;word-break:break-all;margin-bottom:12px}
      .err{color:#f87171;font-size:12px;font-family:monospace;margin-bottom:14px}
      .actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:16px}
      .retry-btn{display:inline-flex;align-items:center;gap:6px;background:#f59e0b;color:#111317;text-decoration:none;font-weight:600;font-size:13px;padding:9px 16px;border-radius:8px}
      .retry-btn:hover{background:#fbbf24}
      .retry-note{font-size:12px;color:#9aa6b8}
    </style></head><body><div class="card">
      <h1>Could not load ${escapeHtml(opts.serviceName)}</h1>
      <code>${safeUrl}</code>
      <div class="err">${safeErr}</div>
      <p>${escapeHtml(hint)}</p>
      <div class="actions">
        ${retryControl}
        ${opts.autoRetryNote ? `<span class="retry-note">${escapeHtml(opts.autoRetryNote)}</span>` : ''}
      </div>
    </div></body></html>`;
}
