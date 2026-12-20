# SPECTRE — Module Reference (kahoothack.cv)

Every subsystem in the console, what it touches, and where it plugs in. State keys are the
exact paths inside the snapshot owned by `server/state.js`. API paths are the HTTP routes from
`ARCHITECTURE.md`. Event names are the `KahootSession` / `BotPool` emitter events.

The console is **PIN-only by default**. The live player question payload carries
`choices[i].correct`; the engine absorbs it from `question_ready` / `question_start` / `question`
and answers from the stream (`source: "live"`). Reveal learning (`learned`), the optional quiz
pre-load (`index`), and text matching (`text`) are fallbacks below `live`.

Two kinds of thing live under the word "module":

| Kind | Members | Controlled by |
|------|---------|---------------|
| Toggle modules | `autoAnswer`, `flooder`, `swarm`, `humanizer`, `adaptiveKey`, `autoRejoin`, `blindGuess` | `state.modules.<name>` via `POST /api/modules` |
| Subsystems | Target, Main player, Oracle, PIN Recon, Session Report, Demo mode, License vault, Landing/tabs shell, Disguise mode | their own routes / process flags |

The paid-product layer (hosted mode) adds three operator-facing subsystems that are not
state modules: the **owner license vault** (`server/licenses.js`, `/api/admin/licenses*`,
`#licenses-card`), the **landing + four-tab console** (`#landing`, `#console-tabs`,
panels `play` / `bots` / `system` / owner-only `admin`), and the **disguise** (`dashboard/stealth.js` +
`stealth.css`, toggled by `#stealth-btn`). They are documented in sections 14–16.

Toggle defaults:

| Module | Default | Off means |
|--------|---------|-----------|
| `autoAnswer` | `true` | no automatic answer is published for the main player |
| `flooder` | `false` | no mass-join path; `/api/bots/spawn` still works |
| `swarm` | `true` | `question_end` reveals are not recorded into the key map |
| `humanizer` | `true` | fixed delay of `delayMinMs`, accuracy gate ignored (always correct choice) |
| `adaptiveKey` | `true` | block-index calibration frozen at its current offset |
| `autoRejoin` | `true` | a closed socket stays closed |
| `blindGuess` | `false` | `source: "none"` sends nothing |

---

## 1. Target

**Does.** Binds the console to one game PIN. That is the whole requirement: no quiz UUID is
needed. Validating the PIN is a reserve request — it proves the PIN exists without joining.
A `quizId` may still be passed to pre-load a key; a PIN-only target resets the key map and
waits for the live game stream to supply the key.

**State.**
`target.pin`, `target.quizId`, `target.quizTitle`, `target.questionCount`, `target.status`
(`idle | resolving | lobby | live | ended | error`). Setting a target clears per-game state:
`question.*` back to defaults, `main.*` counters zeroed, `bots` array cleared, `stats` counters
zeroed, live key maps and pending blocks cleared. `quizId` / `quizTitle` are filled in
best-effort from game packets that name them (`quizId`/`kahootId`/`quizuuid` and
`quizTitle`/`kahootTitle` only — other UUIDs are ignored). A `quizId` in the request
additionally runs the Oracle load path (§10).

**Path.**
`POST /api/target { pin, quizId? }` → `SpectreEngine.setTarget` → `validatePin` →
`challenge.js` reserve. Then `joinMain` opens the socket, `status` flips `resolving → lobby`
on the `status: "ACTIVE"` packet and `lobby → live` on `game_start`.

**Defaults.** No default PIN. `target.status = "idle"` at boot.

**Limits.**
- A PIN that does not exist returns `PIN_NOT_FOUND` and leaves `target.status = "error"`; the
  previous target is not restored.
- The PIN is only as good as the current game — a closed game's PIN is indistinguishable from
  a wrong one (`404` both ways).
- Setting a new target invalidates the old session id. Session ids are bound to the reserve
  token, so nothing from the previous socket survives; the main player and bots must re-join.
- A pre-loaded `quizId` is not validated against the PIN. It is only a fallback beneath the
  live key, so a mismatched pre-load cannot override `choices[].correct` from the stream;
  it can only matter when the live packet carries no correct flag. Clear it with a reset or a
  new target if unsure.

---

## 2. Main player

**Does.** Owns the single first-class session: reserve → solve → handshake → subscribe → login,
then exposes manual answering and the event stream every other module listens to.

**State.**
`main.connected`, `main.name`, `main.playerId`, `main.score`, `main.rank`, `main.streak`,
`main.lastChoice`, `main.lastCorrect`, `main.correctCount`, `main.wrongCount`;
`question.blockIndex`, `question.questionIndex`, `question.number`, `question.total`,
`question.text`, `question.choices`, `question.correct`, `question.startedAt`,
`question.endsAt`, `question.timeAvailable`, `question.status`, `question.source`.

**Path.**
`POST /api/main/join { name }` → `joinMain` → `new KahootSession({ pin, name, userAgent })` →
`join()` → `CometD` handshake/subscribe → login publish → namerator ack (`id: 16`) →
`loginResponse` → `status: ACTIVE`.
`POST /api/main/answer { choice }` → `answerMain(choice)` → `session.answer(choice, blockIndex)`
→ publish on `/service/controller`.

Events consumed: `lobby`, `login`, `gameStart`, `questionReady`, `questionStart`,
`questionRaw`, `questionEnd`, `gameOver`, `close`, `error`.

**Defaults.** Name from `names.js` (`style: "ghost"`, 15-char cap) when the route receives an
empty name. `main.connected = false` at boot.

**Limits.**
- One main player. A second join replaces the first; the old socket is closed first.
- The server rejects duplicate names and some reserved words; a rejected name produces no
  `loginResponse` and the join times out rather than erroring.
- `question.text` and `question.choices` are only populated when the packet carrying them
  arrives; a dropped `question` frame leaves the tiles empty while `question_start` still
  opens the window. Answering is still valid — the choice index is what matters.
- `main.streak` is derived locally from consecutive `isCorrect` values; it is not a server
  field.

---

## 3. Auto-Answer

**Does.** Publishes the main player's answer as soon as the correct choice is known and the
humanizer delay has elapsed. The primary key is the live question payload
(`choices[].correct`), absorbed from `question_ready` / `question_start` / `question` via
`livekey.js`; `KeyMap` (learned reveal, optional pre-loaded quiz, text match) is the fallback.

**State.**
Reads `modules.autoAnswer`, `question.blockIndex`, `question.questionIndex`,
`question.choices.length`, `question.endsAt`, `settings.delayMinMs`, `settings.delayMaxMs`,
`settings.accuracy`, `oracle.questions`.
Writes `question.text`, `question.choices`, `question.correct`, `question.source`,
`main.lastChoice`, `main.lastCorrect`, `stats.answersSent`, `stats.correct`, `stats.wrong`,
`stats.accuracy`.

**Path.**
`question_ready` / `question` / `question_start` → `absorbLive(content)` extracts
`{ blockIndex, questionIndex, title, choices[{text, correct}], correct }` and merges it into
the per-block live map → `question_start` (or the first packet with indices) opens the window →
`resolveKey({ live, blockIndex, questionIndex, numberOfChoices })` returns `live` when the
stream carries correct indices, else `KeyMap.resolve` → if `correct.length > 0` schedule a
publish at `now + delay` → `session.answer(correct[0], blockIndex)`.
If the key packet trails `question_start`, `pendingMain` holds the block and
`maybeAnswerMainFromLive()` answers when the key lands, if time remains.
Manual override: `POST /api/main/answer { choice }` cancels the pending auto-answer and sends
immediately.

**Defaults.** `autoAnswer: true`, `delayMinMs: 350`, `delayMaxMs: 1200`, `accuracy: 100`.

**Limits.**
- **PIN-only works because the live packet carries the key.** When the stream has no
  `correct` flags for a block yet, `resolveKey` returns `{ source: "none", correct: [] }`,
  the engine waits for the key packet (or the next question if the window closed) and sends
  nothing unless Blind Guess or an optional pre-loaded quiz supplies a key.
- The same answer is broadcast to the main player and to bots: bots in key mode also hold a
  pending block and answer when the live key lands. Bots answer from the same `resolveKey`.
- The learned key is per-process and block-indexed. It survives a rejoin within the same run,
  not a restart, and `POST /api/reset` clears it.
- Multi-select and survey questions: `correct[0]` is the only index sent. Surveys have no
  correct index at all, so auto-answer stays silent on them.
- The scheduled send is clamped to land before `endsAt` (with a small safety margin). If the
  humanizer delay would land after
  the window, the answer goes out early rather than late — a late answer is silently ignored
  by the server and still counts as a wrong answer locally.

---

## 4. Bot Flooder

**Does.** Mass-joins sessions against the current PIN. Each bot is an independent
`KahootSession` with its own reserve, token, session id, socket, and name.

**State.**
`modules.flooder`, `bots[]` (records: `id`, `name`, `status`, `score`, `rank`, `lastChoice`,
`lastCorrect`, `latencyMs`, `joinedAt`, `flood`, `autoAnswer`, `reactionSpam`, `reactionsSent`,
`lastReaction`, `lastReactionAt`), `stats.botsAlive`, `stats.botsTotal`, `stats.reactionsSent`,
`settings.maxBots`, `settings.joinDelayMs`, `settings.nameStyle`, `settings.delayMinMs`,
`settings.delayMaxMs`.

**Path.**
`POST /api/flood/start { count, nameMode?, nameStyle?, namePrefix?, names?, autoAnswer?, reactionSpam? }` →
`startFlood` → `pool.spawn({ count, pin, joinDelayMs, style, concurrency: 6, jitterMs: 80 })`.
With `autoAnswer: true` every flood bot is forced onto the key path
(`mode: "key"`, `accuracy: 100`, `record.autoAnswer: true`). At `question_start`
it waits for the key (`record.pendingBlock`, deadline from `timeRemaining` with a
`timeAvailable` fallback for the `0` placeholder) and kicks off
`discoverQuizForLive` itself, so a flood with no main player joined still finds
the quiz. Correct flags are reveal-only on the live wire, so every key arrival —
`adoptQuiz`, replay hydration, the ghost feed — calls `wakePendingAnswerers()`
(`maybeAnswerMainFromQuiz` + `maybeAnswerPendingBots`), which wakes each waiting
bot through `maybeAnswerBotFromLive`. Bots always answer the correct choice and
skip the humanizer delay cap (40–160 ms) so each correct answer lands in the top
speed-score band. Without the flag flood bots stay on the random blind-guess path
(`mode: "random"`).
**Key wake (v1.2.10).** The live player channel sends correct flags only on reveal, so a bot
waiting on the key arms `record.pendingBlock` and answers when the key actually lands:
`adoptQuiz`, replay hydration, ghost-feed learning, and `discoverQuizForLive` all call
`wakePendingAnswerers()` → `maybeAnswerMainFromQuiz()` + `maybeAnswerPendingBots()`.
Bot sessions also trigger `discoverQuizForLive` themselves (on `questionReady` and from
`onBotQuestion` while waiting), wire `gameApi` into the ghost-answer feed, and treat a
`timeRemaining: 0` placeholder as `timeAvailable` — so flood + auto-answer answers with no
main session joined and no `question` packet carrying flags.
With `reactionSpam: true` every bot also gets `record.reactionSpam = true` and is
attached to the shared `ReactionDirector` (`server/reactions.js`), which owns one
40 ms timer and paces the whole fleet under Kahoot's 12.5 reactions/s budget:
each bot waits `N / 12.5 s × 1.15` (jittered 0.95–1.10×), a one-second token
bucket gives an immediate burst on attach, the least-recently-reacted eligible
bot reacts next, and `pickReactionType` rotates a weighted 3-type trend without
back-to-back repeats. Each send calls `session.react(reaction)` (id 47,
`/service/controller`, `{"reactionType":"…"}`) and bumps `record.reactionsSent` /
`lastReaction` / `lastReactionAt` / `stats.reactionsSent`; failed sends back off
600 → 4000 ms. `stopFlood`, `stopBots(ids)`, session close, `teardownSessions`,
`reset`, and `shutdown` stop or refresh the director; demo bots run the same
director. The `reactions` state slice publishes `active`, `bots`,
`playerEstimate`, `ratePerSec`, `cooldownMs`, and `trend`.
`POST /api/flood/stop` → `stopFlood` → `pool.stop(null)`.
Per-bot: `POST /api/bots/spawn { count, namePrefix?, nameMode?, nameStyle?, names?, autoAnswer?, reactionSpam?, joinDelayMs?, accuracy?, delayMinMs?, delayMaxMs?, mode? }` and `POST /api/bots/stop { ids? }`.
Pool events: `bot` (record update), `error` (`{ id, error }`), `empty`.

**Defaults.** `flooder: false`, `maxBots: 100` (config clamp `1..500`), `joinDelayMs: 120`,
`jitterMs: 80`, `concurrency: 6`, `nameStyle: "ghost"`.

**Limits.**
- A failed join marks that record `dead` and emits `error`; the spawn still resolves. A flood
  of 100 against a lobby that caps at 50 produces 50 `dead` records, not a rejected request.
- `maxBots` is enforced before the first reserve; a request above the cap is clamped, not
  rejected.
- Join concurrency is 6. Raising it raises the chance of a `429`/close during reserve and does
  not join faster in practice.
- Every bot is a full protocol client: one reserve, one socket. There is no shared token and
  no session reuse. 100 bots means 100 reserves and 100 websockets.
- `POST /api/bots/stop { ids }` closes only the named sessions; `pool.stop(null)` closes all.
  Stopped bots are marked `stopped`, not removed, so `stats.botsTotal` stays honest.

---

## 5. Swarm Learning

**Does.** Records the correct choice set revealed at `question_end` into the key map, keyed by
game block index. With many bots the reveal is redundant: one surviving frame is enough, so a
dropped packet on the main session does not lose the key.

**State.**
`modules.swarm`, `question.correct`, `stats.questionsSeen`, and the in-memory
`KeyMap.learned` map (`blockIndex -> number[]`). Consensus is per block: the first reveal for a
block is stored, a later disagreeing reveal is ignored and logged at `warn`.

**Path.**
`questionEnd` event → `keymap.learn({ blockIndex, questionIndex, correctChoices })` → stored
under `blockIndex`, offset recalibrated when both indices are present. The next
`KeyMap.resolve` for that block returns `source: "learned"` with the highest confidence.

**Defaults.** `swarm: true`.

**Limits.**
- **Swarm learns at question end, not before the current answer locks.** `question_end` is
  emitted after the answer window closes, so the reveal for question *n* cannot answer
  question *n*. The first pass through a quiz is always blind unless the Oracle supplied the
  key; swarm's value appears on a replay, a rejoin into a restarted game, or a second game
  using the same quiz.
- Learning is block-indexed, so it is only reusable when the offset calibration still holds.
  A different game with a different intro-block count shifts the mapping; `adaptiveKey` has to
  recalibrate before learned entries line up again.
- The map lives in memory. Restart or `POST /api/reset` and every learned key is gone.
- `swarm` off means reveals are displayed but never stored — the key map keeps whatever the
  Oracle loaded and nothing else.

---

## 6. Humanizer

**Does.** Spreads answers and joins across a random delay window so a session does not answer
at a fixed offset from `question_start`, and optionally withholds the correct answer to hit a
target accuracy.

**State.**
`modules.humanizer`, `settings.delayMinMs`, `settings.delayMaxMs`, `settings.accuracy`,
`settings.joinDelayMs`, `bots[].latencyMs`, `stats.avgLatency`.

**Path.**
Answer scheduling inside the auto-answer path: `delay = delayMinMs + random() *
(delayMaxMs - delayMinMs)`, measured from `question.startedAt`. Accuracy gate: with
`accuracy < 100`, a correct answer is replaced by a random wrong index on `(100 - accuracy)%`
of questions. Join scheduling inside `pool.spawn`: per-bot `joinDelayMs + random() * jitterMs`.

**Defaults.** `humanizer: true`, `delayMinMs: 350`, `delayMaxMs: 1200`, `accuracy: 100`,
`joinDelayMs: 120`.

**Limits.**
- The delay window must fit inside `timeAvailable`. A 1200 ms maximum against a 5 s question is
  fine; against a 1000 ms question every send is clamped to the window edge and the
  humanizer stops mattering.
- Accuracy is applied per answer, independently. `accuracy: 70` over 20 questions produces a
  binomial spread, not exactly 14 correct.
- Delay is drawn per answer, not per bot, so a single bot's latency series is not periodic.
  `bots[].latencyMs` records the realized delay of the last answer.
- Humanizer off does not disable the window guard; it only removes the jitter and the accuracy
  gate.

---

## 7. Adaptive Key

**Does.** Maintains `offset = gameBlockIndex - questionIndex` so a quiz array index can be
turned into the block index the answer packet needs. Fed by every packet that carries both
indices.

**State.**
`modules.adaptiveKey`, `question.blockIndex`, `question.questionIndex`, `question.source`,
and `KeyMap.offset` / `KeyMap.learned`.

**Path.**
`questionReady`, `questionRaw`, and `questionStart` (when it includes `questionIndex`) →
`keymap.learn`/calibration → `resolve` at answer time uses the ladder: learned → quiz at
`questionIndex` → quiz at `blockIndex - offset` → normalized text match (first 48 chars) →
none.

**Defaults.** `adaptiveKey: true`, offset `0`.

**Limits.**
- Needs both indices. `question_start` sometimes omits `questionIndex`; in that case the
  offset from the previous block is used unchanged.
- Samples with a negative offset are discarded. A positive offset larger than the quiz length
  means one of the fields was misread; treat it as a dropped sample, not a new calibration.
- Recalibration is monotonic within a game: two agreeing samples lock the offset; a single
  later disagreement is ignored. A quiz reordered mid-game is not supported.
- Off freezes the offset at its current value. If the quiz was loaded by UUID and the game
  has no intro blocks, offset `0` is already correct and the module changes nothing.

---

## 8. Auto-Rejoin

**Does.** Rebuilds a session after a socket close. Because the session id is bound to the
reserve token, a rejoin is the full chain, not a reconnect: reserve → solve → handshake →
subscribe → login.

**State.**
`modules.autoRejoin`, `main.connected`, `target.status`, `bots[].status`, `log`.

**Path.**
`KahootSession` `close` event → if `autoRejoin` and `target.status` is `lobby` or `live` and
no `game_over` has been seen → re-run `join()` with the same name → on duplicate-name
rejection, regenerate the name via `names.js` and retry once. Backoff between attempts;
attempts stop when the target changes, the game ends, or the operator stops the session.

**Defaults.** `autoRejoin: true`.

**Limits.**
- A rejoin is a new player to the server. Score and streak reset to zero unless the server
  reattaches the identity from `loginResponse`; do not assume continuity.
- The old session can hold the name until the server times it out. The retry-with-new-name
  path is what makes rejoin reliable, and it costs the name continuity.
- Rejoining mid-question lands after the window opened; the current question is missed. The
  next `question_ready` is the first usable event.
- Bots do not rejoin automatically — the pool marks them `dead`. Only the main player has a
  rejoin path.

---

## 9. Blind Guess

**Does.** Answers with a uniformly random choice when the key map resolves to `source: "none"`.
Keeps a session's answer cadence plausible when no key is available.

**State.**
`modules.blindGuess`, `question.choices.length`, `question.blockIndex`, `question.status`,
`stats.answersSent`, `stats.wrong`, `main.lastChoice`.

**Path.**
Answer scheduling → `resolve` returns `source: "none"` → if `blindGuess` is true, pick
`Math.floor(random() * numberOfChoices)` and publish through the normal humanizer delay.
Manual answers always take precedence.

**Defaults.** `blindGuess: false`.

**Limits.**
- Expected accuracy is `1 / numberOfChoices` — 25% on a four-choice question. It lowers
  `stats.accuracy` by design.
- Survey questions accept any choice; they have no correct index and never contribute to
  `correct`.
- Guessing is per question, not per session: the same question answered twice can guess
  differently.
- Blind guess never overrides a real key. If `resolve` returns any source above `none`, the
  guess path is skipped.

---

## 10. Oracle

**Does.** Shows the answer key the console holds. It is filled live (`source: "live"`) from
incoming question packets as they arrive — question text, choices with `correct: true`, and
correct indices — so the key panel fills itself during a PIN-only game. A quiz UUID pre-load
(`source: "api"`), title search, and best-effort PIN → quiz resolution remain available as
optional pre-game lookups and fallbacks.

**State.**
`oracle.loaded`, `oracle.quizId`, `oracle.title`, `oracle.questionCount`, `oracle.source`
(`"none"` while empty, `"live"` when filled from the game stream, `"api"` when pre-loaded by
UUID, `"swarm"`/`"learned"` from reveals), `oracle.questions` (normalized, with
`correct: [indices]` and per-choice `correct`).
Also fills `target.quizId` / `target.quizTitle` when loaded through the target path or captured
from `question_end` / `game_over` identity packets.

**Path.**
`POST /api/oracle/load { quizId }` → `loadQuiz` → `fetchQuiz` →
`GET https://play.kahoot.it/rest/kahoots/{uuid}` → `normalizeQuiz`.
`POST /api/oracle/resolve { pin }` → `resolvePin` →
`GET https://kahoot.it/rest/challenges/pin/{pin}` → deep-scan → `{ quizId, title } | null`.
`GET /api/oracle/search?q=` → `searchQuizzes` →
`GET https://create.kahoot.it/rest/kahoots?query={q}&limit=8`.

**Defaults.** `oracle.loaded: false`, `source: "none"`, search limit `8`.

**Limits.**
- A live record never overwrites an `api` pre-load (and vice versa: a pre-load never overrides
  a `live` key at answer time — `resolveKey` checks `live` first).
- Only `choices[].correct === true` counts for REST quizzes; the live extractor accepts
  `true`, `1`, `"true"`, or `isCorrect === true`. A quiz whose shape changed normalizes to zero
  correct indices, and auto-answer falls silent rather than guessing.
- Private, unlisted, or deleted quizzes return `404` → `QUIZ_NOT_FOUND`; the live stream still
  supplies the key.
- PIN resolution is best-effort: the challenge endpoint's shape is undocumented, so a `null`
  result means "could not read it", not "no quiz exists". The live stream does not depend on it.
- A loaded quiz is not proof it matches the live PIN — but the live key outranks it, so a
  mismatch only matters for blocks the stream never keyed. Compare `oracle.title` to
  `target.quizTitle` or watch `question.text` if you rely on a pre-load.
- Question order in the quiz array is the `questionIndex` order. A game that shuffles
  questions breaks index-based resolution; text matching (lowest confidence) and the live
  stream cover it.

---

## 11. PIN Recon

**Does.** Scans a numeric PIN range for games that currently exist, by reserve status.

**State.**
`recon.running`, `recon.scanned`, `recon.found` (`[{ pin, status }]`), `recon.startedAt`.
Progress also streams over the websocket as `{ type: "recon", data: { scanned, found } }`.

**Path.**
`POST /api/recon/scan { start, end, concurrency? }` → `scanPins({ start, end, concurrency: 8,
delayMs: 60, signal, onFound })` → `probePin` → reserve → `{ pin, exists, status }`.
`POST /api/recon/stop` → `stopScan()` → aborts the signal.

**Defaults.** `concurrency: 8`, `delayMs: 60`, PIN width `6–8` digits, `recon.running: false`.

**Limits.**
- `exists` means reserve returned `200`. A `404` is a definitive no; `400`, `429`, and `5xx`
  are errors, not negatives, and are counted in `errors` rather than dropped.
- The scan is rate-limited per request by `delayMs` and capped at `concurrency` in flight. A
  full 6-digit range is 1,000,000 requests — not a thing to run casually.
- Abort is cooperative: in-flight requests finish, then the loop stops. `recon.running` flips
  false on exit.
- No authentication, no session, no join. Recon only proves existence.

---

## 12. Session Report

**Does.** Writes a self-contained snapshot of the run to disk and returns its path.

**State.**
Reads the whole snapshot: `app`, `target`, `main`, `question`, `bots`, `modules`, `oracle`
(metadata and questions), `stats`, `recon`, `settings`, and the `log` tail.

**Path.**
`POST /api/report` → `writeReport()` → reads `store.get()` → serializes → writes the file →
responds `{ path }`.

**Defaults.** No schedule, no automatic writes. Report is operator-triggered only.

**Limits.**
- The report is a snapshot, not a history. Anything already evicted from the 400-entry log
  ring or overwritten in `bots[]` is not in it.
- It contains the full oracle question set when a quiz is loaded — that is the point, and it
  is also the reason not to share the file casually.
- A report taken mid-question records `question.status: "live"` and a null `endsAt` outcome;
  take it after `game_over` for a clean record.

---

## 13. Demo mode

**Does.** Runs the entire console against a simulated game so the dashboard, modules, and
report path can be exercised without a PIN or a network.

**State.**
`app.demo: true` (surfaced by `GET /api/health` and the `#demo-badge`). Everything else is
driven normally: `target`, `question`, `main`, `bots`, `stats`, `log` all populate from
synthetic events.

**Path.**
`node server/index.js --demo`, `npm run demo`, or `run.bat demo` → `SpectreEngine.startDemo()`
→ synthetic `gameStart`, `question_ready`, `question_start`, `question`, `question_end`,
`game_over` on the same event names the real session emits. `POST /api/reset` or
`stopDemo()` ends it.

**Defaults.** Off. `app.demo: false` in a normal run.

**Limits.**
- No Kahoot traffic at all: reserve, cometd, oracle, and recon are not contacted. The demo is
  a fixture, not a sandbox against the live service.
- Demo loads its own key fixture so the oracle panel starts populated; auto-answer then runs
  from the same live-first resolution path a live game uses, with synthetic reveals feeding
  `swarm` the same way `question_end` does.
- Timing is compressed relative to a real game; `latencyMs` and `avgLatency` values in demo
  are synthetic and should not be compared to live numbers.
- Demo state is not persisted. Restarting drops it.

---

## 14. License vault & access modes

**Does.** Controls who can create an account on a hosted (or shared) SPECTRE instance. The
first account is the **owner** and needs no key. After that, `SPECTRE_ACCESS` decides:

| Mode | Meaning |
|------|---------|
| `license` (default) | A new account must present an unused key minted by the owner. The key is bound to that account, for that plan's duration. |
| `open` | Anyone may register up to the 20-account cap. `SPECTRE_SIGNUPS=open` is an alias when `SPECTRE_ACCESS` is unset. |
| `closed` | Nobody may register after the owner exists. |

**Keys.** Format `SPECTRE-XXXXX-XXXXX-XXXXX`, 15 symbols from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`
(no `0`, `O`, `1`, `I`). Plans: `day` (1 day), `week` (7), `month` (30), `lifetime` (`days: null`).
`LicenseStore` stores `sha256(key)` plus a display `prefix` in `data/licenses.json`; the plaintext
key appears only in the `POST /api/admin/licenses` response. `reserve` marks a key pending during
registration, `commitReservation` activates it with `expiresAt`, `releaseReservation` rolls back
a failed registration. `redeem` is the one-shot direct path. Revoking by `id` or `prefix` flips
the key to revoked and writes `revoked: true` into the bound account's license snapshot.

**Entitlement.** `LicenseStore.entitlement(user)` reads the account's snapshot at request time:
missing → inactive, `revoked` → inactive, `expiresAt <= now` → inactive, else active (lifetime
has no `expiresAt`). In `license` mode a signed-in non-owner without an active entitlement keeps
`/api/auth/*` (so the console can show the renewal message) but every other `/api/*` answers
`402 { ok:false, error, code:"LICENSE_INACTIVE" }`, and `/ws` closes `1008 "license inactive"`
on handshake and on the next broadcast. The owner is never gated. (In `open`/`closed` modes the
gate is off: `SPECTRE_ACCESS !== "license"` passes every signed-in account.)

**Dashboard.** The owner sees `#licenses-card` in the **system** tab: access-mode badge, live
stats, plan selector (`day`/`week`/`month`/`lifetime`), count (1–100), optional note, mint
button, one-shot plaintext `#license-keys` output, and the ledger list (`#license-list`) with a
revoke control per row. Non-owners never see the card and get `403` from the admin routes.
Register tab shows `#auth-license-field` when `/api/auth/status` reports `licenseRequired`
(i.e. `license` mode, owner exists); the submitted key travels as `licenseKey`.

**Owner provisioning (v1.2.9).** The owner-only **admin** tab also carries two cards that
work without leaving the panel: `#admin-create-card` creates an account that already has
access (`POST /api/admin/users/create`, `AuthStore.adminCreate` — username, password ≥ 6,
optional display name, plan default `lifetime`, role default `operator`; the license snapshot
`{ plan, days, expiresAt, keyPrefix: "admin-create", revoked: false }` is attached at
creation, no session is minted for the caller, the 20-account cap and duplicate check still
apply, and the holder signs in later with the handed credentials) and `#admin-keys-card`
mints access keys (`POST /api/admin/licenses`, 1–100 keys, plan, optional note) and shows the
one-shot plaintext output in `#admin-key-keys`. Both plan selects are synced from the server
plan list (`syncAdminPlanSelects`).

**Limits.**
- One key, one account. A redeemed key cannot be reused; the owner mints a new one.
- Revocation cuts live sockets on the next state broadcast (≤ 80 ms throttle) and flips the
  snapshot, so a revoked operator cannot keep using an open tab.
- `licenses.json` is mode `0600`, atomic temp-file + rename, like `users.json`. Back it up with
  `users.json` — losing it invalidates every unused key.
- There is no payment processor here: the vault is the entitlement ledger; money changes hands
  outside the app.

---

## 15. Landing + console shell

**Does.** Gives the signed-out visitor a product page and the signed-in operator a compact
four-tab console (`play`, `bots`, `system`, owner-only `admin`).

**Premium motion (v1.2.11).** `dashboard/styles.css` closes with one restrained motion
block: `rise-in` stagger on the hero copy and auth card, a one-pass sheen on buttons and
the pricing flag, a slow specimen sweep, a breathing online dot, hover lifts on buttons /
pricing columns / specimen / steps, `panel-in` entrance on the active console panel, and
scroll-linked `view-rise` on section blocks under `@supports (animation-timeline: view())`.
Every animation is gated behind `@media (prefers-reduced-motion: no-preference)` (the
global reduce rule earlier in the file kills all animation/transition outright), the
palette stays strictly grayscale (r === g === b), and no new tabs, ids, scripts or
dependencies were added — asserted by `tests/dashboard.test.js`.

- `#landing` renders while `body.auth-locked` (signed out); `#auth-screen` sits in its hero
  (login / register tabs, license field when required). `#landing-enter` and `#have-key-link`
  call `focusAccess()` → scroll the auth card into view and focus `#auth-username`.
- Signed in, `#console-tabs` switches `.panel[data-panel="play|bots|system|admin"]`:
  `play` = lock on / main / question / flooder / log; `bots` = flooder roster + reaction feed;
  `system` = modules, settings, oracle, recon, owner vault, account; `admin` = owner
  provisioning + key mint cards (owner only, `hidden` for operators).
- `setPanel(name, { focus })` flips the active tab (`aria-selected`), `hidden`, and
  `location.hash` (`#play` / `#bots` / `#system` / `#admin`); `wireTabs()` applies an
  initial hash. The fourth tab `admin` is owner-only and starts `hidden`.
- **Premium motion (v1.2.11, CSS only).** `dashboard/styles.css` ends with one motion
  block: keyframes `rise-in`, `view-rise`, `fade-in`, `panel-in`, `modal-in`, `faq-in`,
  `specimen-sweep`, `status-pulse`, `dot-breathe`, `flag-sheen`; hover/focus lifts on
  buttons, specimen, step numbers, index rows, pricing columns, FAQ, auth box and
  console rows. Every decorative animation sits inside
  `@media (prefers-reduced-motion: no-preference)`; the scroll-linked `view-rise`
  block is additionally inside `@supports (animation-timeline: view())` so browsers
  without scroll timelines show the content at rest. The existing global
  `prefers-reduced-motion: reduce` rule still kills all animation/transition/smooth
  scroll. `styles.css` stays strictly grayscale; `tests/dashboard.test.js` asserts the
  keyframes, the reduced-motion gate, and that the pass added no tabs or ids.
- The old sidebar views, command palette, and tutorial dialog were removed. All ids the tests
  rely on are listed in `ARCHITECTURE.md` → DOM contract.

---

## 16. Disguise mode (stealth)

**Does.** One press on `#stealth-btn` repaints the viewport as the real Kahoot! player UI so a
glance from the next seat sees a student playing Kahoot, not a console.

- Controller: `dashboard/stealth.js` → `initStealth(getSnapshot)` → `{ enter, exit, toggle,
  refresh, active }`. `app.js` obtains the module via a dynamic import of
  `./stealth.js?v=<meta name="spectre-stealth">` with a no-op fallback.
- Rendering: builds the join screen (PIN + nickname) and the live game screen (question text,
  four coloured tiles with shapes, countdown ring, score, progress, status) from the snapshot
  when a game is in flight, else falls back to the `kahoot.it`-style join card.
- Exit: `#stealth-exit` (faint corner button) or a **capture-phase** `keydown` Escape listener
  registered only while active. There is no other keyboard shortcut.
- Chrome swap: while active the tab `title` becomes `Kahoot!` and the favicon a purple `K`;
  both restore on exit.
- Style isolation: all colours live in `dashboard/stealth.css` (`#46178f`, `#e21b3c`, `#1368ce`,
  `#d89e00`, `#26890c`, white cards), loaded on demand; `styles.css` remains strictly
  grayscale and the test suite enforces that. `body.stealth-on` hides the console layers.
- Cache: `server/assets.js` pins `stealth.js` by hash in the `<meta name="spectre-stealth">` tag
  (read by `app.js` before the dynamic import) and pins the `stealth.css` link with `?v=<hash>`
  inside `renderDashboardIndex`, so an edit to either bypasses Cloudflare's 4-hour static cache.

---

## Operational notes

**Bind.** The server listens on `127.0.0.1:4242` by default (`config.host`, `config.port`,
overridable with `SPECTRE_HOST` / `SPECTRE_PORT`). Keep it on loopback. The HTTP API is behind
the local-account auth gate (scrypt accounts, session cookie, same-origin + JSON-body guards,
rate limits — see `docs/SECURITY.md`); `--no-auth` removes it. Binding `0.0.0.0` publishes the
console to the LAN — do not do that without TLS and the auth gate intact.

**Hosted deployment.** Off-PC is first-class: `render.yaml` (Render Blueprint: `SPECTRE_HOST=0.0.0.0`,
`SPECTRE_DATA=/var/data`, `SPECTRE_ACCESS=license`, `SPECTRE_TRUST_PROXY=1`, `NODE_VERSION=22`,
1 GB disk) or `deploy/Dockerfile` (`node:22-alpine`, non-root `node` user, `VOLUME /var/data`,
healthcheck `/api/health`) with `deploy/docker-compose.yml`. The Dockerfile deliberately does
not bake `SPECTRE_TRUST_PROXY`: set it to `1` only when exactly one TLS-terminating proxy /
tunnel fronts the container, otherwise clients can spoof `X-Forwarded-For` to dodge per-IP
limits. Render sets `RENDER=true`, which turns the trust-proxy hop on automatically.

**State mirror (free plan / ephemeral disk).** `server/state-sync.js` mirrors `users.json` and
`licenses.json` to a private GitHub repo's Contents API when `SPECTRE_STATE_REPO=owner/name` and
`SPECTRE_STATE_TOKEN=<token with Contents read/write>` are set. Boot fills missing local files
from the repo (a local copy always wins; corrupt remote JSON is refused); every `AuthStore` /
`LicenseStore` save queues an upload (`GET sha → PUT`, one 409 retry, identical content skipped).
Without both variables the mirror is a no-op. `tests/state-sync.test.js` covers gating, restore,
sha-aware push, 409 retry, and the store hooks.

**Access + auth env.** `SPECTRE_ACCESS=license|open|closed` (default `license`),
`SPECTRE_SIGNUPS=open` (legacy alias), `SPECTRE_AUTH=off` (`--no-auth`), `SPECTRE_DATA`,
`SPECTRE_HOST`, `SPECTRE_PORT` (`PORT` honoured). `data/` holds `users.json` and
`licenses.json`; sessions are in-memory and reset on restart. Rate limits: global 1500/min,
auth routes 60/15 min per IP, sign-in/register 40/5 min per IP, console API 600/min,
per-(account, IP) lockout 5 failures → 15 min, per-IP failure budget 20 failures across
all usernames → 15 min, session cap 16 per account. Server socket bounds (v1.2.11):
`headersTimeout` 15 s, `requestTimeout` 30 s, `maxHeadersCount` 100, and the query parser
is `simple` (no nested-object query strings).

**State mirror (`server/state-sync.js`).** Hosts with an ephemeral filesystem (Render free plan,
containers without a volume) lose `users.json` and `licenses.json` on every restart. Set
`SPECTRE_STATE_REPO=owner/name` (a PRIVATE GitHub repo) plus `SPECTRE_STATE_TOKEN` (Contents
read/write) and the server: pulls any missing local file at boot before the stores load (a
valid-JSON check guards the restore, local files always win), and pushes each file after every
`AuthStore`/`LicenseStore` save through `onPersist` callbacks. Pushes are serialized per file,
skip unchanged content, send the current blob sha, and retry once on a 409 sha conflict. Without
both variables the module is a disabled no-op (local disk only). The boot banner shows
`state github <repo>` when active.

**Rate limits for recon.** Defaults are `concurrency: 8`, `delayMs: 60` between request
starts. Keep concurrency at or below 8 and the delay at or above 50 ms; a `429` means back
off, not retry harder. Cap ranges to what you can read — the response streams every found PIN
and the dashboard renders all of them. Always keep the abort path (`POST /api/recon/stop`)
reachable; a scan holds its `signal` until it exits.

**User-agent rotation.** One UA per session, drawn from a small pool of current desktop Chrome
strings (the default is the Chrome 129 Windows string in `config.userAgent`). Rotate between
sessions — new bot, new UA — never mid-session: the login `content` echoes the UA that made
the reserve, and a mismatch between the reserve client and the login client is a fingerprint.
Bots in one flood should not all share a single UA.

**Reconnect behavior.** A closed socket is terminal for that session id. `autoRejoin` runs the
full chain again (reserve → solve → handshake → login) with backoff, regenerates the name once
if the server reports a duplicate, and gives up when the target changes or `game_over` has
been seen. Bots do not rejoin; they go `dead` and stay in `bots[]` so the counts remain
truthful. Rejoining costs the score — a rejoin is a new player to the server.

**Answer timing.** Every send is clamped to land before `endsAt`. A publish after `question_end`
is accepted by the socket and ignored by the game, with no error to catch, so the local guard
is the only guard. `questionIndex` in the answer packet is the game block index — using the
quiz array index there produces a valid-looking publish that scores nothing.

**Caps.** `maxBots` clamps at `1..500` (default `100`), `joinDelayMs` at `0..5000`,
`delayMinMs` at `0..10000`, `delayMaxMs` at `0..15000`, `accuracy` at `0..100`. Values outside
those ranges are clamped by `server/config.js` with a warning, not rejected.
