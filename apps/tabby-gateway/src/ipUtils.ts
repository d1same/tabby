import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { Request } from 'express';
import type { GatewayConfig } from './config.js';

export const DEFAULT_TRUSTED_PROXIES: readonly string[] = [
  '127.0.0.1/8',
  '::1/128',
];

const LOOPBACK_CIDRS: readonly string[] = [
  '127.0.0.1/8',
  '::1/128',
];

const PRIVATE_OR_LOOPBACK_CIDRS: readonly string[] = [
  '127.0.0.1/8',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fc00::/7',
  'fe80::/10',
];

export function normalizeIp(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  let val = raw.trim();
  if (!val) return '';
  // Strip brackets (e.g. [::1]) and zone index (e.g. fe80::1%eth0)
  if (val.startsWith('[') && val.endsWith(']')) {
    val = val.slice(1, -1);
  }
  const zoneIdx = val.indexOf('%');
  if (zoneIdx > 0) {
    val = val.slice(0, zoneIdx);
  }
  // Normalize IPv4-mapped IPv6 addresses (::ffff:127.0.0.1 -> 127.0.0.1)
  if (val.toLowerCase().startsWith('::ffff:')) {
    const mapped = val.slice(7);
    if (net.isIP(mapped) === 4) {
      return mapped;
    }
  }
  return net.isIP(val) ? val.toLowerCase() : '';
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = (out * 256) + n;
  }
  return out >>> 0;
}

function ipv6ToBigInt(ip: string): bigint | null {
  // Handle IPv4-embedded IPv6 tail if present
  let work = ip.toLowerCase();
  const lastColon = work.lastIndexOf(':');
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToUint32(work.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  let groups: string[];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  }
  if (groups.length !== 8) return null;

  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

export function isIpInCidr(rawIp: string, rawCidr: string): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  const trimmed = rawCidr.trim();
  if (!trimmed) return false;

  const slashIdx = trimmed.indexOf('/');
  const baseRaw = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const baseIp = normalizeIp(baseRaw);
  if (!baseIp) return false;

  const ipVer = net.isIP(ip);
  const baseVer = net.isIP(baseIp);
  if (ipVer === 0 || ipVer !== baseVer) return false;

  const maxBits = ipVer === 4 ? 32 : 128;
  const prefix = slashIdx >= 0 ? Number(trimmed.slice(slashIdx + 1)) : maxBits;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return false;

  if (ipVer === 4) {
    const ipNum = ipv4ToUint32(ip);
    const baseNum = ipv4ToUint32(baseIp);
    if (ipNum === null || baseNum === null) return false;
    if (prefix === 0) return true;
    const mask = (~0 << (32 - prefix)) >>> 0;
    return ((ipNum & mask) >>> 0) === ((baseNum & mask) >>> 0);
  }

  const ipBig = ipv6ToBigInt(ip);
  const baseBig = ipv6ToBigInt(baseIp);
  if (ipBig === null || baseBig === null) return false;
  if (prefix === 0) return true;
  const shift = BigInt(128 - prefix);
  return (ipBig >> shift) === (baseBig >> shift);
}

export function isLoopbackIp(rawIp: string | undefined): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  return LOOPBACK_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
}

export function isPrivateOrLoopbackIp(rawIp: string | undefined): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  return PRIVATE_OR_LOOPBACK_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
}

export function isTrustedProxyIp(remoteAddress: string | undefined, config: GatewayConfig): boolean {
  if (!config.trustProxy) return false;
  const ip = normalizeIp(remoteAddress);
  if (!ip) return false;
  const list = config.trustedProxies.length > 0 ? config.trustedProxies : DEFAULT_TRUSTED_PROXIES;
  return list.some((cidr) => isIpInCidr(ip, cidr));
}

export function hasProxyForwardingHeaders(req: IncomingMessage | Request): boolean {
  return Boolean(
    req.headers['cf-connecting-ip'] ||
      req.headers['x-forwarded-for'] ||
      req.headers['x-forwarded-proto'] ||
      req.headers['x-forwarded-host'] ||
      req.headers['x-forwarded-scheme'] ||
      req.headers['x-real-ip'] ||
      req.headers.forwarded ||
      req.headers['cf-visitor']
  );
}

export function isProxiedRequest(req: IncomingMessage | Request, _config?: GatewayConfig): boolean {
  // Always fail closed if forwarding headers are present even when the proxy CIDR is not yet in trustedProxies
  return hasProxyForwardingHeaders(req);
}

/**
 * Aggregated client key for rate limiting: IPv4 addresses keep /32, IPv6 addresses collapse to their /64 prefix
 * so attackers with a single /64 allocation cannot evade rate limits or fill the bucket map.
 */
export function normalizeRateLimitIp(rawIp: string): string {
  const ip = normalizeIp(rawIp);
  if (!ip) return 'unknown';
  if (net.isIP(ip) === 6) {
    const big = ipv6ToBigInt(ip);
    if (big !== null) {
      const prefix64 = big >> 64n;
      const g0 = Number((prefix64 >> 48n) & 0xffffn).toString(16);
      const g1 = Number((prefix64 >> 32n) & 0xffffn).toString(16);
      const g2 = Number((prefix64 >> 16n) & 0xffffn).toString(16);
      const g3 = Number(prefix64 & 0xffffn).toString(16);
      return `${g0}:${g1}:${g2}:${g3}::/64`;
    }
  }
  return ip;
}

export function resolveClientIp(req: IncomingMessage | Request, config: GatewayConfig): string {
  const peerIp = normalizeIp(req.socket?.remoteAddress);
  if (!config.trustProxy || !isTrustedProxyIp(peerIp, config)) {
    return peerIp || 'unknown';
  }

  if (config.trustCfConnectingIp) {
    const rawCf = req.headers['cf-connecting-ip'];
    const cfStr = Array.isArray(rawCf) ? rawCf[0] : rawCf;
    const cfIp = normalizeIp(cfStr);
    if (cfIp) return cfIp;
  }

  const rawXff = req.headers['x-forwarded-for'];
  const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
  if (xffStr) {
    const hops = xffStr
      .split(',')
      .map((part) => normalizeIp(part))
      .filter(Boolean);
    // Walk right-to-left skipping trusted proxy hops so client-prepended X-Forwarded-For values cannot spoof IP
    for (let i = hops.length - 1; i >= 0; i -= 1) {
      if (!isTrustedProxyIp(hops[i], config)) {
        return hops[i];
      }
    }
    if (hops.length > 0) return hops[0];
  }

  return peerIp || 'unknown';
}

export function isProxiedHttps(req: IncomingMessage | Request, config: GatewayConfig): boolean {
  // Check the underlying TLS socket directly rather than Express req.secure (which reads the leftmost X-Forwarded-Proto hop)
  const tlsSock = req.socket as TLSSocket | undefined;
  if (Boolean(tlsSock?.encrypted)) {
    return true;
  }
  if (!isTrustedProxyIp(req.socket?.remoteAddress, config)) {
    return false;
  }

  // Cloudflare Tunnel sets CF-Visitor: {"scheme":"https"} — only trust when Cloudflare mode is explicitly enabled
  if (config.trustCfConnectingIp) {
    const rawCfVisitor = req.headers['cf-visitor'];
    const cfVisitorStr = Array.isArray(rawCfVisitor) ? rawCfVisitor[0] : rawCfVisitor;
    if (cfVisitorStr && cfVisitorStr.length <= 256) {
      try {
        const parsed = JSON.parse(cfVisitorStr) as { scheme?: unknown };
        if (parsed && typeof parsed.scheme === 'string' && parsed.scheme.toLowerCase() === 'https') {
          return true;
        }
      } catch {
        // ignore malformed CF-Visitor header
      }
    }
  }

  // Use the rightmost X-Forwarded-Proto hop added by the trusted reverse proxy nearest Tabby
  const rawProto = req.headers['x-forwarded-proto'];
  const protoStr = Array.isArray(rawProto) ? rawProto.join(',') : rawProto;
  if (protoStr) {
    const parts = protoStr
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    const rightmost = parts[parts.length - 1];
    if (rightmost === 'https') return true;
    if (rightmost === 'http') return false;
  }

  // RFC 7239 Forwarded header (rightmost element added by nearest trusted proxy)
  const rawForwarded = req.headers.forwarded;
  const forwardedStr = Array.isArray(rawForwarded) ? rawForwarded.join(',') : rawForwarded;
  if (forwardedStr && forwardedStr.length <= 1024) {
    const elements = forwardedStr.split(',').map((e) => e.trim()).filter(Boolean);
    const rightmostElem = elements[elements.length - 1] || '';
    const protoMatch = rightmostElem.match(/(?:^|;)\s*proto\s*=\s*"?([a-z]+)"?/i);
    if (protoMatch) {
      const proto = protoMatch[1].toLowerCase();
      if (proto === 'https') return true;
      if (proto === 'http') return false;
    }
  }

  const rawScheme = req.headers['x-forwarded-scheme'];
  const schemeStr = (Array.isArray(rawScheme) ? rawScheme[rawScheme.length - 1] : rawScheme || '').trim().toLowerCase();
  if (schemeStr === 'https') return true;
  if (schemeStr === 'http') return false;

  return false;
}
