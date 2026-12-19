# deploy/online.ps1 - put SPECTRE on the internet at kahoothack.cv through a Cloudflare tunnel.
#
# Usage: double-click deploy\go-online.bat (or: powershell -ExecutionPolicy Bypass -File deploy\online.ps1)
#
# No admin rights, no router setup, no open ports. It:
#   1. downloads cloudflared.exe into deploy\bin (one time, ~40 MB)
#   2. uses the tunnel already created on this PC (~\.cloudflared\config.yml + cert.pem),
#      or asks for a tunnel token (the long eyJ... string) if there is no local tunnel yet
#   3. writes two hidden launchers (console + tunnel) that log into data\*.log
#   4. drops "SPECTRE Console" and "SPECTRE Tunnel" into your Startup folder
#   5. starts both right now and checks that the console answers /api/health
#
# -Token <eyJ...> forces a token-managed tunnel; -NoTunnel is a local-only switch used for testing.

param(
  [string]$Token = "",
  [string]$Domain = "kahoothack.cv",
  [int]$Port = 4242,
  [switch]$NoTunnel
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$Bin = Join-Path $PSScriptRoot "bin"
$Cloudflared = Join-Path $Bin "cloudflared.exe"
$Data = Join-Path $Root "data"
$Startup = [Environment]::GetFolderPath("Startup")
$Wscript = Join-Path $env:WINDIR "System32\wscript.exe"
$ServerLog = Join-Path $Data "server.log"
$TunnelLog = Join-Path $Data "tunnel.log"

function Say([string]$text) { Write-Host ("[spectre] " + $text) }
function Fail([string]$text) { Write-Host ("[spectre] " + $text) -ForegroundColor Red; exit 1 }

New-Item -ItemType Directory -Force -Path $Bin, $Data | Out-Null

# --- Node.js -----------------------------------------------------------------
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Fail "Node.js was not found. Install the LTS version from https://nodejs.org and run this again."
}
$Node = $nodeCmd.Source

# --- tunnel credentials ------------------------------------------------------
# Preferred: the locally-managed tunnel created with `cloudflared tunnel login` +
# `cloudflared tunnel create spectre` (cert.pem + config.yml in ~\.cloudflared).
# That path needs no Zero Trust checkout / card. A manually pasted token still works.
$LocalConfig = Join-Path $env:USERPROFILE ".cloudflared\config.yml"
$LocalTunnel = ""
if (-not $NoTunnel -and -not $Token -and (Test-Path $LocalConfig)) {
  $cfgText = Get-Content $LocalConfig -Raw -ErrorAction SilentlyContinue
  $m = [regex]::Match($cfgText, '(?m)^\s*tunnel:\s*(\S+)')
  if ($m.Success) {
    $LocalTunnel = $m.Groups[1].Value.Trim('"', "'")
    Say ("using the local tunnel '" + $LocalTunnel + "' from " + $LocalConfig + " (no token needed)")
  }
}
if (-not $NoTunnel -and -not $LocalTunnel -and -not $Token) {
  Write-Host ""
  Write-Host "  Paste the Cloudflare tunnel token (or the whole command Cloudflare shows)."
  Write-Host "  It is the long string that starts with eyJ"
  Write-Host ""
  $Token = (Read-Host "  token").Trim()
}
if (-not $NoTunnel -and -not $LocalTunnel) {
  $found = [regex]::Match($Token, 'eyJ[A-Za-z0-9+/=_.-]+')
  if (-not $found.Success) {
    Fail "That does not look like a tunnel token - expected a long string starting with eyJ."
  }
  $Token = $found.Value
}

# --- cloudflared -------------------------------------------------------------
if (-not $NoTunnel) {
  if (-not (Test-Path $Cloudflared)) {
    Say "downloading cloudflared (about 40 MB, one time)..."
    $url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
    try {
      Invoke-WebRequest -Uri $url -OutFile $Cloudflared -UseBasicParsing
    } catch {
      Fail ("download failed: " + $_.Exception.Message + " - check your internet connection and run this again.")
    }
  }
  $version = (& $Cloudflared --version 2>&1 | Select-Object -First 1)
  Say ("cloudflared " + $version)
}

# --- stop whatever we started before -----------------------------------------
$address = "http://127.0.0.1:" + $Port
$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($listener in @($listeners)) {
  $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $listener.OwningProcess) -ErrorAction SilentlyContinue
  if ($proc -and $proc.CommandLine -and $proc.CommandLine -match 'server[\\/]index\.js') {
    Say ("stopping the console that was already running (pid " + $proc.ProcessId + ")")
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
  } elseif ($proc -and $proc.Name -ne "System") {
    Fail ("port " + $Port + " is held by another program (" + $proc.Name + "). Close it and run this again.")
  }
}
Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -eq $Cloudflared } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500

# --- launchers + startup shortcuts -------------------------------------------
function Write-Launcher {
  param([string]$Path, [string]$CommandLine)
  # WScript.Shell.Run with window style 0 = hidden; cmd /c handles the log redirect.
  $escapedRoot = $Root.Replace('"', '""')
  $escapedCmd = $CommandLine.Replace('"', '""')
  $lines = @(
    'Set sh = CreateObject("WScript.Shell")',
    ('sh.CurrentDirectory = "' + $escapedRoot + '"'),
    ('sh.Run "' + $escapedCmd + '", 0, False')
  )
  Set-Content -Path $Path -Value $lines -Encoding ASCII
}

function Set-StartupShortcut {
  param([string]$Name, [string]$Launcher)
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut((Join-Path $Startup ($Name + ".lnk")))
  $shortcut.TargetPath = $Wscript
  $shortcut.Arguments = '"' + $Launcher + '"'
  $shortcut.WorkingDirectory = $Root
  $shortcut.WindowStyle = 7
  $shortcut.Description = "SPECTRE - " + $Name
  $shortcut.Save()
}

$serverLauncher = Join-Path $PSScriptRoot "run-spectre.vbs"
$serverCmd = 'cmd /c ""' + $Node + '" server\index.js >> data\server.log 2>&1"'
Write-Launcher -Path $serverLauncher -CommandLine $serverCmd
Set-StartupShortcut -Name "SPECTRE Console" -Launcher $serverLauncher

if (-not $NoTunnel) {
  $tunnelLauncher = Join-Path $PSScriptRoot "run-tunnel.vbs"
  if ($LocalTunnel) {
    $tunnelCmd = 'cmd /c ""' + $Cloudflared + '" --config "' + $LocalConfig + '" tunnel run ' + $LocalTunnel + ' >> data\tunnel.log 2>&1"'
  } else {
    $tunnelCmd = 'cmd /c ""' + $Cloudflared + '" tunnel run --token ' + $Token + ' >> data\tunnel.log 2>&1"'
  }
  Write-Launcher -Path $tunnelLauncher -CommandLine $tunnelCmd
  Set-StartupShortcut -Name "SPECTRE Tunnel" -Launcher $tunnelLauncher
  Remove-Item $TunnelLog -Force -ErrorAction SilentlyContinue

  # watchdog: Task Scheduler checks every minute and restarts the console or tunnel if either died
  $watch = Join-Path $PSScriptRoot "watch.ps1"
  $watchCmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $watch + '"'
  $watchOut = & schtasks.exe /create /tn "SPECTRE Watchdog" /tr $watchCmd /sc MINUTE /mo 1 /f 2>&1
  if ($LASTEXITCODE -eq 0) {
    & schtasks.exe /change /tn "SPECTRE Watchdog" /enable 2>&1 | Out-Null
    Say "watchdog active (checks console + tunnel every minute)"
  } else {
    Say "watchdog task was not registered (optional): $watchOut"
  }
}

# --- start now ---------------------------------------------------------------
Say "starting the console..."
Start-Process -FilePath $Wscript -ArgumentList ('"' + $serverLauncher + '"')

$healthy = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 400
  try {
    $health = Invoke-RestMethod -Uri ($address + "/api/health") -TimeoutSec 2
    if ($health.ok) { $healthy = $true; break }
  } catch {
    # not listening yet
  }
}
if (-not $healthy) {
  if (Test-Path $ServerLog) {
    Write-Host "  --- data\server.log ---"
    Get-Content $ServerLog -Tail 12 | ForEach-Object { Write-Host ("    " + $_) }
  }
  Fail "the console did not come up. Double-click run.bat to see the full error."
}
Say ("console is up at " + $address)

if (-not $NoTunnel) {
  Say ("starting the tunnel to " + $Domain + "...")
  Start-Process -FilePath $Wscript -ArgumentList ('"' + $tunnelLauncher + '"')
  $connected = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path $TunnelLog) {
      $log = Get-Content $TunnelLog -Raw -ErrorAction SilentlyContinue
      if ($log -and $log -match 'Registered tunnel connection') { $connected = $true; break }
    }
    $alive = Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -eq $Cloudflared }
    if (-not $alive) { break }
  }
  if (-not $connected) {
    if (Test-Path $TunnelLog) {
      Write-Host "  --- data\tunnel.log ---"
      Get-Content $TunnelLog -Tail 12 | ForEach-Object { Write-Host ("    " + $_) }
    }
    Fail "cloudflared did not connect. The token is probably wrong or expired - copy it again from Cloudflare and run this again."
  }
  Say "tunnel connected."
}

Write-Host ""
if ($NoTunnel) {
  Say "done. Startup shortcut installed (console only - no tunnel)."
  exit 0
}
Say "done. Two shortcuts now sit in your Startup folder (SPECTRE Console, SPECTRE Tunnel)."
Write-Host ""
if ($LocalTunnel) {
  Write-Host ("  DNS already points " + $Domain + " and www." + $Domain + " at this tunnel (Cloudflare Tunnel record),")
  Write-Host ("  and the tunnel's config.yml routes both hostnames to 127.0.0.1:" + $Port + ".")
  Write-Host ""
  Write-Host ("  Open  https://" + $Domain)
  Write-Host "  Keep this PC on and signed in - the site lives here while it runs."
  Write-Host ""
} else {
  Write-Host "  Final step in Cloudflare, one time:"
  Write-Host "    Zero Trust > Networks > Tunnels > your tunnel > Public Hostname > Add a public hostname"
  Write-Host ("      Subdomain: (leave empty)    Domain: " + $Domain)
  Write-Host ("      Service Type: HTTP          URL: 127.0.0.1:" + $Port + "   > Save")
  Write-Host "    Add a second one with Subdomain: www  (same Service Type and URL)"
  Write-Host ""
  Write-Host ("  Then open  https://" + $Domain)
  Write-Host "  Keep this PC on and signed in - the site lives here while it runs."
  Write-Host ""
}
