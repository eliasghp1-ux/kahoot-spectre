// tests/payments.test.js — crypto checkout: order maths, unique amounts, on-chain verification
// against mocked chain APIs, single-use txids, expiry, and automatic license minting.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  PAY_COINS,
  PLAN_PRICES_EUR,
  DEFAULT_WALLETS,
  PaymentError,
  createPayments,
  formatAmount,
  isAcceptablePayment,
  isValidAddress,
  normalizeTxid,
} from "../server/payments.js";
import { LicenseStore } from "../server/licenses.js";

const RATES = {
  bitcoin: { eur: 90000 },
  ethereum: { eur: 3000 },
  litecoin: { eur: 90 },
  solana: { eur: 150 },
};

/** Router-style fetch mock: matches on URL substring, records every call. */
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, method: init.method || "GET", body: init.body ? String(init.body) : null });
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
  return { fetchImpl, calls };
}

async function withPayments(options, run) {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-pay-"));
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const payments = createPayments({ dir, licenses, env: {}, ...options });
    await payments.load();
    await run({ dir, licenses, payments });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("coin catalogue: operator wallets validate and config exposes plans + coins", async () => {
  for (const coin of ["BTC", "ETH", "LTC", "SOL"]) {
    assert.ok(isValidAddress(coin, DEFAULT_WALLETS[coin]), `${coin} default wallet is well-formed`);
  }
  assert.equal(isValidAddress("BTC", "not-an-address"), false);
  assert.equal(isValidAddress("ETH", "0x1234"), false);

  await withPayments({ fetchImpl: mockFetch({}).fetchImpl }, async ({ payments }) => {
    assert.equal(payments.enabled, true);
    const cfg = payments.config();
    assert.deepEqual(cfg.plans.map((p) => p.id), ["day", "week", "month", "lifetime"]);
    assert.deepEqual(cfg.plans.map((p) => p.eur), [3, 7, 15, 40]);
    assert.deepEqual(cfg.coins.map((c) => c.id), ["BTC", "ETH", "LTC", "SOL"]);
    for (const coin of cfg.coins) assert.equal(coin.address, DEFAULT_WALLETS[coin.id]);
  });
});

test("formatAmount and normalizeTxid keep base units exact", () => {
  const btc = PAY_COINS.BTC;
  assert.equal(formatAmount(3334n, btc), "0.00003334");
  assert.equal(formatAmount(100000000n, btc), "1");
  assert.equal(formatAmount(150000000n, btc), "1.5");
  assert.equal(normalizeTxid("ETH", "0x" + "AB".repeat(32)), "0x" + "ab".repeat(32));
  assert.equal(normalizeTxid("BTC", "zz"), "");
  assert.equal(normalizeTxid("SOL", "5".repeat(87)), "5".repeat(87));
});

test("createOrder converts EUR at the live rate, adds a unique offset, and persists orders.json", async () => {
  await withPayments({ fetchImpl: mockFetch({}).fetchImpl }, async ({ dir, payments }) => {
    const first = await payments.createOrder({ plan: "day", coin: "BTC" });
    const second = await payments.createOrder({ plan: "day", coin: "BTC" });
    assert.equal(first.status, "pending");
    assert.equal(first.eur, PLAN_PRICES_EUR.day);
    assert.equal(first.address, DEFAULT_WALLETS.BTC);
    assert.match(first.id, /^ord_[0-9a-f]{24}$/);
    assert.notEqual(first.amount, second.amount, "two pending orders never share an exact amount");

    const stored = JSON.parse(await readFile(path.join(dir, "orders.json"), "utf8"));
    assert.equal(stored.orders.length, 2);
    const order = stored.orders[0];
    const base = BigInt(order.baseUnits);
    const units = BigInt(order.units);
    // 3 EUR at 90 000 EUR/BTC = 3333.33 sat → 3333 base + 1..60 offset sat.
    assert.equal(base, 3333n);
    assert.ok(units > base && units <= base + 60n);
    assert.equal(formatAmount(units, PAY_COINS.BTC), first.amount);
    assert.ok(isAcceptablePayment(order, units, false), "exact amount matches");
    assert.ok(isAcceptablePayment(order, units + 1n, false), "±1 base unit tolerance");
    assert.equal(isAcceptablePayment(order, units + 5n, false), false, "wrong amount does not match");
    // Explicit txid tolerates a 3% withdrawal-fee shortfall and refuses half payment.
    assert.ok(isAcceptablePayment(order, (base * 97n) / 100n, true));
    assert.equal(isAcceptablePayment(order, (base * 96n) / 100n, true), false);
  });
});

test("unknown plan or coin is rejected", async () => {
  await withPayments({ fetchImpl: mockFetch({}).fetchImpl }, async ({ payments }) => {
    await assert.rejects(() => payments.createOrder({ plan: "year", coin: "BTC" }), (error) => error instanceof PaymentError && error.status === 400);
    await assert.rejects(() => payments.createOrder({ plan: "day", coin: "DOGE" }), (error) => error instanceof PaymentError && error.status === 400);
  });
});

test("BTC auto-match: confirmed tx paying the exact amount mints a license once and blocks txid reuse", async () => {
  let seen = null;
  const routes = {
    "blockstream.info/api/address/": () => (seen ? [seen] : []),
    "blockstream.info/api/tx/": () => seen,
  };
  const { fetchImpl } = mockFetch(routes);
  await withPayments({ fetchImpl }, async ({ dir, licenses, payments }) => {
    const order = await payments.createOrder({ plan: "week", coin: "BTC" });
    const stored = JSON.parse(await readFile(path.join(dir, "orders.json"), "utf8"));
    const units = stored.orders[0].units;
    const txid = "ab".repeat(32);
    seen = {
      txid,
      status: { confirmed: true, block_time: Math.floor(Date.parse(order.createdAt) / 1000) + 30 },
      vout: [
        { scriptpubkey_address: "someone-else", value: 5000 },
        { scriptpubkey_address: DEFAULT_WALLETS.BTC, value: Number(units) },
      ],
    };
    const paid = await payments.checkOrder(order.id);
    assert.equal(paid.status, "paid");
    assert.equal(paid.txid, txid);
    assert.match(paid.licenseKey, /^SPECTRE-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    assert.equal(paid.explorerTx, `https://mempool.space/tx/${txid}`);
    assert.equal(licenses.validate(paid.licenseKey).ok, true, "minted key is valid in the vault");
    assert.equal(licenses.list()[0].plan, "week");
    assert.match(licenses.list()[0].note, /crypto BTC/);

    // A second order pointing at the same txid is refused.
    const other = await payments.createOrder({ plan: "week", coin: "BTC" });
    await assert.rejects(() => payments.checkOrder(other.id, { txid }), (error) => error instanceof PaymentError && error.status === 409);
  });
});

test("BTC auto-match ignores unconfirmed transactions", async () => {
  let seen = null;
  await withPayments({ fetchImpl: mockFetch({ "blockstream.info/api/address/": () => (seen ? [seen] : []) }).fetchImpl }, async ({ dir, payments }) => {
    const order = await payments.createOrder({ plan: "day", coin: "BTC" });
    const stored = JSON.parse(await readFile(path.join(dir, "orders.json"), "utf8"));
    seen = {
      txid: "cd".repeat(32),
      status: { confirmed: false },
      vout: [{ scriptpubkey_address: DEFAULT_WALLETS.BTC, value: Number(stored.orders[0].units) }],
    };
    const result = await payments.checkOrder(order.id);
    assert.equal(result.status, "pending");
  });
});

test("ETH explicit txid: settles with a 3% shortfall, rejects a wrong recipient, rejects malformed txids", async () => {
  const txid = "0x" + "12".repeat(32);
  const wallet = DEFAULT_WALLETS.ETH.toLowerCase();
  let txBody = null;
  let receipt = null;
  const blockTime = Math.floor(Date.now() / 1000);
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("coingecko.com")) return { ok: true, status: 200, json: async () => RATES };
    const request = JSON.parse(String(init.body));
    const result =
      request.method === "eth_getTransactionByHash"
        ? txBody
        : request.method === "eth_getTransactionReceipt"
          ? receipt
          : request.method === "eth_getBlockByNumber"
            ? { number: request.params[0], timestamp: "0x" + blockTime.toString(16) }
            : null;
    return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  };
  await withPayments({ fetchImpl }, async ({ payments }) => {
    const order = await payments.createOrder({ plan: "day", coin: "ETH" });
    // 3 EUR at 3000 EUR/ETH = 0.001 ETH = 1e15 wei; 98% of base clears the 97% floor.
    txBody = { hash: txid, to: wallet, value: "0x" + (980000000000000n).toString(16), blockNumber: "0x100" };
    receipt = { status: "0x1", blockNumber: "0x100" };
    const paid = await payments.checkOrder(order.id, { txid });
    assert.equal(paid.status, "paid");
    assert.equal(paid.txid, txid);
    assert.ok(paid.licenseKey);

    const bad = await payments.createOrder({ plan: "day", coin: "ETH" });
    await assert.rejects(() => payments.checkOrder(bad.id, { txid: "0x1234" }), (error) => error instanceof PaymentError && error.status === 400);

    // A reverted tx never settles, even when the recipient and amount are right.
    const reverted = await payments.createOrder({ plan: "day", coin: "ETH" });
    receipt = { status: "0x0", blockNumber: "0x100" };
    const failed = await payments.checkOrder(reverted.id, { txid });
    assert.equal(failed.status, "pending", "reverted tx does not settle");
    receipt = { status: "0x1", blockNumber: "0x100" };

    // A tx to another address does not settle.
    txBody = { hash: "0x" + "34".repeat(32), to: "0x" + "00".repeat(20), value: "0x" + (1000000000000000n).toString(16), blockNumber: "0x100" };
    const stranger = await payments.createOrder({ plan: "day", coin: "ETH" });
    const still = await payments.checkOrder(stranger.id, { txid: txBody.hash });
    assert.equal(still.status, "pending", "tx to another address does not settle");
  });
});

test("ETH auto-match: an inbound Ethplorer transfer with the exact amount settles the order", async () => {
  let entries = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("coingecko.com")) return { ok: true, status: 200, json: async () => RATES };
    if (String(url).includes("ethplorer.io")) return { ok: true, status: 200, json: async () => entries };
    throw new Error(`unexpected fetch ${url} ${init.method || ""}`);
  };
  await withPayments({ fetchImpl }, async ({ dir, payments }) => {
    const order = await payments.createOrder({ plan: "month", coin: "ETH" });
    const stored = JSON.parse(await readFile(path.join(dir, "orders.json"), "utf8"));
    const rawValue = stored.orders[0].units;
    // 15 EUR at 3000 EUR/ETH = 0.005 ETH; exact wei amount matches.
    entries = [
      { hash: "0x" + "99".repeat(32), to: DEFAULT_WALLETS.ETH.toLowerCase(), rawValue: "1", success: true, timestamp: Math.floor(Date.now() / 1000) },
      { hash: "0x" + "98".repeat(32), to: DEFAULT_WALLETS.ETH.toLowerCase(), rawValue, success: false, timestamp: Math.floor(Date.now() / 1000) },
      { hash: "0x" + "97".repeat(32), to: DEFAULT_WALLETS.ETH.toLowerCase(), rawValue, success: true, timestamp: Math.floor(Date.now() / 1000) },
    ];
    const paid = await payments.checkOrder(order.id);
    assert.equal(paid.status, "paid");
    assert.equal(paid.txid, "0x" + "97".repeat(32));
    assert.ok(paid.licenseKey);
  });
});

test("SOL auto-match reads the pre/post balance delta for the operator wallet", async () => {
  const wallet = DEFAULT_WALLETS.SOL;
  let units = 0n;
  let dirRef = null;
  const rpc = (method, params) => {
    if (method === "getSignaturesForAddress") {
      return [{ signature: "5".repeat(87), err: null, blockTime: Math.floor(Date.now() / 1000) }];
    }
    if (method === "getTransaction") {
      return {
        meta: { err: null, preBalances: [9_000_000_000, 0], postBalances: [9_000_000_000, Number(units)] },
        transaction: { message: { accountKeys: [{ pubkey: "other" }, { pubkey: wallet }] } },
      };
    }
    return null;
  };
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("coingecko.com")) return { ok: true, status: 200, json: async () => RATES };
    const request = JSON.parse(String(init.body));
    return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: rpc(request.method, request.params) }) };
  };
  await withPayments({ fetchImpl }, async ({ dir, payments }) => {
    dirRef = dir;
    const order = await payments.createOrder({ plan: "month", coin: "SOL" });
    const stored = JSON.parse(await readFile(path.join(dir, "orders.json"), "utf8"));
    units = BigInt(stored.orders[0].units);
    assert.ok(units > 0n);
    const paid = await payments.checkOrder(order.id);
    assert.equal(paid.status, "paid");
    assert.equal(paid.txid, "5".repeat(87));
    assert.ok(paid.licenseKey);
    void dirRef;
  });
});

test("expired orders stop auto-matching but a txid confirmed inside the window still settles them", async () => {
  let clock = Date.parse("2026-12-20T12:00:00Z");
  const txid = "0x" + "56".repeat(32);
  // The transfer was mined 30s after the order was created (well inside its 60s TTL).
  const minedAt = Math.floor((clock + 30_000) / 1000);
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("coingecko.com")) return { ok: true, status: 200, json: async () => RATES };
    const request = JSON.parse(String(init.body));
    const result =
      request.method === "eth_getTransactionByHash"
        ? { hash: txid, to: DEFAULT_WALLETS.ETH.toLowerCase(), value: "0x" + (1000000000000000n).toString(16), blockNumber: "0x10" }
        : request.method === "eth_getTransactionReceipt"
          ? { status: "0x1", blockNumber: "0x10" }
          : request.method === "eth_getBlockByNumber"
            ? { number: "0x10", timestamp: "0x" + minedAt.toString(16) }
            : null;
    return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
  };
  await withPayments(
    { fetchImpl, orderTtlMs: 60_000, now: () => clock },
    async ({ payments }) => {
      const order = await payments.createOrder({ plan: "day", coin: "ETH" });
      clock += 120_000;
      const stale = await payments.checkOrder(order.id);
      assert.equal(stale.status, "expired");
      const late = await payments.checkOrder(order.id, { txid });
      assert.equal(late.status, "paid", "a transfer confirmed before expiry still mints the key");
      assert.equal(payments.stats().paid, 1);
      assert.equal(payments.list().length, 1);
    },
  );
});

test("orders survive a restart from orders.json and a paid key stays readable by order id", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-pay-"));
  try {
    const licenses = new LicenseStore({ dir });
    await licenses.load();
    const first = createPayments({ dir, licenses, env: {}, fetchImpl: mockFetch({}).fetchImpl });
    await first.load();
    const created = await first.createOrder({ plan: "lifetime", coin: "LTC" });
    assert.equal(created.eur, 40);

    const second = createPayments({ dir, licenses, env: {}, fetchImpl: mockFetch({}).fetchImpl });
    await second.load();
    const reread = await second.getOrder(created.id);
    assert.equal(reread.id, created.id);
    assert.equal(reread.amount, created.amount);
    assert.equal(reread.status, "pending");
    await assert.rejects(() => second.getOrder("ord_" + "0".repeat(24)), (error) => error instanceof PaymentError && error.status === 404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("probe reports every backend reachable", async () => {
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.includes("/blocks/tip/height")) return { ok: true, status: 200, text: async () => "870000", json: async () => 870000 };
    if (href.includes("publicnode")) return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }) };
    if (href.includes("solana")) return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }) };
    if (href.includes("ethplorer")) return { ok: true, status: 200, text: async () => "[]" };
    return { ok: true, status: 200, text: async () => JSON.stringify({ gecko_says: "(V3) To the Moon!" }) };
  };
  await withPayments({ fetchImpl }, async ({ payments }) => {
    const checks = await payments.probe();
    assert.deepEqual(checks.map((c) => c.id), ["BTC", "LTC", "ETH", "ETH index", "SOL", "rates"]);
    assert.ok(checks.every((c) => c.ok), JSON.stringify(checks));
  });
});

test("a malformed env wallet disables that coin instead of shipping a bad address", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-pay-"));
  try {
    const licenses = new LicenseStore({ dir });
    const payments = createPayments({ dir, licenses, env: { SPECTRE_WALLET_BTC: "garbage" }, fetchImpl: mockFetch({}).fetchImpl });
    assert.deepEqual(payments.config().coins.map((c) => c.id), ["ETH", "LTC", "SOL"]);
    await assert.rejects(() => payments.createOrder({ plan: "day", coin: "BTC" }), (error) => error instanceof PaymentError && error.status === 400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
