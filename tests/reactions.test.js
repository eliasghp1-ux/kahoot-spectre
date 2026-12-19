// tests/reactions.test.js — the bot reaction spammer:
// id-47 reaction packet shape, KahootSession.react() against the mock Kahoot server,
// engine spam loop (jittered cadence, counters, cleanup on stopFlood/stopBots),
// route validation, and demo simulation emission.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import express from "express";
import { WebSocket } from "ws";

import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { createRouter } from "../server/routes.js";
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

/** Minimal session double: joinable, connected, records every react()/answer() call. */
function fakeSession() {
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
  const sessions = [];
  engine.createBotSession = () => {
    const session = fakeSession();
    sessions.push(session);
    return session;
  };
  return { store, engine, sessions };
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

test("engine reaction spam sends reactions per bot, counts them, and stops with the flood", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, engine, sessions } = bootLiveEngine();
  try {
    const bots = await engine.startFlood({ count: 3, reactionSpam: true, nameMode: "custom", namePrefix: "react" });
    assert.equal(bots.length, 3);
    for (const bot of bots) {
      assert.equal(bot.reactionSpam, true, "state exposes reactionSpam");
      assert.equal(bot.flood, true);
      assert.equal(bot.reactionsSent, 0);
      assert.equal(bot.lastReaction, null);
    }
    assert.equal(engine.reactionTimers.size, 3, "one pending tick per spam bot");
    for (const session of sessions) assert.equal(session.reactions.length, 0, "staggered — nothing sent at spawn");

    // First staggered tick lands within 3s (stagger 200–3000ms).
    t.mock.timers.tick(3000);
    await flushMicrotasks();
    for (const session of sessions) {
      assert.equal(session.reactions.length, 1, "each bot sent its first reaction");
      assert.ok(REACTION_TYPES.includes(session.reactions[0]), `valid ReactionType (${session.reactions[0]})`);
    }
    assert.equal(store.get().stats.reactionsSent, 3);
    for (const bot of store.get().bots) {
      assert.equal(bot.reactionsSent, 1);
      assert.ok(REACTION_TYPES.includes(bot.lastReaction));
      assert.ok(bot.lastReactionAt > 0);
    }

    // Next tick is jittered 2–5s after the first: nothing before the 2s floor, all by 5s.
    t.mock.timers.tick(1999);
    await flushMicrotasks();
    assert.equal(store.get().stats.reactionsSent, 3, "no burst before the 2s floor");

    t.mock.timers.tick(3001);
    await flushMicrotasks();
    for (const session of sessions) assert.equal(session.reactions.length, 2, "second reaction after the jitter window");
    assert.equal(store.get().stats.reactionsSent, 6);

    // stopFlood clears the timers and removes the bots — nothing more is sent.
    const remaining = await engine.stopFlood();
    assert.equal(remaining.length, 0);
    assert.equal(engine.pool.size, 0);
    assert.equal(engine.reactionTimers.size, 0, "reaction timers cleared");
    t.mock.timers.tick(20000);
    await flushMicrotasks();
    assert.equal(store.get().stats.reactionsSent, 6, "no reactions after stop");
  } finally {
    engine.shutdown();
    t.mock.timers.reset();
  }
});

test("reaction spam also stops on stopBots(ids) and bots without the flag never react", { timeout: 15000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, engine, sessions } = bootLiveEngine();
  try {
    const quiet = await engine.startFlood({ count: 2, nameMode: "custom", namePrefix: "quiet" });
    assert.equal(quiet.every((bot) => bot.reactionSpam === false), true);
    assert.equal(engine.reactionTimers.size, 0, "no timers armed for non-spam bots");
    t.mock.timers.tick(10000);
    await flushMicrotasks();
    for (const session of sessions) assert.equal(session.reactions.length, 0, "quiet bots stay quiet");
    assert.equal(store.get().stats.reactionsSent, 0);

    const loud = await engine.startFlood({ count: 2, reactionSpam: true, nameMode: "custom", namePrefix: "loud" });
    const loudIds = loud.map((bot) => bot.id);
    t.mock.timers.tick(3000);
    await flushMicrotasks();
    assert.equal(store.get().stats.reactionsSent, 2, "only the two spam bots reacted");

    await engine.stopBots(loudIds);
    const frozen = store.get().stats.reactionsSent;
    assert.equal(engine.reactionTimers.size, 0, "stopBots clears those reaction timers");
    t.mock.timers.tick(20000);
    await flushMicrotasks();
    assert.equal(store.get().stats.reactionsSent, frozen, "stopped spam bots send nothing more");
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

    t.mock.timers.tick(900); // reaction loop tick lands within 350–900ms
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

    t.mock.timers.tick(5000);
    const later = live().reduce((sum, bot) => sum + (bot.reactionsSent || 0), 0);
    assert.ok(later > total, "more reactions on later ticks");
    assert.ok(store.get().stats.reactionsSent > total);

    await engine.stopFlood();
    const frozen = store.get().stats.reactionsSent;
    t.mock.timers.tick(20000);
    assert.equal(store.get().stats.reactionsSent, frozen, "loop stops when the spam bots are removed");
  } finally {
    engine.stopDemo();
    t.mock.timers.reset();
  }
});
