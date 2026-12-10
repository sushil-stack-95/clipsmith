#!/usr/bin/env pwsh
# ==========================================================
# CLIPHUNT — HETZNER DEPLOYMENT SCRIPT (PowerShell)
# Usage:
#   .\scripts\deploy_hetzner.ps1                    # Deploy code updates only
#   .\scripts\deploy_hetzner.ps1 -Provision         # Full server provisioning + deploy
#   .\scripts\deploy_hetzner.ps1 -ServerIp "1.2.3.4" -PemKey "C:\path\key.pem"
# ==========================================================

param (
    [string]$PemKey = "C:\Project\My Space\Keys\falcon-key.pem",
    [string]$ServerIp = "2.29.187.137",
    [string]$RemoteDir = "/opt/cliphunt",
    [string]$RepoUrl = "https://github.com/YOUR_USERNAME/clipsmith.git",
    [string]$Branch = "main",
    [switch]$Provision = $false,
    [switch]$SkipHealthCheck = $false
)

$ErrorActionPreference = 'Stop'

function Write-Header { param($msg) Write-Host "`n=========================================================="; Write-Host "  $msg"; Write-Host '==========================================================' -ForegroundColor Cyan }
function Write-Step { param($msg) Write-Host "`n$msg" -ForegroundColor Yellow }
function Write-Success { param($msg) Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Error { param($msg) Write-Host "  [ERR] $msg" -ForegroundColor Red; exit 1 }
function Write-Info { param($msg) Write-Host "  $msg" -ForegroundColor Gray }

# Verify SSH key exists
if (-not (Test-Path $PemKey)) {
    Write-Error 'SSH key not found: ' + $PemKey
}

Write-Header 'CLIPHUNT — HETZNER DEPLOYMENT'
Write-Info ('Target: root@' + $ServerIp + ':' + $RemoteDir)
Write-Info ('Provision mode: ' + $Provision)

# ------------------------------------------------------------------
# PROVISIONING (runs on server via SSH)
# ------------------------------------------------------------------
if ($Provision) {
    Write-Header 'FULL SERVER PROVISIONING'
    Write-Step '[1/2] Uploading provisioning script...'
    
    $provisionScript = Get-Content scripts/provision_hetzner.sh -Raw
    
    # Update REPO_URL in provisioning script
    $provisionScript = $provisionScript -replace 'REPO_URL="https://github.com/YOUR_USERNAME/clipsmith.git"', ('REPO_URL="' + $RepoUrl + '"')
    $provisionScript = $provisionScript -replace 'BRANCH="main"', ('BRANCH="' + $Branch + '"')
    
    $tempProvision = 'scratch/provision_hetzner.sh'
    New-Item -ItemType Directory -Force -Path 'scratch' | Out-Null
    [IO.File]::WriteAllText($tempProvision, $provisionScript)
    
    scp -i $PemKey -o StrictHostKeyChecking=no $tempProvision ('root@' + $ServerIp + ':/tmp/provision_hetzner.sh')
    
    Write-Step '[2/2] Running provisioning on server (this takes 3-5 minutes)...'
    $amp = [char]38 + [char]38
    $provCmd = 'chmod +x /tmp/provision_hetzner.sh ' + $amp + ' /tmp/provision_hetzner.sh'
    ssh -i $PemKey -o StrictHostKeyChecking=no ('root@' + $ServerIp) $provCmd
    
    Write-Success 'Provisioning complete!'
}

# ------------------------------------------------------------------
# DEPLOY CODE UPDATES
# ------------------------------------------------------------------
Write-Header 'DEPLOYING CODE UPDATES'

# 1. Local syntax verification
Write-Step '[1/4] Verifying local syntax...'
node -c server/index.js
node -c server/auth.js
node -c server/youtube_api.js
node -c public/app.js
Write-Success 'Syntax OK'

# 2. Package application bundle
Write-Step '[2/4] Packaging deployment archive...'
New-Item -ItemType Directory -Force -Path 'scratch' | Out-Null
$tarPath = 'scratch/cliphunt-deploy.tar.gz'
if (Test-Path $tarPath) { Remove-Item $tarPath -Force }
tar -czf $tarPath package.json server public tools
Write-Success ('Archive created: ' + $tarPath)

# 3. Upload archive to Hetzner via SCP
Write-Step '[3/4] Uploading bundle to Hetzner...'
ssh -i $PemKey -o StrictHostKeyChecking=no ('root@' + $ServerIp) ('mkdir -p ' + $RemoteDir + ' ' + $RemoteDir + '/data')
scp -i $PemKey -o StrictHostKeyChecking=no $tarPath ('root@' + $ServerIp + ':' + $RemoteDir + '/cliphunt-deploy.tar.gz')
Write-Success 'Upload complete'

# 4. Extract and restart systemd service
Write-Step '[4/4] Extracting and restarting cliphunt service...'
$sshCommands = @(
    'cd ' + $RemoteDir,
    'tar -xzf cliphunt-deploy.tar.gz',
    'rm -f cliphunt-deploy.tar.gz',
    'sudo systemctl restart cliphunt',
    'sleep 2',
    'sudo systemctl is-active cliphunt'
)

if (-not $SkipHealthCheck) {
    $sshCommands += 'curl -fsS http://127.0.0.1:3500/api/health'
}

$amp = [char]38 + [char]38
$joinStr = ' ' + $amp + ' '
$sshCmd = [string]::Join($joinStr, $sshCommands)
ssh -i $PemKey -o StrictHostKeyChecking=no ('root@' + $ServerIp) $sshCmd

# ------------------------------------------------------------------
# DONE
# ------------------------------------------------------------------
Write-Header 'DEPLOYMENT COMPLETE!'
Write-Success ('Direct URL:  http://' + $ServerIp + ':3500')
Write-Success 'Domain URL:  https://cliphunt.sushilkumar.tech'
Write-Info "`nNext time, just run: .\scripts\deploy_hetzner.ps1  (code updates only)"
