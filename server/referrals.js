// server/referrals.js — referral codes and the free-day reward.
//
// Every account owns a short code (8 chars from the same unambiguous alphabet the
// license keys use: no I, O, 0 or 1). A new signup carrying a valid code:
//   • starts with a 24-hour day plan immediately — no license key needed
//   • credits the inviter +1 day on their own plan (an active plan is extended,
//     a missing/expired plan becomes a fresh day pass; lifetime and revoked plans
//     are recorded but not changed)
//
// Codes live on users.json (`referralCode`), so the state-repo mirror keeps them.
// Accounts created before this feature get a deterministic code derived from their
// account id — stable across restarts and deploys with no migration write.

import { createHash, randomBytes } from "node:crypto";

/** Crockford-ish alphabet: no I, O, 0, 1 — unambiguous when read aloud or typed by hand. */
export const REFERRAL_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Length of a referral code. 32^8 ≈ 1.1e12 combinations. */
export const REFERRAL_CODE_LENGTH = 8;

/** Free days handed to the invited account at signup. */
export const REFERRAL_WELCOME_DAYS = 1;

/** Days added to the inviter's plan per rewarded signup. */
export const REFERRAL_REWARD_DAYS = 1;

/** Key prefix stamped on referral-granted entitlements (shown in the admin roster). */
export const REFERRAL_KEY_PREFIX = "referral";

/** Cap on stored referrals per account; keeps users.json bounded. */
export const REFERRAL_MAX_PER_USER = 50;

const DAY_MS = 86_400_000;
const CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

/**
 * Canonical form of a user-typed referral code: trim, uppercase, keep A–Z/0–9 only.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeReferralCode(value) {
  return String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 24);
}

/**
 * True when the normalized value is a code shape this system issues.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidReferralCode(value) {
  return CODE_PATTERN.test(normalizeReferralCode(value));
}

/**
 * Deterministic fallback code for accounts created before referral codes existed.
 * Stable for the life of the account id, so a restart or redeploy never changes it.
 * @param {unknown} userId
 * @returns {string}
 */
export function deriveReferralCode(userId) {
  const digest = createHash("sha256").update(`spectre-referral:${String(userId ?? "")}`).digest();
  let code = "";
  for (let index = 0; index < REFERRAL_CODE_LENGTH; index += 1) {
    code += REFERRAL_ALPHABET[digest[index] % REFERRAL_ALPHABET.length];
  }
  return code;
}

/**
 * Fresh random referral code (uniqueness against existing accounts is the caller's job).
 * @returns {string}
 */
export function randomReferralCode() {
  const bytes = randomBytes(REFERRAL_CODE_LENGTH);
  let code = "";
  for (let index = 0; index < REFERRAL_CODE_LENGTH; index += 1) {
    code += REFERRAL_ALPHABET[bytes[index] % REFERRAL_ALPHABET.length];
  }
  return code;
}

/**
 * The code an account owns: its stored code when valid, else the deterministic one.
 * @param {{id?: string, referralCode?: unknown}|null|undefined} user
 * @returns {string}
 */
export function referralCodeOf(user) {
  const stored = normalizeReferralCode(user?.referralCode);
  return CODE_PATTERN.test(stored) ? stored : deriveReferralCode(user?.id);
}

/**
 * 24-hour entitlement handed to the invited account at signup.
 * @param {number} [now] epoch ms
 * @returns {{plan:string, days:number, expiresAt:string, keyPrefix:string, revoked:boolean}}
 */
export function referralWelcomeLicense(now = Date.now()) {
  return {
    plan: "day",
    days: REFERRAL_WELCOME_DAYS,
    expiresAt: new Date(now + REFERRAL_WELCOME_DAYS * DAY_MS).toISOString(),
    keyPrefix: REFERRAL_KEY_PREFIX,
    revoked: false,
  };
}

/**
 * Add the referral reward to an inviter's entitlement. Pure — returns the next license
 * snapshot plus whether the inviter actually gained time.
 *
 *   no license / expired  → fresh 24-hour day pass, rewarded
 *   active dated license  → same plan, expiry pushed out one day, rewarded
 *   lifetime (expiresAt null) → unchanged, not rewarded (already unlimited)
 *   revoked               → unchanged, not rewarded (owner revocation is not undone)
 *
 * @param {{plan?:string, days?:number|null, expiresAt?:string|null, keyPrefix?:string|null, revoked?:boolean}|null|undefined} license
 * @param {number} [now] epoch ms
 * @returns {{license: object|null, rewarded: boolean, reason: "granted"|"extended"|"lifetime"|"revoked"}}
 */
export function applyReferralReward(license, now = Date.now()) {
  if (!license || typeof license !== "object") {
    return { license: referralWelcomeLicense(now), rewarded: true, reason: "granted" };
  }
  if (license.revoked === true) {
    return { license, rewarded: false, reason: "revoked" };
  }
  if (license.expiresAt === null || license.expiresAt === undefined) {
    return { license, rewarded: false, reason: "lifetime" };
  }
  const current = Date.parse(String(license.expiresAt));
  if (!Number.isFinite(current) || current <= now) {
    return { license: referralWelcomeLicense(now), rewarded: true, reason: "granted" };
  }
  return {
    license: { ...license, expiresAt: new Date(current + REFERRAL_REWARD_DAYS * DAY_MS).toISOString() },
    rewarded: true,
    reason: "extended",
  };
}

/**
 * Sanitize one stored referral entry loaded from users.json.
 * @param {any} entry
 * @returns {{userId:string, username:string, at:string|null, rewarded:boolean, reason:string}|null}
 */
export function sanitizeReferralEntry(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.userId !== "string") return null;
  return {
    userId: entry.userId,
    username: typeof entry.username === "string" ? entry.username : "",
    at: typeof entry.at === "string" ? entry.at : null,
    rewarded: entry.rewarded === true,
    reason: typeof entry.reason === "string" ? entry.reason : "",
  };
}

/**
 * Sanitize the `referredBy` snapshot stored on an invited account.
 * @param {any} value
 * @returns {{userId:string, username:string, code:string, at:string|null}|null}
 */
export function sanitizeReferredBy(value) {
  if (!value || typeof value !== "object" || typeof value.userId !== "string") return null;
  return {
    userId: value.userId,
    username: typeof value.username === "string" ? value.username : "",
    code: typeof value.code === "string" ? normalizeReferralCode(value.code) : "",
    at: typeof value.at === "string" ? value.at : null,
  };
}
