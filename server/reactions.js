// server/reactions.js — centralized reaction director for the bot fleet.
//
// Kahoot's controller bundle rate-limits reactions per player with
//   createCooldownSelectors(reactionsSelector, { maxPlayerRate: 25/1e3 })
// where the per-controller cooldown is `controllerEstimateCount / (maxPlayerRate / 2) - lastInterval`:
// a 12.5 reactions/second game-wide budget split across every connected controller (N/12.5 s each;
// ~2.4 s at 30 players). Exceeding it triggers a server-side spam punishment of
// 10 s + 5 s × (min(spamCount, 3) - 1).
//
// More bots do not raise that budget — every extra bot also raises N, so the per-controller
// interval grows while the aggregate stays capped. The director therefore keeps the fleet stable
// and paces one shared stream: each bot waits its fair cooldown (safety margin + jitter), the
// fleet emits at its sustainable aggregate rate through a token bucket (fresh flood bursts
// immediately, then holds a steady rate), the bot that has been quiet longest reacts next, and
// the emoji mix follows a rotating trend. A failed publish backs the stream off exponentially
// instead of hammering a broken socket.

import { REACTION_TYPES } from "./kahoot/session.js";

/** Kahoot's `maxPlayerRate` from the controller bundle, reactions per second. */
export const KAHOOT_MAX_PLAYER_RATE = 25;
/** Game-wide reaction budget the cooldown selector enforces: `maxPlayerRate / 2`. */
export const KAHOOT_REACTION_BUDGET_PER_SEC = KAHOOT_MAX_PLAYER_RATE / 2;
/** Headroom over the raw fair-share cooldown so bursts never land on the limit. */
export const REACTION_SAFETY = 1.15;
/** Other real players assumed when the fleet is small, so the divisor never collapses. */
export const REACTION_OTHER_PLAYERS_FLOOR = 6;
/** Margin applied to the largest rank observed (a lower bound on the player count). */
export const REACTION_RANK_BUFFER = 1.08;
/** Scheduler heartbeat / minimum spacing between sends (one send per tick at most). */
export const REACTION_TICK_MS = 40;
/** Token bucket capacity, in seconds of sustainable rate — the initial pop window. */
export const REACTION_BURST_WINDOW_MS = 1000;
/** How long one "trend" set of hot emojis stays hot. */
export const REACTION_TREND_ROTATE_MS = 14000;
/** Number of emojis in the current trend set. */
export const REACTION_TREND_SIZE = 3;
/** Weight of a trend emoji relative to a non-trend emoji (weight 1). */
export const REACTION_TREND_WEIGHT = 4;
/** Per-bot cooldown jitter range: every bot gets `min + random * span` once. */
export const REACTION_JITTER_MIN = 0.95;
export const REACTION_JITTER_SPAN = 0.15;
/** Per-bot retry delay after that bot's send fails. */
export const REACTION_RETRY_MS = 1500;
/** Global pause after consecutive publish failures (doubles up to the max). */
export const REACTION_BACKOFF_MIN_MS = 600;
export const REACTION_BACKOFF_MAX_MS = 4000;

const JITTER_MEAN = REACTION_JITTER_MIN + REACTION_JITTER_SPAN / 2;

/**
 * Estimate the game's controller count (`controllerEstimateCount`).
 *
 * The fleet is known; other real players are not, so the estimate assumes a crowd at least as
 * large as the fleet (or the floor) plus the main player when connected. The largest rank seen
 * on any scoreboard is a lower bound on the player count and wins when it is higher.
 *
 * @param {{ activeBots?: number, observedRank?: number, mainConnected?: boolean }} [input]
 * @returns {number} positive integer player estimate
 */
export function estimatePlayerCount({ activeBots = 0, observedRank = 0, mainConnected = false } = {}) {
  const bots = Math.max(1, Math.trunc(Number(activeBots) || 0));
  const others = Math.max(REACTION_OTHER_PLAYERS_FLOOR, bots);
  const fleetEstimate = bots + others + (mainConnected ? 1 : 0);
  const rank = Math.trunc(Number(observedRank) || 0);
  const rankEstimate = rank > 0 ? Math.ceil(rank * REACTION_RANK_BUFFER) : 0;
  return Math.max(fleetEstimate, rankEstimate);
}

/**
 * Per-controller cooldown in milliseconds for an estimated player count:
 * `N / 12.5 s` (the bundle's cooldown selector) times the safety headroom.
 *
 * @param {number} playerEstimate
 * @param {number} [safety=REACTION_SAFETY]
 * @returns {number} integer milliseconds
 */
export function perBotCooldownMs(playerEstimate, safety = REACTION_SAFETY) {
  const players = Math.max(1, Number(playerEstimate) || 1);
  return Math.round((players / KAHOOT_REACTION_BUDGET_PER_SEC) * 1000 * safety);
}

/**
 * Sustainable aggregate send rate for a fleet where every bot waits its cooldown (jitter mean).
 *
 * @param {number} activeBots
 * @param {number} cooldownMs
 * @returns {number} reactions per second
 */
export function fleetRatePerSec(activeBots, cooldownMs) {
  const bots = Math.max(0, Number(activeBots) || 0);
  const cooldown = Number(cooldownMs) || 0;
  if (bots <= 0 || cooldown <= 0) return 0;
  return (bots * 1000) / (cooldown * JITTER_MEAN);
}

/**
 * Weighted reaction-type pick: trend emojis weigh `REACTION_TREND_WEIGHT`, everything else 1,
 * and the previous type is excluded so two identical reactions never land back to back.
 *
 * @param {{ trend?: string[], lastType?: string|null, random?: () => number }} [options]
 * @returns {string} one of REACTION_TYPES
 */
export function pickReactionType({ trend = [], lastType = null, random = Math.random } = {}) {
  const hot = new Set(Array.isArray(trend) ? trend : []);
  const candidates = [];
  let total = 0;
  for (const type of REACTION_TYPES) {
    if (type === lastType) continue;
    const weight = hot.has(type) ? REACTION_TREND_WEIGHT : 1;
    candidates.push({ type, weight });
    total += weight;
  }
  if (candidates.length === 0) return REACTION_TYPES[0];
  let roll = random() * total;
  for (const candidate of candidates) {
    roll -= candidate.weight;
    if (roll < 0) return candidate.type;
  }
  return candidates[candidates.length - 1].type;
}

/** Fresh reaction-director state slice (matches `state.js` / engine reset). */
export function initialReactionState() {
  return { active: false, bots: 0, playerEstimate: 0, ratePerSec: 0, cooldownMs: 0, trend: [] };
}

/**
 * One scheduler for every spam bot in the pool.
 *
 * The director owns a single timer and decides which bot reacts next; the caller supplies
 * `send(record, reaction)` which performs the actual publish and state accounting.
 */
export class ReactionDirector {
  /**
   * @param {object} options
   * @param {() => object[]} options.getBots live pool records
   * @param {(record: object, reaction: string) => Promise<void>|void} options.send
   * @param {(record: object) => boolean} [options.isEligible] override the default spam-bot predicate
   * @param {() => boolean} [options.getMainConnected]
   * @param {(snapshot: object) => void} [options.onState]
   * @param {() => number} [options.now]
   * @param {() => number} [options.random]
   * @param {(level: string, message: string) => void} [options.log]
   */
  constructor({
    getBots,
    send,
    isEligible = null,
    getMainConnected = () => false,
    onState = null,
    now = null,
    random = null,
    log = () => {},
  } = {}) {
    if (typeof getBots !== "function") throw new TypeError("ReactionDirector requires getBots()");
    if (typeof send !== "function") throw new TypeError("ReactionDirector requires send(record, reaction)");
    this._getBots = getBots;
    this._send = send;
    this._isEligible = typeof isEligible === "function" ? isEligible : null;
    this._getMainConnected = typeof getMainConnected === "function" ? getMainConnected : () => false;
    this._onState = typeof onState === "function" ? onState : null;
    this._now = typeof now === "function" ? now : () => Date.now();
    this._random = typeof random === "function" ? random : () => Math.random();
    this._log = typeof log === "function" ? log : () => {};

    this._timer = null;
    this._running = false;
    this._tokens = 0;
    this._lastRefillAt = 0;
    this._failures = 0;
    this._backoffUntil = 0;
    this._lastType = null;
    this._trend = null;
    this._observedRank = 0;
    this._state = initialReactionState();
  }

  /** Whether the scheduler timer is armed. @returns {boolean} */
  get running() {
    return this._running;
  }

  /** Whether a timer is currently pending. @returns {boolean} */
  get armed() {
    return this._timer !== null;
  }

  /** Copy of the state slice exposed to the dashboard. @returns {object} */
  snapshot() {
    return { ...this._state, trend: [...this._state.trend] };
  }

  /** Raise the observed-rank lower bound (scoreboard rank from a reveal or game over). */
  noteRank(rank) {
    const value = Math.trunc(Number(rank) || 0);
    if (value > this._observedRank) this._observedRank = value;
  }

  /** Forget the observed rank — call when the target game changes. */
  resetObservedRank() {
    this._observedRank = 0;
  }

  /** Spam bots whose sockets are live and still in the pool. @returns {object[]} */
  eligibleBots() {
    const bots = this._getBots();
    if (!Array.isArray(bots)) return [];
    if (this._isEligible) {
      return bots.filter((record) => record && this._isEligible(record));
    }
    return bots.filter(
      (record) =>
        record &&
        record.reactionSpam === true &&
        record.status !== "stopped" &&
        record.status !== "dead" &&
        record.session &&
        record.session.connected === true
    );
  }

  /**
   * Register one spam bot (assigns its cooldown jitter once) and arm the loop if needed.
   * @param {object} record
   */
  attach(record) {
    if (!record) return;
    if (!Number.isFinite(record.reactionJitter)) {
      record.reactionJitter = REACTION_JITTER_MIN + this._random() * REACTION_JITTER_SPAN;
    }
    record.reactionReservedAt = null;
    record.reactionRetryAt = 0;
    this.refresh();
  }

  /**
   * Sync the loop with the pool: arm when spam bots are live, stop when none remain,
   * and republish the plan immediately while running so the dashboard sees fleet changes.
   * @returns {boolean} true when the loop is running
   */
  refresh() {
    const eligible = this.eligibleBots();
    if (eligible.length === 0) {
      if (this._running || this._timer) this._stopLoop();
      return false;
    }
    if (!this._running) {
      this._startLoop();
    } else {
      const plan = this._plan(eligible, this._now());
      if (plan.bots !== this._state.bots) {
        // Fleet changed: re-scale the burst budget so a fresh flood pops immediately.
        this._tokens = plan.capacity;
      }
      this._publishState(plan);
    }
    return true;
  }

  /** Stop the loop and clear pacing memory (used by teardown/reset/shutdown). */
  stop() {
    this._stopLoop();
    this._failures = 0;
    this._backoffUntil = 0;
    this._lastType = null;
    this._trend = null;
  }

  _startLoop() {
    const now = this._now();
    this._running = true;
    this._lastRefillAt = now;
    this._failures = 0;
    this._backoffUntil = 0;
    const eligible = this.eligibleBots();
    const plan = this._plan(eligible, now);
    // Start with a full burst window so the host panel reacts the moment the flood lands.
    this._tokens = plan.capacity;
    this._publishState(plan);
    this._arm(REACTION_TICK_MS);
  }

  _stopLoop() {
    this._running = false;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._tokens = 0;
    this._lastRefillAt = 0;
    this._setState(initialReactionState());
  }

  _arm(delay) {
    if (!this._running) return;
    if (this._timer) clearTimeout(this._timer);
    const timer = setTimeout(() => {
      this._timer = null;
      this._tick();
    }, Math.max(0, delay));
    timer?.unref?.();
    this._timer = timer;
  }

  _plan(eligible, now) {
    const playerEstimate = estimatePlayerCount({
      activeBots: eligible.length,
      observedRank: this._observedRank,
      mainConnected: Boolean(this._getMainConnected()),
    });
    const cooldownMs = perBotCooldownMs(playerEstimate);
    const ratePerSec = Math.min(
      KAHOOT_REACTION_BUDGET_PER_SEC / REACTION_SAFETY,
      fleetRatePerSec(eligible.length, cooldownMs)
    );
    const capacity = Math.max(1, (ratePerSec * REACTION_BURST_WINDOW_MS) / 1000);
    const trend = this._trendTypes(now);
    return { active: true, bots: eligible.length, playerEstimate, ratePerSec, cooldownMs, capacity, trend };
  }

  _tick() {
    if (!this._running) return;
    const now = this._now();
    const eligible = this.eligibleBots();
    if (eligible.length === 0) {
      this._stopLoop();
      return;
    }
    const plan = this._plan(eligible, now);
    const elapsed = Math.max(0, now - this._lastRefillAt);
    this._lastRefillAt = now;
    this._tokens = Math.min(plan.capacity, this._tokens + (plan.ratePerSec * elapsed) / 1000);
    this._publishState(plan);

    if (now < this._backoffUntil) {
      this._arm(REACTION_TICK_MS);
      return;
    }

    if (this._tokens >= 1) {
      const record = this._pickBot(eligible, now, plan.cooldownMs);
      if (record) {
        this._tokens -= 1;
        const reaction = pickReactionType({
          trend: plan.trend,
          lastType: this._lastType,
          random: this._random,
        });
        this._lastType = reaction;
        this._dispatch(record, reaction, now);
      }
    }
    this._arm(REACTION_TICK_MS);
  }

  /** Least-recently-reacted bot whose cooldown has elapsed (fresh bots first). */
  _pickBot(eligible, now, cooldownMs) {
    let best = null;
    let bestAt = Infinity;
    let bestJitter = Infinity;
    for (const record of eligible) {
      if (record.reactionRetryAt && now < record.reactionRetryAt) continue;
      const last = Math.max(Number(record.lastReactionAt) || 0, Number(record.reactionReservedAt) || 0);
      if (last > 0) {
        const jitter = Number.isFinite(record.reactionJitter) ? record.reactionJitter : 1;
        if (now - last < Math.ceil(cooldownMs * jitter)) continue;
      }
      const sortKey = last > 0 ? last : -1;
      const jitter = Number.isFinite(record.reactionJitter) ? record.reactionJitter : 1;
      if (best === null || sortKey < bestAt || (sortKey === bestAt && jitter < bestJitter)) {
        best = record;
        bestAt = sortKey;
        bestJitter = jitter;
      }
    }
    return best;
  }

  _dispatch(record, reaction, now) {
    record.reactionReservedAt = now;
    let pending;
    try {
      pending = Promise.resolve(this._send(record, reaction));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      () => {
        record.reactionReservedAt = null;
        record.reactionRetryAt = 0;
        this._failures = 0;
      },
      (error) => {
        record.reactionReservedAt = null;
        const at = this._now();
        record.reactionRetryAt = at + REACTION_RETRY_MS;
        this._failures += 1;
        const pause = Math.min(
          REACTION_BACKOFF_MAX_MS,
          REACTION_BACKOFF_MIN_MS * 2 ** (this._failures - 1)
        );
        this._backoffUntil = Math.max(this._backoffUntil, at + pause);
        this._log("debug", `Reaction send failed (${error?.message || error}) — pausing ${pause}ms`);
      }
    );
  }

  _trendTypes(now) {
    if (!this._trend || now >= this._trend.until) {
      const pool = [...REACTION_TYPES];
      const types = [];
      const size = Math.min(REACTION_TREND_SIZE, pool.length);
      for (let index = 0; index < size; index += 1) {
        const pickIndex = Math.min(pool.length - 1, Math.floor(this._random() * pool.length));
        types.push(pool.splice(pickIndex, 1)[0]);
      }
      this._trend = { types, until: now + REACTION_TREND_ROTATE_MS };
    }
    return this._trend.types;
  }

  _publishState(plan) {
    this._setState({
      active: true,
      bots: plan.bots,
      playerEstimate: plan.playerEstimate,
      ratePerSec: Math.round(plan.ratePerSec * 10) / 10,
      cooldownMs: plan.cooldownMs,
      trend: [...plan.trend],
    });
  }

  _setState(next) {
    const prev = this._state;
    const unchanged =
      prev.active === next.active &&
      prev.bots === next.bots &&
      prev.playerEstimate === next.playerEstimate &&
      prev.ratePerSec === next.ratePerSec &&
      prev.cooldownMs === next.cooldownMs &&
      prev.trend.join("|") === next.trend.join("|");
    if (unchanged) return;
    this._state = { ...next, trend: [...next.trend] };
    if (this._onState) {
      try {
        this._onState(this.snapshot());
      } catch (error) {
        this._log("debug", `Reaction state publish failed: ${error?.message || error}`);
      }
    }
  }
}
