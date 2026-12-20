# SPECTRE — Security Review (kahoothack.cv)

Scope: the local console (`server/`, `dashboard/`, `cli.js`) as shipped in v1.2.11,
published as **kahoothack.cv**.
SPECTRE is a single-process, local-first tool that binds `127.0.0.1:4242` by default.
Auth is on by default; `--no-auth` / `SPECTRE_AUTH=off` is the explicit local-trust
escape hatch and removes the gate entirely.

---

## 1. Threat model

| Asset | Exposure | Control |
|---|---|---|
| Console control (target, flood, bots, recon, reports) | Loopback HTTP + WebSocket | Sign-in gate on `/api/*` (except `/api/health`), license gate (`402`, non-owner) and `/ws` handshake/entitlement close `1008` |
| Paid access (non-owner accounts) | Account license snapshot + `data/licenses.json` | Keys stored as SHA-256 only, one-shot redeem, per-broadcast entitlement re-check, owner-only vault routes (`403`) |
| Local account passwords | `data/users.json` on disk | scrypt hashes, 16-byte per-account salt, `0600` file, atomic writes |
| Session tokens | Cookie `spectre_session` | Random 32-byte token, `HttpOnly` + `SameSite=Strict`, only SHA-256 stored server-side, in memory only |
| Cross-site requests from a browser visiting another page | Loopback port | `SameSite=Strict`, same-origin guard, JSON-only bodies, `Origin` check on WebSocket, no CORS headers |
| Brute force / runaway clients | Sign-in + API | Per-IP fixed-window rate limits, per-(account, IP) lockout (5/15 min), per-IP failure budget across all usernames (20/15 min), session cap 16 per account |
| Report file paths | `reports/` | PIN segment sanitized; resolved path asserted to stay inside the reports directory |

Out of scope by design: HTTPS termination (see §4), multi-process clustering
(sessions are in-memory), password recovery, email/2FA, and protection from other
processes running as the same OS user.

---

## 2. Accounts and password storage

- Local accounts live in `data/users.json` (`data/` is gitignored). The file is
  written atomically: temp file in the same directory with mode `0600`, then
  `fs.rename` over the target, serialized so concurrent registrations cannot
  interleave.
- Password hashing: **scrypt**, `N=32768 (2^15), r=8, p=1`, 16-byte random salt per
  account, 64-byte derived key, comparison with `timingSafeEqual`. Parameters are
  stored per user record so they can be raised later without breaking old hashes.
- Unknown usernames still pay a full scrypt derivation against a dummy salt, and
  the login route answers the same generic `invalid username or password` for both
  unknown user and wrong password — no username enumeration through timing or
  message, and rejected logins still consume the lockout budget keyed by normalized
  username.
- Validation:
  - Username: normalized to lowercase, `^[a-z0-9][a-z0-9._-]{2,23}$`.
  - Password: 10–200 characters, must not equal the username (length floor only;
    no composition rules).
  - Display name: 1–32 characters after trim, optional (falls back to username).
- First registered account is `owner`; later ones are `operator`. Hard cap:
  `MAX_USERS = 20` (`USER_LIMIT`, 403).
- **Later sign-ups need a license key in the default `license` access mode.**
  `SPECTRE_ACCESS` decides what happens after the first account (the owner) exists:
  - `license` (default): `POST /api/auth/register` requires a valid unused `licenseKey`
    from the owner's vault; without a key the route answers `403 LICENSE_REQUIRED`
    (and `LICENSE_UNKNOWN` / `LICENSE_REVOKED` / `LICENSE_REDEEMED` / `LICENSE_EXPIRED`
    for bad keys). `/api/auth/status` reports `signupsOpen: false`,
    `licenseRequired: true` and the dashboard shows the license-key field.
  - `closed`: every later registration answers `403 SIGNUPS_CLOSED` (this is what
    `createAuthRouter` does with no store, or when `SPECTRE_ACCESS=closed`).
  - `open` (`SPECTRE_ACCESS=open` or legacy `SPECTRE_SIGNUPS=open`): anyone may
    register up to the 20-account cap.
- Lockout: 5 failed sign-ins for a username arm a 15-minute lock (`429 LOCKED`);
  a successful sign-in clears the counter. Lockout state is in-memory and clears on
  restart.
- **Per-IP failure budget (v1.2.11).** The (account, IP) lock above stops guessing one
  handle; a second counter closes the username-rotation bypass: 20 failed sign-ins
  from one address across *any* usernames park that address for 15 minutes
  (`429 LOCKED`). Only failures spend the budget — a successful sign-in clears it —
  and a legitimate operator on another address is never affected by an attacker's
  failures.
- A corrupt `users.json` is renamed to `users.json.corrupt-<timestamp>` and the
  server boots with zero accounts rather than crashing; malformed user records are
  dropped with a warning. Garbage in the file cannot mint a session or crash boot.

## 3. Sessions and cookies

- Token: 32 random bytes, base64url (43 chars). Only `SHA-256(token)` is stored in
  the in-memory session map; the raw token is returned once in `Set-Cookie` and
  never logged.
- Lifetime: 7-day absolute TTL, 24-hour sliding idle window; expired sessions are
  dropped opportunistically on use and by a 10-minute sweep (`unref`'d).
- **Per-account session cap (v1.2.11).** An account holds at most `MAX_SESSIONS_PER_USER = 16`
  live sessions; minting a new one evicts the least-recently-seen session for that account,
  so a stolen password cannot pile up an unbounded session table or hide among hundreds of
  tokens. The newest session always stays valid.
- `POST /api/auth/logout` deletes the one session and clears the cookie.
  `POST /api/auth/password` verifies the current password, revokes **every** session
  for the account (`logoutAll`), then mints a fresh session for the calling browser.
- Sessions are memory-only: a server restart signs everyone out. That is intentional
  for a local tool — no session token ever touches disk.
- Cookie `spectre_session`: `HttpOnly; SameSite=Strict; Path=/; Max-Age=<remaining>`,
  plus `Secure` only when the request arrived over TLS (`req.secure` or
  `X-Forwarded-Proto: https`), so plain-HTTP localhost still works.

## 4. Transport and bind

- Default bind: `127.0.0.1:4242`. Changing `host` to a non-loopback address logs a
  warning in both the console and the event log telling the operator to put TLS in
  front.
- No TLS server is built into Node's `http` entrypoint; for remote access put a TLS
  reverse proxy or tunnel in front and serve over HTTPS. `Strict-Transport-Security:
  max-age=31536000; includeSubDomains` is sent whenever the request is seen as
  secure.
- **Domain deployment (`kahoothack.cv`).** The brand and metadata are aligned to
  `kahoothack.cv`, but the process still binds loopback by default. The supported
  public path is a Cloudflare tunnel (`deploy/online.ps1`): `cloudflared` makes an
  outbound connection only, Cloudflare terminates TLS, and the origin still listens on
  `127.0.0.1:4242` with no inbound port. Forward the original `Host` header and keep
  the auth gate on; same-origin checks accept the request's own `Host`, so
  `https://kahoothack.cv` passes the origin guard on both HTTP and `/ws` while any
  other origin is rejected. Sign-ups in `license` mode need an owner-minted key once
  the owner exists (above).
- **Rented Node host (Render blueprint, `render.yaml`).** The same process binds
  `0.0.0.0`, takes the port from `PORT`, and stores accounts on the mounted disk via
  `SPECTRE_DATA=/var/data`. The disk is load-bearing: without it a restart wipes
  `users.json` / `licenses.json` and re-opens first-run sign-up on a public URL.
  Behind the platform proxy, `X-Forwarded-Proto: https` still yields the `Secure`
  cookie and HSTS, and the forwarded `Host` keeps the same-origin checks working for
  the custom domain. The Docker recipe (`deploy/Dockerfile`, `deploy/docker-compose.yml`)
  is the alternative for other hosts.
- **Proxy trust is explicit.** `trust proxy` is off by default: `X-Forwarded-For`
  is never trusted for the client IP, and `X-Forwarded-Proto` is read only to decide
  the cookie `Secure` flag and HSTS. Set `SPECTRE_TRUST_PROXY=1` (or run on Render,
  where the `RENDER` env turns it on) only when exactly one TLS-terminating proxy
  fronts the process; with no proxy, a client could otherwise spoof
  `X-Forwarded-For` to dodge per-IP limits.

## 5. HTTP security headers (`server/security.js`)

Sent on every response:

- `Content-Security-Policy`:
  `default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; media-src 'none'; object-src 'none'; frame-src 'none'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; worker-src 'none'`
  - No inline `<script>` anywhere; all dashboard JS is same-origin ES modules.
    `script-src-attr 'none'` additionally refuses inline event handlers (`onclick=…`)
    even if markup ever regressed.
  - `style-src 'unsafe-inline'` is required because the controller writes inline
    widths/transforms for charts and the progress bar. Script injection is still
    blocked by `script-src 'self'`.
  - Over TLS the policy also carries `upgrade-insecure-requests`.
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY` and `frame-ancestors 'none'` (no clickjacking)
- `X-XSS-Protection: 0` (disables the legacy, buggy auditor in old engines; CSP is the real control)
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`
- `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`
- `Origin-Agent-Cluster: ?1` (keeps the console in its own agent cluster)
- `X-DNS-Prefetch-Control: off`
- `X-Permitted-Cross-Domain-Policies: none`
- `Strict-Transport-Security` over TLS (see §4)

`X-Powered-By` is disabled. No CORS headers are emitted — cross-origin browser
reads are not allowed.

## 6. CSRF and request-origin controls

- **SameSite=Strict** on the session cookie is the first CSRF layer.
- **Same-origin guard** (`requireSameOrigin`) on every mutating method
  (`POST/PUT/PATCH/DELETE`): if an `Origin` header is present it must match the
  request `Host` (or both sides must be loopback: `127.0.0.1`, `localhost`, `::1`);
  otherwise `403 cross-origin request rejected`. `Sec-Fetch-Site`, when present,
  must be `same-origin` or `none`. Requests with no `Origin` (curl, the CLI, the
  test suite) pass the origin check but still face the cookie auth gate.
- **JSON-only bodies** (`requireJsonBody`): a mutating request carrying a body must
  have `Content-Type: application/json`, else `415`. A plain HTML form cannot set
  that content type cross-origin without a CORS preflight, which the server never
  approves.
- **WebSocket `/ws`**: the handshake checks the session cookie (unless
  `--no-auth`) and closes with code `1008` (`authentication required`) when it is
  missing, expired, or invalid. In `license` mode a signed-in non-owner without an
  active entitlement is closed on handshake with `1008 license inactive`, and every
  open socket is re-checked before each broadcast (revoking a key cuts the live
  socket on the next frame). The `Origin` header, when present, must be same-host
  with the request or loopback (`isAllowedOrigin`, shared with the HTTP guard);
  anything else closes with `1008 cross-origin socket rejected`, and a malformed
  `Origin` closes with `1008 invalid origin`. Max payload is 64 KB; dead peers are
  reaped by a 30-second ping/pong heartbeat.

## 7. Rate limiting and brute-force bounds

| Limiter | Window | Max | Key | Response on exceed |
|---|---|---|---|---|
| Global (`/*`) | 1 min | 1500 | client IP | `429` — "too many requests — slow down" |
| Auth routes (`/api/auth/*`) | 15 min | 60 | client IP | `429` with `Retry-After` |
| Sign-in / register (`/api/auth/login`, `/api/auth/register`) | 5 min | 40 | client IP | `429` — "too many sign-in attempts — wait a few minutes" |
| Console API (`/api/*`) | 1 min | 600 | client IP | `429` with `Retry-After` |
| Per-username lockout | 15 min | 5 failures | normalized username + IP | `429 LOCKED` with seconds remaining |
| Per-IP failure budget | 15 min | 20 failures | client IP (all usernames) | `429 LOCKED` with seconds remaining |

The limiters are in-memory fixed windows, expose `RateLimit-Limit`,
`RateLimit-Remaining`, `RateLimit-Reset`, and sweep dead buckets above 4096 keys.
The per-IP failure budget is checked before the per-(account, IP) lockout and its
failure is recorded synchronously before the scrypt derivation is awaited, so a
parallel burst of guesses cannot race past the counter. A successful sign-in clears
the address's budget. The dedicated sign-in/register limiter (40 / 5 min) caps the
request rate before any password hashing happens.
Without `SPECTRE_TRUST_PROXY=1` / `RENDER`, `trust proxy` is off and a deployment
behind a local reverse proxy sees all clients as the proxy's loopback IP and shares
one bucket; with it on, the client IP is read from one proxy hop's
`X-Forwarded-For`.

## 8. Routing, input, and filesystem guards

- Every `/api/*` route except `GET /api/health` requires a valid session cookie (or
  `--no-auth`), answered with `401 { ok:false, error:"sign in required", code:"UNAUTHENTICATED" }`.
  In `license` mode (default), a signed-in non-owner whose entitlement is missing,
  revoked or expired keeps `/api/auth/*` (so the console can show why) but every other
  `/api/*` route answers `402 { ok:false, error:"license expired or revoked — renew to continue", code:"LICENSE_INACTIVE" }`.
  The owner role bypasses the gate. The same entitlement check runs on `/ws` (handshake
  close `1008 license inactive`, re-checked before every broadcast).
  Unknown `/api/*` paths answer a JSON `404`; non-API paths fall back to
  `dashboard/index.html` (SPA fallback) so no filesystem path is derived from the
  URL. Static serving is limited to `dashboard/`.
- Request bodies: `express.json({ limit: "256kb", strict: true })` — 256 KB cap,
  only objects/arrays accepted.
- Route handlers in `server/routes.js` validate their own fields; all responses are
  shaped `{ ok, data | error }` and never include password hashes, salts, or
  session tokens (the public user projection strips them). License records expose
  `id`, `prefix`, `plan`, `days`, `note`, status and timestamps — never `hash`.
  Owner-only admin routes (`/api/admin/licenses`, `/api/admin/licenses/revoke`) answer
  `403` to any non-owner.
- License keys are `SPECTRE-XXXXX-XXXXX-XXXXX` (32-symbol alphabet without `I/O/0/1`).
  `licenses.json` stores only `sha256(normalized key)` plus a display prefix; the
  plaintext is shown once in the `POST /api/admin/licenses` response. Redeem is
  one-shot with a pending reservation so two concurrent registrations cannot share a
  key; a failed registration releases it.
- Report path (`server/engine.js` `writeReport`): the PIN segment is sanitized to
  `[0-9A-Za-z_-]`, truncated to 24 chars, and the resolved directory is asserted
  equal to the configured reports directory before the file is written — a
  malicious PIN string cannot escape `reports/` via `../` or separators.
- `data/` is gitignored along with `reports/` and `config.json`.

## 9. Frontend hygiene

- Dashboard is vanilla ES modules served locally; no CDN, no external fonts, no
  analytics, no telemetry.
- All dynamic strings from state/API are written with `textContent` /
  `createTextNode`, never `innerHTML`; the only markup builders create fixed
  elements and classes.
- The session cookie is `HttpOnly`, so script cannot read it; the UI never stores
  tokens in `localStorage`/`sessionStorage`. `api()` sends
  `credentials: "same-origin"`; a `401` or a `1008` socket close returns the
  browser to the gate, and a `402` shows the license-expired notice in the console.
- On sign-out the gate password field is cleared and the socket is torn down; the
  gate returns to sign-in mode (not register mode) once any account exists.
- The signed-out **landing** (`#landing`) is static markup with no third-party
  assets; the auth card is embedded in its hero. Signed in, the console shell is
  four tabs (`play`, `bots`, `system`, and the owner-only `admin`) over the same panel
  ids the tests pin.
- The **disguise** (`dashboard/stealth.js` + `stealth.css`) builds its overlay with
  fixed DOM nodes and `textContent` from the snapshot; its colours live only in
  `stealth.css` under `#stealth` / `body.stealth-on`, so `styles.css` stays strictly
  grayscale (asserted by `tests/dashboard.test.js`). No new network requests,
  storage or cookies are added by it.

## 10. Verification performed

- `node --test tests/` — **343 pass, 0 fail (21 suites)** at v1.2.11, including
  `tests/hardening.test.js` (per-IP failed-login budget across rotating usernames,
  per-account session cap, and the hardened header set: CSP `script-src-attr 'none'`
  + `frame-src 'none'` + `manifest-src 'self'`, `X-XSS-Protection: 0`,
  `Origin-Agent-Cluster: ?1`, `X-DNS-Prefetch-Control: off`, HSTS and
  `upgrade-insecure-requests` only over TLS). Also 9 auth-store tests
  (`tests/auth.test.js`): owner assignment and secret-free public projection,
  username/password validation, duplicate registration, login verification with
  distinct session minting, five-failure lockout, profile-prefs persistence,
  password change revoking old sessions and old credentials, corrupt-file
  quarantine, and cookie serialization flags. Also 4 live-key tests
  (`tests/pinonly.test.js`: strict `choices[].correct` parsing, payload merge,
  quiz identity keys only, PIN-only engine run against the mock), 2 origin
  guard tests (`tests/security.test.js`: same-host domain + loopback accepted,
  cross-site/malformed/hostless rejected), sign-up gate tests
  (`tests/signups.test.js`: first account owner then `403 SIGNUPS_CLOSED`,
  `signups=open` keeps registration open), license tests (`tests/licenses.test.js`:
  key shape, hash-only storage, reservation/redeem/revoke, expiry, entitlement),
  and 2 host-environment tests (`tests/hostenv.test.js`: `PORT` fallback with
  `SPECTRE_PORT` precedence, `SPECTRE_DATA` honored for the data directory).
- HTTP end-to-end (curl, temp data dir, port 4411): fresh status `needsSetup:true`
  → register `201` owner → `/api/state` 200 with cookie / 401 without → bad login
  401 `INVALID_CREDENTIALS` → duplicate `409 USERNAME_TAKEN` → prefs persist →
  cross-origin `POST` 403 → `text/plain` body 415 → logout → 401. Security headers
  present (`CSP`, `X-Frame-Options`, `nosniff`, `Referrer-Policy`,
  `Permissions-Policy`); no HSTS over plain HTTP.
- Browser end-to-end over Chrome DevTools Protocol on a fresh server
  (register → console tabs → report → account edits → password change → sign-out →
  bad login → sign-in → disguise toggle → WS close 1008 without cookie): 46 checks
  pass with zero JavaScript exceptions and zero `console.error` calls; the only
  error-level log is the expected `401 /api/auth/login` line from the deliberate
  wrong-password check. Screenshots captured for landing, auth, console, live,
  auto-answer, reactions, vault and disguise.
- Paid-flow check (`scripts/paid-check.mjs`, 36 assertions): fresh instance shows owner bootstrap
  open; first account is owner without a key; vault lists/mints; sign-up without a
  key → `403 LICENSE_REQUIRED`, bogus key → `LICENSE_UNKNOWN`, redeemed key →
  `LICENSE_REDEEMED`; a licensed account reaches `/api/state` and opens `/ws`;
  revoke flips that account to `402 LICENSE_INACTIVE`, closes the open socket with
  `1008 license inactive`, and a fresh sign-in still cannot open `/ws`; lifetime
  key redeems with null expiry; unknown plan → `400`.
- Live-mode boot (`node server/index.js` without `--demo`): `/api/health` 200,
  `/api/state` gated, gate renders in register mode on a fresh data dir, and the
  served index carries the hashed assets + `spectre-stealth` meta; an anonymous
  `/ws` handshake closes `1008 authentication required`.

## 11. Operational notes and known limits

1. **No TLS built in.** Keep the default `127.0.0.1` bind, or terminate TLS in a
   reverse proxy and forward `X-Forwarded-Proto: https`. Only then does the cookie
   gain `Secure` and responses HSTS.
2. **In-memory sessions.** A restart signs everyone out and only works for a single
   server process.
3. **No recovery flow.** There is no email reset; the owner resets a forgotten
   password by stopping the server and deleting `data/users.json` (all accounts are
   removed). Lockouts and the per-IP failure budget are in memory and clear on restart;
   the per-IP auth limiter remains the network-level bound.
4. **Sign-ups are gated by the owner's key vault** (default `license` mode), so a
   reachable console — loopback or a public tunnel — accepts no new account without a
   key the owner minted. `SPECTRE_ACCESS=closed` refuses all later sign-ups, and
   `SPECTRE_ACCESS=open` re-opens registration up to 20 accounts; only use that on a
   console you trust. The first account is the owner; later ones are operators. On a
   shared machine, treat loopback as a trust boundary; run with `--no-auth`
   deliberately only where you accept that.
5. **`--no-auth` removes all gate checks** — every local request becomes the
   synthetic `local` owner. Never use it on a non-loopback host.
6. **Account file is not encrypted on disk.** It stores salted scrypt hashes, not
   plaintext; OS-level file permissions (`0600`) are the protection.
7. **Rate-limit buckets are per-IP in memory.** With `trust proxy` off, every client
   behind a proxy shares the loopback IP bucket; set `SPECTRE_TRUST_PROXY=1` only when
   exactly one TLS proxy fronts the process, or enforce limits at the proxy itself.
8. **License state is stored on disk, not in a payment system.** `licenses.json`
   holds hashes and expiry timestamps; entitlement is evaluated at request time, so
   there is no background expiry job and a revoked key cuts live sockets only at the
   next broadcast. Back up `licenses.json` with `users.json` — losing it invalidates
   every unused key. Sessions still reset on restart (see 2).
9. **Live Kahoot mock boundary.** The protocol layer was exercised against the mock
   suite and the demo controller; a real live Kahoot game was not run as part of
   this review.
