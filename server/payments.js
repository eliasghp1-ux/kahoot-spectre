// server/payments.js — crypto checkout: fixed EUR plan prices, four coins (BTC / ETH / LTC / SOL),
// on-chain confirmation polling, and automatic license-key minting on payment.
//
// How an order works:
//   1. POST /api/pay/order {plan, coin} → price converted at the live EUR rate and a small unique
//      offset added in the coin's last digits, so two pending orders never share an exact amount.
//   2. The buyer sends the exact amount to the operator's wallet; the server checks the chain
//      (Esplora for BTC/LTC, JSON-RPC + Ethplorer for ETH, JSON-RPC for SOL) on poll and on demand.
//   3. On a match the order flips to `paid`, a license key is minted from LicenseStore, and the
//      key is returned once to whoever holds the unguessable order id (`ord_<24 hex>`).
//
// The order id is the bearer secret for the key — 96 bits of randomness, never listed publicly.
// A txid can only settle one order. A transfer matching the order's exact unique amount always
// settles it; an explicit txid also tolerates a 3% withdrawal-fee shortfall / 50% overpay, but
// only when the transfer does not match any other open order's unique amount (so a watcher
// cannot claim a victim's payment on a different order). Explicit txids must also have been
// mined between order creation and order expiry (+15 min confirmation grace).

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { LICENSE_PLANS } from "./licenses.js";

/** Fixed plan prices in EUR — the landing page and the order maths read the same table. */
export const PLAN_PRICES_EUR = Object.freeze({ day: 3, week: 7, month: 15, lifetime: 40 });

/** Operator receive addresses (override with SPECTRE_WALLET_<COIN> env vars). */
export const DEFAULT_WALLETS = Object.freeze({
  BTC: "bc1qk5yazatt6f29qtztehz09pd7dkjp5kthge9q6g",
  ETH: "0x64fC30EF864411a68d37635cfCf5B637Fd0a0236",
  LTC: "LXKWeRWG8b2YVPirWrAmvR2WjfgzavuAqh",
  SOL: "2p9woroV6tsd9ZCc2uWBbsWvan9H2uz2otFQEcn3bbPk",
});

/**
 * Coin catalogue. `decimals` is the base unit (satoshi / wei / litoshi / lamport),
 * `stepDecimals` the decimal place where the unique offset lives, `offsetSteps` how many
 * distinct offsets exist (1..offsetSteps), `displayDecimals` what the buyer is shown.
 */
export const PAY_COINS = Object.freeze({
  BTC: Object.freeze({
    id: "BTC", name: "Bitcoin", network: "Bitcoin", rateId: "bitcoin",
    decimals: 8, displayDecimals: 8, stepDecimals: 8, offsetSteps: 60,
    explorerTx: "https://mempool.space/tx/",
  }),
  ETH: Object.freeze({
    id: "ETH", name: "Ethereum", network: "Ethereum — ETH only, no ERC-20 tokens", rateId: "ethereum",
    decimals: 18, displayDecimals: 7, stepDecimals: 7, offsetSteps: 90,
    explorerTx: "https://etherscan.io/tx/",
  }),
  LTC: Object.freeze({
    id: "LTC", name: "Litecoin", network: "Litecoin", rateId: "litecoin",
    decimals: 8, displayDecimals: 8, stepDecimals: 7, offsetSteps: 400,
    explorerTx: "https://litecoinspace.org/tx/",
  }),
  SOL: Object.freeze({
    id: "SOL", name: "Solana", network: "Solana — SOL only, no SPL tokens", rateId: "solana",
    decimals: 9, displayDecimals: 7, stepDecimals: 7, offsetSteps: 400,
    explorerTx: "https://solscan.io/tx/",
  }),
});

export class PaymentError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {string} [code]
   */
  constructor(status, message, code = "PAYMENT_ERROR") {
    super(message);
    this.name = "PaymentError";
    this.status = status;
    this.code = code;
  }
}

const ADDRESS_PATTERNS = {
  BTC: /^(bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/,
  ETH: /^0x[0-9a-fA-F]{40}$/,
  LTC: /^(ltc1[a-z0-9]{25,62}|[LM][a-km-zA-HJ-NP-Z1-9]{26,33})$/,
  SOL: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
};

/** @param {string} coin @param {string} address */
export function isValidAddress(coin, address) {
  const pattern = ADDRESS_PATTERNS[coin];
  return Boolean(pattern && typeof address === "string" && pattern.test(address));
}

/** Integer base units → decimal string at `displayDecimals` precision (trailing zeros trimmed). */
export function formatAmount(units, spec) {
  const full = units.toString().padStart(spec.decimals + 1, "0");
  const whole = full.slice(0, full.length - spec.decimals);
  let frac = full.slice(full.length - spec.decimals);
  if (spec.displayDecimals < spec.decimals) frac = frac.slice(0, spec.displayDecimals);
  frac = frac.replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/**
 * Pick an offset in 1..offsetSteps that keeps the order's ±1-step acceptance window
 * disjoint from every other live pending order on the same coin. Offsets are at least
 * 3 steps apart (a candidate is blocked when any live order sits within ±2 steps).
 * Returns null when the offset space is full — the caller refuses the order instead of
 * issuing a duplicate amount that two buyers could pay identically.
 */
function pickOffset(orderList, coin, offsetSteps, baseUnits, stepUnits, nowMs) {
  // An expired order can still settle inside EXPIRY_GRACE_MS (see settleOrder), so its
  // amount stays reserved for that window: reusing it earlier would let the stale order
  // claim a fresh buyer's transfer.
  const graceMs = 15 * 60 * 1000;
  const used = new Set(
    orderList
      .filter((entry) => {
        if (entry.coin !== coin) return false;
        if (entry.status === "pending") {
          return !(Number.isFinite(Date.parse(entry.expiresAt)) && Date.parse(entry.expiresAt) <= nowMs);
        }
        if (entry.status === "expired") {
          const expiresAt = Date.parse(entry.expiresAt);
          return Number.isFinite(expiresAt) && expiresAt + graceMs > nowMs;
        }
        return false;
      })
      .map((entry) => BigInt(entry.units)),
  );
  const collides = (offset) => {
    const units = baseUnits + BigInt(offset) * stepUnits;
    for (let delta = -2; delta <= 2; delta += 1) {
      if (used.has(units + BigInt(delta) * stepUnits)) return true;
    }
    return false;
  };
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const offset = 1 + Math.floor(Math.random() * offsetSteps);
    if (!collides(offset)) return offset;
  }
  for (let offset = 1; offset <= offsetSteps; offset += 1) {
    if (!collides(offset)) return offset;
  }
  return null;
}

const TXID_PATTERNS = {
  BTC: /^[0-9a-fA-F]{64}$/,
  LTC: /^[0-9a-fA-F]{64}$/,
  ETH: /^0x[0-9a-fA-F]{64}$/,
  SOL: /^[1-9A-HJ-NP-Za-km-z]{60,90}$/,
};

/** @param {string} coin @param {string} value @returns {string} canonical txid, or "" when malformed */
export function normalizeTxid(coin, value) {
  const raw = String(value || "").trim();
  const pattern = TXID_PATTERNS[coin];
  if (!pattern || !pattern.test(raw)) return "";
  return coin === "SOL" ? raw : raw.toLowerCase();
}

/**
 * True when `received` (base units) settles `order`.
 *  - The order's own unique amount (within ±1 offset step) always settles it.
 *  - Explicit txids additionally tolerate a 3% shortfall (exchange withdrawal fee) and 50%
 *    overpay — but only when `rivals` (other non-paid orders on the same coin) shows the
 *    transfer is not some other order's exact payment. Without that guard an attacker
 *    watching the public wallet could claim a victim's transaction on their own order.
 *  - Auto-matched txs must land within ±1 offset step, so two live orders never collide.
 * @param {any} order
 * @param {bigint} received
 * @param {boolean} explicitTxid
 * @param {Array<{units: string|bigint, stepUnits?: string|bigint}>|null} [rivals]
 */
export function isAcceptablePayment(order, received, explicitTxid, rivals = null) {
  const expected = BigInt(order.units);
  const base = BigInt(order.baseUnits || order.units);
  const step = order.stepUnits ? BigInt(order.stepUnits) : 1n;
  if (received >= expected - step && received <= expected + step) return true;
  if (!explicitTxid) return false;
  if (received < (base * 97n) / 100n || received > (base * 150n) / 100n) return false;
  if (Array.isArray(rivals)) {
    for (const rival of rivals) {
      const rivalUnits = BigInt(rival.units);
      const rivalStep = rival.stepUnits ? BigInt(rival.stepUnits) : step;
      if (received >= rivalUnits - rivalStep && received <= rivalUnits + rivalStep) return false;
    }
  }
  return true;
}

/**
 * @param {{
 *   dir: string,
 *   licenses?: import("./licenses.js").LicenseStore | null,
 *   env?: Record<string, string|undefined>,
 *   log?: (level: string, message: string) => void,
 *   onPersist?: (filename: string) => void,
 *   fetchImpl?: typeof fetch,
 *   chain?: {btcApi?: string, ltcApi?: string, ethRpc?: string, ethIndexer?: string, solRpc?: string},
 *   orderTtlMs?: number,
 *   now?: () => number,
 * }} options
 */
export function createPayments({
  dir,
  licenses = null,
  env = process.env,
  log = () => {},
  onPersist = () => {},
  fetchImpl = fetch,
  chain = {},
  orderTtlMs = 2 * 60 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  const wallets = {};
  for (const coin of Object.keys(PAY_COINS)) {
    const override = String(env?.[`SPECTRE_WALLET_${coin}`] || "").trim();
    const address = override || DEFAULT_WALLETS[coin];
    if (isValidAddress(coin, address)) wallets[coin] = address;
    else log("warn", `payments: ${coin} wallet address is missing or malformed — ${coin} checkout disabled`);
  }
  const enabled = Boolean(dir && licenses) && Object.keys(wallets).length > 0;

  const file = dir ? path.join(dir, "orders.json") : null;
  /** @type {any[]} */
  let orders = [];
  let loaded = false;
  const lastCheck = new Map();
  const ratesCache = { rates: null, at: 0 };
  const RATE_TTL_MS = 180_000;

  const chainApis = {
    btcApi: chain.btcApi || env?.SPECTRE_BTC_API || "https://blockstream.info/api",
    ltcApi: chain.ltcApi || env?.SPECTRE_LTC_API || "https://litecoinspace.org/api",
    ethRpc: chain.ethRpc || env?.SPECTRE_ETH_RPC || "https://ethereum-rpc.publicnode.com",
    ethIndexer: chain.ethIndexer || env?.SPECTRE_ETH_INDEXER || "https://api.ethplorer.io",
    solRpc: chain.solRpc || env?.SPECTRE_SOL_RPC || "https://api.mainnet-beta.solana.com",
  };

  function timeoutSignal() {
    return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(9000) : undefined;
  }

  async function fetchJson(url, init = {}) {
    const res = await fetchImpl(url, {
      ...init,
      headers: { accept: "application/json", "user-agent": "spectre-payments/1.0", ...(init.headers || {}) },
      signal: timeoutSignal(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return res.json();
  }

  async function load() {
    loaded = true;
    if (!file || !existsSync(file)) {
      orders = [];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.orders) ? parsed.orders : [];
      orders = list.filter(
        (entry) => entry && typeof entry.id === "string" && typeof entry.plan === "string" && typeof entry.coin === "string" && entry.units,
      );
    } catch (error) {
      log("err", `payments: unreadable ${file} (${error.message}) — starting empty`);
      orders = [];
    }
  }

  async function save() {
    if (!file) return;
    mkdirSync(dir, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, orders }, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, file);
    try {
      onPersist("orders.json");
    } catch {
      /* mirroring is best-effort; the local write already succeeded */
    }
  }

  /* ------------------------------------------------------------ rates */

  async function fetchRates() {
    try {
      const ids = Object.values(PAY_COINS).map((coin) => coin.rateId).join(",");
      const data = await fetchJson(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=eur`);
      const rates = {};
      for (const coin of Object.values(PAY_COINS)) {
        const value = Number(data?.[coin.rateId]?.eur);
        if (Number.isFinite(value) && value > 0) rates[coin.id] = value;
      }
      if (Object.keys(rates).length === Object.keys(PAY_COINS).length) return rates;
    } catch (error) {
      log("warn", `payments: coingecko rates failed (${error.message}) — trying coinbase`);
    }
    const data = await fetchJson("https://api.coinbase.com/v2/exchange-rates?currency=EUR");
    const table = data?.data?.rates || {};
    const rates = {};
    for (const coin of Object.values(PAY_COINS)) {
      const perEur = Number(table[coin.id]);
      if (Number.isFinite(perEur) && perEur > 0) rates[coin.id] = 1 / perEur;
    }
    if (Object.keys(rates).length !== Object.keys(PAY_COINS).length) {
      throw new Error("rate table incomplete");
    }
    return rates;
  }

  async function getRates({ force = false } = {}) {
    if (!force && ratesCache.rates && now() - ratesCache.at < RATE_TTL_MS) return ratesCache.rates;
    try {
      const rates = await fetchRates();
      ratesCache.rates = rates;
      ratesCache.at = now();
      return rates;
    } catch (error) {
      if (ratesCache.rates) {
        log("warn", `payments: rate refresh failed (${error.message}) — using last known rates`);
        return ratesCache.rates;
      }
      log("warn", `payments: rates unavailable (${error.message})`);
      throw new PaymentError(503, "exchange rates are unavailable right now — try again in a minute", "RATES_UNAVAILABLE");
    }
  }

  /* ------------------------------------------------------------ views */

  function statusOf(order) {
    if (order.status === "pending" && now() > Date.parse(order.expiresAt)) return "expired";
    return order.status;
  }

  function view(order) {
    const spec = PAY_COINS[order.coin];
    const status = statusOf(order);
    return {
      id: order.id,
      plan: order.plan,
      planLabel: LICENSE_PLANS[order.plan]?.label || order.plan,
      days: LICENSE_PLANS[order.plan]?.days ?? null,
      eur: order.eur,
      coin: order.coin,
      coinName: spec?.name || order.coin,
      network: spec?.network || "",
      address: order.address,
      amount: order.amount,
      status,
      createdAt: order.createdAt,
      expiresAt: order.expiresAt,
      txid: order.txid || null,
      paidAt: order.paidAt || null,
      explorerTx: order.txid && spec ? `${spec.explorerTx}${order.txid}` : null,
      licenseKey: status === "paid" ? order.licenseKey : null,
      licensePrefix: status === "paid" ? order.licensePrefix : null,
    };
  }

  function config() {
    return {
      enabled,
      plans: Object.keys(PLAN_PRICES_EUR).map((id) => ({
        id,
        label: LICENSE_PLANS[id]?.label || id,
        days: LICENSE_PLANS[id]?.days ?? null,
        eur: PLAN_PRICES_EUR[id],
      })),
      coins: Object.keys(PAY_COINS)
        .filter((coin) => wallets[coin])
        .map((coin) => ({ id: coin, name: PAY_COINS[coin].name, network: PAY_COINS[coin].network, address: wallets[coin] })),
    };
  }

  /* ----------------------------------------------------------- orders */

  async function createOrder({ plan: planRaw, coin: coinRaw } = {}) {
    if (!enabled) throw new PaymentError(503, "crypto checkout is not enabled on this instance", "PAY_DISABLED");
    const plan = String(planRaw ?? "").trim().toLowerCase();
    // Own-property checks only: bracket lookup on a plain object resolves "__proto__",
    // "constructor" and friends to inherited values and slips past a truthiness guard.
    if (!Object.hasOwn(PLAN_PRICES_EUR, plan)) {
      throw new PaymentError(400, "unknown plan — use day, week, month or lifetime", "INVALID_PLAN");
    }
    const coin = String(coinRaw ?? "").trim().toUpperCase();
    if (!Object.hasOwn(PAY_COINS, coin) || !Object.hasOwn(wallets, coin) || !wallets[coin]) {
      throw new PaymentError(400, "unsupported coin — use BTC, ETH, LTC or SOL", "INVALID_COIN");
    }
    const spec = PAY_COINS[coin];

    const rates = await getRates();
    const rate = rates[coin];
    if (!(rate > 0)) throw new PaymentError(503, `${coin} rate is unavailable right now`, "RATES_UNAVAILABLE");

    const eur = PLAN_PRICES_EUR[plan];
    const stepUnits = 10n ** BigInt(spec.decimals - spec.stepDecimals);
    const baseSteps = BigInt(Math.max(1, Math.round((eur / rate) * 10 ** spec.stepDecimals)));
    const baseUnits = baseSteps * stepUnits;
    const offset = pickOffset(orders, coin, spec.offsetSteps, baseUnits, stepUnits, now());
    if (offset === null) {
      throw new PaymentError(
        503,
        `too many open ${coin} orders right now — try again in a few minutes`,
        "ORDER_CAPACITY",
      );
    }
    const units = baseUnits + BigInt(offset) * stepUnits;

    const createdAt = now();
    const order = {
      id: `ord_${randomBytes(12).toString("hex")}`,
      plan,
      eur,
      coin,
      address: wallets[coin],
      units: units.toString(),
      baseUnits: baseUnits.toString(),
      stepUnits: stepUnits.toString(),
      amount: formatAmount(units, spec),
      rate,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + orderTtlMs).toISOString(),
      status: "pending",
      txid: null,
      paidAt: null,
      licenseKey: null,
      licensePrefix: null,
    };
    orders.push(order);
    await save();
    log("info", `payments: order ${order.id.slice(4, 12)}… opened — ${plan} · ${order.amount} ${coin} (€${eur})`);
    return view(order);
  }

  function findOrder(id) {
    const key = String(id || "");
    if (!/^ord_[0-9a-f]{24}$/.test(key)) return null;
    return orders.find((entry) => entry.id === key) || null;
  }

  async function getOrder(id) {
    const order = findOrder(id);
    if (!order) throw new PaymentError(404, "order not found", "ORDER_NOT_FOUND");
    if (order.status === "pending" && now() > Date.parse(order.expiresAt)) {
      order.status = "expired";
      await save();
    }
    return view(order);
  }

  /* ------------------------------------------------------ chain checks */

  function sumEsploraVout(tx, address) {
    let total = 0n;
    for (const out of tx?.vout || []) {
      if (out?.scriptpubkey_address === address && out?.value !== undefined) total += BigInt(out.value);
    }
    return total;
  }

  async function esploraVerify(order, txid, api, rivals) {
    if (txid) {
      const tx = await fetchJson(`${api}/tx/${txid}`);
      if (!tx || tx.txid?.toLowerCase() !== txid.toLowerCase()) return null;
      // Wait for the first confirmation: an unconfirmed BTC/LTC tx can still be replaced.
      if (tx.status?.confirmed !== true) return null;
      const received = sumEsploraVout(tx, order.address);
      const blockTime = Number(tx.status.block_time);
      return received > 0n && isAcceptablePayment(order, received, true, rivals)
        ? { txid: tx.txid, received, txTime: Number.isFinite(blockTime) ? blockTime * 1000 : null }
        : null;
    }
    const txs = await fetchJson(`${api}/address/${order.address}/txs`);
    if (!Array.isArray(txs)) return null;
    const createdSec = Math.floor(Date.parse(order.createdAt) / 1000) - 600;
    const deadlineSec = Math.floor((Date.parse(order.expiresAt) + EXPIRY_GRACE_MS) / 1000);
    for (const tx of txs) {
      if (tx?.status?.confirmed !== true) continue;
      if (Number(tx.status.block_time) < createdSec) continue;
      if (Number(tx.status.block_time) > deadlineSec) continue;
      const received = sumEsploraVout(tx, order.address);
      if (received > 0n && isAcceptablePayment(order, received, false)) return { txid: tx.txid, received };
    }
    return null;
  }

  /** JSON-RPC call — shared by Ethereum (publicnode) and Solana. */
  async function jsonRpc(url, label, method, params) {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "spectre-payments/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: timeoutSignal(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${label} rpc`);
    const json = await res.json();
    if (json?.error) throw new Error(json.error.message || `${label} rpc error`);
    return json?.result;
  }

  function solRpc(method, params) {
    return jsonRpc(chainApis.solRpc, "solana", method, params);
  }

  function ethRpc(method, params) {
    return jsonRpc(chainApis.ethRpc, "ethereum", method, params);
  }

  async function ethVerify(order, txid, rivals) {
    const address = order.address.toLowerCase();
    if (txid) {
      // Direct RPC: the tx must target the operator wallet and its receipt must be status 0x1.
      const tx = await ethRpc("eth_getTransactionByHash", [txid]);
      if (!tx || !tx.to || String(tx.to).toLowerCase() !== address) return null;
      const receipt = await ethRpc("eth_getTransactionReceipt", [txid]);
      if (!receipt || receipt.status !== "0x1") return null;
      const received = BigInt(tx.value || "0x0");
      if (received <= 0n || !isAcceptablePayment(order, received, true, rivals)) return null;
      // Confirmation time comes from the block header, so a replayed old tx cannot settle a new order.
      const blockNumber = receipt.blockNumber || tx.blockNumber;
      let txTime = null;
      if (blockNumber) {
        const block = await ethRpc("eth_getBlockByNumber", [blockNumber, false]);
        const seconds = Number(block?.timestamp);
        if (Number.isFinite(seconds) && seconds > 0) txTime = seconds * 1000;
      }
      return { txid: tx.hash || txid, received, txTime };
    }
    // Auto-match: Ethplorer's free index lists recent inbound transactions for the address.
    const items = await fetchJson(`${chainApis.ethIndexer}/getAddressTransactions/${order.address}?apiKey=freekey`);
    if (!Array.isArray(items)) return null;
    const createdSec = Math.floor(Date.parse(order.createdAt) / 1000) - 600;
    const deadlineSec = Math.floor((Date.parse(order.expiresAt) + EXPIRY_GRACE_MS) / 1000);
    for (const tx of items) {
      if (tx?.success === false) continue;
      if (String(tx?.to || "").toLowerCase() !== address) continue;
      if (tx?.timestamp && Number(tx.timestamp) < createdSec) continue;
      if (tx?.timestamp && Number(tx.timestamp) > deadlineSec) continue;
      const received = BigInt(tx.rawValue || "0");
      if (received > 0n && isAcceptablePayment(order, received, false)) return { txid: tx.hash, received };
    }
    return null;
  }

  function solDelta(tx, address) {
    const keys = tx?.transaction?.message?.accountKeys || [];
    const index = keys.findIndex((entry) => (typeof entry === "string" ? entry : entry?.pubkey) === address);
    if (index < 0) return 0n;
    const pre = tx?.meta?.preBalances?.[index];
    const post = tx?.meta?.postBalances?.[index];
    if (pre === undefined || post === undefined) return 0n;
    return BigInt(post) - BigInt(pre);
  }

  async function solVerify(order, txid, rivals) {
    if (txid) {
      const tx = await solRpc("getTransaction", [txid, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
      if (!tx || tx.meta?.err) return null;
      const received = solDelta(tx, order.address);
      if (received <= 0n || !isAcceptablePayment(order, received, true, rivals)) return null;
      const seconds = Number(tx.blockTime);
      return { txid, received, txTime: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null };
    }
    const signatures = await solRpc("getSignaturesForAddress", [order.address, { limit: 25 }]);
    if (!Array.isArray(signatures)) return null;
    const createdSec = Math.floor(Date.parse(order.createdAt) / 1000) - 600;
    const deadlineSec = Math.floor((Date.parse(order.expiresAt) + EXPIRY_GRACE_MS) / 1000);
    let calls = 0;
    for (const entry of signatures) {
      if (entry?.err) continue;
      if (entry?.blockTime && entry.blockTime < createdSec) break;
      if (entry?.blockTime && entry.blockTime > deadlineSec) continue;
      if (calls >= 8) break;
      calls += 1;
      const tx = await solRpc("getTransaction", [entry.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
      if (!tx || tx.meta?.err) continue;
      const received = solDelta(tx, order.address);
      if (received > 0n && isAcceptablePayment(order, received, false)) return { txid: entry.signature, received };
    }
    return null;
  }

  /** Owner diagnostics: probe every chain backend + the rate source from this host. */
  async function probe() {
    const checks = [
      { id: "BTC", kind: "esplora", urls: [`${chainApis.btcApi}/blocks/tip/height`] },
      { id: "LTC", kind: "esplora", urls: [`${chainApis.ltcApi}/blocks/tip/height`] },
      { id: "ETH", kind: "rpc", urls: [chainApis.ethRpc], body: { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] } },
      { id: "ETH index", kind: "json", urls: [`${chainApis.ethIndexer}/getAddressTransactions/${wallets.ETH || DEFAULT_WALLETS.ETH}?apiKey=freekey`] },
      { id: "SOL", kind: "rpc", urls: [chainApis.solRpc], body: { jsonrpc: "2.0", id: 1, method: "getHealth", params: [] } },
      // CoinGecko throttles datacenter IPs, so the rate check mirrors the real fallback chain.
      {
        id: "rates",
        kind: "json",
        urls: ["https://api.coingecko.com/api/v3/ping", "https://api.coinbase.com/v2/exchange-rates?currency=EUR"],
      },
    ];
    const results = [];
    for (const check of checks) {
      const started = now();
      let last = null;
      for (const url of check.urls) {
        const host = new URL(url).host;
        try {
          const res = await fetchImpl(url, {
            method: check.body ? "POST" : "GET",
            headers: {
              accept: "application/json",
              "user-agent": "spectre-payments/1.0",
              ...(check.body ? { "content-type": "application/json" } : {}),
            },
            body: check.body ? JSON.stringify(check.body) : undefined,
            signal: timeoutSignal(),
          });
          const text = await res.text();
          let ok = res.ok;
          if (ok && check.kind === "esplora") ok = /^\d+$/.test(text.trim());
          if (ok && check.kind === "rpc") { try { ok = !JSON.parse(text).error; } catch { ok = false; } }
          if (ok && check.kind === "json") { try { JSON.parse(text); } catch { ok = false; } }
          last = { id: check.id, ok, status: res.status, ms: now() - started, host };
          if (ok) break;
        } catch (error) {
          last = { id: check.id, ok: false, status: 0, ms: now() - started, host, error: error.message };
        }
      }
      results.push(last);
    }
    return results;
  }

  async function verifyChain(order, txid, rivals) {
    if (order.coin === "BTC") return esploraVerify(order, txid, chainApis.btcApi, rivals);
    if (order.coin === "LTC") return esploraVerify(order, txid, chainApis.ltcApi, rivals);
    if (order.coin === "ETH") return ethVerify(order, txid, rivals);
    if (order.coin === "SOL") return solVerify(order, txid, rivals);
    return null;
  }

  /* ------------------------------------------------------- settlement */

  /** Single-flight settle: two concurrent polls for the same order mint exactly one key. */
  const settling = new Map();
  /** Txids currently mid-mint (coin:txid → order id) so two orders cannot claim one tx at once. */
  const claimedTx = new Map();
  /** A transfer mined this long after the order expired still counts (confirmation lag). */
  const EXPIRY_GRACE_MS = 15 * 60 * 1000;
  /** Tolerated clock skew between the order host and chain block timestamps. */
  const CLOCK_SKEW_MS = 10 * 60 * 1000;

  async function checkOrder(id, { txid: txidRaw } = {}) {
    const key = String(id || "");
    if (settling.has(key)) return settling.get(key);
    const work = settleOrder(id, { txid: txidRaw }).finally(() => settling.delete(key));
    settling.set(key, work);
    return work;
  }

  async function settleOrder(id, { txid: txidRaw } = {}) {
    const order = findOrder(id);
    if (!order) throw new PaymentError(404, "order not found", "ORDER_NOT_FOUND");
    if (order.status === "paid") return view(order);

    const explicit = txidRaw !== undefined && txidRaw !== null && String(txidRaw).trim() !== "";
    let txid = "";
    if (explicit) {
      txid = normalizeTxid(order.coin, txidRaw);
      if (!txid) throw new PaymentError(400, `that does not look like a ${order.coin} transaction id`, "INVALID_TXID");
    }

    const expired = (order.status === "pending" || order.status === "expired") && now() > Date.parse(order.expiresAt);
    if (expired && !explicit) {
      if (order.status !== "expired") {
        order.status = "expired";
        await save();
      }
      return view(order);
    }

    if (!explicit) {
      const previous = lastCheck.get(order.id) || 0;
      if (now() - previous < 10_000) return view(order);
    }
    lastCheck.set(order.id, now());

    // Other unpaid orders on this coin: an explicit txid that matches one of their unique
    // amounts belongs to them, not to this order (blocks payment hijacking).
    const rivals = explicit
      ? orders.filter((entry) => entry.id !== order.id && entry.coin === order.coin && entry.status !== "paid")
      : null;

    let found = null;
    try {
      found = await verifyChain(order, txid, rivals);
    } catch (error) {
      log("warn", `payments: ${order.coin} check for ${order.id.slice(4, 12)}… failed — ${error.message}`);
      if (explicit) throw new PaymentError(502, `could not reach the ${order.coin} network — try again in a moment`, "CHAIN_UNAVAILABLE");
      return view(order);
    }
    if (!found) {
      if (expired) {
        order.status = "expired";
        await save();
      }
      return view(order);
    }

    if (explicit) {
      // A txid claim must prove the transfer happened for this order: mined after the order
      // was created (blocks replaying old transactions) and no later than expiry + grace
      // (blocks settling a stale quote with a payment made long after it expired).
      const txTime = Number(found.txTime);
      if (!Number.isFinite(txTime) || txTime <= 0) {
        throw new PaymentError(409, "could not verify when that transaction was confirmed — try again in a moment", "TX_TIME_UNKNOWN");
      }
      const createdMs = Date.parse(order.createdAt);
      const expiresMs = Date.parse(order.expiresAt);
      if (txTime < createdMs - CLOCK_SKEW_MS) {
        throw new PaymentError(409, "that transaction predates this order", "TX_TOO_OLD");
      }
      if (txTime > expiresMs + EXPIRY_GRACE_MS) {
        if (order.status === "pending") {
          order.status = "expired";
          await save();
        }
        throw new PaymentError(409, "that payment arrived after the order expired — open a new order", "ORDER_EXPIRED");
      }
    }

    const txKey = `${order.coin}:${found.txid}`;
    const consumed = orders.some(
      (entry) => entry.id !== order.id && entry.status === "paid" && entry.coin === order.coin && entry.txid === found.txid,
    );
    if (consumed || claimedTx.has(txKey)) {
      throw new PaymentError(409, "that transaction was already used for another order", "TX_ALREADY_USED");
    }
    // Reserve synchronously before the first await: a concurrent check on another order
    // holding the same txid hits claimedTx and cannot double-mint.
    claimedTx.set(txKey, order.id);
    try {
      const minted = await licenses.create({ count: 1, plan: order.plan, note: `crypto ${order.coin} ${order.id.slice(4, 12)}` });
      order.status = "paid";
      order.txid = found.txid;
      order.paidAt = new Date(now()).toISOString();
      order.licenseKey = minted.keys[0];
      order.licensePrefix = minted.records[0].prefix;
      await save();
      log("ok", `payments: order ${order.id.slice(4, 12)}… paid — ${order.amount} ${order.coin} · key ${order.licensePrefix}… minted`);
    } finally {
      if (claimedTx.get(txKey) === order.id) claimedTx.delete(txKey);
    }
    return view(order);
  }

  /** Background sweep: check a few quiet pending orders; called on an interval by server/index.js. */
  async function pollPending(limit = 3) {
    if (!enabled) return 0;
    const candidates = orders.filter((order) => {
      if (order.status !== "pending" || now() > Date.parse(order.expiresAt)) return false;
      return now() - (lastCheck.get(order.id) || 0) >= 20_000;
    });
    let checked = 0;
    for (const order of candidates.slice(0, limit)) {
      try {
        await checkOrder(order.id, {});
        checked += 1;
      } catch (error) {
        log("warn", `payments: poll ${order.id.slice(4, 12)}… failed — ${error.message}`);
      }
    }
    return checked;
  }

  function list() {
    return [...orders].reverse().map(view);
  }

  function stats() {
    const counts = { total: orders.length, pending: 0, paid: 0, expired: 0 };
    for (const order of orders) {
      const status = statusOf(order);
      if (status === "pending") counts.pending += 1;
      else if (status === "paid") counts.paid += 1;
      else counts.expired += 1;
    }
    return counts;
  }

  return {
    enabled,
    loaded: () => loaded,
    load,
    config,
    getRates,
    createOrder,
    getOrder,
    checkOrder,
    pollPending,
    list,
    stats,
    probe,
  };
}
