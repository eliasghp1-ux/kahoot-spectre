// BotPool — concurrent, jitter-paced spawn/stop registry for Kahoot bot sessions.
// Implements the `server/kahoot/pool.js` contract in ARCHITECTURE.md (agent 07).

import { EventEmitter } from "node:events";
import { generateNames } from "./names.js";

/** Hard ceiling on bots created by one spawn call. @type {number} */
const MAX_BOTS_PER_SPAWN = 200;

/** Kahoot's visible-character budget for display names. @type {number} */
const MAX_NAME_VISIBLE = 15;

/** Statuses that still hold a live session slot. @type {Set<string>} */
const ACTIVE_STATUSES = new Set(["joining", "lobby", "live"]);

/** Zero-width code points that never count toward visible name length. */
const ZERO_WIDTH_PATTERN = /[\u200B-\u200D\u2060\uFEFF\uFE00-\uFE0F]/u;

/** Combining marks ride on their base glyph and add no visible width. */
const COMBINING_MARK_PATTERN = /\p{M}/u;

/** Dangling zero-width runes left at the end of a clipped string. */
const TRAILING_ZERO_WIDTH_PATTERN = /[\u200B-\u200D\u2060\uFEFF\uFE00-\uFE0F]+$/u;

/**
 * Count visible glyphs, ignoring combining marks and zero-width joiners.
 * @param {string} text
 * @returns {number}
 */
function visibleLength(text) {
  let visible = 0;
  for (const char of String(text ?? "")) {
    if (COMBINING_MARK_PATTERN.test(char) || ZERO_WIDTH_PATTERN.test(char)) continue;
    visible += 1;
  }
  return visible;
}

/**
 * Clip a string to at most `maxVisible` visible characters while keeping combining
 * marks and zero-width joiners attached to their base glyphs.
 * @param {string} text
 * @param {number} maxVisible
 * @returns {string}
 */
function truncateVisible(text, maxVisible) {
  if (!(maxVisible > 0)) return "";
  let clipped = "";
  let visible = 0;
  for (const char of String(text ?? "")) {
    if (COMBINING_MARK_PATTERN.test(char) || ZERO_WIDTH_PATTERN.test(char)) {
      if (clipped.length > 0) clipped += char;
      continue;
    }
    if (visible >= maxVisible) break;
    clipped += char;
    visible += 1;
  }
  return clipped.replace(TRAILING_ZERO_WIDTH_PATTERN, "");
}

/**
 * Wait for `ms` milliseconds; resolves immediately for non-positive delays.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Coerce a value to a finite number, falling back when it is not numeric.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function toFiniteNumber(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/**
 * Clamp a numeric value into an integer range.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback Used when `value` is not numeric.
 * @returns {number}
 */
function clampInt(value, min, max, fallback) {
  const numeric = Math.floor(toFiniteNumber(value, fallback));
  return Math.min(max, Math.max(min, numeric));
}

/**
 * Normalize anything thrown or emitted as an error into an Error with a message.
 * @param {unknown} failure
 * @param {string} fallbackMessage
 * @returns {Error}
 */
function normalizeError(failure, fallbackMessage) {
  if (failure instanceof Error) {
    return failure.message ? failure : new Error(fallbackMessage);
  }
  const text = typeof failure === "string" ? failure.trim() : failure == null ? "" : String(failure);
  return new Error(text || fallbackMessage);
}

/**
 * Pool of Kahoot bot sessions. Creates sessions through an injected factory,
 * joins them with staggered starts under a concurrency cap, mirrors session
 * events onto bot records, and closes them on demand.
 *
 * Events:
 * - `"bot"` `(record)` — emitted on every record creation and state change.
 * - `"error"` `({ id, error })` — emitted when a join or live session fails.
 * - `"empty"` `()` — emitted when `stop()` removes the last record.
 */
export class BotPool extends EventEmitter {
  /**
   * @param {object} options
   * @param {(args: { name: string, pin: string }) => Promise<object>} options.createSession
   *   Factory returning a session-like object with `join()`, `close()`, `answer()` and `on()`.
   * @param {(level: string, message: string, meta?: object) => void} [options.log]
   * @param {() => number} [options.random=Math.random]
   * @param {() => number} [options.now=Date.now]
   */
  constructor({ createSession, log, random = Math.random, now = Date.now } = {}) {
    super();
    if (typeof createSession !== "function") {
      throw new TypeError("BotPool requires a createSession({ name, pin }) function");
    }
    this._createSession = createSession;
    this._log = typeof log === "function" ? log : () => {};
    this._random = typeof random === "function" ? random : Math.random;
    this._now = typeof now === "function" ? now : Date.now;
    this._records = [];
    this._nextBotNumber = 0;
  }

  /**
   * Live array of the bot records currently held by the pool (active and dead,
   * excluding records removed by `stop()`). Do not reassign; read or iterate.
   * @returns {object[]}
   */
  get bots() {
    return this._records;
  }

  /** Number of bot records currently held by the pool. @returns {number} */
  get size() {
    return this._records.length;
  }

  /**
   * Spawn bots into a game PIN. `count` is clamped to 1..200. Names come from
   * `names` when given (trimmed, clipped to 15 visible characters, de-duplicated),
   * otherwise from `namePrefix` + 1-based index (falling back to styled
   * `generateNames` output when no prefix is supplied). Starts are staggered by
   * `joinDelayMs + random() * jitterMs` and at most `concurrency` joins are in
   * flight. Join failures mark the record `dead` and emit `"error"`; this method
   * always resolves with the records it created.
   *
   * @param {object} options
   * @param {number} options.count
   * @param {string} options.pin
   * @param {string[]|null} [options.names=null]
   * @param {string} [options.namePrefix="ghost"]
   * @param {number} [options.joinDelayMs=120]
   * @param {number} [options.jitterMs=80]
   * @param {number} [options.concurrency=6]
   * @param {string} [options.style="ghost"]
   * @returns {Promise<object[]>} the records created by this call
   */
  async spawn({
    count,
    pin,
    names = null,
    namePrefix = "ghost",
    joinDelayMs = 120,
    jitterMs = 80,
    concurrency = 6,
    style = "ghost",
  } = {}) {
    const total = clampInt(count, 1, MAX_BOTS_PER_SPAWN, 1);
    const chosenNames = this._buildNames({ count: total, names, namePrefix, style });
    const records = chosenNames.map((name) => ({
      id: `bot-${++this._nextBotNumber}`,
      name,
      status: "joining",
      session: null,
      score: 0,
      rank: null,
      lastChoice: null,
      lastCorrect: null,
      latencyMs: null,
      joinedAt: null,
      error: null,
    }));

    for (const record of records) {
      this._records.push(record);
      this._emitBot(record);
    }

    const paceMs = Math.max(0, toFiniteNumber(joinDelayMs, 0));
    const jitterSpan = Math.max(0, toFiniteNumber(jitterMs, 0));
    const lanes = clampInt(concurrency, 1, total, Math.min(total, 6));
    const inFlight = new Set();

    this._log("info", `spawning ${total} bot${total === 1 ? "" : "s"} on pin ${pin}`, { concurrency: lanes });

    for (const record of records) {
      if (inFlight.size >= lanes) await Promise.race(inFlight);
      const waitMs = paceMs + (jitterSpan > 0 ? this._random() * jitterSpan : 0);
      if (waitMs > 0) await sleep(waitMs);
      if (record.status !== "joining") continue;
      const tracked = this._joinOne(record, pin)
        .catch((failure) => {
          // A listener fault must never reject the whole spawn.
          try {
            this._fail(record, failure);
          } catch {
            /* record already surfaced through the failing listener */
          }
        })
        .finally(() => {
          inFlight.delete(tracked);
        });
      inFlight.add(tracked);
    }
    await Promise.all(inFlight);
    return records;
  }

  /**
   * Stop bots by id, or every bot when `ids` is null/omitted. Active sessions are
   * closed (close errors are logged, never thrown), marked `stopped`, removed
   * from the pool, and emitted via `"bot"`. Dead records matched here are removed
   * without a state emit. Emits `"empty"` once the pool holds zero records.
   *
   * @param {string[]|string|Set<string>|null} [ids=null]
   * @returns {void}
   */
  stop(ids = null) {
    const wanted = ids == null
      ? null
      : new Set(Array.isArray(ids) ? ids : ids instanceof Set ? [...ids] : [ids]);
    const matched = this._records.filter((record) => wanted === null || wanted.has(record.id));
    if (matched.length === 0) return;

    let stoppedCount = 0;
    for (const record of matched) {
      const wasActive = ACTIVE_STATUSES.has(record.status);
      if (wasActive) {
        // Gate the pool's own session handlers before close() can emit "close".
        record.status = "stopped";
        this._closeQuietly(record, record.session);
        // External close listeners may have written "dead"; re-assert the stop.
        record.status = "stopped";
        record.error = null;
        stoppedCount += 1;
      }
      const position = this._records.indexOf(record);
      if (position !== -1) this._records.splice(position, 1);
      if (wasActive) this._emitBot(record);
    }

    if (stoppedCount > 0) {
      this._log("info", `stopped ${stoppedCount} bot${stoppedCount === 1 ? "" : "s"}`);
    }
    if (this._records.length === 0) this.emit("empty");
  }

  /**
   * Build `count` unique names within the visible-character budget.
   * @param {object} params
   * @param {number} params.count
   * @param {string[]|null} params.names
   * @param {string} params.namePrefix
   * @param {string} params.style
   * @returns {string[]}
   */
  _buildNames({ count, names, namePrefix, style }) {
    const chosen = [];
    const seen = new Set();

    const add = (candidate) => {
      const clipped = truncateVisible(String(candidate ?? "").trim(), MAX_NAME_VISIBLE).trim();
      if (!clipped) return false;
      const key = clipped.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      chosen.push(clipped);
      return true;
    };

    if (Array.isArray(names)) {
      for (const entry of names) {
        if (chosen.length >= count) break;
        add(entry);
      }
    }
    if (chosen.length >= count) return chosen;

    const prefix = truncateVisible(String(namePrefix ?? "").trim(), MAX_NAME_VISIBLE).trim();
    if (!prefix) {
      // No prefix: draw styled unique names from names.js before the plain fallback.
      for (const candidate of this._styledNames(count - chosen.length + 8, style)) {
        if (chosen.length >= count) break;
        add(candidate);
      }
    }

    const stemSource = prefix || "bot";
    let index = 1;
    while (chosen.length < count) {
      const suffix = String(index);
      const room = Math.max(1, MAX_NAME_VISIBLE - suffix.length);
      const stem = truncateVisible(stemSource, room).trim() || "b";
      add(`${stem}${suffix}`);
      index += 1;
    }
    return chosen;
  }

  /**
   * Generate styled names via names.js, tolerating a generator failure.
   * @param {number} wanted
   * @param {string} style
   * @returns {string[]}
   */
  _styledNames(wanted, style) {
    try {
      const generated = generateNames(wanted, { style, maxLen: MAX_NAME_VISIBLE, random: this._random });
      return Array.isArray(generated) ? generated : [];
    } catch (failure) {
      this._log("warn", `name generation failed: ${normalizeError(failure, "name generation failed").message}`);
      return [];
    }
  }

  /**
   * Create and join one bot's session. Never throws; every outcome lands on the record.
   * @param {object} record
   * @param {string} pin
   * @returns {Promise<void>}
   */
  async _joinOne(record, pin) {
    if (record.status !== "joining") return;

    let session = null;
    try {
      session = await this._createSession({ name: record.name, pin });
      if (!session || typeof session.join !== "function") {
        throw new Error("createSession did not return a joinable session");
      }
    } catch (failure) {
      this._fail(record, failure);
      return;
    }

    if (record.status !== "joining") {
      // Stopped while createSession was pending: close the late session, never join it.
      this._closeQuietly(record, session);
      return;
    }

    record.session = session;
    try {
      this._attachSession(record, session);
      await session.join();
    } catch (failure) {
      if (record.status === "stopped") return; // stop() already closed this session
      this._fail(record, failure, session);
      return;
    }

    // stopped or killed by its own session events while join() was settling
    if (record.status !== "joining") return;

    record.joinedAt = this._now();
    record.error = null;
    record.status = "lobby";
    this._emitBot(record);
    this._log("ok", `bot ${record.id} joined as ${record.name}`);
  }

  /**
   * Wire a joined session's events onto its bot record.
   * @param {object} record
   * @param {object} session
   * @returns {void}
   */
  _attachSession(record, session) {
    if (typeof session.on !== "function") return;
    const inGame = () => record.status === "lobby" || record.status === "live";

    const goLive = () => {
      if (record.status !== "joining" && record.status !== "lobby") return;
      record.status = "live";
      if (record.joinedAt == null) record.joinedAt = this._now();
      this._emitBot(record);
    };

    session.on("live", goLive);
    session.on("gameStart", goLive);
    session.on("questionStart", goLive);
    session.on("questionEnd", (content) => this._applyResult(record, content, false));
    session.on("gameOver", (content) => this._applyResult(record, content, true));
    session.on("error", (failure) => {
      if (!inGame()) return;
      this._fail(record, normalizeError(failure, "session error"), session);
    });
    session.on("close", () => {
      if (!inGame()) return;
      this._fail(record, new Error("session closed unexpectedly"));
    });
  }

  /**
   * Mirror a `questionEnd` or `gameOver` payload onto the record's stats.
   * @param {object} record
   * @param {object|string} payload
   * @param {boolean} final True for `gameOver`.
   * @returns {void}
   */
  _applyResult(record, payload, final) {
    if (record.status !== "lobby" && record.status !== "live") return;
    let content = payload;
    if (typeof content === "string") {
      try {
        content = JSON.parse(content);
      } catch {
        return;
      }
    }
    if (!content || typeof content !== "object") return;

    let changed = false;
    if (Number.isFinite(content.rank) && content.rank !== record.rank) {
      record.rank = content.rank;
      changed = true;
    }
    if (Number.isFinite(content.totalScore) && content.totalScore !== record.score) {
      record.score = content.totalScore;
      changed = true;
    }
    if (!final && typeof content.isCorrect === "boolean" && content.isCorrect !== record.lastCorrect) {
      record.lastCorrect = content.isCorrect;
      changed = true;
    }
    if (Number.isFinite(content.latencyMs) && content.latencyMs !== record.latencyMs) {
      record.latencyMs = content.latencyMs;
      changed = true;
    }
    if (Number.isFinite(content.choice) && content.choice !== record.lastChoice) {
      record.lastChoice = content.choice;
      changed = true;
    }
    if (changed) this._emitBot(record);
  }

  /**
   * Mark a record dead with its failure, close any session, and surface events.
   * @param {object} record
   * @param {unknown} failure
   * @param {object|null} [session=null]
   * @returns {void}
   */
  _fail(record, failure, session = null) {
    if (record.status === "stopped") {
      this._closeQuietly(record, session);
      return;
    }
    const error = normalizeError(failure, "join failed");
    // Mark dead before close() so our own "close" handler ignores the echo.
    record.status = "dead";
    record.error = error.message;
    if (session) this._closeQuietly(record, session);
    this._emitBot(record);
    this._emitError(record, error);
    this._log("warn", `bot ${record.id} dead: ${error.message}`);
  }

  /**
   * Close a session without ever throwing.
   * @param {object} record
   * @param {object|null} session
   * @returns {void}
   */
  _closeQuietly(record, session) {
    if (!session || typeof session.close !== "function") return;
    try {
      session.close();
    } catch (failure) {
      this._log("warn", `bot ${record.id} close failed: ${normalizeError(failure, "close failed").message}`);
    }
  }

  /**
   * Emit a record state change.
   * @param {object} record
   * @returns {void}
   */
  _emitBot(record) {
    this.emit("bot", record);
  }

  /**
   * Emit `"error"` only when somebody is listening, so an unobserved pool never
   * trips EventEmitter's special-case throw for the `"error"` event.
   * @param {object} record
   * @param {Error} error
   * @returns {void}
   */
  _emitError(record, error) {
    if (this.listenerCount("error") === 0) return;
    this.emit("error", { id: record.id, error });
  }
}
