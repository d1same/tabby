# Installing Tabby on Unraid (with Automatic Updates)

## 1. Prepare Appdata Folders (One-Time)

Open the **Unraid Terminal** (`>_` icon in the top-right of the Unraid WebGUI) and run:

```bash
mkdir -p /mnt/user/appdata/tabby/{profiles,config,shared-files}
chown -R 1001:1001 /mnt/user/appdata/tabby
```

This creates persistent storage owned by Tabby's non-root container user (`UID 1001`).

---

## 2. Deploy Tabby on Unraid

### Option A: Unraid Docker Tab ("Add Container")

| Field | Value |
| :--- | :--- |
| **Name** | `tabby` |
| **Repository** | `ghcr.io/d1same/tabby:latest` |
| **Network Type** | `bridge` *(or your custom Docker network shared with Newt/Pangolin)* |
| **Extra Parameters** | `--shm-size=2g --security-opt=no-new-privileges:true --label=com.centurylinklabs.watchtower.enable=true` |
| **WebUI** | `http://[IP]:[PORT:8080]/` |
| **Icon URL** | `https://raw.githubusercontent.com/d1same/tabby/main/apps/tabby-gateway/public/icons/tabby.svg` |

**Port Mapping:**
- Container Port: `8080` → Host Port: `8088` *(pick any free port)*

**Volume Paths:**
- `/data/profiles` ↔ `/mnt/user/appdata/tabby/profiles` *(persists WhatsApp, Telegram, Gmail, SMS, Discord, X & Home Assistant logins)*
- `/data/config` ↔ `/mnt/user/appdata/tabby/config` *(persists users, workspaces & custom sites)*
- `/data/shared-files` ↔ `/mnt/user/appdata/tabby/shared-files` *(File Vault Uploads & Downloads)*

**Environment Variables:**
- `TZ` = `America/Los_Angeles` *(change to your timezone)*
- `TABBY_AUTH_MODE` = `hybrid` *(Pangolin SSO + mandatory per-user Tabby login)*
- `TABBY_TRUST_PROXY` = `true`
- `TABBY_PUBLIC_URL` = `https://tabby.yourdomain.com`
- `TABBY_MAX_UPLOAD_MB` = `1024`
- `TABBY_IDLE_LOCK_MINUTES` = `60`

*(Tip: You can also save [`unraid/tabby-template.xml`](../unraid/tabby-template.xml) to `/boot/config/plugins/dockerMan/templates-user/my-tabby.xml` and select `tabby` from the Template dropdown.)*

### Option B: Unraid Compose Manager Plugin

Paste [`docker-compose.unraid.yml`](../docker-compose.unraid.yml) into a new stack in **Docker → Compose**, update `TABBY_PUBLIC_URL` and `TZ`, and click **Compose Up**.

---

## 3. Connect Behind Pangolin

In your **Pangolin Dashboard** → **Resources** → **Add Resource**:
- **Domain:** `tabby.yourdomain.com` (HTTPS)
- **Target:** `HTTP` → `<UNRAID-LAN-IP>` : `8088` *(or container hostname `tabby:8080` if on the same Docker network as Newt)*
- **SSO:** Enable Pangolin Auth on the resource
- *(Optional for public expiring file links)* Add Bypass Rules for `/s/` and `/api/public/share/`

---

## 4. Enable Automatic Updates on Unraid

Every push to `main` in `d1same/tabby` automatically builds and publishes a fresh `ghcr.io/d1same/tabby:latest` image. To make Unraid pull updates automatically:

1. **Recommended (Built-in Unraid Plugin):** Install **Appdata Backup** or **CA Auto Update Applications** from Community Applications → **Settings → Auto Update Applications** → enable automatic Docker updates for `tabby` (daily/weekly).
2. **Alternative (Watchtower):** Because `tabby` already carries the label `com.centurylinklabs.watchtower.enable=true`, any Watchtower container running with `--label-enable` will automatically pull new `ghcr.io/d1same/tabby:latest` builds and recreate the container while preserving all logins in `/mnt/user/appdata/tabby/`.

> **Note on GHCR Image Visibility:** After the first GitHub Actions build completes, open **GitHub → `d1same/tabby` → Packages → `tabby` → Package settings**. Either make the package **Public** (easiest for Unraid pulls) or log Unraid Docker into `ghcr.io` with a GitHub PAT (`read:packages`).
