# SPECTRE — Architecture Contract (kahoothack.cv)

Local-first Kahoot control console. Node 20+ (tested on 26), ESM, deps: `express` + `ws` only.
Server binds `127.0.0.1:4242`. Dashboard is vanilla ES modules served from `dashboard/`.
`--demo` runs a fully simulated game so the UI can be used without a live PIN.

Product name: **SPECTRE**, published at **kahoothack.cv**. Wordmark: `SPECTRE` with a small `//`
glyph. Tagline: `every question, answered live.`

**PIN-only contract (v1.1.0).** Auto-answer needs only the game PIN. The live player question
payload (`question_ready` / `question_start` / `question`) carries `title`, `choices[{ answer,
correct }]`, `numberOfChoices`, and `gameBlockIndex`; `server/kahoot/livekey.js` extracts it and
`resolveKey` answers from the stream with `source: "live"`. A quiz UUID, REST lookup, or reveal
learning is an optional fallback beneath `live`, never a requirement.

**Paid-product contract (hosted v1.1.0).** The same build runs on a PC or off-PC (Render
blueprint `render.yaml`, or `deploy/Dockerfile` / `deploy/docker-compose.yml`). Access modes live
in `SPECTRE_ACCESS` (`license` default, `open`, `closed`). The first account is the owner; every
later account needs an unused key minted in the owner's vault (`server/licenses.js`,
`SPECTRE-XXXXX-XXXXX-XXXXX`, only a SHA-256 hash + prefix on disk). A signed-in non-owner whose
key is expired or revoked keeps the auth routes but every other `/api` route returns
`402 { ok:false, error, code:"LICENSE_INACTIVE" }` and `/ws` closes `1008 "license inactive"`.
The dashboard serves a marketing landing while signed out, a four-tab console when signed in,
and a one-press disguise (`dashboard/stealth.js` + `stealth.css`) that repaints the screen as
the real Kahoot player without touching the grayscale console CSS.

**Paid product (v1.1.0).** `SPECTRE_ACCESS=license` (default) makes sign-up after the owner
exists require an unused key minted in the owner's vault (`server/licenses.js`). The HTTP
console gate answers `402 LICENSE_INACTIVE` for non-owners whose key is revoked or expired, and
live `/ws` sockets for such accounts are closed `1008` both on handshake and on the next
broadcast. The dashboard opens on a product landing page, runs three console tabs (play / bots /
system), and ships a one-press disguise mode (`dashboard/stealth.js` + `stealth.css`) that renders
a genuine-looking Kahoot! player UI. Production deploy targets are `render.yaml` (Render
Blueprint) and `deploy/Dockerfile` + `deploy/docker-compose.yml`.

## Hard rules for every agent

- Write ONLY the files assigned to you. Never edit `package.json`, `ARCHITECTURE.md`, or another agent's files.
- ESM only (`import`/`export`), Node builtins with the `node:` prefix. No TypeScript, no new dependencies.
- Every file starts with a 2-line comment: what it is + which contract it implements.
- No TODOs, stubs, placeholders, or "left as an exercise". Complete, runnable code with error handling.
- JSDoc on every exported function/class. Intention-revealing names. No `data`/`tmp` variables.
- Library modules never call `console.log`; accept an injected `log(level, message, meta?)` when they need to report.
- Inject `fetchImpl`, `now`, `random` where it makes the module testable. Default to globals.
- Run `node --check <file>` on every file before reporting. If you own tests, run `node --test tests/<file>.test.js`.
- Do not invent Kahoot endpoints or fields. Use exactly the protocol below. Unknown fields stay optional.

## File tree

```
kahoot-spectre/
  package.json                  (owner: lead)
  ARCHITECTURE.md               (owner: lead, read-only)
  config.example.json           (owner: lead)
  run.bat                       (owner: lead)
  server/
    index.js                    (owner: lead — auth + license gate, trust proxy, security headers, WS auth)
    assets.js                   (v1.1.0 — index.html rendered no-store with `?v=<hash>` asset URLs + stealth meta)
    auth.js                     (v1.1.0 — AuthStore: scrypt accounts, sessions, lockout, license snapshot, data/users.json)
    auth-routes.js              (v1.1.0 — /api/auth/* router, LOCAL_USER for --no-auth, licenseKey on register)
    licenses.js                 (v1.1.0 — LicenseStore: mint/reserve/redeem/revoke keys, sha256 records, entitlement)
    state-sync.js               (v1.1.0 — optional GitHub Contents API mirror of users.json + licenses.json for ephemeral hosts)
    security.js                 (v1.1.0 — CSP headers, same-origin guard, JSON-body guard, rate limiter)
    engine.js                   (owner: lead — writeReport sanitizes the PIN segment)
    demo.js                     (owner: lead)
    state.js                    (agent 09)
    config.js                   (agent 10)
    routes.js                   (agent 11)
    kahoot/
      challenge.js              (agent 01)
      cometd.js                 (agent 02)
      session.js                (agent 03)
      oracle.js                 (agent 04)
      livekey.js                (v1.1.0 — live question payload: choices, correct flags, quiz identity)
      names.js                  (agent 05)
      keymap.js                 (agent 06)
      pool.js                   (agent 07)
      pins.js                   (agent 08)
  dashboard/
    index.html                  (landing + auth gate + four-tab console, vault card, disguise layer)
    styles.css                  (black-and-white tokens only, no external assets)
    stealth.css                 (disguise palette + Kahoot! player layout, loaded only for #stealth)
    stealth.js                  (stealth controller: enter/exit/toggle, capture-phase Escape)
    app.js                      (state rendering, WebSocket client, auth gate, tabs, vault, stealth boot)
  data/
    users.json                  (runtime, created on first sign-up, mode 0600, gitignored)
    licenses.json               (runtime, license ledger, sha256 hashes only, mode 0600, gitignored)
  deploy/
    Dockerfile                  (node:22-alpine, non-root `node` user, /var/data volume, healthcheck)
    docker-compose.yml          (local/self-host recipe; pass SPECTRE_TRUST_PROXY=1 only behind one proxy)
    RENDER.md                   (Render + GitHub upload walkthrough)
  render.yaml                   (Infrastructure-as-code Render Blueprint, 1 GB disk at /var/data)
  cli.js                        (agent 16 — sends session cookie; SPECTRE_USER / SPECTRE_PASS)
  tools/
    probe.js                    (agent 17)
    keydump.js                  (agent 17)
  docs/
    PROTOCOL.md                 (agent 18)
    MODULES.md                  (agent 18)
    SECURITY.md                 (v1.1.0 — security review)
  README.md                     (agent 19)
  tests/
    challenge.test.js           (agent 01)
    cometd.test.js              (agent 02)
    oracle.test.js              (agent 04)
    names.test.js               (agent 05)
    keymap.test.js              (agent 06)
    pool.test.js                (agent 07)
    pins.test.js                (agent 08)
    config.test.js              (agent 10)
    auth.test.js                (v1.1.0 — AuthStore, lockout, password change, corrupt file, cookies)
    signups.test.js             (v1.1.0 — access modes: license / open / closed, register key gating, owner bootstrap)
    licenses.test.js            (v1.1.0 paid — LicenseStore: mint, reserve, commit, release, redeem, revoke, expiry, entitlement)
    dashboard.test.js           (v1.1.0 - landing, four-tab console, vault ids, stealth palette isolation, grayscale CSS, hashed assets; v1.2.11 premium-motion contract)
    pinonly.test.js             (v1.1.0 — live key extraction + PIN-only engine against the mock)
    flood.autoanswer.test.js    (v1.1.0 — flood auto-answer toggle: API validation, live key path, demo perfect score)
    reactions.test.js           (v1.2.8 — ReactionDirector: budget math, token bucket, backoff, engine/demo wiring)
    integration.mock.test.js    (agent 20)
    helpers/mockKahoot.js       (agent 20)
```

## Verified protocol (December 2026)

### 1. Reserve a session

`GET https://kahoot.it/reserve/session/{pin}/?{Date.now()}`

- `404` + body `Not found` → PIN does not exist.
- `200` → JSON body `{ challenge: string, ... }`; response headers:
  - `x-kahoot-session-token`: base64 string
  - `x-kahoot-gameserver`: optional host

### 2. Solve the challenge → session id

Challenge text contains `offset = <arithmetic>;` and `this, '<message>'`.

```
offset  = evaluate(<arithmetic>)                       // safe arithmetic only
solution = for i, ch of message:
             String.fromCharCode(((ch.codePointAt(0) * i + offset) % 77) + 48)
sessionId = XOR( base64Decode(sessionToken).toString('latin1'), solution )  // cycle solution
```

The result is an ASCII session id (UUID-shaped). Validate it is printable ASCII, length 16..128.

### 3. CometD websocket

`wss://play.kahoot.it/cometd/{pin}/{sessionId}`

Bayeux frames are JSON arrays. Message ids are strings, incrementing.

Handshake:
```json
[{"id":"1","version":"1.0","minimumVersion":"0.9","channel":"/meta/handshake",
  "supportedConnectionTypes":["websocket"],"advice":{"timeout":60000,"interval":0}}]
```
Subscribe to `/service/controller`, `/service/player`, `/service/status`:
```json
[{"id":"2","channel":"/meta/subscribe","subscription":"/service/controller","clientId":"<cid>"}]
```
Start the connect loop (re-send after each `/meta/connect` reply):
```json
[{"id":"5","channel":"/meta/connect","clientId":"<cid>","connectionType":"websocket"}]
```
Publish:
```json
[{"id":"6","channel":"/service/controller","data":{ ...packet... },"clientId":"<cid>"}]
```
Service messages arrive as `{channel:"/service/controller", data:{...packet...}}`; `data` may be an object or a JSON string. Ignore `/meta/*` messages except connect replies and handshake.

### 4. Login packet (publish to `/service/controller`)

```json
{
  "type": "login",
  "gameid": 1234567,
  "name": "player name",
  "host": "kahoot.it",
  "content": "{\"device\":{\"userAgent\":\"<UA>\",\"screen\":{\"width\":1920,\"height\":1080}}}"
}
```
No `id` field on login. `content` is a JSON string.

On receiving a `loginResponse` message, publish the namerator acknowledgement:
```json
{"id":16,"type":"message","gameid":1234567,"host":"kahoot.it",
 "content":"{\"usingNamerator\":false}"}
```

### 5. Answer packet (publish to `/service/controller`)

```json
{
  "id": 45,
  "type": "message",
  "gameid": 1234567,
  "host": "kahoot.it",
  "content": "{\"type\":\"quiz\",\"choice\":0,\"questionIndex\":3}"
}
```
`choice` is the 0-based answer index. `questionIndex` is the **game block index** from `question_start` (not the quiz array index). Always send within the question window.

### 6. Server packets (`data.type`)

- `game_start` — content: `{ gameBlockCount, extensiveMode, kahootLangIsRTL, upcomingGameBlockData }`
- `question_ready` — content: `{ gameBlockIndex, totalGameBlockCount, timeAvailable, numberOfChoices, questionIndex, title?, type?, choices?: [{ answer, correct }] }`
- `question_start` — content: `{ gameBlockIndex, totalGameBlockCount, timeRemaining, timeAvailable, numberOfChoices }` (may also include `questionIndex`, `title`, `choices`)
- `question` — content may include `{ questionIndex, gameBlockIndex, getReadyTimeRemaining }`; the live payload also carries `title`, `type`, `choices: [{ answer, correct }]`, `totalGameBlockCount`, `timeAvailable`, `timeRemaining`
- `question_end` — content: `{ rank, totalScore, isCorrect, correctChoices }` (a reveal-ranking packet may also carry `quizId`, `quizTitle`)
- `game_over` — content: `{ rank, quizTitle, quizId, correctCount, incorrectCount, totalScore }`
- `loginResponse` — store raw; may contain player identity fields
- `status` — content/status may be `"ACTIVE"` once the player is in the lobby

`correctChoices` is an array of 0-based indices. `isCorrect` is boolean. **The live question
payload's `choices[i].correct` is the primary answer key** (see `livekey.js` below): the
controller bundle copies `choices`, `title`, `numberOfChoices`, `gameBlockIndex`,
`totalGameBlockCount`, `timeAvailable`, `timeRemaining` verbatim from the player packet and
scores picks from `choices[i].correct`. Packets may arrive in any order (`question_ready` →
`question_start` → `question`); the engine absorbs whichever carries the payload and holds the
block when `question_start` lands first with no key.

### 7. Answer-key oracle (optional public REST pre-load)

- Quiz by UUID: `GET https://play.kahoot.it/rest/kahoots/{uuid}`
  → `{ uuid, title, questions: [{ type, question, time, choices: [{ answer, correct }] }] }`
- Search: `GET https://create.kahoot.it/rest/kahoots?query={q}&limit={n}`
  → `{ entities: [{ card: { uuid, title, description, cover } }] }`
- PIN → quiz: `GET https://kahoot.it/rest/challenges/pin/{pin}` (shape undocumented; deep-scan the JSON for a UUID string and title-like keys; return null on 400/404)

Only `choices[].correct === true` marks a correct choice. Survey questions have no correct choice.
This path is a pre-game head start / fallback — it never overrides a live key.

### 8. User agent

Use a current desktop Chrome UA; rotate a small pool per session:
`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36`

## State shape (owned by `server/state.js`)

```js
{
  app: { version: "1.1.0", startedAt: 0, uptimeSec: 0, demo: false },
  target: { pin: null, quizId: null, quizTitle: null, questionCount: 0, status: "idle" },
  main: { connected: false, name: "", playerId: null, score: 0, rank: null, streak: 0,
          lastChoice: null, lastCorrect: null, correctCount: 0, wrongCount: 0 },
  question: { blockIndex: null, questionIndex: null, number: 0, total: 0, text: "",
              choices: [], correct: [], startedAt: null, endsAt: null,
              timeAvailable: 0, status: "idle", source: "none" },
  bots: [ { id, name, status, score, rank, lastChoice, lastCorrect, latencyMs, joinedAt } ],
  modules: { autoAnswer: true, flooder: false, swarm: true, humanizer: true,
             adaptiveKey: true, autoRejoin: true, blindGuess: false },
  oracle: { loaded: false, quizId: null, title: "", questionCount: 0,
            source: "none", questions: [] },   // source: none | live | api | swarm | learned
  stats: { botsAlive: 0, botsTotal: 0, answersSent: 0, correct: 0, wrong: 0,
           accuracy: 0, avgLatency: 0, questionsSeen: 0 },
  recon: { running: false, scanned: 0, found: [], startedAt: null },
  settings: { delayMinMs: 350, delayMaxMs: 1200, accuracy: 100, joinDelayMs: 120,
              nameStyle: "ghost", maxBots: 100 },
  log: [ { ts, level, msg } ]   // newest last, capped at 400
}
```

`status` values: `idle | resolving | lobby | live | ended | error`.
Bot status: `joining | lobby | live | dead | stopped`.

## Module interfaces

### `server/kahoot/challenge.js` (agent 01)

```js
export class KahootError extends Error { code; status; meta; }
export function evaluateOffset(expression): number            // safe arithmetic only
export function decodeChallengeMessage(message, offset): string
export function solveChallenge(sessionTokenB64, challengeText): string
export async function reserveSession(pin, opts?): Promise<{
  pin: string, token: string, challenge: string, gameserver: string|null, status: number
}>                                                            // throws KahootError('PIN_NOT_FOUND'|'RESERVE_FAILED'|'CHALLENGE_INVALID')
export async function validatePin(pin, opts?): Promise<{ valid: boolean, status: number }>
```
`opts`: `{ fetchImpl, timeoutMs, userAgent, reserveBase }`.

### `server/kahoot/cometd.js` (agent 02)

```js
export class CometD extends EventEmitter {
  constructor(url, { timeoutMs = 12000, WebSocketImpl = WebSocket, now = Date.now } = {})
  async connect(): Promise<{ clientId: string }>
  async subscribe(channel): Promise<void>
  async publish(channel, data): Promise<void>
  close(): void
  get connected(): boolean
  // events: "open", "close" ({code, reason}), "error" (Error), "message" ({channel, data})
}
```
Handshake → subscribe → connect loop. Pending request map with timeouts, reject on close. Ignore malformed frames. Never throw from the message handler.

### `server/kahoot/session.js` (agent 03)

```js
export class KahootSession extends EventEmitter {
  constructor({ pin, name, userAgent, fetchImpl, WebSocketImpl, log } = {})
  async join(): Promise<{ sessionId, gameserver }>
  async answer(choice, blockIndex): Promise<void>
  close(): void
  get connected(): boolean
  get pin(): string
  get name(): string
  // events: "lobby" (raw status), "login" (raw loginResponse), "gameStart" (content),
  //         "questionReady" (content), "questionStart" (content), "questionRaw" (content),
  //         "questionEnd" (content), "gameOver" (content), "close", "error"
}
```
On `loginResponse`: publish the id-16 namerator acknowledgement once, then emit `login`. On status `ACTIVE`, emit `lobby`. All server packets dispatch by `data.type`.

### `server/kahoot/oracle.js` (agent 04)

```js
export function normalizeQuiz(raw): {
  quizId, title, questionCount, questions: [
    { index, type, text, time, choices: [{ index, text, correct }], correct: [indices] }
  ]
}
export async function fetchQuiz(quizId, { fetchImpl, timeoutMs } = {}): Promise<normalized>
export async function searchQuizzes(query, { limit = 8, fetchImpl } = {}):
  Promise<[{ uuid, title, description, cover }]>
export async function resolvePin(pin, { fetchImpl } = {}): Promise<{ quizId, title } | null>
```
Throw `Error` with `.code = "QUIZ_NOT_FOUND"` on 404.

### `server/kahoot/livekey.js` (v1.1.0 — PIN-only key extraction)

```js
export function choiceTextOf(choice): string                  // answer | text | label | title
export function isCorrectChoice(choice): boolean              // strict: true | 1 | "true" | isCorrect===true
export function normalizeQuestionText(text): string
export function extractLiveQuestion(raw): {
  blockIndex, questionIndex, title, description, type,
  choices: [{ index, text, correct }], correct: [indices], numberOfChoices,
  timeAvailable, timeRemaining, totalGameBlockCount, pointsMultiplier, quizId, quizTitle
} | null
export function mergeLiveQuestion(existing, incoming): merged  // incoming wins, prior choices/correct unioned
export function extractQuizIdentity(root): { quizId?, quizTitle? } | null
```

`extractLiveQuestion` unwraps a `payload` wrapper, reads `choices` or `answers`, coerces
non-negative integer indices. `extractQuizIdentity` scans depth-first (max depth 6) and only
trusts keys named `quizId` / `kahootId` / `quizuuid` (exact UUID shape) and `quizTitle` /
`kahootTitle` — unrelated UUIDs (`organisationId`, `hostId`, `themeId`) are ignored.

### `server/kahoot/names.js` (agent 05)

```js
export const STYLES = ["ghost", "agent", "meme", "clean", "unicode"];
export function generateName({ style = "ghost", maxLen = 15, random = Math.random } = {}): string
export function generateNames(count, { style, maxLen, random } = {}): string[]  // unique
```
Hard cap 15 visible chars. Unicode style uses zero-width joiner accents but never breaks the 15-char cap. No slurs.

### `server/kahoot/keymap.js` (agent 06)

```js
export class KeyMap {
  constructor(quiz = null)                      // normalized quiz or null
  get quiz(): object|null
  get learned(): Map<number, number[]>          // blockIndex -> correct indices
  resolve({ questionIndex = null, blockIndex = null, questionText = "", numberOfChoices = 4 }):
    { correct: number[], text: string, choices: [], source: "learned"|"index"|"text"|"none", confidence: number }
  learn({ blockIndex, questionIndex = null, correctChoices = [] }): { changed: boolean, calibrated: boolean }
  get offset(): number                          // blockIndex - questionIndex calibration, default 0
}
```
Resolution order inside KeyMap: learned[blockIndex] → quiz question at `questionIndex` → quiz question at `blockIndex - offset` → fuzzy text match (normalized, first 48 chars). `learn` stores by blockIndex and calibrates offset when both indices exist. The engine wraps it in `resolveKey({ live, ... })`, which checks the live payload's `correct[]` first (source `"live"`, confidence 1) and only then falls through to `KeyMap.resolve`; live choice texts override display choices when present.

### `server/kahoot/pool.js` (agent 07)

```js
export class BotPool extends EventEmitter {
  constructor({ createSession, log, random = Math.random, now = Date.now } = {})
  async spawn({ count, pin, names = null, namePrefix = "ghost", joinDelayMs = 120,
                jitterMs = 80, concurrency = 6, style = "ghost" }): Promise<records[]>
  stop(ids = null): void                        // null = all
  get bots(): records[]                         // live array
  get size(): number
  // record: { id, name, status, session, score, rank, lastChoice, lastCorrect, latencyMs, joinedAt, error }
  // events: "bot" (record), "error" ({ id, error }), "empty"
}
```
Join failures mark the record `dead` and emit `error`; never reject the whole spawn. Stagger joins with jitter, cap concurrency. `stop` closes sessions and marks `stopped`.

### `server/kahoot/pins.js` (agent 08)

```js
export async function probePin(pin, { fetchImpl, timeoutMs } = {}): Promise<{ pin, exists, status }>
export async function scanPins({ start, end, concurrency = 8, delayMs = 60,
                                 signal, onFound, fetchImpl } = {}):
  Promise<{ scanned, found: [{ pin, status }], errors }>
```
PINs are 6–8 digits. `exists` = reserve status 200. Respect `signal.aborted`, rate-limit with `delayMs`, never throw on a single failure.

### `server/state.js` (agent 09)

```js
export class SpectreStore extends EventEmitter {
  constructor({ version = "1.1.0" } = {})
  get(): snapshot                               // structuredClone, safe to serialize
  patch(partial): void                          // deep-merge object, emit "state"
  set(path, value): void                        // dot path, emit "state"
  update(mutator): void                         // mutate a draft, emit "state"
  log(level, msg, meta = null): void            // levels: info|ok|warn|err|debug; capped 400; emit "log"
  onState(listener): () => void
  onLog(listener): () => void
}
```
`log` entries: `{ ts: Date.now(), level, msg }` (meta is appended to msg when present). Keep `app.uptimeSec` fresh on `get()`.

### `server/config.js` (agent 10)

```js
export const DEFAULT_CONFIG = { port: 4242, host: "127.0.0.1", userAgent: "...", settings: {...} }
export function loadConfig({ dir = process.cwd(), env = process.env } = {}): config
export function saveConfig(config, { dir = process.cwd() } = {}): void
export function mergeConfig(base, patch): config
```
Reads `config.json` if present, merges over defaults, env `SPECTRE_PORT` / `SPECTRE_HOST` override. Never throws on malformed JSON; returns defaults and a `warnings` array.

### `server/routes.js` (agent 11)

```js
export function createRouter({ store, engine, config }): import("express").Router
```
Routes exactly as the HTTP API section. Every handler: validate body, `try/catch`, respond `{ ok: true, data }` or `{ ok: false, error }` with a 4xx/5xx status. No handler may crash the process.

## HTTP API (contract for routes + dashboard + cli)

v1.1.0 auth gate (see `docs/SECURITY.md`): every `/api/*` route except `/api/health`
requires the `spectre_session` cookie (or `--no-auth`); missing/invalid sessions get
`401 { ok:false, error:"sign in required", code:"UNAUTHENTICATED" }`. Mutating
requests require an `Origin` matching the host (same-origin guard), and a body must
be `application/json` (else 415). Per-IP rate limits: auth routes 60 / 15 min, sign-in
and register 40 / 5 min, console API 600 / min, global 1500 / min; plus lockout
5 failures / 15 min per (account, IP), a per-IP failure budget of 20 failures across
all usernames / 15 min, and a cap of 16 live sessions per account (v1.2.11). When
`SPECTRE_TRUST_PROXY=1` (or `RENDER` is set)
Express `trust proxy` is `1` so `req.ip`, the limiters, and the `Secure` cookie read
the real client behind one proxy hop.

**Paid gate (`SPECTRE_ACCESS=license`, the default).** A signed-in non-owner whose
account license snapshot is missing, revoked, or past `expiresAt` keeps `/api/auth/*`
(so the console can show why) but every other `/api/*` route answers
`402 { ok:false, error:"<message>", code:"LICENSE_INACTIVE" }`. The owner role bypasses
the gate. `SPECTRE_ACCESS=open` allows anyone to register up to the 20-account cap;
`closed` allows nobody after the owner exists. `SPECTRE_ACCESS` is read at boot
(`license` unless set to `open` or `closed`; `SPECTRE_SIGNUPS=open` remains an alias
for `open`).

Auth routes (`server/auth-routes.js`):

- `GET  /api/auth/status` → `{ authenticated, authDisabled, needsSetup, signupsOpen, licenseRequired, user|null }`
- `POST /api/auth/register` `{ username, password, displayName?, licenseKey? }` → `201 { user }` + cookie; in license mode `licenseKey` is required once the owner exists (`403` `LICENSE_REQUIRED`, `LICENSE_UNKNOWN`, `LICENSE_REVOKED`, `LICENSE_REDEEMED`, `LICENSE_EXPIRED`; `409 LICENSE_PENDING` when the key is mid-redemption; `403 SIGNUPS_CLOSED` when the store is absent and registration is closed)
- `POST /api/auth/login` `{ username, password }` → `{ user }` + cookie
- `POST /api/auth/logout` → `{ signedOut: true }` + cleared cookie
- `GET  /api/auth/me` → `{ user }`
- `POST /api/auth/prefs` `{ displayName?, tutorialSeen? }` → `{ user }`
- `POST /api/auth/password` `{ currentPassword, newPassword }` → `{ user }` + fresh cookie (all other sessions revoked)

Owner license vault (`server/routes.js`, `requireOwner`; `403` to non-owners):

- `GET  /api/admin/licenses` → `{ licenses, stats, plans, access }` — public records only (`id, prefix, plan, days, note, createdAt, redeemedBy, redeemedByName, redeemedAt, expiresAt, revokedAt, status`; never the hash or full key)
- `POST /api/admin/licenses` `{ count? (1–100), plan? ("day"|"week"|"month"|"lifetime"), days?, note? }` → `{ keys, records }` — plaintext `SPECTRE-XXXXX-XXXXX-XXXXX` keys appear in this response only
- `POST /api/admin/licenses/revoke` `{ id? | prefix? }` → `{ license }` — also flips the account license snapshot to revoked when the key was redeemed
- `POST /api/admin/users/create` `{ username, password, displayName?, plan?, days?, role? }` → `201 { user }` — owner-provisioned account that already has access: `plan` defaults to `lifetime` (validated against `LICENSE_PLANS`), `days` (1–3650) overrides a dated plan's length, `role` is `operator` (default) or `owner`, password floor is the admin one (6). The plan snapshot `{ plan, days, expiresAt, keyPrefix: "admin-create", revoked: false }` is stored on the account at creation, so the holder signs in and is entitled immediately; no session is minted for the caller. Errors: `400` invalid input, `409 USERNAME_TAKEN`, `403 USER_LIMIT` (20-account cap), `503 STORE_DEGRADED`.

Owner account & announcement routes (same `requireOwner` guard; full list at the top of `server/routes.js`): `GET /api/admin/users` → `{ users, stats }`, `POST /api/admin/users/{ban,unban,kick,delete,role,password,license,revoke-license}`, `GET|POST /api/admin/announcements`, `POST /api/admin/announcements/clear`, `DELETE /api/admin/announcements/:id`, `GET /api/announcements` (any signed-in user), `GET /api/admin/orders`, `GET /api/admin/pay-health`.

Owner accounts console (`server/routes.js`, `requireOwner`; `403` to non-owners — v1.2.5, create route v1.2.9):

- `GET  /api/admin/users` → `{ users, stats }` — public accounts with an `online` flag; `stats = { total, owners, banned, online, activeLicenses }`
- `POST /api/admin/users/create` `{ username, password, displayName?, plan?, days?, role? }` → `201 { user }` — provisions a login that already holds an active license snapshot (`plan` defaults to `"lifetime"`, `role` defaults to `"operator"`, `days` 1–3650 overrides a dated plan, lifetime ignores `days`). The snapshot is `{ plan, days, expiresAt, keyPrefix: "admin-create", revoked: false }`, so `LicenseStore.entitlement(user).active === true` the moment the account exists. No session is minted: the owner hands the credentials over and the holder signs in normally. Password floor is the admin floor (6 chars); the 20-account cap applies; duplicate handle → `409`, unknown plan/role or bad input → `400`.
- `POST /api/admin/users/ban` `{ id, reason? }` → `{ user, kicked }` — sets `banned`, drops sessions, cuts sockets (`banned by owner`); owners cannot be banned
- `POST /api/admin/users/unban` `{ id }` → `{ user }`
- `POST /api/admin/users/kick` `{ id }` → `{ kicked }` — cuts live sockets only
- `POST /api/admin/users/role` `{ id, role }` → `{ user }` — `owner` | `operator`; the last owner cannot be demoted
- `POST /api/admin/users/password` `{ id, password }` → `{ user, kicked }` — admin floor 6, revokes sessions
- `POST /api/admin/users/license` `{ id, plan, days? }` → `{ user }` — grant/replace the snapshot (`keyPrefix: "admin-grant"`)
- `POST /api/admin/users/revoke-license` `{ id }` → `{ user, kicked }` — flips `revoked: true` and cuts sockets
- `POST /api/admin/users/delete` `{ id }` → `{ deleted, kicked }` — frees the handle; self-delete refused

Console routes:

- `GET  /api/state` → snapshot
- `GET  /api/health` → `{ ok, version, uptimeSec, demo }`
- `POST /api/target` `{ pin, quizId? }` → `{ target }`
- `POST /api/main/join` `{ name }` → `{ main }`
- `POST /api/main/answer` `{ choice }` → `{ sent: true }`
- `POST /api/modules` `{ name, enabled }` → `{ modules }`
- `POST /api/bots/spawn` `{ count, nameMode?, nameStyle?, namePrefix?, names?, autoAnswer?, reactionSpam?, joinDelayMs?, accuracy?, delayMinMs?, delayMaxMs?, mode? }` → `{ bots }`
- `POST /api/bots/stop` `{ ids? }` → `{ stopped }`
- `POST /api/flood/start` `{ count, nameMode?, nameStyle?, namePrefix?, names?, autoAnswer?, reactionSpam? }` → `{ bots }`
- `POST /api/flood/stop` → `{ stopped }`
- `POST /api/oracle/load` `{ quizId }` → `{ oracle }`
- `POST /api/oracle/resolve` `{ pin }` → `{ quizId, title }`
- `GET  /api/oracle/search?q=` → `{ results }`
- `POST /api/recon/scan` `{ start, end, concurrency? }` → `{ recon }`
- `POST /api/recon/stop` → `{ recon }`
- `POST /api/report` → `{ path }`
- `POST /api/settings` `{ settings }` → `{ settings }`
- `POST /api/reset` → `{ state }`

WS `/ws`: handshake checks the `spectre_session` cookie (unless `--no-auth`) and
closes with code `1008` when missing/invalid, and also closes `1008` with reason
`license inactive` when the account is a non-owner with an inactive license in
`license` mode. The same entitlement is re-read before every broadcast, so a live
socket is cut on the next state push after its key is revoked or expires. Non-loopback
`Origin` also closes `1008`. On connect send `{ type: "state", data: snapshot }`; on state change send
the same (throttled ≤ 12/s); log entries `{ type: "log", data: entry }`; recon
progress `{ type: "recon", data: { scanned, found } }`.

## Auth contract (v1.1.0)

```js
// server/auth.js
export class AuthError extends Error { constructor(status, message, code) }
export class AuthStore {
  constructor({ dir, filename = "users.json", log })
  get file(); hasUsers(); get userCount()
  async load()
  publicUser(user); findById(id)
  async register({ username, password, displayName?, license?, referralCode? }) // → { user, session }
  async adminCreate({ username, password, displayName?, role?, license? })    // → public user, no session (owner-provisioned; password floor 6)
  async login({ username, password, ip?, userAgent? }) // → { user, session }
  createSession(userId, { ip?, userAgent? })            // → { token, expiresAt }
  authenticate(token)                                   // → public user | null
  logout(token); logoutAll(userId)
  async updateProfile(userId, { displayName?, tutorialSeen? })
  async changePassword(userId, { currentPassword, newPassword })
  pruneSessions()
}
// server/security.js
export function securityHeaders({ secure? })
export function requireSameOrigin({ allowMissing? })
export function requireJsonBody()
export function createRateLimiter({ windowMs?, max?, name?, message? })
export function isSecureRequest(req); export function clientIp(req)
```

Storage: `data/users.json` (`{ version: 1, users: [...] }`), scrypt `N=32768 r=8 p=1`,
16-byte salt, 64-byte key, atomic temp-file + rename with mode `0600`. Sessions live
in memory only (7-day TTL, 24-hour idle window, max 16 per account — oldest-seen
evicted on overflow). `MAX_USERS = 20`; first account is `owner`. Lockout: 5 failures
→ 15 minutes per (account, IP), plus a 20-failure / 15-minute per-IP budget across all
usernames (v1.2.11), checked before the per-account lock and recorded synchronously
before the scrypt await.

## License contract (v1.1.0 paid)

```js
// server/licenses.js
export class LicenseError extends Error { constructor(status, message, code) }
export const KEY_PREFIX = "SPECTRE";
export const LICENSE_PLANS = { day: { label: "24 hours", days: 1 }, week: { label: "7 days", days: 7 }, month: { label: "30 days", days: 30 }, lifetime: { label: "lifetime", days: null } }
export function normalizeKey(value); export function hashKey(value)
export class LicenseStore {
  constructor({ dir, filename = "licenses.json", log })
  async load()                                      // corrupt file logs and starts empty, never fatal
  hasAny(); hasUnused()
  list(); stats()                                   // public records (no hash), newest first; counts { total, unused, active, expired, revoked }
  async create({ count = 1, plan = "month", days?, note? }) // → { keys, records }; plaintext keys returned once, hash persisted
  validate(key)                                     // → { ok: true, record } | { ok: false, reason: "unknown"|"revoked"|"redeemed"|"expired" }
  async redeem(key, { userId, username })           // one-shot redeem → { plan, days, expiresAt, keyPrefix }
  reserve(key)                                      // claim an unused key for an in-flight sign-up → { hash, keyPrefix, plan, days }
  async commitReservation(reservation, { userId, username }) // finalize sign-up → entitlement snapshot
  releaseReservation(reservation)                   // rollback: key becomes usable again
  async revoke({ id?, prefix? })                    // → public record (idempotent; 404 LICENSE_NOT_FOUND)
  static entitlement(user)                          // → { active, plan, expiresAt } from user.license snapshot
}
```

Key format: `SPECTRE-XXXXX-XXXXX-XXXXX` (15 symbols from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`
— no `I`, `O`, `0`, `1`). `create()` accepts `plan` from `day|week|month|lifetime` and an
optional custom `days` (integer 1..3650 or `null`) and a `note` (trimmed, max 80 chars);
unknown plan → `INVALID_PLAN`, bad days → `INVALID_DAYS` (both `LicenseError` 400). Storage:
`data/licenses.json` (`{ version: 1, licenses: [...] }`, mode `0600`, atomic temp + rename),
each record holds `id` (uuid), `hash = sha256(normalized key)`, `prefix` (first group,
display only), `plan`, `days`, `note`, `createdAt`, `redeemedBy`, `redeemedByName`,
`redeemedAt`, `expiresAt` (`null` for lifetime / until redeemed), `revokedAt`. The public
record adds a derived `status` (`unused | active | expired | revoked`) and never emits
`hash`. `reserve()` throws `LICENSE_PENDING` (409) if the same hash is already in flight,
and `LICENSE_UNKNOWN | LICENSE_REVOKED | LICENSE_REDEEMED | LICENSE_EXPIRED` (403)
otherwise; `redeem()` throws the same 403 set.

On register, `server/auth-routes.js` reserves the key, creates the account, commits the
reservation, and stores the entitlement snapshot on the user via
`auth.setLicense(userId, { plan, days, expiresAt, keyPrefix })`; `publicUser` exposes
`user.license`. `server/routes.js` revoke also flips the account snapshot to
`revoked: true` when the key was redeemed. `LicenseStore.entitlement(user)` is evaluated at
request time (no expiry timer): missing/revoked/expired snapshots are inactive, and the
owner role is never gated. `access` (`license | open | closed`) is decided at boot in
`server/index.js`; the store is only loaded in `license` mode.

## Engine contract (owner: lead — routes/dashboard code against this)

```js
export class SpectreEngine {
  constructor({ store, config })
  async setTarget({ pin, quizId = null })
  async loadQuiz(quizId)
  async searchQuiz(query)
  async joinMain({ name })
  async answerMain(choice)
  async spawnBots(opts)                // opts: count, nameMode, nameStyle, namePrefix, names, autoAnswer, reactionSpam, mode, accuracy, delays
  async stopBots(ids = null)
  async startFlood({ count, nameMode, nameStyle, namePrefix, names, autoAnswer, reactionSpam })
  async stopFlood()
  async scanPins({ start, end, concurrency })
  stopScan()
  async writeReport()
  async reset()
  async startDemo()
  stopDemo()
  get mainSession()
  get pool()
  // v1.1.0 PIN-only key path
  absorbLive(content)                  // extract + merge into livePending/liveByBlock/liveByQuestion, recordLiveKey
  liveSnapshot(blockIndex, questionIndex)
  resolveKey({ live, blockIndex, questionIndex, numberOfChoices, questionText })
  recordLiveKey(live)                  // fills store.oracle from the live stream (source "live"; never overwrites an "api" oracle)
  captureQuizIdentity(content)         // target.quizId / quizTitle from quiz-named keys only
  applyLivePreview(live)               // mirror live text/choices/correct onto question card while ready/idle/active
  maybeAnswerMainFromLive()            // late-key path for pendingMain
  wakePendingAnswerers()               // key landed (quiz/replay/ghost feed): wake main + pending bots
}
```

Flood auto-answer: `startFlood({ autoAnswer: true })` spawns the flood bots with
`record.autoAnswer = true`, `record.mode = "key"` and `record.accuracy = 100`
regardless of the global accuracy or the random-flood default. Those records
are gated in `onBotQuestion` / `maybeAnswerBotFromLive` / `waitingForKey` by
`record.autoAnswer`, so they wait for the key when it trails `question_start`
(`record.pendingBlock`, deadline from `timeRemaining` with the `timeAvailable`
fallback for the `0` placeholder), always send the correct choice, and use the
fast answer path (40–160 ms, no humanizer cap) so each correct answer takes the
top speed band.

Correct flags are reveal-only on the live wire, so a waiting bot cannot rely on
a `questionRaw` packet to carry the key: `onBotQuestion` starts
`discoverQuizForLive` itself and `attachBot` mirrors the main ready-phase lookup,
so a flood with no main player joined still finds the quiz. Every key arrival
(`adoptQuiz`, replay hydration, ghost feed learn) calls `wakePendingAnswerers()`
= `maybeAnswerMainFromQuiz()` + `maybeAnswerPendingBots()`, which runs each
pending bot through `maybeAnswerBotFromLive`. Bots also capture `gameApi` /
`gameStart` identity like the main session so the ghost-answer feed works
without a main player.

State exposes `autoAnswer` on each bot; demo simulation bots with
`autoAnswer` pick a correct choice on every question and score 920–1000.
`startFlood` without the flag keeps the random blind-guess path.

Key wake (v1.2.10): the live player channel carries correct flags only on
reveal, so a bot that armed `record.pendingBlock` at `question_start` is woken
by `wakePendingAnswerers()` (`maybeAnswerMainFromQuiz()` + `maybeAnswerPendingBots()`)
from every key-arrival path — `adoptQuiz`, `adoptQuizById` replay hydration,
`absorbGameAnswers` ghost-feed learning, `loadQuiz`, and `discoverQuizForLive`.
Bot sessions mirror the main path's discovery: `attachBot` triggers
`discoverQuizForLive` on `questionReady`, wires `gameApi` into `onMainGameApi`
(ghost-answer feed without a main session), captures quiz identity on
`gameStart`, and `onBotQuestion` triggers the active-phase lookup while
waiting. `onBotQuestion` also treats a `timeRemaining: 0` placeholder as
`timeAvailable`, matching `onMainQuestion`. Covered by
`tests/flood.autoanswer.test.js` (quiz lands mid-block, bots-only discovery).

Reaction spam: `startFlood({ reactionSpam: true })` (or `spawnBots`) sets
`record.reactionSpam = true` and hands the record to `engine.reactionDirector`
(`server/reactions.js`), one budget-aware scheduler for the whole fleet. Kahoot's
controller bundle throttles reactions per player with a cooldown of
`N / (maxPlayerRate / 2)` = `N / 12.5 s` and punishes sustained excess for
`10 s + 5 s × (min(spamCount, 3) - 1)`; adding bots does not raise the budget,
because every extra bot also raises `N`. The director therefore keeps one shared
40 ms timer (`unref`'d) and paces a single stream: `estimatePlayerCount` takes
`max(bots + max(6, bots) + main, ceil(observedRank × 1.08))` (rank comes from
`noteRank` on question reveals and game over), `perBotCooldownMs` applies the
bundle's fair-share cooldown with a 1.15 safety margin, and `fleetRatePerSec`
caps the aggregate at `12.5 / 1.15` per second. A token bucket sized to one
second of that rate bursts immediately when spam bots attach, then holds each
bot to its own jittered cooldown (0.95–1.10×, assigned once). The
least-recently-reacted eligible bot reacts next (round-robin fairness),
`pickReactionType` excludes the previous emoji and weights a 3-type trend set
that rotates every 14 s (4× weight). Sends call
`sendBotReaction` → `session.react(reaction)` — id `47`, `/service/controller`,
content `{"reactionType":"…"}` — and bump `record.reactionsSent`,
`record.lastReaction`, `record.lastReactionAt`, `stats.reactionsSent`. A failed
send pauses that bot for 1.5 s and the director backs off globally 600 ms → 1200
→ 2400 → 4000 ms until a send succeeds. The published `reactions` state slice
(`active`, `bots`, `playerEstimate`, `ratePerSec`, `cooldownMs`, `trend`) drives
the dashboard pace readout. `stopFlood`, `stopBots`, `teardownSessions`,
`reset`, and `shutdown` stop the director or refresh it; demo simulation bots
run the same director and stop once no spam bots remain.

## DOM contract (dashboard)

`index.html` must contain these ids/classes; `app.js` and `stealth.js` may only query these.

Top bar: `#conn-dot`, `#conn-label`, `#demo-badge`, `#target-chip`, `#clock`, `#stealth-btn`, `#report-btn`, `#reset-btn`, `#who-name`, `#side-logout`.
Console tabs: `#console-tabs[role="tablist"]` with `#tab-play`, `#tab-bots`, `#tab-system`, `#tab-admin` (`.console-tab[data-panel-tab="play|bots|system|admin"]`, `aria-selected`), and four panels `.panel[data-panel="play|bots|system|admin"]` (`#panel-play`, `#panel-bots`, `#panel-system`, `#panel-admin`; `#tab-admin` and `#panel-admin` start `hidden` and only a `role === "owner"` account can open them); exactly one panel visible. `setPanel(name)` flips `hidden` + `.active` and mirrors the tab in `location.hash`; `wireTabs()` applies the initial hash.

Play panel (`#panel-play`):
- Target: `#pin-input`, `#target-btn`, `#target-status`, `#target-progress-wrap`, `#target-progress`, `#target-pin`, `#target-title`, `#quiz-input`, `#oracle-load-btn`.
- Main: `#main-name`, `#main-join-btn`, `#main-player-name`, `#main-score`, `#main-rank`, `#main-streak`, `#main-status`, `#main-correct`, `#main-wrong`.
- Question: `#q-number`, `#q-total`, `#q-status`, `#q-text`, `#q-timer-fill`, `#q-timer`, `#answers` (grid of `.answer-tile[data-index]`), `#q-source`.
- Flood: `#flood-count`, `#flood-name-mode`, `#flood-style-field`, `#flood-name-style`, `#flood-custom-fields`, `#flood-prefix`, `#flood-names-field`, `#flood-names`, `#flood-hint`, `#flood-autoanswer-row`, `#flood-autoanswer`, `#flood-reactions-row`, `#flood-reactions`, `#flood-start`, `#spawn-btn`, `#flood-stop`.
- Live log: `#log-filter`, `#log-export`, `#log-clear`, `#log-list`.

Bots panel (`#panel-bots`): `#bot-count`, `#stop-all-btn`, `#bot-grid`, `#reaction-count`, `#reaction-feed`, `#reaction-empty`, `#bot-empty`.

System panel (`#panel-system`):
- Settings: `#settings-card`, `#set-delay-min`, `#set-delay-max`, `#set-accuracy`, `#set-join-delay`, `#set-name-style`, `#set-max-bots`, `#set-save`.
- Oracle: `#quiz-search`, `#quiz-search-btn`, `#quiz-results`, `#oracle-meta`, `#oracle-title`, `#oracle-empty`, `#oracle-questions`.
- Recon: `#recon-state`, `#recon-start`, `#recon-end`, `#recon-concurrency`, `#recon-run`, `#recon-stop`, `#recon-scanned`, `#recon-found`, `#recon-list`.
- Access keys vault (owner only; app hides the card for non-owners): `#licenses-card`, `#license-access-badge`, `#license-stats`, `#license-plan`, `#license-count`, `#license-note`, `#license-mint`, `#license-keys` (plaintext keys, shown once after mint), `#license-list`, `#license-empty`; rows `.lic-row`.
- Account: `#account-card`, `#account-name`, `#account-username`, `#account-role`, `#account-plan`, `#account-display`, `#account-save`, `#account-current`, `#account-new`, `#account-password-btn`, `#account-logout`, `#account-msg`.

Admin panel (`#panel-admin`, owner only; `#tab-admin` hidden for everyone else):
- Broadcast: `#admin-broadcast-text`, `#admin-broadcast-level`, `#admin-broadcast-send`, `#admin-broadcast-count`, `#admin-online`, `#admin-announcements`, `#admin-announcements-empty`, `#admin-announcements-clear`.
- Overview: `#admin-stats`, `#admin-stat-total`, `#admin-stat-online`, `#admin-stat-active`, `#admin-stat-banned`, `#admin-stat-owners`, `#admin-refresh`.
- Create account (v1.2.9): `#admin-create-card`, `#admin-create-msg` (status badge), `#admin-create-username`, `#admin-create-password`, `#admin-create-display`, `#admin-create-plan` (default `lifetime`), `#admin-create-role` (default `operator`), `#admin-create-btn` — posts to `POST /api/admin/users/create`.
- Mint keys (v1.2.9): `#admin-keys-card`, `#admin-keys-stats`, `#admin-key-plan`, `#admin-key-count`, `#admin-key-note`, `#admin-key-mint`, `#admin-key-keys` (one-shot plaintext output, `hidden` until minted) — posts to `POST /api/admin/licenses`.
- Roster: `#admin-ban-reason`, `#admin-users`, `#admin-users-empty`, `#admin-users-count`; rows `.user-row`.

Landing (outside the app shell; shown while `body.auth-locked`): `#landing`, `.land-nav`, `#landing-enter` (calls `focusAccess()` → scrolls `#auth-screen` into view and focuses `#auth-username`), section anchors `#how`, `#features`, `#pricing`, `#faq`, and `#have-key-link`.

Auth gate: `#auth-screen` (hidden attribute when signed in; `body.auth-locked` hides `#app-shell`), `#auth-heading`, `#auth-copy`, `#auth-tabs`, `#auth-login-tab`, `#auth-register-tab`, `#auth-form`, `#auth-username`, `#auth-display-field`, `#auth-display`, `#auth-password`, `#auth-hint`, `#auth-confirm-field`, `#auth-confirm`, `#auth-license-field`, `#auth-license`, `#auth-license-hint`, `#auth-error`, `#auth-submit`, `#auth-note`.

Disguise: `#stealth` (hidden overlay div, filled by `stealth.js`) and `#stealth-btn` (toggle). While active, `stealth.js` owns `#stealth-exit` (faint corner button) and a **capture-phase** `keydown` Escape listener; there is no other shortcut key. Overlay internals: `#k-join`, `#k-join-pin`, `#k-join-name`, `#k-game`, `#k-answers`, `#k-question`, `#k-progress`, `#k-progress-chip`, `#k-score`, `#k-timer`, `#k-ring`, `#k-qcount`, `#k-status`, `#k-toast`. `initStealth(getSnapshot)` returns `{ enter, exit, toggle, refresh, active }`. It also swaps the tab title to `Kahoot!` and the favicon to a purple `K`, and restores both on exit.

Global: `#toasts`, `#modal`, `#modal-title`, `#modal-close`, `#modal-body`.

`app.js` exports nothing; it runs on load. It dynamically imports `./stealth.js?v=<meta name="spectre-stealth">` with a no-op fallback so a missing/broken disguise never blocks the console.

## Visual system

Black and white only — zero hue anywhere in `styles.css`. Hierarchy is carried by
contrast, weight, inversion and shape. CSS variables in `:root`:
```
--bg:#000000; --panel:#080808; --panel-2:#0f0f0f; --panel-3:#161616;
--line:#222222; --line-strong:#3d3d3d;
--text:#ffffff; --muted:#9a9a9a; --dim:#6a6a6a; --ink:#000000; --paper:#ffffff;
--radius:6px; --radius-sm:4px;
--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
--sans: system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
```
Layout: sticky top bar, max-width 1280px, signed-out landing page, three console tabs
(play / bots / system), two-column card grid (question and log span both columns),
single column below 900px.
`[hidden] { display: none !important; }` is load-bearing: the auth gate, auth tabs,
inactive console panels, vault key output, roster-empty and logout buttons toggle the
`hidden` attribute, and an author `display` rule would otherwise beat the UA
`[hidden]` style (the gate never closed after sign-in).
Buttons: primary is inverted (white on black text), ghost is a hairline outline,
danger is a white outline that inverts on hover.
Badges: `live` is a solid white pill, `warn` a dashed white outline, `info` gray,
`danger` a square white pill (shape separates it from `live`).
Answer tiles: four monochrome values — `#ffffff`, `#bdbdbd`, `#1c1c1c`, `#000000` —
with shapes triangle, diamond, circle, square; chosen is a dashed white outline,
correct a solid 3px white outline plus `✓`, wrong/dim drop in opacity.
Log levels: `ok` bold white, `warn` outlined chip, `err` inverted white chip, `debug` gray.
Switch: off is black with a gray knob, on is white with a black knob.
Motion (v1.2.11, restrained): 150–250ms ease transitions on hover/focus; a single
staggered `rise-in` on landing hero copy and auth card; a one-pass `specimen-sweep`
sheen on the specimen card; a slow `status-pulse` on the live dot; `panel-in` /
`modal-in` / `faq-in` on open; scroll-linked `view-rise` for section blocks where
`animation-timeline: view()` is supported (default visible when not). All decorative
motion is gated behind `@media (prefers-reduced-motion: no-preference)` and the global
`prefers-reduced-motion: reduce` rule disables every animation, transition and smooth
scroll. Blinking striped timer under 5s. No external fonts, images, or CDNs.
**Disguise palette is the one exception.** `dashboard/stealth.css` carries the Kahoot!
colours — background `#46178f`, white cards, tiles `#e21b3c` / `#1368ce` / `#d89e00` /
`#26890c` — and is scoped to the `#stealth` overlay / `body.stealth-on`. The grayscale
audit in `tests/dashboard.test.js` reads only `styles.css` and `stealth.css` is never
imported there, so console CSS stays strictly r === g === b while the overlay is free to
be colour-accurate.

## Asset cache busting

`server/assets.js` renders `dashboard/index.html` on every request (and sends it
`Cache-Control: no-store`):

- `renderDashboardIndex(dir)` pins `./styles.css`, `./stealth.css`, and `./app.js` to
  `?v=<sha256-10>` of the served file bytes, and replaces the `__STEALTH_VERSION__`
  placeholder in `<meta name="spectre-stealth" content="…">` with the hash of
  `stealth.js`. Idempotent: any existing query string on those URLs is replaced.
- `renderAppJs(dir)` returns `app.js` with every literal `from "./stealth.js"` rewritten
  to `from "./stealth.js?v=<hash of stealth.js>"` (present for static-import builds;
  the current `app.js` loads the module dynamically instead). `assetVersion(dir, name)`
  hashes the **served** bytes (`assetBody`: raw file, except `app.js` goes through
  `renderAppJs` first), so a `stealth.js` edit changes both `app.js`'s effective hash
  and the meta tag.
- `app.js` reads `<meta name="spectre-stealth">` and dynamic-imports
  `./stealth.js?v=<meta content>`, with a no-op fallback if the import fails. A
  `stealth.js` edit therefore busts Cloudflare's static cache without touching `app.js`
  source.

This exists because Cloudflare caps the browser cache TTL at 4 hours
(`max-age=14400`) on static assets regardless of the origin's `no-cache`, so an
unversioned URL let a stale red sign-in stylesheet (and the pre-fix controller) outlive
a deploy. Any edit to an asset changes its hash, which is a new URL and therefore a
cache miss at both Cloudflare and the browser.

## Test fixtures

- Challenge fixture generator: pick a solution string, choose an offset, then brute-force one message char per position `c` (printable 32..126) satisfying `((c * i + offset) % 77) + 48 === solutionCode`. Base64 the XOR of solution and a fake session id to build the token. Assert `solveChallenge` round-trips.
- CometD test: local `ws` server speaking Bayeux (handshake → clientId, subscribe ack, connect ack, publish echo). Assert connect/subscribe/publish and message dispatch.
- Mock Kahoot helper for integration: an HTTP server for `/reserve/session/:pin` (with challenge + token headers) and a WS server for `/cometd/:pin/:sid`; expose `startMockKahoot()` returning `{ url, wsUrl, pin, close(), emit(packet) }`.
- License fixtures (`tests/licenses.test.js`, `tests/signups.test.js`): temp data dir per test; mint keys with `create()`, assert plaintext never lands in `licenses.json` (hash + prefix only), email-style key formatting, one-shot redeem, reserve/commit/release rollback, revoke by id and prefix, expiry computed from the record's `days`, and `LicenseStore.entitlement` returning inactive for revoked/expired/missing snapshots.
- Dashboard contract test (`tests/dashboard.test.js`): static assertions over `index.html`, `styles.css`, `stealth.css`, `app.js`, and `server/assets.js` output — landing ids, tab ids, vault ids, grayscale audit applied to `styles.css` only, `__STEALTH_VERSION__` placeholder always replaced, and the stealth meta matching `stealth.js`'s hash.
- Total suite: **343 tests across 21 suites** (`node --test tests/`, v1.2.11). Never hit the real Kahoot network in tests.
