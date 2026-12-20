// server/state.js — SpectreStore: the shared state container for the SPECTRE server (deep-merge
// patch, dot-path set, draft update, capped log, isolated events); implements the ARCHITECTURE.md state.js contract.

import { EventEmitter } from "node:events";

/** Log levels accepted by {@link SpectreStore#log}; any other level falls back to "info". */
const LOG_LEVELS = new Set(["info", "ok", "warn", "err", "debug"]);

/** Maximum number of entries kept in `state.log`; oldest entries are dropped first. */
const MAX_LOG_ENTRIES = 400;

/** Keys that must never be merged or traversed through patch/set paths. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Deep-clone a value with structuredClone, falling back to a JSON round-trip when
 * structuredClone is unavailable or rejects the value.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneValue(value) {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return value;
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // Non-cloneable value: fall through to the JSON clone below.
    }
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * True for plain `{}`-style objects (Object.prototype or null prototype); false for
 * arrays, dates, maps, and class instances.
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively merge `patch` into `target` in place. Plain objects merge key by key;
 * arrays, null, and scalars replace the current value. `undefined` patch values are
 * treated as "not provided" and skipped.
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} patch
 * @returns {Record<string, unknown>} the mutated target
 */
function deepMerge(target, patch) {
  for (const key of Object.keys(patch)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const nextValue = patch[key];
    if (nextValue === undefined) continue;
    if (isPlainObject(nextValue)) {
      const base = isPlainObject(target[key]) ? target[key] : {};
      target[key] = deepMerge(base, nextValue);
    } else {
      target[key] = cloneValue(nextValue);
    }
  }
  return target;
}

/**
 * Render log metadata as a compact single-line string for appending to a log message.
 * Strings pass through verbatim; Errors become "Name: message [code]"; objects become
 * compact JSON; primitives become their string form.
 * @param {unknown} meta
 * @returns {string}
 */
function formatMeta(meta) {
  if (meta === null || meta === undefined) return "";
  if (typeof meta === "string") return meta;
  if (meta instanceof Error) {
    const hasCode = meta.code !== undefined && meta.code !== null && meta.code !== "";
    return `${meta.name}: ${meta.message}${hasCode ? ` [${String(meta.code)}]` : ""}`;
  }
  if (typeof meta === "number" || typeof meta === "boolean" || typeof meta === "bigint") return String(meta);
  if (typeof meta === "symbol") return meta.toString();
  if (typeof meta === "function") return `[Function ${meta.name || "anonymous"}]`;
  try {
    const json = JSON.stringify(meta, (key, value) => (typeof value === "bigint" ? `${value}n` : value));
    if (typeof json === "string") return json;
  } catch {
    // Circular structure or otherwise unserializable value: fall through to String().
  }
  try {
    return String(meta);
  } catch {
    return "[unserializable]";
  }
}

/**
 * Build the documented initial state shape with every key present and sensible
 * zeros, nulls, and empty collections.
 * @param {string} version
 * @param {number} startedAt
 * @returns {object} fresh initial state
 */
function createInitialState(version, startedAt) {
  return {
    app: { version, startedAt, uptimeSec: 0, demo: false },
    target: { pin: null, quizId: null, quizTitle: null, questionCount: 0, status: "idle" },
    main: {
      connected: false, name: "", playerId: null, score: 0, rank: null, streak: 0,
      lastChoice: null, lastCorrect: null, correctCount: 0, wrongCount: 0,
    },
    question: {
      blockIndex: null, questionIndex: null, number: 0, total: 0, text: "",
      choices: [], correct: [], startedAt: null, endsAt: null,
      timeAvailable: 0, status: "idle", source: "none",
    },
    bots: [],
    reactions: { active: false, bots: 0, playerEstimate: 0, ratePerSec: 0, cooldownMs: 0, trend: [] },
    modules: {
      autoAnswer: true, flooder: false, swarm: true, humanizer: true,
      adaptiveKey: true, autoRejoin: true, blindGuess: false,
    },
    oracle: { loaded: false, quizId: null, title: "", questionCount: 0, source: "none", questions: [] },
    stats: {
      botsAlive: 0, botsTotal: 0, answersSent: 0, reactionsSent: 0, correct: 0, wrong: 0,
      accuracy: 0, avgLatency: 0, questionsSeen: 0,
    },
    recon: { running: false, scanned: 0, found: [], startedAt: null },
    settings: {
      delayMinMs: 350, delayMaxMs: 1200, accuracy: 100, joinDelayMs: 120,
      nameStyle: "ghost", maxBots: 100,
    },
    log: [],
  };
}

/**
 * Split and validate a dot path such as "target.status" or "bots.0.score".
 * @param {string} path
 * @returns {string[]} path segments
 * @throws {TypeError} on empty, non-string, malformed, or forbidden paths
 */
function parsePath(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new TypeError("set(path, value): path must be a non-empty string");
  }
  const segments = path.split(".");
  for (const segment of segments) {
    if (segment.length === 0) throw new TypeError(`set(path, value): invalid path "${path}"`);
    if (UNSAFE_KEYS.has(segment)) throw new TypeError(`set(path, value): forbidden path segment "${segment}"`);
  }
  return segments;
}

/**
 * Single source of truth for the SPECTRE console: holds the documented state shape,
 * emits "state" on every mutation, emits "log" for each appended log entry, and keeps
 * listeners isolated so one throwing subscriber never starves the others.
 *
 * Events:
 * - "state"  (snapshot)                    after every patch / set / update commit
 * - "log"    ({ ts, level, msg })          after every appended log entry
 * - "listenerError" ({ event, error })     when a listener for any event throws
 */
export class SpectreStore extends EventEmitter {
  /** @type {object} */
  #state;

  /** @type {number} */
  #startedAt;

  /**
   * @param {{ version?: string }} [options] `version` seeds `app.version` (default "1.1.0").
   */
  constructor(options = {}) {
    super();
    const { version = "1.1.0" } = options ?? {};
    const startedAt = Date.now();
    this.#state = createInitialState(String(version), startedAt);
    this.#startedAt = startedAt;
  }

  /**
   * Return a deep-cloned snapshot, refreshing `app.uptimeSec` from the clock first.
   * The snapshot is safe to mutate and safe to JSON.stringify.
   * @returns {object} cloned state snapshot
   */
  get() {
    this.#refreshUptime();
    return cloneValue(this.#state);
  }

  /**
   * Deep-merge a partial state into the store: plain objects recurse key by key,
   * arrays replace, null replaces, `undefined` values are skipped. Emits "state"
   * once after the merge commits. Non-plain-object arguments are ignored.
   * @param {Record<string, unknown>} partial
   * @returns {void}
   */
  patch(partial) {
    if (!isPlainObject(partial)) return;
    const draft = cloneValue(this.#state);
    deepMerge(draft, partial);
    this.#state = draft;
    this.#emitStateChanged();
  }

  /**
   * Set a single value at a dot path ("target.status", "bots.0.score"), creating any
   * missing intermediate objects (or replacing non-object intermediates with objects).
   * Emits "state" once after the write commits.
   * @param {string} path
   * @param {unknown} value
   * @returns {void}
   * @throws {TypeError} when the path is empty, malformed, or contains a forbidden segment
   */
  set(path, value) {
    const segments = parsePath(path);
    const draft = cloneValue(this.#state);
    let cursor = draft;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index];
      const existing = cursor[segment];
      if (isPlainObject(existing) || Array.isArray(existing)) {
        cursor = existing;
      } else {
        const created = {};
        cursor[segment] = created;
        cursor = created;
      }
    }
    cursor[segments[segments.length - 1]] = cloneValue(value);
    this.#state = draft;
    this.#emitStateChanged();
  }

  /**
   * Run a mutator against a deep-cloned draft, then commit the draft as the new state
   * and emit "state". If the mutator returns a plain object it is merged over the draft
   * (so it may be a partial or full replacement); any other return value (undefined,
   * null, number, array, ...) is ignored and the mutated draft is committed as-is.
   * A throwing mutator leaves the stored state untouched and nothing is emitted.
   * @param {(draft: object) => (object | void)} mutator
   * @returns {void}
   * @throws {TypeError} when `mutator` is not a function
   */
  update(mutator) {
    if (typeof mutator !== "function") throw new TypeError("update(mutator): mutator must be a function");
    const draft = cloneValue(this.#state);
    const returned = mutator(draft);
    this.#state = isPlainObject(returned) ? deepMerge(draft, returned) : draft;
    this.#emitStateChanged();
  }

  /**
   * Append a log entry `{ ts, level, msg }` to `state.log` (capped at 400 entries,
   * oldest dropped) and emit "log" with a copy of the entry. Valid levels are
   * info | ok | warn | err | debug; anything else falls back to "info". When `meta`
   * is provided it is rendered as a compact string and appended to `msg`.
   * @param {string} level
   * @param {string} msg
   * @param {unknown} [meta=null]
   * @returns {{ ts: number, level: string, msg: string }} the stored entry
   */
  log(level, msg, meta = null) {
    let normalizedLevel = typeof level === "string" ? level.trim().toLowerCase() : "";
    let messageSource = msg;
    if (!LOG_LEVELS.has(normalizedLevel)) {
      if (messageSource === undefined && typeof level === "string") messageSource = level;
      normalizedLevel = "info";
    }
    let message = messageSource === undefined || messageSource === null ? "" : String(messageSource);
    const metaText = formatMeta(meta);
    if (metaText.length > 0) message = message.length > 0 ? `${message} ${metaText}` : metaText;

    const entry = { ts: Date.now(), level: normalizedLevel, msg: message };
    if (!Array.isArray(this.#state.log)) this.#state.log = [];
    this.#state.log.push(entry);
    const overflow = this.#state.log.length - MAX_LOG_ENTRIES;
    if (overflow > 0) this.#state.log.splice(0, overflow);
    this.#emitIsolated("log", { ...entry });
    return entry;
  }

  /**
   * Subscribe to state changes. The listener receives the fresh snapshot as its only
   * argument and runs isolated from other listeners.
   * @param {(snapshot: object) => void} listener
   * @returns {() => void} idempotent unsubscribe function
   * @throws {TypeError} when `listener` is not a function
   */
  onState(listener) {
    if (typeof listener !== "function") throw new TypeError("onState(listener): listener must be a function");
    this.on("state", listener);
    return () => {
      this.removeListener("state", listener);
    };
  }

  /**
   * Subscribe to new log entries. The listener receives the entry `{ ts, level, msg }`
   * and runs isolated from other listeners.
   * @param {(entry: { ts: number, level: string, msg: string }) => void} listener
   * @returns {() => void} idempotent unsubscribe function
   * @throws {TypeError} when `listener` is not a function
   */
  onLog(listener) {
    if (typeof listener !== "function") throw new TypeError("onLog(listener): listener must be a function");
    this.on("log", listener);
    return () => {
      this.removeListener("log", listener);
    };
  }

  /**
   * Recompute `app.uptimeSec` from the clock before any snapshot is handed out.
   * @returns {void}
   */
  #refreshUptime() {
    const app = this.#state.app;
    if (!isPlainObject(app)) return;
    const startedAt = Number.isFinite(app.startedAt) ? app.startedAt : this.#startedAt;
    app.uptimeSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  }

  /**
   * Refresh uptime, clone the state, and fan out "state" to every listener in isolation.
   * @returns {void}
   */
  #emitStateChanged() {
    this.#refreshUptime();
    this.#emitIsolated("state", cloneValue(this.#state));
  }

  /**
   * Invoke every listener registered for `event` inside its own try/catch so a throwing
   * listener never prevents the remaining listeners from running. Failures are
   * re-broadcast as "listenerError" with `{ event, error }`.
   * @param {string} event
   * @param {unknown} payload
   * @returns {void}
   */
  #emitIsolated(event, payload) {
    for (const listener of this.rawListeners(event)) {
      try {
        listener.call(this, payload);
      } catch (error) {
        this.#emitListenerError(event, error);
      }
    }
  }

  /**
   * Notify "listenerError" subscribers that a listener threw. Errors thrown by the
   * error handlers themselves are swallowed so isolation always holds.
   * @param {string} event
   * @param {unknown} error
   * @returns {void}
   */
  #emitListenerError(event, error) {
    const info = { event, error };
    for (const listener of this.rawListeners("listenerError")) {
      try {
        listener.call(this, info);
      } catch {
        // A throwing listenerError handler is ignored by design.
      }
    }
  }
}
