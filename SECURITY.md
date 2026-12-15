# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Tabby, please report it privately via GitHub Security Advisories (`Security` → `Advisories` → `Report a vulnerability`) rather than opening a public issue.

## Supported Deployment Hardening Checklist

### Cloudflare Tunnel / Reverse Proxy (`TABBY_TRUST_PROXY=true`)
- Use `TABBY_AUTH_MODE=hybrid` (recommended) so Tabby enforces its own per-user login + server-side session revocation in addition to Cloudflare Access / Pangolin.
- Pin `TABBY_PUBLIC_URL=https://tabby.yourdomain.com` so CSRF Origin checks and generated share URLs never trust client-supplied host headers.
- Pin `TABBY_TRUSTED_PROXIES` to the exact IP/CIDR of your `cloudflared` or reverse-proxy container (e.g., `172.17.0.2/32`) whenever Tabby is exposed on a shared LAN.
- If using `TABBY_AUTH_MODE=pangolin` (forward-auth), also set `TABBY_PROXY_SHARED_SECRET` and configure your proxy to inject `X-Tabby-Proxy-Secret` alongside `TABBY_PROXY_AUTH_HEADER` (default `remote-user`).
- When setting up a brand-new instance remotely over Cloudflare Tunnel, retrieve the one-time setup token from container logs (`docker logs tabby`) or `/data/config/.setup-token`.
- Disable Cloudflare caching for `/api/*`, `/stream/*`, and `/s/*` (Tabby sends `Cache-Control: private, no-store` on all API routes).

### GitHub Repository Hardening
- Enable Branch Protection on `main` (require pull requests and status checks before merge).
- Enable Dependabot alerts and automated security updates under repository Settings → Code security.
