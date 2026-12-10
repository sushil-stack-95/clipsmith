#!/bin/bash
# ==========================================================
# CLIPHUNT — HETZNER SERVER PROVISIONING SCRIPT
# Run ONCE on a fresh Ubuntu 22.04/24.04 Hetzner server
# Usage: curl -fsSL https://raw.githubusercontent.com/<user>/<repo>/main/scripts/provision_hetzner.sh | bash
# Or: scp this file to server and run: sudo bash provision_hetzner.sh
# ==========================================================

set -euo pipefail

# Configuration - EDIT THESE
REPO_URL="https://github.com/YOUR_USERNAME/clipsmith.git"  # Change to your repo
BRANCH="main"
APP_DIR="/opt/cliphunt"
APP_USER="cliphunt"
NODE_VERSION="20"
WHISPER_MODEL="small"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log() { echo -e "${BLUE}[$(date +'%H:%M:%S')]${NC} $*"; }
success() { echo -e "${GREEN}[✓]${NC} $*"; }
warn() { echo -e "${YELLOW}[!]${NC} $*"; }
error() { echo -e "${RED}[✗]${NC} $*" >&2; exit 1; }

# Check root
[[ $EUID -eq 0 ]] || error "Run as root: sudo bash $0"

log "Starting Cliphunt provisioning on $(hostname)..."

# ------------------------------------------------------------------
# 1. System packages
# ------------------------------------------------------------------
log "Installing system packages..."
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    curl wget git ca-certificates gnupg lsb-release \
    python3 python3-pip python3-venv python3-dev \
    ffmpeg libffmpeg-dev \
    build-essential pkg-config \
    nginx certbot python3-certbot-nginx \
    htop unzip

success "System packages installed"

# ------------------------------------------------------------------
# 2. Node.js 20 via NodeSource
# ------------------------------------------------------------------
log "Installing Node.js ${NODE_VERSION}..."
curl -fsSL https://deb.nodesource.com/setup_${NODE_VERSION}.x | bash -
apt-get install -y -qq nodejs
success "Node.js $(node -v) + npm $(npm -v) installed"

# ------------------------------------------------------------------
# 3. Create app user
# ------------------------------------------------------------------
log "Creating app user: ${APP_USER}..."
id -u "${APP_USER}" &>/dev/null || useradd -m -s /bin/bash "${APP_USER}"
usermod -aG sudo "${APP_USER}"
success "User ${APP_USER} ready"

# ------------------------------------------------------------------
# 4. Clone repository
# ------------------------------------------------------------------
log "Cloning repository..."
sudo -u "${APP_USER}" mkdir -p "${APP_DIR}"
sudo -u "${APP_USER}" git clone -b "${BRANCH}" "${REPO_URL}" "${APP_DIR}" 2>/dev/null || {
    log "Repo exists, pulling latest..."
    sudo -u "${APP_USER}" git -C "${APP_DIR}" fetch origin
    sudo -u "${APP_USER}" git -C "${APP_DIR}" reset --hard "origin/${BRANCH}"
}
success "Repository cloned to ${APP_DIR}"

# ------------------------------------------------------------------
# 5. Python virtual environment + faster-whisper
# ------------------------------------------------------------------
log "Setting up Python venv + faster-whisper..."
sudo -u "${APP_USER}" bash -c "
    cd ${APP_DIR}
    python3 -m venv venv
    venv/bin/pip install --upgrade pip setuptools wheel -q
    venv/bin/pip install faster-whisper opencv-python -q
"

# Pre-download Whisper model (speeds up first request)
log "Pre-downloading Whisper model (${WHISPER_MODEL})..."
sudo -u "${APP_USER}" bash -c "
    cd ${APP_DIR}
    venv/bin/python -c \"from faster_whisper import WhisperModel; WhisperModel('${WHISPER_MODEL}', device='cpu', compute_type='int8')\" 2>/dev/null
"
success "Python environment ready with ${WHISPER_MODEL} model cached"

# ------------------------------------------------------------------
# 6. Node dependencies
# ------------------------------------------------------------------
log "Installing Node.js dependencies..."
sudo -u "${APP_USER}" bash -c "
    cd ${APP_DIR}
    npm ci --omit=dev 2>&1 | tail -20
"
success "Node dependencies installed"

# ------------------------------------------------------------------
# 7. Data directory & permissions
# ------------------------------------------------------------------
log "Setting up data directory..."
sudo -u "${APP_USER}" mkdir -p "${APP_DIR}/data"
chmod 750 "${APP_DIR}/data"
success "Data directory ready"

# ------------------------------------------------------------------
# 8. Environment file template
# ------------------------------------------------------------------
log "Creating .env template..."
sudo -u "${APP_USER}" bash -c "
    cat > ${APP_DIR}/.env << 'ENVEOF'
# ==========================================================
# CLIPHUNT — PRODUCTION ENVIRONMENT
# Fill in your values below (NEVER commit real secrets!)
# ==========================================================

# --- Server ---
PORT=3500
HOST=0.0.0.0
NODE_ENV=production
DATA_DIR=/opt/cliphunt/data

# --- Authentication ---
# Generate with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"
APP_PASSWORD=
SESSION_SECRET=

# --- Transcription (choose ONE) ---
# Option A: Local (free, no API key, uses faster-whisper)
TRANSCRIBE_PROVIDER=local
LOCAL_WHISPER_MODEL=small

# Option B: Groq (fast, generous free tier)
# TRANSCRIBE_PROVIDER=groq
# GROQ_API_KEY=
# GROQ_WHISPER_MODEL=whisper-large-v3-turbo

# Option C: OpenAI
# TRANSCRIBE_PROVIDER=openai
# OPENAI_API_KEY=

# --- AI Highlights (choose ONE) ---
# LLM_PROVIDER=ollama (local, free)
# OLLAMA_HOST=http://127.0.0.1:11434
# OLLAMA_MODEL=llama3.2:3b

# LLM_PROVIDER=gemini
# GEMINI_API_KEY=
# GEMINI_MODEL=gemini-3.8-flash

# LLM_PROVIDER=anthropic
# ANTHROPIC_API_KEY=
# ANTHROPIC_MODEL=claude-3-5-sonnet-20241022

# --- YouTube OAuth (for upload/schedule) ---
# Create at: https://console.cloud.google.com/apis/credentials
# Authorized redirect URI: https://your-domain.com/api/youtube/callback
YOUTUBE_CLIENT_ID=
YOUTUBE_CLIENT_SECRET=
# YOUTUBE_REDIRECT_URI=  (leave empty for auto-detect)

# --- Google Sign-In (optional) ---
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
# GOOGLE_REDIRECT_URI=  (leave empty for auto-detect)

# --- YouTube Cookies (for age-restricted videos) ---
# Export from browser: yt-dlp --cookies-from-browser firefox --cookies cookies.txt --skip-download https://youtube.com
# YOUTUBE_COOKIES_FILE=/opt/cliphunt/data/cookies.txt
# YOUTUBE_COOKIES_B64=  (base64 encoded cookies.txt)

# --- Razorpay Billing (optional) ---
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=

# --- Proxy (if needed for YouTube in restricted regions) ---
# YOUTUBE_PROXY=http://user:pass@host:port

# --- Feature Flags ---
ENABLE_YOUTUBE=1
MAX_UPLOAD_GB=5
MAX_DURATION_MIN=180
AUTO_RENDER=0
ENVEOF
"
success ".env template created at ${APP_DIR}/.env"

# ------------------------------------------------------------------
# 9. Systemd service
# ------------------------------------------------------------------
log "Creating systemd service..."
cat > /etc/systemd/system/cliphunt.service << 'SVC_EOF'
[Unit]
Description=Cliphunt - AI Video Clipping Platform
After=network.target
Wants=network.target

[Service]
Type=simple
User=cliphunt
Group=cliphunt
WorkingDirectory=/opt/cliphunt
EnvironmentFile=/opt/cliphunt/.env
Environment=PATH=/opt/cliphunt/venv/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node server/index.js
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=60
StartLimitBurst=3
MemoryMax=2G
CPUQuota=200%
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/cliphunt/data /opt/cliphunt/venv /tmp
StandardOutput=journal
StandardError=journal
SyslogIdentifier=cliphunt

[Install]
WantedBy=multi-user.target
SVC_EOF

systemctl daemon-reload
systemctl enable cliphunt
success "Systemd service created and enabled"

# ------------------------------------------------------------------
# 10. Nginx reverse proxy
# ------------------------------------------------------------------
log "Configuring Nginx..."
cat > /etc/nginx/sites-available/cliphunt << 'NGINX_EOF'
server {
    listen 80;
    server_name _;

    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    client_max_body_size 5G;
    client_body_timeout 600s;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;

    location / {
        proxy_pass http://127.0.0.1:3500;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 900s;
        proxy_send_timeout 900s;
    }

    location /api/health {
        proxy_pass http://127.0.0.1:3500;
        access_log off;
    }

    location /media/ {
        alias /opt/cliphunt/data/media/;
        expires 30d;
        add_header Cache-Control "public, immutable";
    }
}
NGINX_EOF

ln -sf /etc/nginx/sites-available/cliphunt /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
success "Nginx configured"

# ------------------------------------------------------------------
# 11. Firewall
# ------------------------------------------------------------------
log "Configuring firewall..."
ufw --force enable >/dev/null 2>&1
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw allow 3500/tcp
success "Firewall configured"

# ------------------------------------------------------------------
# 12. Start service
# ------------------------------------------------------------------
log "Starting Cliphunt service..."
systemctl start cliphunt
sleep 3

if systemctl is-active --quiet cliphunt; then
    success "Cliphunt service is RUNNING!"
else
    error "Service failed to start. Check: journalctl -u cliphunt -f"
fi

# ------------------------------------------------------------------
# 13. Health check
# ------------------------------------------------------------------
log "Running health check..."
sleep 2
if curl -fsS http://127.0.0.1:3500/api/health >/dev/null; then
    success "Health check PASSED"
else
    warn "Health check failed - check logs: journalctl -u cliphunt -f"
fi

# ------------------------------------------------------------------
# DONE
# ------------------------------------------------------------------
PUBLIC_IP=$(curl -s ifconfig.me || echo "YOUR_SERVER_IP")
echo
echo -e "${GREEN}=========================================================="
echo -e "  CLIPHUNT PROVISIONING COMPLETE!"
echo -e "==========================================================${NC}"
echo
echo -e "Next steps:"
echo -e "  1. Edit config:  ${YELLOW}nano ${APP_DIR}/.env${NC}"
echo -e "  2. Add your API keys"
echo -e "  3. Restart:      ${YELLOW}systemctl restart cliphunt${NC}"
echo -e "  4. Check logs:   ${YELLOW}journalctl -u cliphunt -f${NC}"
echo
echo -e "Access:"
echo -e "  Direct:        http://${PUBLIC_IP}:3500"
echo -e "  Via Nginx:     http://${PUBLIC_IP}"
echo
echo -e "Deploy updates from your PC:"
echo -e "  ${YELLOW}powershell -ExecutionPolicy Bypass -File scripts/deploy_hetzner.ps1${NC}"
echo
echo -e "${BLUE}Useful server commands:${NC}"
echo -e "  systemctl status cliphunt"
echo -e "  systemctl restart cliphunt"
echo -e "  journalctl -u cliphunt -f"