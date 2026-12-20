# SPECTRE — Player Protocol Reference (kahoothack.cv)

Engineering reference for the Kahoot player path implemented in `server/kahoot/`.
**Verified December 2026** against the live player at `kahoot.it` / `play.kahoot.it`
and the controller bundle at `assets-cdn.kahoot.it/controller/v2/assets/`.
Every endpoint, header, frame, and field below is what the implementation actually sends
or expects. Nothing here is speculative; where a server shape is undocumented it is marked
as such and the code path is described instead of guessed.

Re-verify with §11 before trusting any constant after a Kahoot deploy.

---

## 0. Flow at a glance

| # | Stage | Transport | Produces | Module |
|---|-------|-----------|----------|--------|
| 1 | Reserve session | `GET https://kahoot.it/reserve/session/{pin}/?{ts}` | `x-kahoot-session-token`, challenge text | `challenge.js` |
| 2 | Solve challenge | local arithmetic + XOR | ASCII session id (UUID-shaped) | `challenge.js` |
| 3 | Handshake | `wss://play.kahoot.it/cometd/{pin}/{sessionId}` | `clientId` | `cometd.js` |
| 4 | Subscribe | same socket | membership in 3 service channels | `cometd.js` |
| 5 | Login | publish `/service/controller` | `loginResponse`, `status: ACTIVE` | `session.js` |
| 6 | Play | publish answers, receive packets | score, ranks, correct choices | `session.js` |

The session id from stage 2 is bound to the token from stage 1 and to the socket in stage 3.
There is no way to reuse a session id across a reconnect: a new socket requires a new reserve.

---

## 1. Constants

| Constant | Value | Where it lives |
|----------|-------|----------------|
| Reserve base | `https://kahoot.it/reserve/session` | `reserveBase` option of `reserveSession` |
| Socket base | `wss://play.kahoot.it/cometd` | URL built by `session.js`, handed to `CometD` |
| `host` field in packets | `kahoot.it` | `session.js` |
| Default UA | `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36` | `config.userAgent` |
| Request timeout | `12000 ms` | `CometD` `timeoutMs`, `reserveSession` `timeoutMs` |
| Bayeux version / minimum | `1.0` / `0.9` | handshake frame |
| Service channels | `/service/controller`, `/service/player`, `/service/status` | `session.js` |
| Challenge modulus | `77` | `decodeChallengeMessage` |
| Challenge char base | `48` | `decodeChallengeMessage` |
| Session id bounds | printable ASCII, length `16..128` | `solveChallenge` |

Tests override the two bases through `opts.reserveBase` and the `CometD` URL argument; the
mock server in `tests/helpers/mockKahoot.js` relies on exactly that. No environment variable
changes these — a changed endpoint is a code change plus a test change.

---

## 2. Reserve

```
GET https://kahoot.it/reserve/session/{pin}/?{Date.now()}
```

- `{pin}` is the game PIN as digits (`6–8` digits; `pins.js` scans that width).
- The trailing slash and the cache-buster query are both required by the endpoint. The value
  is a millisecond timestamp; anything unique per request works, but `Date.now()` is what the
  implementation sends.
- No cookies, no auth, no body.

Responses:

| Status | Body | Meaning | Code |
|--------|------|---------|------|
| `200` | JSON `{ "challenge": "<string>", ... }` | PIN exists, challenge issued | continue to §3 |
| `404` | `Not found` (plain text) | PIN does not exist / game closed | `KahootError('PIN_NOT_FOUND')` |
| `400` | any | PIN malformed or rejected | `KahootError('RESERVE_FAILED')` |
| `5xx` / network error | any | upstream fault | `KahootError('RESERVE_FAILED')` |

Response headers captured on `200`:

| Header | Use |
|--------|-----|
| `x-kahoot-session-token` | base64 blob; XOR operand in §3.4. Required — a 200 without it is `CHALLENGE_INVALID`. |
| `x-kahoot-gameserver` | optional host; when present it is preferred over the default socket host. `null` when absent. |

```bash
curl -i "https://kahoot.it/reserve/session/1234567/?1734300000000"
```

`reserveSession(pin, opts)` returns `{ pin, token, challenge, gameserver, status }` and throws
`KahootError` with `.code` set to one of `PIN_NOT_FOUND | RESERVE_FAILED | CHALLENGE_INVALID`.
`validatePin(pin, opts)` is the same request reduced to `{ valid, status }` — it never throws
on a 404, and it is what `probePin` wraps.

---

## 3. Challenge math

The challenge body is JavaScript source. Two fragments matter and nothing else is evaluated.

```
offset = <arithmetic expression>;
...
return this, '<message>';
```

### 3.1 Offset

`evaluateOffset(expression)` parses the captured text with a tokenizer limited to:

- decimal integers and floats (`12`, `0.5`)
- `+  -  *  /  %`
- parentheses, unary minus
- whitespace

Identifiers, property access, calls, strings, and brackets are rejected — the expression is
never handed to `eval` or `Function`. A rejected expression is `CHALLENGE_INVALID`.

Observed expressions are non-negative, but the arithmetic can produce a negative value. The
reference form is:

```js
const mod = ((value % 77) + 77) % 77; // normalize before adding 48
```

Using the raw `%` on a negative operand yields a negative code point and a corrupt solution.

### 3.2 Message

Captured with the `this, '<message>'` fragment. The message is an arbitrary printable string
of variable length — do not assume hex, do not assume a fixed width.

### 3.3 Solution

For each character index `i` (0-based) and code point `c`:

```
solution[i] = String.fromCharCode(((c * i + offset) % 77) + 48)
```

Character `i = 0` therefore always yields `offset % 77 + 48`, independent of the message.

### 3.4 Session id

```
plain     = Buffer.from(tokenB64, "base64").toString("latin1")   // bytes, one char each
sessionId = plain[i] XOR solution[i mod solution.length]          // solution cycled
```

The XOR is byte-wise over the token plaintext; the solution repeats until the token is
exhausted. Output must be printable ASCII in `0x20..0x7E`, length `16..128`. Anything else is
`CHALLENGE_INVALID` — a wrong offset, wrong message capture, or stale token all land here, so
treat this validation as the single check that the whole stage worked.

If `Buffer.from(..., "base64")` yields an empty buffer, the token was base64url; normalize
`-`→`+`, `_`→`/` and re-pad before decoding.

### 3.5 Worked example

Inputs:

| Input | Value |
|-------|-------|
| Offset expression | `10 + 24` |
| Evaluated offset | `34` |
| Message | `4f2a9c` |
| Session token (base64) | `ZwlZJHgQYApEeH4XZkZdJ3xLfwlfIH5eYgheJHoXa1kIdX5L` |

Per-character solution:

| i | ch | code | `code * i` | `+ offset` | `% 77` | `+ 48` | out |
|---|----|------|-----------|-----------|--------|--------|-----|
| 0 | `4` | 52 | 0 | 34 | 34 | 82 | `R` |
| 1 | `f` | 102 | 102 | 136 | 59 | 107 | `k` |
| 2 | `2` | 50 | 100 | 134 | 57 | 105 | `i` |
| 3 | `a` | 97 | 291 | 325 | 17 | 65 | `A` |
| 4 | `9` | 57 | 228 | 262 | 31 | 79 | `O` |
| 5 | `c` | 99 | 495 | 529 | 67 | 115 | `s` |

Solution: `RkiAOs`.

Token plaintext (hex, from the base64 above):
`67 09 59 24 78 10 60 0a 44 78 7e 17 66 46 5d 27 7c 4b 7f 09 5f 20 7e 5e 62 08 5e 24 7a 17 6b 59 08 75 7e 4b`

XOR with `RkiAOs` cycled:

| token | `0x67` | `0x09` | `0x59` | `0x24` | `0x78` | `0x10` | … |
|-------|--------|--------|--------|--------|--------|--------|---|
| key | `R 0x52` | `k 0x6b` | `i 0x69` | `A 0x41` | `O 0x4f` | `s 0x73` | … |
| out | `0x35 5` | `0x62 b` | `0x30 0` | `0x65 e` | `0x37 7` | `0x63 c` | … |

Full result: `5b0e7c2a-91d4-4f38-b6a1-0c7e5d92a418` — printable, 36 chars, UUID-shaped, passes
validation. This exact triple (token, challenge, session id) is the round-trip vector the
challenge test should reproduce.

Reference solve:

```js
const plain = Buffer.from(tokenB64, "base64").toString("latin1");
let out = "";
for (let i = 0; i < plain.length; i++) {
  out += String.fromCharCode(plain.charCodeAt(i) ^ solution.charCodeAt(i % solution.length));
}
```

---

## 4. CometD transport

### 4.1 URL

```
wss://play.kahoot.it/cometd/{pin}/{sessionId}
```

`{sessionId}` is the ASCII id from §3.4, not the base64 token. When `x-kahoot-gameserver`
was returned by the reserve, the socket host is that value; otherwise the host above.

### 4.2 Frame grammar

- Every outbound frame is a JSON **array**, even when it holds one message.
- `id` is a **string**, unique per connection and increasing. Ordering only has to be
  monotonic; the literal values in the examples below are illustrative.
- Inbound frames are arrays too. Each entry carries `channel` and, for service traffic,
  `data`. Malformed entries are dropped, never thrown.

### 4.3 Handshake

```json
[{"id":"1","version":"1.0","minimumVersion":"0.9","channel":"/meta/handshake",
  "supportedConnectionTypes":["websocket"],"advice":{"timeout":60000,"interval":0}}]
```

Reply arrives on `/meta/handshake` with `successful: true` and a `clientId`. A
`successful: false` reply, a timeout (`timeoutMs`, 12 s), or a socket close during handshake
is a failed connect — the caller re-reserves rather than retrying the handshake on the same
socket.

### 4.4 Subscribe

One frame per channel; a single batched array of three is also valid Bayeux and is what the
implementation may emit:

```json
[{"id":"2","channel":"/meta/subscribe","subscription":"/service/controller","clientId":"<cid>"}]
[{"id":"3","channel":"/meta/subscribe","subscription":"/service/player","clientId":"<cid>"}]
[{"id":"4","channel":"/meta/subscribe","subscription":"/service/status","clientId":"<cid>"}]
```

A subscribe reply with `successful: false` is treated as a failed connect: without
`/service/controller` the login never lands, so the join fails rather than half-succeeding.

### 4.5 Connect loop

```json
[{"id":"5","channel":"/meta/connect","clientId":"<cid>","connectionType":"websocket"}]
```

Bayeux long-polling semantics apply even over a websocket: **after every** `/meta/connect`
reply, send the next connect frame with a fresh id. Stop the loop only on `close()`. A
connect reply carrying `advice.timeout` is a server hint; the client keeps its own
`timeoutMs` guard and treats an expired guard as a dead socket.

### 4.6 Publish

```json
[{"id":"6","channel":"/service/controller","data":{ "type": "login", "gameid": 1234567 },
  "clientId":"<cid>"}]
```

`publish(channel, data)` resolves when the frame is acked (or the request times out) and
rejects on timeout or close. Pending requests are held in a map keyed by Bayeux `id` and
rejected wholesale when the socket closes.

### 4.7 Inbound dispatch

Service messages arrive as:

```json
{"channel":"/service/controller","data":{ "...packet..." }}
```

`data` may be an **object or a JSON string** — parse when it is a string, use as-is when it
is an object, drop it when it is neither. Only these channels are dispatched to
`session.js`: `/service/controller`, `/service/player`, `/service/status`. All other
`/meta/*` traffic is consumed by `cometd.js` (handshake reply, connect replies, acks) and
never reaches the session layer.

### 4.8 Two id namespaces — the classic bug

| Field | Type | Scope | Example |
|-------|------|-------|---------|
| `id` at frame top level | string | Bayeux message id | `"6"` |
| `id` inside `data` | number | Kahoot packet id | `45` |

They are unrelated. Sending the packet id as the Bayeux id, or vice versa, produces a
silently ignored publish: the frame is acked, the game never reacts.

---

## 5. Login

Publish to `/service/controller`:

```json
{
  "type": "login",
  "gameid": 1234567,
  "name": "player name",
  "host": "kahoot.it",
  "content": "{\"device\":{\"userAgent\":\"Mozilla/5.0 ...\",\"screen\":{\"width\":1920,\"height\":1080}}}"
}
```

- `gameid` is the numeric PIN — the same digits used in the reserve path, as a number.
- **No `id` field.** Login is the one controller packet without one.
- `content` is a JSON **string**, not an object. Serializing it as an object is accepted by
  nothing and the login stalls.
- `name` is capped at 15 visible characters by `names.js`; the server rejects duplicates and
  may reject reserved words.

On `loginResponse`, publish the namerator acknowledgement exactly once per login:

```json
{"id":16,"type":"message","gameid":1234567,"host":"kahoot.it",
 "content":"{\"usingNamerator\":false}"}
```

Then emit `login` with the raw `loginResponse` payload. The response is stored unparsed
because its identity fields vary; `main.playerId` is taken from it when present.

Lobby confirmation is a `status` packet whose content/status is `"ACTIVE"`. Until that
arrives the player is connected but not in the lobby; `main.connected` flips on the socket,
`target.status` flips to `lobby` on `ACTIVE`.

---

## 6. Answer

```json
{
  "id": 45,
  "type": "message",
  "gameid": 1234567,
  "host": "kahoot.it",
  "content": "{\"type\":\"quiz\",\"choice\":0,\"questionIndex\":3}"
}
```

| Field | Meaning |
|-------|---------|
| `choice` | 0-based index into the question's choice array |
| `questionIndex` | **game block index**, i.e. `gameBlockIndex` from `question_start` — *not* the quiz array index |
| `id` | packet id, incremented per publish (45 is the first answer in the reference flow) |

Timing: send after `question_start` and before the window closes. The window is
`timeAvailable` seconds from `question_start`; `session.js` records `startedAt`/`endsAt` on the
state's `question` slice and refuses to send past `endsAt`. A publish that arrives after
`question_end` is accepted by the socket and ignored by the game — there is no error to catch,
so the guard has to be local.

Surveys have no correct choice; `question_end` returns an empty `correctChoices`. Sending a
choice is still valid.

### 6.1 Reaction (id 47)

Derived from the live controller v2 bundle (`assets-cdn.kahoot.it/controller/v2/assets/controller-*.js`):
`fromControllerActions.submitReaction = defineControllerMessage()(SUBMIT_REACTION, 47)`, published
on `/service/controller` with `content = JSON.stringify({ reactionType })`.

```json
{
  "id": 47,
  "type": "message",
  "gameid": 1234567,
  "host": "kahoot.it",
  "content": "{\"reactionType\":\"Heart\"}"
}
```

| Field | Meaning |
|-------|---------|
| `id` | packet id `47` (`REACTION_PACKET_ID` in `session.js`) |
| `reactionType` | one of the controller's `ReactionType` enum values |

`ReactionType` enum (full set accepted by `KahootSession.react()`):

`ThumbsUp`, `Clap`, `Heart`, `Haha`, `Wow`, `Thinking`, `Popper`, `Trophy`, `Flame`, `Victory`

The bundle's quick-reaction tray (`limitedReactions`) is the first six; `Popper`, `Trophy`,
`Flame`, `Victory` are the remaining enum members. The separate id-48 emote packet carries
`{ emoteType }` instead and is not needed for reactions.

**Anti-spam cooldown.** The controller rate-limits reactions client-side before the server sees
them: `createCooldownSelectors(reactionsSelector, { maxPlayerRate: 25/1e3 })`, with
`defaultPunishSpamTimeWindow = 1e4`, `defaultPunishmentPerSpam = 5e3`,
`defaultWorstCaseControllerInterval = 1e4`. The cooldown scales with the number of connected
players (`controllerEstimateCount / (maxPlayerRate / 2) - lastInterval` — ≈2.4 s at 30 players),
and exceeding the sustained rate is punished for `10 s + 5 s × (min(spamCount, 3) - 1)`. Because
the game-wide budget is fixed (`maxPlayerRate / 2` = 12.5 reactions/s) and extra bots also raise
`N`, adding bots never raises throughput — it only shrinks each bot's share. The bot spammer
therefore runs one `ReactionDirector` (`server/reactions.js`): it estimates `N` as
`max(bots + max(6, bots) + main, ceil(observedRank × 1.08))`, gives every bot the fair-share
cooldown `N / 12.5 s × 1.15` with a fixed 0.95–1.10× jitter, and paces the fleet through a
one-second token bucket (burst on attach, then steady). The least-recently-reacted eligible bot
reacts next, emoji come from `pickReactionType` (no back-to-back repeat, a rotating 3-type trend
set weighted 4×), and failed sends back off 600 ms → 4000 ms. The published `reactions` state
slice carries `active`, `bots`, `playerEstimate`, `ratePerSec`, `cooldownMs`, and `trend`.

---

## 7. Server packets

Dispatched on `data.type`. Unknown types are ignored and logged at `debug`.

| `type` | Content fields | Session event | Used for |
|--------|----------------|---------------|----------|
| `game_start` | `gameBlockCount`, `extensiveMode`, `kahootLangIsRTL`, `upcomingGameBlockData` | `gameStart` | `question.total`, target status → `live` |
| `question_ready` | `gameBlockIndex`, `totalGameBlockCount`, `timeAvailable`, `numberOfChoices`, `questionIndex`; the live payload also carries `title`, `description`, `type`, `layout`, `choices[{ answer, correct }]` | `questionReady` | pre-arm, live key absorb, calibration pair |
| `question_start` | `gameBlockIndex`, `totalGameBlockCount`, `timeRemaining`, `timeAvailable`, `numberOfChoices`, optional `questionIndex`; may carry the same full payload (`title`, `choices`) | `questionStart` | open the answer window, live key absorb |
| `question` | `questionIndex`, `gameBlockIndex`, `getReadyTimeRemaining`; the live question payload also carries `title`, `type`, `choices[{ answer, correct }]`, `totalGameBlockCount`, `timeAvailable`, `timeRemaining` | `questionRaw` | question text/choices + **correct flags**, late-key answer, calibration pair |
| `question_end` | `rank`, `totalScore`, `isCorrect`, `correctChoices` (reveal-ranking packets may also carry `quizId`, `quizTitle`) | `questionEnd` | reveal learn, score/rank update, quiz identity capture |
| `game_over` | `rank`, `quizTitle`, `quizId`, `correctCount`, `incorrectCount`, `totalScore` | `gameOver` | final report, stop modules, `quizId` / quiz title capture |
| `loginResponse` | raw; identity fields vary | `login` | `main.playerId`, namerator ack |
| `status` | content/status may be `"ACTIVE"` | `lobby` | lobby confirmation |

### 7.1 The live question payload carries the key

The controller bundle builds its question board from the `question_ready` / `question_start` /
`question` payload. Its reducer (`reduceNewQuestionDataPayload`) copies `title`, `description`,
`type`, `layout`, `choices`, `numberOfChoices`, `gameBlockIndex`, `totalGameBlockCount`,
`timeAvailable`, `timeRemaining` verbatim, and `QuizBoard` reads `choices[i].correct` to score
the player's pick. **Each choice is `{ answer: string, correct: boolean }`** — the correct flag
is part of the player-visible packet, so the game stream itself is the answer key. No quiz
lookup is needed to answer.

`server/kahoot/livekey.js` extracts this (`extractLiveQuestion`, `mergeLiveQuestion`,
`extractQuizIdentity`):

- Unwraps a `payload` wrapper when present; reads `choices` or `answers`; `choiceTextOf` takes
  `answer` (or `text` / `label` / `title`); `isCorrectChoice` accepts only `correct === true`,
  `correct === 1`, `correct === "true"`, or `isCorrect === true` — a truthy label or missing
  field is not a correct answer.
- Returns `{ blockIndex, questionIndex, title, description, type, choices: [{ index, text,
  correct }], correct, numberOfChoices, timeAvailable, timeRemaining, totalGameBlockCount,
  pointsMultiplier, quizId, quizTitle }` or `null`.
- `mergeLiveQuestion(prior, incoming)` lets the newer packet win while unioning choices and
  correct indices, so a `question_ready` payload with choices followed by a `question_start`
  with only indices keeps both.
- Packet order varies live. Whichever of `question_ready` / `question_start` / `question`
  delivers the key, the engine absorbs it. If `question_start` opens the window first with no
  key, the engine holds the block (`pendingMain` / bot `pendingBlock`) and answers as soon as
  the key packet lands if the window still has time — it never guesses.
- `extractQuizIdentity` scans a packet depth-first and only trusts keys named `quizId` /
  `kahootId` / `quizuuid` (exact UUID shape) and `quizTitle` / `kahootTitle`. Unrelated UUIDs
  (`organisationId`, `hostId`, `themeId`) are ignored.

`correctChoices` on `question_end` is an array of 0-based indices, `isCorrect` is a boolean for
the answer this player sent. It remains the reveal-time confirmation and the fallback learn path;
with the live payload it is no longer the only source of correct answers.

---

## 8. Oracle endpoints (optional pre-load)

The live stream is the primary key (§7.1). These three public REST calls are an optional
pre-load / fallback for keys ahead of a game. Only `choices[].correct === true` marks a correct
choice — a truthy `correct` string, a `1`, or a missing field is not a correct answer.

| Purpose | Request | Response |
|---------|---------|----------|
| Quiz by UUID | `GET https://play.kahoot.it/rest/kahoots/{uuid}` | `{ uuid, title, questions: [{ type, question, time, choices: [{ answer, correct }] }] }` |
| Search | `GET https://create.kahoot.it/rest/kahoots?query={q}&limit={n}` | `{ entities: [{ card: { uuid, title, description, cover } }] }` |
| PIN → quiz | `GET https://kahoot.it/rest/challenges/pin/{pin}` | undocumented shape; deep-scan for a UUID string and title-like keys; `null` on `400`/`404` |

```bash
curl -s "https://play.kahoot.it/rest/kahoots/0f7a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b" | head -c 600
curl -s "https://create.kahoot.it/rest/kahoots?query=capital%20cities&limit=8"
curl -s -i "https://kahoot.it/rest/challenges/pin/1234567"
```

Normalization (`normalizeQuiz`) maps the response to:

```js
{ quizId, title, questionCount,
  questions: [{ index, type, text, time, choices: [{ index, text, correct }], correct: [indices] }] }
```

- `index` is the array position, 0-based — this is the `questionIndex` the game reports.
- `correct` is derived from `choices[].correct === true` only.
- `404` throws `Error` with `.code = "QUIZ_NOT_FOUND"`.
- Search results are trimmed to `{ uuid, title, description, cover }`; `limit` defaults to 8.
- PIN resolution is best-effort by design: the challenge endpoint's shape is not published,
  so the scanner walks the JSON for a UUID-shaped string and a title-like key and returns
  `null` rather than throwing when the shape moves.

---

## 9. Block-index calibration

The game reports two different indices for the same question:

| Index | Source | Meaning |
|-------|--------|---------|
| `gameBlockIndex` | `question_start`, `question_ready`, `question` | position in the **game**, including intro/score blocks |
| `questionIndex` | `question_ready`, `question`, sometimes `question_start` | position in the **quiz array** |

Answers must be addressed by `gameBlockIndex`. The oracle is keyed by quiz array index. The
mapping between them is the calibration:

```
offset = gameBlockIndex - questionIndex     // default 0, learned
```

Rules:

1. Every packet carrying **both** indices is a calibration sample (`question_ready`,
   `question`, `question_start` when it includes `questionIndex`).
2. A sample is only accepted when `offset = blockIndex - questionIndex` is a non-negative
   integer. Intro blocks are the usual source of a positive offset; a negative value means
   one of the fields was misread, and the sample is dropped.
3. `learn({ blockIndex, questionIndex, correctChoices })` stores `correctChoices` under
   `blockIndex` — never under `questionIndex`. That is what makes a learned key survive an
   offset change between games.
4. Re-calibration is monotonic within a game: once samples agree, a lone later disagreement
   is ignored until it repeats. A quiz reorder that changes the offset mid-game is not a
   supported case.

Resolution ladder used when an answer is due. The engine's `resolveKey` checks the merged
live observation first, then falls through to `KeyMap.resolve`:

| Order | Source | Condition | Confidence | Report tag |
|-------|--------|-----------|------------|------------|
| 1 | `live` | live payload for this block/question has `correct[]` within `numberOfChoices` | `1` | `q-source: live` |
| 2 | `learned` | `learned.has(blockIndex)` | highest KeyMap | `q-source: learned` |
| 3 | `index` | quiz question at `questionIndex` exists | high | `q-source: index` |
| 4 | `index` | quiz question at `blockIndex - offset` exists | medium | `q-source: index` |
| 5 | `text` | normalized first 48 chars match a quiz question | lowest | `q-source: text` |
| 6 | `none` | nothing matched | `0` | `q-source: none` |

When the live payload carries choices, they override the display choices on the resolved key.
`resolveKey` / `KeyMap.resolve` return `{ correct, text, choices, source, confidence }`.
`source: "live"` is the normal PIN-only path; `source: "none"` with `blindGuess` off means the
engine waits for a key packet for the current block and sends nothing unless one arrives.

---

## 10. Failure modes

| Symptom | Cause | Code | Handling |
|---------|-------|------|----------|
| Reserve `404`, body `Not found` | PIN wrong, game closed, or host moved | `PIN_NOT_FOUND` | no retry; surface to operator, `target.status = "error"` |
| Reserve `400` | malformed PIN or rejected client | `RESERVE_FAILED` | one re-reserve with a fresh cache-buster, then fail |
| Reserve `200`, no `x-kahoot-session-token` | challenge gate changed | `CHALLENGE_INVALID` | fail; re-derive per §11 |
| Offset/message not found in challenge | challenge source shape changed | `CHALLENGE_INVALID` | fail; the regexes in `challenge.js` are the thing to fix |
| Session id non-printable or wrong length | stale token, wrong offset, wrong message slice | `CHALLENGE_INVALID` | re-reserve once (tokens expire), then fail |
| Handshake `successful: false` or no reply in 12 s | socket path or version changed | connect timeout | close socket, re-reserve, one retry |
| No `loginResponse` after login publish | `content` sent as object, duplicate name, name rejected | login timeout | close, re-reserve, retry with a new name |
| Socket closes mid-game | server rotation, network, duplicate session | `close` event | `autoRejoin` path: re-reserve → re-solve → re-handshake → re-login |
| Answer acked, no score change | sent after `question_end`, or `questionIndex` used instead of `gameBlockIndex` | none — silent | enforce `endsAt` locally; verify index at §9 |
| `question_start` arrives with no `choices`/`correct` | the key packet (`question`/`question_ready`) has not landed yet, or the game type carries none | `source: "none"` | engine holds the block and answers when the key packet arrives inside the window; otherwise nothing is sent |
| Live payload has no `correct` flags | question variant (e.g. survey, or a game build that strips flags) | `source: "none"` | `question_end` reveal teaches the block for the rest of the game; a pre-loaded quiz or `blindGuess` is the fallback |
| Oracle `404` | UUID wrong or quiz private/deleted | `QUIZ_NOT_FOUND` | surface; live stream and learned key still work |
| PIN → quiz returns `null` | challenge endpoint shape moved or no quiz attached | `null` | surface; nothing to do — the live stream supplies the key |
| Everything `403`/`405` at reserve | endpoint drift or edge block | `RESERVE_FAILED` | re-derive per §11; do not retry-loop |

A failed stage never leaves a half-open session: `join()` closes the socket before rejecting,
and the pool marks the bot `dead` instead of failing the whole spawn.

---

## 11. Re-deriving constants when Kahoot changes

The protocol is stable in shape and unstable in detail. When a stage breaks, re-derive in this
order and change the constant, not the architecture.

1. **Reserve.** `curl -i` the reserve path with a live PIN. Confirm status, body prefix, and
   both `x-kahoot-*` headers. A different header name means `reserveSession` and
   `tests/challenge.test.js` both change.
2. **Challenge shape.** Dump the challenge text. Look for `offset = ...;` and
   `this, '...'`. If either fragment moved, update the two extractions in `challenge.js` and
   add the new sample to the test fixture generator (which brute-forces a message for a known
   solution, so it survives any message length).
3. **Socket URL.** Open `play.kahoot.it` in a browser with devtools on the Network/WS tab,
   join a game, copy the socket URL. Compare host, path prefix, and the `{pin}/{sessionId}`
   ordering. `session.js` builds this URL in one place.
4. **Bayeux frames.** From the same capture, read the handshake frame: `version`,
   `minimumVersion`, `supportedConnectionTypes`, `advice`. Then the subscribe channels. A new
   channel means `session.js` subscribes to it; a removed one means the packet that used to
   arrive there now arrives elsewhere.
5. **Packet fields.** Capture one full game: lobby, `question_ready`, `question_start`,
   `question`, `question_end`, `game_over`. Diff field names against §7 and check the live
   payload for `title` and `choices[].correct`. Renamed fields are read defensively
   (`content.gameBlockIndex ?? content.blockIndex`) rather than assumed; the live key
   extractor lives in `livekey.js` and is tested in `tests/pinonly.test.js`. Outbound
   reaction packets are re-derived from the same controller bundle: search for
   `submitReaction` → `defineControllerMessage()(SUBMIT_REACTION, <id>)` and the
   `ReactionType` enum, then update `REACTION_PACKET_ID` / `REACTION_TYPES` in `session.js`
   and `tests/reactions.test.js`.
6. **Oracle.** `curl` a known public quiz UUID and inspect `questions[].choices[].correct`.
   If `correct` becomes an index or a string, `normalizeQuiz` and `isCorrectChoice` change
   and nothing else does.
7. **Update this file and the tests in the same commit.** A protocol change that is not
   reflected in the worked example in §3.5 is not finished.

The probe tooling (`tools/probe.js`, `tools/keydump.js`) exists to make steps 1–5 mechanical:
probe walks reserve → solve → handshake and prints each stage's raw output; keydump prints
inbound service packets with their `data.type` and content so field drift is visible without a
browser.

---

## 12. Quick reference

```
GET  https://kahoot.it/reserve/session/{pin}/?{ms}
     -> 200 {challenge} + x-kahoot-session-token + x-kahoot-gameserver?
     -> 404 Not found

offset  = safeEval(offsetExpression)
solution[i] = chr(((msg[i] * i + offset) % 77) + 48)
sessionId   = xor(base64(token) as latin1, solution cycled)   // printable, 16..128

WSS  wss://play.kahoot.it/cometd/{pin}/{sessionId}
     /meta/handshake  {version:"1.0", minimumVersion:"0.9", supportedConnectionTypes:["websocket"]}
     /meta/subscribe  /service/controller | /service/player | /service/status
     /meta/connect    re-send after every reply
     /service/controller  publish {type:"login"|"message", gameid, host:"kahoot.it", content:"<json string>"}
     answer    id 45  content {"type":"quiz","choice":0,"questionIndex":3}
     reaction  id 47  content {"reactionType":"Heart"}   // ThumbsUp|Clap|Heart|Haha|Wow|Thinking|Popper|Trophy|Flame|Victory

live question payload  {title, type, gameBlockIndex, totalGameBlockCount, timeAvailable,
                        timeRemaining, numberOfChoices, choices:[{answer, correct}]}
                        -> the key comes from the stream; PIN only, no quiz lookup

GET  https://play.kahoot.it/rest/kahoots/{uuid}                  // optional pre-load
GET  https://create.kahoot.it/rest/kahoots?query={q}&limit={n}   // optional search
GET  https://kahoot.it/rest/challenges/pin/{pin}                 // best-effort identity
```
