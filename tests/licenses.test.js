// tests/licenses.test.js — paid-instance access keys: mint, validate, redeem once, revoke,
// sign-up gating through /api/auth/register, and owner-only admin routes.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";

import { AuthStore } from "../server/auth.js";
import { createAuthRouter } from "../server/auth-routes.js";
import { LicenseStore, LICENSE_PLANS, hashKey, normalizeKey } from "../server/licenses.js";
import { SpectreStore } from "../server/state.js";
import { createRouter } from "../server/routes.js";

async function boot({ access = "license" } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-license-"));
  const auth = new AuthStore({ dir });
  await auth.load();
  const licenses = new LicenseStore({ dir });
  await licenses.load();
  const store = new SpectreStore();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ auth, signups: "closed", licenses: access === "license" ? licenses : null }));
  // Stand-in for index.js's session middleware: tests send the account role in a header.
  app.use("/api", (req, _res, next) => {
    const role = req.headers["x-test-role"];
    req.user = role ? { id: "test-user", role } : null;
    next();
  });
  app.use("/api", createRouter({ store, engine: {}, config: {}, licenses: access === "license" ? licenses : null, auth, access }));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  return {
    dir,
    auth,
    licenses,
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function post(base, route, body, headers = {}) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json(), headers: res.headers };
}

test("a minted key has the readable SPECTRE-XXXXX-XXXXX-XXXXX shape and only its hash is stored", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-license-"));
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const { keys, records } = await licenses.create({ count: 2, plan: "month", note: "launch batch" });
    assert.equal(keys.length, 2);
    assert.equal(new Set(keys).size, 2, "keys are distinct");
    for (const key of keys) {
      assert.match(key, /^SPECTRE-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
      assert.doesNotMatch(key, /[IO01]/, "no ambiguous characters");
    }
    assert.equal(records[0].plan, "month");
    assert.equal(records[0].days, 30);
    assert.equal(records[0].status, "unused");
    assert.equal(records[0].prefix, keys[0].slice(0, 13));

    const raw = await readFile(path.join(dir, "licenses.json"), "utf8");
    for (const key of keys) {
      assert.equal(raw.includes(key), false, "plaintext key never touches disk");
      assert.equal(raw.includes(normalizeKey(key)), false, "normalized key never touches disk");
      assert.equal(raw.includes(hashKey(key)), true, "hash is stored");
    }
    assert.equal(licenses.stats().unused, 2);
    assert.equal(licenses.hasUnused(), true);

    // A fresh store sees the same records.
    const reloaded = new LicenseStore({ dir });
    await reloaded.load();
    assert.equal(reloaded.stats().total, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("key validation is case- and separator-insensitive; redeem is one-shot and sets expiry", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-license-"));
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const { keys } = await licenses.create({ count: 1, plan: "week" });
    const messy = ` ${keys[0].toLowerCase().replace(/-/g, " ")} `;
    assert.equal(licenses.validate(messy).ok, true, "lowercase + spaces still validates");

    assert.equal(licenses.validate("SPECTRE-AAAAA-BBBBB-CCCCC").ok, false);
    assert.equal(licenses.validate("SPECTRE-AAAAA-BBBBB-CCCCC").reason, "unknown");

    const before = Date.now();
    const entitlement = await licenses.redeem(keys[0], { userId: "u1", username: "buyer" });
    assert.equal(entitlement.plan, "week");
    const expires = Date.parse(entitlement.expiresAt);
    assert.ok(expires > before + 6.9 * 86_400_000 && expires < before + 7.1 * 86_400_000, "7-day expiry");

    await assert.rejects(
      () => licenses.redeem(keys[0], { userId: "u2", username: "second" }),
      (error) => error.code === "LICENSE_REDEEMED" && error.status === 403,
    );
    assert.equal(licenses.validate(keys[0]).reason, "redeemed");

    assert.equal(LicenseStore.entitlement({ license: entitlement }).active, true);
    assert.equal(LicenseStore.entitlement({ license: { ...entitlement, expiresAt: new Date(Date.now() - 1000).toISOString() } }).active, false, "past expiry is inactive");
    assert.equal(LicenseStore.entitlement({ license: null }).active, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reservation blocks a concurrent double-redeem and releases cleanly on failure", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-license-"));
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const { keys } = await licenses.create({ count: 1, plan: "day" });
    const first = licenses.reserve(keys[0]);
    assert.throws(() => licenses.reserve(keys[0]), (error) => error.code === "LICENSE_PENDING");
    licenses.releaseReservation(first);
    const again = licenses.reserve(keys[0]);
    const committed = await licenses.commitReservation(again, { userId: "u9", username: "niner" });
    assert.equal(committed.plan, "day");
    assert.equal(licenses.stats().active, 1);
    assert.equal(licenses.stats().unused, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("license access: owner signs up free, later sign-ups need a valid unused key", async () => {
  const ctx = await boot();
  try {
    const owner = await post(ctx.base, "/api/auth/register", { username: "owner", password: "correct horse battery" });
    assert.equal(owner.status, 201);
    assert.equal(owner.json.data.user.role, "owner");
    assert.equal(owner.json.data.user.license, null, "owner needs no key");

    const status = await (await fetch(`${ctx.base}/api/auth/status`)).json();
    assert.equal(status.data.licenseRequired, true);

    const noKey = await post(ctx.base, "/api/auth/register", { username: "buyer", password: "correct horse battery" });
    assert.equal(noKey.status, 403);
    assert.equal(noKey.json.code, "LICENSE_REQUIRED");

    const badKey = await post(ctx.base, "/api/auth/register", {
      username: "buyer",
      password: "correct horse battery",
      licenseKey: "SPECTRE-AAAAA-BBBBB-CCCCC",
    });
    assert.equal(badKey.status, 403);
    assert.equal(badKey.json.code, "LICENSE_UNKNOWN");

    // A failed registration (bad password) must not burn the key.
    const { keys } = await ctx.licenses.create({ count: 1, plan: "month", note: "buyer one" });
    const weak = await post(ctx.base, "/api/auth/register", { username: "buyer", password: "short", licenseKey: keys[0] });
    assert.equal(weak.status, 400);
    assert.equal(ctx.licenses.validate(keys[0]).ok, true, "key still usable after a failed sign-up");

    const ok = await post(ctx.base, "/api/auth/register", {
      username: "buyer",
      password: "correct horse battery",
      licenseKey: keys[0],
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.data.user.role, "operator");
    assert.equal(ok.json.data.user.license.plan, "month");
    assert.ok(Date.parse(ok.json.data.user.license.expiresAt) > Date.now() + 29 * 86_400_000);
    assert.equal(ok.json.data.user.license.keyPrefix, keys[0].slice(0, 13));

    const reuse = await post(ctx.base, "/api/auth/register", {
      username: "third",
      password: "correct horse battery",
      licenseKey: keys[0],
    });
    assert.equal(reuse.status, 403);
    assert.equal(reuse.json.code, "LICENSE_REDEEMED");
    assert.equal(ctx.auth.hasUsers(), true);
  } finally {
    await ctx.close();
  }
});

test("owner-only license admin: guards, mint, list, revoke flips the account entitlement", async () => {
  const ctx = await boot();
  try {
    await post(ctx.base, "/api/auth/register", { username: "owner", password: "correct horse battery" });
    const { keys } = await ctx.licenses.create({ count: 1, plan: "week" });
    const buyer = await post(ctx.base, "/api/auth/register", {
      username: "buyer",
      password: "correct horse battery",
      licenseKey: keys[0],
    });
    const userId = buyer.json.data.user.id;

    const anon = await fetch(`${ctx.base}/api/admin/licenses`);
    assert.equal(anon.status, 403, "no user -> owner guard");

    const member = await fetch(`${ctx.base}/api/admin/licenses`, { headers: { "x-test-role": "operator" } });
    assert.equal(member.status, 403, "non-owner cannot read the vault");

    const minted = await post(
      ctx.base,
      "/api/admin/licenses",
      { count: 3, plan: "lifetime", note: "resellers" },
      { "x-test-role": "owner" },
    );
    assert.equal(minted.status, 200);
    assert.equal(minted.json.data.keys.length, 3);
    assert.equal(minted.json.data.records.every((record) => record.plan === "lifetime" && record.days === null), true);

    const listed = await (await fetch(`${ctx.base}/api/admin/licenses`, { headers: { "x-test-role": "owner" } })).json();
    assert.equal(listed.data.licenses.length, 4, "buyer's key + 3 minted");
    assert.equal(listed.data.stats.unused, 3);
    assert.equal(listed.data.stats.active, 1);
    assert.deepEqual(listed.data.plans.map((plan) => plan.id), Object.keys(LICENSE_PLANS));
    assert.equal(JSON.stringify(listed.data).includes(keys[0]), false, "list never echoes a full key");
    assert.equal(listed.data.licenses.find((record) => record.redeemedBy === userId)?.status, "active");

    const badPlan = await post(ctx.base, "/api/admin/licenses", { plan: "decade" }, { "x-test-role": "owner" });
    assert.equal(badPlan.status, 400);

    const target = listed.data.licenses.find((record) => record.redeemedBy === userId);
    assert.ok(target, "redeemed record visible");
    const revoked = await post(
      ctx.base,
      "/api/admin/licenses/revoke",
      { id: target.id },
      { "x-test-role": "owner" },
    );
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.data.license.status, "revoked");
    const account = ctx.auth.findById(userId);
    assert.equal(account.license.revoked, true, "account snapshot flipped to revoked");
    assert.equal(LicenseStore.entitlement(account).active, false, "revoked account loses entitlement");

    const missing = await post(ctx.base, "/api/admin/licenses/revoke", { id: "nope" }, { "x-test-role": "owner" });
    assert.equal(missing.status, 404);
  } finally {
    await ctx.close();
  }
});

test("without license mode the vault routes are owner-visible but inert and registration stays closed", async () => {
  const ctx = await boot({ access: "closed" });
  try {
    await post(ctx.base, "/api/auth/register", { username: "owner", password: "correct horse battery" });
    const closed = await post(ctx.base, "/api/auth/register", {
      username: "buyer",
      password: "correct horse battery",
      licenseKey: "SPECTRE-AAAAA-BBBBB-CCCCC",
    });
    assert.equal(closed.status, 403);
    assert.equal(closed.json.code, "SIGNUPS_CLOSED");

    const mint = await post(ctx.base, "/api/admin/licenses", { count: 1 }, { "x-test-role": "owner" });
    assert.equal(mint.status, 409, "no license store in closed mode");
  } finally {
    await ctx.close();
  }
});
