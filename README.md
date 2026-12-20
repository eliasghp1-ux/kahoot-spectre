# SPECTRE — kahoothack.cv

**every question, answered live.**

SPECTRE is the local-first control console behind **kahoothack.cv** — a live Kahoot
game console that needs nothing but the game PIN. It reserves a session against
the PIN, solves the challenge, holds a CometD socket open, and reads each
question, its choices, and the correct answer straight from the game stream
(`choices[].correct` is in the live question packet), so auto-answer is correct
from question one with no quiz ID to hunt for. The same stream feeds a
synchronized control surface: one primary player, a pool of bots, a live answer
key, and a dashboard that shows every moving part at once. It can run on your
machine bound to `127.0.0.1:4242`, or hosted off-PC on Render / Docker behind
the paid `license` access mode, and ships with a fully simulated game so the
entire UI can be driven without a live PIN.

Two runtime dependencies: `express` and `ws`. Node 20+. No build step, no external
fonts, no CDN, no telemetry.

![SPECTRE command view](docs/screenshot.jpeg)

---

## Features

| Capability | What it does |
|---|---|
| **PIN-only auto-answer** | Reads `title`, `choices` and every `choices[i].correct` flag directly out of the live question/ready/start packets, answers inside the question window using the block index from the server. No quiz UUID, no REST lookup. If the key packet trails `question_start`, the engine waits and answers when it lands. |
| **Live answer key** | Every live question with a correct flag is folded into the answer-key panel as it arrives — question text, choices, correct indices — and the quiz title/UUID is captured when a later packet (`question_end` reveal ranking, `game_over`) carries it. |
| **Bot flooder** | Flood start spawns `count` sessions in one action (default 25, bounded by `maxBots`, joins capped at 6 concurrent); flood stop closes exactly those bots. Names come from the chosen style, a custom prefix (`ghost` → `ghost1`, `ghost2`, …), or an explicit name list — shared by flood start and pool spawn. The flooder's **auto-answer** toggle (`autoAnswer: true`) puts every flooded bot on the live key path at 100% accuracy: they wait for the question key, answer correctly, and take the top speed-score band — a perfect score in the demo too. The **reaction spam** toggle (`reactionSpam: true`) attaches every flooded bot to one budget-aware `ReactionDirector`: Kahoot caps reactions at 12.5/s game-wide with a player-scaled per-controller cooldown (`N / 12.5 s`, punished for 10 s+ if exceeded), so the director estimates the lobby size, gives each bot its fair jittered cooldown with 1.15× headroom, bursts immediately through a one-second token bucket, then keeps a continuous stream of id-47 reaction packets (`/service/controller`, trend-weighted `ReactionType`, no back-to-back repeats) flowing to the host's reactions panel; the dashboard shows a side feed of the latest reactions, the running total, and the director's live pace. |
| **Swarm learning** | Every `question_end` carries `correctChoices`. Each reveal is written into the shared key map by block index, so one reveal fixes that block for the whole pool. |
| **Adaptive key** | Calibrates the offset between `blockIndex` and `questionIndex` the first time both are known, then resolves through either index without further correction. |
| **Humanizer** | Answer delay is drawn from `delayMinMs`–`delayMaxMs` per send instead of a fixed beat; bots miss on purpose when their accuracy is below 100%. |
| **Optional quiz pre-load** | A quiz UUID or a title search can still pull a key from the public REST API ahead of time — useful for demo games or as a fallback when a game uses a question variant whose live packet carries no `correct` flag. |
| **PIN recon** | Scans a digit range with bounded concurrency, rate limiting, and an abort signal. A PIN exists when reserve returns `200`. |
| **Session reports** | Writes `reports/session-<pin>-<timestamp>.json` — target, main player, bot pool, aggregate stats, oracle summary, log — and returns its path and SHA-256. |
| **Demo mode** | `--demo` replaces the network with a simulated game loop — dashboard, modules, and logs all run offline. |
| **Accounts** | First-run owner sign-up, sign-in gate, display name, password change, local scrypt-hashed accounts in `data/users.json`, same-origin + CSRF guards, per-route rate limits. See [docs/SECURITY.md](docs/SECURITY.md). |
| **Paid access (license mode)** | `SPECTRE_ACCESS=license` (default) makes the first account the owner and puts every later sign-up behind a key (`SPECTRE-XXXXX-XXXXX-XXXXX`) minted in the owner's vault (`POST /api/admin/licenses`, plan `day` / `week` / `month` / `lifetime`). Keys are stored as SHA-256 hashes with a display prefix, redeem once, bind to one account, and can be revoked — a revoked or expired account signs in but every non-auth API route answers `402 LICENSE_INACTIVE`. The vault lives on the console's **system** tab (`#licenses-card`); `open` and `closed` modes remain available for private deploys. |
| **Landing + console tabs** | Signed-out visitors get the landing page (`#landing`: hero, plan cards, FAQ, live CTA that scrolls to and focuses the access card). Signed-in operators work in one of three console tabs — **play** (target, main player, question, flooder), **bots**, **system** (account, settings, logs, vault) — with the active tab reflected in `location.hash`. |
| **Disguise mode** | One press of **disguise** swaps the whole screen for a pixel-faithful Kahoot player view — purple `#46178f`, titled `Kahoot!`, a `data:` favicon, tiles in Kahoot red/blue/yellow/green — via `dashboard/stealth.js` + `dashboard/stealth.css`. Exit with `Esc` (capture-phase) or the on-screen `#stealth-exit` button. The real console stays pure grayscale; the disguise palette exists only in `stealth.css`, and the index pins `stealth.*` to its own content hash so Cloudflare's 4 h asset cache can never serve a stale disguise. |
| **Dashboard** | Vanilla ES modules, single-page console: landing + auth gate, then three tabs — play (lock on, main player, live question, bot flooder with naming, auto-answer and reaction spam, live log), bots (pool, spawn, reaction feed), system (license vault, account, settings, quiz lookup, recon). WebSocket state at ≤12 updates/sec. |
| **Bot naming** | Flooder and spawner take `nameMode` (`random` styled names, or `custom` with a `namePrefix` counter and/or explicit `names[]`), `autoAnswer`, and `reactionSpam`; wired from the dashboard to `/api/flood/start` and `/api/bots/spawn`. |
| **CLI** | Thin client over the same HTTP API. Script the console without opening the browser. |

---

## Quick start

```bash
cd kahoot-spectre
npm install
npm run demo
```

Open <http://127.0.0.1:4242>. Create the owner account when the gate appears; the
console opens on the single page. Demo mode simulates a game end to end:
PIN resolves, questions and their live keys arrive from the simulated stream, bots
answer, stats move.

For a live game:

```bash
npm start
```

`npm start` and `npm run demo` are the same server; the flag only decides whether
the network layer is real. `npm run dev` adds `node --watch`. On Windows,
`run.bat` installs dependencies if `node_modules` is missing and starts the same
entry point; `run.bat demo` starts it in demo mode.

### Accounts

Auth is on by default. There is no default password and no seeded user:

- The **first account created becomes the owner** (shown once as `first account
  becomes the owner`). After that, who may register is set by `SPECTRE_ACCESS`:
  - **`license`** (default) — a new account needs an unused key from the owner's
    vault (`SPECTRE-XXXXX-XXXXX-XXXXX`), one key per account, expires according
    to its plan (`day` 1, `week` 7, `month` 30, `lifetime` never). Registering
    without or with a bad/used/revoked key answers `403` with code
    `LICENSE_REQUIRED` / `LICENSE_UNKNOWN` / `LICENSE_REDEEMED` / `LICENSE_REVOKED`.
    An account whose key is revoked or expired can sign in and read
    `/api/auth/status`, but every other `/api` route answers `402 LICENSE_INACTIVE`
    until the owner issues a new key and it is attached to the account.
  - **`open`** — anyone may register up to the 20-account cap (`SPECTRE_SIGNUPS=open`
    is an alias).
  - **`closed`** — after the owner exists, nobody can register; no key can open the door.
- Accounts live in `data/users.json` (mode `0600`, gitignored). Passwords are
  hashed with scrypt (`N=32768, r=8, p=1`) and never logged. License records live
  beside them in `data/licenses.json`: only a SHA-256 hash and a short display
  prefix of each key are stored, never the key itself.
- The owner manages keys in the console's **system** tab (`#licenses-card`):
  mint N keys for a plan, copy them, and revoke by row or by prefix. The same
  routes are `GET /api/admin/licenses`, `POST /api/admin/licenses`,
  `POST /api/admin/licenses/revoke`; they answer `403` to any non-owner.
- The owner's **admin** tab (hidden for every non-owner) provisions accounts
  directly: **create account** (`POST /api/admin/users/create`) makes a login
  with a plan already attached — `plan` defaults to `lifetime`, `role` to
  `operator` — so the holder has access the moment they sign in; **mint keys**
  posts to `POST /api/admin/licenses`; and the roster lets the owner ban,
  kick, reset passwords, grant/revoke plans, change roles, delete, and
  broadcast an announcement to every signed-in console. Every admin route
  answers `403` to a non-owner.
- The owner can also provision an account that already has access from the
  **admin** tab (owner only) → **create account**: username, password (6+
  chars), optional display name, plan (`day` / `week` / `month` / `lifetime`,
  default `lifetime`) and role (`operator` / `owner`). It calls
  `POST /api/admin/users/create` and attaches the plan snapshot at creation, so
  the holder signs in with the handed credentials and is already entitled. The
  same tab's **mint keys** card calls `POST /api/admin/licenses` without leaving
  the admin panel. All `/api/admin/*` routes answer `401` signed out and `403`
  to non-owners.
- The session cookie `spectre_session` is `HttpOnly`, `SameSite=Strict`, and
  lives in server memory — restarting the server signs everyone out. It gains
  `Secure` automatically when the request arrives over HTTPS (or from a trusted
  proxy — see `SPECTRE_TRUST_PROXY` below).
- Five failed sign-ins lock that username for 15 minutes.
- To run the console with no gate on a trusted machine: `node server/index.js
  --no-auth` (or `SPECTRE_AUTH=off`). Every request is then treated as a local
  operator.
- Forgot the password? Stop the server, delete `data/users.json`, start again,
  and create the owner account fresh.

---

## First run

1. **Create the owner account.** The gate opens in "create account" mode on a
   fresh install. Pick a username, optional display name, and a 10+ character
   password. You land in the console.
2. **Target a PIN.** Enter the game PIN (6–8 digits) in **game pin** and press
   **lock on**. That is the only input required. SPECTRE reserves a session,
   solves the challenge, and derives the session id. Status moves
   `idle → resolving → lobby`.
3. **The key comes live.** Leave **quiz uuid** empty. When the host starts a
   question, the live packet carries the question text, the choices, and the
   correct flag on each choice. SPECTRE reads it, answers inside your delay
   window, and mirrors the question into the answer-key view. The quiz title and
   UUID are captured from the game's own reveal / game-over packets when present.
   A UUID or a title search is purely optional — it only pre-loads keys ahead of
   the game.
4. **Join the main player.** Set a handle under **main** and press **join**. The
   socket publishes the login packet, acknowledges the namerator handshake, and
   flips to `live` when the host starts the game.
5. **Enable auto-answer.** On by default. The command view shows the current
   block, the timer, the resolved key source (`live` from the game stream,
   `learned` from a reveal, `index`/`text` from an optional quiz, `none`), and
   the correct tile when known.
6. **Spawn bots.** Open **bots**, choose a count and a naming mode — random styled
   names (ghost / agent / meme / clean / unicode), a custom prefix (`ghost` →
   `ghost1`, `ghost2`, …), or your own names one per line — then spawn. Bots join
   the lobby in staggered batches; the bots view tracks status, score, last
   choice, and latency per session. *Stop all* closes every socket.

---

## Put it online at kahoothack.cv

The console runs on your PC; a Cloudflare tunnel gives it the public HTTPS address
`https://kahoothack.cv`. No port forwarding, no admin rights, no certificate to manage.

1. Create the owner account locally first (`run.bat` → `http://127.0.0.1:4242`). Sign-ups
   close after that.
2. Add `kahoothack.cv` to Cloudflare (free) and change its nameservers at the registrar
   from `ns1/ns2.hola.cv` to the two Cloudflare gives you.
3. Create a Cloudflared tunnel in **Zero Trust → Networks → Tunnels**, copy its `eyJ...` token.
4. Double-click **`deploy\go-online.bat`**, paste the token. It downloads `cloudflared`,
   installs the two Startup shortcuts (console + tunnel), starts both, and verifies
   `/api/health`.
5. In the tunnel's **Public Hostname** tab: `kahoothack.cv` → `HTTP 127.0.0.1:4242`, and a
   second one for `www`. Open `https://kahoothack.cv`.

Full click-by-click walkthrough: [deploy/DEPLOY.md](deploy/DEPLOY.md). To go offline and
remove auto-start: `deploy\go-offline.bat`.

**Rather not keep your PC on?** The same console deploys off-PC:

- **Render** — the included [render.yaml](render.yaml) blueprint (always-on Node web
  service, 1 GB persistent disk at `/var/data`, `SPECTRE_ACCESS=license`,
  `SPECTRE_TRUST_PROXY=1` for Render's TLS proxy, ~$7/month). Click-by-click in
  [deploy/RENDER.md](deploy/RENDER.md).
- **Docker** — `deploy/Dockerfile` (node:22-alpine, runs as the unprivileged `node`
  user, data volume at `/var/data`, healthcheck on `/api/health`) plus
  `deploy/docker-compose.yml` with a named volume. Build from the project root:
  `docker build -f deploy/Dockerfile -t spectre .`. Pass `SPECTRE_TRUST_PROXY=1` only
  when the container sits behind a TLS reverse proxy (nginx, Caddy, Cloudflare Tunnel).
- Vercel cannot host it — Functions cap a request at 300 s and have no long-lived
  process or persistent disk for a live game.

---

## CLI

`cli.js` is a thin HTTP client for the running server, with two modes: an
interactive menu and one-shot commands. Both drive the same REST routes the
dashboard uses.

```bash
node cli.js                              # interactive menu
node cli.js status                       # target, main, question, bots, accuracy
node cli.js target 1234567               # reserve a PIN
node cli.js target 1234567 8f2c1d6a-...  # reserve and preload the key
node cli.js spawn 20                     # spawn a bot pool
node cli.js flood 50                     # start a flood
node cli.js stop                         # stop every bot
node cli.js report                       # write the session report
node cli.js --help                       # usage
```

`npm run cli` runs the same file. The interactive menu covers the operations that
need prompts — join main, load quiz by UUID or title search, recon scan over a PIN
range, flood stop:

```text
 1  status          s        7  stop bots       x
 2  target PIN      t        8  load quiz       q
 3  join main       j        9  recon scan      c
 4  spawn bots      b       10  report          r
 5  flood start     f       11  open dashboard  o
 6  flood stop      fs      12  quit            quit
```

Set `SPECTRE_URL` to point the CLI at another host or port (default
`http://127.0.0.1:4242`). The server must already be running — the CLI probes
`/api/health` on start and exits with a message when it is not.

The CLI honours the auth gate. For one-shot commands, pass credentials through
the environment:

```bash
SPECTRE_USER=operator SPECTRE_PASS='correct horse battery' node cli.js status
```

The interactive menu prompts for username and password when no session is held,
keeps the `spectre_session` cookie in memory only, and re-prompts once if the
session dies mid-command (server restart, sign-out elsewhere). Nothing is
written to disk. On a `--no-auth` server it connects without asking.

---

## Modules

All seven are toggles on the shared state and are live-switchable from the command
view.

| Module | Default | Effect |
|---|---|---|
| `autoAnswer` | on | Sends the resolved choice automatically when a question starts. |
| `flooder` | off | Flood start spawns `count` bots and arms this flag; with the flooder's auto-answer toggle on they run the key path at 100% accuracy and answer every question correctly, otherwise they spawn on the random-answer path. Flood stop closes the bots flood started and leaves the rest of the pool. |
| `swarm` | on | Feeds every `question_end` reveal into the shared key map. |
| `humanizer` | on | Draws each bot's delay from `delayMinMs`–`delayMaxMs`, capped to the time remaining; off falls back to a 40–160ms beat. |
| `adaptiveKey` | on | Learns and applies the `blockIndex` ↔ `questionIndex` offset. |
| `autoRejoin` | on | Re-reserves and rejoins after an unexpected close — up to 3 attempts, 1.5s × attempt — while the target is in lobby or live. |
| `blindGuess` | off | Lets the main player and key-mode bots answer a random choice when the block has no key. Low value, no accuracy guarantee. |

Settings defaults: `delayMinMs 350`, `delayMaxMs 1200`, `accuracy 100`,
`joinDelayMs 120`, `nameStyle "ghost"`, `maxBots 100`. Name styles are `ghost`,
`agent`, `meme`, `clean`, `unicode`; every generated name is capped at 15 visible
characters.

---

## Architecture

```text
kahoot-spectre/
  package.json              scripts and the two dependencies
  config.example.json       copy to config.json
  run.bat                   Windows launcher
  server/
    index.js                HTTP + WebSocket host, access mode gate, trust proxy, license 402 gate
    assets.js               renders index.html no-store with content-hashed asset URLs + pinned stealth meta
    auth.js                 AuthStore: scrypt accounts, sessions, lockout, license snapshot, data/users.json
    auth-routes.js          /api/auth/* routes: status, register (key-gated), login, logout, me, prefs, password
    licenses.js             LicenseStore: mint/redeem/revoke SPECTRE keys, sha256 records, entitlement check
    state-sync.js           optional GitHub Contents API mirror of users.json + licenses.json (free plan, no disk)
    security.js             CSP + headers, same-origin guard, JSON-body guard, rate limiter
    engine.js               orchestration: target, main, pool, flood, recon, report
    demo.js                 simulated game loop for --demo
    state.js                SpectreStore: snapshot, patch, dot-path set, capped log
    config.js               defaults, config.json merge, env override
    routes.js               REST handlers, always { ok, data | error }; owner vault routes under /api/admin/licenses
    kahoot/
      challenge.js          reserve, offset evaluation, XOR session id
      cometd.js             Bayeux handshake, subscribe, connect loop, publish
      session.js            one player: login, packet dispatch, answer
      oracle.js             quiz fetch, normalize, search, PIN → UUID (optional pre-load)
      livekey.js            live question extraction: choices, correct flags, quiz identity
      names.js              five name styles, 15-char cap
      keymap.js             learned key + offset calibration + resolution order
      pool.js               BotPool: staggered spawn, concurrency cap, stop
      pins.js               single probe, ranged scan, abort
  dashboard/
    index.html              landing (hero, pricing, FAQ) + auth gate + 3-tab console (play, bots, system)
    styles.css              pure black-and-white tokens, no external assets
    stealth.css             disguise palette (Kahoot purple/tile colours) — the ONLY coloured stylesheet
    stealth.js              disguise controller: enter/exit/toggle, Kahoot player view, Esc capture
    app.js                  state rendering, WebSocket client, auth gate, tabs, vault, naming controls, actions
  data/
    users.json              local accounts (created on first sign-up, mode 0600, gitignored)
    licenses.json           license key hashes + prefix + plan + redeemedBy (created by vault, gitignored)
  deploy/
    Dockerfile              container image for any host (persistent /var/data volume, healthcheck)
    docker-compose.yml      one-command local/VPS container deploy (SPECTRE_TRUST_PROXY commented)
    RENDER.md               Render blueprint walkthrough
  render.yaml               Render Blueprint: disk + SPECTRE_ACCESS=license + SPECTRE_TRUST_PROXY=1
  cli.js                    HTTP client for the API below
  tools/
    probe.js                reserve → solve → join → oracle, one PIN end to end
    keydump.js              answer key table; --json writes normalized JSON
  scripts/
    paid-check.mjs          boots a throwaway license-mode server and drives the money path (36 checks)
  docs/
    PROTOCOL.md             wire format, every packet and field
    MODULES.md              per-module behavior and edge cases
    SECURITY.md             security review: auth model, headers, CSRF, limits, notes
    screenshot.jpeg         command view at 1440px, demo mode, signed in
  tests/                    node --test suites + mock Kahoot fixture
```

The dashboard holds no state of its own. It renders snapshots pushed over
`/ws` and sends intent to the REST routes. The engine owns the sessions; the
store owns the truth; `state.js` caps the log at 400 entries.

---

## API

All responses are `{ ok: true, data }` or `{ ok: false, error }`.

Every `/api` route except `GET /api/health` and the `/api/auth/*` router requires
the `spectre_session` cookie (or a `--no-auth` server). `POST`/`PATCH` routes require
`Content-Type: application/json` and a same-origin `Origin` when one is sent.

In `license` mode a signed-in non-owner whose key is missing, expired or revoked
keeps access to `/api/auth/status` (and the auth routes) so the console can say
why, but every other `/api` route answers
`402 { ok: false, error, code: "LICENSE_INACTIVE" }`. The owner bypasses the gate.
`/api/admin/licenses` routes answer `401` when signed out and `403` to any
non-owner.

Auth routes:

| Method | Route | Body |
|---|---|---|
| `GET` | `/api/auth/status` | — (`authenticated`, `needsSetup`, `authDisabled`, `signupsOpen`, `licenseRequired`, `user`) |
| `POST` | `/api/auth/register` | `{ username, password, displayName?, licenseKey? }` — `licenseKey` required in license mode after the owner exists; `403` codes `LICENSE_REQUIRED`, `LICENSE_UNKNOWN`, `LICENSE_REDEEMED`, `LICENSE_REVOKED` |
| `POST` | `/api/auth/login` | `{ username, password }` |
| `POST` | `/api/auth/logout` | — |
| `GET` | `/api/auth/me` | — |
| `POST` | `/api/auth/prefs` | `{ displayName?, tutorialSeen? }` |
| `POST` | `/api/auth/password` | `{ currentPassword, newPassword }` (revokes other sessions, re-issues this one) |

Owner vault routes (owner only):

| Method | Route | Body |
|---|---|---|
| `GET` | `/api/admin/licenses` | — → `{ licenses, stats, plans, access }` (public records: id, prefix, plan, days, status, note, redeemedByName, expiresAt — never the hash or the key) |
| `POST` | `/api/admin/licenses` | `{ count? (1–100), plan? ("day"\|"week"\|"month"\|"lifetime"), days?, note? }` → `{ keys, records }` (the plaintext keys appear in this response only) |
| `POST` | `/api/admin/licenses/revoke` | `{ id }` or `{ prefix }` → `{ license }` |

Owner admin routes (owner only):

| Method | Route | Body |
|---|---|---|
| `POST` | `/api/admin/users/create` | `{ username, password, displayName?, plan?, days?, role? }` → `201 { user }` — account with an active license snapshot attached (`plan` defaults to `lifetime`, `role` to `operator`; admin password floor 6; no session minted) |
| `GET` | `/api/admin/users` | — → `{ users, stats }` (`total`, `owners`, `banned`, `online`, `activeLicenses`) |
| `POST` | `/api/admin/users/ban` · `unban` · `kick` · `delete` | `{ id, reason? }` / `{ id }` |
| `POST` | `/api/admin/users/role` · `password` · `license` · `revoke-license` | `{ id, role }` / `{ id, password }` / `{ id, plan, days? }` / `{ id }` |
| `GET` / `POST` | `/api/admin/announcements` (also `POST /api/admin/announcements/clear`, `DELETE /api/admin/announcements/:id`) | `{ text, level? }` |
| `POST` | `/api/admin/users/create` | `{ username, password (6+), displayName?, plan? ("lifetime" default), days?, role? ("operator" default \| "owner") }` → `201 { user }` — creates the login with an active plan snapshot already attached (`keyPrefix: "admin-create"`); no session is minted for the caller |

Other owner routes under `/api/admin/*` (accounts roster, ban/unban/kick, role,
password, license grant/revoke, delete; announcements; orders; pay-health) follow
the same `requireOwner` guard — `401` signed out, `403` to non-owners. See the
route table at the top of `server/routes.js`.

Console routes:

| Method | Route | Body |
|---|---|---|
| `GET` | `/api/state` | — |
| `GET` | `/api/health` | — (public) |
| `POST` | `/api/target` | `{ pin, quizId? }` |
| `POST` | `/api/main/join` | `{ name }` |
| `POST` | `/api/main/answer` | `{ choice }` |
| `POST` | `/api/modules` | `{ name, enabled }` |
| `POST` | `/api/bots/spawn` | `{ count, nameMode?, nameStyle?, namePrefix?, names?, autoAnswer?, reactionSpam?, joinDelayMs?, accuracy?, delayMinMs?, delayMaxMs?, mode? }` |
| `POST` | `/api/bots/stop` | `{ ids? }` |
| `POST` | `/api/flood/start` | `{ count, nameMode?, nameStyle?, namePrefix?, names?, autoAnswer?, reactionSpam? }` |
| `POST` | `/api/flood/stop` | — |
| `POST` | `/api/oracle/load` | `{ quizId }` |
| `POST` | `/api/oracle/resolve` | `{ pin }` |
| `GET` | `/api/oracle/search?q=` | — |
| `POST` | `/api/recon/scan` | `{ start, end, concurrency? }` |
| `POST` | `/api/recon/stop` | — |
| `POST` | `/api/report` | — |
| `POST` | `/api/settings` | `{ settings }` |
| `POST` | `/api/reset` | — |

WebSocket `/ws` checks the session cookie during the handshake and closes with
code `1008` when it is missing or expired; it also rejects non-local `Origin`
headers. Once open it pushes `{ type: "state" }` on connect and on change
(throttled to 12/sec), plus `{ type: "log" }` and `{ type: "recon" }` frames.

---

## Configuration

Copy the example and edit:

```bash
cp config.example.json config.json
```

```json
{
  "port": 4242,
  "host": "127.0.0.1",
  "settings": {
    "delayMinMs": 350,
    "delayMaxMs": 1200,
    "accuracy": 100,
    "joinDelayMs": 120,
    "nameStyle": "ghost",
    "maxBots": 100
  }
}
```

`config.json` is read from the project root (next to `package.json`) and merged
over the defaults. `SPECTRE_PORT` and `SPECTRE_HOST` override both, and
`--port <n>` / `--host <addr>` on the command line override those. On hosting
platforms `PORT` is used when `SPECTRE_PORT` is unset, and `SPECTRE_DATA` points
the accounts directory at a mounted disk (default `<root>/data`).

Access and proxy variables:

| Variable | Default | Meaning |
|---|---|---|
| `SPECTRE_ACCESS` | `license` | Who can create an account after the owner exists: `license` (key from the owner vault), `open` (anyone, 20-account cap; `SPECTRE_SIGNUPS=open` is an alias), `closed` (nobody). |
| `SPECTRE_TRUST_PROXY` | unset (auto `1` when `RENDER` is set) | Set to `1` behind exactly one TLS-terminating proxy (Render, nginx, Caddy, Cloudflare Tunnel) so `req.ip`, rate limits, and the `Secure` cookie read the real client. Leave unset/`0` when clients reach Node directly — trusting a proxy header then lets callers spoof their IP. |
| `SPECTRE_SIGNUPS` | unset | Legacy alias: `open` selects `open` access when `SPECTRE_ACCESS` is not set. |
| `SPECTRE_AUTH` | unset | `off` disables the gate (`--no-auth` flag does the same). |
| `SPECTRE_DATA` | `<root>/data` | Directory for `users.json`, `licenses.json`, and session reports. |
| `SPECTRE_STATE_REPO` | unset | Optional: `owner/name` of a **private** GitHub repo that mirrors `users.json` + `licenses.json` via the Contents API. Use on hosts with an ephemeral filesystem (Render free plan, container without a volume): boot restores missing files, every save pushes. Leave unset when a persistent disk is attached. |
| `SPECTRE_STATE_TOKEN` | unset | Optional: GitHub token with Contents read/write on `SPECTRE_STATE_REPO`. Required together with `SPECTRE_STATE_REPO`; keep it in the host's env settings, never in the repo. |

```bash
node server/index.js --port 4300 --host 127.0.0.1
```

A malformed config never crashes the server — it falls back to the default for
the bad field and records a warning in the startup log.

Auth flags: `--no-auth` or `SPECTRE_AUTH=off` disables the gate and treats every
local request as the synthetic local operator. Keep it off networks you do not
control; the default bind is `127.0.0.1` for a reason.

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| **PIN not found** | Reserve returned `404` with body `Not found`. The game is not live, has ended, or the PIN is mistyped. PINs are 6–8 digits. Re-check the host screen and target again. |
| **Login timeout** | The socket opened but no `loginResponse` arrived. A stale session id, a name the host rejects, or a slow server. Target the PIN again to re-reserve and re-derive, then join with a different name. |
| **No answer key** | `q-source` reads `no key`. The stream has not delivered a key for this block yet: usually `question_start` landed before the `question`/`question_ready` packet that carries `choices[].correct`, or the game is in the lobby. The engine waits for the key packet and answers when it arrives; a reveal also learns the block for the rest of the game. |
| **Socket close** | The Bayeux connection dropped — network blip, host reset, or game ended. `autoRejoin` re-reserves and rejoins when the PIN is still live. Repeated closes on a live PIN usually mean the host is cycling the room; wait for the lobby to settle. |
| **Port in use** | `EADDRINUSE` on startup. Another SPECTRE instance or another process holds 4242. Stop it, or set `SPECTRE_PORT` (or `port` in `config.json`) to a free port and restart. |
| **A quiz pre-load gives wrong answers** | The UUID you pasted is a different quiz than the live game. The live packet outranks the pre-loaded key, so this only happens when a live packet has no `correct` flag; clear the pre-load with `POST /api/reset` or lock a new PIN. |
| **Locked out of sign-in** | Five wrong passwords lock the username for 15 minutes (`429 LOCKED`). Wait it out, or restart the server — lockouts are held in memory. Deleting `data/users.json` resets all accounts. |
| **Signed out after restart** | Sessions live in memory only; restarting the server always signs everyone out. Sign in again. |
| **`403 LICENSE_REQUIRED` / `LICENSE_UNKNOWN` / `LICENSE_REDEEMED` / `LICENSE_REVOKED`** | The register tab in license mode needs an unused key minted by the owner. Unknown: typo or wrong instance. Redeemed: that key already opened an account (one key, one account). Revoked: the owner voided it. |
| **`402 LICENSE_INACTIVE`** | Your key expired or was revoked. The account can still sign in and sees the renewal message; the owner must mint a fresh key. |
| **Owner sees no vault / vault returns 403** | Only the first account (`role: owner`) can list or mint keys. Sign in as the owner. |
| **Disguise looks stale after a deploy** | Hard-refresh once. `index.html` is `no-store` and pins `stealth.js` / `stealth.css` by content hash, so the next load must pick the new files; a proxy that ignores `no-store` is the only thing that can hold the old HTML. |
| **A new account is refused: "a license key is required"** | The console is in `license` mode. The owner mints a key in the **system** tab → *license vault* and sends the buyer the `SPECTRE-…` string. Each key registers one account once. |
| **Console loads but every action answers `402`** | That account's key expired or was revoked. The owner mints a fresh key and the account signs in again with it (or the owner restores access). The owner account is never gated. |
| **Rate limits hit everyone at once behind a proxy** | The server sees the proxy's IP. Set `SPECTRE_TRUST_PROXY=1` when exactly one TLS proxy is in front (Render sets it automatically via `RENDER`); leave it unset when clients connect directly. |

The logs view keeps the last 400 entries with levels `info`, `ok`, `warn`, `err`,
`debug`; the command view shows the live tail.

---

## Limits and technical notes

- **The live packet is the primary key.** The player's question payload carries
  `choices[i].correct`, `title`, `numberOfChoices`, and `gameBlockIndex`; the
  engine reads them from whichever packet delivers them (`question_ready`,
  `question_start`, `question`) and answers from the stream with source `live`.
  If `question_start` arrives before the payload with the choices, the engine
  holds the block and answers when the key lands, provided time remains.
- **Reveal learning and quiz lookup still exist as fallbacks.** `question_end`
  carries `correctChoices`; the swarm writes it into the key map by block index.
  A quiz UUID or title search through the public REST API pre-loads keys ahead of
  the game. Resolution order is `live` → `learned` → `index` → `text`; a quiz
  pre-load never overrides a live key. Quiz identity is best-effort: the title
  and UUID are captured only when a packet names them (`quizTitle`, `quizId`),
  never from unrelated UUIDs such as `organisationId` or `hostId`.
- **Endpoints drift.** The reserve, challenge, CometD, and live-payload shapes
  are verified as of December 2026 and are not a stable public API. If a step
  starts failing, run `npm run probe` before changing code — the wire format is
  documented in [docs/PROTOCOL.md](docs/PROTOCOL.md), and fields SPECTRE does not
  know about are ignored rather than fatal.
- **Localhost bind + local accounts.** The server binds `127.0.0.1` by default
  behind a sign-in gate with scrypt-hashed local accounts, CSRF/origin guards,
  and rate limits. It does not terminate TLS itself: if you change `host` to a
  routable interface (or put it behind a proxy), put TLS in front, set
  `SPECTRE_TRUST_PROXY=1` only when exactly one proxy sits in front, and the
  `Secure` cookie flag follows `X-Forwarded-Proto`. `--no-auth` removes the gate
  entirely — only use it on a machine you trust. Details in
  [docs/SECURITY.md](docs/SECURITY.md).
- **License mode is the paid surface.** `SPECTRE_ACCESS=license` (default) makes
  the owner's key vault the only way in after the first account. Keys are minted
  at 13 symbols per group (`SPECTRE-XXXXX-XXXXX-XXXXX`, 32-char alphabet without
  `0/O/1/I`), stored as SHA-256 hex plus a display prefix, reserved during
  registration so two simultaneous sign-ups cannot redeem the same key, and
  revoked keys flip every live session to `402` on its next API call. The
  entitlement check reads the account's license snapshot, so a revoked or
  expired (checked at request time against `expiresAt`) operator is gated even
  inside a running tab; WebSocket state pushes stop for that account. The
  owner role is never gated.
- **Hosting behind a proxy.** Render's `render.yaml` sets `SPECTRE_TRUST_PROXY=1`
  (one hop); `server/index.js` also auto-enables it when `RENDER` is set in the
  environment. The Dockerfile does **not** bake the flag in — pass it only when
  a TLS reverse proxy fronts the container, otherwise clients can spoof
  `X-Forwarded-For` to dodge per-IP rate limits.
- **Concurrency is real.** Each bot is a separate WebSocket session and a separate
  reserve call. Large pools produce proportional traffic; joins are capped at 6
  concurrent with jitter, and recon is rate-limited per request.
- **Session ids are per-reserve.** A session id is bound to the reserve token and
  the socket it was opened on, so a reconnect means a new reserve. Re-targeting
  tears the old sessions down; nothing carries over between PINs.

---

## Verification

```bash
npm test                                        # node --test over tests/, mock Kahoot only
npm run probe -- --pin 1234567                  # reserve → solve → oracle for one PIN
npm run probe -- --pin 1234567 --join ghost     # also join the lobby and wait for login
npm run keydump -- <quiz-uuid>                  # print a quiz's answer key
npm run keydump -- --search "world capitals"    # find quizzes by title
```

`npm run probe` walks one PIN end to end and exits `0` on success, `1` for an
invalid or missing PIN, and `2` for a network or protocol failure — that split
tells you whether the problem is the PIN, the challenge, or the socket. `--json`
prints one machine-readable object; `--no-oracle` skips the quiz lookup.

`npm run keydump` fetches a quiz by UUID or resolves one from a PIN, prints each
question with its correct choice, and writes normalized JSON when given
`--json out.json`.

The suite covers the challenge solver, the CometD client, the oracle normalizer,
name generation, key-map resolution and calibration, the bot pool, PIN probing,
config merging, the auth store, the license store (mint, reserve, redeem, revoke,
expiry, entitlement), live-packet key extraction, the dashboard contract (landing,
three-tab console, vector/grayscale audit, stealth palette isolation,
content-hashed assets), a PIN-only engine run against the mock server (including
the late-key packet order), an engine smoke pass, and a full session integration
run. Neither `npm test`, `npm run probe`, nor `npm run keydump` is needed to run
the console — they are the fastest way to confirm the protocol layer is healthy
before a live game.

End-to-end product checks (beyond unit tests):

```bash
node scripts/paid-check.mjs     # boots a throwaway license-mode instance and drives the money path
```

`paid-check.mjs` starts a temporary server on a random port with a fresh data
dir and verifies: landing/pricing/FAQ markup and the `no-store` index, the
`?v=<hash>` pinning of `styles.css`, `stealth.css`, `app.js` and the
`spectre-stealth` meta tag, `stealth.js` content hash matching the meta, the
owner bootstrap (first account needs no key), the vault's 4 plans and empty
ledger, minting two week keys (formatted, distinct, hashed records only),
signup rejection for missing/bogus/used/revoked keys, valid redemption binding
the week plan, non-owner 403 on the vault, the WebSocket gate (a licensed
account opens `/ws`, an anonymous handshake closes `1008`, a revoked account's
handshake closes `1008 license inactive`, and a fresh login cannot reopen it),
revoke-by-id and revoke-by-prefix flipping live sessions to `402 LICENSE_INACTIVE`,
login still allowed for a revoked account, lifetime keys (no expiry),
invalid-plan rejection, and the final ledger stats (3 total, 1 active, 2 revoked).

---

## Docs

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — reserve, challenge, CometD frames, login
  and answer packets, server events, the live question payload, and the optional
  oracle endpoints.
- [docs/MODULES.md](docs/MODULES.md) — module behavior, resolution order, defaults,
  and edge cases.
- [docs/SECURITY.md](docs/SECURITY.md) — security review: auth model, hashing,
  cookies, headers, CSRF, rate limits, path guard, and remaining operational
  notes.
- [ARCHITECTURE.md](ARCHITECTURE.md) — the binding contract: state shape, module
  interfaces, API, DOM ids, visual tokens.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) — putting the console online at `kahoothack.cv`
  with a Cloudflare tunnel (`deploy/go-online.bat` / `deploy/go-offline.bat`).
- [deploy/RENDER.md](deploy/RENDER.md) — hosting the console on Render (always-on, no
  home PC) with the `render.yaml` blueprint and the same domain.
