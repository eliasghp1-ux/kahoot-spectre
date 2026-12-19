# deploy/offline.ps1 - take the console off the internet and turn auto-start off.
# Removes the two Startup shortcuts and stops the console + tunnel processes online.ps1 started.
# Nothing is deleted: run go-online.bat again to come back.

param(
  [int]$Port = 4242
)

$Root = Split-Path -Parent $PSScriptRoot
$Startup = [Environment]::GetFolderPath("Startup")
$Cloudflared = Join-Path $PSScriptRoot "bin\cloudflared.exe"

function Say([string]$text) { Write-Host ("[spectre] " + $text) }

foreach ($name in @("SPECTRE Console", "SPECTRE Tunnel")) {
  $link = Join-Path $Startup ($name + ".lnk")
  if (Test-Path $link) {
    Remove-Item $link -Force -ErrorAction SilentlyContinue
    Say ("removed startup shortcut: " + $name)
  }
}

# Pause the watchdog first so it does not bring the console back while offline.
& schtasks.exe /change /tn "SPECTRE Watchdog" /disable 2>&1 | Out-Null
Say "watchdog paused - go-online.bat turns it back on"

Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_.OwningProcess) -ErrorAction SilentlyContinue
  if ($proc -and $proc.CommandLine -and $proc.CommandLine -match 'server[\\/]index\.js') {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Say ("stopped the console (pid " + $proc.ProcessId + ")")
  }
}

Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -eq $Cloudflared } |
  ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Say ("stopped the tunnel (pid " + $_.ProcessId + ")")
  }

Say "offline. Auto-start is off until you run go-online.bat again."
