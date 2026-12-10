# Cliphunt Production Deployment Guide

## 1. Environment Variables (`.env`)
Set these before starting in production:

```env
PORT=3000
HOST=127.0.0.1
APP_PASSWORD=change-this-strong-password
SESSION_SECRET=replace-with-random-64-char-hex-string
YOUTUBE_DAILY_QUOTA=10000
MAX_UPLOAD_GB=10
MAX_DURATION_MIN=240
```

- When `APP_PASSWORD` is non-empty, all `/api/*` (except `/api/health`, `/api/auth/*`, `/api/youtube/callback`), `/media/*`, and `/music/*` endpoints require an authenticated HMAC-signed session cookie.
- Failed logins are rate-limited (5 wrong attempts lock the client IP for 60 seconds).

## 2. Process Manager (PM2)
Install PM2 globally and start Cliphunt with the included [ecosystem.config.cjs](../ecosystem.config.cjs):

```bash
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
```

Health check endpoint: `GET /api/health` -> `{ "ok": true, "status": "healthy" }`.

## 3. Reverse Proxy & HTTPS (Nginx / Caddy)
Because podcast uploads can be up to 10 GB and YouTube OAuth requires HTTPS on public domains, run Cliphunt behind Nginx or Caddy on `127.0.0.1:3000`:

### Caddy Example (`Caddyfile`)
```caddy
cliphunt.yourdomain.com {
    reverse_proxy 127.0.0.1:3000
}
```

### Nginx Example
```nginx
server {
    listen 443 ssl http2;
    server_name cliphunt.yourdomain.com;

    client_max_body_size 10G;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

Update the Authorized Redirect URI in Google Cloud Console to `https://cliphunt.yourdomain.com/api/youtube/callback`.
