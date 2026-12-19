// Live-wire protocol tests: current Kahoot server frames are `{ id:<number>, type:"message",
// content:"<json string>" } on /service/player — not the legacy string `type` fixtures.
// Covers parser dispatch, recovery (id 17) translation, and the engine answering end to end.

import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const QUIZ_UUID = "11111111-2222-3333-4444-555555555555";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PLAYER_CHANNEL = "/service/player";

/**
 * Resolve with the next payload emitted under `eventName`, rejecting on timeout.
 *
 * @param {import("node:events").EventEmitter} emitter Session under test.
 * @param {string} eventName Event to await.
 * @param {number} [timeoutMs] Wait budget.
 * @returns {Promise<any>} Event payload.
 */
function nextEvent(emitter, eventName, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(eventName, onEvent);
      reject(new Error('timed out waiting for "' + eventName + '"'));
    }, timeoutMs);
    timer.unref?.();
    function onEvent(payload) {
      clearTimeout(timer);
      resolve(payload);
    }
    emitter.once(eventName, onEvent);
  });
}

/**
 * A single live `/service/player` frame: numeric id, type "message", JSON-string content.
 *
 * @param {object} mock Mock handle.
 * @param {number} id Numeric player message id.
 * @param {unknown} content Parsed content to serialize.
 * @param {string} [channel] Service channel.
 */
function sendWire(mock, id, content, channel = PLAYER_CHANNEL) {
  mock.emit({ id, type: "message", content: JSON.stringify(content) }, channel);
}

function choicesOf(correctIndex, labels = ["Alpha", "Bravo", "Charlie", "Delta"]) {
  return labels.map((answer, index) => ({ answer, correct: index === correctIndex }));
}

test("session dispatches numeric-id player messages and legacy type packets alike", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const session = new KahootSession({
    pin: PIN,
    name: "wire-test",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });
  const seen = [];
  for (const name of [
    "gameStart",
    "questionReady",
    "questionStart",
    "questionEnd",
    "gameOver",
    "usernameAccepted",
    "gameReset",
    "timeUp",
  ]) {
    session.on(name, (content) => seen.push({ name, content }));
  }

  try {
    await session.join();

    // START_QUIZ (id 9) on /service/player
    const startPromise = nextEvent(session, "gameStart");
    sendWire(mock, 9, {
      quizType: "quiz",
      totalGameBlockCount: 3,
      firstGameBlockData: { type: "quiz", choices: choicesOf(1) },
    });
    const started = await startPromise;
    assert.equal(started.totalGameBlockCount, 3);
    assert.equal(started.firstGameBlockData.type, "quiz");

    // GET_READY (id 1)
    const readyPromise = nextEvent(session, "questionReady");
    sendWire(mock, 1, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 3,
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 2,
      type: "quiz",
    });
    const ready = await readyPromise;
    assert.equal(ready.gameBlockIndex, 0);
    assert.equal(ready.totalGameBlockCount, 3);

    // START_QUESTION (id 2) carries title + choices[].correct
    const qStartPromise = nextEvent(session, "questionStart");
    sendWire(mock, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 3,
      timeRemaining: 19500,
      timeAvailable: 20000,
      numberOfChoices: 2,
      type: "quiz",
      title: "Which planet is red?",
      choices: [
        { answer: "Venus", correct: false },
        { answer: "Mars", correct: true },
      ],
    });
    const qStart = await qStartPromise;
    assert.equal(qStart.title, "Which planet is red?");
    assert.deepEqual(
      qStart.choices.map((choice) => [choice.answer, choice.correct]),
      [
        ["Venus", false],
        ["Mars", true],
      ]
    );

    // Answer published on the controller channel as id 45
    await session.answer(1, 0);
    const answerPacket = await mock.waitForPacket((packet) => packet?.id === 45);
    const answerRecord = mock.packets.find((record) => record.data?.id === 45);
    assert.equal(answerRecord.channel, "/service/controller");
    assert.equal(answerPacket.type, "message");
    assert.equal(Number(answerPacket.gameid), Number(PIN));
    assert.equal(answerPacket.host, "kahoot.it");
    assert.deepEqual(JSON.parse(answerPacket.content), {
      type: "quiz",
      choice: 1,
      questionIndex: 0,
    });

    // USERNAME_ACCEPTED (id 14) and TIME_UP (id 7)
    const usernamePromise = nextEvent(session, "usernameAccepted");
    sendWire(mock, 14, { playerName: "spectre-wire", hostIsPublisher: false });
    assert.equal((await usernamePromise).playerName, "spectre-wire");

    const timeUpPromise = nextEvent(session, "timeUp");
    sendWire(mock, 7, { questionIndex: 0 });
    await timeUpPromise;

    // REVEAL_ANSWER (id 8) with hasAnswer:false is dropped, matching the real client reducer.
    const before = seen.length;
    sendWire(mock, 8, { hasAnswer: false, questionIndex: 0, timeUp: true, type: "quiz" });
    await sleep(80);
    assert.equal(
      seen.slice(before).filter((entry) => entry.name === "questionEnd").length,
      0,
      "a reveal without an answer must not emit questionEnd"
    );

    // REVEAL_ANSWER with hasAnswer:true emits questionEnd with correctChoices/isCorrect.
    const endPromise = nextEvent(session, "questionEnd");
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [1],
      isCorrect: true,
      choice: 1,
      totalScore: 912,
      rank: 2,
      type: "quiz",
    });
    const ended = await endPromise;
    assert.deepEqual(ended.correctChoices, [1]);
    assert.equal(ended.isCorrect, true);
    assert.equal(ended.totalScore, 912);

    // REVEAL_RANKING (id 13) ends the game and names the quiz.
    const overPromise = nextEvent(session, "gameOver");
    sendWire(mock, 13, {
      rank: 2,
      totalScore: 912,
      quizTitle: "Wire Quiz",
      quizId: QUIZ_UUID,
    });
    const over = await overPromise;
    assert.equal(over.rank, 2);
    assert.equal(over.quizId, QUIZ_UUID);

    // PLAY_AGAIN (id 5) resets to lobby, unknown numeric ids are ignored quietly.
    const resetPromise = nextEvent(session, "gameReset");
    sendWire(mock, 5, {});
    await resetPromise;
    sendWire(mock, 99, { ignored: true });
    sendWire(mock, 0, { ignored: true });
    await sleep(60);

    // Legacy string-type fixture still routes through the old table.
    const legacyPromise = nextEvent(session, "questionReady");
    mock.emit({ type: "question_ready", content: { gameBlockIndex: 2, totalGameBlockCount: 3 } });
    assert.equal((await legacyPromise).gameBlockIndex, 2);
  } finally {
    session.close();
    await mock.close();
  }
});

test("id-17 recovery snapshots replay as the matching session events", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const session = new KahootSession({
    pin: PIN,
    name: "recovery-test",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });

  try {
    await session.join();

    const startPromise = nextEvent(session, "gameStart");
    sendWire(mock, 17, {
      state: 1,
      controllerIndex: 0,
      data: { gameBlockIndex: 0, totalGameBlockCount: 4 },
    });
    assert.equal((await startPromise).totalGameBlockCount, 4);

    const readyPromise = nextEvent(session, "questionReady");
    sendWire(mock, 17, {
      state: 2,
      data: { getReady: { gameBlockIndex: 1, timeAvailable: 12000, type: "quiz" } },
    });
    assert.equal((await readyPromise).gameBlockIndex, 1);

    const qStartPromise = nextEvent(session, "questionStart");
    sendWire(mock, 17, {
      state: 3,
      data: { gameBlockIndex: 1, questionIndex: 1, timeRemaining: 11000, numberOfChoices: 4 },
    });
    assert.equal((await qStartPromise).gameBlockIndex, 1);

    // state 4 without a reveal (hasAnswer false) emits nothing
    let revealed = 0;
    session.on("questionEnd", () => {
      revealed += 1;
    });
    sendWire(mock, 17, {
      state: 4,
      data: { gameBlockIndex: 1, revealAnswer: { hasAnswer: false } },
    });
    await sleep(60);
    assert.equal(revealed, 0);

    const revealPromise = nextEvent(session, "questionEnd");
    sendWire(mock, 17, {
      state: 5,
      data: {
        gameBlockIndex: 1,
        revealAnswer: {
          hasAnswer: true,
          correctChoices: [2],
          isCorrect: true,
          totalScore: 1450,
          rank: 1,
        },
      },
    });
    const reveal = await revealPromise;
    assert.deepEqual(reveal.correctChoices, [2]);
    assert.equal(reveal.totalScore, 1450);

    const overPromise = nextEvent(session, "gameOver");
    sendWire(mock, 17, { state: 6, data: { rank: 1, totalScore: 1450 } });
    assert.equal((await overPromise).totalScore, 1450);

    // PRE_QUIZ / unknown states are ignored.
    let noise = 0;
    session.on("questionStart", () => {
      noise += 1;
    });
    sendWire(mock, 17, { state: 0, data: {} });
    sendWire(mock, 17, { state: 42, data: {} });
    await sleep(60);
    assert.equal(noise, 0);
  } finally {
    session.close();
    await mock.close();
  }
});

test("engine answers a live-wire quiz game from the stream and updates the dashboard", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  engine.applySettings({ delayMinMs: 0, delayMaxMs: 0 });
  store.patch({
    target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
    modules: { autoAnswer: true, swarm: false, humanizer: true, blindGuess: false, autoRejoin: false },
  });

  const session = new KahootSession({
    pin: PIN,
    name: "spectre-wire",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });

  try {
    await session.join();
    engine.mainSession = session;
    engine.wireMain(session);

    // START_QUIZ id 9: quiz metadata + firstGameBlockData; count arrives as quizQuestionAnswers length.
    sendWire(mock, 9, {
      quizType: "quiz",
      quizQuestionAnswers: ["quiz", "quiz"],
      firstGameBlockData: {
        type: "quiz",
        choices: [
          { answer: "Mercury", correct: false },
          { answer: "Venus", correct: false },
        ],
      },
    });
    await sleep(40);
    assert.equal(store.get().target.status, "live");
    assert.equal(store.get().target.questionCount, 2);
    assert.equal(store.get().question.text, "", "no title yet, firstGameBlockData had none");
    assert.deepEqual(
      store.get().question.choices.map((choice) => choice.text),
      ["Mercury", "Venus"]
    );

    // GET_READY id 1 gives the block index/count.
    sendWire(mock, 1, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      type: "quiz",
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 4,
    });
    await sleep(30);
    assert.equal(store.get().question.status, "ready");
    assert.equal(store.get().question.number, 1);

    // START_QUESTION id 2 carries title + choices[].correct; engine must answer choice 1 immediately.
    sendWire(mock, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      type: "quiz",
      title: "Which planet is hottest?",
      description: "",
      timeAvailable: 20000,
      timeRemaining: 19800,
      numberOfChoices: 4,
      choices: choicesOf(1, ["Mercury", "Venus", "Earth", "Mars"]),
    });
    const answerPacket = await mock.waitForPacket((packet) => packet?.id === 45);
    const answerContent = JSON.parse(answerPacket.content);
    assert.deepEqual(answerContent, { type: "quiz", choice: 1, questionIndex: 0 });

    await sleep(40);
    const active = store.get();
    assert.equal(active.question.status, "active");
    assert.equal(active.question.text, "Which planet is hottest?");
    assert.deepEqual(active.question.correct, [1]);
    assert.deepEqual(active.question.choices.map((choice) => choice.text), ["Mercury", "Venus", "Earth", "Mars"]);
    assert.equal(active.question.source, "live");
    assert.equal(active.question.blockIndex, 0);
    assert.equal(active.stats.answersSent, 1);
    assert.equal(active.main.lastChoice, 1);
    assert.equal(active.oracle.loaded, true);
    assert.equal(active.oracle.source, "live");
    assert.deepEqual(active.oracle.questions[0].correct, [1]);
    assert.equal(active.oracle.questions[0].text, "Which planet is hottest?");

    // REVEAL_ANSWER id 8 (hasAnswer true) scores the answer.
    sendWire(mock, 8, {
      hasAnswer: true,
      correctChoices: [1],
      isCorrect: true,
      choice: 1,
      totalScore: 947,
      rank: 1,
      type: "quiz",
    });
    await sleep(40);
    const revealed = store.get();
    assert.equal(revealed.question.status, "revealed");
    assert.equal(revealed.main.score, 947);
    assert.equal(revealed.main.rank, 1);
    assert.equal(revealed.main.lastCorrect, true);
    assert.equal(revealed.main.correctCount, 1);

    // PLAY_AGAIN id 5 returns the console to the lobby.
    sendWire(mock, 5, {});
    await sleep(40);
    const reset = store.get();
    assert.equal(reset.target.status, "lobby");
    assert.equal(reset.question.status, "idle");

    // Second block: START_QUESTION id 2 only (key on the start packet itself).
    sendWire(mock, 2, {
      gameBlockIndex: 1,
      questionIndex: 1,
      totalGameBlockCount: 2,
      type: "quiz",
      title: "2 + 2?",
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 4,
      choices: choicesOf(3, ["3", "4", "5", "22"]),
    });
    const secondAnswer = await mock.waitForPacket(
      (packet) => packet?.id === 45 && JSON.parse(packet.content).questionIndex === 1
    );
    assert.equal(JSON.parse(secondAnswer.content).choice, 3);
    await sleep(40);
    assert.equal(store.get().question.source, "live");
    assert.equal(store.get().stats.answersSent, 2);
  } finally {
    engine.closingMain = true;
    session.close();
    engine.shutdown();
    await mock.close();
  }
});
