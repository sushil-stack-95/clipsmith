# Cliphunt — Admin Handbook & System Architecture Reference

> **Security Note:** Never store plaintext passwords, API keys, or OAuth secrets inside git-tracked documentation. All runtime secrets live on the production server in `/opt/cliphunt/.env`.

---

## 1. Live URLs & Admin Portal Access

| Surface | URL | Purpose |
|---|---|---|
| **Public Landing & App** | `https://cliphunt.sushilkumar.tech/` | Public landing page, live interactive simulator, credit calculator, end-user auth (`role: 'user'`) |
| **Admin Portal** | `https://cliphunt.sushilkumar.tech/admin` | Hidden admin login portal (removed from public header navbar) |
| **Legacy Domain Redirect** | `https://clips.sushilkumar.tech/` | Permanent `301` redirect to `https://cliphunt.sushilkumar.tech/` |
| **Health Endpoint** | `GET https://cliphunt.sushilkumar.tech/api/health` | Returns `{"ok":true,"status":"healthy","uptime":...}` |

### Default Seeded Admin Configuration
- Admin login uses **only** `/admin` (`POST /api/admin/login`).
- On server startup, `seedDefaultAdmin()` in `server/auth.js` seeds/syncs the primary administrator using environment variables configured in `/opt/cliphunt/.env`:
  - `SEED_ADMIN_EMAIL`
  - `SEED_ADMIN_PASSWORD`
  - `SEED_ADMIN_NAME`
- To rotate the seeded admin password, update `SEED_ADMIN_PASSWORD` in `/opt/cliphunt/.env` and run `sudo systemctl restart cliphunt`.

---

## 2. Role-Based Access Control (RBAC)

- **Role Separation (`server/auth.js`):**
  - Public signup (`POST /api/auth/register`) and Google Sign-In (`GET /api/auth/google`) always create standard end users (`role: 'user'`).
  - End users receive `403 Forbidden` on `/api/admin/login`, `/api/admin/*`, and `/api/system/*`.
  - Admin accounts bypass credit deduction (`isMeteringExempt()` in `server/billing.js`).
- **Authentication Hardening:**
  - `crypto.scryptSync` password hashing with random salt + `timingSafeEqual`.
  - IP brute-force throttling (`5` failed attempts → `60s` lock).
  - Signed HTTP-only `cliphunt_sid` session cookie (`7`-day expiry).
  - Logging out (`performLogout()`) closes all dialogs, resets history to `/`, and returns straight to the public landing page.

### Admin Panel API Capabilities (`server/index.js`)
- `GET /api/admin/overview` — Platform stats, full user roster, wallets, plans, and coupons
- `POST /api/admin/users/:id/credits` — Add or deduct rollover credits with audit ledger entry
- `PATCH /api/admin/users/:id/status` — Suspend (`active: false`) or re-activate any user
- `DELETE /api/admin/users/:id` — Permanently delete non-self user accounts
- `POST /api/admin/plans` / `DELETE /api/admin/plans/:id` — Manage subscription plans & data top-ups
- `POST /api/admin/coupons` / `DELETE /api/admin/coupons/:code` — Manage coupon codes & eligibility rules
- `POST /api/admin/admins` — Create additional administrator accounts
- `GET /api/system/storage` — Inspect storage breakdown (`projects`, `clips`, `raw`, abandoned temp files)

---

## 3. System Stack & Production Infrastructure

| Layer | Component | Production Configuration |
|---|---|---|
| **Backend Runtime** | Node.js `v22.22.1` (ES Modules) | Zero npm dependencies (`package.json`), port `3500`, host `0.0.0.0` |
| **Frontend** | HTML5 + CSS3 + ES Modules (`public/`) | Sticky header (`z-index: 40`), Studio Editor (`z-index: 90`), Razorpay Checkout JS |
| **Storage Engine** | Atomic JSON files in `DATA_DIR` (`/opt/cliphunt/data`) | `db.json`, `users.json`, `credits.json`, `.session_secret` |
| **Media & Vision** | `FFmpeg 8.0.1` · `yt-dlp 2026.11.23` · `Python 3.14.4` | Chunk extraction, 9:16 video rendering, ASS captions, `tools/face_center.py` |
| **Reverse Proxy & SSL** | Nginx + Certbot (Let's Encrypt) | `client_max_body_size 5G`, `proxy_read_timeout 600s`, SSL auto-renew |
| **Process Manager** | systemd (`cliphunt.service`) | Auto-restart (`RestartSec=5`) + auto-resume queued jobs on restart |
| **Server Specs (Hetzner)** | Ubuntu Linux (`2.29.187.137`) | 2 vCPU, 3.7 GiB RAM + 2.0 GiB Swap, 38 GiB SSD |

---

## 4. AI Engine & 2-Stage Video Pipeline

1. **Speech-to-Text (`TRANSCRIBE_PROVIDER=groq`, `server/transcribe.js`):**
   - Uses Groq Audio Transcriptions API with model `whisper-large-v3-turbo`.
   - Extracts `16 kHz` mono `48 kbps` MP3 in `900s` (15-min) overlapping chunks so files stay below the 25 MB upload limit while preserving word timestamps.
   - Optional alternative providers supported in code: `openai` (`whisper-1`), `local` (`tools/transcribe_local.py`), `mock`, `none`.
2. **Highlight Detection & Copywriting (`LLM_PROVIDER=openrouter`, `server/llm.js`):**
   - Production model: `meta-llama/llama-3.3-70b-instruct` via OpenRouter.
   - Powers viral clip scoring (`server/highlights.js`), caption spelling auto-fix (`AUTO_FIX_CAPTIONS=1`), titles, and YouTube Shorts descriptions.
   - Alternative providers supported in code: `gemini`, `anthropic`, `ollama`, `none`.
3. **2-Stage Smart YouTube Pipeline (`server/pipeline.js`):**
   - Probes duration & chapters via `yt-dlp` (`MAX_DURATION_MIN=180`).
   - **Subtitles Present:** Fetches YouTube captions only (`0 MB` video download) for transcript analysis.
   - **No Subtitles:** Downloads audio-only stream for Groq Whisper transcription.
   - **Winning Clips Only:** Downloads targeted HD (`720p`, or `480p` under low disk `< 10 GB` or >= 2 concurrent tasks) timestamp chunks using `yt-dlp --download-sections`.
   - Supports direct video uploads up to `MAX_UPLOAD_GB=5`.
4. **Concurrency & Automatic Raw Storage Cleanup:**
   - `ANALYSIS_CONCURRENCY=1`, `RENDER_CONCURRENCY=1` (`server/queue.js`).
   - Hourly background GC (`pruneOldRawProjects()` in `server/index.js`) removes heavy `source.*`, `proxy.*`, `.part`, and `.wav` files after `RAW_RETENTION_HOURS=24` while keeping rendered Shorts `.mp4` files intact.

---

## 5. Credit Metering, Plans, Top-Ups & Coupons (`server/billing.js`)

- **Metering Rates:**
  - Analysis: `1 credit / source minute` (`Math.max(1, Math.ceil(durationSec / 60))`)
  - Export Render: `0.25 credits / exported Short second` (`Math.max(1, Math.round(clipDurationSec * 0.25))`)
  - Editing captions/styles & previewing: **0 credits**; failed jobs auto-refund.
- **Rollover Rule:** Credits never expire when a plan period ends. Active plan (`planExpiresAt > now`) is only required to purchase Data-Style Top-Ups.
- **Starter Bonus:** `40` free rollover credits on signup (`FREE_STARTER_CREDITS=40`).
- **Default Plans:** `weekly` (₹199 / 300 cr / 7d), `monthly` (₹599 / 1,200 cr / 30d), `pro` (₹1,299 / 3,500 cr / 30d), `yearly` (₹4,999 / 14,400 cr / 365d).
- **Default Top-Ups (Active Plan Required):** `topup_600` (₹199 / 600 cr), `topup_1500` (₹399 / 1,500 cr).
- **Default Coupons:** `WELCOME80` (₹39 trial on `weekly`, once/user), `CLIP20` (20% off weekly/monthly/pro), `PRO20` (20% off pro), `YEAR15` (15% off yearly).

---

## 6. Integrations & Operations

- **Google Cloud Console (OAuth 2.0 Web Client):**
  - Authorized JS Origin: `https://cliphunt.sushilkumar.tech`
  - Redirect URIs: `https://cliphunt.sushilkumar.tech/api/auth/google/callback`, `https://cliphunt.sushilkumar.tech/api/youtube/callback`
  - `YOUTUBE_REDIRECT_URI` stays empty in `.env` so `server/youtube_api.js` resolves host dynamically.
- **Razorpay Live Billing:** Configured via `RAZORPAY_KEY_ID` & `RAZORPAY_KEY_SECRET` with HMAC-SHA256 verification and webhook handler (`POST /api/razorpay/webhook`).
- **Deploy Command:** `powershell -ExecutionPolicy Bypass -File scripts/deploy_hetzner.ps1`
- **Service Commands on VPS:**
  - `sudo systemctl status cliphunt` / `sudo systemctl restart cliphunt`
  - `journalctl -u cliphunt -n 100 --no-pager`
  - `nginx -t && sudo systemctl reload nginx`
