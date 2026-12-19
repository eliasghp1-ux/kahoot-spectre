# Host SPECTRE on Render (kahoothack.cv without your PC)

This puts the console on a rented Linux server at **Render** instead of your PC, with
`https://kahoothack.cv` attached. Always on, HTTPS included, nothing to keep switched on at home.
It runs as a **paid product**: the owner signs in, mints access keys in the vault, and only
buyers holding a valid key can create an account.

**Why not Vercel:** Vercel Functions cap a request at 300 s on the free plan (800 s max on Pro),
cannot keep one process alive across a 10–20 minute quiz, and have no persistent disk. SPECTRE
is a long-lived server (live CometD socket to Kahoot + a pool of WebSocket bots + dashboard
sockets + accounts on disk) — Vercel would need the core rewritten, so it is not a deploy target.

**What it costs at Render:** the paid instance is $7/month (0.5 CPU / 512 MB) plus $0.25/month
for a 1 GB persistent disk — about $7.25/month, card required on the account. The **Free instance**
(no card) also works: it has no disk, so set `SPECTRE_STATE_REPO` + `SPECTRE_STATE_TOKEN` and
`server/state-sync.js` mirrors `users.json` + `licenses.json` to a private GitHub repo at boot and
on every save. Trade-off: a Free instance sleeps after 15 minutes idle and the first visit takes
~30–60 s to wake. Paid + disk stays always-on and is the recommended end state once a card is on
the Render account.

Prepared for you:
- `render.yaml` in the project root — the Blueprint (web service, Node, 1 GB disk at `/var/data`,
  health check `/api/health`, auto-deploy on commit) with these environment variables:
  `NODE_VERSION=22`, `NODE_ENV=production`, `SPECTRE_HOST=0.0.0.0`, `SPECTRE_DATA=/var/data`,
  `SPECTRE_ACCESS=license` (paid mode: new accounts need a vault key), `SPECTRE_TRUST_PROXY=1`
  (trust one TLS hop so rate limits and the `Secure` cookie see the real client).
- The app honours `PORT` (Render hands the port in it) and `SPECTRE_DATA` (the disk path).
- A clean copy of the project ready to upload: the **`kahoot-spectre-upload`** folder next to
  `kahoot-spectre` (80 files, ~1.4 MB, largest file ~124 KB — no `node_modules`, `data`, logs,
  `scripts/`, outputs or `cloudflared.exe`). If you edit the live project again, re-create the
  mirror (copy the project minus `node_modules`, `data`, `scripts`, `outputs`, logs and
  `cloudflared.exe`) and confirm it still holds 80 files.
- An alternative container recipe for any other host: `deploy/Dockerfile` +
  `deploy/docker-compose.yml` (see *Host it anywhere else* below).

---

## Part 1 — put the code on GitHub (5 minutes)

1. Go to **https://github.com** → sign up or log in.
2. **New repository** → name `spectre` → choose **Private** → **Create repository**.
3. On the empty repository page click **uploading an existing file**.
4. In Explorer open the **`kahoot-spectre-upload`** folder (it sits beside the `kahoot-spectre`
   folder, one level up). Press **Ctrl+A** to select everything, then **drag it all** into the
   browser's blue *Drag files here* box. Wait until the list shows all 80 files (folders count
   their contents; GitHub allows up to 100 files per browser upload — this fits).
5. Click the green **Commit changes**.

## Part 2 — deploy on Render (5 minutes)

1. Go to **https://render.com** → **Get Started** → **GitHub** → authorize Render. If GitHub asks
   which repositories, pick **Only select repositories → spectre** → **Install**.
2. Render Dashboard → **New +** → **Blueprint**.
3. Find the `spectre` repository → **Connect** (if it is missing, click *Configure account* and
   grant Render access to the repo).
4. Render reads `render.yaml` and shows the service **spectre** with a 1 GB disk at `/var/data`
   and six environment variables → click **Deploy Blueprint** (or **Apply**).
5. Wait 2–4 minutes until the service shows **Live**.

## Part 3 — claim the owner account immediately (1 minute)

1. On the service page copy the URL at the top — it looks like `https://spectre-abcd.onrender.com`
   — and open it. You see the landing page; the access card on the right is in **create account**
   mode because no accounts exist yet.
2. Create your **owner** account right now (username, 10+ character password, confirm). The
   first account needs no key. From then on the instance is in `license` mode: anyone opening the
   `onrender.com` URL or your domain sees the landing page and can only sign in or register with
   a key you mint.
3. You are in. The owner bypasses the license gate; every other account is gated.

## Part 4 — point kahoothack.cv at Render (5 minutes + waiting)

1. Service page → **Settings** → **Custom Domains** → **Add Custom Domain** → type `kahoothack.cv`
   → Save.
2. Render shows a DNS record to create — typically **A**, name `@` (or blank), value an IP such as
   `216.24.57.1`. Use exactly what Render shows you.
3. Click **Add Custom Domain** again → `www.kahoothack.cv`. Render shows a **CNAME** record — name
   `www`, value `spectre-xxxx.onrender.com` (whatever it shows).
4. Open the DNS panel for the domain and create those two records:
   - **At ola.cv:** your domain → DNS / DNS records. Delete or disable any old "redirect" for
     `www` first, then add the A record (`@`) and the CNAME record (`www`) Render showed.
   - **If ola.cv has no DNS editor:** add `kahoothack.cv` to Cloudflare (free) exactly as in
     [DEPLOY.md](DEPLOY.md) Part 2 steps 1–5 (add domain → Free plan → replace the two
     nameservers at ola.cv → wait for **Active**), then in Cloudflare open **DNS → Records** and
     add the same A and CNAME records Render showed.
5. Wait. DNS usually settles in 5–30 minutes; Render then verifies the domain and issues the
   HTTPS certificate by itself (status turns green under Custom Domains). Open
   **https://kahoothack.cv** → the SPECTRE landing page → sign in with your owner account.

---

## Selling access (the owner vault)

Everything happens in the console without a redeploy:

1. Sign in as the owner → **system** tab → card **access keys**.
2. Pick a plan (`day` 24 h, `week` 7 days, `month` 30 days, `lifetime`), a count 1–100 and an
   optional note (buyer name / reseller), click **mint keys**.
3. Copy the `SPECTRE-XXXXX-XXXXX-XXXXX` keys from the one-time output box — they are shown
   **once** and only their SHA-256 hash is stored. Send one key per buyer. The ledger below the
   form shows unused / active / expired / revoked keys and a revoke button per row.
4. A buyer opens your domain → **create account** tab → fills username, password, and the
   **license key** field (it appears automatically because the instance reports `licenseRequired`)
   → the key binds to that account for the plan's duration.
5. Revoking an active key takes effect on that account's next request: every console API route
   answers `402 LICENSE_INACTIVE`, `/ws` closes `1008`, and the page shows the renewal message.
   The buyer can still sign in, but cannot use the console until you give them a new key.

Key notes:
- **One key, one account.** A redeemed key cannot be reused; mint a fresh one for renewals.
- **Back up the disk.** `users.json` and `licenses.json` both live in `/var/data`. Losing
  `licenses.json` invalidates every unused key.
- **On the Free instance (no disk)** the same two files are mirrored to the private GitHub repo
  named by `SPECTRE_STATE_REPO` (token in `SPECTRE_STATE_TOKEN`, Contents read/write): boot
  restores any missing file, every save pushes back. Back up by cloning that private repo; do
  not make it public (it holds password hashes and license hashes).
- **There is no card processor here.** Payment happens outside SPECTRE (your own checkout /
  transfers); the vault is the entitlement ledger.

## Everyday use

- **Nothing to keep on.** The console runs on Render; your PC can be off.
- **Logs:** Render service page → **Logs**. **Restart:** **Manual Deploy → Restart**.
- **Updates later:** in the GitHub repo use **Add file → Upload files** to replace changed files
  (or delete + re-upload); Render redeploys automatically in ~2 minutes. Accounts and the license
  ledger on the disk survive deploys and restarts. If you change `dashboard/stealth.js` or
  `stealth.css`, the HTML is `no-store` and pins both by content hash, so visitors pick them up
  on the next load — no manual cache purge needed.
- **Stop billing:** delete the service in Render.
- **Do not switch the service to the Free instance without the state mirror** — disks are
  paid-only, and without the disk or `SPECTRE_STATE_REPO`/`SPECTRE_STATE_TOKEN` the owner account
  and keys are lost on every restart (which reopens first-run sign-up).
- **Environment variables** (Render → service → Environment) — already set by `render.yaml`:
  `NODE_VERSION=22`, `NODE_ENV=production`, `SPECTRE_HOST=0.0.0.0`, `SPECTRE_DATA=/var/data`,
  `SPECTRE_ACCESS=license`, `SPECTRE_TRUST_PROXY=1`. Free instance instead sets
  `SPECTRE_STATE_REPO=<owner>/<private-repo>` and `SPECTRE_STATE_TOKEN=<github token>` and omits
  `SPECTRE_DATA`. Optional overrides:
  - `SPECTRE_ACCESS=open` — anyone can register (20-account cap); `closed` — nobody can register
    after the owner. `license` is the paid default.
  - `SPECTRE_TRUST_PROXY=1` — keep this on Render (one proxy hop). If you disable Render's proxy
    or put Cloudflare in front, make sure exactly **one** hop is trusted so `X-Forwarded-For` is
    not spoofable.
  - Remove `SPECTRE_ACCESS` only if you know you want an unlicensed console — not recommended on
    a public URL.
- **If Kahoot ever refused the datacenter IP** (not observed — the public quiz endpoints answer
  fine from datacenter ranges), fall back to the home-PC tunnel in [DEPLOY.md](DEPLOY.md).

## Host it anywhere else (Docker / VPS)

The same image runs on any container host (Fly.io, Railway, Hetzner, a VPS, a home server):

```bash
# from the project root
docker build -f deploy/Dockerfile -t spectre .
docker run -d --name spectre -p 127.0.0.1:4242:4242 \
  -v spectre-data:/var/data \
  -e SPECTRE_ACCESS=license \
  spectre
# or one command:
docker compose -f deploy/docker-compose.yml up -d --build
```

- The image is `node:22-alpine`, runs as the unprivileged `node` user, declares
  `VOLUME /var/data`, and has a `HEALTHCHECK` against `http://127.0.0.1:4242/api/health`.
- `deploy/Dockerfile` bakes `NODE_ENV=production`, `SPECTRE_HOST=0.0.0.0`, `SPECTRE_DATA=/var/data`,
  `SPECTRE_ACCESS=license`. It deliberately does **not** bake `SPECTRE_TRUST_PROXY`.
- Put TLS in front (Caddy, nginx, Cloudflare Tunnel) and set `SPECTRE_TRUST_PROXY=1` **only then**.
  If clients reach the container directly, leave it unset — otherwise callers can spoof
  `X-Forwarded-For` to dodge the per-IP rate limits.
- `docker compose -f deploy/docker-compose.yml up -d --build` starts the single service on port
  4242 with a named `spectre-data` volume; uncomment `SPECTRE_TRUST_PROXY: "1"` in the compose
  file only when a reverse proxy fronts it.

## If something is wrong

| what you see | what to do |
|---|---|
| Render build fails at `npm ci` | the GitHub upload missed files — it must contain all 80 files including `package-lock.json`; re-upload and **Manual Deploy** |
| Service is Live but the `onrender.com` URL shows a Render error | check **Logs**; the disk must be attached (`/var/data`) — the Blueprint does this; if you created the service by hand, add a 1 GB disk mounted at `/var/data` and the env vars from `render.yaml` |
| Custom domain stuck on "Waiting for DNS" / red | the A/CNAME values must match Render's screen exactly; remove the old ola.cv redirect for `www`; wait up to an hour |
| Site opens but says *console unreachable* | the service is restarting — wait a minute and reload |
| Register tab says *a license key is required* | expected in `license` mode: the owner mints a key in **system → access keys** and sends it to the buyer |
| Register says *that license key has already been used* / *not valid* / *revoked* | one key = one account. Mint a new key and send it; check for typos (keys are `SPECTRE-XXXXX-XXXXX-XXXXX`) |
| Console loads for a signed-in buyer but every action fails (402) | their key is expired or revoked. Mint a fresh key; the account stays bound to the old one until you give them the new key's value (they register a new account with it or you re-key via the vault) |
| Rate limits hit everyone at once | the server is seeing the proxy's IP — set `SPECTRE_TRUST_PROXY=1` when exactly one TLS proxy is in front (Render sets it via `render.yaml` and the `RENDER` env) |
| Sign-in screen offers only *create account with a license key* and you never made an owner (or forgot the password) | Render → service → **Shell**: `rm /var/data/users.json` then **Manual Deploy → Restart**; open the site and create the owner again (first account needs no key). Unused keys in `licenses.json` stay valid; keys already bound to a deleted account stay redeemed — mint fresh ones. |
| Locked out of the GitHub repo upload | the browser upload allows up to 100 files and 25 MB per file — this project is 80 files, max file ~124 KB, so it fits in one drag-and-drop |
