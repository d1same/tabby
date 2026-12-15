import path from 'node:path';
import type { ServiceInstance } from '@tabby/shared';

export const MAX_ICON_BYTES = 256 * 1024;
export const MAX_CUSTOM_ICON_URL_LENGTH = 400_000;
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
  'microsoft-365',
  'proton-mail',
  'slack',
  'teams',
  'bitwarden',
]);

export const NO_BADGE_PRESETS = new Set([
  'google-calendar',
  'microsoft-365-admin',
  'google-admin',
  'home-assistant',
  'youtube',
  'spotify',
  'chatgpt',
  'claude',
  'gemini',
  'nextcloud',
  'jellyfin',
  'unraid',
  'proxmox',
  'google-drive',
  'notion',
  'netflix',
  'twitch',
  'bitwarden',
]);

const SESSION_PARTITION_REGEX = /^persist:[A-Za-z0-9._-]{1,100}$/;

const GOOGLE_PRESET_IDS = new Set([
  'gmail',
  'google-calendar',
  'google-messages',
  'google-drive',
  'google-admin',
  'youtube',
  'gemini',
]);

const MICROSOFT_365_EXACT_HOSTS = new Set([
  'admin.microsoft.com',
  'admin.exchange.microsoft.com',
  'admin.teams.microsoft.com',
  'entra.microsoft.com',
  'security.microsoft.com',
  'defender.microsoft.com',
  'purview.microsoft.com',
  'compliance.microsoft.com',
  'intune.microsoft.com',
  'endpoint.microsoft.com',
  'teams.microsoft.com',
  'outlook.live.com',
  'onedrive.live.com',
  'login.microsoftonline.com',
  'login.live.com',
  'login.microsoft.com',
  'account.microsoft.com',
  'myaccount.microsoft.com',
  'myapps.microsoft.com',
  'mysignins.microsoft.com',
  'portal.azure.com',
]);

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.br',
  'co.in',
  'co.nz',
  'co.kr',
  'co.za',
  'com.mx',
  'com.cn',
  'com.tw',
  'com.sg',
  'com.hk',
]);

export function isValidSessionPartition(partition: unknown): partition is string {
  return typeof partition === 'string' && SESSION_PARTITION_REGEX.test(partition);
}

export function sanitizeBadgeTag(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function sanitizeStackId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function detectCompanionKind(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === 'admin.cloud.microsoft' || host === 'admin.microsoft.com') return 'm365-admin';
    if (host === 'admin.exchange.microsoft.com') return 'exchange';
    if (host === 'entra.microsoft.com' || host === 'portal.azure.com') return 'entra';
    if (host === 'security.microsoft.com' || host === 'defender.microsoft.com') return 'security';
    if (host === 'purview.microsoft.com' || host === 'compliance.microsoft.com') return 'purview';
    if (host === 'intune.microsoft.com' || host === 'endpoint.microsoft.com') return 'intune';
    if (host === 'teams.microsoft.com' || host === 'admin.teams.microsoft.com') return 'teams';
    if (host === 'm365.cloud.microsoft' || host === 'www.office.com' || host === 'office.com') return 'm365-home';
    if (host === 'admin.google.com') return 'google-admin';
    if (host === 'drive.google.com' || host === 'docs.google.com') return 'drive';
    if (host === 'calendar.google.com') return 'calendar';
    return 'companion';
  } catch {
    return 'companion';
  }
}

/**
 * Determines whether a new-tab link opened from an email/suite service (e.g. Microsoft 365 9-dot waffle -> Admin)
 * should open inside that account's in-view Companion switcher (keeping Inbox 1 click away) rather than spawning
 * an external popup window.
 */
export function isInViewCompanionTarget(targetUrl: string, serviceUrl: string, partition: string): boolean {
  try {
    const tHost = new URL(targetUrl).hostname.toLowerCase();
    const sHost = new URL(serviceUrl).hostname.toLowerCase();
    if (tHost === sHost) return false;
    const kind = detectCompanionKind(targetUrl);
    if (kind === 'companion') return false;
    if (
      isMicrosoft365Url(serviceUrl) &&
      ['m365-admin', 'exchange', 'entra', 'security', 'purview', 'intune', 'teams', 'm365-home'].includes(kind)
    ) {
      return true;
    }
    if (
      (isGoogleSuiteUrl(serviceUrl) || isGoogleSessionPartition(partition)) &&
      ['google-admin', 'drive', 'calendar'].includes(kind)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isAllowedWebUrl(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return false;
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

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets as [number, number, number, number];
}

export function isPrivateLanHost(rawUrl: string): boolean {
  try {
    const rawHost = new URL(rawUrl).hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.lan')) {
      return true;
    }
    // IPv6 Unique Local (fc00::/7) and Link-Local (fe80::/10)
    if (host.includes(':')) {
      return /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host);
    }
    const octets = parseIpv4Octets(host);
    if (!octets) return false;
    const [a, b] = octets;
    return (
      a === 127 ||
      a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254)
    );
  } catch {
    return false;
  }
}

export function isGoogleSessionPartition(partition: string): boolean {
  return (
    partition === 'persist:group-google' ||
    partition.startsWith('persist:group-google-') ||
    partition.startsWith('persist:group-google_')
  );
}

export function isGoogleSuiteUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'google.com' ||
      host.endsWith('.google.com') ||
      host.endsWith('.googleusercontent.com') ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com')
    );
  } catch {
    return false;
  }
}

/**
 * Recognizes Microsoft 365 / Office 365 webmail, Admin Center, Exchange, Entra ID,
 * Defender/Security, Purview, Intune, Teams, SharePoint & M365 SSO hosts so every link
 * inside a tenant stays strictly locked inside that tenant's isolated Tabby cookie jar.
 */
export function isMicrosoft365Url(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (MICROSOFT_365_EXACT_HOSTS.has(host)) return true;
    return (
      host === 'office.com' ||
      host.endsWith('.office.com') ||
      host === 'office365.com' ||
      host.endsWith('.office365.com') ||
      host === 'microsoft365.com' ||
      host.endsWith('.microsoft365.com') ||
      host === 'cloud.microsoft' ||
      host.endsWith('.cloud.microsoft') ||
      host === 'sharepoint.com' ||
      host.endsWith('.sharepoint.com') ||
      host.endsWith('.admin.microsoft.com')
    );
  } catch {
    return false;
  }
}

/**
 * Determines whether a partition/service should keep Electron's untouched native UA
 * (required for Google Sign-In & 2FA without triggering /v3/signin/rejected), covering
 * both shared Google groups AND any isolated Gmail / Google Workspace / Google Admin account.
 */
export function shouldUseNativeGoogleUa(
  partition: string,
  serviceUrl?: string,
  services?: readonly ServiceInstance[]
): boolean {
  if (isGoogleSessionPartition(partition)) return true;
  if (serviceUrl && isGoogleSuiteUrl(serviceUrl)) return true;
  if (services) {
    return services.some(
      (s) =>
        s.sessionPartition === partition &&
        (GOOGLE_PRESET_IDS.has(s.presetId) || isGoogleSuiteUrl(s.url))
    );
  }
  return false;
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
  const lower = hostname.toLowerCase().trim();
  if (!lower) return '';
  // Never slice IPv4/IPv6 literals — two distinct LAN IPs like 192.168.1.10 and 10.0.1.10 must never collide
  if (lower.includes(':') || parseIpv4Octets(lower)) {
    return lower;
  }
  const parts = lower.replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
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
    // Keep Google Workspace / Admin / Docs / Drive / Calendar links inside any isolated or shared Google session
    if ((isGoogleSessionPartition(partition) || isGoogleSuiteUrl(serviceUrl)) && isGoogleSuiteUrl(targetUrl)) {
      return true;
    }
    // Keep Microsoft 365 / Office 365 / Admin Center / Exchange / Entra / Teams / SharePoint links inside that tenant's isolated session
    if (isMicrosoft365Url(serviceUrl) && isMicrosoft365Url(targetUrl)) {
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
  const combined = `${title || ''} ${body || ''}`.trim();
  if (!combined) return null;

  const prefixed = combined.match(/\bG-(\d{6})\b/i);
  if (prefixed) return prefixed[1];

  const hasContext =
    /\b(code|otp|pin|passcode|verif(?:y|ication)|2fa|mfa|security|login|sign[\s-]?in|confirm(?:ation)?|token|one[\s-]?time|auth(?:entication)?)\b/i.test(
      combined
    );
  if (!hasContext) return null;

  // Match 6-digit split codes like "123-456" or "123 456" (avoiding currency/phone prefixes)
  const hyphenated = combined.match(/(?<![\d+$€£¥])(\d{3})[-\s](\d{3})(?!\d|\.\d)/);
  if (hyphenated) return `${hyphenated[1]}${hyphenated[2]}`;

  // Match contiguous 4–8 digit codes, skipping currency, phone '+', decimals, and plausible 4-digit years
  const digitMatches = [...combined.matchAll(/(?<![\d+$€£¥])(?<!\d\.)(\d{4,8})(?!\d|\.\d)/g)];
  for (const m of digitMatches) {
    const candidate = m[1];
    if (candidate.length === 4) {
      const asNum = Number(candidate);
      if (asNum >= 1990 && asNum <= 2035) continue;
    }
    return candidate;
  }
  return null;
}

export function extractBadgeFromTitle(title: string): { count: number; hasDot: boolean } {
  if (!title) return { count: 0, hasDot: false };
  const leadingMatch = title.match(/^\s*[\(\[](\d+)\+?[\)\]]/);
  if (leadingMatch) {
    const n = Number(leadingMatch[1]) || 0;
    return n > 0 ? { count: n, hasDot: true } : { count: 0, hasDot: false };
  }
  const inlineMatches = [...title.matchAll(/\((\d+)\+?\)/g)];
  for (const m of inlineMatches) {
    const raw = m[1];
    const n = Number(raw) || 0;
    if (n <= 0) continue;
    // Skip plausible years such as "(2026)" inside document/video titles
    if (raw.length === 4 && n >= 1900 && n <= 2099) continue;
    return { count: n, hasDot: true };
  }
  if (/^[•●\*]/.test(title.trim())) {
    return { count: 0, hasDot: true };
  }
  return { count: 0, hasDot: false };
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
    if (host === 'admin.google.com') return 'admin';
    if (host === 'calendar.google.com') return 'calendar';
    if (host === 'messages.google.com') return 'sms';
    if (host === 'drive.google.com' || host === 'docs.google.com') return 'drive';
    if (
      host === 'admin.cloud.microsoft' ||
      host === 'admin.microsoft.com' ||
      host === 'admin.exchange.microsoft.com' ||
      host === 'entra.microsoft.com' ||
      host === 'security.microsoft.com' ||
      host === 'purview.microsoft.com' ||
      host === 'intune.microsoft.com'
    ) {
      return 'admin';
    }
    if (
      host === 'outlook.office.com' ||
      host === 'outlook.office365.com' ||
      host === 'm365.cloud.microsoft' ||
      host === 'office.com'
    ) {
      return 'microsoft-365';
    }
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

export function isSafeSvgText(svgText: string): boolean {
  const head = svgText.slice(0, 512).trimStart();
  const hasSvgRoot =
    /^<svg[\s>]/i.test(head) ||
    (/^<\?xml\b/i.test(head) && /<svg[\s>]/i.test(svgText.slice(0, 2048)));
  if (!hasSvgRoot) return false;
  if (
    /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|javascript:|vbscript:|data:\s*text\/html|on[a-z]+\s*=|&#x?0*(?:106|6a|74|116|118|76)/i.test(
      svgText
    )
  ) {
    return false;
  }
  return true;
}

export function isSafeCustomIconUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CUSTOM_ICON_URL_LENGTH) return false;
  if (isAllowedWebUrl(raw)) return true;
  const match = raw.match(
    /^data:image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,([A-Za-z0-9+/=]+)$/
  );
  if (!match) return false;
  if (match[1] === 'svg+xml') {
    try {
      const decoded = Buffer.from(match[2], 'base64').toString('utf8');
      return isSafeSvgText(decoded);
    } catch {
      return false;
    }
  }
  return true;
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
  // SVG (only allow clean static SVG whose body actually starts with <svg or <?xml ... <svg)
  const fullText = buf.toString('utf8');
  if (
    (contentTypeHeader.toLowerCase().includes('svg') || /^\s*(?:<svg|<\?xml)/i.test(fullText.slice(0, 64))) &&
    isSafeSvgText(fullText)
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
