# deploy/watch.ps1 - SPECTRE watchdog. Run by Task Scheduler every minute.
# Brings the console and the Cloudflare tunnel back if either died (crash, closed window).
# Silent when everything is healthy. Logs only restarts to data\watchdog.log.

$ErrorActionPreference = "SilentlyContinue"
$Root = Split-Path -Parent $PSScriptRoot
$Bin = Join-Path $PSScriptRoot "bin"
$Cloudflared = Join-Path $Bin "cloudflared.exe"
$Data = Join-Path $Root "data"
$Log = Join-Path $Data "watchdog.log"
$Wscript = Join-Path $env:WINDIR "System32\wscript.exe"
New-Item -ItemType Directory -Force -Path $Data | Out-Null

function Note([string]$line) {
  Add-Content -Path $Log -Value ((Get-Date -Format "yyyy-MM-dd HH:mm:ss") + " " + $line) -Encoding ASCII
}

function ConsoleHealthy {
  try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:4242/api/health" -TimeoutSec 3
    return [bool]$r.ok
  } catch { return $false }
}

# --- console ------------------------------------------------------------------
if (-not (ConsoleHealthy)) {
  Note "console health check failed - starting console"
  Start-Process -FilePath $Wscript -ArgumentList ('"' + (Join-Path $PSScriptRoot "run-spectre.vbs") + '"')
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    if (ConsoleHealthy) { Note "console is back"; break }
  }
}

# --- tunnel -------------------------------------------------------------------
$tunnelAlive = [bool](Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" |
  Where-Object { $_.ExecutablePath -eq $Cloudflared })
if (-not $tunnelAlive) {
  Note "cloudflared not running - starting tunnel"
  Start-Process -FilePath $Wscript -ArgumentList ('"' + (Join-Path $PSScriptRoot "run-tunnel.vbs") + '"')
}
