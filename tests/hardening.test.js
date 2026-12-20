// tests/hardening.test.js — regression tests for the security audit fixes:
// payment-hijack guard, historical-tx replay, post-expiry payments, concurrent txid
// claims, offset capacity, per-IP login lockout, password-change lockout, XFP parsing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { DEFAULT_WALLETS, PaymentError, createPayments } from "../server/payments.js";
import { LicenseStore } from "../server/licenses.js";
import { AuthError, AuthStore, IP_FAILURE_THRESHOLD, MAX_SESSIONS_PER_USER } from "../server/auth.js";
import { isSecureRequest, securityHeaders } from "../server/security.js";

const RATES = {
  bitcoin: { eur: 90000 },
  ethereum: { eur: 3000 },
  litecoin: { eur: 90 },
  solana: { eur: 150 },
};

/** Build a payments harness with a router-style fetch mock. */
async function withPayments(routes, options, run) {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-hard-"));
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const fetchImpl = async (url, init = {}) => {
      const href = String(url);
      if (href.includes("coingecko.com")) {
        return { ok: true, status: 200, json: async () => RATES };
      }
      for (const [needle, handler] of Object.entries(routes)) {
        if (href.includes(needle)) {
          const body = await handler(href, init);
          if (body === null) return { ok: false, status: 404, json: async () => ({}) };
          return { ok: true, status: 200, json: async () => body };
        }
      }
      throw new Error(`unexpected fetch ${href}`);
    };
    const payments = createPayments({ dir, licenses, env: {}, fetchImpl, ...options });
    await payments.load();
    await run({ dir, licenses, payments });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readOrders = async (dir) => JSON.parse(await readFile(path.join(dir, "orders.json"), "utf8")).orders;

/* ------------------------------------------------------------- payments */

test("payment hijack blocked: attacker cannot claim a victim's exact payment on another order", async () => {
  let chainTx = null;
  const routes = {
    "blockstream.info/api/tx/": () => chainTx,
  };
  await withPayments(routes, {}, async ({ dir, licenses, payments }) => {
    const victim = await payments.createOrder({ plan: "week", coin: "BTC" });
    const attacker = await payments.createOrder({ plan: "week", coin: "BTC" });
    const stored = await readOrders(dir);
    const victimUnits = Number(stored.find((o) => o.id === victim.id).units);
    assert.notEqual(stored.find((o) => o.id === attacker.id).units, String(victimUnits), "distinct unique amounts");

    const txid = "ab".repeat(32);
    chainTx = {
      txid,
      status: { confirmed: true, block_time: Math.floor(Date.parse(victim.createdAt) / 1000) + 20 },
      vout: [{ scriptpubkey_address: DEFAULT_WALLETS.BTC, value: victimUnits }],
    };

    // Attacker submits the victim's txid on the attacker's own order first.
    const hijack = await payments.checkOrder(attacker.id, { txid });
    assert.equal(hijack.status, "pending", "attacker order does not settle with the victim's amount");
    assert.equal(licenses.stats().total, 0, "no key minted for the attacker");

    // The victim's own claim still succeeds.
    const settled = await payments.checkOrder(victim.id, { txid });
    assert.equal(settled.status, "paid");
    assert.ok(settled.licenseKey);
  });
});

test("historical tx replay blocked: a tx mined before the order existed is rejected", async () => {
  const txid = "cd".repeat(32);
  let blockTime = 0;
  let units = 0;
  const routes = {
    "blockstream.info/api/tx/": () => ({
      txid,
      status: { confirmed: true, block_time: blockTime },
      vout: [{ scriptpubkey_address: DEFAULT_WALLETS.BTC, value: units }],
    }),
  };
  await withPayments(routes, {}, async ({ dir, payments }) => {
    const order = await payments.createOrder({ plan: "week", coin: "BTC" });
    const stored = await readOrders(dir);
    units = Number(stored[0].units);
    blockTime = Math.floor(Date.parse(order.createdAt) / 1000) - 180 * 86400; // 6 months old
    await assert.rejects(
      () => payments.checkOrder(order.id, { txid }),
      (error) => error instanceof PaymentError && error.status === 409 && error.code === "TX_TOO_OLD",
    );
  });
});

test("post-expiry payment rejected: a tx mined long after expiry does not settle the order", async () => {
  let clock = Date.parse("2026-12-20T12:00:00Z");
  const txid = "0x" + "77".repeat(32);
  let minedAt = 0;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("coingecko.com")) return { ok: true, status: 200, json: async () => RATES };
    const request = JSON.parse(String(init.body));
    const result =
      request.method === "eth_getTransactionByHash"
        ? { hash: txid, to: DEFAULT_WALLETS.ETH.toLowerCase(), value: "0x" + (1000000000000000n).toString(16), blockNumber: "0x20" }
        : request.method === "eth_getTransactionReceipt"
          ? { status: "0x1", blockNumber: "0x20" }
          : request.method === "eth_getBlockByNumber"
            ? { number: "0x20", timestamp: "0x" + minedAt.toString(16) }
            : null;
    return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  };
  await withPayments({}, { fetchImpl, orderTtlMs: 60_000, now: () => clock }, async ({ payments }) => {
    const order = await payments.createOrder({ plan: "day", coin: "ETH" });
    clock += 30 * 60_000; // checked 30 minutes after the 60s order expired
    minedAt = Math.floor((clock - 5 * 60_000) / 1000); // mined 25 min after creation, ~24 min after expiry (> 15 min grace)
    await assert.rejects(
      () => payments.checkOrder(order.id, { txid }),
      (error) => error instanceof PaymentError && error.status === 409 && error.code === "ORDER_EXPIRED",
    );
  });
});

test("concurrent same-txid claim on two orders mints exactly one license", async () => {
  const txid = "ef".repeat(32);
  let received = 0;
  const routes = {
    "blockstream.info/api/tx/": () => ({
      txid,
      status: { confirmed: true, block_time: Math.floor(Date.now() / 1000) + 5 },
      vout: [{ scriptpubkey_address: DEFAULT_WALLETS.BTC, value: received }],
    }),
  };
  await withPayments(routes, {}, async ({ dir, licenses, payments }) => {
    const first = await payments.createOrder({ plan: "month", coin: "BTC" });
    const second = await payments.createOrder({ plan: "month", coin: "BTC" });
    const stored = await readOrders(dir);
    const base = BigInt(stored.find((o) => o.id === first.id).baseUnits);
    // A 2% shortfall transfer is tolerated by the explicit path for either order, so
    // both accept it — the txid reservation must let only one of them mint.
    received = Number((base * 98n) / 100n);
    const results = await Promise.allSettled([
      payments.checkOrder(first.id, { txid }),
      payments.checkOrder(second.id, { txid }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one order settles");
    assert.equal(rejected.length, 1, "the other is rejected");
    assert.equal(rejected[0].reason instanceof PaymentError, true);
    assert.equal(rejected[0].reason.code, "TX_ALREADY_USED");
    assert.equal(licenses.stats().total, 1, "one license minted, never two");
  });
});

test("offset capacity: orders never share an exact amount; a full offset space refuses with 503", async () => {
  await withPayments({}, {}, async ({ payments }) => {
    const amounts = [];
    let capacityError = null;
    for (let index = 0; index < 40; index += 1) {
      try {
        const order = await payments.createOrder({ plan: "day", coin: "BTC" });
        amounts.push(order.amount);
      } catch (error) {
        capacityError = error;
        break;
      }
    }
    assert.ok(amounts.length >= 15, `expected at least 15 concurrent BTC offsets, got ${amounts.length}`);
    assert.equal(new Set(amounts).size, amounts.length, "every pending order amount is distinct");
    assert.ok(capacityError instanceof PaymentError);
    assert.equal(capacityError.status, 503);
    assert.equal(capacityError.code, "ORDER_CAPACITY");
  });
});

/* ----------------------------------------------------------------- auth */

async function freshAuth() {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-hard-auth-"));
  const store = new AuthStore({ dir });
  await store.load();
  return { dir, store };
}

test("login lockout is per (account, IP): an attacker cannot lock the owner out from another address", async () => {
  const { dir, store } = await freshAuth();
  try {
    await store.register({ username: "owner", password: "correct horse battery" });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await assert.rejects(
        store.login({ username: "owner", password: `wrong-${attempt}-guess`, ip: "203.0.113.9" }),
        (error) => error instanceof AuthError && (error.status === 401 || error.status === 429),
      );
    }
    await assert.rejects(
      store.login({ username: "owner", password: "correct horse battery", ip: "203.0.113.9" }),
      (error) => error instanceof AuthError && error.status === 429,
      "the attacking address is locked",
    );
    const owner = await store.login({ username: "owner", password: "correct horse battery", ip: "198.51.100.7" });
    assert.equal(owner.user.username, "owner", "the owner's own address still signs in");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("password change is rate-limited: five wrong current passwords arm a lockout", async () => {
  const { dir, store } = await freshAuth();
  try {
    const { user } = await store.register({ username: "owner", password: "correct horse battery" });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await assert.rejects(
        store.changePassword(user.id, { currentPassword: `wrong-${attempt}`, newPassword: "another long passphrase" }),
        (error) => error instanceof AuthError && error.status === 401,
      );
    }
    await assert.rejects(
      store.changePassword(user.id, { currentPassword: "wrong-final", newPassword: "another long passphrase" }),
      (error) => error instanceof AuthError && error.status === 429,
    );
    await assert.rejects(
      store.changePassword(user.id, { currentPassword: "correct horse battery", newPassword: "another long passphrase" }),
      (error) => error instanceof AuthError && error.status === 429,
      "even the right current password stays blocked during the lockout",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------- security */

test("isSecureRequest treats a proxied https hop as secure even when a client prepends http", () => {
  assert.equal(isSecureRequest({ secure: false, headers: { "x-forwarded-proto": "https" } }), true);
  assert.equal(isSecureRequest({ secure: false, headers: { "x-forwarded-proto": "http, https" } }), true);
  assert.equal(isSecureRequest({ secure: false, headers: { "x-forwarded-proto": "http" } }), false);
  assert.equal(isSecureRequest({ secure: false, headers: {} }), false);
  assert.equal(isSecureRequest({ secure: true, headers: {} }), true);
});

/* -------------------------------------------------------- licenses / auth */

test("a paid account keeps its license entitlement across a restart (reload from disk)", async () => {
  const { dir, store } = await freshAuth();
  try {
    await store.register({ username: "owner", password: "correct horse battery" });
    const { user } = await store.register({ username: "buyer", password: "another long passphrase" });
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const minted = await licenses.create({ count: 1, plan: "month", note: "test" });
    await licenses.redeem(minted.keys[0], { userId: user.id, username: user.username });
    const entitlement = licenses.validate(minted.keys[0]);
    assert.equal(entitlement.ok, false, "key is now redeemed");
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await store.setLicense(user.id, { plan: "month", days: 30, expiresAt, keyPrefix: minted.records[0].prefix });

    // Simulate a deploy/restart: a fresh store loads the same users.json.
    const reloaded = new AuthStore({ dir });
    await reloaded.load();
    const after = reloaded.findById(user.id);
    assert.ok(after.license, "license snapshot survives the reload");
    assert.equal(after.license.plan, "month");
    assert.equal(after.license.expiresAt, expiresAt);
    assert.equal(after.license.keyPrefix, minted.records[0].prefix);
    assert.equal(LicenseStore.entitlement(after).active, true, "operator stays entitled after restart");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent wrong logins cannot race past the lockout counter", async () => {
  const { dir, store } = await freshAuth();
  try {
    await store.register({ username: "owner", password: "correct horse battery" });
    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        store.login({ username: "owner", password: `wrong-guess-${index}`, ip: "203.0.113.5" }),
      ),
    );
    const locked = attempts.filter(
      (entry) => entry.status === "rejected" && entry.reason instanceof AuthError && entry.reason.status === 429,
    );
    assert.ok(locked.length >= 1, "at least one concurrent attempt sees the lockout");
    await assert.rejects(
      () => store.login({ username: "owner", password: "correct horse battery", ip: "203.0.113.5" }),
      (error) => error instanceof AuthError && error.status === 429 && error.code === "LOCKED",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a license revoked mid-signup cannot be committed, and revoke by id never falls through to a prefix", async () => {
  const { dir } = await freshAuth();
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const { keys, records } = await licenses.create({ count: 2, plan: "day" });
    const reservation = licenses.reserve(keys[0]);
    await licenses.revoke({ id: records[0].id });
    await assert.rejects(
      () => licenses.commitReservation(reservation, { userId: "u1", username: "buyer" }),
      (error) => error?.code === "LICENSE_REVOKED" && error.status === 403,
    );
    // An explicit id that does not exist must not fall through and revoke by prefix.
    await assert.rejects(
      () => licenses.revoke({ id: "no-such-id", prefix: records[1].prefix }),
      (error) => error?.code === "LICENSE_NOT_FOUND",
    );
    const second = licenses.validate(keys[1]);
    assert.equal(second.ok, true, "the second key was not touched by the mismatched revoke");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed logins are budgeted per source IP across rotating usernames", async () => {
  const { dir, store } = await freshAuth();
  try {
    await store.register({ username: "owner", password: "correct horse battery" });
    const attackerIp = "203.0.113.44";
    for (let index = 0; index < IP_FAILURE_THRESHOLD; index += 1) {
      await assert.rejects(
        store.login({ username: `ghost-${index}`, password: "wrong password guess", ip: attackerIp }),
        (error) => error instanceof AuthError && error.status === 401,
      );
    }
    await assert.rejects(
      store.login({ username: "owner", password: "correct horse battery", ip: attackerIp }),
      (error) => error instanceof AuthError && error.status === 429 && error.code === "LOCKED",
      "the address is parked even with valid credentials once its failure budget is spent",
    );
    const owner = await store.login({ username: "owner", password: "correct horse battery", ip: "198.51.100.7" });
    assert.equal(owner.user.username, "owner", "another address is unaffected");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sessions are capped per account: the newest stays valid and the total never exceeds the cap", async () => {
  const { dir, store } = await freshAuth();
  try {
    const { user } = await store.register({ username: "owner", password: "correct horse battery" });
    const tokens = [];
    for (let index = 0; index < MAX_SESSIONS_PER_USER + 5; index += 1) {
      tokens.push(store.createSession(user.id, { ip: "198.51.100.2" }).token);
    }
    const live = tokens.filter((token) => store.authenticate(token));
    assert.equal(live.length, MAX_SESSIONS_PER_USER, `exactly ${MAX_SESSIONS_PER_USER} live sessions survive`);
    assert.equal(store.authenticate(tokens[tokens.length - 1])?.username, "owner", "newest session works");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("security headers: CSP locks script attributes and frames; TLS adds HSTS and upgrade-insecure-requests", () => {
  const collect = (req) => {
    const headers = {};
    securityHeaders()(req, { setHeader: (name, value) => { headers[name] = value; } }, () => {});
    return headers;
  };
  const https = collect({ secure: true, headers: {} });
  assert.match(https["Content-Security-Policy"], /script-src 'self'/);
  assert.match(https["Content-Security-Policy"], /script-src-attr 'none'/);
  assert.match(https["Content-Security-Policy"], /frame-src 'none'/);
  assert.match(https["Content-Security-Policy"], /frame-ancestors 'none'/);
  assert.match(https["Content-Security-Policy"], /upgrade-insecure-requests/);
  assert.match(https["Strict-Transport-Security"], /max-age=31536000/);
  assert.equal(https["X-XSS-Protection"], "0");
  assert.equal(https["Origin-Agent-Cluster"], "?1");
  assert.equal(https["X-Content-Type-Options"], "nosniff");
  const http = collect({ secure: false, headers: {} });
  assert.equal(http["Strict-Transport-Security"], undefined, "no HSTS over plain HTTP");
  assert.doesNotMatch(http["Content-Security-Policy"], /upgrade-insecure-requests/);
});
