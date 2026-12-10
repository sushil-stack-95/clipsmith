# Cliphunt — 1-Click Hetzner Production Deployment Script (Falcon VPN Style)
param (
    [string]$PemKey = "C:\Project\My Space\Keys\falcon-key.pem",
    [string]$ServerIp = "2.29.187.137",
    [string]$RemoteDir = "/opt/cliphunt"
)

$ErrorActionPreference = "Stop"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "      CLIPHUNT — HETZNER PRODUCTION DEPLOYMENT            " -ForegroundColor Cyan
Write-Host "      Target: root@${ServerIp}:${RemoteDir}               " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Local syntax verification
Write-Host "`n[Step 1/4] Verifying local syntax..." -ForegroundColor Yellow
node -c server/index.js
node -c server/auth.js
node -c server/youtube_api.js
node -c public/app.js

# 2. Package application bundle (code + public UI + python tools)
Write-Host "`n[Step 2/4] Packaging deployment archive..." -ForegroundColor Yellow
New-Item -ItemType Directory -Force -Path "scratch" | Out-Null
$tarPath = "scratch/cliphunt-deploy.tar.gz"
if (Test-Path $tarPath) { Remove-Item $tarPath -Force }
tar -czf $tarPath package.json server public tools

# 3. Upload archive to Hetzner via SCP
Write-Host "`n[Step 3/4] Uploading bundle to Hetzner..." -ForegroundColor Yellow
ssh -i "$PemKey" -o StrictHostKeyChecking=no "root@$ServerIp" "mkdir -p $RemoteDir $RemoteDir/data"
scp -i "$PemKey" -o StrictHostKeyChecking=no $tarPath "root@${ServerIp}:${RemoteDir}/cliphunt-deploy.tar.gz"

# 4. Extract and restart systemd service
Write-Host "`n[Step 4/4] Extracting and restarting cliphunt service..." -ForegroundColor Yellow
ssh -i "$PemKey" -o StrictHostKeyChecking=no "root@$ServerIp" "
cd $RemoteDir &&
tar -xzf cliphunt-deploy.tar.gz &&
rm -f cliphunt-deploy.tar.gz &&
sudo systemctl restart cliphunt &&
sleep 2 &&
sudo systemctl is-active cliphunt &&
curl -fsS http://127.0.0.1:3500/api/health
"

Write-Host "`n==========================================================" -ForegroundColor Green
Write-Host "✓ DEPLOYMENT COMPLETE!" -ForegroundColor Green
Write-Host "✓ Direct URL:  http://${ServerIp}:3500" -ForegroundColor Green
Write-Host "✓ Domain URL:  https://cliphunt.sushilkumar.tech" -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
