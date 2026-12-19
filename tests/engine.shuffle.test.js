// Engine shuffle contract tests: Kahoot randomized answer order (`gameOptions.randomAnswers`)
// against the live player wire. Quiz `correct` indices are canonical; the submitted id-45
// `choice` and wire REVEAL_ANSWER / questionEnd `correctChoices` are DISPLAY SLOTS. Expected
// slots are computed from server/kahoot/shuffle.js with a pinned session reserveAt
// (seed = reserveAt + blockIndex, offset 0).
//
// Only observable behavior is asserted (wire packets, store state, bot answer calls), never
// private engine fields, so the tests stay valid across engine internals.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import {
  LAYOUT_TRUE_FALSE,
  resolveChoiceMap,
  seedForBlock,
  slotForCanonical,
} from "../server/kahoot/shuffle.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const PLAYER_CHANNEL = "/service/player";
const QUIZ_UUID = "2c1f9a70-5b6d-4e8f-9a11-3d5c7e9b2f04";
const QUIZ_TITLE = "Shuffle Contract Quiz";

// Pinned reserve timestamp, found by searching seeds from 1797600000000 upward. At block 0
// with choicesCount 4:
//   resolveChoiceMap({ type: "quiz", randomAnswers: true, seed: seedForBlock(RESERVE_AT, 0), choicesCount: 4 })
//     -> { "0": 3, "1": 1, "2": 0, "3": 2 }   (canonical 0 -> display slot 2)
// At choicesCount 2 (true/false counterfactual) canonical 0 would land on display slot 1.
const RESERVE_AT = 1797600000004;
// Seed base the "server" used in the mismatch test: 37 ms off the engine's captured reserveAt.
const SERVER_RESERVE_AT = RESERVE_AT + 37;

const CANONICAL_LABELS = ["Sydney", "Canberra", "Perth", "Melbourne"];
const LIVE_PROMPT = "Capital of Australia?";
const PLANET_LABELS = ["Jupiter", "Mars", "Venus", "Mercury"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error("timed out waiting for condition");
}

/** One live `/service/player` frame: numeric id, type "message", JSON-string content. */
function sendWire(mock, id, content) {
  mock.emit({ id, type: "message", content: JSON.stringify(content) }, PLAYER_CHANNEL);
}

/** Live `/service/player` choices carry only text on this protocol version. */
function liveChoices(labels) {
  return labels.map((answer) => ({ answer }));
}

/** Parsed id-45 answer packets captured by the mock server, in publish order. */
function answerPayloads(mock) {
  return mock.packets
    .map((record) => record.data)
    .filter((packet) => packet?.id === 45)
    .map((packet) => JSON.parse(packet.content));
}

/** Expected choice map for one block, computed with the server/kahoot/shuffle.js contract. */
function shuffleMapFor({
  blockIndex,
  choicesCount,
  reserveAt = RESERVE_AT,
  type = "quiz",
  layout = null,
  randomAnswers = true,
}) {
  return resolveChoiceMap({
    type,
    layout,
    randomAnswers,
    seed: seedForBlock(reserveAt, blockIndex),
    choicesCount,
  });
}

/** Normalized quiz fixture matching server/kahoot/oracle.js normalizeQuiz output. */
function makeQuiz({ questions, quizId = QUIZ_UUID, title = QUIZ_TITLE }) {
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
        correct: question.correct.includes(choiceIndex),
      })),
      correct: question.correct.slice(),
    })),
  };
}

function createEngine(options = {}) {
  const store = new SpectreStore();
  const engine = new SpectreEngine({
    store,
    config: {},
    fetchQuizImpl: async () => {
      throw new Error("unexpected quiz fetch in engine.shuffle test");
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

/**
 * Join a real KahootSession against the mock while pinning Date.now() for the reserve round-trip
 * only. reserveSession stamps `reservedAt` from now() into `?t` and returns it, so the session's
 * public `reserveAt` becomes the pinned seed base with no engine internals involved.
 */
async function joinSessionAt(mock, reserveAt) {
  const session = new KahootSession({
    pin: mock.pin,
    name: "spectre-shuffle",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });
  const realDateNow = Date.now;
  Date.now = () => reserveAt;
  try {
    const joined = await session.join();
    assert.equal(joined.reserveAt, reserveAt);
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

function quizReady({ blockIndex, questionIndex, total, title, choices, timeRemaining = 20000, extra = {} }) {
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
    ...extra,
  };
}

test("shuffled single-choice quiz submits the display slot and decodes the reveal back to canonical", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const quiz = makeQuiz({
    questions: [{ text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [0] }],
  });
  engine.adoptQuiz(quiz);
  const map = shuffleMapFor({ blockIndex: 0, choicesCount: 4 });
  const expectedSlot = slotForCanonical(map, 0);
  assert.equal(expectedSlot, 2, "pinned RESERVE_AT: canonical 0 lands on display slot 2");
  assert.notEqual(expectedSlot, 0);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    // START_QUIZ via recovery id-17 state 1: session.js fans `data` out as gameStart.
    sendWire(mock, 17, {
      state: 1,
      data: { gameOptions: { randomAnswers: true }, totalGameBlockCount: 1 },
    });

    const ready = quizReady({ blockIndex: 0, questionIndex: 0, total: 1, title: LIVE_PROMPT, choices: CANONICAL_LABELS });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 19800 });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    const submitted = JSON.parse(packet.content);
    assert.deepEqual(submitted, { type: "quiz", choice: expectedSlot, questionIndex: 0 });
    assert.notEqual(submitted.choice, 0, "canonical 0 must not be submitted raw in a shuffled game");
    await until(() => store.get().stats.answersSent === 1);

    // Reveal `correctChoices` are display slots: canonical 0 is shown at display slot 2 here.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [expectedSlot],
      isCorrect: true,
      totalScore: 1000,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");

    const after = store.get();
    assert.deepEqual(after.question.correct, [0], "stored key is the decoded canonical index");
    assert.equal(after.main.correctCount, 1);
    assert.equal(after.main.wrongCount, 0);
    assert.equal(after.main.lastCorrect, true);
    assert.equal(after.stats.correct, 1);
    assert.equal(after.stats.wrong, 0);
    assert.equal(after.stats.answersSent, 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

// The engine seeds each block from the session's reserveAt plus a per-session offset it
// calibrates from mismatched reveals (brute-force sweep, locking only when exactly one offset
// explains every observation — never a guess). Here the "real game server" seeded the shuffle
// with SERVER_RESERVE_AT — 37 ms off the engine's reserveAt — so the engine's first predictions
// are wrong and each mismatching reveal becomes a calibration observation. The early sweeps
// stay ambiguous; enough observations pin the server's offset uniquely, after which the
// engine's submissions follow the re-seeded map. The loop feeds 24 blocks and asserts the lock
// landed at some discriminating block with later blocks following the calibrated map; with the
// engine's current ±2000 ms sweep window the lock lands on block 10, so the slack absorbs a
// window-width change without pinning the internal constant.
test("seed mismatch never poisons the learned key, never locks a guessed offset, and calibrates once observations pin it", { timeout: 60000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const BLOCK_COUNT = 24;
  const TITLES = Array.from({ length: BLOCK_COUNT }, (_, index) => `Question ${index + 1}`);
  const quiz = makeQuiz({
    questions: TITLES.map((text) => ({ text, choices: CANONICAL_LABELS, correct: [0] })),
  });
  engine.adoptQuiz(quiz);
  const canonical = 0;
  const uncalibratedSlot = (blockIndex) =>
    slotForCanonical(shuffleMapFor({ blockIndex, choicesCount: 4 }), canonical);
  const serverSlot = (blockIndex) =>
    slotForCanonical(shuffleMapFor({ blockIndex, choicesCount: 4, reserveAt: SERVER_RESERVE_AT }), canonical);

  // Premises: the two seeds disagree on the first and last blocks; a single observation cannot
  // pin the offset (many offsets in a sweep window reproduce one reveal slot).
  assert.notEqual(uncalibratedSlot(0), serverSlot(0), "seeds disagree on block 0");
  assert.notEqual(
    uncalibratedSlot(BLOCK_COUNT - 1),
    serverSlot(BLOCK_COUNT - 1),
    "the last block separates the uncalibrated and server maps"
  );
  let singleObservationFits = 0;
  for (let offset = -2000; offset <= 2000; offset += 1) {
    if (offset === 0) continue;
    if (slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4, reserveAt: RESERVE_AT + offset }), canonical) === serverSlot(0)) {
      singleObservationFits += 1;
    }
  }
  assert.ok(singleObservationFits > 1, "one observation is ambiguous, so no early lock is justified");

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 9, {
      quizType: "quiz",
      quizQuestionAnswers: TITLES.map(() => "quiz"),
      totalGameBlockCount: BLOCK_COUNT,
      gameOptions: { randomAnswers: true },
    });

    const submittedChoices = [];
    let answersSeen = 0;
    let firstCalibratedBlock = null;
    for (let blockIndex = 0; blockIndex < BLOCK_COUNT; blockIndex += 1) {
      const ready = quizReady({
        blockIndex,
        questionIndex: blockIndex,
        total: BLOCK_COUNT,
        title: TITLES[blockIndex],
        choices: CANONICAL_LABELS,
      });
      sendWire(mock, 1, ready);
      sendWire(mock, 2, { ...ready, timeRemaining: 19500 - blockIndex * 50 });

      answersSeen += 1;
      await until(
        () => answerPayloads(mock).length === answersSeen && store.get().stats.answersSent === answersSeen
      );
      const submitted = answerPayloads(mock).at(-1);
      submittedChoices.push(submitted.choice);
      if (submitted.choice === serverSlot(blockIndex) && serverSlot(blockIndex) !== uncalibratedSlot(blockIndex)) {
        if (firstCalibratedBlock === null) firstCalibratedBlock = blockIndex;
      }

      // REVEAL_ANSWER comes from the real game's seed (SERVER_RESERVE_AT), not the engine's pin.
      sendWire(mock, 8, {
        hasAnswer: true,
        correctChoices: [serverSlot(blockIndex)],
        isCorrect: submitted.choice === serverSlot(blockIndex),
        totalScore: 0,
        rank: 4,
        type: "quiz",
      });
      await until(() => store.get().question.status === "revealed");

      // Whatever the sweep state, the mismatched reveal never poisons the key: the reveal is
      // either decoded through a calibrated map or the known canonical key is trusted, so the
      // stored and learned key stay the quiz's canonical answer.
      assert.deepEqual(
        store.get().question.correct,
        [canonical],
        `block ${blockIndex}: canonical key survives a mismatched reveal`
      );
      const learned = engine.keyMap.resolve({ blockIndex, questionIndex: blockIndex, numberOfChoices: 4 });
      assert.deepEqual(learned.correct, [canonical], `block ${blockIndex}: learned key stays canonical`);
    }

    // Never a guessed offset: every submission is either the uncalibrated reserveAt map (before
    // the sweep pins the offset) or the server's true map (after). A lock on any wrong offset
    // that merely fits the early observations would submit a slot matching neither.
    for (let blockIndex = 0; blockIndex < BLOCK_COUNT; blockIndex += 1) {
      const choice = submittedChoices[blockIndex];
      const before = uncalibratedSlot(blockIndex);
      const after = serverSlot(blockIndex);
      assert.ok(
        choice === before || choice === after,
        `block ${blockIndex}: submitted slot ${choice} matches neither the uncalibrated map (${before}) nor the server map (${after})`
      );
      if (firstCalibratedBlock !== null) {
        if (blockIndex < firstCalibratedBlock) {
          // Equal to the uncalibrated slot; where both maps agree this is also the calibrated slot.
          assert.equal(choice, before, `block ${blockIndex}: no calibrated-map slot before the first calibrated submission`);
        } else if (blockIndex > firstCalibratedBlock) {
          assert.equal(choice, after, `block ${blockIndex}: calibrated map applied after the lock`);
        }
      }
    }

    // The sweep must actually lock within the run: a discriminating block submits the server's
    // slot even though the uncalibrated seed would have submitted a different one.
    assert.notEqual(firstCalibratedBlock, null, "offset sweep pins the server seed within 24 blocks");
    assert.ok(firstCalibratedBlock < BLOCK_COUNT - 1, "a post-calibration block exercises the re-seeded map");
    assert.equal(submittedChoices[BLOCK_COUNT - 1], serverSlot(BLOCK_COUNT - 1));
  } finally {
    await dispose(engine, mock, session);
  }
});

test("unshuffled game with randomAnswers false keeps canonical submission unchanged", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const quiz = makeQuiz({
    questions: [{ text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [0] }],
  });
  engine.adoptQuiz(quiz);
  // Sanity: this pinned seed would shuffle canonical 0 onto display slot 2 if randomAnswers were on.
  assert.equal(slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4 }), 0), 2);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 9, {
      quizType: "quiz",
      quizQuestionAnswers: ["quiz"],
      totalGameBlockCount: 1,
      gameOptions: { randomAnswers: false },
    });

    const ready = quizReady({ blockIndex: 0, questionIndex: 0, total: 1, title: LIVE_PROMPT, choices: CANONICAL_LABELS });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 19700 });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: 0, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);

    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [0],
      isCorrect: true,
      totalScore: 1000,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");

    const after = store.get();
    assert.deepEqual(after.question.correct, [0]);
    assert.equal(after.main.correctCount, 1);
    assert.equal(after.stats.correct, 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

test("true/false layout quiz never shuffles even with randomAnswers true", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const tfChoices = ["True", "False"];
  const quiz = makeQuiz({
    questions: [{ text: "The sky is blue.", choices: tfChoices, correct: [0] }],
  });
  engine.adoptQuiz(quiz);
  const tfMap = shuffleMapFor({ blockIndex: 0, choicesCount: 2, layout: LAYOUT_TRUE_FALSE });
  assert.equal(slotForCanonical(tfMap, 0), 0, "TRUE_FALSE gate resolves to the identity map");
  // Counterfactual: without the layout gate this pinned seed would put canonical 0 on slot 1.
  assert.equal(slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 2, layout: null }), 0), 1);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 9, {
      quizType: "quiz",
      quizQuestionAnswers: ["quiz"],
      totalGameBlockCount: 1,
      gameOptions: { randomAnswers: true },
    });

    const ready = quizReady({
      blockIndex: 0,
      questionIndex: 0,
      total: 1,
      title: "The sky is blue.",
      choices: tfChoices,
      extra: { layout: LAYOUT_TRUE_FALSE },
    });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 19700 });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: 0, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);

    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [0],
      isCorrect: true,
      totalScore: 1000,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");

    const after = store.get();
    assert.deepEqual(after.question.correct, [0]);
    assert.equal(after.stats.correct, 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

test("extensive-mode quiz maps the canonical key by choice text to the live display index without double shuffling", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  // Quiz canonical order: Canberra is canonical index 1. Extensive START_QUESTION delivers the
  // choices already in display order, so the live text index of Canberra is 2.
  const displayOrder = ["Melbourne", "Perth", "Canberra", "Sydney"];
  const quiz = makeQuiz({
    questions: [{ text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [1] }],
  });
  engine.adoptQuiz(quiz);
  const liveTextIndex = displayOrder.indexOf("Canberra");
  const doubleShuffleSlot = slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4 }), 1);
  assert.equal(liveTextIndex, 2);
  assert.equal(doubleShuffleSlot, 1, "a shuffle overlay would collapse the live text index onto slot 1");
  assert.notEqual(liveTextIndex, 1, "the canonical quiz index would also answer wrong");

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 9, {
      quizType: "quiz",
      quizQuestionAnswers: ["quiz"],
      totalGameBlockCount: 1,
      extensiveMode: true,
      gameOptions: { randomAnswers: true },
    });

    // Extensive mode: GET_READY carries questionIndex only; START_QUESTION carries the title and
    // choices in display order with no gameBlockIndex.
    sendWire(mock, 1, {
      questionIndex: 0,
      totalGameBlockCount: 1,
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 4,
      type: "quiz",
      extensiveMode: true,
    });
    sendWire(mock, 2, {
      questionIndex: 0,
      totalGameBlockCount: 1,
      timeAvailable: 20000,
      timeRemaining: 19000,
      numberOfChoices: 4,
      type: "quiz",
      extensiveMode: true,
      title: LIVE_PROMPT,
      choices: liveChoices(displayOrder),
    });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(
      JSON.parse(packet.content),
      { type: "quiz", choice: liveTextIndex, questionIndex: 0 },
      "extensive mode submits the live display index of the correct choice text, not a shuffled slot"
    );
    await until(() => store.get().stats.answersSent === 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

test("key-mode bots inside a shuffled game submit the shuffled display slot, not the canonical index", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const quiz = makeQuiz({
    questions: [{ text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [0] }],
  });
  engine.adoptQuiz(quiz);
  const expectedSlot = slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4 }), 0);
  assert.equal(expectedSlot, 2);

  const botEvents = new EventEmitter();
  const botAnswers = [];
  botEvents.connected = true;
  botEvents.reserveAt = RESERVE_AT;
  botEvents.answer = async (choice, blockIndex) => {
    botAnswers.push({ choice, blockIndex });
  };
  const botRecord = {
    id: "bot-shuffle-1",
    name: "bot-shuffle-1",
    status: "lobby",
    session: botEvents,
    mode: "key",
    accuracy: 100,
    delayMinMs: 0,
    delayMaxMs: 0,
    index: 0,
    reserveAt: RESERVE_AT,
  };

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);
    engine.attachBot(botRecord);

    sendWire(mock, 9, {
      quizType: "quiz",
      quizQuestionAnswers: ["quiz"],
      totalGameBlockCount: 1,
      gameOptions: { randomAnswers: true },
    });
    botEvents.emit("gameStart", {
      totalGameBlockCount: 1,
      gameOptions: { randomAnswers: true },
    });
    await until(() => store.get().target.status === "live");

    const ready = quizReady({ blockIndex: 0, questionIndex: 0, total: 1, title: LIVE_PROMPT, choices: CANONICAL_LABELS });
    sendWire(mock, 1, ready);
    botEvents.emit("questionReady", ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 19700 });
    botEvents.emit("questionStart", { ...ready, timeRemaining: 19700 });

    await until(() => botAnswers.length === 1);
    assert.deepEqual(botAnswers[0], { choice: expectedSlot, blockIndex: 0 });
    assert.notEqual(botAnswers[0].choice, 0, "a key-mode bot must not submit the canonical index raw");
  } finally {
    await dispose(engine, mock, session);
  }
});

test("recovery state 3 after state 1 randomAnswers still submits the shuffled display slot", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const quiz = makeQuiz({
    questions: [
      { text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [2] },
      { text: "Which planet is largest?", choices: PLANET_LABELS, correct: [0] },
    ],
  });
  engine.adoptQuiz(quiz);
  const blockIndex = 1;
  const canonical = 0;
  const map = shuffleMapFor({ blockIndex, choicesCount: 4 });
  const expectedSlot = slotForCanonical(map, canonical);
  assert.equal(expectedSlot, 2, "block 1 with pinned seed: canonical 0 lands on display slot 2");
  assert.notEqual(expectedSlot, canonical);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    // Earlier recovery snapshot: QUIZ_STARTED (state 1) carries gameOptions.randomAnswers=true.
    sendWire(mock, 17, {
      state: 1,
      data: { gameOptions: { randomAnswers: true }, totalGameBlockCount: 2, gameBlockIndex: 0 },
    });
    await until(() => store.get().target.status === "live");

    // Later snapshot: QUESTION_STARTED (state 3) carries no gameOptions, only the block payload.
    sendWire(mock, 17, {
      state: 3,
      data: {
        gameBlockIndex: blockIndex,
        questionIndex: blockIndex,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 15000,
        numberOfChoices: 4,
        type: "quiz",
        title: "Which planet is largest?",
        choices: liveChoices(PLANET_LABELS),
      },
    });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    const submitted = JSON.parse(packet.content);
    assert.deepEqual(submitted, { type: "quiz", choice: expectedSlot, questionIndex: blockIndex });
    assert.notEqual(submitted.choice, canonical);
    await until(() => store.get().stats.answersSent === 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

test("mid-game join with no gameOptions infers randomAnswers=true from the reveal and answers the next block at its display slot", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const Q1_TEXT = "Which planet is largest?";
  const quiz = makeQuiz({
    questions: [
      { text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [0] },
      { text: Q1_TEXT, choices: PLANET_LABELS, correct: [2] },
    ],
  });
  engine.adoptQuiz(quiz);
  const block0Canonical = 0;
  const block1Canonical = 2;
  const slot0 = slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4 }), block0Canonical);
  const slot1 = slotForCanonical(shuffleMapFor({ blockIndex: 1, choicesCount: 4 }), block1Canonical);
  assert.equal(slot0, 2, "pinned seed: block 0 canonical 0 lands on display slot 2");
  assert.notEqual(slot0, block0Canonical);
  assert.notEqual(slot1, block1Canonical, "pinned seed: block 1 canonical 2 lands off its display slot");

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    // Mid-game join: first packet is recovery state 3 (QUESTION_STARTED), no state 1 / id 9
    // START_QUIZ ever arrives, so gameOptions.randomAnswers is never on the wire.
    sendWire(mock, 17, {
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 16000,
        numberOfChoices: 4,
        type: "quiz",
        title: LIVE_PROMPT,
        choices: liveChoices(CANONICAL_LABELS),
      },
    });
    const firstPacket = await mock.waitForPacket((p) => p?.id === 45, 4000);
    const firstSubmitted = JSON.parse(firstPacket.content);
    assert.equal(
      firstSubmitted.choice,
      block0Canonical,
      "before any reveal the unknown mode assumes identity and submits the canonical index"
    );
    await until(() => store.get().stats.answersSent === 1);

    // Reveal correctChoices are display slots: canonical 0 is shown at slot 2 here. The mismatch
    // against the identity map must infer randomAnswers=true and decode back to canonical 0.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [slot0],
      isCorrect: false,
      totalScore: 0,
      rank: 4,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [block0Canonical], "reveal decoded to canonical");
    assert.deepEqual(
      engine.keyMap.resolve({ blockIndex: 0, questionIndex: 0, numberOfChoices: 4 }).correct,
      [block0Canonical],
      "learned key is canonical, never the raw display slot"
    );
    assert.ok(
      store.get().log.some((entry) => /Shuffle inferred/.test(entry.msg ?? "")),
      "the inferred shuffle mode is logged"
    );

    // Next block must now submit the shuffled display slot computed from the session seed.
    const ready = quizReady({
      blockIndex: 1,
      questionIndex: 1,
      total: 2,
      title: Q1_TEXT,
      choices: PLANET_LABELS,
    });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 15000 });
    await until(() => answerPayloads(mock).length === 2);
    const secondSubmitted = answerPayloads(mock).at(-1);
    assert.deepEqual(secondSubmitted, {
      type: "quiz",
      choice: slot1,
      questionIndex: 1,
    });
    assert.notEqual(secondSubmitted.choice, block1Canonical, "second block uses the inferred shuffle map");

    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [slot1],
      isCorrect: true,
      totalScore: 900,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [block1Canonical], "second reveal decodes to canonical");
    assert.equal(store.get().stats.correct, 1);
    assert.equal(store.get().stats.wrong, 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

test("mid-game join seed offset sweep locks randomAnswers=true only once observations pin the server's reserve offset", { timeout: 60000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const BLOCK_COUNT = 24;
  const TITLES = Array.from({ length: BLOCK_COUNT }, (_, index) => `Question ${index + 1}`);
  const quiz = makeQuiz({
    questions: TITLES.map((text) => ({ text, choices: CANONICAL_LABELS, correct: [0] })),
  });
  engine.adoptQuiz(quiz);
  const canonical = 0;
  const serverSlot = (blockIndex) =>
    slotForCanonical(shuffleMapFor({ blockIndex, choicesCount: 4, reserveAt: SERVER_RESERVE_AT }), canonical);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    let adoptedAt = null;
    for (let blockIndex = 0; blockIndex < BLOCK_COUNT; blockIndex += 1) {
      const ready = quizReady({
        blockIndex,
        questionIndex: blockIndex,
        total: BLOCK_COUNT,
        title: TITLES[blockIndex],
        choices: CANONICAL_LABELS,
      });
      // Mid-game recovery state 3 for every block; gameOptions never arrives.
      sendWire(mock, 17, {
        state: 3,
        data: { ...ready, timeAvailable: 20000, timeRemaining: 17000 },
      });
      await until(() => answerPayloads(mock).length === blockIndex + 1);
      const submitted = answerPayloads(mock).at(-1).choice;
      const real = serverSlot(blockIndex);
      if (adoptedAt === null) {
        assert.equal(submitted, canonical, `block ${blockIndex}: pre-inference identity submits canonical 0`);
        if (real !== canonical) {
          // After this reveal's observation helps pin the offset, adoption happens inside it.
        }
      } else {
        assert.equal(submitted, real, `block ${blockIndex}: post-inference map submits the server slot`);
      }

      sendWire(mock, 8, {
        hasAnswer: true,
        correctChoices: [real],
        isCorrect: submitted === real,
        totalScore: 0,
        rank: 4,
        type: "quiz",
      });
      await until(() => store.get().question.status === "revealed");
      assert.deepEqual(
        store.get().question.correct,
        [canonical],
        `block ${blockIndex}: mismatched reveal never poisons the canonical key`
      );
      if (adoptedAt === null && store.get().log.some((entry) => /Shuffle inferred/.test(entry.msg ?? ""))) {
        adoptedAt = blockIndex;
      }
    }

    assert.notEqual(adoptedAt, null, "the offset sweep infers randomAnswers=true within the run");
    assert.ok(adoptedAt < BLOCK_COUNT - 2, "at least two later blocks exercise the inferred offset");
    for (let blockIndex = adoptedAt + 1; blockIndex < BLOCK_COUNT; blockIndex += 1) {
      const submitted = answerPayloads(mock)[blockIndex].choice;
      assert.equal(
        submitted,
        serverSlot(blockIndex),
        `block ${blockIndex}: submission follows the inferred server seed`
      );
    }
    assert.match(
      store.get().log.map((entry) => entry.msg).join("\n"),
      /Shuffle inferred · block \d+ · randomAnswers=true · offset -?\d+ms/
    );
  } finally {
    await dispose(engine, mock, session);
  }
});

test("ghost-answer feed never poisons the key in a shuffled game", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const GAME_API_ID = "9a3d1b52-7f24-4c8f-9a2e-6f0c8e4b2a11";
  const PRIVATE_UUID = "5d0c3e2a-8b41-4f67-9c1d-2a7e6f8b9c30";
  const feedCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async () => {
      throw new Error("quiz is not public");
    },
    fetchGameAnswersImpl: async (gameApiId) => {
      feedCalls.push(gameApiId);
      // A graded ghost submitted display slot 3 in its own session — never our canonical key.
      return [
        { kahootId: PRIVATE_UUID, blockIndex: 0, choiceIndex: 3, isCorrect: true, nickname: "ghost", type: "quiz" },
      ];
    },
  });
  const expectedSlot = slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4 }), 0);
  assert.equal(expectedSlot, 2);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    // Shuffled game declared: gameOptions.randomAnswers=true on START_QUIZ (recovery state 1).
    sendWire(mock, 17, {
      gameApiId: GAME_API_ID,
      state: 1,
      data: { gameOptions: { randomAnswers: true }, totalGameBlockCount: 1 },
    });
    // Question already live; the public quiz key is private and the ghost feed polls while open.
    sendWire(mock, 17, {
      gameApiId: GAME_API_ID,
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 1,
        timeAvailable: 20000,
        timeRemaining: 19000,
        numberOfChoices: 4,
        type: "quiz",
        title: LIVE_PROMPT,
        choices: liveChoices(CANONICAL_LABELS),
      },
    });

    await until(() => feedCalls.includes(GAME_API_ID), 3000);
    await sleep(400);
    assert.ok(
      !store.get().log.some((entry) => /Ghost feed key/.test(entry.msg ?? "")),
      "a shuffled game must not learn a key from the ghost's display slot"
    );
    assert.equal(store.get().stats.answersSent, 0, "nothing was sent from the poison slot");
    assert.deepEqual(store.get().question.correct, [], "no poisoned key landed on the question card");

    // The reveal's correctChoices are display slots; with randomAnswers on, slot 2 maps back
    // to canonical 0 and the reveal — not the ghost feed — teaches the real key.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [expectedSlot],
      isCorrect: false,
      totalScore: 0,
      rank: 4,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [0], "the reveal decoded display slot 2 to canonical 0");
    assert.deepEqual(
      engine.keyMap.resolve({ blockIndex: 0, questionIndex: 0, numberOfChoices: 4 }).correct,
      [0],
      "only the canonical key was learned"
    );
  } finally {
    await dispose(engine, mock, session);
  }
});

test("mid-game join in an unshuffled game keeps the identity map and learns the revealed canonical key", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const quiz = makeQuiz({
    questions: [
      { text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [1] },
      { text: "Which planet is largest?", choices: PLANET_LABELS, correct: [3] },
    ],
  });
  engine.adoptQuiz(quiz);

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 17, {
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 16000,
        numberOfChoices: 4,
        type: "quiz",
        title: LIVE_PROMPT,
        choices: liveChoices(CANONICAL_LABELS),
      },
    });
    const firstPacket = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.equal(JSON.parse(firstPacket.content).choice, 1);
    await until(() => store.get().stats.answersSent === 1);

    // Unshuffled game: correctChoices equals the canonical index, so identity matches and no
    // shuffle inference runs.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [1],
      isCorrect: true,
      totalScore: 950,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [1]);
    assert.ok(
      !store.get().log.some((entry) => /Shuffle inferred/.test(entry.msg ?? "")),
      "an identity reveal must not trigger shuffle inference"
    );

    const ready = quizReady({
      blockIndex: 1,
      questionIndex: 1,
      total: 2,
      title: "Which planet is largest?",
      choices: PLANET_LABELS,
    });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 15000 });
    await until(() => answerPayloads(mock).length === 2);
    assert.equal(answerPayloads(mock).at(-1).choice, 3, "identity map submits canonical 3 unchanged");
    assert.equal(store.get().stats.correct, 1);
  } finally {
    await dispose(engine, mock, session);
  }
});

test("joinMain clears stale randomAnswers=false from an earlier START_QUIZ so a mid-game shuffled join infers from its first reveal", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine();
  const SECOND_TEXT = "Which planet is largest?";
  const quiz = makeQuiz({
    questions: [
      { text: LIVE_PROMPT, choices: CANONICAL_LABELS, correct: [0] },
      { text: SECOND_TEXT, choices: PLANET_LABELS, correct: [2] },
    ],
  });
  engine.adoptQuiz(quiz);
  const slot0 = slotForCanonical(shuffleMapFor({ blockIndex: 0, choicesCount: 4 }), 0);
  const slot1 = slotForCanonical(shuffleMapFor({ blockIndex: 1, choicesCount: 4 }), 2);
  assert.equal(slot0, 2, "pinned seed: block 0 canonical 0 lands on display slot 2");
  assert.notEqual(slot1, 2, "pinned seed: block 1 canonical 2 lands off display slot 2");

  // An earlier game's START_QUIZ declared randomAnswers=false, leaving the process certain
  // the game is unshuffled. That knowledge belongs to the old session and must not survive a
  // fresh join: the next session lands mid-game, where no START_QUIZ packet is ever sent.
  engine.captureGameOptions({ gameOptions: { randomAnswers: false } });

  // Stub only the transport join so joinMain runs its real reset path without a live network.
  const realJoin = KahootSession.prototype.join;
  KahootSession.prototype.join = async function stubJoin() {
    return { sessionId: "stubbed0", gameserver: null, reserveAt: RESERVE_AT };
  };
  try {
    await engine.joinMain({ name: "spectre-shuffle" });
  } finally {
    KahootSession.prototype.join = realJoin;
  }

  let session;
  try {
    session = await joinSessionAt(mock, RESERVE_AT);
    engine.mainSession = session;
    engine.wireMain(session);

    // Mid-game join at block 0: recovery state 3 only, no gameOptions.randomAnswers on the wire.
    sendWire(mock, 17, {
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 16000,
        numberOfChoices: 4,
        type: "quiz",
        title: LIVE_PROMPT,
        choices: liveChoices(CANONICAL_LABELS),
      },
    });
    const firstPacket = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.equal(JSON.parse(firstPacket.content).choice, 0, "unknown mode answers the first block with the canonical index");
    await until(() => store.get().stats.answersSent === 1);

    // Reveal is in the session's display-slot coordinate: canonical 0 sits at slot 2.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [slot0],
      isCorrect: false,
      totalScore: 0,
      rank: 3,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [0], "reveal decoded back to canonical 0");
    const logText = store.get().log.map((entry) => entry.msg ?? "").join("\n");
    assert.match(logText, /Shuffle inferred · block 0 · randomAnswers=true · offset 0ms/, "exact reserveAt infers at offset 0");
    assert.ok(!/Shuffle probe missed/.test(logText), "offset-0 probe must not miss on the exact reserve timestamp");

    // Block 1 answer now goes out as the shuffled display slot, and its reveal decodes to canonical 2.
    const ready = quizReady({
      blockIndex: 1,
      questionIndex: 1,
      total: 2,
      title: SECOND_TEXT,
      choices: PLANET_LABELS,
    });
    sendWire(mock, 1, ready);
    sendWire(mock, 2, { ...ready, timeRemaining: 15000 });
    await until(() => answerPayloads(mock).length === 2 && store.get().stats.answersSent === 2);
    assert.deepEqual(answerPayloads(mock).at(-1), {
      type: "quiz",
      choice: slot1,
      questionIndex: 1,
    });
    assert.notEqual(slot1, 2, "second block must not submit the canonical index raw");
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [slot1],
      isCorrect: true,
      totalScore: 900,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [2], "second reveal decodes to canonical 2");
    assert.equal(store.get().stats.correct, 1);
    assert.equal(store.get().stats.wrong, 1);
  } finally {
    await dispose(engine, mock, session);
  }
});
