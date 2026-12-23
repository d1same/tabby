import path from 'node:path';
import type { ServiceInstance, ServiceStack, TabbyWorkspaceState, Workspace } from '@tabby/shared';

export const MAX_ICON_BYTES = 256 * 1024;
export const MAX_CUSTOM_ICON_URL_LENGTH = 400_000;
export const SESSION_COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

// Security: Never promote session-only cookies for password managers / vaults so vault lock timeouts remain enforced.
// Note: pass.proton.me is excluded (not all of proton.me) so Proton Mail (mail.proton.me) stays signed in across restarts.
export const NEVER_PERSIST_SESSION_COOKIE_DOMAINS: readonly string[] = [
  'bitwarden.com',
  'bitwarden.eu',
  'vaultwarden',
  '1password.com',
  '1password.eu',
  '1password.ca',
  'lastpass.com',
  'dashlane.com',
  'pass.proton.me',
  'keepass',
];

// High-privilege admin portals whose session-only cookies must NEVER be promoted to 30-day persistent cookies
export const ADMIN_PORTAL_NO_PROMOTE_DOMAINS: readonly string[] = [
  'admin.microsoft.com',
  'admin.cloud.microsoft',
  'admin.exchange.microsoft.com',
  'admin.teams.microsoft.com',
  'admin.google.com',
  'portal.azure.com',
  'entra.microsoft.com',
  'security.microsoft.com',
  'defender.microsoft.com',
  'purview.microsoft.com',
  'compliance.microsoft.com',
  'intune.microsoft.com',
  'endpoint.microsoft.com',
];

// Domains whose real login/auth cookies already carry explicit long-term expirations and therefore
// NEVER need Tabby's 30-day session-cookie promotion. Any cookie these domains mark as session-only
// is intentionally ephemeral (per-session routing, WAA/BotGuard attestation, CSRF/handshake state);
// promoting or rewriting it via cookies.set() freezes stale state across restarts and strips
// Chromium-internal cookie metadata (sourceScheme, priority, sameParty, DBSC binding).
export const NO_PROMOTE_SELF_PERSISTING_DOMAINS: readonly string[] = [
  'google.com',
  'youtube.com',
  'googleapis.com',
  'gstatic.com',
  'withgoogle.com',
  'labs.google',
];

// Transient OAuth / OIDC / CSRF / anti-bot handshake cookies that must NEVER be promoted to 30-day
// persistent cookies (persisting them bloats headers, breaks Cloudflare/WAA checks, or causes
// HTTP 400 "Request Header or Cookie Too Large" on Microsoft 365 / Entra ID).
export const TRANSIENT_AUTH_COOKIE_PREFIXES: readonly string[] = [
  'openidconnect.nonce.',
  'openidconnect.codeverifier.',
  'esctx',
  'x-ms-cpim-trans',
  '__cf_bm',
  'cf_clearance',
  '__cflb',
  '__cfwaitingroom',
  '__host-next-auth.csrf-token',
  '__secure-next-auth.callback-url',
  'next-auth.csrf-token',
  'next-auth.pkce.',
  'next-auth.state',
  '__host-authjs.csrf-token',
  'authjs.csrf-token',
  'xsrf-token',
  'csrftoken',
  '_csrf',
];

// Hosts whose main JS world & ServiceWorker globals must stay 100% unmodified by Tabby's
// Notification / Badging prototype hooks (Google Sign-In, Google AI / Gemini / WAA BotGuard,
// Google Admin, and AI assistant apps that run strict environment/bot attestation and don't
// use Tabby's chat/mail notification bridge).
export const UNTOUCHED_MAIN_WORLD_EXACT_HOSTS: readonly string[] = [
  'accounts.google.com',
  'accounts.youtube.com',
  'oauth2.googleapis.com',
  'gds.google.com',
  'consent.google.com',
  'gemini.google.com',
  'aistudio.google.com',
  'notebooklm.google.com',
  'labs.google',
  'jules.google.com',
  'stitch.withgoogle.com',
  'opal.google',
  'admin.google.com',
  'chatgpt.com',
  'chat.openai.com',
  'auth.openai.com',
  'claude.ai',
  'auth.anthropic.com',
  'perplexity.ai',
  'www.perplexity.ai',
  'grok.com',
  'deepseek.com',
  'chat.deepseek.com',
];

export const UNTOUCHED_MAIN_WORLD_SUFFIXES: readonly string[] = [
  '.accounts.google.com',
  '.gemini.google.com',
  '.aistudio.google.com',
  '.notebooklm.google.com',
  '.labs.google',
  '.chatgpt.com',
  '.claude.ai',
];

export const SW_PRELOAD_EXCLUDE_MATCHES: readonly string[] = [
  'https://accounts.google.com/*',
  'https://*.accounts.google.com/*',
  'https://accounts.youtube.com/*',
  'https://oauth2.googleapis.com/*',
  'https://gemini.google.com/*',
  'https://*.gemini.google.com/*',
  'https://aistudio.google.com/*',
  'https://*.aistudio.google.com/*',
  'https://notebooklm.google.com/*',
  'https://*.notebooklm.google.com/*',
  'https://labs.google/*',
  'https://*.labs.google/*',
  'https://jules.google.com/*',
  'https://stitch.withgoogle.com/*',
  'https://opal.google/*',
  'https://admin.google.com/*',
  'https://chatgpt.com/*',
  'https://*.chatgpt.com/*',
  'https://chat.openai.com/*',
  'https://auth.openai.com/*',
  'https://claude.ai/*',
  'https://*.claude.ai/*',
  'https://perplexity.ai/*',
  'https://www.perplexity.ai/*',
  'https://grok.com/*',
  'https://deepseek.com/*',
  'https://chat.deepseek.com/*',
];

const COOKIE_INSERT_CAUSES = new Set([
  'inserted',
  'inserted-no-change-overwrite',
  'inserted-no-value-change-overwrite',
  'explicit', // legacy Electron compatibility
]);

export function isCookieInsertCause(cause: string): boolean {
  return COOKIE_INSERT_CAUSES.has(cause);
}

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

// Must start with alphanumeric so persist:. and persist:.. are strictly rejected
const SESSION_PARTITION_REGEX = /^persist:[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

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
  'admin.cloud.microsoft',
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
  'teams.live.com',
  'outlook.live.com',
  'outlook.cloud.microsoft',
  'onedrive.live.com',
  'login.microsoftonline.com',
  'login.live.com',
  'login.microsoft.com',
  'login.windows.net',
  'sts.windows.net',
  'account.microsoft.com',
  'account.activedirectory.windowsazure.com',
  'myaccount.microsoft.com',
  'myapps.microsoft.com',
  'myapplications.microsoft.com',
  'mysignins.microsoft.com',
  'portal.azure.com',
]);

const TRUSTED_OAUTH_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'oauth2.googleapis.com',
  'gds.google.com',
  'myaccount.google.com',
  'consent.google.com',
  'ogs.google.com',
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.microsoftonline.de',
  'login.live.com',
  'login.microsoft.com',
  'login.windows.net',
  'sts.windows.net',
  'appleid.apple.com',
  'idmsa.apple.com',
  'id.apple.com',
  'github.com',
  'login.yahoo.com',
  'id.atlassian.com',
  'auth.atlassian.com',
  'account.proton.me',
  'discord.com',
  'slack.com',
  'auth.openai.com',
  'auth.anthropic.com',
  'login.salesforce.com',
  'login.x.com',
  'api.x.com',
  'api.twitter.com',
  'accounts.spotify.com',
]);

const TRUSTED_OAUTH_SUFFIXES: readonly string[] = [
  '.accounts.google.com',
  '.auth0.com',
  '.okta.com',
  '.oktapreview.com',
  '.onelogin.com',
  '.duosecurity.com',
  '.pingidentity.com',
  '.b2clogin.com',
  '.cloudflareaccess.com',
  '.clerk.accounts.dev',
  '.clerk.com',
  '.workos.com',
  '.jumpcloud.com',
  '.awsapps.com',
  '.amazoncognito.com',
  '.kinde.com',
  '.stytch.com',
];

const GOOGLE_REGIONAL_AUTH_HOST_RE = /^accounts\.google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;
const GOOGLE_REGIONAL_COOKIE_DOMAIN_RE = /^(?:[a-z0-9-]+\.)*google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/;

export function isGoogleRegionalAuthHost(hostname: string): boolean {
  return GOOGLE_REGIONAL_AUTH_HOST_RE.test(hostname.trim().toLowerCase());
}

const MAIL_OR_CHAT_HOSTS = new Set([
  'mail.google.com',
  'outlook.office.com',
  'outlook.office365.com',
  'outlook.cloud.microsoft',
  'outlook.live.com',
  'mail.proton.me',
  'web.whatsapp.com',
  'web.telegram.org',
  'messages.google.com',
  'discord.com',
  'app.slack.com',
  'teams.microsoft.com',
  'teams.live.com',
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
  // Multi-tenant PaaS / static hosting / tunnel suffixes (each subdomain is an independent tenant!)
  'github.io',
  'gitlab.io',
  'bitbucket.io',
  'pages.dev',
  'workers.dev',
  'netlify.app',
  'vercel.app',
  'web.app',
  'firebaseapp.com',
  'appspot.com',
  'herokuapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'repl.co',
  'glitch.me',
  'ngrok.io',
  'ngrok-free.app',
  'trycloudflare.com',
  'sharepoint.com',
  'googleusercontent.com',
]);

export function isValidSessionPartition(partition: unknown): partition is string {
  return typeof partition === 'string' && SESSION_PARTITION_REGEX.test(partition) && !partition.includes('..');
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
    if (host === 'teams.microsoft.com' || host === 'teams.live.com' || host === 'admin.teams.microsoft.com') return 'teams';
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
    if (host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.endsWith('.local') || host.endsWith('.lan')) {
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
      a === 0 ||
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

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const rawHost = new URL(rawUrl).hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '::') return true;
    const octets = parseIpv4Octets(host);
    return Boolean(octets && (octets[0] === 127 || octets[0] === 0));
  } catch {
    return false;
  }
}

export function normalizeSyncServerUrl(raw: string, allowLanHttp = false): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Enter your Tabby Server URL');
  }
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withProto);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must start with http:// or https://');
  }
  if (parsed.protocol === 'http:' && !isLoopbackUrl(parsed.toString())) {
    if (isPrivateLanHost(parsed.toString())) {
      if (!allowLanHttp) {
        throw new Error(
          'HTTPS is required by default. For a private LAN server (e.g. 10.x / 192.168.x), check "Allow HTTP on private LAN" below or use your HTTPS URL.'
        );
      }
    } else {
      throw new Error('HTTPS is required for remote internet servers (HTTP is only allowed for localhost or opted-in private LAN addresses).');
    }
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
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
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    // Intentionally excludes *.googleusercontent.com (untrusted user-uploaded content)
    return (
      host === 'google.com' ||
      host.endsWith('.google.com') ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com')
    );
  } catch {
    return false;
  }
}

/**
 * Recognizes Microsoft 365 / Office 365 webmail, Admin Center, Exchange, Entra ID,
 * Defender/Security, Purview, Intune, Teams & M365 SSO hosts so every link inside a
 * tenant stays strictly locked inside that tenant's isolated Tabby cookie jar.
 * Excludes wildcard *.sharepoint.com so cross-tenant SharePoint links cannot cross tenant boundaries.
 */
export function isMicrosoft365Url(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (MICROSOFT_365_EXACT_HOSTS.has(host)) return true;
    return (
      host === 'office.com' ||
      host.endsWith('.office.com') ||
      host === 'office365.com' ||
      host.endsWith('.office365.com') ||
      host === 'microsoft365.com' ||
      host.endsWith('.microsoft365.com') ||
      host === 'microsoftonline.com' ||
      host.endsWith('.microsoftonline.com') ||
      host === 'cloud.microsoft' ||
      host.endsWith('.cloud.microsoft') ||
      host.endsWith('.admin.microsoft.com')
    );
  } catch {
    return false;
  }
}

/**
 * Exact allowlist of trusted OAuth/OIDC identity providers permitted to open interactive sign-in popups
 * inside a service's isolated partition (never uses unanchored /oauth|/authorize path matching).
 */
export function isTrustedOAuthHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (TRUSTED_OAUTH_EXACT_HOSTS.has(host)) return true;
    if (isGoogleRegionalAuthHost(host)) return true;
    if (TRUSTED_OAUTH_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
    // Firebase Auth OAuth handler path only (never trust arbitrary *.firebaseapp.com / *.web.app apps)
    if (
      (host.endsWith('.firebaseapp.com') || host.endsWith('.web.app')) &&
      parsed.pathname.startsWith('/__/auth/')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Determines whether a partition/service is a Google session/app (shared Google groups or isolated
 * Gmail / Google Workspace / Google Admin / Gemini / YouTube account).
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

function isWhatsAppHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'web.whatsapp.com' || host === 'whatsapp.com' || host.endsWith('.whatsapp.com');
  } catch {
    return false;
  }
}

/**
 * Determines whether a partition/URL strictly requires a bare stock Chrome User-Agent without a
 * Tabby/<ver> browser token. Empirically, WhatsApp Web rejects any custom browser token while
 * Google Sign-In (/v3/signin/rejected) rejects bare stock Chrome UA in Electron — so only
 * WhatsApp uses bare CHROME_UA, and every other app + every Google/OAuth flow uses TABBY_BROWSER_UA
 * (which omits Electron/<ver> while passing Google Sign-In, Gemini, ChatGPT, Claude, Notion, etc.).
 */
export function shouldUseStrictChromeUa(
  partition: string,
  serviceUrl?: string,
  services?: readonly ServiceInstance[]
): boolean {
  if (serviceUrl && (isGoogleAuthUrl(serviceUrl) || isTrustedOAuthHost(serviceUrl))) {
    return false;
  }
  if (serviceUrl && isWhatsAppHost(serviceUrl)) return true;
  const lowerPart = (partition || '').toLowerCase();
  if (
    lowerPart === 'persist:service-whatsapp' ||
    lowerPart.startsWith('persist:service-whatsapp-') ||
    lowerPart.startsWith('persist:service-whatsapp_')
  ) {
    return true;
  }
  if (services) {
    return services.some(
      (s) => s.sessionPartition === partition && (s.presetId === 'whatsapp' || isWhatsAppHost(s.url))
    );
  }
  return false;
}

export function isGoogleAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'accounts.google.com' ||
      host.endsWith('.accounts.google.com') ||
      isGoogleRegionalAuthHost(host) ||
      host === 'accounts.youtube.com' ||
      host === 'oauth2.googleapis.com' ||
      host === 'gds.google.com' ||
      host === 'consent.google.com'
    ) {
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

function isLocalOrIpHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.includes(':') ||
    Boolean(parseIpv4Octets(host))
  );
}

export function isSameAppOrOrigin(targetUrl: string, serviceUrl: string, partition: string): boolean {
  try {
    const t = new URL(targetUrl);
    const s = new URL(serviceUrl);
    if (t.protocol !== 'http:' && t.protocol !== 'https:') return false;
    // Never allow HTTPS -> HTTP downgrade inside the same authenticated app boundary
    if (s.protocol === 'https:' && t.protocol !== 'https:') return false;
    if (t.origin === s.origin) return true;

    // For IPs, localhost, single-label, and .local/.lan hosts, require exact origin (scheme + host + port)
    if (isLocalOrIpHost(t.hostname) || isLocalOrIpHost(s.hostname)) {
      return false;
    }

    // Keep Google Workspace / Admin / Docs / Drive / Calendar links inside any isolated or shared Google session
    if ((isGoogleSessionPartition(partition) || isGoogleSuiteUrl(serviceUrl)) && isGoogleSuiteUrl(targetUrl)) {
      return t.port === s.port;
    }
    // Keep Microsoft 365 / Office 365 / Admin Center / Exchange / Entra / Teams links inside that tenant's isolated session
    if (isMicrosoft365Url(serviceUrl) && isMicrosoft365Url(targetUrl)) {
      return t.port === s.port;
    }

    // Same registrable domain only when ports match and neither is an untrusted bare multi-tenant suffix
    if (t.port !== s.port) return false;
    const tDom = getRegistrableDomain(t.hostname);
    const sDom = getRegistrableDomain(s.hostname);
    if (tDom && tDom === sDom && !MULTI_PART_PUBLIC_SUFFIXES.has(tDom)) {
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
    return NEVER_PERSIST_SESSION_COOKIE_DOMAINS.some(
      (blocked) =>
        host === blocked ||
        host.endsWith(`.${blocked}`) ||
        host.includes('vaultwarden') ||
        host.includes('keepass')
    );
  } catch {
    return false;
  }
}

export function isVaultPartitionOrDomain(
  partition: string,
  services: readonly ServiceInstance[],
  cookieDomain?: string
): boolean {
  const lowerPart = partition.toLowerCase();
  if (
    lowerPart.includes('bitwarden') ||
    lowerPart.includes('vault') ||
    lowerPart.includes('1password') ||
    lowerPart.includes('lastpass') ||
    lowerPart.includes('dashlane') ||
    lowerPart.includes('keepass')
  ) {
    return true;
  }
  if (services.some((s) => s.sessionPartition === partition && isVaultService(s))) {
    return true;
  }
  if (cookieDomain) {
    const clean = cookieDomain.replace(/^\./, '').toLowerCase();
    return NEVER_PERSIST_SESSION_COOKIE_DOMAINS.some(
      (blocked) =>
        clean === blocked ||
        clean.endsWith(`.${blocked}`) ||
        clean.includes('vaultwarden') ||
        clean.includes('keepass')
    );
  }
  return false;
}

export function isAdminPortalDomain(domain: string | undefined): boolean {
  if (!domain) return false;
  const clean = domain.replace(/^\./, '').toLowerCase();
  return ADMIN_PORTAL_NO_PROMOTE_DOMAINS.some((d) => clean === d || clean.endsWith(`.${d}`));
}

export function isSelfPersistingCookieDomain(domain: string | undefined): boolean {
  if (!domain) return false;
  const clean = domain.replace(/^\./, '').toLowerCase();
  if (GOOGLE_REGIONAL_COOKIE_DOMAIN_RE.test(clean)) return true;
  return NO_PROMOTE_SELF_PERSISTING_DOMAINS.some((d) => clean === d || clean.endsWith(`.${d}`));
}

export function isUntouchedMainWorldHost(rawHostOrUrl: string | undefined): boolean {
  if (!rawHostOrUrl) return false;
  let host = rawHostOrUrl.trim().toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  if (!host) return false;
  if (UNTOUCHED_MAIN_WORLD_EXACT_HOSTS.includes(host)) return true;
  if (isGoogleRegionalAuthHost(host)) return true;
  return UNTOUCHED_MAIN_WORLD_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export interface PersistedCookiePlan {
  dedupeKey: string;
  details: Electron.CookiesSetDetails;
}

export function buildPersistedCookieDetails(
  cookie: Pick<
    Electron.Cookie,
    'name' | 'value' | 'domain' | 'path' | 'secure' | 'httpOnly' | 'sameSite' | 'session' | 'expirationDate' | 'hostOnly'
  > & { partitionKey?: unknown },
  partition: string,
  services: readonly ServiceInstance[],
  nowMs = Date.now()
): PersistedCookiePlan | null {
  if (!cookie.session || cookie.expirationDate) return null;
  if (!cookie.domain || !cookie.name) return null;
  // Never promote CHIPS partitioned cookies (rewriting without partitionKey would leak cross-site state)
  if (cookie.partitionKey !== undefined && cookie.partitionKey !== null && cookie.partitionKey !== '') {
    return null;
  }
  if (isVaultPartitionOrDomain(partition, services, cookie.domain)) return null;
  if (isAdminPortalDomain(cookie.domain)) return null;
  if (isSelfPersistingCookieDomain(cookie.domain)) return null;

  const lowerName = cookie.name.toLowerCase();
  if (TRANSIENT_AUTH_COOKIE_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) {
    return null;
  }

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

export function isMailOrChatUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return MAIL_OR_CHAT_HOSTS.has(host) || host.endsWith('.slack.com');
  } catch {
    return false;
  }
}

export function isMailOrChatService(svc: ServiceInstance): boolean {
  return (
    svc.category === 'messaging' ||
    svc.category === 'mail-calendar' ||
    NEVER_AUTO_SLEEP_PRESETS.has(svc.presetId) ||
    svc.stackId === 'stack-mail' ||
    isMailOrChatUrl(svc.url)
  );
}

export function isProtectedFromAutoSleep(
  svc: ServiceInstance,
  stacks?: readonly ServiceStack[]
): boolean {
  if (isVaultService(svc)) return true;
  if (svc.notificationsEnabled === false) return false;
  if (svc.stackId && stacks) {
    const stack = stacks.find((st) => st.id === svc.stackId);
    if (stack && stack.keepAlive === false) return false;
  }
  return isMailOrChatService(svc);
}

export function isAutoStartService(
  svc: ServiceInstance,
  stacks?: readonly ServiceStack[]
): boolean {
  return isProtectedFromAutoSleep(svc, stacks) && svc.notificationsEnabled !== false && !isVaultService(svc);
}

export function isOtpAutoCopyEligible(svc: ServiceInstance): boolean {
  return !isVaultService(svc) && isMailOrChatService(svc);
}

const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Non-destructive union merge of two workspace snapshots (used on first Server Sync pairing and 409 sync conflict
 * recovery) honoring timestamped deletedServiceIds tombstones so deleted services do not resurrect across syncs,
 * and preserving stricter/newer security preferences.
 */
export function mergeWorkspaceStates(
  local: TabbyWorkspaceState,
  remote: TabbyWorkspaceState
): TabbyWorkspaceState {
  const nowMs = Date.now();
  const wsMap = new Map<string, Workspace>();
  for (const w of remote.workspaces || []) {
    if (w?.id && w?.name) wsMap.set(w.id, w);
  }
  for (const w of local.workspaces || []) {
    if (w?.id && w?.name) wsMap.set(w.id, w);
  }

  const stackMap = new Map<string, ServiceStack>();
  for (const st of remote.stacks || []) {
    if (st?.id && st?.name) stackMap.set(st.id, st);
  }
  for (const st of local.stacks || []) {
    if (st?.id && st?.name) stackMap.set(st.id, st);
  }

  // Merge deletedServiceIds tombstones (keep latest timestamp per service ID, prune >30d old)
  const tombstones: Record<string, string> = {};
  const ingestTombstones = (src?: Record<string, string>) => {
    if (!src || typeof src !== 'object') return;
    for (const [id, iso] of Object.entries(src)) {
      if (!id || typeof iso !== 'string') continue;
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts) || nowMs - ts > TOMBSTONE_RETENTION_MS) continue;
      const existing = tombstones[id] ? Date.parse(tombstones[id]) : 0;
      if (ts >= existing) tombstones[id] = new Date(ts).toISOString();
    }
  };
  ingestTombstones(remote.deletedServiceIds);
  ingestTombstones(local.deletedServiceIds);

  const serviceMap = new Map<string, ServiceInstance>();
  const shouldExcludeByTombstone = (svc: ServiceInstance): boolean => {
    const deletedIso = tombstones[svc.id];
    if (!deletedIso) return false;
    const deletedTs = Date.parse(deletedIso);
    const createdTs = Date.parse(svc.createdAt) || 0;
    return deletedTs >= createdTs;
  };

  for (const s of remote.services || []) {
    if (s?.id && !shouldExcludeByTombstone(s)) serviceMap.set(s.id, s);
  }
  for (const s of local.services || []) {
    if (s?.id && !shouldExcludeByTombstone(s)) serviceMap.set(s.id, s);
  }

  const services = Array.from(serviceMap.values())
    .sort((a, b) => a.order - b.order)
    .map((s, idx) => ({ ...s, order: idx }));
  const workspaces = Array.from(wsMap.values()).sort((a, b) => a.order - b.order);
  const stacks = Array.from(stackMap.values()).sort((a, b) => a.order - b.order);

  const activeServiceId =
    local.activeServiceId && serviceMap.has(local.activeServiceId)
      ? local.activeServiceId
      : remote.activeServiceId && serviceMap.has(remote.activeServiceId)
        ? remote.activeServiceId
        : services[0]?.id ?? null;

  // Prefer the newer side for security toggles, defaulting to the stricter option on equal/missing timestamps
  const localUpdatedMs = local.updatedAt ? Date.parse(local.updatedAt) : 0;
  const remoteUpdatedMs = remote.updatedAt ? Date.parse(remote.updatedAt) : 0;
  const newer = remoteUpdatedMs > localUpdatedMs ? remote : local;
  const keepSessionCookies =
    local.keepSessionCookies === false && remote.keepSessionCookies === false
      ? false
      : newer.keepSessionCookies !== undefined
        ? newer.keepSessionCookies
        : local.keepSessionCookies !== false && remote.keepSessionCookies !== false;
  const clipboardAutoClearSeconds =
    newer.clipboardAutoClearSeconds !== undefined
      ? newer.clipboardAutoClearSeconds
      : local.clipboardAutoClearSeconds ?? remote.clipboardAutoClearSeconds ?? 45;

  return {
    ...remote,
    ...local,
    version: 1,
    workspaces,
    services,
    ...(stacks.length > 0 ? { stacks } : { stacks: undefined }),
    ...(Object.keys(tombstones).length > 0 ? { deletedServiceIds: tombstones } : { deletedServiceIds: undefined }),
    activeServiceId,
    keepSessionCookies,
    clipboardAutoClearSeconds,
    updatedAt: new Date().toISOString(),
  };
}

export function extractOtpCode(title: string, body: string): string | null {
  const combined = `${title || ''} ${body || ''}`.trim();
  if (!combined) return null;

  const prefixed = combined.match(/\bG-(\d{6})\b/i);
  if (prefixed) return prefixed[1];

  const hasContext =
    /\b(code|otp|pin|passcode|verif(?:y|ication)|2fa|mfa|security|login|sign[\s-]?in|confirm(?:ation)?|token|one[\s-]?time|single[\s-]?use|temporary|secret|auth(?:entication)?)\b/i.test(
      combined
    );
  if (!hasContext) return null;

  // Match 6-digit split codes ("123-456" / "123 456") and 8-digit split codes ("1234-5678" / "1234 5678")
  const split6 = combined.match(/(?<![\d+$€£¥])(\d{3})[-\s](\d{3})(?!\d|\.\d)/);
  if (split6) return `${split6[1]}${split6[2]}`;

  const split8 = combined.match(/(?<![\d+$€£¥])(\d{4})[-\s](\d{4})(?!\d|\.\d)/);
  if (split8) return `${split8[1]}${split8[2]}`;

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
  const parseDigits = (raw: string): number => Number(raw.replace(/[,\s]/g, '')) || 0;

  // Leading badge e.g. "(3) WhatsApp", "(1,234) Gmail", "[12] Outlook"
  const leadingMatch = title.match(/^\s*[\(\[](\d[\d,]*)\+?[\)\]]/);
  if (leadingMatch) {
    const n = parseDigits(leadingMatch[1]);
    return n > 0 ? { count: n, hasDot: true } : { count: 0, hasDot: false };
  }

  // Inline badge e.g. "Inbox (1,234) - user@gmail.com - Gmail"
  const inlineMatches = [...title.matchAll(/\((\d[\d,]*)\+?\)/g)];
  for (const m of inlineMatches) {
    const raw = m[1];
    const cleanDigits = raw.replace(/,/g, '');
    const n = Number(cleanDigits) || 0;
    if (n <= 0) continue;
    // Skip plausible years such as "(2026)" inside document/video titles
    if (!raw.includes(',') && cleanDigits.length === 4 && n >= 1900 && n <= 2099) continue;
    return { count: n, hasDot: true };
  }

  // Natural-language unread title e.g. Telegram Web K "1 unread message" / "5 new messages"
  const unreadPhrase = title.match(/\b(\d[\d,]*)\s+(?:unread|new)\s+messages?\b/i);
  if (unreadPhrase) {
    const n = parseDigits(unreadPhrase[1]);
    return n > 0 ? { count: n, hasDot: true } : { count: 0, hasDot: false };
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
      host === 'outlook.cloud.microsoft' ||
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
  // Strictly allow only embedded image data URLs (never remote http/https icons that leak IPs/cookies via defaultSession)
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
