// Multi-type block coverage: oracle normalization, ordered KeyMap entries, per-type payload
// builders and live-wire engine answers for jumble, open_ended, slider, pin_it, drop_pin,
// multiple_select and the non-answerable content blocks.

import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

import { normalizeQuiz } from "../server/kahoot/oracle.js";
import { KeyMap } from "../server/kahoot/keymap.js";
import { resolveChoiceMap, seedForBlock, slotForCanonical } from "../server/kahoot/shuffle.js";
import { extractLiveQuestion, mergeLiveQuestion } from "../server/kahoot/livekey.js";
import {
  buildAnswerPayload,
  buildBlindGuessPayload,
  buildWrongAnswerPayload,
  describeAnswerPayload,
  isAnswerableBlockType,
  pinFromChoiceShapes,
} from "../server/kahoot/answers.js";
import { KahootSession } from "../server/kahoot/session.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const QUIZ_UUID = "0888b5e3-3047-47f7-a0ea-de955f9d099b";
const QUIZ_TITLE = "All Block Types";
const PLAYER_CHANNEL = "/service/player";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 2000) {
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

function makeQuestion(index, type, text, choices, correct) {
  return {
    index,
    type,
    text,
    time: 20000,
    choices: choices.map((label, position) => ({
      index: position,
      text: label,
      correct: correct.includes(position),
    })),
    correct: correct.slice(),
  };
}

const ALL_TYPES_QUIZ = {
  quizId: QUIZ_UUID,
  title: QUIZ_TITLE,
  questionCount: 8,
  questions: [
    { ...makeQuestion(0, "jumble", "Order the numbers", ["One", "Two", "Three"], []), correct: [0, 1, 2], ordered: true },
    { ...makeQuestion(1, "open_ended", "Name the country", ["Spain", "spain"], [0, 1]), accepted: ["Spain", "spain"] },
    { ...makeQuestion(2, "quiz", "Pick the right letter", ["Alpha", "Beta", "Gamma", "Delta"], [0]) },
    {
      ...makeQuestion(3, "multiple_select_quiz", "Pick both vowels", ["A", "B", "C", "E"], [0, 3]),
    },
    {
      ...makeQuestion(4, "survey", "Opinion poll", ["Yes", "No", "Maybe"], []),
      correct: [],
    },
    {
      index: 5,
      type: "slider",
      text: "Set the dial",
      time: 20000,
      choices: [],
      correct: [],
      choiceRange: { start: 10, end: 40, step: 1, correct: 27, tolerance: 0 },
    },
    {
      index: 6,
      type: "pin_it",
      text: "Pin the target",
      time: 20000,
      choices: [],
      correct: [],
      choiceShapes: [{ type: "rect", x: 100, y: 50, width: 100, height: 100 }],
      imageMetadata: { width: 1000, height: 500 },
    },
    {
      index: 7,
      type: "drop_pin",
      text: "Drop a pin anywhere",
      time: 20000,
      choices: [],
      correct: [],
      imageMetadata: { width: 800, height: 600 },
    },
  ],
};

test("oracle normalizes jumble, open_ended, slider, pin_it, drop_pin and multi-select blocks", () => {
  const quiz = normalizeQuiz({
    uuid: QUIZ_UUID,
    title: "Raw blocks",
    questions: [
      {
        type: "jumble",
        question: "Sort these",
        time: 20000,
        choices: [
          { answer: "First", correct: false },
          { answer: "Second", correct: false },
          { answer: "Third", correct: false },
        ],
      },
      {
        type: "open_ended",
        question: "Country?",
        time: 20000,
        choices: [
          { answer: "Spain", correct: true },
          { answer: "spain", correct: true },
        ],
      },
      {
        type: "slider",
        question: "How hot?",
        time: 20000,
        choiceRange: { start: 10, end: 40, step: 1, correct: 27, tolerance: 0, unit: "C" },
        imageMetadata: { width: 800, height: 600 },
      },
      {
        type: "pin_it",
        question: "Where?",
        time: 20000,
        choiceShapes: [
          { type: "RECT", x: 100, y: 50, width: 100, height: 100 },
          { type: "ellipse", x: 400, y: 300 },
        ],
        imageMetadata: { width: 800, height: 600 },
      },
      {
        type: "drop_pin",
        question: "Drop",
        time: 20000,
        imageMetadata: { width: 640, height: 480 },
      },
      {
        type: "multiple_select_quiz",
        question: "Pick many",
        time: 20000,
        choices: [
          { answer: "A", correct: true },
          { answer: "B", correct: false },
          { answer: "C", correct: true },
        ],
      },
      {
        type: "multiple_select_poll",
        question: "Vote many",
        time: 20000,
        choices: [
          { answer: "A", correct: false },
          { answer: "B", correct: false },
        ],
      },
    ],
  });

  const [jumble, openEnded, slider, pinIt, dropPin, multiQuiz, multiPoll] = quiz.questions;
  assert.deepEqual(jumble.correct, [0, 1, 2]);
  assert.equal(jumble.ordered, true);
  assert.deepEqual(openEnded.accepted, ["Spain", "spain"]);
  assert.deepEqual(openEnded.correct, [0, 1]);
  assert.deepEqual(slider.choiceRange, { start: 10, end: 40, step: 1, correct: 27, tolerance: 0, unit: "C" });
  assert.deepEqual(slider.imageMetadata, { width: 800, height: 600 });
  assert.equal(pinIt.choiceShapes[0].type, "rect");
  assert.deepEqual(pinIt.imageMetadata, { width: 800, height: 600 });
  assert.deepEqual(dropPin.imageMetadata, { width: 640, height: 480 });
  assert.deepEqual(multiQuiz.correct, [0, 2]);
  assert.deepEqual(multiPoll.correct, []);
  // Standard quiz questions still carry exactly the seven legacy keys.
  const standard = normalizeQuiz({
    uuid: QUIZ_UUID,
    title: "t",
    questions: [{ type: "quiz", question: "q", time: 5000, choices: [{ answer: "A", correct: true }] }],
  }).questions[0];
  assert.deepEqual(Object.keys(standard).sort(), ["choices", "correct", "index", "text", "time", "type"]);
});

test("KeyMap keeps jumble reveal order and returns structured extras for non-quiz blocks", () => {
  const map = new KeyMap(ALL_TYPES_QUIZ);

  const jumble = map.resolve({ questionIndex: 0, blockIndex: 0, numberOfChoices: 3 });
  assert.equal(jumble.ordered, true);
  assert.deepEqual(jumble.correct, [0, 1, 2]);

  assert.deepEqual(
    map.learn({ blockIndex: 9, questionIndex: 0, correctChoices: [2, 0, 1], ordered: true }),
    { changed: true, calibrated: false }
  );
  assert.deepEqual(map.learned.get(9), [2, 0, 1]);
  const replay = map.resolve({ questionIndex: null, blockIndex: 9, numberOfChoices: 3 });
  assert.deepEqual(replay.correct, [2, 0, 1]);
  assert.equal(replay.ordered, true);
  assert.equal(replay.source, "learned");

  const slider = map.resolve({ questionIndex: 5, blockIndex: 5, numberOfChoices: 4 });
  assert.deepEqual(slider.correct, []);
  assert.deepEqual(slider.choiceRange, { start: 10, end: 40, step: 1, correct: 27, tolerance: 0 });
  assert.equal(slider.confidence, 0.9);

  const pin = map.resolve({ questionIndex: 6, blockIndex: 6, numberOfChoices: 4 });
  assert.deepEqual(pin.correct, []);
  assert.equal(pin.choiceShapes.length, 1);
  assert.deepEqual(pin.imageMetadata, { width: 1000, height: 500 });

  // Standard quiz resolve keeps the exact five legacy keys.
  const standard = map.resolve({ questionIndex: 2, blockIndex: 2, numberOfChoices: 4 });
  assert.deepEqual(Object.keys(standard).sort(), ["choices", "confidence", "correct", "source", "text"]);
});

test("answers.js builds a valid payload for every block type and refuses content blocks", () => {
  assert.deepEqual(
    buildAnswerPayload({ type: "jumble", key: { correct: [2, 0, 1] } }),
    { type: "jumble", choice: [2, 0, 1] }
  );
  assert.deepEqual(
    buildAnswerPayload({ type: "open_ended", key: { accepted: ["Spain", "spain"] } }),
    { type: "open_ended", text: "Spain" }
  );
  assert.deepEqual(
    buildAnswerPayload({ type: "multiple_select_quiz", key: { correct: [0, 3] } }),
    { type: "multiple_select_quiz", choice: [0, 3] }
  );
  assert.deepEqual(
    buildAnswerPayload({ type: "multiple_select_poll", key: { correct: [] } }),
    { type: "multiple_select_poll", choice: [0] }
  );
  assert.deepEqual(buildAnswerPayload({ type: "survey", key: { correct: [] } }), { type: "survey", choice: 0 });
  assert.deepEqual(
    buildAnswerPayload({ type: "slider", key: { choiceRange: { start: 10, end: 40, correct: 27 } } }),
    { type: "slider", choice: 27 }
  );
  assert.deepEqual(
    buildAnswerPayload({
      type: "pin_it",
      key: {
        choiceShapes: [{ type: "rect", x: 100, y: 50, width: 100, height: 100 }],
        imageMetadata: { width: 1000, height: 500 },
      },
    }),
    { type: "pin_it", pin: { x: 15, y: 20 }, choice: [15, 20] }
  );
  assert.deepEqual(buildAnswerPayload({ type: "drop_pin" }), { type: "drop_pin", pin: { x: 50, y: 50 } });
  assert.deepEqual(buildAnswerPayload({ type: "quiz", key: { correct: [1] } }), { type: "quiz", choice: 1 });

  for (const type of ["content", "word_cloud", "feedback", "brainstorming", "scale", "nps"]) {
    assert.equal(isAnswerableBlockType(type), false, type);
    assert.equal(buildAnswerPayload({ type, key: { correct: [0] } }), null, type);
  }

  assert.equal(pinFromChoiceShapes([{ type: "ellipse", x: 250, y: 125 }], { width: 1000, height: 500 }).x, 25);
  assert.deepEqual(
    pinFromChoiceShapes([{ type: "polygon", points: [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 100, y: 100 }] }], {
      width: 1000,
      height: 500,
    }),
    { x: 10, y: 6.67 }
  );

  assert.deepEqual(buildWrongAnswerPayload({ type: "jumble", key: { correct: [0, 1, 2] } }), {
    type: "jumble",
    choice: [2, 1, 0],
  });
  assert.deepEqual(buildWrongAnswerPayload({ type: "multiple_select_quiz", key: { correct: [0, 3] }, numberOfChoices: 4 }), {
    type: "multiple_select_quiz",
    choice: [1],
  });
  assert.deepEqual(buildBlindGuessPayload({ type: "quiz", numberOfChoices: 4, random: 0 }), { type: "quiz", choice: 0 });
  assert.deepEqual(buildBlindGuessPayload({ type: "quiz", numberOfChoices: 4, random: 0.99 }), { type: "quiz", choice: 3 });
  assert.equal(describeAnswerPayload({ type: "jumble", choice: [1, 0] }), "order [2, 1]");
});

test("livekey extracts slider ranges, pin shapes and jumble ordering from live packets", () => {
  const slider = extractLiveQuestion({
    type: "slider",
    gameBlockIndex: 3,
    title: "How warm?",
    minRange: 10,
    maxRange: 40,
    step: 1,
    unit: "C",
  });
  assert.deepEqual(slider.choiceRange, { start: 10, end: 40, step: 1, unit: "C" });

  const pin = extractLiveQuestion({
    type: "pin_it",
    gameBlockIndex: 4,
    title: "Pin it",
    choiceShapes: [{ type: "RECT", x: 100, y: 50, width: 100, height: 100 }],
    imageMetadata: { width: 1000, height: 500 },
  });
  assert.equal(pin.choiceShapes.length, 1);
  assert.deepEqual(pin.imageMetadata, { width: 1000, height: 500 });

  const jumble = extractLiveQuestion({ type: "jumble", gameBlockIndex: 5, title: "Sort", choices: [{ answer: "a" }] });
  assert.equal(jumble.ordered, true);

  const merged = mergeLiveQuestion(slider, {
    ...extractLiveQuestion({ type: "slider", gameBlockIndex: 3, title: "How warm?" }),
  });
  assert.deepEqual(merged.choiceRange, { start: 10, end: 40, step: 1, unit: "C" });

  const mergedPin = mergeLiveQuestion(pin, extractLiveQuestion({ type: "pin_it", gameBlockIndex: 4, title: "Pin it" }));
  assert.equal(mergedPin.choiceShapes.length, 1);
  assert.deepEqual(mergedPin.imageMetadata, { width: 1000, height: 500 });
});

test("session.answer publishes validated payload packets per block type and rejects junk", { timeout: 10000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  let session;
  try {
    session = await joinSession(mock);
    await session.answer({ type: "jumble", choice: [2, 0, 1] }, 3);
    const jumblePacket = await mock.waitForPacket((packet) => packet?.id === 45);
    assert.deepEqual(JSON.parse(jumblePacket.content), { type: "jumble", choice: [2, 0, 1], questionIndex: 3 });

    await session.answer({ type: "open_ended", text: "Spain" }, 4);
    await session.answer({ type: "slider", choice: 27 }, 5);
    await session.answer({ type: "pin_it", pin: { x: 15, y: 20 }, choice: [15, 20] }, 6);
    const answers = mock.packets
      .map((record) => record.data)
      .filter((packet) => packet?.id === 45)
      .map((packet) => JSON.parse(packet.content));
    assert.deepEqual(answers, [
      { type: "jumble", choice: [2, 0, 1], questionIndex: 3 },
      { type: "open_ended", text: "Spain", questionIndex: 4 },
      { type: "slider", choice: 27, questionIndex: 5 },
      { type: "pin_it", pin: { x: 15, y: 20 }, choice: [15, 20], questionIndex: 6 },
    ]);

    await assert.rejects(() => session.answer({ type: "jumble", choice: [] }, 7), (error) => error.code === "INVALID_CHOICE");
    await assert.rejects(() => session.answer({ type: "content" }, 8), (error) => error.code === "INVALID_CHOICE");
  } finally {
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("engine answers jumble in live choice order and preserves the revealed order", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine({
    fetchQuizImpl: async () => ALL_TYPES_QUIZ,
    searchQuizzesImpl: async () => [],
  });
  let session;
  try {
    engine.adoptQuiz(ALL_TYPES_QUIZ);
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    // Quiz order is One/Two/Three; the live board shows Three/One/Two.
    sendWire(mock, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 8,
      timeAvailable: 20000,
      timeRemaining: 19200,
      numberOfChoices: 3,
      type: "jumble",
      title: "Order the numbers",
      choices: liveChoices(["Three", "One", "Two"]),
    });
    // Jumble blocks are always shuffled in the player bundle, seeded by session startTime
    // (`?t` captured as reserveAt) + block index. The engine's canonical answer is [1,2,0]
    // (live wire choice order); the wire send is each canonical index's display slot.
    const jumbleMap = resolveChoiceMap({
      type: "jumble",
      layout: "",
      randomAnswers: engine.randomAnswers,
      seed: seedForBlock(session.reserveAt, 0),
      choicesCount: 3,
      validJumbleAnswers: [],
    });
    const expectedSlots = [1, 2, 0].map((canonical) => slotForCanonical(jumbleMap, canonical));
    const answerPacket = await mock.waitForPacket((packet) => packet?.id === 45);
    assert.deepEqual(JSON.parse(answerPacket.content), {
      type: "jumble",
      choice: expectedSlots,
      questionIndex: 0,
    });
    await until(() => store.get().stats.answersSent === 1);
    assert.equal(store.get().main.lastChoice, null);
    assert.deepEqual(store.get().question.correct, [1, 2, 0]);

    // The reveal's `correctChoices` are display slots; the engine maps them back to the
    // canonical wire order before learning.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: expectedSlots,
      isCorrect: true,
      totalScore: 1000,
      rank: 1,
      type: "jumble",
    });
    await until(() => store.get().question.status === "revealed");
    assert.deepEqual(store.get().question.correct, [1, 2, 0]);
    const replay = engine.keyMap.resolve({ blockIndex: 0, questionIndex: 0, numberOfChoices: 3 });
    assert.equal(replay.ordered, true);
    assert.deepEqual(replay.correct, [1, 2, 0]);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("engine answers open_ended, multiple_select_quiz, survey, slider, pin_it and drop_pin from the quiz key", { timeout: 20000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const { store, engine } = createEngine({
    fetchQuizImpl: async () => ALL_TYPES_QUIZ,
    searchQuizzesImpl: async () => [],
  });
  let session;
  try {
    engine.adoptQuiz(ALL_TYPES_QUIZ);
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    const cases = [
      {
        blockIndex: 1,
        content: {
          gameBlockIndex: 1,
          questionIndex: 1,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          type: "open_ended",
          title: "Name the country",
          choices: liveChoices(["Spain", "spain"]),
        },
        expected: { type: "open_ended", text: "Spain", questionIndex: 1 },
      },
      {
        blockIndex: 2,
        content: {
          gameBlockIndex: 2,
          questionIndex: 2,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          numberOfChoices: 4,
          type: "quiz",
          title: "Pick the right letter",
          choices: liveChoices(["Delta", "Gamma", "Alpha", "Beta"]),
        },
        expected: { type: "quiz", choice: 2, questionIndex: 2 },
      },
      {
        blockIndex: 3,
        content: {
          gameBlockIndex: 3,
          questionIndex: 3,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          numberOfChoices: 4,
          type: "multiple_select_quiz",
          title: "Pick both vowels",
          choices: liveChoices(["E", "B", "C", "A"]),
        },
        expected: { type: "multiple_select_quiz", choice: [0, 3], questionIndex: 3 },
      },
      {
        blockIndex: 4,
        content: {
          gameBlockIndex: 4,
          questionIndex: 4,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          numberOfChoices: 3,
          type: "survey",
          title: "Opinion poll",
          choices: liveChoices(["Yes", "No", "Maybe"]),
        },
        expected: { type: "survey", choice: 0, questionIndex: 4 },
      },
      {
        blockIndex: 5,
        content: {
          gameBlockIndex: 5,
          questionIndex: 5,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          type: "slider",
          title: "Set the dial",
          minRange: 10,
          maxRange: 40,
          step: 1,
          unit: "C",
        },
        expected: { type: "slider", choice: 27, questionIndex: 5 },
      },
      {
        blockIndex: 6,
        content: {
          gameBlockIndex: 6,
          questionIndex: 6,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          type: "pin_it",
          title: "Pin the target",
          imageMetadata: { width: 1000, height: 500 },
        },
        expected: { type: "pin_it", pin: { x: 15, y: 20 }, choice: [15, 20], questionIndex: 6 },
      },
      {
        blockIndex: 7,
        content: {
          gameBlockIndex: 7,
          questionIndex: 7,
          totalGameBlockCount: 8,
          timeAvailable: 20000,
          timeRemaining: 19000,
          type: "drop_pin",
          title: "Drop a pin anywhere",
          imageMetadata: { width: 800, height: 600 },
        },
        expected: { type: "drop_pin", pin: { x: 50, y: 50 }, questionIndex: 7 },
      },
    ];

    for (const item of cases) {
      sendWire(mock, 2, item.content);
      const before = store.get().stats.answersSent;
      await until(() => store.get().stats.answersSent === before + 1);
      const packets = mock.packets
        .map((record) => record.data)
        .filter((packet) => packet?.id === 45)
        .map((packet) => JSON.parse(packet.content));
      assert.deepEqual(packets.at(-1), item.expected, `block ${item.blockIndex}`);
      // Fake the reveal so the engine clears the active block before the next one starts.
      sendWire(mock, 8, {
        hasAnswer: true,
        correctChoices: [],
        isCorrect: true,
        totalScore: 1000,
        rank: 1,
        type: item.content.type,
      });
      await until(() => store.get().question.status === "revealed");
    }

    // Content blocks produce no answer packet and never arm pendingMain.
    const sentBefore = store.get().stats.answersSent;
    sendWire(mock, 2, {
      gameBlockIndex: 8,
      questionIndex: 8,
      totalGameBlockCount: 9,
      timeAvailable: 5000,
      timeRemaining: 5000,
      type: "content",
      title: "Watch this video",
    });
    await sleep(150);
    assert.equal(store.get().stats.answersSent, sentBefore);
    assert.equal(engine.pendingMain, null);
    assert.equal(store.get().question.status, "active");
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});
