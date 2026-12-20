// server/announcements.js — owner broadcasts to every signed-in operator.
// One JSON file (data/announcements.json), mirrored to the state repo when configured.
// Delivery is the live socket frame in server/index.js; this store keeps the history so
// a reload, a late login or a deploy still shows the latest announcement.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/** How many announcements are kept; the oldest rolls off past this. */
export const ANNOUNCEMENT_MAX = 50;

/** Longest accepted announcement body, in characters. */
export const ANNOUNCEMENT_TEXT_MAX = 280;

/** Visual weight of the banner. "alert" renders inverted so it cannot be missed. */
export const ANNOUNCEMENT_LEVELS = Object.freeze(["info", "alert"]);

/** An invalid announcement operation: carries the HTTP status the route answers with. */
export class AnnouncementError extends Error {
  /**
   * @param {number} status HTTP status (400/404)
   * @param {string} message Caller-facing reason
   * @param {string} [code] Stable machine code
   */
  constructor(status, message, code = "ANNOUNCEMENT_ERROR") {
    super(message);
    this.name = "AnnouncementError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Validate and normalize a broadcast body.
 * @param {unknown} value
 * @returns {string}
 * @throws {AnnouncementError} 400 on an empty or oversized message
 */
export function validateAnnouncementText(value) {
  if (typeof value !== "string") {
    throw new AnnouncementError(400, "message must be a string", "INVALID_ANNOUNCEMENT");
  }
  const text = value.replace(/\r\n/g, "\n").trim();
  if (text.length === 0) {
    throw new AnnouncementError(400, "message must not be empty", "INVALID_ANNOUNCEMENT");
  }
  if (text.length > ANNOUNCEMENT_TEXT_MAX) {
    throw new AnnouncementError(400, `message must be at most ${ANNOUNCEMENT_TEXT_MAX} characters`, "INVALID_ANNOUNCEMENT");
  }
  return text;
}

/**
 * Validate the optional banner level.
 * @param {unknown} value
 * @returns {"info"|"alert"}
 * @throws {AnnouncementError} 400 on an unknown level
 */
export function validateAnnouncementLevel(value) {
  if (value === undefined || value === null || value === "") return "info";
  if (typeof value !== "string" || !ANNOUNCEMENT_LEVELS.includes(value)) {
    throw new AnnouncementError(400, `level must be one of ${ANNOUNCEMENT_LEVELS.join(", ")}`, "INVALID_ANNOUNCEMENT");
  }
  return /** @type {"info"|"alert"} */ (value);
}

/**
 * Local announcement history. Newest item is last in `#items`; `list()` returns newest first.
 */
export class AnnouncementStore {
  /** @type {string} */
  #dir;
  /** @type {string} */
  #file;
  /** @type {Array<{id:string, text:string, level:"info"|"alert", by:string, at:string}>} */
  #items = [];
  /** @type {Promise<void>} */
  #saveChain = Promise.resolve();
  /** @type {(level:string, message:string)=>void} */
  #log;
  /** @type {((filename:string)=>void) | null} */
  #onPersist;

  /**
   * @param {{dir: string, filename?: string, log?: (level:string, message:string)=>void, onPersist?: (filename:string)=>void}} options
   */
  constructor({ dir, filename = "announcements.json", log, onPersist } = {}) {
    if (typeof dir !== "string" || dir.length === 0) {
      throw new TypeError("AnnouncementStore requires a data directory");
    }
    this.#dir = path.resolve(dir);
    this.#file = path.join(this.#dir, filename);
    this.#log = typeof log === "function" ? log : () => {};
    this.#onPersist = typeof onPersist === "function" ? onPersist : null;
  }

  /** Absolute path of the announcement file. */
  get file() {
    return this.#file;
  }

  /**
   * Load the stored history. A missing or unreadable file is an empty history — broadcasts
   * are transient by nature and must never keep the console from booting.
   * @returns {Promise<void>}
   */
  async load() {
    let raw;
    try {
      raw = await fs.readFile(this.#file, "utf8");
    } catch {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.#log("warn", "announcements: stored file was not valid JSON — starting with an empty history");
      return;
    }
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const valid = [];
    for (const item of items) {
      if (
        item &&
        typeof item.id === "string" &&
        typeof item.text === "string" &&
        item.text.length > 0 &&
        typeof item.at === "string"
      ) {
        valid.push({
          id: item.id,
          text: item.text.slice(0, ANNOUNCEMENT_TEXT_MAX),
          level: item.level === "alert" ? "alert" : "info",
          by: typeof item.by === "string" ? item.by.slice(0, 32) : "",
          at: item.at,
        });
      }
    }
    this.#items = valid.slice(-ANNOUNCEMENT_MAX);
  }

  /**
   * History, newest first.
   * @returns {Array<{id:string, text:string, level:"info"|"alert", by:string, at:string}>}
   */
  list() {
    return this.#items.slice().reverse();
  }

  /** The most recent announcement, or null when none was ever sent. */
  latest() {
    return this.#items.length > 0 ? this.#items[this.#items.length - 1] : null;
  }

  /**
   * Publish a broadcast. Returns the stored record (with id and timestamp).
   * @param {{text:unknown, level?:unknown, by?:unknown}} input
   * @returns {Promise<{id:string, text:string, level:"info"|"alert", by:string, at:string}>}
   */
  async publish({ text, level = "info", by = "" } = {}) {
    const body = validateAnnouncementText(text);
    const tone = validateAnnouncementLevel(level);
    const item = {
      id: randomBytes(8).toString("hex"),
      text: body,
      level: tone,
      by: typeof by === "string" ? by.slice(0, 32) : "",
      at: new Date().toISOString(),
    };
    this.#items.push(item);
    if (this.#items.length > ANNOUNCEMENT_MAX) {
      this.#items.splice(0, this.#items.length - ANNOUNCEMENT_MAX);
    }
    await this.#save();
    this.#log("ok", `announcement: ${item.by || "owner"} → ${body.replace(/\s+/g, " ").slice(0, 80)}`);
    return item;
  }

  /**
   * Remove one announcement by id.
   * @param {unknown} id
   * @returns {Promise<object>} the removed record
   * @throws {AnnouncementError} 404 when the id is unknown
   */
  async remove(id) {
    const index = this.#items.findIndex((entry) => entry.id === id);
    if (index === -1) {
      throw new AnnouncementError(404, "announcement not found", "ANNOUNCEMENT_NOT_FOUND");
    }
    const [removed] = this.#items.splice(index, 1);
    await this.#save();
    return removed;
  }

  /**
   * Drop the whole history.
   * @returns {Promise<number>} how many announcements were removed
   */
  async clear() {
    const count = this.#items.length;
    this.#items = [];
    await this.#save();
    return count;
  }

  /**
   * Persist history atomically (0600 temp file in the same directory, then rename).
   * @returns {Promise<void>}
   */
  #save() {
    const payload = JSON.stringify({ version: 1, items: this.#items }, null, 2);
    this.#saveChain = this.#saveChain
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(this.#dir, { recursive: true });
        const tmp = path.join(this.#dir, `.announcements-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
        await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await fs.rename(tmp, this.#file);
        if (this.#onPersist) {
          try {
            this.#onPersist("announcements.json");
          } catch {
            /* mirroring is best-effort; the local write already succeeded */
          }
        }
      });
    return this.#saveChain;
  }
}
