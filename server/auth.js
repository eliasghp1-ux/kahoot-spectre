// server/auth.js — local accounts for SPECTRE: scrypt password hashes, opaque sessions,
// atomic JSON persistence, per-account lockout. No third-party auth dependency.
//
// Storage: data/users.json (mode 0600, gitignored). Passwords are never stored or logged.
// Sessions live in memory only, so a restart signs everyone out by design.

import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import {
  REFERRAL_MAX_PER_USER,
  REFERRAL_REWARD_DAYS,
  applyReferralReward,
  deriveReferralCode,
  isValidReferralCode,
  normalizeReferralCode,
  randomReferralCode,
  referralCodeOf,
  referralWelcomeLicense,
  sanitizeReferralEntry,
  sanitizeReferredBy,
} from "./referrals.js";

const scrypt = promisify(scryptCallback);

/** Cookie that carries the opaque session token. */
export const SESSION_COOKIE = "spectre_session";

/** Lowercase handle: 3–24 chars, starts alphanumeric, then letters/digits/._- */
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,23}$/;

/** Minimum and maximum accepted password length (characters). */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 200;

/** Owner-set passwords (admin panel resets) may be shorter than self-registered ones. */
export const ADMIN_PASSWORD_MIN_LENGTH = 6;

/** Hard ceiling on local accounts; a personal console does not need a user directory. */
export const MAX_USERS = 20;

/** scrypt cost: N=2^15, r=8, p=1 (32 MiB working set, ~60–120 ms per hash). */
const SCRYPT_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const SESSION_BYTES = 32;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const MAX_TOKEN_LENGTH = 128;
/** Failed logins tolerated per source IP across ALL usernames before the IP is parked. */
export const IP_FAILURE_THRESHOLD = 20;
export const IP_FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** Concurrent live sessions kept per account; older ones are evicted first. */
export const MAX_SESSIONS_PER_USER = 16;

/** A dummy salt keeps failed lookups spending the same scrypt time as real ones. */
const DUMMY_SALT = randomBytes(SALT_BYTES);

/** Auth failures carry the HTTP status the route should answer with. */
export class AuthError extends Error {
  /**
   * @param {number} status HTTP status (400/401/403/409/429).
   * @param {string} message Caller-facing message.
   * @param {string} [code] Stable machine code.
   */
  constructor(status, message, code = "AUTH_ERROR") {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Normalize a username: trim, lowercase. Validation is separate.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeUsername(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Validate a username, returning its normalized form.
 * @param {unknown} value
 * @returns {string}
 * @throws {AuthError} 400 on an invalid handle
 */
export function validateUsername(value) {
  const username = normalizeUsername(value);
  if (!USERNAME_PATTERN.test(username)) {
    throw new AuthError(
      400,
      "username must be 3–24 chars: letters, digits, dot, dash or underscore",
      "INVALID_USERNAME",
    );
  }
  return username;
}

/**
 * Validate a password. Length only: composition rules push people toward weak patterns.
 * @param {unknown} value
 * @returns {string}
 * @throws {AuthError} 400 when too short, too long, or equal to the username
 */
export function validatePassword(value, username = "") {
  if (typeof value !== "string") {
    throw new AuthError(400, "password must be a string", "INVALID_PASSWORD");
  }
  if (value.length < PASSWORD_MIN_LENGTH) {
    throw new AuthError(400, `password must be at least ${PASSWORD_MIN_LENGTH} characters`, "INVALID_PASSWORD");
  }
  if (value.length > PASSWORD_MAX_LENGTH) {
    throw new AuthError(400, `password must be at most ${PASSWORD_MAX_LENGTH} characters`, "INVALID_PASSWORD");
  }
  if (username && value.toLowerCase() === username.toLowerCase()) {
    throw new AuthError(400, "password must not equal the username", "INVALID_PASSWORD");
  }
  return value;
}

/**
 * Validate an optional display name.
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 * @throws {AuthError} 400 when present but invalid
 */
export function validateDisplayName(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") {
    throw new AuthError(400, "display name must be a string", "INVALID_DISPLAY_NAME");
  }
  const name = value.trim();
  if (name.length < 1 || name.length > 32) {
    throw new AuthError(400, "display name must be 1–32 characters", "INVALID_DISPLAY_NAME");
  }
  return name;
}

/**
 * Parse a Cookie header into a plain object. Duplicate keys keep the first value.
 * @param {string|undefined} header
 * @returns {Record<string, string>}
 */
export function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== "string" || header.length === 0) return cookies;
  for (const pair of header.split(";")) {
    const index = pair.indexOf("=");
    if (index < 1) continue;
    const name = pair.slice(0, index).trim();
    if (!name || Object.prototype.hasOwnProperty.call(cookies, name)) continue;
    let value = pair.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/**
 * Build a Set-Cookie value. SameSite=Strict is the CSRF floor; HttpOnly keeps the
 * token away from scripts; Secure is set only when the request arrived over TLS.
 * @param {string} name
 * @param {string} value
 * @param {{maxAge?: number, secure?: boolean, sameSite?: "Strict"|"Lax"|"None", path?: string}} [options]
 * @returns {string}
 */
export function serializeCookie(name, value, { maxAge, secure = false, sameSite = "Strict", path = "/" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`, "HttpOnly"];
  if (typeof maxAge === "number") parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** SHA-256 of a session token; only the hash is stored server-side. */
function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Derive a scrypt key.
 * @param {string} password
 * @param {Buffer|string} salt
 * @param {{N:number,r:number,p:number,maxmem:number}} params
 * @returns {Promise<Buffer>}
 */
function derive(password, salt, params) {
  return scrypt(password, salt, KEY_LENGTH, params);
}

/**
 * Local account store. One JSON file, one process, no shared database.
 */
export class AuthStore {
  /** @type {string} */
  #dir;
  /** @type {string} */
  #file;
  /** @type {Array<any>} */
  #users = [];
  /** @type {Map<string, {userId:string, createdAt:number, lastSeen:number, ip:string, userAgent:string}>} */
  #sessions = new Map();
  /** @type {Map<string, {fails:number, until:number}>} */
  #lockouts = new Map();
  /** @type {Map<string, {fails:number, resetAt:number}>} per-IP failed logins across usernames */
  #ipFailures = new Map();
  /** True when users.json existed but could not be read/parsed: boot continues, sign-ups stay closed. */
  #degraded = false;
  /** @type {Promise<void>} */
  #saveChain = Promise.resolve();
  /** @type {(level:string, message:string)=>void} */
  #log;
  /** @type {((filename:string)=>void) | null} */
  #onPersist;

  /**
   * @param {{dir: string, filename?: string, log?: (level:string, message:string)=>void, onPersist?: (filename:string)=>void}} options
   */
  constructor({ dir, filename = "users.json", log, onPersist } = {}) {
    if (typeof dir !== "string" || dir.length === 0) {
      throw new TypeError("AuthStore requires a data directory");
    }
    this.#dir = path.resolve(dir);
    this.#file = path.join(this.#dir, filename);
    this.#log = typeof log === "function" ? log : () => {};
    this.#onPersist = typeof onPersist === "function" ? onPersist : null;
  }

  /** Absolute path of the account file (safe to log; contains hashes, never plaintext). */
  get file() {
    return this.#file;
  }

  /** True once at least one account exists, or the store could not be trusted on boot. */
  hasUsers() {
    // A store that could not be read is NOT a fresh install: treating it as one would
    // re-open owner registration to anyone after a corrupt file or failed restore.
    return this.#users.length > 0 || this.#degraded;
  }

  /** True when users.json existed but was unreadable or invalid — sign-ups stay closed. */
  get degraded() {
    return this.#degraded;
  }

  /** Number of registered accounts. */
  get userCount() {
    return this.#users.length;
  }

  /**
   * Load accounts from disk. A missing file is a clean first run; a corrupt or
   * unreadable file is moved aside so the console can still boot, but the store
   * stays degraded (closed for registration) instead of failing open.
   * @returns {Promise<void>}
   */
  async load() {
    let raw;
    try {
      raw = await fs.readFile(this.#file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      this.#degraded = true;
      this.#log("err", `auth: cannot read account file (${error?.code || error?.message}) — sign-ups stay closed`);
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.#degraded = true;
      const backup = `${this.#file}.corrupt-${Date.now()}`;
      try {
        await fs.rename(this.#file, backup);
      } catch {
        /* best effort */
      }
      this.#log("err", `auth: account file was not valid JSON — moved to ${path.basename(backup)}; sign-ups stay closed`);
      return;
    }

    const users = Array.isArray(parsed?.users) ? parsed.users : [];
    const valid = [];
    const seenCodes = new Set();
    for (const user of users) {
      if (
        user &&
        typeof user.id === "string" &&
        typeof user.username === "string" &&
        typeof user.hash === "string" &&
        typeof user.salt === "string" &&
        user.params &&
        typeof user.params.N === "number"
      ) {
        const storedLicense =
          user.license && typeof user.license === "object" && typeof user.license.plan === "string"
            ? {
                plan: user.license.plan,
                days: typeof user.license.days === "number" ? user.license.days : null,
                expiresAt: typeof user.license.expiresAt === "string" ? user.license.expiresAt : null,
                keyPrefix: typeof user.license.keyPrefix === "string" ? user.license.keyPrefix : null,
                revoked: user.license.revoked === true,
              }
            : null;
        // Referral codes must survive a restart too: a stored valid code is kept, a
        // pre-referral account gets the deterministic one derived from its id, and a
        // duplicate (hand-edited file) falls back to the derived code so lookups stay unique.
        let referralCode = normalizeReferralCode(user.referralCode);
        if (!isValidReferralCode(referralCode) || seenCodes.has(referralCode)) {
          referralCode = deriveReferralCode(user.id);
        }
        seenCodes.add(referralCode);
        const referrals = Array.isArray(user.referrals)
          ? user.referrals.map(sanitizeReferralEntry).filter(Boolean).slice(-REFERRAL_MAX_PER_USER)
          : [];
        valid.push({
          id: user.id,
          username: user.username,
          displayName: typeof user.displayName === "string" ? user.displayName : user.username,
          role: user.role === "owner" ? "owner" : "operator",
          hash: user.hash,
          salt: user.salt,
          params: {
            N: user.params.N,
            r: Number(user.params.r) || 8,
            p: Number(user.params.p) || 1,
            maxmem: Math.max(Number(user.params.maxmem) || SCRYPT_PARAMS.maxmem, SCRYPT_PARAMS.maxmem),
          },
          createdAt: typeof user.createdAt === "string" ? user.createdAt : new Date().toISOString(),
          lastLoginAt: typeof user.lastLoginAt === "string" ? user.lastLoginAt : null,
          tutorialSeen: user.tutorialSeen === true,
          // Owner ban state MUST survive a restart too — dropping it would un-ban an abuser
          // on the next deploy.
          banned: user.banned === true,
          bannedAt: typeof user.bannedAt === "string" ? user.bannedAt : null,
          bannedReason: typeof user.bannedReason === "string" ? user.bannedReason : null,
          bannedBy: typeof user.bannedBy === "string" ? user.bannedBy : null,
          // The entitlement snapshot MUST survive a restart: dropping it here would 402 every
          // paid operator after a deploy and erase their license on the next save.
          license: storedLicense,
          referralCode,
          referrals,
          referredBy: sanitizeReferredBy(user.referredBy),
        });
      }
    }
    this.#users = valid.slice(0, MAX_USERS);
    if (valid.length !== users.length) {
      this.#log("warn", `auth: dropped ${users.length - valid.length} malformed account record(s)`);
    }
  }

  /**
   * Public projection of an account. Never includes hash, salt, or params.
   * @param {any} user
   * @returns {{id:string, username:string, displayName:string, role:string, createdAt:string, lastLoginAt:string|null, tutorialSeen:boolean, banned:boolean, bannedAt:string|null, bannedReason:string|null, license:object|null, referralCode:string, referrals:Array<object>, referredBy:object|null}}
   */
  publicUser(user) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      tutorialSeen: user.tutorialSeen === true,
      banned: user.banned === true,
      bannedAt: user.bannedAt ?? null,
      bannedReason: user.bannedReason ?? null,
      license: user.license ?? null,
      referralCode: referralCodeOf(user),
      referrals: Array.isArray(user.referrals) ? user.referrals.map((entry) => ({ ...entry })) : [],
      referredBy: user.referredBy ?? null,
    };
  }

  /**
   * Public roster for the owner admin panel. Never includes hashes, salts or params.
   * @returns {Array<object>}
   */
  listUsers() {
    return this.#users.map((user) => this.publicUser(user));
  }

  /** Find a public account by id. */
  findById(id) {
    const user = this.#users.find((entry) => entry.id === id);
    return user ? this.publicUser(user) : null;
  }

  /**
   * Register an account. The first account is the owner; later accounts are operators.
   * `license` is the entitlement snapshot minted by the license layer (null when sign-ups
   * are open or this is the first-run owner).
   *
   * `referralCode` (when no `license` was supplied) resolves to an existing, unbanned
   * account: the new account starts with a 24-hour day pass and the inviter gains a day.
   * An unknown or banned inviter's code is refused with 400 INVALID_REFERRAL.
   * @param {{username:unknown, password:unknown, displayName?:unknown, license?:object|null, referralCode?:unknown}} input
   * @returns {Promise<{user: object, session: {token:string, expiresAt:number}}>}
   */
  async register({ username, password, displayName, license = null, referralCode = "" } = {}) {
    if (this.#degraded) {
      throw new AuthError(503, "account store is in a degraded state — restore users.json before registering", "STORE_DEGRADED");
    }
    const handle = validateUsername(username);
    const secret = validatePassword(password, handle);
    const name = validateDisplayName(displayName, handle);

    if (this.#users.length >= MAX_USERS) {
      throw new AuthError(403, `account limit reached (${MAX_USERS})`, "USER_LIMIT");
    }
    if (this.#users.some((user) => user.username === handle)) {
      throw new AuthError(409, "username already taken", "USERNAME_TAKEN");
    }

    const salt = randomBytes(SALT_BYTES);
    const hash = await derive(secret, salt, SCRYPT_PARAMS);
    // Re-check after the async scrypt: a concurrent register can claim the same handle (or the
    // last account slot) while this one is hashing, so the pre-hash check alone is a race.
    if (this.#users.length >= MAX_USERS) {
      throw new AuthError(403, `account limit reached (${MAX_USERS})`, "USER_LIMIT");
    }
    if (this.#users.some((user) => user.username === handle)) {
      throw new AuthError(409, "username already taken", "USERNAME_TAKEN");
    }

    // Referral: a paid license always wins; otherwise a code resolves to its owner.
    const wantsReferral = !license && typeof referralCode === "string" && normalizeReferralCode(referralCode) !== "";
    let inviter = null;
    let referral = null;
    if (wantsReferral) {
      const wanted = normalizeReferralCode(referralCode);
      inviter = this.#users.find((entry) => entry.banned !== true && referralCodeOf(entry) === wanted) || null;
      if (!inviter) throw new AuthError(400, "that referral code is not valid", "INVALID_REFERRAL");
      referral = wanted;
    }

    let ownCode = randomReferralCode();
    while (this.#users.some((entry) => referralCodeOf(entry) === ownCode)) ownCode = randomReferralCode();

    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const userId = randomBytes(12).toString("hex");

    let nextLicense = license && typeof license === "object" ? license : null;
    let referredBy = null;
    if (inviter) {
      // Owners already have unlimited access — record the invite, don't put a clock on them.
      const bonus =
        inviter.role === "owner"
          ? { license: inviter.license, rewarded: false, reason: "owner" }
          : applyReferralReward(inviter.license, now);
      inviter.license = bonus.license;
      if (!Array.isArray(inviter.referrals)) inviter.referrals = [];
      inviter.referrals.push({
        userId,
        username: handle,
        at: createdAt,
        rewarded: bonus.rewarded === true,
        reason: bonus.reason || "",
      });
      if (inviter.referrals.length > REFERRAL_MAX_PER_USER) {
        inviter.referrals.splice(0, inviter.referrals.length - REFERRAL_MAX_PER_USER);
      }
      nextLicense = referralWelcomeLicense(now);
      referredBy = { userId: inviter.id, username: inviter.username, code: referral, at: createdAt };
    }

    const user = {
      id: userId,
      username: handle,
      displayName: name,
      role: this.#users.length === 0 ? "owner" : "operator",
      hash: hash.toString("hex"),
      salt: salt.toString("hex"),
      params: { ...SCRYPT_PARAMS },
      createdAt,
      lastLoginAt: null,
      tutorialSeen: false,
      banned: false,
      bannedAt: null,
      bannedReason: null,
      bannedBy: null,
      license: nextLicense,
      referralCode: ownCode,
      referrals: [],
      referredBy,
    };
    this.#users.push(user);
    await this.#save();
    this.#log("ok", `auth: account created · ${handle} (${user.role})`);
    if (inviter) {
      const bonus = inviter.referrals[inviter.referrals.length - 1];
      this.#log(
        "ok",
        `auth: referral @${inviter.username} → ${handle} (${bonus?.rewarded ? `+${REFERRAL_REWARD_DAYS} day` : `no bonus: ${bonus?.reason || "none"}`})`,
      );
    }
    return { user: this.publicUser(user), session: this.createSession(user.id, {}) };
  }

  /**
   * Owner-created account: the same validation and persistence as `register`, except the
   * password floor is the admin one (6), the role is chosen explicitly, and no session is
   * minted — the holder signs in later with the credentials the owner hands over.
   * The 20-account cap still applies.
   * @param {{username:unknown, password:unknown, displayName?:unknown, role?:unknown, license?:object|null}} input
   * @returns {Promise<object>} the public account
   */
  async adminCreate({ username, password, displayName, role = "operator", license = null } = {}) {
    if (this.#degraded) {
      throw new AuthError(503, "account store is in a degraded state — restore users.json before creating accounts", "STORE_DEGRADED");
    }
    const handle = validateUsername(username);
    if (typeof password !== "string") {
      throw new AuthError(400, "password must be a string", "INVALID_PASSWORD");
    }
    if (password.length < ADMIN_PASSWORD_MIN_LENGTH) {
      throw new AuthError(400, `password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters`, "INVALID_PASSWORD");
    }
    if (password.length > PASSWORD_MAX_LENGTH) {
      throw new AuthError(400, `password must be at most ${PASSWORD_MAX_LENGTH} characters`, "INVALID_PASSWORD");
    }
    if (password.toLowerCase() === handle.toLowerCase()) {
      throw new AuthError(400, "password must not equal the username", "INVALID_PASSWORD");
    }
    const name = validateDisplayName(displayName, handle);
    if (role !== "owner" && role !== "operator") {
      throw new AuthError(400, "role must be owner or operator", "INVALID_ROLE");
    }
    if (this.#users.length >= MAX_USERS) {
      throw new AuthError(403, `account limit reached (${MAX_USERS})`, "USER_LIMIT");
    }
    if (this.#users.some((user) => user.username === handle)) {
      throw new AuthError(409, "username already taken", "USERNAME_TAKEN");
    }

    const salt = randomBytes(SALT_BYTES);
    const hash = await derive(password, salt, SCRYPT_PARAMS);
    // Re-check after the async scrypt: a concurrent create can claim the handle or the last slot.
    if (this.#users.length >= MAX_USERS) {
      throw new AuthError(403, `account limit reached (${MAX_USERS})`, "USER_LIMIT");
    }
    if (this.#users.some((user) => user.username === handle)) {
      throw new AuthError(409, "username already taken", "USERNAME_TAKEN");
    }

    let ownCode = randomReferralCode();
    while (this.#users.some((entry) => referralCodeOf(entry) === ownCode)) ownCode = randomReferralCode();

    const user = {
      id: randomBytes(12).toString("hex"),
      username: handle,
      displayName: name,
      role,
      hash: hash.toString("hex"),
      salt: salt.toString("hex"),
      params: { ...SCRYPT_PARAMS },
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
      tutorialSeen: false,
      banned: false,
      bannedAt: null,
      bannedReason: null,
      bannedBy: null,
      license: license && typeof license === "object" ? license : null,
      referralCode: ownCode,
      referrals: [],
      referredBy: null,
    };
    this.#users.push(user);
    await this.#save();
    this.#log("ok", `auth: account created by owner · ${handle} (${role})`);
    return this.publicUser(user);
  }

  /**
   * Find a public account by its referral code.
   * @param {unknown} code
   * @returns {object|null}
   */
  findByReferralCode(code) {
    const wanted = normalizeReferralCode(code);
    if (!wanted) return null;
    const user = this.#users.find((entry) => referralCodeOf(entry) === wanted);
    return user ? this.publicUser(user) : null;
  }

  /**
   * Referral dashboard payload for one account: its own code, who joined with it
   * (newest first), how many days that earned, and who invited it in turn.
   * @param {string} userId
   * @returns {{code:string, invited:Array<{username:string, at:string|null, rewarded:boolean}>, count:number, daysEarned:number, referredBy:object|null}|null}
   */
  referralInfo(userId) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) return null;
    const referrals = Array.isArray(user.referrals) ? user.referrals : [];
    const invited = referrals
      .slice()
      .reverse()
      .map((entry) => ({
        username: entry.username || "",
        at: entry.at ?? null,
        rewarded: entry.rewarded === true,
      }));
    const rewardedCount = referrals.filter((entry) => entry.rewarded === true).length;
    return {
      code: referralCodeOf(user),
      invited,
      count: referrals.length,
      daysEarned: rewardedCount * REFERRAL_REWARD_DAYS,
      referredBy: user.referredBy ?? null,
    };
  }

  /**
   * Verify credentials and mint a session. Unknown users still pay the scrypt cost.
   * @param {{username:unknown, password:unknown, ip?:string, userAgent?:string}} input
   * @returns {Promise<{user: object, session: {token:string, expiresAt:number}}>}
   */
  async login({ username, password, ip = "", userAgent = "" } = {}) {
    const handle = normalizeUsername(username);
    const secret = typeof password === "string" ? password : "";

    // Per-IP failure budget across ALL usernames: the (account, IP) lock above stops
    // guessing one handle, but an attacker rotating usernames from one address would
    // otherwise never trip it. Only failures spend this budget; a successful sign-in
    // clears it for that address.
    const ipKey = String(ip || "").slice(0, 64);
    const ipEntry = this.#ipFailures.get(ipKey);
    if (ipEntry && ipEntry.resetAt > Date.now() && ipEntry.fails >= IP_FAILURE_THRESHOLD) {
      const seconds = Math.ceil((ipEntry.resetAt - Date.now()) / 1000);
      throw new AuthError(429, `too many failed attempts — try again in ${seconds}s`, "LOCKED");
    }
    const ipFails = ipEntry && ipEntry.resetAt > Date.now() ? ipEntry.fails + 1 : 1;
    this.#ipFailures.set(ipKey, {
      fails: ipFails,
      resetAt: ipEntry && ipEntry.resetAt > Date.now() ? ipEntry.resetAt : Date.now() + IP_FAILURE_WINDOW_MS,
    });

    // Lockout is keyed per (account, source IP): five bad guesses from an attacker's
    // address lock that address out, not the real owner sitting at another one.
    // Cap the account component of the lock key: an attacker-supplied 200 KB username must
    // not become a 200 KB Map key per request.
    const lockKey = `${handle.slice(0, 64)}|${ipKey}`;
    const lock = this.#lockouts.get(lockKey);
    if (lock && lock.until > Date.now()) {
      const seconds = Math.ceil((lock.until - Date.now()) / 1000);
      throw new AuthError(429, `too many attempts — try again in ${seconds}s`, "LOCKED");
    }
    // Reserve the attempt synchronously before the scrypt await: concurrent wrong guesses
    // each read the same counter otherwise, overwrite each other, and never trip the lock.
    const attempt = (lock?.fails || 0) + 1;
    this.#lockouts.set(lockKey, { fails: attempt, until: 0 });
    this.#pruneLockouts();

    const user = this.#users.find((entry) => entry.username === handle);
    let valid = false;
    if (user) {
      const derived = await derive(secret, Buffer.from(user.salt, "hex"), user.params);
      const expected = Buffer.from(user.hash, "hex");
      valid = derived.length === expected.length && timingSafeEqual(derived, expected);
    } else {
      await derive(secret, DUMMY_SALT, SCRYPT_PARAMS);
    }

    if (!valid) {
      if (attempt >= LOCKOUT_THRESHOLD) {
        this.#lockouts.set(lockKey, { fails: 0, until: Date.now() + LOCKOUT_MS });
        this.#log("warn", `auth: lockout armed for ${handle || "(empty)"}`);
        throw new AuthError(429, "too many attempts — locked for 15 minutes", "LOCKED");
      }
      throw new AuthError(401, "invalid username or password", "INVALID_CREDENTIALS");
    }

    // A banned account is refused only after the password checks out, so the ban state is
    // never an oracle for whether a username exists.
    if (user.banned) {
      this.#log("warn", `auth: banned account refused · ${handle}`);
      throw new AuthError(403, "this account has been banned", "ACCOUNT_BANNED");
    }

    this.#lockouts.delete(lockKey);
    this.#ipFailures.delete(ipKey);
    user.lastLoginAt = new Date().toISOString();
    await this.#save();
    return { user: this.publicUser(user), session: this.createSession(user.id, { ip, userAgent }) };
  }

  /** Drop expired lockout entries once the map grows past a sane ceiling. */
  #pruneLockouts() {
    const now = Date.now();
    if (this.#ipFailures.size > 4096) {
      for (const [key, entry] of this.#ipFailures) {
        if (!(entry.resetAt > now)) this.#ipFailures.delete(key);
      }
    }
    if (this.#lockouts.size <= 4096) return;
    for (const [key, entry] of this.#lockouts) {
      if (!(entry.until > now)) this.#lockouts.delete(key);
    }
  }

  /**
   * Mint an opaque session. The raw token is returned once; only its SHA-256 is kept.
   * @param {string} userId
   * @param {{ip?:string, userAgent?:string}} [meta]
   * @returns {{token:string, expiresAt:number}}
   */
  createSession(userId, { ip = "", userAgent = "" } = {}) {
    const token = randomBytes(SESSION_BYTES).toString("base64url");
    const now = Date.now();
    // Cap concurrent sessions per account: a leaked password replayed from many clients
    // cannot keep an unbounded fleet of live sessions; the oldest idle one is evicted.
    const owned = [];
    for (const [key, session] of this.#sessions) {
      if (session.userId === userId) owned.push([key, session]);
    }
    if (owned.length >= MAX_SESSIONS_PER_USER) {
      owned.sort((left, right) => left[1].lastSeen - right[1].lastSeen);
      for (const [key] of owned.slice(0, owned.length - MAX_SESSIONS_PER_USER + 1)) {
        this.#sessions.delete(key);
      }
    }
    this.#sessions.set(hashToken(token), {
      userId,
      createdAt: now,
      lastSeen: now,
      ip: String(ip).slice(0, 64),
      userAgent: String(userAgent).slice(0, 200),
    });
    return { token, expiresAt: now + SESSION_TTL_MS };
  }

  /**
   * Resolve a session token to a public account, sliding the idle window.
   * @param {unknown} token
   * @returns {object|null}
   */
  authenticate(token) {
    if (typeof token !== "string" || token.length < 20 || token.length > MAX_TOKEN_LENGTH) return null;
    const key = hashToken(token);
    const session = this.#sessions.get(key);
    if (!session) return null;

    const now = Date.now();
    if (now - session.createdAt > SESSION_TTL_MS || now - session.lastSeen > SESSION_IDLE_MS) {
      this.#sessions.delete(key);
      return null;
    }
    const user = this.#users.find((entry) => entry.id === session.userId);
    if (!user || user.banned) {
      this.#sessions.delete(key);
      return null;
    }
    session.lastSeen = now;
    return this.publicUser(user);
  }

  /**
   * Drop one session.
   * @param {unknown} token
   * @returns {boolean} true when a session was removed
   */
  logout(token) {
    if (typeof token !== "string") return false;
    return this.#sessions.delete(hashToken(token));
  }

  /** Drop every session for an account (password change, forced sign-out). */
  logoutAll(userId) {
    let removed = 0;
    for (const [key, session] of this.#sessions) {
      if (session.userId === userId) {
        this.#sessions.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Update display name and/or tutorial flag.
   * @param {string} userId
   * @param {{displayName?:unknown, tutorialSeen?:unknown}} patch
   * @returns {Promise<object>}
   */
  async updateProfile(userId, patch = {}) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) throw new AuthError(401, "session no longer valid", "UNAUTHENTICATED");

    if (patch.displayName !== undefined) {
      user.displayName = validateDisplayName(patch.displayName, user.displayName);
    }
    if (patch.tutorialSeen !== undefined) {
      if (typeof patch.tutorialSeen !== "boolean") {
        throw new AuthError(400, "tutorialSeen must be true or false", "INVALID_INPUT");
      }
      user.tutorialSeen = patch.tutorialSeen;
    }
    await this.#save();
    return this.publicUser(user);
  }

  /**
   * Attach or replace an account's license entitlement snapshot (license layer only).
   * @param {string} userId
   * @param {{plan: string, days: number|null, expiresAt: string|null, keyPrefix?: string, revoked?: boolean}} license
   * @returns {Promise<object|null>} the public account, or null when the id is unknown
   */
  async setLicense(userId, license) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) return null;
    user.license = license && typeof license === "object" ? license : null;
    await this.#save();
    return this.publicUser(user);
  }

  /**
   * Remove an account and its sessions. Used to roll back a sign-up whose license
   * reservation was revoked before it could be committed.
   * @param {string} userId
   * @returns {Promise<boolean>}
   */
  async removeUser(userId) {
    const index = this.#users.findIndex((entry) => entry.id === userId);
    if (index === -1) return false;
    const [removed] = this.#users.splice(index, 1);
    this.logoutAll(userId);
    await this.#save();
    this.#log("warn", `auth: account removed · ${removed.username}`);
    return true;
  }

  /**
   * Ban an account: every session is dropped, login is refused and live sockets are cut
   * by the admin hub. The ban is persisted in users.json so it survives restarts.
   * @param {string} userId
   * @param {{reason?:unknown, by?:unknown}} [options]
   * @returns {Promise<object>} the public account
   * @throws {AuthError} 404 when the id is unknown
   */
  async ban(userId, { reason = "", by = "" } = {}) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) throw new AuthError(404, "account not found", "USER_NOT_FOUND");
    user.banned = true;
    user.bannedAt = new Date().toISOString();
    user.bannedReason = typeof reason === "string" ? reason.trim().slice(0, 200) || null : null;
    user.bannedBy = typeof by === "string" ? by.trim().slice(0, 32) || null : null;
    this.logoutAll(user.id);
    await this.#save();
    this.#log("warn", `auth: account banned · ${user.username}${user.bannedReason ? ` (${user.bannedReason})` : ""}`);
    return this.publicUser(user);
  }

  /**
   * Lift a ban. The account can sign in again with its existing password.
   * @param {string} userId
   * @returns {Promise<object>} the public account
   * @throws {AuthError} 404 when the id is unknown
   */
  async unban(userId) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) throw new AuthError(404, "account not found", "USER_NOT_FOUND");
    user.banned = false;
    user.bannedAt = null;
    user.bannedReason = null;
    user.bannedBy = null;
    await this.#save();
    this.#log("ok", `auth: account unbanned · ${user.username}`);
    return this.publicUser(user);
  }

  /**
   * Promote an operator to owner or demote an owner back to operator.
   * Refuses to demote the last remaining owner so the console can never lock itself out.
   * @param {string} userId
   * @param {unknown} role "owner" | "operator"
   * @returns {Promise<object>} the public account
   */
  async setRole(userId, role) {
    if (role !== "owner" && role !== "operator") {
      throw new AuthError(400, "role must be owner or operator", "INVALID_ROLE");
    }
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) throw new AuthError(404, "account not found", "USER_NOT_FOUND");
    if (user.role === "owner" && role !== "owner") {
      const owners = this.#users.filter((entry) => entry.role === "owner").length;
      if (owners <= 1) {
        throw new AuthError(400, "the last owner account cannot be demoted", "LAST_OWNER");
      }
    }
    if (user.role !== role) {
      user.role = role;
      await this.#save();
      this.#log("ok", `auth: role changed · ${user.username} → ${role}`);
    }
    return this.publicUser(user);
  }

  /**
   * Owner-issued password reset. No current password is asked for; every session of the
   * account is revoked so the old holder is signed out everywhere.
   * @param {string} userId
   * @param {unknown} newPassword
   * @returns {Promise<object>} the public account
   */
  async adminSetPassword(userId, newPassword) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) throw new AuthError(404, "account not found", "USER_NOT_FOUND");
    if (typeof newPassword !== "string") {
      throw new AuthError(400, "password must be a string", "INVALID_PASSWORD");
    }
    if (newPassword.length < ADMIN_PASSWORD_MIN_LENGTH) {
      throw new AuthError(400, `password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters`, "INVALID_PASSWORD");
    }
    if (newPassword.length > PASSWORD_MAX_LENGTH) {
      throw new AuthError(400, `password must be at most ${PASSWORD_MAX_LENGTH} characters`, "INVALID_PASSWORD");
    }
    if (newPassword.toLowerCase() === user.username.toLowerCase()) {
      throw new AuthError(400, "password must not equal the username", "INVALID_PASSWORD");
    }
    const salt = randomBytes(SALT_BYTES);
    const hash = await derive(newPassword, salt, SCRYPT_PARAMS);
    user.salt = salt.toString("hex");
    user.hash = hash.toString("hex");
    user.params = { ...SCRYPT_PARAMS };
    this.logoutAll(user.id);
    await this.#save();
    this.#log("warn", `auth: password reset by owner · ${user.username}`);
    return this.publicUser(user);
  }

  /**
   * Change a password after verifying the current one. All sessions for the account
   * are revoked; the caller should mint a fresh session for the current browser.
   * @param {string} userId
   * @param {{currentPassword:unknown, newPassword:unknown}} input
   * @returns {Promise<object>} the public account
   */
  async changePassword(userId, { currentPassword, newPassword } = {}) {
    const user = this.#users.find((entry) => entry.id === userId);
    if (!user) throw new AuthError(401, "session no longer valid", "UNAUTHENTICATED");

    // Per-account lockout: a stolen session cannot use /password as an unbounded oracle
    // for guessing the current password.
    const lockKey = `pw:${userId}`;
    const lock = this.#lockouts.get(lockKey);
    if (lock && lock.until > Date.now()) {
      const seconds = Math.ceil((lock.until - Date.now()) / 1000);
      throw new AuthError(429, `too many attempts — try again in ${seconds}s`, "LOCKED");
    }
    // Reserve synchronously before the scrypt await (same race as login).
    const attempt = (lock?.fails || 0) + 1;
    this.#lockouts.set(lockKey, { fails: attempt, until: 0 });
    this.#pruneLockouts();

    const current = typeof currentPassword === "string" ? currentPassword : "";
    const derived = await derive(current, Buffer.from(user.salt, "hex"), user.params);
    const expected = Buffer.from(user.hash, "hex");
    if (derived.length !== expected.length || !timingSafeEqual(derived, expected)) {
      if (attempt >= LOCKOUT_THRESHOLD) {
        this.#lockouts.set(lockKey, { fails: 0, until: Date.now() + LOCKOUT_MS });
        this.#log("warn", `auth: password-change lockout armed for ${user.username}`);
        throw new AuthError(429, "too many attempts — locked for 15 minutes", "LOCKED");
      }
      throw new AuthError(401, "current password is incorrect", "INVALID_CREDENTIALS");
    }
    this.#lockouts.delete(lockKey);

    const next = validatePassword(newPassword, user.username);
    if (next === current) {
      throw new AuthError(400, "new password must differ from the current one", "INVALID_PASSWORD");
    }

    const salt = randomBytes(SALT_BYTES);
    const hash = await derive(next, salt, SCRYPT_PARAMS);
    user.salt = salt.toString("hex");
    user.hash = hash.toString("hex");
    user.params = { ...SCRYPT_PARAMS };
    await this.#save();
    this.logoutAll(user.id);
    this.#log("ok", `auth: password changed · ${user.username}`);
    return this.publicUser(user);
  }

  /** Remove expired sessions; called opportunistically by createSession/authenticate. */
  pruneSessions() {
    const now = Date.now();
    for (const [key, session] of this.#sessions) {
      if (now - session.createdAt > SESSION_TTL_MS || now - session.lastSeen > SESSION_IDLE_MS) {
        this.#sessions.delete(key);
      }
    }
  }

  /**
   * Persist accounts atomically: write a 0600 temp file in the same directory, then
   * rename over the target. Serialized so concurrent registrations cannot interleave.
   * @returns {Promise<void>}
   */
  #save() {
    const payload = JSON.stringify({ version: 1, users: this.#users }, null, 2);
    this.#saveChain = this.#saveChain
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(this.#dir, { recursive: true });
        const tmp = path.join(this.#dir, `.users-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
        await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await fs.rename(tmp, this.#file);
        if (this.#onPersist) {
          try {
            this.#onPersist("users.json");
          } catch {
            /* mirroring is best-effort; the local write already succeeded */
          }
        }
      });
    return this.#saveChain;
  }
}
