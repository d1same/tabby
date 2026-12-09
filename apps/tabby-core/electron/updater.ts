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
  const parse = (v: string): [number, number, number, string] | null => {
    const cleaned = v.trim().replace(/^v/i, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(cleaned);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ''];
  };
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  // Stable release beats prerelease of the same major.minor.patch
  if (!a[3] && b[3]) return true;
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
