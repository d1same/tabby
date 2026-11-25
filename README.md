# Tabby

**One persistent, self-hosted personal workspace for all your chats, email, Android SMS, Discord, X, Home Assistant, favorite websites & file sharing — accessible on Windows and from any web browser behind Pangolin.**

Sign in **once** inside your Docker container, and pick up right where you left off from your Windows PC, laptop, tablet, or phone — without re-logging into every app on every device.

---

## Why Tabby?

Regular web apps cannot embed Gmail, WhatsApp Web, Discord, X.com, or Google Messages because those sites block `<iframe>`s. Tabby solves this cleanly:

1. **`tabby-core` (Inside Docker, 24/7)**: A Ferdium-inspired Electron workspace running inside Docker with persistent Chromium profiles stored in a mounted volume (`/data/profiles`).
   - **Pre-loaded apps**: **WhatsApp**, **Telegram**, **Android SMS (Google Messages)**, **Discord**, **Gmail**, **Google Calendar**, **X**, **Home Assistant**, plus a one-click catalog for Slack, Outlook, Proton Mail, Reddit, YouTube, Spotify, ChatGPT, Claude, Gemini, GitHub, Nextcloud, Jellyfin/Plex, and **any custom website**.
   - **Shared Login Groups**: Gmail, Google Calendar, and Android SMS share the `google` session profile by default — sign into Google **once** and all three stay signed in! Or pick an **Isolated Session** when you want a second account (e.g., Work Gmail).
   - **Live State Persistence**: Your open chats, scroll position, unread badges, and logins stay alive 24/7 in Docker.
2. **`tabby-gateway` (Single Port `8080` behind Pangolin)**:
   - Unified HTTPS/WebSocket portal streaming your live workspace via `Xtigervnc` + embedded `noVNC` (dynamic window resizing, clipboard sync, quality presets, installable PWA).
   - **Defense-in-depth Security**: Built for **Pangolin** (`hybrid` mode = Pangolin SSO + Tabby master password & quick-lock PIN, or `pangolin` mode for pure Pangolin SSO, or `standalone` mode). Internal VNC is strictly loopback-only (`127.0.0.1:5901`) and unreachable without gateway authentication.
   - **Built-in File Vault & Quick Share**: Drag-and-drop files from your Windows PC or phone directly onto the browser window → saved straight into `/data/shared-files/Uploads` (bookmarked right inside the chat attachment picker!). Downloads from WhatsApp/Telegram/Gmail/Discord land in `/data/shared-files/Downloads` and appear live in your drawer for 1-click download or **expiring password-protected share links** (`/s/<token>`).
3. **`tabby-desktop` (Native Windows App)**:
   - Lightweight Windows companion app (NSIS installer & Portable `.exe`) with **System Tray**, **Global Hotkey (`Alt+Shift+T`)**, persistent Pangolin login cookies, and **Smart LAN / Pangolin Auto-Switch** (uses fast LAN at home, Pangolin HTTPS when away).

---

## Quick Start (Docker)

```bash
cp .env.example .env
# Edit .env to set TABBY_PUBLIC_URL (e.g. https://tabby.yourdomain.com) and TZ

docker compose up -d --build
```

Then open **`http://localhost:8080`** (or your Pangolin URL **`https://tabby.yourdomain.com`**):
1. On first launch (in default `hybrid` mode), create your **Master Password** (and optional 4+ digit **Quick-Lock PIN**).
2. Click any app in the left rail (WhatsApp, Telegram, Android SMS, Discord, Gmail, Calendar, X, Home Assistant) and sign in **once**.
3. For **Home Assistant**, click **Edit App** in the top bar and enter your HA LAN or Pangolin URL.
4. Click **+ Add App / Site** (or press **`Ctrl+K`**) to pin any additional favorite website!

For detailed Pangolin + Newt reverse proxy setup, see **[docs/PANGOLIN.md](docs/PANGOLIN.md)**.

---

## Windows Desktop App (`Tabby.exe`)

### Option A: Build on Windows locally
```bash
npm install
npm run dist:win
```
Installers are generated in `apps/tabby-desktop/release/` (both NSIS installer and `Tabby-Portable-1.0.0.exe`).

### Option B: Build automatically via GitHub Actions
Run the **Build Windows Desktop App** workflow in the GitHub **Actions** tab (or push a tag like `v1.0.0`) to download the ready-to-run Windows `.exe` artifacts!

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+K` | Open Quick Switcher (jump to any app or add a site) |
| `Ctrl+Shift+U` | Toggle File Vault drawer (Web Portal) |
| `Ctrl+Shift+L` | Instantly Lock Tabby workspace (Web Portal) |
| `Alt+Shift+T` | Summon / hide Tabby from anywhere on Windows (Desktop App) |

---

## Architecture Overview

```text
  [ Windows App (Tabby.exe) ]  /  [ Any Browser / Mobile PWA ]
                        │
                        ▼  HTTPS + WSS (Port 443 → 8080)
                  [ Pangolin / Newt ]
                        │
   ┌────────────────────▼────────────────────┐
   │        Tabby Docker Container           │
   │                                         │
   │  tabby-gateway (:8080)                  │
   │   ├── Auth / Quick-Lock PIN / Pangolin  │
   │   ├── File Vault API & /s/:token shares │
   │   ├── Web Portal + embedded noVNC       │
   │   └── Authenticated WS Proxy ──────┐    │
   │                                    ▼    │
   │  Xtigervnc (127.0.0.1:5901) + Openbox   │
   │   └── tabby-core (Electron Workspace)   │
   │        ├── WhatsApp, Telegram, SMS      │
   │        ├── Discord, Gmail, Calendar     │
   │        ├── X, Home Assistant & Any Site │
   │        └── /data/profiles & shared-files│
   └─────────────────────────────────────────┘
```
