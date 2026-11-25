# Deploying Tabby Behind Pangolin

Tabby is purpose-built to sit cleanly behind **[Pangolin](https://github.com/fosrl/pangolin)** (Newt tunnel + Traefik reverse proxy) over a **single HTTP/WebSocket port (`8080`)**. No extra VNC ports, no UDP hole-punching, and no exposed internal services.

## 1. Configure `.env`

Copy `.env.example` to `.env` and set your Pangolin domain:

```env
TABBY_BIND_HOST=127.0.0.1
TABBY_PORT=8080
TABBY_PUBLIC_URL=https://tabby.yourdomain.com
TABBY_TRUST_PROXY=true

# Recommended: Pangolin SSO in front + mandatory per-user Tabby login & quick-lock PIN
TABBY_AUTH_MODE=hybrid

# Optional: Fail-closed Pangolin proxy mode (requires Pangolin to pass Remote-User / X-Auth-User;
# direct requests without that header are strictly rejected with 401 Unauthorized)
# TABBY_AUTH_MODE=pangolin
```

## 2. Connect Tabby to Newt / Pangolin

By default, `docker-compose.yml` binds Tabby strictly to `127.0.0.1:8080` with `no-new-privileges:true` so port `8080` is never exposed on untrusted network interfaces:
- If **Newt** runs on the same Docker host, attach both containers to the same Docker network (e.g., `pangolin`), OR point Newt directly to `127.0.0.1:8080`.
- Only set `TABBY_BIND_HOST=0.0.0.0` if you also want direct LAN access from your home Windows PC (keep `TABBY_AUTH_MODE=hybrid` so every user must still log in!).
- Start Tabby:

```bash
docker compose up -d --build
```

## 3. Create the Resource in Pangolin Dashboard

1. Open your Pangolin dashboard → **Resources** → **Add Resource**.
2. **Name**: `Tabby`
3. **Subdomain / Domain**: `tabby.yourdomain.com` (HTTPS enabled).
4. **Target**:
   - **Method**: `HTTP`
   - **IP / Hostname**: `tabby` (if on the same Docker network as Newt) or your Docker host LAN IP (`192.168.x.x`)
   - **Port**: `8080`
5. **Authentication (Pangolin SSO)**:
   - Enable Pangolin Platform SSO (Password, Email OTP, or Passkey/OIDC) so only your account can even reach Tabby's gateway.
6. **WebSockets**:
   - Pangolin/Traefik proxies WebSockets automatically on HTTP targets — Tabby streams your live session over `wss://tabby.yourdomain.com/vnc/ws` on the same port `8080`.

## 4. Optional: Allow Public Access to Expiring File Share Links

When you generate an expiring share link in Tabby File Vault (for example to send a big video or ZIP to a friend via WhatsApp or SMS), the link looks like:

```text
https://tabby.yourdomain.com/s/<random-256bit-token>
```

If Pangolin SSO protects the whole domain, add **two Bypass Rules** in your Pangolin Resource → **Rules** so friends can download *only* a valid expiring share link without accessing the rest of Tabby:

- Path prefix: `/s/` → Action: **Bypass Auth**
- Path prefix: `/api/public/share/` → Action: **Bypass Auth**

*(Every `/s/:token` link uses a 256-bit cryptographic token, expires automatically, supports download count limits, and can optionally require a link password.)*

## 5. Connecting Home Assistant Inside Tabby

Because Tabby runs inside your home Docker network, you can point the built-in **Home Assistant** tab to either:
- Your internal LAN URL (e.g., `http://192.168.1.x:8123` or `http://homeassistant.local:8123`) — works even when you access Tabby remotely over Pangolin!
- Or your Pangolin HA URL (`https://ha.yourdomain.com`).

## 6. Connecting the Windows Desktop App (`Tabby.exe`)

1. Launch **Tabby Desktop** on Windows.
2. Enter **Pangolin / Remote URL**: `https://tabby.yourdomain.com`
3. Optionally enter **Local LAN URL**: `http://<server-ip>:8080`
4. Tabby Desktop automatically uses fast LAN when you're home and seamlessly switches to Pangolin HTTPS when you're away — keeping your Pangolin & Tabby login cookies saved securely on Windows!
