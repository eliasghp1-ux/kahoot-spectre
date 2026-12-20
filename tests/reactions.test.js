// tests/reactions.test.js — the bot reaction director:
// id-47 reaction packet shape, KahootSession.react() against the mock Kahoot server,
// budget math helpers, ReactionDirector pacing/backoff, engine integration (burst, per-bot
// cooldown, observed-rank estimate, stop paths), route validation, and demo emission.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import express from "express";
import { WebSocket } from "ws";

import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { createRouter } from "../server/routes.js";
import {
  KAHOOT_MAX_PLAYER_RATE,
  KAHOOT_REACTION_BUDGET_PER_SEC,
  REACTION_SAFETY,
  REACTION_TICK_MS,
  ReactionDirector,
  estimatePlayerCount,
  fleetRatePerSec,
  initialReactionState,
  perBotCooldownMs,
  pickReactionType,
} from "../server/reactions.js";
import {
  KahootSession,
  REACTION_PACKET_ID,
  REACTION_TYPES,
  buildReactionPacket,
} from "../server/kahoot/session.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const flushMicrotasks = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

/**
 * Advance mock timers tick by tick. The director re-arms its 40ms timer from inside each
 * tick, and node's mock clock jumps to the target before callbacks run — a single large
 * tick() would only ever fire the one timer that was pending when it started.
 */
async function advance(t, ms) {
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(REACTION_TICK_MS, remaining);
    t.mock.timers.tick(step);
    await flushMicrotasks();
    remaining -= step;
  }
}

/** Minimal session double: joinable, connected, records every react()/answer() call. */
function fakeSession(sent = null, label = "") {
  const session = new EventEmitter();
  session.connected = true;
  session.reactions = [];
  session.answers = [];
  session.join = async () => {};
  session.close = () => {
    session.connected = false;
  };
  session.answer = async (choice, blockIndex) => {
    session.answers.push({ choice, blockIndex });
  };
  session.react = async (reaction) => {
    session.reactions.push(reaction);
    if (sent) sent.push({ label, reaction });
  };
  return session;
}

/** Engine pointed at a target with fake sessions and zero join jitter (timer-safe). */
function bootLiveEngine(overrides = {}) {
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  engine.applySettings({ delayMinMs: 900, delayMaxMs: 1500, accuracy: 50, joinDelayMs: 0, maxBots: 10 });
  store.patch({
    target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
    modules: { autoAnswer: false, flooder: false, swarm: false, humanizer: true, blindGuess: false, ...overrides },
  });
  engine.pool._random = () => 0; // join jitter 0 -> pool.spawn never awaits a timer
  engine.reactionDirector._random = () => 0.5; // deterministic jitter (1.025x) and trend picks
  const sessions = [];
  const sent = [];
  engine.createBotSession = ({ name } = {}) => {
    const session = fakeSession(sent, name || "");
    sessions.push(session);
    return session;
  };
  return { store, engine, sessions, sent };
}

async function postJson(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test("reaction packet is id 47 on the controller channel with a reactionType body", () => {
  assert.equal(REACTION_PACKET_ID, 47);
  assert.deepEqual(
    [...REACTION_TYPES],
    ["ThumbsUp", "Clap", "Heart", "Haha", "Wow", "Thinking", "Popper", "Trophy", "Flame", "Victory"]
  );
  const packet = buildReactionPacket(1234567, "Heart");
  assert.deepEqual(packet, {
    id: 47,
    type: "message",
    gameid: 1234567,
    host: "kahoot.it",
    content: JSON.stringify({ reactionType: "Heart" }),
  });
  assert.deepEqual(JSON.parse(packet.content), { reactionType: "Heart" });
});

test("KahootSession.react publishes id 47 on /service/controller and validates input", { timeout: 10000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const session = new KahootSession({
    pin: PIN,
    name: "react-test",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });

  try {
    await session.join();
    await session.react("Heart");
    const packet = await mock.waitForPacket((data) => data?.id === 47, 3000);
    const record = mock.packets.find((entry) => entry.data?.id === 47);
    assert.equal(record.channel, "/service/controller");
    assert.equal(packet.id, 47);
    assert.equal(packet.type, "message");
    assert.equal(Number(packet.gameid), Number(PIN));
    assert.equal(packet.host, "kahoot.it");
    assert.deepEqual(JSON.parse(packet.content), { reactionType: "Heart" });

    // A different enum value serializes verbatim on the same channel.
    await session.react("Popper");
    const second = await mock.waitForPacket(
      (data) => data?.id === 47 && JSON.parse(data.content).reactionType === "Popper",
      3000
    );
    assert.equal(JSON.parse(second.content).reactionType, "Popper");

    await assert.rejects(() => session.react("Dance"), (error) => error?.code === "INVALID_REACTION");
    await assert.rejects(() => session.react(""), (error) => error?.code === "INVALID_REACTION");
    await assert.rejects(() => session.react(null), (error) => error?.code === "INVALID_REACTION");
  } finally {
    session.close();
    await mock.close();
  }

  await assert.rejects(() => session.react("Heart"), (error) => error?.code === "NOT_CONNECTED");
});

test("reaction budget math follows the controller bundle's player-scaled cooldown", () => {
  assert.equal(KAHOOT_MAX_PLAYER_RATE, 25);
  assert.equal(KAHOOT_REACTION_BUDGET_PER_SEC, 12.5);
  assert.equal(REACTION_SAFETY, 1.15);

  // 30 players -> 30 / 12.5 s = 2.4 s fair cooldown, 1.15x safety = 2760 ms.
  assert.equal(perBotCooldownMs(30), 2760);
  assert.equal(perBotCooldownMs(10), 920);

  // Fleet estimate assumes a crowd at least as big as the fleet, plus the main player.
  assert.equal(estimatePlayerCount({ activeBots: 3 }), 9);
  assert.equal(estimatePlayerCount({ activeBots: 3, mainConnected: true }), 10);
  assert.equal(estimatePlayerCount({ activeBots: 20, mainConnected: true }), 41);
  // A scoreboard rank is a lower bound on the player count and wins when higher.
  assert.equal(estimatePlayerCount({ activeBots: 3, observedRank: 100 }), 108);
  assert.equal(estimatePlayerCount({ activeBots: 3, mainConnected: true, observedRank: 4 }), 10);

  // Aggregate rate is bots divided by the jittered cooldown; small fleets stay under budget.
  assert.ok(Math.abs(fleetRatePerSec(10, 1000) - 10000 / 1025) < 1e-9);
  assert.equal(fleetRatePerSec(0, 1000), 0);
  assert.equal(fleetRatePerSec(10, 0), 0);
  // At 30 bots the plan sits below the game-wide budget ceiling.
  const rate30 = fleetRatePerSec(30, perBotCooldownMs(estimatePlayerCount({ activeBots: 30 })));
  assert.ok(rate30 <= KAHOOT_REACTION_BUDGET_PER_SEC / REACTION_SAFETY);
});

test("pickReactionType weights the trend set and never repeats the previous type", () => {
  // random 0 -> first candidate in enum order.
  assert.equal(pickReactionType({ lastType: null, random: () => 0 }), "ThumbsUp");
  assert.equal(pickReactionType({ lastType: "ThumbsUp", random: () => 0 }), "Clap");
  assert.equal(pickReactionType({ lastType: "Victory", random: () => 0.999999 }), "Flame");

  // The previous type is excluded for every roll.
  for (let step = 0; step < 100; step += 1) {
    const roll = step / 100;
    assert.notEqual(pickReactionType({ lastType: "Heart", trend: ["Heart"], random: () => roll }), "Heart");
    assert.ok(REACTION_TYPES.includes(pickReactionType({ lastType: null, random: () => roll })));
  }

  // Uniform: roll 0.75 lands on the 8th of 10 types (Trophy).
  assert.equal(pickReactionType({ trend: [], lastType: null, random: () => 0.75 }), "Trophy");
  // Trend ["Victory"] gives Victory weight 4 (total 13): roll 0.75 -> 9.75 -> Victory.
  assert.equal(pickReactionType({ trend: ["Victory"], lastType: null, random: () => 0.75 }), "Victory");

  // Sampling confirms the trend type dominates a non-trend type.
  let seed = 12345;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const counts = {};
  for (let index = 0; index < 2000; index += 1) {
    const type = pickReactionType({ trend: ["Flame"], lastType: null, random: next });
    counts[type] = (counts[type] || 0) + 1;
  }
  assert.ok(counts.Flame > counts.ThumbsUp * 2, `trend Flame (${counts.Flame}) should outweigh ThumbsUp (${counts.ThumbsUp})`);
  assert.ok(counts.Flame < counts.ThumbsUp * 6, "trend weight is bounded");
});

test("ReactionDirector requires getBots/send and reports a stable idle snapshot", () => {
  assert.throws(() => new ReactionDirector({ send: () => {} }), TypeError);
  assert.throws(() => new ReactionDirector({ getBots: () => [] }), TypeError);
  const director = new ReactionDirector({ getBots: () => [], send: () => {} });
  assert.deepEqual(director.snapshot(), initialReactionState());
  assert.equal(director.running, false);
  assert.equal(director.armed, false);
  director.stop();
  assert.deepEqual(director.snapshot(), initialReactionState());
});

test("ReactionDirector bursts up to the token bucket, then holds each bot to its cooldown", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const bots = Array.from({ length: 4 }, (_, index) => ({
    id: `d-${index + 1}`,
    reactionSpam: true,
    status: "lobby",
    session: { connected: true },
  }));
  const events = [];
  const states = [];
  const failures = [];
  const director = new ReactionDirector({
    getBots: () => bots,
    send: (record, reaction) => {
      const failure = failures.shift();
      if (failure) return Promise.reject(new Error(failure));
      events.push({ id: record.id, reaction, at: Date.now() });
      record.reactionsSent = (record.reactionsSent || 0) + 1;
      record.lastReaction = reaction;
      record.lastReactionAt = Date.now();
    },
    onState: (snapshot) => states.push(snapshot),
    random: () => 0.5,
    log: (level, message) => events.push({ log: level, message }),
  });
  try {
    for (const bot of bots) director.attach(bot);
    assert.equal(director.running, true);
    const first = director.snapshot();
    // 4 bots + floor 6 other players = 10; 10/12.5 s * 1.15 = 920 ms; rate = 4 / (0.92 * 1.025) = 4.24/s.
    assert.equal(first.active, true);
    assert.equal(first.bots, 4);
    assert.equal(first.playerEstimate, 10);
    assert.equal(first.cooldownMs, 920);
    assert.ok(Math.abs(first.ratePerSec - 4.2) < 0.1);
    assert.equal(first.trend.length, 3);
    assert.ok(states.length >= 1);

    // Burst: capacity = rate * 1 s = 4.24 tokens -> four sends over the first ticks, one per bot.
    await advance(t, REACTION_TICK_MS * 4); // t = 160
    assert.equal(events.filter((event) => event.reaction).length, 4, "burst filled four sends");
    assert.equal(new Set(events.filter((event) => event.reaction).map((event) => event.id)).size, 4, "one send per bot");
    for (const event of events.filter((entry) => entry.reaction)) {
      assert.ok(REACTION_TYPES.includes(event.reaction), `valid reaction (${event.reaction})`);
    }

    // Cooldown: 920 ms * 1.025 = 943 ms per bot. First bot sent at t=40, eligible at t=983.
    const afterBurst = events.filter((event) => event.reaction).length;
    await advance(t, 800); // t = 960
    assert.equal(events.filter((event) => event.reaction).length, afterBurst, "no send before the per-bot cooldown");

    await advance(t, 80); // t = 1040, the t=1000 tick is the first after t=983
    assert.ok(events.filter((event) => event.reaction).length > afterBurst, "stream resumes once the cooldown elapses");

    // Token bucket caps the burst: after 20s the average stays at the planned fleet rate.
    const before = events.filter((event) => event.reaction).length;
    await advance(t, 20000);
    const total = events.filter((event) => event.reaction).length;
    const rate = (total - before) / 20;
    assert.ok(rate > 3.0, `stream stays continuous (${rate.toFixed(2)}/s)`);
    assert.ok(rate < 4.6, `stream stays under the planned rate (${rate.toFixed(2)}/s)`);

    // Failure path: next send rejects -> director pauses and logs; it recovers afterwards.
    failures.push("publish timeout");
    const beforeFailure = events.filter((event) => event.reaction).length;
    await advance(t, 2000);
    await flushMicrotasks();
    const logged = events.find((event) => typeof event.message === "string" && event.message.includes("Reaction send failed"));
    assert.ok(logged, "failure was logged");
    assert.equal(logged.log, "debug");
    assert.match(logged.message, /pausing 600ms/);
    const afterFailure = events.filter((event) => event.reaction).length;
    assert.ok(afterFailure >= beforeFailure, "recovered sends after the failure");

    // Removing every eligible bot stops the loop and resets the published state.
    for (const bot of bots) bot.status = "stopped";
    director.refresh();
    assert.equal(director.running, false);
    assert.equal(director.armed, false);
    assert.deepEqual(director.snapshot(), initialReactionState());
    assert.deepEqual(states.at(-1), initialReactionState());
  } finally {
    director.stop();
    t.mock.timers.reset();
  }
});

test("engine reaction director paces a continuous stream, counts sends, and stops with the flood", { timeout: 20000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { store, engine, sessions, sent } = bootLiveEngine();
  try {
    const bots = await engine.startFlood({ count: 3, reactionSpam: true, nameMode: "custom", namePrefix: "react" });
    assert.equal(bots.length, 3);
    for (const bot of bots) {
      assert.equal(bot.reactionSpam, true, "state exposes reactionSpam");
      assert.equal(bot.flood, true);
      assert.equal(bot.reactionsSent, 0);
      assert.equal(bot.lastReaction, null);
    }
    assert.equal(engine.reactionDirector.running, true, "director is armed");
    for (const session of sessions) assert.equal(session.reactions.length, 0, "nothing sent at spawn");

    const plan = store.get().reactions;
    assert.equal(plan.active, true, "state exposes the director plan");
    assert.equal(plan.bots, 3);
    assert.equal(plan.playerEstimate, 9, "3 bots + 6 other-player floor");
    assert.equal(plan.cooldownMs, 828);
    assert.ok(Math.abs(plan.ratePerSec - 3.5) < 0.1);
    assert.equal(plan.trend.length, 3);

    // First half-second: burst fills one reaction per bot (capacity ~3.5 tokens, 828 ms cooldown).
    await advance(t, 500);
    assert.equal(store.get().stats.reactionsSent, 3, "one reaction per bot in the burst");
    for (const session of sessions) {
      assert.equal(session.reactions.length, 1, "each bot sent its first reaction");
      assert.ok(REACTION_TYPES.includes(session.reactions[0]), `valid ReactionType (${session.reactions[0]})`);
    }
    for (const bot of store.get().bots) {
      assert.equal(bot.reactionsSent, 1);
      assert.ok(REACTION_TYPES.includes(bot.lastReaction));
      assert.ok(bot.lastReactionAt > 0);
    }

    // Inside the 849 ms jittered cooldown (828 * 1.025): earliest bot sent at t=40, eligible at t=889.
    await advance(t, 300); // t = 800
    assert.equal(store.get().stats.reactionsSent, 3, "no send before the per-bot cooldown");

    // Once the cooldown elapses each bot sends again, round-robin (t=920, 960, 1000).
    await advance(t, 200); // t = 1000
    assert.equal(store.get().stats.reactionsSent, 6, "second reaction per bot after the cooldown");
    for (const session of sessions) assert.equal(session.reactions.length, 2);

    // Ten more seconds: steady stream inside the budget, balanced across bots, no repeated emoji.
    await advance(t, 10000);
    const total = store.get().stats.reactionsSent;
    const sustained = (total - 6) / 10;
    assert.ok(sustained > 2.5, `continuous stream (${sustained.toFixed(2)}/s)`);
    assert.ok(sustained < 4.1, `stays inside the planned fleet rate (${sustained.toFixed(2)}/s)`);
    const perBot = store.get().bots.map((bot) => bot.reactionsSent);
    assert.ok(Math.max(...perBot) - Math.min(...perBot) <= 2, `fair spread (${perBot.join("/")})`);
    const sum = sessions.reduce((acc, session) => acc + session.reactions.length, 0);
    assert.equal(sum, total, "stats match the wire sends");
    for (let index = 1; index < sent.length; index += 1) {
      assert.notEqual(sent[index].reaction, sent[index - 1].reaction, "no back-to-back duplicate reactions");
    }

    // stopFlood stops the director, clears the state slice and removes the bots.
    const remaining = await engine.stopFlood();
    assert.equal(remaining.length, 0);
    assert.equal(engine.pool.size, 0);
    assert.equal(engine.reactionDirector.running, false, "director stopped");
    assert.equal(engine.reactionDirector.armed, false, "no pending timer");
    assert.equal(store.get().reactions.active, false, "state slice reset");
    const frozen = store.get().stats.reactionsSent;
    await advance(t, 2000);
    assert.equal(store.get().stats.reactionsSent, frozen, "no reactions after stop");
  } finally {
    engine.shutdown();
    t.mock.timers.reset();
  }
});

test("director backs off on publish failures and resumes when the socket recovers", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { store, engine, sessions } = bootLiveEngine();
  try {
    await engine.startFlood({ count: 1, reactionSpam: true, nameMode: "custom", namePrefix: "fail" });
    const session = sessions[0];
    let attempts = 0;
    session.react = async (reaction) => {
      attempts += 1;
      if (attempts <= 2) throw new Error("publish timeout");
      session.reactions.push(reaction);
    };

    // First tick -> attempt 1 fails -> 600 ms backoff, bot retry at +1500 ms.
    await advance(t, REACTION_TICK_MS);
    assert.equal(attempts, 1);
    assert.equal(store.get().stats.reactionsSent, 0);

    // Through the backoff window: no new attempts.
    await advance(t, 500);
    assert.equal(attempts, 1, "paused during backoff");

    // Past the backoff but before the bot retry: still nothing.
    await advance(t, 500);
    assert.equal(attempts, 1, "waiting for the bot retry window");

    // Retry -> attempt 2 fails -> doubled 1200 ms pause.
    await advance(t, 600);
    assert.equal(attempts, 2, "retried after 1.5s");

    await advance(t, 1500);
    assert.equal(attempts, 3, "third attempt after the doubled pause");
    assert.equal(store.get().stats.reactionsSent, 1, "recovered send counted");
    assert.equal(session.reactions.length, 1);

    const messages = store.get().log.map((entry) => entry.msg);
    assert.ok(messages.some((msg) => /Reaction send failed \(publish timeout\) — pausing 600ms/.test(msg)), "first pause logged");
    assert.ok(messages.some((msg) => /pausing 1200ms/.test(msg)), "second pause doubled");
    assert.equal(store.get().reactions.active, true, "director still active after recovery");
  } finally {
    engine.shutdown();
    t.mock.timers.reset();
  }
});

test("quiet bots stay silent, dead sockets drop out, and stopBots stops the director", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { store, engine, sessions } = bootLiveEngine();
  try {
    const quiet = await engine.startFlood({ count: 2, nameMode: "custom", namePrefix: "quiet" });
    assert.equal(quiet.every((bot) => bot.reactionSpam === false), true);
    assert.equal(engine.reactionDirector.running, false, "no director for non-spam bots");
    assert.equal(store.get().reactions.active, false);
    await advance(t, 2000);
    for (const session of sessions) assert.equal(session.reactions.length, 0, "quiet bots stay quiet");
    assert.equal(store.get().stats.reactionsSent, 0);

    const loud = await engine.startFlood({ count: 2, reactionSpam: true, nameMode: "custom", namePrefix: "loud" });
    const loudIds = loud.map((bot) => bot.id);
    const quietSessions = sessions.slice(0, 2);
    const loudSessions = sessions.slice(2);
    await advance(t, 500);
    assert.equal(store.get().stats.reactionsSent, 2, "only the two spam bots reacted");
    for (const session of quietSessions) assert.equal(session.reactions.length, 0);
    for (const session of loudSessions) assert.equal(session.reactions.length, 1);

    // One spam socket dies: the director drops it and keeps the remaining bot streaming.
    loudSessions[0].connected = false;
    loudSessions[0].emit("close");
    const deadCount = loudSessions[0].reactions.length;
    assert.equal(store.get().reactions.bots, 1, "plan reflects the surviving spam bot");
    await advance(t, 4000);
    assert.equal(loudSessions[0].reactions.length, deadCount, "dead bot sends nothing more");
    assert.ok(loudSessions[1].reactions.length > 1, "surviving bot keeps reacting");

    await engine.stopBots(loudIds);
    assert.equal(engine.reactionDirector.running, false, "stopBots stops the director");
    assert.equal(store.get().reactions.active, false);
    const frozen = store.get().stats.reactionsSent;
    await advance(t, 2000);
    assert.equal(store.get().stats.reactionsSent, frozen, "stopped spam bots send nothing more");
  } finally {
    engine.shutdown();
    t.mock.timers.reset();
  }
});

test("observed scoreboard rank raises the player estimate and reset clears the director", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { store, engine } = bootLiveEngine();
  try {
    await engine.startFlood({ count: 2, reactionSpam: true, nameMode: "custom", namePrefix: "rank" });
    engine.reactionDirector.noteRank(50);
    t.mock.timers.tick(REACTION_TICK_MS);
    await flushMicrotasks();
    // ceil(50 * 1.08) = 54 beats the 2 + 6 = 8 fleet estimate.
    assert.equal(store.get().reactions.playerEstimate, 54);
    assert.equal(store.get().reactions.cooldownMs, 4968);
    assert.ok(store.get().reactions.ratePerSec < 1);

    await engine.reset();
    assert.equal(engine.pool.size, 0);
    assert.equal(engine.reactionDirector.running, false);
    assert.deepEqual(store.get().reactions, initialReactionState());
    assert.equal(store.get().stats.reactionsSent, 0);
  } finally {
    engine.shutdown();
    t.mock.timers.reset();
  }
});

test("flood + spawn APIs accept reactionSpam boolean and reject non-booleans", async () => {
  const store = new SpectreStore();
  const calls = [];
  const engine = {
    async startFlood(options) {
      calls.push({ endpoint: "flood", options });
      return store.get().bots;
    },
    async spawnBots(options) {
      calls.push({ endpoint: "spawn", options });
      return store.get().bots;
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createRouter({ store, engine, config: {} }));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const on = await postJson(base, "/api/flood/start", { count: 2, reactionSpam: true });
    assert.equal(on.status, 200);
    assert.equal(calls.at(-1).endpoint, "flood");
    assert.equal(calls.at(-1).options.reactionSpam, true);

    const off = await postJson(base, "/api/flood/start", { count: 2 });
    assert.equal(off.status, 200);
    assert.equal(calls.at(-1).options.reactionSpam, undefined, "omitted stays undefined (engine default false)");

    const badFlood = await postJson(base, "/api/flood/start", { count: 2, reactionSpam: "yes" });
    assert.equal(badFlood.status, 400);
    assert.match(badFlood.json.error, /reactionSpam/);

    const spawnOn = await postJson(base, "/api/bots/spawn", { count: 2, reactionSpam: true, autoAnswer: true });
    assert.equal(spawnOn.status, 200);
    assert.equal(calls.at(-1).endpoint, "spawn");
    assert.equal(calls.at(-1).options.reactionSpam, true);
    assert.equal(calls.at(-1).options.autoAnswer, true);

    const badSpawn = await postJson(base, "/api/bots/spawn", { count: 2, reactionSpam: 1 });
    assert.equal(badSpawn.status, 400);
    assert.match(badSpawn.json.error, /reactionSpam/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("demo reaction spam emits reactions from spam bots and stops when the flood stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  try {
    await engine.startDemo();
    await engine.startFlood({ count: 3, reactionSpam: true, nameMode: "custom", namePrefix: "rx" });
    const live = () => engine.demoController.bots.filter((bot) => bot.name.startsWith("rx"));
    assert.equal(live().length, 3);
    assert.equal(live().every((bot) => bot.reactionSpam === true), true);
    assert.equal(store.get().stats.reactionsSent, 0, "no reaction before the first loop tick");
    assert.equal(store.get().reactions.active, true, "demo exposes the director plan");
    assert.equal(store.get().reactions.bots, 3);

    await advance(t, 900);
    const total = live().reduce((sum, bot) => sum + (bot.reactionsSent || 0), 0);
    assert.ok(total >= 1, "at least one reaction on the first tick");
    assert.ok(store.get().stats.reactionsSent >= 1);
    for (const bot of live()) {
      if (bot.reactionsSent > 0) {
        assert.ok(REACTION_TYPES.includes(bot.lastReaction), `valid demo reaction (${bot.lastReaction})`);
        assert.ok(bot.lastReactionAt > 0);
      }
    }
    const seeded = engine.demoController.bots.filter((bot) => !bot.name.startsWith("rx"));
    assert.equal(seeded.every((bot) => (bot.reactionsSent || 0) === 0), true, "seeded bots stay quiet");
    assert.equal(store.get().bots.some((bot) => "reactionJitter" in bot), false, "director internals stay out of state");

    await advance(t, 5000);
    const later = live().reduce((sum, bot) => sum + (bot.reactionsSent || 0), 0);
    assert.ok(later > total, "more reactions on later ticks");
    assert.ok(store.get().stats.reactionsSent > total);

    await engine.stopFlood();
    const frozen = store.get().stats.reactionsSent;
    assert.equal(store.get().reactions.active, false, "demo director stops with the flood");
    await advance(t, 2000);
    assert.equal(store.get().stats.reactionsSent, frozen, "loop stops when the spam bots are removed");
  } finally {
    engine.stopDemo();
    t.mock.timers.reset();
  }
});
