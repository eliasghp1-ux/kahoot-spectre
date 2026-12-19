// server/kahoot/persist.js — ReplayStore: durable per-quiz answer keys learned from live
// reveals and the public ghost-answer feed, so a private/unlisted quiz (REST 403) that was
// previously observed can still be answered after a process restart.
//
// Storage: one JSON map keyed by quizId at `<dir>/replay.json`; atomic temp-file + rename
// writes, serialized through a promise queue, corrupt files treated as empty (logged, then
// overwritten on the next successful write).
//
// Public API (engine imports these):
//   resolveReplayDir(root, env?)            -> "<data>/replay" (data dir via resolveDataDir)
//   class ReplayStore {
//     constructor({ dir, log })             // dir defaults to resolveReplayDir(cwd)
//     load(quizId)                          -> Promise<Record<string, BlockEntry>>
//     recordBlock(quizId, blockIndex, entry)-> Promise<void>
//     getQuizIds()                          -> Promise<string[]>
//   }
//   createReplayStore({ dir, log })         -> ReplayStore  (factory form of the same thing)
//
// BlockEntry: { correct: number[], ordered?: boolean, questionIndex?: number|null,
//               source?: string, map?: Record<string, number>, updatedAt?: number }
// `correct` holds canonical (quiz-order) indices unless `ordered: true`, in which case it
// holds display-order indices as observed. `map` is an optional `{ slot: canonical }`
// shuffle map learned for that block.

import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { resolveDataDir } from "../config.js";

/** File name of the replay map inside the replay directory. */
export const REPLAY_FILE = "replay.json";

/** On-disk schema version for `replay.json`. */
export const REPLAY_VERSION = 1;

/** Maximum number of quizzes kept on disk; the least recently updated are evicted. */
export const MAX_REPLAY_QUIZZES = 200;

/** Maximum number of block entries kept per quiz; the least recently updated are evicted. */
export const MAX_REPLAY_BLOCKS = 200;

/** Maximum number of indices kept in a single `correct` list. */
const MAX_CORRECT_INDICES = 32;

/** Maximum number of `slot -> canonical` pairs kept in a single shuffle map. */
const MAX_MAP_KEYS = 64;

/** Maximum stored length of a block `source` label. */
const MAX_SOURCE_LENGTH = 64;

/** Maximum stored length of a sanitized quiz id. */
const MAX_QUIZ_ID_LENGTH = 128;

/** Characters outside this set are replaced when a quiz id is used as a map key. */
const UNSAFE_QUIZ_ID_CHARS = /[^A-Za-z0-9_-]/g;

/**
 * Resolve the replay directory: `<data>/replay`, where `<data>` follows the project
 * convention (`SPECTRE_DATA` when set, otherwise `<root>/data`).
 * @param {string} [root] Project root directory (defaults to the process working directory).
 * @param {Record<string, string|undefined>} [env] Environment override map (defaults to process.env).
 * @returns {string} absolute replay directory path
 */
export function resolveReplayDir(root, env = process.env) {
  const base = typeof root === "string" && root.trim().length > 0 ? root : process.cwd();
  return path.join(resolveDataDir(base, env), "replay");
}

/**
 * Normalize a quiz id into a filename-safe map key: trim, replace anything outside
 * `[A-Za-z0-9_-]` with `_`, and cap the length. Two distinct raw ids can collide only
 * after stripping characters, which Kahoot UUIDs never contain.
 * @param {string} quizId
 * @returns {string} safe key
 * @throws {TypeError} when the id is not a non-empty string
 */
export function sanitizeQuizId(quizId) {
  if (typeof quizId !== "string") {
    throw new TypeError("quizId must be a string");
  }
  const trimmed = quizId.trim();
  if (trimmed.length === 0) {
    throw new TypeError("quizId must be a non-empty string");
  }
  const safe = trimmed.replace(UNSAFE_QUIZ_ID_CHARS, "_").slice(0, MAX_QUIZ_ID_LENGTH);
  if (safe.length === 0) {
    throw new TypeError(`quizId "${quizId}" does not contain a usable character`);
  }
  return safe;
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
 * Deep-clone a JSON-safe value.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Coerce a value to a non-negative integer, or return null when it is not one.
 * @param {unknown} value
 * @returns {number|null}
 */
function toIndex(value) {
  if (typeof value === "boolean" || value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim().length === 0) return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

/**
 * Normalize a `correct` list: drop non-integers, duplicates, and negatives; cap the length.
 * @param {unknown} value
 * @returns {number[]|null} null when the value is not an array
 */
function normalizeIndices(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const indices = [];
  for (const item of value) {
    const index = toIndex(item);
    if (index === null || seen.has(index)) continue;
    seen.add(index);
    indices.push(index);
    if (indices.length >= MAX_CORRECT_INDICES) break;
  }
  return indices;
}

/**
 * Normalize a `{ slot: canonical }` shuffle map: numeric non-negative keys and values only,
 * capped at {@link MAX_MAP_KEYS} pairs.
 * @param {unknown} value
 * @returns {Record<string, number>|null} null when the value is not a plain object
 */
function normalizeMap(value) {
  if (!isPlainObject(value)) return null;
  /** @type {Record<string, number>} */
  const map = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    const slot = toIndex(key);
    const canonical = toIndex(raw);
    if (slot === null || canonical === null) continue;
    map[String(slot)] = canonical;
    count += 1;
    if (count >= MAX_MAP_KEYS) break;
  }
  return map;
}

/**
 * Normalize a stored block entry into the documented shape, preserving `updatedAt`.
 * Invalid fields are dropped; `correct` is always present.
 * @param {unknown} raw
 * @returns {{ correct: number[], ordered?: boolean, questionIndex?: number|null, source?: string, map?: Record<string, number>, updatedAt: number }|null}
 */
function normalizeStoredEntry(raw) {
  if (!isPlainObject(raw)) return null;
  /** @type {{ correct: number[], updatedAt: number }} */
  const entry = { correct: normalizeIndices(raw.correct) ?? [], updatedAt: 0 };
  if (typeof raw.ordered === "boolean") entry.ordered = raw.ordered;
  if (raw.questionIndex === null) entry.questionIndex = null;
  else if (raw.questionIndex !== undefined) {
    const questionIndex = toIndex(raw.questionIndex);
    if (questionIndex !== null) entry.questionIndex = questionIndex;
  }
  if (typeof raw.source === "string" && raw.source.trim().length > 0) {
    entry.source = raw.source.trim().slice(0, MAX_SOURCE_LENGTH);
  }
  const map = normalizeMap(raw.map);
  if (map !== null) entry.map = map;
  const updatedAt = Number(raw.updatedAt);
  entry.updatedAt = Number.isFinite(updatedAt) && updatedAt >= 0 ? updatedAt : 0;
  return entry;
}

/**
 * Merge a caller-supplied entry over the previously stored block entry. Provided fields
 * replace their old values; `map` merges pair by pair so partial maps accumulate.
 * Non-object input is treated as an empty patch (the entry is still touched/refreshed).
 * @param {unknown} previous stored entry or null
 * @param {unknown} patch caller entry
 * @returns {{ correct: number[], ordered?: boolean, questionIndex?: number|null, source?: string, map?: Record<string, number>, updatedAt: number }}
 */
function mergeEntry(previous, patch) {
  const base = normalizeStoredEntry(previous) ?? { correct: [], updatedAt: 0 };
  /** @type {{ correct: number[], ordered?: boolean, questionIndex?: number|null, source?: string, map?: Record<string, number>, updatedAt: number }} */
  const merged = { ...base };
  if (!isPlainObject(patch)) {
    merged.updatedAt = Date.now();
    return merged;
  }
  const correct = normalizeIndices(patch.correct);
  if (correct !== null) merged.correct = correct;
  if (typeof patch.ordered === "boolean") merged.ordered = patch.ordered;
  if (patch.questionIndex === null) merged.questionIndex = null;
  else if (patch.questionIndex !== undefined) {
    const questionIndex = toIndex(patch.questionIndex);
    if (questionIndex !== null) merged.questionIndex = questionIndex;
  }
  if (typeof patch.source === "string" && patch.source.trim().length > 0) {
    merged.source = patch.source.trim().slice(0, MAX_SOURCE_LENGTH);
  }
  const map = normalizeMap(patch.map);
  if (map !== null) {
    merged.map = { ...(merged.map ?? {}), ...map };
    const keys = Object.keys(merged.map);
    if (keys.length > MAX_MAP_KEYS) {
      for (const key of keys.slice(0, keys.length - MAX_MAP_KEYS)) delete merged.map[key];
    }
  }
  merged.updatedAt = Date.now();
  return merged;
}

/**
 * Build an empty in-memory replay document.
 * @returns {{ version: number, quizzes: Record<string, { updatedAt: number, blocks: Record<string, object> }> }}
 */
function emptyDocument() {
  return { version: REPLAY_VERSION, quizzes: {} };
}

/**
 * Normalize a parsed `replay.json` document: keep plain quizzes with plain block maps,
 * normalize every entry, and cap quiz/block counts by recency.
 * @param {unknown} raw
 * @returns {{ version: number, quizzes: Record<string, { updatedAt: number, blocks: Record<string, object> }> }}
 */
function normalizeDocument(raw) {
  const doc = emptyDocument();
  if (!isPlainObject(raw) || !isPlainObject(raw.quizzes)) return doc;
  for (const [rawId, rawQuiz] of Object.entries(raw.quizzes)) {
    if (!isPlainObject(rawQuiz) || !isPlainObject(rawQuiz.blocks)) continue;
    let quizId;
    try {
      quizId = sanitizeQuizId(rawId);
    } catch {
      continue;
    }
    const updatedAtRaw = Number(rawQuiz.updatedAt);
    const quiz = {
      updatedAt: Number.isFinite(updatedAtRaw) && updatedAtRaw >= 0 ? updatedAtRaw : 0,
      blocks: {},
    };
    for (const [rawBlock, rawEntry] of Object.entries(rawQuiz.blocks)) {
      const blockIndex = toIndex(rawBlock);
      if (blockIndex === null) continue;
      const entry = normalizeStoredEntry(rawEntry);
      if (entry === null) continue;
      quiz.blocks[String(blockIndex)] = entry;
      if (entry.updatedAt > quiz.updatedAt) quiz.updatedAt = entry.updatedAt;
    }
    doc.quizzes[quizId] = quiz;
  }
  pruneDocument(doc);
  return doc;
}

/**
 * Enforce the quiz and per-quiz block caps, evicting the least recently updated entries.
 * @param {{ quizzes: Record<string, { updatedAt: number, blocks: Record<string, { updatedAt?: number }> }> }} doc
 * @returns {void}
 */
function pruneDocument(doc) {
  const quizIds = Object.keys(doc.quizzes);
  if (quizIds.length > MAX_REPLAY_QUIZZES) {
    quizIds.sort((left, right) => (doc.quizzes[left].updatedAt ?? 0) - (doc.quizzes[right].updatedAt ?? 0));
    for (const quizId of quizIds.slice(0, quizIds.length - MAX_REPLAY_QUIZZES)) {
      delete doc.quizzes[quizId];
    }
  }
  for (const quizId of Object.keys(doc.quizzes)) {
    const blocks = doc.quizzes[quizId].blocks;
    const blockKeys = Object.keys(blocks);
    if (blockKeys.length <= MAX_REPLAY_BLOCKS) continue;
    blockKeys.sort((left, right) => (blocks[left].updatedAt ?? 0) - (blocks[right].updatedAt ?? 0));
    for (const key of blockKeys.slice(0, blockKeys.length - MAX_REPLAY_BLOCKS)) {
      delete blocks[key];
    }
  }
}

/**
 * Durable per-quiz answer-key store. Every read hits `replay.json`, so a second instance
 * (or the same process after a restart) sees writes made by another instance; writes from
 * this instance are serialized through a promise queue and land atomically.
 */
export class ReplayStore {
  /** @type {string} */
  #dir;

  /** @type {string} */
  #file;

  /** @type {(level: string, msg: string) => void} */
  #log;

  /** @type {Promise<unknown>} */
  #chain = Promise.resolve();

  /**
   * @param {{ dir?: string, log?: (level: string, msg: string) => void }} [options]
   *   `dir` is the replay directory (defaults to {@link resolveReplayDir} of the cwd);
   *   `log` receives `(level, msg)` warnings — it must never throw.
   */
  constructor(options = {}) {
    const { dir, log } = options ?? {};
    this.#dir = typeof dir === "string" && dir.trim().length > 0 ? path.resolve(dir) : resolveReplayDir(process.cwd());
    this.#file = path.join(this.#dir, REPLAY_FILE);
    this.#log = typeof log === "function" ? log : () => {};
  }

  /**
   * Absolute path of the backing `replay.json` file.
   * @returns {string}
   */
  get file() {
    return this.#file;
  }

  /**
   * Load every persisted block entry for one quiz.
   * @param {string} quizId
   * @returns {Promise<Record<string, { correct: number[], ordered?: boolean, questionIndex?: number|null, source?: string, map?: Record<string, number>, updatedAt?: number }>>}
   *   block index (as a string) -> entry; `{}` when the quiz is unknown
   * @throws {TypeError} when `quizId` is not a non-empty string
   */
  async load(quizId) {
    const key = sanitizeQuizId(quizId);
    await this.#idle();
    const doc = await this.#readAll();
    const quiz = doc.quizzes[key];
    return quiz ? cloneValue(quiz.blocks) : {};
  }

  /**
   * Merge one block entry into the quiz's persisted key and write the file atomically.
   * Concurrent calls (and calls from other instances) are serialized by the queue, and the
   * file is re-read inside the queued task so no update is lost.
   * @param {string} quizId
   * @param {number} blockIndex zero-based block index
   * @param {{ correct?: number[], ordered?: boolean, questionIndex?: number|null, source?: string, map?: Record<string, number> }} entry
   * @returns {Promise<void>}
   * @throws {TypeError} when `quizId` or `blockIndex` is invalid
   */
  async recordBlock(quizId, blockIndex, entry) {
    const key = sanitizeQuizId(quizId);
    const index = toIndex(blockIndex);
    if (index === null) {
      throw new TypeError("blockIndex must be a non-negative integer");
    }
    await this.#enqueue(async () => {
      const doc = await this.#readAll();
      const quiz = doc.quizzes[key] ?? { updatedAt: 0, blocks: {} };
      const slot = String(index);
      quiz.blocks[slot] = mergeEntry(quiz.blocks[slot], entry);
      quiz.updatedAt = Date.now();
      doc.quizzes[key] = quiz;
      pruneDocument(doc);
      await this.#writeAll(doc);
    });
  }

  /**
   * List every quiz id with persisted blocks, most recently updated first.
   * @returns {Promise<string[]>}
   */
  async getQuizIds() {
    await this.#idle();
    const doc = await this.#readAll();
    return Object.keys(doc.quizzes).sort(
      (left, right) => (doc.quizzes[right].updatedAt ?? 0) - (doc.quizzes[left].updatedAt ?? 0),
    );
  }

  /**
   * Queue a write task behind every previously queued task. A rejected task never poisons
   * the queue: the next task starts from a settled chain.
   * @param {() => Promise<void>} task
   * @returns {Promise<void>}
   */
  #enqueue(task) {
    const run = this.#chain.catch(() => {}).then(task);
    this.#chain = run;
    return run;
  }

  /**
   * Resolve once every write queued on this instance has settled.
   * @returns {Promise<void>}
   */
  async #idle() {
    await this.#chain.catch(() => {});
  }

  /**
   * Read and normalize `replay.json`. A missing file yields an empty document; an
   * unreadable or malformed file is logged and also yields an empty document (the next
   * successful write replaces it).
   * @returns {Promise<ReturnType<typeof emptyDocument>>}
   */
  async #readAll() {
    let text;
    try {
      text = await fs.readFile(this.#file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.#warn(`replay: cannot read ${this.#file} (${error?.message ?? error}); starting fresh`);
      }
      return emptyDocument();
    }
    try {
      const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      return normalizeDocument(parsed);
    } catch (error) {
      this.#warn(`replay: corrupt ${this.#file} (${error?.message ?? error}); starting fresh`);
      return emptyDocument();
    }
  }

  /**
   * Persist the document atomically: write a 0600 temp file in the replay directory, then
   * rename it over `replay.json`. A failed rename removes the temp file.
   * @param {{ version: number, quizzes: Record<string, unknown> }} doc
   * @returns {Promise<void>}
   */
  async #writeAll(doc) {
    await fs.mkdir(this.#dir, { recursive: true });
    const payload = JSON.stringify(doc, null, 2);
    const tmp = path.join(this.#dir, `.${REPLAY_FILE}-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    try {
      await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, this.#file);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Emit a warning without ever letting a logging failure break persistence.
   * @param {string} msg
   * @returns {void}
   */
  #warn(msg) {
    try {
      this.#log("warn", msg);
    } catch {
      // A throwing logger is ignored by design.
    }
  }
}

/**
 * Factory form of {@link ReplayStore}.
 * @param {{ dir?: string, log?: (level: string, msg: string) => void }} [options]
 * @returns {ReplayStore}
 */
export function createReplayStore(options = {}) {
  return new ReplayStore(options);
}
