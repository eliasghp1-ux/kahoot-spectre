// Regression tests for the Q1 auto-answer failure: the first question of a quiz must be
// answered even when the GET_READY lookup misses, throws, or the key lands late in the block.
import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const QUIZ_UUID = "6227b611-a600-4302-a7d5-f1641e4f6d41";
const OTHER_UUID = "b4c713ae-1111-2222-3333-444455556666";
const QUIZ_TITLE = "Fundamentals Ch. 09 - Facial Massage";
const PLAYER_CHANNEL = "/service/player";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error("until: condition not met within " + timeoutMs + "ms");
}

function sendWire(mock, id, content) {
  mock.emit({ id, type: "message", content: JSON.stringify(content) }, PLAYER_CHANNEL);
}
function liveChoices(labels) {
  return labels.map((answer) => ({ answer }));
}
function makeQuiz({ quizId = QUIZ_UUID, title = QUIZ_TITLE, questions }) {
  return {
    quizId,
    title,
    questionCount: questions.length,
    questions: questions.map((question, index) => ({
      index,
      type: question.type ?? "quiz",
      text: question.text,
      time: 20000,
      choices: question.choices.map((text, choiceIndex) => ({
        index: choiceIndex,
        text,
        correct: choiceIndex === question.correct,
      })),
      correct: [question.correct],
    })),
  };
}

const Q1_TEXT = "What can you add to a facial massage to promote mental relaxation?";
const Q1_CHOICES = ["Essential oils", "Aromatherapy", "Hot stones", "Ice"];
const Q2_TEXT = "What type of movements are used in petrissage?";
const Q2_CHOICES = ["Kneading", "Tapping", "Stroking", "Vibration"];

const TARGET = makeQuiz({
  questions: [
    { text: Q1_TEXT, choices: Q1_CHOICES, correct: 1 },
    { text: Q2_TEXT, choices: Q2_CHOICES, correct: 0 },
  ],
});
const OTHER = makeQuiz({
  quizId: OTHER_UUID,
  title: "Something unrelated",
  questions: [
    { text: "Other q1", choices: ["a", "b", "c", "d"], correct: 2 },
    { text: "Other q2", choices: ["e", "f", "g", "h"], correct: 1 },
  ],
});

function createEngine(options = {}) {
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {}, ...options });
  engine.applySettings({ delayMinMs: 0, delayMaxMs: 0 });
  store.patch({
    target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
    modules: { autoAnswer: true, swarm: false, humanizer: true, blindGuess: false, autoRejoin: false },
  });
  return { store, engine };
}

async function joinSession(mock) {
  const session = new KahootSession({
    pin: mock.pin,
    name: "spectre-wire",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });
  await session.join();
  return session;
}

async function runVariant({ ready, firstBlock, searchImpl, fetchImpl, startContent, preload }) {
  const mock = await startMockKahoot({ pin: PIN });
  const searchCalls = [];
  const fetchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      if (fetchImpl) return fetchImpl(uuid, fetchCalls.length);
      return uuid === QUIZ_UUID ? TARGET : OTHER;
    },
    searchQuizzesImpl: async (query, opts) => {
      searchCalls.push(query);
      if (searchImpl) return searchImpl(query, searchCalls.length);
      return [
        { uuid: OTHER_UUID, title: OTHER.title },
        { uuid: QUIZ_UUID, title: QUIZ_TITLE },
      ];
    },
  });
  let session;
  let answer = null;
  try {
    if (preload) preload(engine, store);
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 9, {
      totalGameBlockCount: 2,
      firstGameBlockData: firstBlock ?? { type: "quiz", choices: liveChoices(Q1_CHOICES) },
    });
    await sleep(20);
    sendWire(mock, 1, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 4,
      type: "quiz",
      ...(ready ?? {}),
    });
    await sleep(60);
    sendWire(mock, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 19800,
      numberOfChoices: 4,
      type: "quiz",
      title: Q1_TEXT,
      choices: liveChoices(Q1_CHOICES),
      ...(startContent ?? {}),
    });
    try {
      const pkt = await mock.waitForPacket((p) => p?.id === 45, 2500);
      answer = JSON.parse(pkt.content);
    } catch {
      answer = null;
    }
    await until(() => store.get().stats.answersSent >= 1, 1000).catch(() => {});
    return { answer, searchCalls, fetchCalls, store, engine, mock, session };
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
}

test("ready-phase search returning empty is retried at START_QUESTION and answers Q1", { timeout: 20000 }, async () => {
  const r = await runVariant({
    ready: { title: Q1_TEXT },
    searchImpl: (q, n) => (n === 1 ? [] : [{ uuid: QUIZ_UUID, title: QUIZ_TITLE }]),
  });
  assert.deepEqual(r.answer, { type: "quiz", choice: 1, questionIndex: 0 });
  assert.equal(r.searchCalls.length, 2, "one ready-phase lookup plus one active-phase retry");
  assert.ok(r.fetchCalls.includes(QUIZ_UUID));
  assert.equal(r.store.get().stats.answersSent, 1);
  assert.deepEqual(r.store.get().question.correct, [1]);
  assert.equal(r.store.get().question.source, "index");
});

test("ready-phase search throwing is retried at START_QUESTION and answers Q1", { timeout: 20000 }, async () => {
  const r = await runVariant({
    ready: { title: Q1_TEXT },
    searchImpl: (q, n) => {
      if (n === 1) throw new Error("rate limited");
      return [{ uuid: QUIZ_UUID, title: QUIZ_TITLE }];
    },
  });
  assert.deepEqual(r.answer, { type: "quiz", choice: 1, questionIndex: 0 });
  assert.equal(r.searchCalls.length, 2);
  assert.equal(r.store.get().stats.answersSent, 1);
});

test("START_QUESTION with timeRemaining 0 falls back to timeAvailable so a slow lookup still answers", { timeout: 20000 }, async () => {
  const r = await runVariant({
    startContent: { timeRemaining: 0 },
    searchImpl: async () => {
      await sleep(1200);
      return [{ uuid: QUIZ_UUID, title: QUIZ_TITLE }];
    },
  });
  assert.deepEqual(r.answer, { type: "quiz", choice: 1, questionIndex: 0 });
  const question = r.store.get().question;
  assert.equal(question.timeAvailable, 20000);
  assert.ok(question.endsAt - question.startedAt >= 15000, "deadline used timeAvailable, not the 1s clamp");
});

test("a quiz adopted during GET_READY answers as soon as START_QUESTION arrives", { timeout: 20000 }, async () => {
  const r = await runVariant({
    ready: { title: Q1_TEXT, choices: liveChoices(Q1_CHOICES) },
  });
  assert.deepEqual(r.answer, { type: "quiz", choice: 1, questionIndex: 0 });
  assert.equal(r.searchCalls.length, 1, "the ready-phase search hit and was adopted before the block opened");
  assert.equal(r.store.get().stats.answersSent, 1);
});

test("discoverQuizForLive with an already-adopted quiz still answers the active block", { timeout: 20000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const searchCalls = [];
  const { store, engine } = createEngine({
    searchQuizzesImpl: async (query) => {
      searchCalls.push(query);
      return [];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);
    engine.adoptQuiz(TARGET);
    store.patch({
      target: { ...store.get().target, status: "live" },
      question: {
        blockIndex: 0,
        questionIndex: 0,
        number: 1,
        total: 2,
        text: Q1_TEXT,
        choices: Q1_CHOICES.map((text, index) => ({ index, text })),
        correct: [],
        startedAt: Date.now(),
        endsAt: Date.now() + 20000,
        timeAvailable: 20000,
        status: "active",
        source: "none",
      },
    });
    const live = { blockIndex: 0, questionIndex: 0, type: "quiz", title: Q1_TEXT, choices: liveChoices(Q1_CHOICES) };
    const found = await engine.discoverQuizForLive(live, { phase: "active" });
    assert.equal(found?.quizId, QUIZ_UUID);
    const pkt = await mock.waitForPacket((p) => p?.id === 45, 2500);
    assert.deepEqual(JSON.parse(pkt.content), { type: "quiz", choice: 1, questionIndex: 0 });
    assert.equal(searchCalls.length, 0, "no library search when a quiz is already adopted");
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("resetQuizState clears the search ledger so a second game is not blocked", { timeout: 20000 }, async () => {
  const searchCalls = [];
  const { engine } = createEngine({
    searchQuizzesImpl: async (query) => {
      searchCalls.push(query);
      return [];
    },
  });
  try {
    const live = { blockIndex: 0, questionIndex: 0, type: "quiz", title: Q1_TEXT, choices: liveChoices(Q1_CHOICES) };
    await engine.discoverQuizForLive(live, { phase: "ready" });
    await engine.discoverQuizForLive(live, { phase: "active" });
    assert.equal(searchCalls.length, 2);
    await engine.discoverQuizForLive(live, { phase: "active" });
    assert.equal(searchCalls.length, 2, "settled active-phase lookup does not repeat");
    assert.ok(engine.searchedTitles.size > 0);
    engine.resetQuizState();
    assert.equal(engine.searchedTitles.size, 0);
    await engine.discoverQuizForLive(live, { phase: "ready" });
    assert.equal(searchCalls.length, 3, "a fresh game searches the same title again");
  } finally {
    engine.closingMain = true;
    engine.shutdown();
  }
});

test("adoptQuizById success during an active block answers the open block", { timeout: 20000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const searchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      await sleep(50);
      assert.equal(uuid, QUIZ_UUID);
      return TARGET;
    },
    searchQuizzesImpl: async (query) => {
      searchCalls.push(query);
      return [];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);
    sendWire(mock, 9, {
      totalGameBlockCount: 2,
      firstGameBlockData: { type: "quiz", choices: liveChoices(Q1_CHOICES) },
    });
    await sleep(20);
    sendWire(mock, 1, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 4,
      type: "quiz",
      title: Q1_TEXT,
    });
    await sleep(60);
    // START_QUESTION names the quiz UUID; the public fetch resolves after the block is live.
    sendWire(mock, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 19800,
      numberOfChoices: 4,
      type: "quiz",
      title: Q1_TEXT,
      choices: liveChoices(Q1_CHOICES),
      quizId: QUIZ_UUID,
      quizTitle: QUIZ_TITLE,
    });
    const pkt = await mock.waitForPacket((p) => p?.id === 45, 2500);
    assert.deepEqual(JSON.parse(pkt.content), { type: "quiz", choice: 1, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);
    assert.ok(searchCalls.length <= 2, "search could not answer this block; the late quiz fetch did");
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("late key with under 250ms left still answers, and a key after time runs out is dropped", { timeout: 20000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine({});
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);
    engine.adoptQuiz(TARGET);
    const base = {
      blockIndex: 0,
      questionIndex: 0,
      number: 1,
      total: 2,
      text: Q1_TEXT,
      choices: Q1_CHOICES.map((text, index) => ({ index, text })),
      correct: [],
      timeAvailable: 20000,
      status: "active",
      source: "none",
    };
    // Time already ran out: nothing is sent and no timer is armed.
    store.patch({
      target: { ...store.get().target, status: "live" },
      question: { ...base, startedAt: Date.now() - 20000, endsAt: Date.now() - 10 },
    });
    engine.maybeAnswerMainFromQuiz();
    assert.equal(engine.answerTimers.has("main"), false);
    await sleep(120);
    assert.equal(mock.packets.some((record) => record.data?.id === 45), false);

    // 180ms left: the humanizer delay is compressed to fit and the answer still goes out.
    store.patch({ question: { ...base, startedAt: Date.now() - 19820, endsAt: Date.now() + 180 } });
    engine.maybeAnswerMainFromQuiz();
    const pkt = await mock.waitForPacket((p) => p?.id === 45, 1500);
    assert.deepEqual(JSON.parse(pkt.content), { type: "quiz", choice: 1, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("identical-fingerprint lookups do not re-search once the active-phase attempt settles", { timeout: 20000 }, async () => {
  const searchCalls = [];
  const { engine } = createEngine({
    searchQuizzesImpl: async (query) => {
      searchCalls.push(query);
      return [];
    },
  });
  try {
    const live = { blockIndex: 0, questionIndex: 0, type: "quiz", title: Q1_TEXT, choices: liveChoices(Q1_CHOICES) };
    await engine.discoverQuizForLive(live, { phase: "ready" });
    assert.equal(searchCalls.length, 1);
    await engine.discoverQuizForLive(live, { phase: "active" });
    assert.equal(searchCalls.length, 2, "one active-phase retry after the ready-phase miss");
    await engine.discoverQuizForLive(live, { phase: "active" });
    await engine.discoverQuizForLive(live, { phase: "ready" });
    await engine.discoverQuizForLive(live, { phase: "active" });
    assert.equal(searchCalls.length, 2, "settled lookups are final");
  } finally {
    engine.closingMain = true;
    engine.shutdown();
  }
});
