import crypto from 'node:crypto';

export const GITHUB_RELEASES_BASE = 'https://github.com/d1same/tabby/releases';
export const RELEASES_PAGE_URL = `${GITHUB_RELEASES_BASE}/latest`;
export const LATEST_YML_URL = `${GITHUB_RELEASES_BASE}/latest/download/latest.yml`;
export const MAX_UPDATE_BYTES = 512 * 1024 * 1024; // 512 MB safety cap

export interface ParsedUpdateManifest {
  version: string;
  fileName: string;
  sha512: string;
  downloadUrl: string;
}

export function isTrustedGitHubHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

export function isNewerSemver(latest: string, current: string): boolean {
  const parse = (v: string): [number, number, number, string[]] | null => {
    const cleaned = v.trim().replace(/^v/i, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
    if (!m) return null;
    const prerelease = m[4] ? m[4].split('.').filter(Boolean) : [];
    return [Number(m[1]), Number(m[2]), Number(m[3]), prerelease];
  };
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  const preA = a[3];
  const preB = b[3];
  if (preA.length === 0 && preB.length === 0) return false;
  // Stable release beats prerelease of the same major.minor.patch
  if (preA.length === 0 && preB.length > 0) return true;
  if (preA.length > 0 && preB.length === 0) return false;

  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === undefined) return false;
    if (idB === undefined) return true;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) > Number(idB);
    if (numA !== numB) return !numA; // Per SemVer 2.0.0, non-numeric identifiers have higher precedence than numeric
    return idA > idB;
  }
  return false;
}

export function parseLatestYml(yamlText: string): ParsedUpdateManifest | null {
  const readScalar = (key: string): string | null => {
    const re = new RegExp(`^${key}:\\s*['"]?([^'"\\r\\n]+)['"]?\\s*$`, 'm');
    const match = re.exec(yamlText);
    return match ? match[1].trim() : null;
  };
  const version = readScalar('version');
  const fileName = readScalar('path');
  const sha512 = readScalar('sha512');
  if (!version || !fileName || !sha512) return null;
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
  if (!/^[A-Za-z0-9._-]+\.exe$/.test(fileName)) return null;
  if (!/^[A-Za-z0-9+/=]{86,92}$/.test(sha512)) return null;
  if (Buffer.from(sha512, 'base64').length !== 64) return null;

  return {
    version,
    fileName,
    sha512,
    downloadUrl: `${GITHUB_RELEASES_BASE}/download/v${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`,
  };
}

export function verifySha512Digest(actualDigest: Buffer, expectedBase64: string): boolean {
  if (!/^[A-Za-z0-9+/=]{86,92}$/.test(expectedBase64)) return false;
  const expectedDigest = Buffer.from(expectedBase64, 'base64');
  if (expectedDigest.length !== 64 || actualDigest.length !== 64) return false;
  return crypto.timingSafeEqual(actualDigest, expectedDigest);
}

/**
 * Fetches a GitHub Releases HTTPS URL while validating EVERY redirect hop against
 * isTrustedGitHubHttpsUrl so credentials/requests never leak to an untrusted host.
 */
export async function fetchTrustedGitHubUrl(
  initialUrl: string,
  init: Omit<RequestInit, 'redirect'> = {},
  fetchImpl: typeof fetch = fetch,
  maxRedirects = 5
): Promise<{ res: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isTrustedGitHubHttpsUrl(currentUrl)) {
      throw new Error('Blocked update request to untrusted host');
    }
    const res = await fetchImpl(currentUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${res.status}) missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isTrustedGitHubHttpsUrl(nextUrl)) {
        throw new Error('Blocked update redirect to untrusted host');
      }
      currentUrl = nextUrl;
      continue;
    }
    return { res, finalUrl: res.url || currentUrl };
  }
  throw new Error('Too many redirects while fetching update');
}
