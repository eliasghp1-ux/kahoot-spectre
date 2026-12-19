// Unit tests for BotPool: concurrency-capped spawning, failure isolation, stop/empty semantics, live events.
// Covers the `server/kahoot/pool.js` contract in ARCHITECTURE.md (agent 07).

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BotPool } from "../server/kahoot/pool.js";

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF\uFE00-\uFE0F]/u;
const COMBINING_MARK = /\p{M}/u;

/** Count visible glyphs (zero-width joiners and combining marks excluded). */
function visibleLength(text) {
  let count = 0;
  for (const char of String(text)) {
    if (ZERO_WIDTH.test(char) || COMBINING_MARK.test(char)) continue;
    count += 1;
  }
  return count;
}

/** Session-like fake: tracks in-flight joins, records close calls, emits "close" on close(). */
class FakeSession extends EventEmitter {
  constructor({ name, pin, fleet }) {
    super();
    this.name = name;
    this.pin = pin;
    this.fleet = fleet;
    this.connected = false;
    this.closed = false;
    this.closeCalls = 0;
    this.closeThrows = Boolean(fleet.closeThrows(name, pin));
  }

  async join() {
    const fleet = this.fleet;
    fleet.inFlight += 1;
    fleet.maxInFlight = Math.max(fleet.maxInFlight, fleet.inFlight);
    try {
      if (fleet.joinGateMs > 0) {
        await new Promise((resolve) => {
          setTimeout(resolve, fleet.joinGateMs);
        });
      } else {
        await Promise.resolve();
      }
      fleet.joinCalls += 1;
      const failure = fleet.joinFails(this.name, this.pin);
      if (failure) throw failure;
      this.connected = true;
    } finally {
      fleet.inFlight -= 1;
    }
  }

  async answer() {}

  close() {
    this.closeCalls += 1;
    if (this.closeThrows) throw new Error(`close failed for ${this.name}`);
    this.closed = true;
    this.connected = false;
    this.emit("close", { code: 1000, reason: "client close" });
  }
}

/** Build a createSession factory plus bookkeeping for the fake sessions it produces. */
function createFleet({
  joinGateMs = 0,
  createFails = () => null,
  joinFails = () => null,
  closeThrows = () => false,
} = {}) {
  const fleet = {
    sessions: [],
    createCalls: 0,
    joinCalls: 0,
    inFlight: 0,
    maxInFlight: 0,
    joinGateMs,
    joinFails,
    closeThrows,
  };

  async function createSession({ name, pin }) {
    fleet.createCalls += 1;
    await Promise.resolve();
    const failure = createFails(name, pin);
    if (failure) throw failure;
    const session = new FakeSession({ name, pin, fleet });
    fleet.sessions.push(session);
    return session;
  }

  return { fleet, createSession };
}

test("spawn 12 with concurrency 3 and zero delay returns 12 records with max 3 joins in flight", async () => {
  const { fleet, createSession } = createFleet({ joinGateMs: 8 });
  const pool = new BotPool({ createSession, now: () => 1710000000000, random: () => 0.5 });
  const botEvents = [];
  const errors = [];
  pool.on("bot", (record) => botEvents.push({ id: record.id, status: record.status }));
  pool.on("error", (payload) => errors.push(payload));

  const records = await pool.spawn({ count: 12, pin: "1234567", joinDelayMs: 0, jitterMs: 0, concurrency: 3 });

  assert.equal(records.length, 12);
  assert.equal(fleet.createCalls, 12);
  assert.equal(fleet.joinCalls, 12);
  assert.equal(fleet.maxInFlight, 3, "all three lanes are used");
  assert.ok(fleet.maxInFlight <= 3, "concurrency cap is never exceeded");
  assert.equal(errors.length, 0);

  assert.equal(pool.size, 12);
  assert.equal(pool.bots.length, 12);
  assert.deepEqual(pool.bots.map((record) => record.id), records.map((record) => record.id));

  assert.deepEqual(records.map((record) => record.id), Array.from({ length: 12 }, (_, i) => `bot-${i + 1}`));
  assert.deepEqual(records.map((record) => record.name), Array.from({ length: 12 }, (_, i) => `ghost${i + 1}`));
  assert.equal(new Set(records.map((record) => record.name)).size, 12, "names are unique");

  for (const record of records) {
    assert.equal(record.status, "lobby");
    assert.equal(record.score, 0);
    assert.equal(record.rank, null);
    assert.equal(record.lastChoice, null);
    assert.equal(record.lastCorrect, null);
    assert.equal(record.latencyMs, null);
    assert.equal(record.joinedAt, 1710000000000);
    assert.equal(record.error, null);
    assert.ok(record.session instanceof FakeSession);
    assert.equal(record.session.closed, false);
  }

  assert.equal(botEvents.filter((event) => event.status === "joining").length, 12);
  assert.equal(botEvents.filter((event) => event.status === "lobby").length, 12);
  assert.equal(botEvents.length, 24, "every state change emits bot");
});

test("join failures mark records dead, emit error, and never reject spawn", async () => {
  const { fleet, createSession } = createFleet({
    createFails: (name) => (name === "ghost2" ? new Error("reserve failed: 503") : null),
    joinFails: (name) => (name === "ghost4" ? new Error("login rejected") : null),
  });
  const pool = new BotPool({ createSession, random: () => 0, now: () => 42 });
  const errorEvents = [];
  pool.on("error", (payload) => errorEvents.push(payload));

  const records = await pool.spawn({ count: 5, pin: "998877", joinDelayMs: 0, jitterMs: 0, concurrency: 2 });

  assert.equal(records.length, 5);
  assert.deepEqual(records.map((record) => record.status), ["lobby", "dead", "lobby", "dead", "lobby"]);
  assert.equal(records[1].error, "reserve failed: 503");
  assert.equal(records[3].error, "login rejected");
  assert.equal(records[0].error, null);
  assert.equal(records[1].session, null, "factory failure leaves no session behind");
  assert.equal(records[3].session.closeCalls, 1, "failed join closes its session exactly once");
  assert.equal(records[1].joinedAt, null);
  assert.equal(records[3].joinedAt, null);
  assert.equal(records[0].joinedAt, 42);
  assert.equal(pool.size, 5, "dead records stay visible until stopped");
  assert.equal(fleet.sessions.length, 4);

  assert.equal(errorEvents.length, 2);
  assert.deepEqual(errorEvents.map((event) => event.id), ["bot-2", "bot-4"]);
  assert.ok(errorEvents[0].error instanceof Error);
  assert.equal(errorEvents[0].error.message, "reserve failed: 503");
  assert.equal(errorEvents[1].error.message, "login rejected");
});

test("a non-session factory result marks the bot dead instead of throwing", async () => {
  const pool = new BotPool({ createSession: async () => null, random: () => 0 });
  const errors = [];
  pool.on("error", (payload) => errors.push(payload));

  const records = await pool.spawn({ count: 2, pin: "100200", joinDelayMs: 0, jitterMs: 0 });

  assert.deepEqual(records.map((record) => record.status), ["dead", "dead"]);
  assert.match(records[0].error, /joinable session/);
  assert.equal(errors.length, 2);
});

test("names honor provided lists, clip to 15 visible characters, and stay unique", async () => {
  const { createSession } = createFleet();
  const pool = new BotPool({ createSession, random: () => 0.25, now: () => 7 });

  const provided = await pool.spawn({
    count: 4,
    pin: "111111",
    names: ["  alpha  ", "alpha", "averyveryverylongname", "averyveryverylongname!!", ""],
    joinDelayMs: 0,
    jitterMs: 0,
  });
  assert.deepEqual(provided.map((record) => record.name), ["alpha", "averyveryverylo", "ghost1", "ghost2"]);

  const prefixed = await pool.spawn({
    count: 3,
    pin: "111111",
    namePrefix: "spectre_operator_long",
    joinDelayMs: 0,
    jitterMs: 0,
  });
  assert.deepEqual(prefixed.map((record) => record.name), ["spectre_operat1", "spectre_operat2", "spectre_operat3"]);
  for (const record of prefixed) assert.ok(visibleLength(record.name) <= 15);

  const unicode = await pool.spawn({
    count: 3,
    pin: "111111",
    names: ["spectre\u200Dagent\u200Dx\u200Dextra", "ghost\u200Done"],
    joinDelayMs: 0,
    jitterMs: 0,
  });
  for (const record of unicode) {
    assert.ok(visibleLength(record.name) >= 1 && visibleLength(record.name) <= 15, `visible length of ${record.name}`);
  }
  assert.equal(unicode[0].name, "spectre\u200Dagent\u200Dx\u200Dex");

  const styled = await pool.spawn({
    count: 5,
    pin: "111111",
    namePrefix: "",
    style: "ghost",
    joinDelayMs: 0,
    jitterMs: 0,
  });
  assert.equal(styled.length, 5);
  assert.equal(new Set(styled.map((record) => record.name.toLowerCase())).size, 5);
  for (const record of styled) {
    assert.ok(visibleLength(record.name) >= 1 && visibleLength(record.name) <= 15, `visible length of ${record.name}`);
    assert.equal(/^bot\d+$/.test(record.name), false, "names.js supplied styled names");
  }
});

test("count is clamped to 1..200 and ids stay stable across spawns", async () => {
  const { fleet, createSession } = createFleet();
  const pool = new BotPool({ createSession, random: () => 0.1, now: () => 1 });

  const many = await pool.spawn({ count: 350, pin: "222222", joinDelayMs: 0, jitterMs: 0, concurrency: 50 });
  assert.equal(many.length, 200);
  assert.equal(fleet.createCalls, 200);
  assert.equal(pool.size, 200);
  assert.equal(many[0].id, "bot-1");
  assert.equal(many[199].id, "bot-200");
  assert.equal(new Set(many.map((record) => record.id)).size, 200);
  assert.equal(new Set(many.map((record) => record.name)).size, 200);
  for (const record of many) {
    assert.ok(visibleLength(record.name) >= 1 && visibleLength(record.name) <= 15);
    assert.equal(record.status, "lobby");
  }

  const zero = await pool.spawn({ count: 0, pin: "222222", joinDelayMs: 0, jitterMs: 0 });
  assert.equal(zero.length, 1);
  assert.equal(zero[0].id, "bot-201");
  assert.equal(zero[0].name, "ghost1");
  assert.equal(pool.size, 201);
});

test("stop(ids) closes only the selected sessions and keeps the pool non-empty", async () => {
  const { fleet, createSession } = createFleet();
  const pool = new BotPool({ createSession, random: () => 0.5, now: () => 100 });
  const records = await pool.spawn({ count: 4, pin: "333333", joinDelayMs: 0, jitterMs: 0 });
  const events = [];
  let emptyCount = 0;
  pool.on("bot", (record) => events.push({ id: record.id, status: record.status }));
  pool.on("empty", () => {
    emptyCount += 1;
  });

  pool.stop(["bot-2"]);

  assert.equal(records[1].status, "stopped");
  assert.equal(records[1].error, null);
  assert.equal(records[1].session.closed, true);
  assert.equal(records[1].session.closeCalls, 1);
  assert.deepEqual(fleet.sessions.map((session) => session.closed), [false, true, false, false]);
  assert.deepEqual(pool.bots.map((record) => record.id), ["bot-1", "bot-3", "bot-4"]);
  assert.equal(pool.size, 3);
  assert.deepEqual(records.map((record) => record.status), ["lobby", "stopped", "lobby", "lobby"]);
  assert.deepEqual(events, [{ id: "bot-2", status: "stopped" }]);
  assert.equal(emptyCount, 0);

  pool.stop(["bot-999"]);
  pool.stop([]);
  assert.equal(pool.size, 3);
  assert.equal(emptyCount, 0);

  pool.stop("bot-1");
  assert.equal(pool.size, 2);
  assert.equal(records[0].status, "stopped");
  assert.equal(records[0].session.closed, true);
  assert.equal(emptyCount, 0);
});

test("stop() closes every session, guards close errors, and emits empty once when zero remain", async () => {
  const logs = [];
  const { fleet, createSession } = createFleet({
    joinFails: (name) => (name === "ghost4" ? new Error("login timeout") : null),
    closeThrows: (name) => name === "ghost2",
  });
  const pool = new BotPool({
    createSession,
    log: (level, message) => logs.push({ level, message }),
    random: () => 0.5,
    now: () => 55,
  });
  const records = await pool.spawn({ count: 4, pin: "444444", joinDelayMs: 0, jitterMs: 0 });
  assert.equal(records[3].status, "dead");

  const events = [];
  let emptyCount = 0;
  pool.on("bot", (record) => events.push({ id: record.id, status: record.status }));
  pool.on("empty", () => {
    emptyCount += 1;
  });

  pool.stop();

  assert.deepEqual(records.map((record) => record.status), ["stopped", "stopped", "stopped", "dead"]);
  assert.equal(records[0].session.closed, true);
  assert.equal(records[1].session.closed, false, "throwing close still leaves the record stopped");
  assert.equal(records[1].session.closeCalls, 1);
  assert.equal(records[2].session.closed, true);
  assert.equal(records[3].session.closeCalls, 1, "dead bot was closed only once, on its failed join");
  assert.ok(fleet.sessions[1].closeThrows);
  assert.ok(logs.some((entry) => entry.level === "warn" && entry.message.includes("close failed for ghost2")));

  assert.equal(pool.size, 0);
  assert.equal(pool.bots.length, 0);
  assert.deepEqual(events, [
    { id: "bot-1", status: "stopped" },
    { id: "bot-2", status: "stopped" },
    { id: "bot-3", status: "stopped" },
  ]);
  assert.equal(emptyCount, 1);

  pool.stop();
  assert.equal(emptyCount, 1, "stopping an empty pool does not re-emit empty");
});

test("session events move a bot live, mirror results, and surface live failures", async () => {
  const { createSession } = createFleet();
  let clock = 1000;
  const pool = new BotPool({
    createSession,
    random: () => 0.5,
    now: () => {
      clock += 10;
      return clock;
    },
  });
  const records = await pool.spawn({ count: 2, pin: "555555", joinDelayMs: 0, jitterMs: 0 });
  const events = [];
  const errors = [];
  pool.on("bot", (record) => events.push({ id: record.id, status: record.status }));
  pool.on("error", (payload) => errors.push(payload));

  records[0].session.emit("gameStart", { gameBlockCount: 10 });
  assert.equal(records[0].status, "live");
  assert.deepEqual(events, [{ id: "bot-1", status: "live" }]);

  records[0].session.emit("questionEnd", { rank: 2, totalScore: 1840, isCorrect: true, correctChoices: [1] });
  assert.equal(records[0].score, 1840);
  assert.equal(records[0].rank, 2);
  assert.equal(records[0].lastCorrect, true);
  assert.equal(events.length, 2);

  records[0].session.emit("gameOver", { rank: 1, totalScore: 5200 });
  assert.equal(records[0].score, 5200);
  assert.equal(records[0].rank, 1);
  assert.equal(events.length, 3);

  records[1].session.emit("error", new Error("socket reset"));
  assert.equal(records[1].status, "dead");
  assert.equal(records[1].error, "socket reset");
  assert.equal(records[1].session.closeCalls, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].id, "bot-2");
  assert.equal(errors[0].error.message, "socket reset");

  records[0].session.close();
  assert.equal(records[0].status, "dead");
  assert.equal(records[0].error, "session closed unexpectedly");
  assert.equal(errors.length, 2);
  assert.equal(errors[1].id, "bot-1");
  assert.equal(pool.size, 2, "naturally dead bots remain visible until stop()");
});

test("stop() during an in-flight spawn cancels queued joins and closes late sessions", async () => {
  const { fleet, createSession } = createFleet({ joinGateMs: 15 });
  const pool = new BotPool({ createSession, random: () => 0.5, now: () => 9 });
  let emptyCount = 0;
  pool.on("empty", () => {
    emptyCount += 1;
  });

  const pending = pool.spawn({ count: 6, pin: "666666", joinDelayMs: 0, jitterMs: 0, concurrency: 2 });
  assert.equal(pool.size, 6);
  pool.stop();

  const records = await pending;
  assert.equal(records.length, 6);
  assert.ok(records.every((record) => record.status === "stopped"));
  assert.equal(pool.size, 0);
  assert.equal(emptyCount, 1);
  assert.equal(fleet.createCalls, 2, "queued bots never reach createSession");
  assert.equal(fleet.joinCalls, 0, "cancelled bots never call join()");
  assert.equal(fleet.sessions.length, 2);
  assert.ok(fleet.sessions.every((session) => session.closed), "late sessions are closed on arrival");
  assert.equal(fleet.maxInFlight, 0);
});

test("constructor validates createSession and spawn survives failures with no error listener", async () => {
  assert.throws(() => new BotPool(), TypeError);
  assert.throws(() => new BotPool({}), TypeError);
  assert.throws(() => new BotPool({ createSession: "nope" }), TypeError);

  const { createSession } = createFleet({ createFails: () => new Error("boom") });
  const pool = new BotPool({ createSession });
  // No "error" listener on purpose: EventEmitter's special "error" event must not throw.
  const records = await pool.spawn({ count: 2, pin: "777777", joinDelayMs: 0, jitterMs: 0 });
  assert.deepEqual(records.map((record) => record.status), ["dead", "dead"]);
  assert.deepEqual(records.map((record) => record.error), ["boom", "boom"]);

  pool.stop();
  assert.equal(pool.size, 0);
});
