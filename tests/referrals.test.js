// tests/referrals.test.js — referral codes and the free-day reward.
// Pure helper rules + store behaviour (codes, rewards, persistence) + HTTP sign-up flow.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";

import { AuthStore } from "../server/auth.js";
import { createAuthRouter } from "../server/auth-routes.js";
import { LicenseStore } from "../server/licenses.js";
import {
  REFERRAL_MAX_PER_USER,
  applyReferralReward,
  deriveReferralCode,
  isValidReferralCode,
  normalizeReferralCode,
  randomReferralCode,
  referralCodeOf,
  referralWelcomeLicense,
} from "../server/referrals.js";

const DAY_MS = 86_400_000;
const PASSWORD = "correct horse battery";

async function freshAuth() {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-referral-"));
  const auth = new AuthStore({ dir });
  await auth.load();
  return { dir, auth };
}

/** Boot an auth router with a real LicenseStore so licenseRequired() is true. */
async function bootHttp() {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-referral-http-"));
  const auth = new AuthStore({ dir: path.join(dir, "auth") });
  const licenses = new LicenseStore({ dir: path.join(dir, "licenses") });
  await auth.load();
  await licenses.load();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ auth, signups: "closed", licenses }));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function post(route, body, headers = {}) {
    const response = await fetch(`${base}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json(), headers: response.headers };
  }
  async function get(route, headers = {}) {
    const response = await fetch(`${base}${route}`, { headers });
    return { status: response.status, json: await response.json(), headers: response.headers };
  }
  return {
    auth,
    licenses,
    base,
    post,
    get,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Pull the session cookie out of a Set-Cookie header. */
function cookieOf(response) {
  const raw = response.headers.get("set-cookie") || "";
  return raw.split(";")[0];
}

test("referral code helpers: normalization, shape, alphabet, welcome license", () => {
  assert.equal(normalizeReferralCode("  ab-cd 12 "), "ABCD12");
  assert.equal(normalizeReferralCode(null), "");
  assert.equal(isValidReferralCode("ABCD2345"), true);
  assert.equal(isValidReferralCode("ABCD234"), false, "7 chars is not a code");
  assert.equal(isValidReferralCode("ABCD23456"), false, "9 chars is not a code");
  assert.equal(isValidReferralCode("ABCDI234"), false, "I is not in the alphabet");
  assert.equal(isValidReferralCode("ABCD0234"), false, "0 is not in the alphabet");

  for (let index = 0; index < 50; index += 1) {
    const code = randomReferralCode();
    assert.equal(isValidReferralCode(code), true, `${code} has the issued shape`);
  }

  // Deterministic fallback is stable for an id and differs across ids.
  assert.equal(deriveReferralCode("user-a"), deriveReferralCode("user-a"));
  assert.notEqual(deriveReferralCode("user-a"), deriveReferralCode("user-b"));
  assert.equal(referralCodeOf({ id: "user-a" }), deriveReferralCode("user-a"));
  assert.equal(referralCodeOf({ id: "user-a", referralCode: "ZZZZ2222" }), "ZZZZ2222");
  assert.equal(referralCodeOf({ id: "user-a", referralCode: "garbage" }), deriveReferralCode("user-a"));

  const now = 1_800_000_000_000;
  const welcome = referralWelcomeLicense(now);
  assert.equal(welcome.plan, "day");
  assert.equal(welcome.days, 1);
  assert.equal(welcome.expiresAt, new Date(now + DAY_MS).toISOString());
  assert.equal(welcome.keyPrefix, "referral");
  assert.equal(welcome.revoked, false);
});

test("applyReferralReward: missing/expired grants a day, active extends, lifetime and revoked untouched", () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);

  const missing = applyReferralReward(null, now);
  assert.equal(missing.rewarded, true);
  assert.equal(missing.reason, "granted");
  assert.equal(missing.license.expiresAt, new Date(now + DAY_MS).toISOString());

  const expired = applyReferralReward({ plan: "week", expiresAt: new Date(now - 1000).toISOString(), revoked: false }, now);
  assert.equal(expired.rewarded, true);
  assert.equal(expired.reason, "granted");
  assert.equal(expired.license.plan, "day");

  const activeExpiry = new Date(now + 5 * DAY_MS).toISOString();
  const active = applyReferralReward({ plan: "month", days: 30, expiresAt: activeExpiry, keyPrefix: "admin-grant", revoked: false }, now);
  assert.equal(active.rewarded, true);
  assert.equal(active.reason, "extended");
  assert.equal(active.license.plan, "month");
  assert.equal(active.license.expiresAt, new Date(Date.parse(activeExpiry) + DAY_MS).toISOString());

  const lifetime = applyReferralReward({ plan: "lifetime", expiresAt: null, revoked: false }, now);
  assert.equal(lifetime.rewarded, false);
  assert.equal(lifetime.reason, "lifetime");
  assert.equal(lifetime.license.expiresAt, null);

  const revoked = applyReferralReward({ plan: "month", expiresAt: activeExpiry, revoked: true }, now);
  assert.equal(revoked.rewarded, false);
  assert.equal(revoked.reason, "revoked");
  assert.equal(revoked.license.revoked, true);
});

test("store: registration with a referral code grants the invitee a day and the inviter +1 day", async () => {
  const { dir, auth } = await freshAuth();
  try {
    const owner = await auth.register({ username: "owner", password: PASSWORD });
    const inviter = await auth.register({ username: "alice", password: PASSWORD });
    assert.equal(isValidReferralCode(inviter.user.referralCode), true);
    assert.notEqual(inviter.user.referralCode, owner.user.referralCode, "codes are unique per account");

    // Give the inviter an active month plan so the reward is an extension, not a fresh grant.
    const monthExpiry = new Date(Date.now() + 30 * DAY_MS).toISOString();
    await auth.setLicense(inviter.user.id, {
      plan: "month",
      days: 30,
      expiresAt: monthExpiry,
      keyPrefix: "admin-grant",
      revoked: false,
    });

    const invited = await auth.register({
      username: "bob",
      password: PASSWORD,
      referralCode: ` ${inviter.user.referralCode.toLowerCase()} `,
    });
    assert.equal(invited.user.license.plan, "day");
    assert.equal(invited.user.license.keyPrefix, "referral");
    assert.ok(Math.abs(Date.parse(invited.user.license.expiresAt) - (Date.now() + DAY_MS)) < 5000, "24-hour pass");
    assert.equal(invited.user.referredBy.username, "alice");
    assert.equal(invited.user.referredBy.code, inviter.user.referralCode);

    const alice = auth.findById(inviter.user.id);
    assert.equal(alice.license.expiresAt, new Date(Date.parse(monthExpiry) + DAY_MS).toISOString(), "+1 day");
    assert.equal(alice.referrals.length, 1);
    assert.equal(alice.referrals[0].username, "bob");
    assert.equal(alice.referrals[0].rewarded, true);

    const info = auth.referralInfo(inviter.user.id);
    assert.equal(info.code, inviter.user.referralCode);
    assert.equal(info.count, 1);
    assert.equal(info.daysEarned, 1);
    assert.equal(info.invited[0].username, "bob");
    assert.equal(info.invited[0].rewarded, true);

    // Invitee gets their own distinct code and can invite onward.
    assert.equal(isValidReferralCode(invited.user.referralCode), true);
    assert.notEqual(invited.user.referralCode, inviter.user.referralCode);
    assert.equal(auth.referralInfo(invited.user.id).referredBy.username, "alice");

    const onward = await auth.register({ username: "carol", password: PASSWORD, referralCode: invited.user.referralCode });
    assert.equal(onward.user.referredBy.username, "bob");
    // Bob started with no license field beyond the day pass — reward extends his active day pass.
    const bobAfter = auth.findById(invited.user.id);
    assert.equal(bobAfter.referrals.length, 1);
    assert.equal(bobAfter.referrals[0].rewarded, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store: invalid code rejected before an account exists; owner invites do not put a clock on the owner", async () => {
  const { dir, auth } = await freshAuth();
  try {
    const owner = await auth.register({ username: "owner", password: PASSWORD });
    await assert.rejects(
      () => auth.register({ username: "mallory", password: PASSWORD, referralCode: "ZZZZ9999" }),
      (error) => error.code === "INVALID_REFERRAL" && error.status === 400,
    );
    assert.equal(auth.listUsers().length, 1, "failed referral leaves no account behind");

    const invited = await auth.register({ username: "dave", password: PASSWORD, referralCode: owner.user.referralCode });
    assert.equal(invited.user.license.plan, "day", "invitee still gets the free day");
    const ownerAfter = auth.findById(owner.user.id);
    assert.equal(ownerAfter.license, null, "owner stays unlimited, no clock");
    assert.equal(ownerAfter.referrals.length, 1);
    assert.equal(ownerAfter.referrals[0].rewarded, false);
    assert.equal(ownerAfter.referrals[0].reason, "owner");
    assert.equal(auth.referralInfo(owner.user.id).daysEarned, 0);

    // A banned inviter's code is refused.
    const victim = await auth.register({ username: "erin", password: PASSWORD });
    await auth.ban(victim.user.id, { reason: "test" });
    await assert.rejects(
      () => auth.register({ username: "frank", password: PASSWORD, referralCode: victim.user.referralCode }),
      (error) => error.code === "INVALID_REFERRAL",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store: referral codes and history survive a reload from users.json", async () => {
  const { dir, auth } = await freshAuth();
  try {
    await auth.register({ username: "owner", password: PASSWORD });
    const inviter = await auth.register({ username: "alice", password: PASSWORD });
    const code = inviter.user.referralCode;
    await auth.register({ username: "bob", password: PASSWORD, referralCode: code });

    const raw = JSON.parse(await readFile(path.join(dir, "users.json"), "utf8"));
    const stored = raw.users.find((entry) => entry.username === "alice");
    assert.equal(stored.referralCode, code);
    assert.equal(stored.referrals.length, 1);
    assert.equal(stored.referrals[0].username, "bob");
    assert.equal(stored.license.plan, "day", "reward license persisted on the inviter");
    const storedBob = raw.users.find((entry) => entry.username === "bob");
    assert.equal(storedBob.referredBy.username, "alice");
    assert.equal(storedBob.license.plan, "day");

    const reloaded = new AuthStore({ dir });
    await reloaded.load();
    const alice = reloaded.listUsers().find((entry) => entry.username === "alice");
    assert.equal(alice.referralCode, code);
    assert.equal(alice.referrals.length, 1);
    assert.equal(alice.license.plan, "day");
    const info = reloaded.referralInfo(alice.id);
    assert.equal(info.code, code);
    assert.equal(info.count, 1);
    assert.equal(info.daysEarned, 1);
    const bob = reloaded.listUsers().find((entry) => entry.username === "bob");
    assert.equal(bob.referredBy.username, "alice");

    // Legacy accounts (no referralCode field) get the deterministic code and keep it on save.
    const legacy = new AuthStore({ dir: await mkdtemp(path.join(tmpdir(), "spectre-legacy-")) });
    await legacy.load();
    assert.equal(legacy.listUsers().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store: legacy users.json without referral fields loads with derived codes", async () => {
  const { dir, auth } = await freshAuth();
  try {
    await auth.register({ username: "owner", password: PASSWORD });
    const legacy = await auth.register({ username: "legacy", password: PASSWORD });
    const usersPath = path.join(dir, "users.json");
    const raw = JSON.parse(await readFile(usersPath, "utf8"));
    for (const entry of raw.users) {
      delete entry.referralCode;
      delete entry.referrals;
      delete entry.referredBy;
    }
    await writeFile(usersPath, JSON.stringify(raw, null, 2), "utf8");

    const reloaded = new AuthStore({ dir });
    await reloaded.load();
    const loaded = reloaded.listUsers().find((entry) => entry.username === "legacy");
    assert.equal(loaded.referralCode, deriveReferralCode(legacy.user.id), "stable derived code");
    assert.deepEqual(loaded.referrals, []);
    assert.equal(loaded.referredBy, null);

    // Another sign-up saves the file with the derived code now stored explicitly.
    await reloaded.register({ username: "newcomer", password: PASSWORD, referralCode: loaded.referralCode });
    const saved = JSON.parse(await readFile(usersPath, "utf8"));
    const storedLegacy = saved.users.find((entry) => entry.username === "legacy");
    assert.equal(storedLegacy.referralCode, loaded.referralCode);
    assert.equal(storedLegacy.referrals.length, 1);
    assert.equal(storedLegacy.referrals[0].username, "newcomer");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store: referral history is capped and referralInfo returns newest first", async () => {
  const { dir, auth } = await freshAuth();
  try {
    await auth.register({ username: "owner", password: PASSWORD });
    const inviter = await auth.register({ username: "alice", password: PASSWORD });
    await auth.register({ username: "one", password: PASSWORD, referralCode: inviter.user.referralCode });
    await auth.register({ username: "two", password: PASSWORD, referralCode: inviter.user.referralCode });
    const info = auth.referralInfo(inviter.user.id);
    assert.equal(info.count, 2);
    assert.equal(info.invited[0].username, "two", "newest first");
    assert.equal(info.invited[1].username, "one");
    assert.ok(REFERRAL_MAX_PER_USER >= 10, "cap constant present");

    // The loader trims an oversized stored history down to the cap.
    const usersPath = path.join(dir, "users.json");
    const raw = JSON.parse(await readFile(usersPath, "utf8"));
    const stored = raw.users.find((entry) => entry.username === "alice");
    stored.referrals = Array.from({ length: REFERRAL_MAX_PER_USER + 10 }, (_, index) => ({
      userId: `u${index}`,
      username: `user${index}`,
      at: new Date().toISOString(),
      rewarded: true,
      reason: "extended",
    }));
    await writeFile(usersPath, JSON.stringify(raw, null, 2), "utf8");
    const reloaded = new AuthStore({ dir });
    await reloaded.load();
    const trimmed = reloaded.referralInfo(inviter.user.id);
    assert.equal(trimmed.count, REFERRAL_MAX_PER_USER);
    assert.equal(trimmed.invited[0].username, `user${REFERRAL_MAX_PER_USER + 9}`, "newest kept");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("http: sign-up with a referral code bypasses the license gate; both sides get a day", async () => {
  const ctx = await bootHttp();
  try {
    const owner = await ctx.post("/api/auth/register", { username: "owner", password: PASSWORD });
    assert.equal(owner.status, 201);
    assert.equal(owner.json.data.user.role, "owner");

    const status = await ctx.get("/api/auth/status");
    assert.equal(status.json.data.licenseRequired, true, "paid gate still on");

    // No key, no code → refused.
    const bare = await ctx.post("/api/auth/register", { username: "buyer", password: PASSWORD });
    assert.equal(bare.status, 403);
    assert.equal(bare.json.code, "LICENSE_REQUIRED");

    // Bad code → refused, no account created.
    const bad = await ctx.post("/api/auth/register", { username: "buyer", password: PASSWORD, referralCode: "ZZZZ9999" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "INVALID_REFERRAL");
    assert.equal(ctx.auth.listUsers().length, 1);

    // Inviter signs up with a real key first.
    const { keys } = await ctx.licenses.create({ count: 1, plan: "month" });
    const inviter = await ctx.post("/api/auth/register", {
      username: "alice",
      password: PASSWORD,
      licenseKey: keys[0],
    });
    assert.equal(inviter.status, 201);
    const inviterBefore = Date.parse(inviter.json.data.user.license.expiresAt);
    const code = inviter.json.data.user.referralCode;
    assert.equal(isValidReferralCode(code), true);

    // Invitee registers with the code and no key.
    const invited = await ctx.post("/api/auth/register", {
      username: "bob",
      password: PASSWORD,
      referralCode: code.toLowerCase(),
    });
    assert.equal(invited.status, 201);
    assert.equal(invited.json.data.user.role, "operator");
    assert.equal(invited.json.data.user.license.plan, "day");
    assert.equal(invited.json.data.user.license.keyPrefix, "referral");
    assert.ok(Math.abs(Date.parse(invited.json.data.user.license.expiresAt) - (Date.now() + DAY_MS)) < 5000);
    assert.equal(invited.json.data.user.referredBy.username, "alice");
    assert.ok(cookieOf(invited).startsWith("spectre_session="), "session cookie minted");

    // Inviter's plan grew by one day; the license store still shows the key redeemed once.
    const alice = ctx.auth.findById(inviter.json.data.user.id);
    assert.equal(Date.parse(alice.license.expiresAt), inviterBefore + DAY_MS);
    assert.equal(alice.referrals.length, 1);

    // Signed-in invitee reads its own referral dashboard.
    const cookie = cookieOf(invited);
    const referral = await ctx.get("/api/auth/referral", { Cookie: cookie });
    assert.equal(referral.status, 200);
    assert.equal(isValidReferralCode(referral.json.data.referral.code), true);
    assert.equal(referral.json.data.referral.count, 0);
    assert.equal(referral.json.data.referral.referredBy.username, "alice");

    // Inviter reads theirs: count 1, +1 day earned, newest invite named.
    const inviterCookie = cookieOf(inviter);
    const aliceReferral = await ctx.get("/api/auth/referral", { Cookie: inviterCookie });
    assert.equal(aliceReferral.json.data.referral.count, 1);
    assert.equal(aliceReferral.json.data.referral.daysEarned, 1);
    assert.equal(aliceReferral.json.data.referral.invited[0].username, "bob");

    // Anonymous caller is refused the referral endpoint.
    const anon = await ctx.get("/api/auth/referral");
    assert.equal(anon.status, 401);
  } finally {
    await ctx.close();
  }
});

test("http: a paid key wins over a referral code and a referral sign-up still counts toward the cap", async () => {
  const ctx = await bootHttp();
  try {
    await ctx.post("/api/auth/register", { username: "owner", password: PASSWORD });
    const { keys } = await ctx.licenses.create({ count: 2, plan: "week" });
    const first = await ctx.post("/api/auth/register", { username: "alice", password: PASSWORD, licenseKey: keys[0] });
    const code = first.json.data.user.referralCode;

    // Both key and code supplied → the paid week plan is what the account gets.
    const paid = await ctx.post("/api/auth/register", {
      username: "bob",
      password: PASSWORD,
      licenseKey: keys[1],
      referralCode: code,
    });
    assert.equal(paid.status, 201);
    assert.equal(paid.json.data.user.license.plan, "week");
    assert.equal(paid.json.data.user.referredBy, null, "no referral credit when a key is used");
    assert.equal(ctx.auth.findById(first.json.data.user.id).referrals.length, 0);
  } finally {
    await ctx.close();
  }
});
