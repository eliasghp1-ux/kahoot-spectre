// Replay persistence contract: block keys learned from reveals or the ghost-answer feed
// survive a process restart in the durable replay store, so a private/unlisted quiz whose
// public API refuses (403) is answerable again — including under a fresh shuffled session.
//
// Only observable behavior is asserted: wire packets, store state and replay.json contents.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { seedForBlock, slotForCanonical, resolveChoiceMap } from "../server/kahoot/shuffle.js";
import { createReplayStore } from "../server/kahoot/persist.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const PLAYER_CHANNEL = "/service/player";
const QUIZ_UUID = "5a1d8c3e-2b47-4f6a-9c0d-8e1f2a3b4c5d";
const QUIZ_TITLE = "Private Replay Quiz";
const GAME_API_ID = "0f8e7d6c-5b4a-4938-8271-6a5b4c3d2e1f";

const RESERVE_AT = 1797600000004;
const NEW_RESERVE_AT = RESERVE_AT + 5000;
const CANONICAL = 0;
const CANONICAL_LABELS = ["Sydney", "Canberra", "Perth", "Melbourne"];
const LIVE_PROMPT = "Capital of Australia?";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error("timed out waiting for condition");
}

function sendWire(mock, id, content) {
  mock.emit({ id, type: "message", content: JSON.stringify(content) }, PLAYER_CHANNEL);
}

function liveChoices(labels) {
  return labels.map((answer) => ({ answer }));
}

function quizShuffleMap({ blockIndex = 0, choicesCount = 4, reserveAt = RESERVE_AT } = {}) {
  return resolveChoiceMap({
    type: "quiz",
    layout: null,
    randomAnswers: true,
    seed: seedForBlock(reserveAt, blockIndex),
    choicesCount,
  });
}

function createEngine(options = {}) {
  const store = new SpectreStore();
  const engine = new SpectreEngine({
    store,
    config: {},
    fetchQuizImpl: async () => {
      throw new Error("quiz key 403 (private)");
    },
    searchQuizzesImpl: async () => [],
    fetchGameAnswersImpl: async () => [],
    ...options,
  });
  engine.applySettings({ delayMinMs: 0, delayMaxMs: 0 });
  store.patch({
    target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
    modules: { autoAnswer: true, swarm: false, humanizer: true, blindGuess: false, autoRejoin: false },
  });
  return { store, engine };
}

async function joinSessionAt(mock, reserveAt = null) {
  const session = new KahootSession({
    pin: mock.pin,
    name: "spectre-replay",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });
  if (reserveAt === null) {
    await session.join();
    return session;
  }
  const realDateNow = Date.now;
  Date.now = () => reserveAt;
  try {
    await session.join();
  } finally {
    Date.now = realDateNow;
  }
  assert.equal(session.reserveAt, reserveAt);
  return session;
}

async function dispose(engine, mock, session) {
  engine.closingMain = true;
  try {
    engine.shutdown();
  } catch {
    /* already closed */
  }
  try {
    session?.close();
  } catch {
    /* already closed */
  }
  await mock.close();
}

function quizReady({ blockIndex, questionIndex, total, title, choices, timeRemaining = 20000 }) {
  return {
    gameBlockIndex: blockIndex,
    questionIndex,
    totalGameBlockCount: total,
    timeAvailable: 20000,
    timeRemaining,
    numberOfChoices: choices.length,
    type: "quiz",
    title,
    choices: liveChoices(choices),
  };
}

test("private shuffled quiz: canonical reveal is persisted, then replayed from disk under a fresh session seed", { timeout: 25000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spectre-replay-"));
  const mock1 = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine({ replayDir: dir });
  const replay = createReplayStore({ dir });
  let session;
  try {
    session = await joinSessionAt(mock1, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    // START_QUIZ via recovery still randomizes answers; no quiz UUID has been learned yet.
    sendWire(mock1, 17, {
      state: 1,
      data: { gameOptions: { randomAnswers: true }, totalGameBlockCount: 1 },
    });
    const ready = quizReady({
      blockIndex: 0,
      questionIndex: 0,
      total: 1,
      title: LIVE_PROMPT,
      choices: CANONICAL_LABELS,
    });
    sendWire(mock1, 1, ready);
    sendWire(mock1, 2, { ...ready, timeRemaining: 19800 });
    await until(() => store.get().question.status === "active");
    await sleep(120);
    assert.equal(store.get().stats.answersSent, 0, "no key yet: no answer invented");

    // Reveal `correctChoices` are display slots: canonical 0 is on display slot 2 for this seed.
    const rawSlot = slotForCanonical(quizShuffleMap({ blockIndex: 0, reserveAt: RESERVE_AT }), CANONICAL);
    assert.equal(rawSlot, 2);
    sendWire(mock1, 8, {
      hasAnswer: true,
      correctChoices: [rawSlot],
      isCorrect: false,
      totalScore: 0,
      rank: 2,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [CANONICAL], "stored reveal key is canonical");

    // No quiz UUID known yet: the learned block is buffered, nothing written under a guess.
    await sleep(120);
    assert.deepEqual(await replay.load(QUIZ_UUID), {}, "no quizId => no persisted block yet");

    // REVEAL_RANKING names the quiz UUID: buffered reveal flushes and the 403 fetch falls
    // back to the replay store under the real identity.
    sendWire(mock1, 13, { quizId: QUIZ_UUID, quizTitle: QUIZ_TITLE, totalScore: 0, rank: 2 });
    await until(async () => {
      const blocks = await replay.load(QUIZ_UUID);
      return Array.isArray(blocks["0"]?.correct) && blocks["0"].correct[0] === CANONICAL;
    });
    const persisted = (await replay.load(QUIZ_UUID))["0"];
    assert.deepEqual(persisted.correct, [CANONICAL]);
    assert.equal(persisted.ordered, false);
    assert.equal(persisted.questionIndex, 0);
    assert.equal(persisted.source, "reveal");
    assert.equal(store.get().target.quizId, QUIZ_UUID);
  } finally {
    await dispose(engine, mock1, session);
  }

  // Fresh engine, fresh session (different seed base): the persisted canonical key answers.
  const mock2 = await startMockKahoot({ pin: PIN });
  const fresh = createEngine({ replayDir: dir });
  let session2;
  try {
    session2 = await joinSessionAt(mock2, NEW_RESERVE_AT);
    fresh.engine.mainSession = session2;
    fresh.engine.wireMain(session2);

    const oracle = await fresh.engine.loadQuiz(QUIZ_UUID);
    assert.equal(oracle.loaded, true, "replay key marks the oracle loaded");
    assert.equal(oracle.quizId, QUIZ_UUID);
    assert.equal(oracle.source, "learned");

    const expectedSlot = slotForCanonical(
      quizShuffleMap({ blockIndex: 0, choicesCount: 4, reserveAt: NEW_RESERVE_AT }),
      CANONICAL
    );
    assert.equal(expectedSlot, 3, "the new session's seed puts canonical 0 on slot 3");
    assert.notEqual(expectedSlot, CANONICAL);

    sendWire(mock2, 9, {
      quizType: "quiz",
      quizQuestionAnswers: ["quiz"],
      totalGameBlockCount: 1,
      gameOptions: { randomAnswers: true },
    });
    const ready = quizReady({
      blockIndex: 0,
      questionIndex: 0,
      total: 1,
      title: LIVE_PROMPT,
      choices: CANONICAL_LABELS,
    });
    sendWire(mock2, 1, ready);
    sendWire(mock2, 2, { ...ready, timeRemaining: 19800 });

    const packet = await mock2.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: expectedSlot, questionIndex: 0 });
    await until(() => fresh.store.get().stats.answersSent === 1);
    assert.equal(fresh.store.get().question.source, "learned");
    assert.deepEqual(fresh.store.get().question.correct, [CANONICAL]);
    assert.equal(fresh.store.get().main.lastChoice, CANONICAL);

    sendWire(mock2, 8, {
      hasAnswer: true,
      correctChoices: [expectedSlot],
      isCorrect: true,
      totalScore: 1000,
      rank: 1,
      type: "quiz",
    });
    await until(() => fresh.store.get().question.status === "revealed");
    assert.equal(fresh.store.get().main.correctCount, 1);
    assert.equal(fresh.store.get().stats.correct, 1);
  } finally {
    await dispose(fresh.engine, mock2, session2);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ghost-feed key persists under kahootId and a fresh engine answers the block from replay", { timeout: 20000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spectre-replay-"));
  const mock1 = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine({
    replayDir: dir,
    fetchGameAnswersImpl: async () => [
      { kahootId: QUIZ_UUID, blockIndex: 0, choiceIndex: 2, isCorrect: true, nickname: "ghost", type: "quiz" },
    ],
  });
  const replay = createReplayStore({ dir });
  let session;
  try {
    session = await joinSessionAt(mock1);
    engine.mainSession = session;
    engine.wireMain(session);

    // Join mid-question: the recovery packet carries gameApiId; the feed names the quiz
    // UUID and grades choice 2 while the public quiz fetch fails (private quiz).
    sendWire(mock1, 17, {
      gameApiId: GAME_API_ID,
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 1,
        timeAvailable: 20000,
        timeRemaining: 19500,
        numberOfChoices: 4,
        type: "quiz",
      },
    });

    const packet = await mock1.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: 2, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);
    assert.equal(store.get().target.quizId, QUIZ_UUID);

    await until(async () => {
      const blocks = await replay.load(QUIZ_UUID);
      return Array.isArray(blocks["0"]?.correct) && blocks["0"].correct[0] === 2;
    });
    const persisted = (await replay.load(QUIZ_UUID))["0"];
    assert.deepEqual(persisted.correct, [2]);
    assert.equal(persisted.source, "ghost-feed");
  } finally {
    await dispose(engine, mock1, session);
  }

  const mock2 = await startMockKahoot({ pin: PIN });
  const fresh = createEngine({ replayDir: dir });
  let session2;
  try {
    session2 = await joinSessionAt(mock2);
    fresh.engine.mainSession = session2;
    fresh.engine.wireMain(session2);
    const oracle = await fresh.engine.loadQuiz(QUIZ_UUID);
    assert.equal(oracle.loaded, true);
    assert.equal(oracle.source, "learned");

    // Unshuffled game answers the persisted canonical index directly.
    sendWire(mock2, 17, {
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 1,
        timeAvailable: 20000,
        timeRemaining: 19500,
        numberOfChoices: 4,
        type: "quiz",
      },
    });
    const packet = await mock2.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: 2, questionIndex: 0 });
    await until(() => fresh.store.get().stats.answersSent === 1);
    assert.equal(fresh.store.get().question.source, "learned");
    assert.deepEqual(fresh.store.get().question.correct, [2]);
  } finally {
    await dispose(fresh.engine, mock2, session2);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("reveal buffered before the UUID loads immediately when REVEAL_RANKING names it", { timeout: 20000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spectre-replay-"));
  const mock = await startMockKahoot({ pin: PIN });
  const fetchCalls = [];
  const { store, engine } = createEngine({
    replayDir: dir,
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      throw new Error("quiz key 403 (private)");
    },
  });
  const replay = createReplayStore({ dir });
  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 17, {
      state: 1,
      data: { gameOptions: { randomAnswers: true }, totalGameBlockCount: 1 },
    });
    const ready = quizReady({
      blockIndex: 0,
      questionIndex: 0,
      total: 1,
      title: LIVE_PROMPT,
      choices: CANONICAL_LABELS,
    });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 19800 });
    await until(() => store.get().question.status === "active");

    const rawSlot = slotForCanonical(quizShuffleMap({ blockIndex: 0, reserveAt: RESERVE_AT }), CANONICAL);
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [rawSlot],
      isCorrect: false,
      totalScore: 0,
      rank: 2,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [CANONICAL]);

    // Later identity packet flushes the buffered block under the discovered UUID.
    sendWire(mock, 13, { quizId: QUIZ_UUID, quizTitle: QUIZ_TITLE, totalScore: 0, rank: 2 });
    await until(async () => {
      const blocks = await replay.load(QUIZ_UUID);
      return Array.isArray(blocks["0"]?.correct) && blocks["0"].correct[0] === CANONICAL;
    });
    assert.equal(store.get().target.quizId, QUIZ_UUID);
    assert.equal(fetchCalls.includes(QUIZ_UUID), true);

    // Subsequent explicit load still succeeds from the already-hydrated replay entry.
    const oracle = await engine.loadQuiz(QUIZ_UUID);
    assert.equal(oracle.loaded, true);
    assert.equal(oracle.quizId, QUIZ_UUID);
    assert.equal(oracle.source, "learned");
  } finally {
    await dispose(engine, mock, session);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
