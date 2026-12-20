// server/licenses.js — access keys for a paid SPECTRE instance.
//
// A key is `SPECTRE-XXXXX-XXXXX-XXXXX` (15 chars from a 32-symbol alphabet that omits
// I/O/0/1 so a buyer can read it off a receipt). Only the SHA-256 of the normalized key
// is stored, so a leaked data/licenses.json cannot be re-sold; the plaintext is shown
// once, at mint time. Redeeming binds the key to one account id and stamps an expiry
// from the plan's day count (lifetime = null).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";

/** Crockford-ish alphabet: no I, O, 0, 1 — unambiguous when read aloud or copied by hand. */
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const KEY_GROUPS = 3;
const KEY_GROUP_SIZE = 5;
export const KEY_PREFIX = "SPECTRE";

/** Plan catalogue. `days: null` means the key never expires. */
export const LICENSE_PLANS = Object.freeze({
  day: Object.freeze({ id: "day", label: "24 hours", days: 1 }),
  week: Object.freeze({ id: "week", label: "7 days", days: 7 }),
  month: Object.freeze({ id: "month", label: "30 days", days: 30 }),
  lifetime: Object.freeze({ id: "lifetime", label: "lifetime", days: null }),
});

/** Access errors carry an HTTP status and a stable code for the API layer. */
export class LicenseError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {string} [code]
   */
  constructor(status, message, code = "LICENSE_ERROR") {
    super(message);
    this.name = "LicenseError";
    this.status = status;
    this.code = code;
  }
}

/** Strip everything but A–Z and 2–9 and upper-case — the canonical form of a key. */
export function normalizeKey(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** SHA-256 hex of the canonical key — what actually lives on disk. */
export function hashKey(value) {
  return createHash("sha256").update(normalizeKey(value)).digest("hex");
}

/** Render `SPECTRE-XXXXX-XXXXX-XXXXX` from 15 random symbols. */
function mintPlaintext() {
  const bytes = randomBytes(KEY_GROUPS * KEY_GROUP_SIZE);
  const groups = [];
  for (let group = 0; group < KEY_GROUPS; group += 1) {
    let chunk = "";
    for (let index = 0; index < KEY_GROUP_SIZE; index += 1) {
      chunk += KEY_ALPHABET[bytes[group * KEY_GROUP_SIZE + index] % KEY_ALPHABET.length];
    }
    groups.push(chunk);
  }
  return `${KEY_PREFIX}-${groups.join("-")}`;
}

/** First `SPECTRE-XXXXX` chunk — safe to display in a list without revealing the key. */
function displayPrefix(plaintext) {
  return plaintext.slice(0, KEY_PREFIX.length + 1 + 5);
}

/** Public projection of a stored record: no hash. */
function publicRecord(record) {
  return {
    id: record.id,
    prefix: record.prefix,
    plan: record.plan,
    days: record.days,
    note: record.note || "",
    createdAt: record.createdAt,
    redeemedBy: record.redeemedBy || null,
    redeemedByName: record.redeemedByName || null,
    redeemedAt: record.redeemedAt || null,
    expiresAt: record.expiresAt || null,
    revokedAt: record.revokedAt || null,
    status: record.revokedAt
      ? "revoked"
      : record.redeemedBy
        ? record.expiresAt && Date.parse(record.expiresAt) <= Date.now()
          ? "expired"
          : "active"
        : "unused",
  };
}

export class LicenseStore {
  #dir;
  #file;
  #log;
  #records = [];
  #loaded = false;
  #pending = new Set();
  /** @type {((filename:string)=>void) | null} */
  #onPersist;

  /**
   * @param {{dir: string, filename?: string, log?: (level: string, message: string) => void, onPersist?: (filename:string)=>void}} options
   */
  constructor({ dir, filename = "licenses.json", log, onPersist } = {}) {
    if (!dir) throw new TypeError("LicenseStore requires a dir");
    this.#dir = dir;
    this.#file = path.join(dir, filename);
    this.#log = typeof log === "function" ? log : () => {};
    this.#onPersist = typeof onPersist === "function" ? onPersist : null;
  }

  /** Read licenses.json if present. A corrupt file is logged and ignored, never fatal. */
  async load() {
    this.#loaded = true;
    if (!existsSync(this.#file)) {
      this.#records = [];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8"));
      const records = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.licenses) ? parsed.licenses : [];
      this.#records = records.filter((entry) => entry && typeof entry.hash === "string" && typeof entry.plan === "string");
    } catch (error) {
      this.#log("err", `licenses: unreadable ${this.#file} (${error.message}) — starting empty`);
      this.#records = [];
    }
  }

  async #save() {
    mkdirSync(this.#dir, { recursive: true });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, licenses: this.#records }, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.#file);
    if (this.#onPersist) {
      try {
        this.#onPersist("licenses.json");
      } catch {
        /* mirroring is best-effort; the local write already succeeded */
      }
    }
  }

  /** True when at least one key has ever been issued (the buyer-facing gate turns on). */
  hasAny() {
    return this.#records.length > 0;
  }

  /** True when at least one key is currently unused and not revoked. */
  hasUnused() {
    return this.#records.some((record) => !record.revokedAt && !record.redeemedBy);
  }

  /** All records, newest first, without hashes. */
  list() {
    return [...this.#records].reverse().map(publicRecord);
  }

  /** Aggregate counts shown in the owner panel. */
  stats() {
    const counts = { total: this.#records.length, unused: 0, active: 0, expired: 0, revoked: 0 };
    for (const record of this.#records) {
      const status = publicRecord(record).status;
      if (status === "unused") counts.unused += 1;
      else if (status === "active") counts.active += 1;
      else if (status === "expired") counts.expired += 1;
      else if (status === "revoked") counts.revoked += 1;
    }
    return counts;
  }

  /**
   * Mint `count` keys under a plan. Returns the plaintext keys once; only hashes persist.
   * @param {{count?: number, plan?: string, days?: number|null, note?: string}} [options]
   * @returns {Promise<{keys: string[], records: object[]}>}
   */
  async create({ count = 1, plan = "month", days, note = "" } = {}) {
    const wanted = Math.min(100, Math.max(1, Math.floor(Number(count) || 1)));
    const spec = Object.hasOwn(LICENSE_PLANS, plan) ? LICENSE_PLANS[plan] : null;
    if (!spec) {
      throw new LicenseError(400, `unknown plan — use ${Object.keys(LICENSE_PLANS).join(", ")}`, "INVALID_PLAN");
    }
    const customDays = days === null || days === undefined ? spec.days : Number(days);
    if (customDays !== null && (!Number.isInteger(customDays) || customDays < 1 || customDays > 3650)) {
      throw new LicenseError(400, "days must be a whole number between 1 and 3650, or null", "INVALID_DAYS");
    }
    const cleanNote = String(note || "").trim().slice(0, 80);
    const minted = [];
    for (let index = 0; index < wanted; index += 1) {
      let plaintext = mintPlaintext();
      let hash = hashKey(plaintext);
      // Vanishingly unlikely collision; guard anyway so a re-sold key can never validate twice.
      while (this.#records.some((record) => record.hash === hash)) {
        plaintext = mintPlaintext();
        hash = hashKey(plaintext);
      }
      const record = {
        id: randomUUID(),
        hash,
        prefix: displayPrefix(plaintext),
        plan: spec.id,
        days: customDays,
        note: cleanNote,
        createdAt: new Date().toISOString(),
        redeemedBy: null,
        redeemedByName: null,
        redeemedAt: null,
        expiresAt: null,
        revokedAt: null,
      };
      this.#records.push(record);
      minted.push({ key: plaintext, record: publicRecord(record) });
    }
    await this.#save();
    this.#log("ok", `licenses: minted ${wanted} × ${spec.id}${cleanNote ? ` (${cleanNote})` : ""}`);
    return { keys: minted.map((entry) => entry.key), records: minted.map((entry) => entry.record) };
  }

  /**
   * Look up a key without redeeming it.
   * @param {string} key
   * @returns {{ok: true, record: any} | {ok: false, reason: "unknown"|"revoked"|"redeemed"|"expired"}}
   */
  validate(key) {
    const hash = hashKey(key);
    const record = this.#records.find((entry) => entry.hash === hash);
    if (!record) return { ok: false, reason: "unknown" };
    if (record.revokedAt) return { ok: false, reason: "revoked" };
    if (record.redeemedBy) {
      if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return { ok: false, reason: "expired" };
      return { ok: false, reason: "redeemed" };
    }
    return { ok: true, record };
  }

  /**
   * Bind an unused key to an account. Throws LicenseError with a buyer-readable message.
   * @param {string} key
   * @param {{userId: string, username?: string}} owner
   * @returns {Promise<{plan: string, days: number|null, expiresAt: string|null, keyPrefix: string}>}
   */
  async redeem(key, { userId, username = "" }) {
    const check = this.validate(key);
    if (!check.ok) {
      const messages = {
        unknown: "that license key is not valid",
        revoked: "that license key has been revoked",
        redeemed: "that license key has already been used",
        expired: "that license key has expired",
      };
      throw new LicenseError(403, messages[check.reason], `LICENSE_${check.reason.toUpperCase()}`);
    }
    const record = check.record;
    const now = new Date();
    const expiresAt = record.days === null ? null : new Date(now.getTime() + record.days * 86_400_000).toISOString();
    record.redeemedBy = userId;
    record.redeemedByName = username || null;
    record.redeemedAt = now.toISOString();
    record.expiresAt = expiresAt;
    await this.#save();
    this.#log("ok", `licenses: ${record.prefix}… redeemed by ${username || userId} (${record.plan})`);
    return { plan: record.plan, days: record.days, expiresAt, keyPrefix: record.prefix };
  }

  /**
   * Claim an unused key for an in-flight registration so two concurrent sign-ups cannot
   * redeem the same key. Pair with `commitReservation` or `releaseReservation`.
   * @param {string} key
   * @returns {{hash: string, keyPrefix: string, plan: string, days: number|null}}
   */
  reserve(key) {
    const check = this.validate(key);
    if (!check.ok) {
      const messages = {
        unknown: "that license key is not valid",
        revoked: "that license key has been revoked",
        redeemed: "that license key has already been used",
        expired: "that license key has expired",
      };
      throw new LicenseError(403, messages[check.reason], `LICENSE_${check.reason.toUpperCase()}`);
    }
    const { hash, prefix, plan, days } = check.record;
    if (this.#pending.has(hash)) {
      throw new LicenseError(409, "that license key is being redeemed right now — try again", "LICENSE_PENDING");
    }
    this.#pending.add(hash);
    return { hash, keyPrefix: prefix, plan, days };
  }

  /**
   * Finalize a reservation against the freshly created account and build its stored
   * entitlement snapshot.
   * @param {{hash: string, plan: string, days: number|null, keyPrefix: string}} reservation
   * @param {{userId: string, username?: string}} owner
   * @returns {Promise<{plan: string, days: number|null, expiresAt: string|null, keyPrefix: string}>}
   */
  async commitReservation(reservation, { userId, username = "" }) {
    this.#pending.delete(reservation.hash);
    const record = this.#records.find((entry) => entry.hash === reservation.hash);
    if (!record) throw new LicenseError(500, "license reservation lost", "LICENSE_LOST");
    // Re-check after the registration await: the key may have been revoked or redeemed
    // by another path while this sign-up was in flight.
    if (record.revokedAt) {
      throw new LicenseError(403, "that license key has been revoked", "LICENSE_REVOKED");
    }
    if (record.redeemedBy) {
      throw new LicenseError(403, "that license key has already been used", "LICENSE_REDEEMED");
    }
    const now = new Date();
    const expiresAt = record.days === null ? null : new Date(now.getTime() + record.days * 86_400_000).toISOString();
    record.redeemedBy = userId;
    record.redeemedByName = username || null;
    record.redeemedAt = now.toISOString();
    record.expiresAt = expiresAt;
    await this.#save();
    this.#log("ok", `licenses: ${record.prefix}… redeemed by ${username || userId} (${record.plan})`);
    return { plan: record.plan, days: record.days, expiresAt, keyPrefix: record.prefix };
  }

  /** Drop a reservation when registration failed — the key becomes usable again. */
  releaseReservation(reservation) {
    if (reservation?.hash) this.#pending.delete(reservation.hash);
  }

  /**
   * Revoke by record id or by key prefix. An already-redeemed key can be revoked too —
   * the account check in `licenseFor` then treats it as expired.
   * @param {{id?: string, prefix?: string}} target
   * @returns {Promise<object>}
   */
  async revoke({ id, prefix } = {}) {
    let record;
    if (id) {
      // An explicit id never falls through to a prefix lookup that could hit a different key.
      record = this.#records.find((entry) => entry.id === id);
    } else if (prefix) {
      const needle = String(prefix).toUpperCase();
      const matches = this.#records.filter((entry) => entry.prefix.toUpperCase() === needle);
      if (matches.length > 1) {
        throw new LicenseError(409, "that prefix matches more than one license — revoke by id", "LICENSE_AMBIGUOUS");
      }
      record = matches[0];
    }
    if (!record) throw new LicenseError(404, "license not found", "LICENSE_NOT_FOUND");
    if (!record.revokedAt) {
      record.revokedAt = new Date().toISOString();
      await this.#save();
      this.#log("warn", `licenses: ${record.prefix}… revoked`);
    }
    return publicRecord(record);
  }

  /**
   * Current entitlement for an account: reads the license snapshot stored on the user.
   * @param {{license?: {expiresAt?: string|null, revoked?: boolean}|null}} user
   * @returns {{active: boolean, plan: string|null, expiresAt: string|null}}
   */
  static entitlement(user) {
    const license = user?.license;
    if (!license) return { active: false, plan: null, expiresAt: null };
    if (license.revoked) return { active: false, plan: license.plan || null, expiresAt: license.expiresAt || null };
    if (license.expiresAt && Date.parse(license.expiresAt) <= Date.now()) {
      return { active: false, plan: license.plan || null, expiresAt: license.expiresAt };
    }
    return { active: true, plan: license.plan || null, expiresAt: license.expiresAt || null };
  }
}
