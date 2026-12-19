// tests/flood.autoanswer.test.js — the flooder auto-answer toggle:
// API validation, engine wiring (key path, 100% accuracy, waits for the live key),
// demo simulation (every auto-answer bot gets every question right), and flood cleanup.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import express from "express";

import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { createRouter } from "../server/routes.js";

const PIN = "1234567";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(15);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function liveChoices(correctIndex) {
  return ["Alpha", "Bravo", "Charlie", "Delta"].map((answer, index) => ({ answer, correct: index === correctIndex }));
}

/** Minimal session double: joinable, connected, records every answer call. */
function fakeSession() {
  const session = new EventEmitter();
  session.connected = true;
  session.answers = [];
  session.join = async () => {};
  session.close = () => {};
  session.answer = async (choice, blockIndex) => {
    session.answers.push({ choice, blockIndex });
  };
  return session;
}

/** Engine pointed at a target with fake sessions instead of the network. */
function bootLiveEngine(overrides = {}) {
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  engine.applySettings({ delayMinMs: 900, delayMaxMs: 1500, accuracy: 50, joinDelayMs: 0, maxBots: 10 });
  store.patch({
    target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
    modules: { autoAnswer: false, flooder: false, swarm: false, humanizer: true, blindGuess: false, ...overrides },
  });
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

test("flood API accepts autoAnswer boolean and rejects non-booleans", async () => {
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
    const on = await postJson(base, "/api/flood/start", { count: 2, autoAnswer: true });
    assert.equal(on.status, 200);
    assert.equal(calls.at(-1).endpoint, "flood");
    assert.equal(calls.at(-1).options.autoAnswer, true);

    const off = await postJson(base, "/api/flood/start", { count: 2 });
    assert.equal(off.status, 200);
    assert.equal(calls.at(-1).options.autoAnswer, undefined, "omitted stays undefined (engine default false)");

    const badFlood = await postJson(base, "/api/flood/start", { count: 2, autoAnswer: "yes" });
    assert.equal(badFlood.status, 400);
    assert.match(badFlood.json.error, /autoAnswer/);

    const spawnOn = await postJson(base, "/api/bots/spawn", { count: 2, autoAnswer: true });
    assert.equal(spawnOn.status, 200);
    assert.equal(calls.at(-1).endpoint, "spawn");
    assert.equal(calls.at(-1).options.autoAnswer, true);

    const badSpawn = await postJson(base, "/api/bots/spawn", { count: 2, autoAnswer: 1 });
    assert.equal(badSpawn.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("flood auto-answer bots take the key path at 100% accuracy, wait for the key, answer correctly", { timeout: 15000 }, async () => {
  const { store, engine, sessions } = bootLiveEngine();

  const bots = await engine.startFlood({
    count: 3,
    autoAnswer: true,
    nameMode: "custom",
    namePrefix: "ghost",
  });
  assert.equal(bots.length, 3);
  for (const bot of bots) {
    assert.equal(bot.autoAnswer, true, "state exposes autoAnswer");
    assert.equal(bot.flood, true, "state exposes flood");
  }
  const records = engine.pool.bots;
  assert.equal(records.length, 3);
  for (const record of records) {
    assert.equal(record.mode, "key", "key path, not random blind guess");
    assert.equal(record.accuracy, 100, "accuracy forced to 100");
    assert.equal(record.autoAnswer, true);
    assert.equal(record.flood, true);
  }
  assert.equal(sessions.length, 3);

  // Q1: question_start arrives without choices -> auto-answer bots must wait for the key.
  const start = { gameBlockIndex: 2, questionIndex: 1, timeRemaining: 20000, timeAvailable: 20000, numberOfChoices: 4 };
  for (const session of sessions) session.emit("questionStart", start);
  await sleep(250);
  for (const session of sessions) {
    assert.equal(session.answers.length, 0, "no blind guess before the key lands");
  }

  // The `question` packet carries the choices + correct flags -> every bot answers index 2.
  const question = {
    type: "question",
    gameBlockIndex: 2,
    questionIndex: 1,
    totalGameBlockCount: 5,
    title: "Which index is correct?",
    numberOfChoices: 4,
    choices: liveChoices(2),
  };
  for (const session of sessions) session.emit("questionRaw", question);
  await waitFor(() => sessions.every((session) => session.answers.length === 1), "all bots answered");
  for (const session of sessions) {
    assert.deepEqual(session.answers[0], { choice: 2, blockIndex: 2 }, "answered the correct choice");
  }
  assert.equal(store.get().stats.answersSent, 3);

  // Q2: the question_start itself carries the full live key -> answered immediately, still correct.
  const q2 = {
    gameBlockIndex: 3,
    questionIndex: 2,
    timeRemaining: 15000,
    timeAvailable: 20000,
    numberOfChoices: 4,
    title: "Second question",
    choices: liveChoices(0),
  };
  for (const session of sessions) session.emit("questionStart", q2);
  await waitFor(() => sessions.every((session) => session.answers.length === 2), "all bots answered Q2");
  for (const session of sessions) {
    assert.deepEqual(session.answers[1], { choice: 0, blockIndex: 3 });
  }

  // Stop flood removes every auto-answer bot.
  const remaining = await engine.stopFlood();
  assert.equal(remaining.length, 0);
  assert.equal(engine.pool.size, 0);
  assert.equal(store.get().modules.flooder, false);
});

test("flood without the toggle stays on the random blind-guess path", { timeout: 10000 }, async () => {
  const { store, engine } = bootLiveEngine();
  const bots = await engine.startFlood({ count: 2, nameMode: "random" });
  assert.equal(bots.length, 2);
  for (const bot of bots) {
    assert.equal(bot.autoAnswer, false);
    assert.equal(bot.flood, true);
  }
  for (const record of engine.pool.bots) {
    assert.equal(record.mode, "random");
    assert.equal(record.accuracy, 50, "keeps the configured accuracy");
  }
  assert.equal(store.get().modules.flooder, true);
  await engine.stopFlood();
});

test("demo flood auto-answer bots answer every question correctly and top the score band", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  try {
    await engine.startDemo();
    const seeded = engine.demoController.bots.length;
    assert.equal(seeded, 24);

    const bots = await engine.startFlood({
      count: 3,
      autoAnswer: true,
      nameMode: "custom",
      namePrefix: "perfect",
    });
    const live = () => engine.demoController.bots.filter((bot) => bot.name.startsWith("perfect"));
    assert.equal(live().length, 3, "three new demo bots");

    // First question starts 900ms after boot; bots answer 180-520ms later.
    t.mock.timers.tick(900);
    const question = store.get().question;
    assert.equal(question.status, "active");
    t.mock.timers.tick(600);

    for (const bot of live()) {
      assert.equal(bot.lastCorrect, true, `${bot.name} answered correctly`);
      assert.ok(question.correct.includes(bot.lastChoice), `${bot.name} picked a correct choice`);
      assert.ok(bot.score >= 920, `${bot.name} scored in the top band (${bot.score})`);
    }

    // A second question: still perfect.
    t.mock.timers.tick(7600); // reveal at 5600 + next question at 8200 from previous start
    t.mock.timers.tick(600);
    for (const bot of live()) {
      assert.equal(bot.lastCorrect, true, `${bot.name} perfect on Q2`);
      assert.ok(bot.score >= 1840, `${bot.name} kept the top band on Q2 (${bot.score})`);
    }

    const afterStop = await engine.stopFlood();
    assert.equal(afterStop.some((bot) => bot.name.startsWith("perfect")), false, "flood bots removed");
  } finally {
    engine.stopDemo();
    t.mock.timers.reset();
  }
});
