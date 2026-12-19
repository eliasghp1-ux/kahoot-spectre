# Put SPECTRE online at kahoothack.cv

This is the click-by-click version. No router setup, no port forwarding, no admin password.
Rather not keep this PC on? [RENDER.md](RENDER.md) deploys the same console to Render (always-on
host, ~$7/month) with the same domain.

How it works: the console runs on **your PC** at `127.0.0.1:4242`, exactly as it does now.
A small Cloudflare program (`cloudflared`) on the same PC opens an outbound connection to
Cloudflare, and Cloudflare serves `https://kahoothack.cv` from that connection. Your PC
never accepts an incoming connection, so nothing on your network is exposed.

**The site is live only while this PC is on, signed in to Windows, and awake.**

## Already set up on this PC (2026-12-17)

Everything below is done — nothing to repeat. This section exists so the state is written down.

| piece | where / value |
|---|---|
| Cloudflare account | `elias.ghp11@gmail.com` (account id `0feb778f0fce67b34296017dbe3a9b6d`) |
| Zone | `kahoothack.cv`, Free plan, **Active** — zone id `b8280d11d50a22c238847dfb2a9ddeeb` |
| Nameservers at ola.cv | `dayana.ns.cloudflare.com`, `vasilii.ns.cloudflare.com` |
| Tunnel | name `spectre`, id `fcf385cb-ee41-448a-855a-0ecdeafae73c` |
| Tunnel credentials | `C:\Users\elias\.cloudflared\cert.pem`, `C:\Users\elias\.cloudflared\fcf385cb-ee41-448a-855a-0ecdeafae73c.json` |
| Tunnel ingress config | `C:\Users\elias\.cloudflared\config.yml` — `kahoothack.cv` + `www.kahoothack.cv` → `http://127.0.0.1:4242` |
| DNS | `kahoothack.cv` and `www.kahoothack.cv` → CNAME Tunnel `spectre` (proxied) |
| cloudflared binary | `deploy\bin\cloudflared.exe` (v2026.12.2) |
| Auto-start | `SPECTRE Console.lnk` + `SPECTRE Tunnel.lnk` in the Windows Startup folder |
| Watchdog | Task Scheduler task `SPECTRE Watchdog` — runs `deploy\watch.ps1` every minute, restarts console/tunnel if either died; paused by `go-offline.bat` |
| Owner account | username `elias` — already created; new accounts need a key from the owner vault (`system` tab → access keys) |
| Power | sleep on AC set to *never* (`powercfg /change standby-timeout-ac 0`) |

The tunnel was created from the command line (`cloudflared tunnel login` → `tunnel create spectre`
→ `tunnel route dns`), which is why the Zero Trust dashboard payment screen was never needed.
The `cert.pem` + `config.yml` pair is the credential — **do not delete `C:\Users\elias\.cloudflared`.**

## Everyday use

- **Live** while this PC is on, signed in, and awake. Closing the laptop lid sleeps it.
- **After a reboot:** just sign in to Windows; wait ~10 seconds; open `https://kahoothack.cv`.
- **Check that it is running:** open `http://127.0.0.1:4242` or `https://kahoothack.cv`.
- **Logs:** `data\server.log` (console) and `data\tunnel.log` (tunnel).
- **Take it offline / stop auto-start:** double-click `deploy\go-offline.bat`. Nothing is deleted;
  `go-online.bat` brings it back. `go-online.bat` uses the tunnel already on this PC — it does not
  ask for a token. `go-offline.bat` also pauses the watchdog; `go-online.bat` re-enables it.
- **If one piece dies** (crash, closed window): the `SPECTRE Watchdog` scheduled task checks every
  minute and restarts the console or the tunnel on its own; restarts are logged to
  `data\watchdog.log`. Lock the PIN again in the console if the console itself restarted.
- **Token-managed tunnel (other PCs):** `go-online.bat` still accepts a pasted `eyJ...` token if
  there is no `~\.cloudflared\config.yml` on the machine.
- **One game at a time:** the console is one shared session — everyone signed in controls the
  same console, so do not share the account.
- **Do not delete `data\`** (accounts, settings) or `C:\Users\elias\.cloudflared\` (tunnel).

## Rebuilding the tunnel from scratch (only if it is ever deleted)

```powershell
$cf = "deploy\bin\cloudflared.exe"
& $cf tunnel login                                   # opens the dashboard; pick kahoothack.cv → Authorize
& $cf tunnel create spectre                          # writes the credentials json
& $cf tunnel route dns spectre kahoothack.cv
& $cf tunnel route dns spectre www.kahoothack.cv     # delete any old www record first
```

Then write `C:\Users\elias\.cloudflared\config.yml`:

```yaml
tunnel: <new-tunnel-id>
credentials-file: C:/Users/elias/.cloudflared/<new-tunnel-id>.json

ingress:
  - hostname: kahoothack.cv
    service: http://127.0.0.1:4242
  - hostname: www.kahoothack.cv
    service: http://127.0.0.1:4242
  - service: http_status:404
```

and run `deploy\go-online.bat` — it picks the local config up automatically.

## If something is wrong

| what you see | what to do |
|---|---|
| Cloudflare error page **1033** or **1016** at `kahoothack.cv` | the tunnel or the console is not running. Double-click `deploy\go-online.bat` again and check it prints `tunnel connected.` |
| Toast **`503 request failed`** / blank Cloudflare error page | a request crossed Cloudflare while the tunnel or console was down or mid-restart. The watchdog brings it back within ~1 minute — refresh the page and sign in again; lock the PIN again if the console restarted. Still down after 2 minutes: `go-online.bat`. |
| Cloudflare **502** | console is down while the tunnel runs. The watchdog restarts it within a minute; check `data\watchdog.log` and `data\server.log`, then `go-online.bat` again. |
| Cloudflare says **Pending nameservers** | the nameserver change at ola.cv is not saved yet, or has not spread yet. At ola.cv set them to `dayana.ns.cloudflare.com` + `vasilii.ns.cloudflare.com`, wait 5–30 min. |
| The page loads, then says *console unreachable* | the console process is down. Double-click `run.bat` to see the real error, then `go-online.bat` again. |
| `go-online.bat` says *Node.js was not found* | install the LTS version from https://nodejs.org, close the window, run it again. |
| Sign-in screen says *a license key is required* | the owner account already exists and the console is in `license` mode. Sign in as `elias`, mint a key in **system → access keys** and send it to the buyer. Forgot the owner password: delete `data\users.json` (and `data\licenses.json` if you want a fresh vault), run `run.bat`, create the owner again. |
| Works on the PC, not on the phone | wait 2 minutes; confirm the `www` DNS record is a Tunnel record for `spectre`; try mobile data instead of Wi-Fi. |
| Site dies when the PC sleeps | keep it plugged in (sleep on AC is already *never*) and do not close the lid. |
