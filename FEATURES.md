# Tabby — Feature Map & Regression Checklist

> Living map of every user-facing feature in Tabby. After any edit, check the feature's **Adjacent Features** and run `./scripts/verify` (full workspace build, real behavioral & security tests, `npm audit --omit=dev`, and tracked-file hygiene) before calling a change done.

---

## 1. Sidebar, Navigation & Shell UI
- **Files:** `apps/tabby-core/renderer/components/Sidebar.tsx`, `apps/tabby-core/renderer/styles/app.css`, `apps/tabby-core/renderer/App.tsx`, `apps/tabby-core/renderer/components/QuickSwitcher.tsx`, `apps/tabby-core/renderer/components/TopBar.tsx`
- **Features:**
  - Compact 56px icon-only rail (default) and expanded sidebar toggle, Dark & Light themes.
  - Workspace filter pills (`All Apps`, `Chats`, `Mail & Cal`, `Social`, `Home & Sites`, plus user-created custom Workspaces managed in **Settings → General → Workspaces**).
  - Color-coded 1–3 character **Sidebar Badge Tags** (`badgeTag`) overlaid on icons in both collapsed and expanded sidebar modes + searchable in `Ctrl+K` Quick Switcher.
  - Drag-and-drop sidebar app reordering; right-click app context menu (1-click **Microsoft 365 Admin & Suite** / **Google Admin & Suite** launchers per isolated account, Reload, Hard Reload, Fix Stuck App, Reset Login, Zoom, Mute, Sleep, Refresh Icon, Edit, Remove).
  - Optional Top Bar (`Ctrl+Shift+B`) includes 1-click **M365 Admin / Exchange / Entra** and **Google Admin / Drive** chips locked to the active account's session.
  - Unread badge counts, unread dots, background-running indicator dots, and Settings gear icon + amber update dot (must remain visible in BOTH collapsed and expanded sidebar modes).
  - Keyboard shortcuts: `Ctrl+1..9`, `Ctrl+Tab`, `Ctrl+K` (Quick Switcher), `Ctrl+,` (Settings), `Ctrl+F` (Find in Page), `Ctrl++/-/0` (Zoom), `Ctrl+Shift+B` (Top Bar), `Alt+Shift+T` (global toggle).
- **Adjacent Features to Check:** Overlays hiding `WebContentsView` (`syncBounds`), Find Bar & Download Strip sitting above `stageRef` so they are never occluded by `WebContentsView`, window geometry save/restore.
- **Verification:** `./scripts/verify`; verify both collapsed & expanded sidebar and Dark/Light themes render all icons cleanly.

## 2. Apps, Presets & Automatic Website Icon Discovery
- **Files:** `packages/shared/src/catalog.ts`, `apps/tabby-core/renderer/components/AddServiceModal.tsx`, `apps/tabby-core/renderer/components/ServiceIcon.tsx`, `apps/tabby-core/electron/securityPolicy.ts` (`matchKnownBrandIconKey`, `detectSafeImageMime`, `scoreFaviconCandidate`), `apps/tabby-core/electron/main.ts` (`discoverAndPersistServiceIcon`)
- **Features:**
  - Built-in presets (WhatsApp, Telegram, Android SMS, Discord, Gmail, **Microsoft 365 Mail**, **Microsoft 365 Admin**, **Google Admin**, Outlook Personal, Calendar, X, Home Assistant, Slack, Proton Mail, Bitwarden/Vaultwarden, YouTube, ChatGPT, Claude, Gemini, GitHub, Reddit, Notion, Instagram, LinkedIn, Netflix, Twitch, Proxmox, Unraid, etc.).
  - Quick Add Custom Website bar with live 52×52 real-time favicon preview (`tabby:preview-site-icon`), HTML/manifest/DOM icon scraping + DuckDuckGo/Google fallbacks, SVG script rejection, magic-byte validation, and `data:` URI persistence in `service.customIconUrl`.
  - Bulk **Refresh Site Icons** in Settings and per-app **Refresh Site Icon** right-click action.
- **Adjacent Features to Check:** Server Sync icon preservation (`isSafeCustomIconUrl` in gateway), startup latency (6s deferred backfill).

## 3. Multi-Account Google & Microsoft 365 Isolation, Admin Routing, Passkeys & Bitwarden
- **Files:** `apps/tabby-core/electron/securityPolicy.ts` (`isGoogleSessionPartition`, `shouldUseNativeGoogleUa`, `isGoogleSuiteUrl`, `isMicrosoft365Url`, `isSameAppOrOrigin`, `sanitizeBadgeTag`, `isGoogleAuthUrl`, `isVaultService`, `isVaultPartitionOrDomain`, `buildPersistedCookieDetails`), `apps/tabby-core/electron/main.ts`, `apps/tabby-core/electron/servicePreload.ts`, `apps/tabby-core/renderer/components/AddServiceModal.tsx`, `packages/shared/src/catalog.ts`
- **Features:**
  - **Multi-Account Isolation & Custom Named Tenant Profiles:** Each email account can run in its own completely isolated Chromium cookie jar (`persist:service-<id>`) OR share a user-created named tenant profile (`persist:group-<slug>`, e.g. `tenant-acme`, `google-work`) to link Mail + Admin + Teams/Drive icons for the same organization. Adding a 2nd/3rd Gmail or Outlook automatically defaults to `Isolated Account` to prevent cookie collisions.
  - **Multi-Account Google Sign-In:** `shouldUseNativeGoogleUa` keeps Electron's untouched native UA (`NATIVE_ELECTRON_UA`) on `persist:group-google`, `persist:group-google-*`, AND every isolated Gmail / Google Workspace / Google Admin account so unlimited Google accounts sign in cleanly without `/v3/signin/rejected`; skips notification global patching on `accounts.google.com`.
  - **In-Tenant Microsoft 365 & Google Admin Routing:** Clicking the 9-dot waffle or 1-click right-click/Top Bar shortcuts opens **M365 Admin (`admin.cloud.microsoft`)**, **Exchange Admin**, **Entra ID**, **Defender Security**, **Purview**, **Intune**, **Teams**, **SharePoint**, or **Google Admin (`admin.google.com`)** in an account-labeled Tabby window (`<Account Name> · <Page Title>`) locked strictly to that account's isolated session — never colliding across tenants or leaking to the external browser.
  - Non-Google partitions use clean `CHROME_UA` + synchronous `window.chrome.{csi,loadTimes,app}` shim for WhatsApp, Cloudflare, and third-party "Sign in with Google".
  - Passkeys / Windows Hello / FIDO2 hardware keys enabled (`publickey-credentials-get`, `publickey-credentials-create`, `hid`, `serial`, `usb`); works with Windows 11 native Bitwarden Passkey Provider.
  - Isolated **Bitwarden / Vaultwarden** preset with 45-second SHA-256-verified clipboard auto-clear (never stores plaintext secret in memory).
- **Adjacent Features to Check:** Session cookie persistence MUST exclude password vaults (`isVaultPartitionOrDomain`); OAuth popups (`window.opener`) in `setWindowOpenHandler`; external links clicked inside Gmail/Outlook MUST still open in Default Browser (desktop) or popup (Docker).

## 4. Windows Notifications, Click-to-Open-Chat & OTP Auto-Copy
- **Files:** `apps/tabby-core/electron/servicePreload.ts`, `apps/tabby-core/electron/securityPolicy.ts` (`extractOtpCode`), `apps/tabby-core/electron/main.ts` (`tabby:service-notification`, `showAndFocusWindow`), `apps/tabby-core/renderer/App.tsx` (`onFocusService`)
- **Features:**
  - Auto-detects 2FA/OTP codes from SMS/email/chat notifications and copies them to clipboard automatically.
  - Routes all desktop chat/email/SMS notifications through strong-referenced `Electron.Notification` instances with `tag` deduplication and programmatic `.close()` sync.
  - Clicking ANY notification lifts Tabby to the Windows foreground (even from tray/minimized), closes blocking modals, switches the sidebar to that app, and dispatches the click back to the web app's exact `Notification` instance so WhatsApp/Telegram/Discord/SMS/Gmail jumps to that exact conversation.
  - Docker mode forwards notifications (including `notifId`) to `tabby-gateway` `/api/notifications/emit` (internal loopback token guarded); clicking either the browser OS notification or popup card posts `/api/notifications/click` over `/api/internal/core-events` so Docker `tabby-core` jumps directly to that app & chat, while updating document title + App Badging API counts when unfocused.
- **Adjacent Features to Check:** Do Not Disturb toggle (`workspaceState.dndEnabled`), per-app `notificationsEnabled`, tray menu DND sync.

## 5. Smart External Links, Lightboxes, Fullscreen Video, Screen Share & Chat UX
- **Files:** `apps/tabby-core/electron/securityPolicy.ts` (`isAllowedWebUrl`, `isSafeExternalProtocol`, `isSameAppOrOrigin`, `isPathContainedIn`), `apps/tabby-core/electron/main.ts` (`setWindowOpenHandler`, `openPopupWindow`, `setDisplayMediaRequestHandler`, `layoutActiveView`, `context-menu`), `apps/tabby-core/renderer/App.tsx`, `apps/tabby-core/renderer/components/SettingsModal.tsx`
- **Features:**
  - External links clicked in chats/emails NEVER hijack the chat tab — open in **Default Browser** (desktop default) or a free-floating **Tabby Popup** (configurable in Settings; Docker default).
  - Safe `mailto:` / `tel:` handoff on desktop while strictly blocking `file:`, `javascript:`, etc.
  - Image lightbox / shadowbox arrows (`←` / `→` / `Esc`) never intercepted; `mainWindow.on('focus')` restores focus to active `WebContentsView` after Alt-Tab; Windows mouse thumb Back/Forward (`app-command`) supported.
  - True fullscreen video (`enter-html-full-screen` / `leave-html-full-screen`) fills 100% of the display and restores cleanly.
  - Explicit user-choice screen sharing picker (`setDisplayMediaRequestHandler` + `desktopCapturer`) for Discord/Meet/WhatsApp/Slack/Teams calls.
  - Native right-click spellcheck suggestions + Add to Dictionary, `Ctrl+F` Find in Page, and interactive Download strip with containment-checked **Show in Folder**.
- **Adjacent Features to Check:** OAuth popups (must still open with `window.opener`), `ResizeObserver` bounds when Find Bar or Download Strip toggles.

## 6. Session Persistence, Error Recovery & Performance
- **Files:** `apps/tabby-core/electron/errorPage.ts` (`TRANSIENT_NETWORK_ERRORS`, `RETRY_DELAYS_SEC`, `buildLoadErrorHtml`), `apps/tabby-core/electron/securityPolicy.ts` (`buildPersistedCookieDetails`, `isProtectedFromAutoSleep`), `apps/tabby-core/electron/main.ts` (`flushAllSessionStores`, `reloadServiceView`, `runIdleTabAutoSleep`, `loadWindowState`), `apps/tabby-core/renderer/components/SettingsModal.tsx`
- **Features:**
  - Graceful SQLite cookie & localStorage flushing every 5 minutes and on `before-quit` (bounded 1.8s timeout).
  - Optional **Keep Session Cookies Across Restarts** (ON by default; preserves `Secure`/`HttpOnly`/`SameSite`/`__Host-`/host-only invariants; excludes password vaults).
  - Network/DNS error recovery (`did-fail-load`): clickable **↻ Retry Now** button, automatic backoff retries (`3s..30s`) on transient errors (`ERR_NAME_NOT_RESOLVED`, etc.), wake-from-sleep `powerMonitor.on('resume')` recovery, and `reloadServiceView` escaping `data:text/html` error cards on `Ctrl+R` / Reload.
  - Smart **Auto-Sleep Idle Tabs** (`Off / 30m / 1h / 2h`) that NEVER sleeps messaging, mail, or vault apps.
  - Saved window bounds clamped to active monitors + `show: false` → `ready-to-show` zero-flash startup + debounced tab-switch saves.
- **Adjacent Features to Check:** Auto-updater quit flow (flushes cookies before launching installer), hibernate/sleep actions keeping login sessions intact.

## 7. Server Workspace Sync, Audio Pipeline & RDP-Like Browser Portal (Docker / Unraid)
- **Files:** `apps/tabby-gateway/src/server.ts`, `apps/tabby-gateway/src/selkiesProxy.ts`, `apps/tabby-gateway/src/coreBridge.ts`, `apps/tabby-gateway/src/auth.ts`, `apps/tabby-gateway/public/*`, `apps/tabby-gateway/test/gateway.test.ts`, `docker/pulse-default.pa`, `docker/supervisord.conf`, `docker/start-selkies.sh`, `docker/start-tabby-core.sh`, `apps/tabby-core/electron/main.ts`
- **Features:**
  - Authenticated workspace sync (`POST /api/workspace/pair`, `POST /api/workspace/unpair`, `GET/PUT /api/workspace`) using SHA-256-hashed, 90-day expiring, revocable `tabby_sync_` tokens encrypted with Windows DPAPI (`safeStorage`).
  - Syncs apps, websites, icons, workspaces, and preferences — NEVER cookies or website passwords.
  - Live `fs.watchFile` reload inside Docker; HTTPS enforced for non-LAN servers.
  - Mandatory per-user login, PIN lock, CSRF/CSWSH protection, File Vault path/symlink containment, strict portal CSP, and Selkies 60fps streaming proxy.
  - **Audio & Mic Pipeline Invariants:** `STREAM_CSP` on `/stream/*` MUST allow `data:` in `script-src`, `worker-src`, `child-src`, and `media-src` so Selkies `AudioWorklet.addModule('data:text/javascript;...')` loads cleanly; `docker/pulse-default.pa` pre-creates the 48kHz stereo `output` null sink + `module-rescue-streams` + `set-default-sink output` BEFORE Electron or Selkies start; `start-selkies.sh` enables audio (`output.monitor`) and on-toggle mic forwarding; dock provides 1-click Sound & Mic toggles.
  - **RDP-Like Browser Experience:** See-through viewport drag-and-drop frame + live upload progress pill dispatches genuine CDP `Input.dispatchDragEvent` (`dragEnter` → `dragOver` → `drop`) at exact cursor coordinates directly into the active app via `/api/files/drop` + internal `/api/internal/core-events` SSE (skipping `accounts.google.com` to preserve zero-CDP Google Sign-In); RDP Fullscreen with `navigator.keyboard.lock()` captures `Ctrl+W`/`Ctrl+Tab`/`Alt+Tab`/`Esc`; mouse side-button Back/Forward & `beforeunload` guards prevent accidental tab loss; installable standalone Desktop PWA (`manifest.json` 192/512 PNG icons + pass-through `sw.js` + 1-click **Install App**).
- **Verification:** `./scripts/verify` (includes `npm test --workspace=@tabby/gateway` automated security & bridge tests, and `npm test --workspace=@tabby/core` core regression & policy tests).

## 8. Built-in SHA-512 Auto-Updater & CI Release Pipeline
- **Files:** `apps/tabby-core/electron/updater.ts` (`parseLatestYml`, `isNewerSemver`, `isTrustedGitHubHttpsUrl`, `fetchTrustedGitHubUrl`, `verifySha512Digest`), `apps/tabby-core/electron/main.ts` (`checkForAppUpdates`, `downloadAndInstallUpdate`), `apps/tabby-core/renderer/components/SettingsModal.tsx`, `apps/tabby-core/renderer/components/ErrorBoundary.tsx`, `.github/workflows/build-windows.yml`, `.github/workflows/publish-docker.yml`, `Dockerfile`, `apps/tabby-core/electron-builder.yml`, `apps/tabby-core/assets/icon.ico`, `scripts/verify`
- **Features:**
  - Automatic update checks (15s after launch + every 6h) and manual **Check for Updates** + 1-click **Download & Install** with live progress bar in Settings.
  - Enforces HTTPS GitHub Releases allowlist across every redirect hop (`fetchTrustedGitHubUrl`), strict `.exe` filename allowlist, 512 MB cap, constant-time `crypto.timingSafeEqual` SHA-512 verification, cleanup on mismatch, and `shell: false`.
  - 7-size Windows `.ico` (`16..256px`) unpacked via `asarUnpack: [assets/**/*]`.
  - Cached Windows GitHub Actions workflow runs core tests, generates `latest.yml`, and publishes GitHub Releases on `v*` tags; Docker workflow gates GHCR builds on full workspace builds and automated tests.
- **Adjacent Features to Check:** Portable build detection (`PORTABLE_EXECUTABLE_FILE` → Open Release Page), Docker mode hides desktop installer updater.
