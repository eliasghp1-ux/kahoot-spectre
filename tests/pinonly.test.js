// PIN-only auto-answer: live question packets carry the choices and correct flags,
// so the engine answers from the stream with no quiz UUID and no REST oracle.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { extractLiveQuestion, mergeLiveQuestion, extractQuizIdentity } from "../server/kahoot/livekey.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const QUIZ_UUID = "11111111-2222-3333-4444-555555555555";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function choicesOf(correctIndex, labels = ["Alpha", "Bravo", "Charlie", "Delta"]) {
  return labels.map((answer, index) => ({ answer, correct: index === correctIndex }));
}

test("extractLiveQuestion reads title, choices and correct flags from a live payload", () => {
  const live = extractLiveQuestion({
    gameBlockIndex: 3,
    questionIndex: 2,
    totalGameBlockCount: 8,
    type: "quiz",
    title: "Capital of Australia?",
    description: "Pick one",
    numberOfChoices: 4,
    timeAvailable: 20000,
    choices: choicesOf(1, ["Sydney", "Canberra", "Perth", "Melbourne"]),
  });
  assert.ok(live);
  assert.equal(live.blockIndex, 3);
  assert.equal(live.questionIndex, 2);
  assert.equal(live.title, "Capital of Australia?");
  assert.equal(live.numberOfChoices, 4);
  assert.deepEqual(live.correct, [1]);
  assert.deepEqual(live.choices.map((choice) => choice.text), ["Sydney", "Canberra", "Perth", "Melbourne"]);
  assert.equal(live.totalGameBlockCount, 8);
});

test("mergeLiveQuestion keeps the key when question_start adds indices to a ready payload", () => {
  const ready = extractLiveQuestion({
    questionIndex: 2,
    title: "Capital of Australia?",
    choices: choicesOf(1),
  });
  const start = extractLiveQuestion({
    gameBlockIndex: 3,
    questionIndex: 2,
    timeRemaining: 18500,
    timeAvailable: 20000,
    numberOfChoices: 4,
  });
  const merged = mergeLiveQuestion(ready, start);
  assert.equal(merged.blockIndex, 3);
  assert.equal(merged.questionIndex, 2);
  assert.deepEqual(merged.correct, [1]);
  assert.equal(merged.choices.length, 4);
  assert.equal(merged.timeRemaining, 18500);
  assert.equal(merged.title, "Capital of Australia?");
});

test("extractQuizIdentity takes quizId and quizTitle and ignores other UUIDs", () => {
  const identity = extractQuizIdentity({
    quizTitle: "Australia Trivia",
    quizId: QUIZ_UUID,
    organisationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    hostId: "99999999-8888-7777-6666-555555555555",
  });
  assert.deepEqual(identity, { quizId: QUIZ_UUID, quizTitle: "Australia Trivia" });
  assert.equal(
    extractQuizIdentity({ organisationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }),
    null
  );
});

test("engine answers from live packets with only the PIN (no quiz UUID, no oracle)", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  engine.applySettings({ delayMinMs: 0, delayMaxMs: 0 });
  store.patch({
    target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
    // humanizer on with a 0-0ms window -> humanDelay returns 0ms, so main and bots answer immediately.
    modules: { autoAnswer: true, swarm: true, humanizer: true, blindGuess: false, autoRejoin: false },
  });

  const session = new KahootSession({
    pin: PIN,
    name: "spectre-live",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });

  const botEvents = new EventEmitter();
  const botAnswers = [];
  botEvents.connected = true;
  botEvents.answer = async (choice, blockIndex) => {
    botAnswers.push({ choice, blockIndex });
  };
  const botRecord = {
    id: "bot-live-1",
    name: "bot-live-1",
    status: "lobby",
    session: botEvents,
    mode: "key",
    accuracy: 100,
    delayMinMs: 0,
    delayMaxMs: 0,
    index: 0,
  };

  try {
    await session.join();
    engine.mainSession = session;
    engine.wireMain(session);
    engine.attachBot(botRecord);

    // --- Q1: GET_READY carries the choices+correct, START_QUESTION carries only indices ---
    assert.equal(store.get().oracle.loaded, false);
    const q1Ready = {
      gameBlockIndex: 3,
      questionIndex: 2,
      totalGameBlockCount: 5,
      timeAvailable: 20000,
      type: "quiz",
      title: "Capital of Australia?",
      numberOfChoices: 4,
      choices: choicesOf(1, ["Sydney", "Canberra", "Perth", "Melbourne"]),
    };
    mock.emit({ type: "question_ready", content: q1Ready });
    await sleep(30);
    botEvents.emit("questionReady", q1Ready);
    assert.equal(store.get().question.status, "ready");
    assert.equal(store.get().question.text, "Capital of Australia?");
    assert.equal(store.get().oracle.loaded, true);
    assert.equal(store.get().oracle.source, "live");

    const q1Start = {
      gameBlockIndex: 3,
      questionIndex: 2,
      totalGameBlockCount: 5,
      timeRemaining: 20000,
      timeAvailable: 20000,
      numberOfChoices: 4,
    };
    mock.emit({ type: "question_start", content: q1Start });
    botEvents.emit("questionStart", q1Start);
    const firstAnswer = await mock.waitForPacket((packet) => {
      if (packet?.id !== 45) return false;
      return JSON.parse(packet.content).questionIndex === 3;
    });
    const firstContent = JSON.parse(firstAnswer.content);
    assert.equal(firstContent.choice, 1, "answers the correct live choice, not index 0");
    assert.equal(firstContent.questionIndex, 3, "uses the game block index");

    const afterFirst = store.get();
    assert.equal(afterFirst.question.status, "active");
    assert.equal(afterFirst.question.source, "live");
    assert.deepEqual(afterFirst.question.correct, [1]);
    assert.deepEqual(
      afterFirst.question.choices.map((choice) => choice.text),
      ["Sydney", "Canberra", "Perth", "Melbourne"]
    );
    assert.equal(afterFirst.question.blockIndex, 3);
    assert.equal(afterFirst.question.questionIndex, 2);
    // Let the answer publish ack land so the engine records the answered block before the reveal.
    await sleep(30);
    assert.equal(store.get().main.lastChoice, 1);

    mock.emit({
      type: "question_end",
      content: { rank: 1, totalScore: 900, isCorrect: true, correctChoices: [1] },
    });
    await sleep(30);
    assert.equal(store.get().question.status, "revealed");
    assert.equal(store.get().main.score, 900);
    assert.equal(store.get().main.correctCount, 1);
    assert.deepEqual(botAnswers, [{ choice: 1, blockIndex: 3 }], "bot answered Q1 from the live key");

    // --- Q2: START_QUESTION arrives first without choices; the `question` packet lands after ---
    const q2Start = { gameBlockIndex: 4, questionIndex: 3, timeRemaining: 20000, timeAvailable: 20000, numberOfChoices: 4 };
    mock.emit({ type: "question_start", content: q2Start });
    botEvents.emit("questionStart", q2Start);
    await sleep(30);
    assert.equal(store.get().question.status, "active");
    assert.deepEqual(store.get().question.correct, [], "no key yet — engine waits, it does not guess");
    const q2Question = {
      type: "question",
      gameBlockIndex: 4,
      questionIndex: 3,
      totalGameBlockCount: 5,
      title: "Which ocean borders Sydney?",
      numberOfChoices: 4,
      choices: choicesOf(2, ["Atlantic", "Arctic", "Pacific", "Indian"]),
    };
    mock.emit({ type: "question", content: q2Question });
    botEvents.emit("questionRaw", q2Question);
    const secondAnswer = await mock.waitForPacket((packet) => {
      if (packet?.id !== 45) return false;
      return JSON.parse(packet.content).questionIndex === 4;
    });
    const secondContent = JSON.parse(secondAnswer.content);
    assert.equal(secondContent.choice, 2);
    assert.equal(secondContent.questionIndex, 4);
    const afterSecond = store.get();
    assert.equal(afterSecond.question.text, "Which ocean borders Sydney?");
    assert.equal(afterSecond.question.source, "live");
    assert.deepEqual(afterSecond.question.correct, [2]);

    // Bot that waited on the same late packet now answers from the live key too.
    await sleep(30);
    assert.equal(botAnswers.length, 2);
    assert.deepEqual(botAnswers[1], { choice: 2, blockIndex: 4 });

    // --- Q3: the START packet itself carries the full question payload ---
    mock.emit({
      type: "question_start",
      content: {
        gameBlockIndex: 5,
        questionIndex: 4,
        totalGameBlockCount: 5,
        timeRemaining: 15000,
        timeAvailable: 20000,
        numberOfChoices: 4,
        title: "What is 2 + 2?",
        choices: choicesOf(0, ["4", "3", "5", "22"]),
      },
    });
    const thirdAnswer = await mock.waitForPacket((packet) => {
      if (packet?.id !== 45) return false;
      return JSON.parse(packet.content).questionIndex === 5;
    });
    assert.equal(JSON.parse(thirdAnswer.content).choice, 0);
    assert.deepEqual(store.get().question.correct, [0]);
    assert.equal(store.get().question.text, "What is 2 + 2?");

    // --- Game over reveals the quiz identity that question packets never carried ---
    assert.equal(store.get().target.quizId, null);
    mock.emit({
      type: "game_over",
      content: {
        rank: 1,
        totalScore: 1200,
        quizTitle: "Australia Trivia",
        quizId: QUIZ_UUID,
        organisationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      },
    });
    await sleep(40);
    const final = store.get();
    assert.equal(final.target.status, "ended");
    assert.equal(final.target.quizId, QUIZ_UUID, "takes quizId, never organisationId");
    assert.equal(final.target.quizTitle, "Australia Trivia");
    assert.equal(final.oracle.title, "Australia Trivia");
    assert.equal(final.oracle.quizId, QUIZ_UUID);
    assert.equal(final.oracle.loaded, true);
    assert.equal(final.oracle.source, "live");
    assert.equal(final.oracle.questions.length, 3);
    assert.deepEqual(
      final.oracle.questions.map((question) => question.correct),
      [[1], [2], [0]]
    );
  } finally {
    engine.closingMain = true;
    session.close();
    engine.shutdown();
    await mock.close();
  }
});
