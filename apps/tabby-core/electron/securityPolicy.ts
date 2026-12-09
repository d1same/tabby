import path from 'node:path';
import type { ServiceInstance } from '@tabby/shared';

export const MAX_ICON_BYTES = 256 * 1024;
export const SESSION_COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

// Security: Never promote session-only cookies for password managers / vaults so vault lock timeouts remain enforced
export const NEVER_PERSIST_SESSION_COOKIE_DOMAINS: readonly string[] = [
  'bitwarden.com',
  'bitwarden.eu',
  'vaultwarden',
  '1password.com',
  'lastpass.com',
  'dashlane.com',
  'proton.me',
  'proton.ch',
  'keepass',
];

export const NEVER_AUTO_SLEEP_PRESETS = new Set([
  'whatsapp',
  'telegram',
  'google-messages',
  'discord',
  'gmail',
  'outlook',
  'proton-mail',
  'slack',
  'teams',
  'bitwarden',
]);

export function isAllowedWebUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isSafeExternalProtocol(rawUrl: string): boolean {
  return /^(mailto:[^\s<>"{}|\\^`]{3,320}|tel:[+0-9().\- ]{3,32})$/i.test(rawUrl.trim());
}

export function isPrivateLanHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.local') ||
      host.endsWith('.lan') ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

export function isGoogleSessionPartition(partition: string): boolean {
  return partition === 'persist:group-google';
}

export function isGoogleAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'accounts.google.com' || host === 'accounts.youtube.com' || host === 'oauth2.googleapis.com') {
      return true;
    }
    if (
      (host === 'google.com' || host.endsWith('.google.com')) &&
      /^\/(gsi|o\/oauth2|signin|ServiceLogin)/i.test(parsed.pathname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getRegistrableDomain(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  if (['co.uk', 'com.au', 'co.jp', 'com.br', 'co.in'].includes(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function isSameAppOrOrigin(targetUrl: string, serviceUrl: string, partition: string): boolean {
  try {
    const t = new URL(targetUrl);
    const s = new URL(serviceUrl);
    if (t.origin === s.origin) return true;
    const tDom = getRegistrableDomain(t.hostname);
    const sDom = getRegistrableDomain(s.hostname);
    if (tDom && tDom === sDom) return true;
    // Keep Google Workspace / Docs / Drive / Calendar links inside shared Google sessions when navigated from Google
    if (
      isGoogleSessionPartition(partition) &&
      (tDom === 'google.com' || t.hostname.endsWith('.googleusercontent.com'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isVaultService(service: ServiceInstance | undefined | null): boolean {
  if (!service) return false;
  if (service.presetId === 'bitwarden' || service.iconKey === 'bitwarden') return true;
  try {
    const host = new URL(service.url).hostname.toLowerCase();
    return host.includes('bitwarden') || host.includes('vaultwarden');
  } catch {
    return false;
  }
}

export function isVaultPartitionOrDomain(
  partition: string,
  services: readonly ServiceInstance[],
  cookieDomain?: string
): boolean {
  if (partition.toLowerCase().includes('bitwarden') || partition.toLowerCase().includes('vault')) {
    return true;
  }
  if (services.some((s) => s.sessionPartition === partition && isVaultService(s))) {
    return true;
  }
  if (cookieDomain) {
    const clean = cookieDomain.replace(/^\./, '').toLowerCase();
    return NEVER_PERSIST_SESSION_COOKIE_DOMAINS.some(
      (blocked) => clean === blocked || clean.endsWith(`.${blocked}`) || clean.includes('vaultwarden')
    );
  }
  return false;
}

export interface PersistedCookiePlan {
  dedupeKey: string;
  details: Electron.CookiesSetDetails;
}

export function buildPersistedCookieDetails(
  cookie: Pick<
    Electron.Cookie,
    'name' | 'value' | 'domain' | 'path' | 'secure' | 'httpOnly' | 'sameSite' | 'session' | 'expirationDate' | 'hostOnly'
  >,
  partition: string,
  services: readonly ServiceInstance[],
  nowMs = Date.now()
): PersistedCookiePlan | null {
  if (!cookie.session || cookie.expirationDate) return null;
  if (!cookie.domain || !cookie.name) return null;
  if (isVaultPartitionOrDomain(partition, services, cookie.domain)) return null;

  const cleanDomain = cookie.domain.replace(/^\./, '');
  if (!cleanDomain) return null;

  const cookiePath = cookie.path || '/';
  const dedupeKey = `${partition}|${cleanDomain}|${cookiePath}|${cookie.name}`;
  const protocol = cookie.secure ? 'https' : 'http';
  const cookieUrl = `${protocol}://${cleanDomain}${cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`}`;

  const details: Electron.CookiesSetDetails = {
    url: cookieUrl,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: cookie.sameSite,
    expirationDate: Math.floor(nowMs / 1000) + SESSION_COOKIE_TTL_SECONDS,
  };

  // Preserve strict host-only scoping (never widen a host-only or __Host- cookie to subdomains)
  if (!cookie.hostOnly && !cookie.name.startsWith('__Host-')) {
    details.domain = cookie.domain;
  }

  return { dedupeKey, details };
}

export function isProtectedFromAutoSleep(svc: ServiceInstance): boolean {
  return (
    svc.category === 'messaging' ||
    svc.category === 'mail-calendar' ||
    NEVER_AUTO_SLEEP_PRESETS.has(svc.presetId) ||
    isVaultService(svc)
  );
}

export function extractOtpCode(title: string, body: string): string | null {
  const combined = `${title} ${body}`;
  const hasContext =
    /\b(code|otp|pin|passcode|verification|verify|2fa|mfa|security|login|sign[\s-]?in|confirm|token|one[\s-]?time|auth)\b/i.test(
      combined
    );
  const prefixed = combined.match(/\bG-(\d{6})\b/);
  if (prefixed) return prefixed[1];
  if (!hasContext) return null;
  const hyphenated = combined.match(/(?<!\d)(\d{3})[-\s](\d{3})(?!\d|\.\d)/);
  if (hyphenated) return `${hyphenated[1]}${hyphenated[2]}`;
  const digits = combined.match(/(?<!\d)(\d{4,8})(?!\d|\.\d)/);
  if (digits) return digits[1];
  return null;
}

export function matchKnownBrandIconKey(rawUrl: string): string | null {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
    if (host === 'chatgpt.com' || host === 'chat.openai.com') return 'chatgpt';
    if (host === 'claude.ai') return 'claude';
    if (host === 'gemini.google.com') return 'gemini';
    if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
    if (host === 'reddit.com' || host.endsWith('.reddit.com')) return 'reddit';
    if (host === 'slack.com' || host.endsWith('.slack.com')) return 'slack';
    if (host === 'open.spotify.com' || host === 'spotify.com') return 'music';
    if (host === 'discord.com' || host.endsWith('.discord.com')) return 'discord';
    if (host === 'web.whatsapp.com' || host === 'whatsapp.com') return 'whatsapp';
    if (host === 'web.telegram.org' || host === 'telegram.org') return 'telegram';
    if (host === 'x.com' || host === 'twitter.com') return 'x';
    if (host === 'mail.google.com') return 'gmail';
    if (host === 'calendar.google.com') return 'calendar';
    if (host === 'messages.google.com') return 'sms';
    if (host === 'drive.google.com' || host === 'docs.google.com') return 'drive';
    if (host === 'notion.so' || host.endsWith('.notion.so')) return 'notion';
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
    if (host === 'netflix.com' || host.endsWith('.netflix.com')) return 'netflix';
    if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) return 'twitch';
    if (
      host === 'bitwarden.com' ||
      host.endsWith('.bitwarden.com') ||
      host.endsWith('.bitwarden.eu') ||
      host.includes('vaultwarden')
    ) {
      return 'bitwarden';
    }
    return null;
  } catch {
    return null;
  }
}

export function detectSafeImageMime(buf: Buffer, contentTypeHeader: string): string | null {
  if (buf.length < 32 || buf.length > MAX_ICON_BYTES) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  // WebP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // ICO / CUR
  if (buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  // SVG (only allow clean static SVG without scripts or event handlers)
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  if (
    (contentTypeHeader.toLowerCase().includes('svg') ||
      head.startsWith('<svg') ||
      (head.startsWith('<?xml') && head.includes('<svg'))) &&
    !/<script\b|javascript:|on[a-z]+\s*=/i.test(buf.toString('utf8'))
  ) {
    return 'image/svg+xml';
  }
  return null;
}

export function scoreFaviconCandidate(url: string, rel = '', sizes = ''): number {
  let score = 0;
  const lowerUrl = url.toLowerCase();
  const lowerRel = rel.toLowerCase();
  if (lowerRel.includes('apple-touch-icon')) score += 110;
  else if (lowerRel.includes('manifest')) score += 95;
  else if (lowerRel.includes('icon')) score += 45;
  if (lowerUrl.endsWith('.svg') || lowerUrl.includes('.svg?')) score += 95;
  else if (lowerUrl.endsWith('.png') || lowerUrl.includes('.png?')) score += 55;
  else if (lowerUrl.endsWith('.webp') || lowerUrl.includes('.webp?')) score += 50;
  else if (lowerUrl.endsWith('.ico') || lowerUrl.includes('.ico?')) score += 15;

  const sizeMatch = sizes.match(/(\d+)\s*x\s*(\d+)/i);
  if (sizeMatch) {
    const dim = Number(sizeMatch[1]) || 0;
    if (dim >= 128) score += 90;
    else if (dim >= 64) score += 70;
    else if (dim >= 32) score += 35;
    else if (dim > 0 && dim <= 16) score -= 20;
  }
  return score;
}

export function isPathContainedIn(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!targetPath.trim() || !rootDir.trim()) return false;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathImpl.resolve(targetPath);
  const root = pathImpl.resolve(rootDir);
  const normResolved = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normRoot = platform === 'win32' ? root.toLowerCase() : root;
  const rootWithSep = normRoot.endsWith(pathImpl.sep) ? normRoot : normRoot + pathImpl.sep;
  return normResolved === normRoot || normResolved.startsWith(rootWithSep);
}
