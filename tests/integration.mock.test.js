// Integration test: KahootSession plays a full game against the local mock Kahoot server.
// Implements ARCHITECTURE.md "Test fixtures" (agent 20).

import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const TEST_TIMEOUT_MS = 10000;
const EVENT_TIMEOUT_MS = 3000;
const PIN = "1234567";

/**
 * Resolve with the next payload emitted under `eventName`, rejecting on timeout.
 *
 * @param {import("node:events").EventEmitter} emitter Session under test.
 * @param {string} eventName Event to await.
 * @param {number} [timeoutMs] Wait budget.
 * @returns {Promise<any>} Event payload.
 */
function nextEvent(emitter, eventName, timeoutMs = EVENT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(eventName, onEvent);
      reject(new Error('timed out after ' + timeoutMs + 'ms waiting for "' + eventName + '"'));
    }, timeoutMs);
    timer.unref?.();
    function onEvent(payload) {
      clearTimeout(timer);
      resolve(payload);
    }
    emitter.once(eventName, onEvent);
  });
}

test("KahootSession joins, answers, and follows a full mock game", { timeout: TEST_TIMEOUT_MS }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const session = new KahootSession({
    pin: PIN,
    name: "spectre-test",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });

  try {
    const joined = await session.join();
    assert.equal(typeof joined.sessionId, "string");
    assert.ok(joined.sessionId.length >= 16, "session id must be a UUID-shaped string");
    assert.equal(joined.gameserver, "mock");
    assert.equal(typeof joined.reserveAt, "number", "join reports the reserve timestamp");
    assert.ok(Math.abs(joined.reserveAt - Date.now()) < 5000, "reserveAt is an epoch-ms timestamp");
    assert.equal(session.reserveAt, joined.reserveAt, "session exposes the same reserveAt");

    const login = await mock.waitForPacket("login", EVENT_TIMEOUT_MS);
    assert.equal(login.type, "login");
    assert.equal(login.name, "spectre-test");
    assert.equal(Number(login.gameid), Number(PIN));
    assert.equal(login.id, undefined, "login must not carry an id field");
    assert.equal(Object.hasOwn(login, "id"), false);
    const loginContent = JSON.parse(login.content);
    assert.equal(typeof loginContent.device.userAgent, "string");
    assert.ok(loginContent.device.userAgent.length > 0, "login must report a user agent");

    const nameratorAck = await mock.waitForPacket((packet) => packet?.id === 16, EVENT_TIMEOUT_MS);
    assert.equal(nameratorAck.id, 16);
    assert.equal(nameratorAck.type, "message");
    assert.equal(JSON.parse(nameratorAck.content).usingNamerator, false);

    const loginIndex = mock.packets.findIndex((record) => record.data?.type === "login");
    const ackIndex = mock.packets.findIndex((record) => record.data?.id === 16);
    assert.notEqual(loginIndex, -1);
    assert.ok(ackIndex > loginIndex, "namerator ack must be published after loginResponse");

    const readyPromise = nextEvent(session, "questionReady");
    mock.emit({
      type: "question_ready",
      content: { gameBlockIndex: 4, totalGameBlockCount: 5, timeAvailable: 20000, numberOfChoices: 4, questionIndex: 4 },
    });
    const ready = await readyPromise;
    assert.equal(ready.gameBlockIndex, 4);
    assert.equal(ready.totalGameBlockCount, 5);
    assert.equal(ready.numberOfChoices, 4);

    const startPromise = nextEvent(session, "questionStart");
    mock.emit({
      type: "question_start",
      content: { gameBlockIndex: 4, totalGameBlockCount: 5, timeRemaining: 20000, timeAvailable: 20000, numberOfChoices: 4, questionIndex: 4 },
    });
    const started = await startPromise;
    assert.equal(started.gameBlockIndex, 4);
    assert.equal(started.numberOfChoices, 4);

    await session.answer(2, 4);
    const answer = await mock.waitForPacket((packet) => packet?.id === 45, EVENT_TIMEOUT_MS);
    assert.equal(answer.id, 45);
    assert.equal(answer.type, "message");
    assert.equal(Number(answer.gameid), Number(PIN));
    const answerContent = JSON.parse(answer.content);
    assert.equal(answerContent.choice, 2);
    assert.equal(answerContent.questionIndex, 4);

    const endPromise = nextEvent(session, "questionEnd");
    mock.emit({
      type: "question_end",
      content: { rank: 1, totalScore: 900, isCorrect: true, correctChoices: [2] },
    });
    const ended = await endPromise;
    assert.deepEqual(ended.correctChoices, [2]);
    assert.equal(ended.isCorrect, true);

    const overPromise = nextEvent(session, "gameOver");
    mock.emit({
      type: "game_over",
      content: {
        rank: 1,
        quizTitle: "Mock Quiz",
        quizId: "mock-quiz",
        correctCount: 1,
        incorrectCount: 0,
        totalScore: 900,
      },
    });
    const over = await overPromise;
    assert.equal(over.rank, 1);
    assert.equal(over.quizTitle, "Mock Quiz");
    assert.equal(over.totalScore, 900);
  } finally {
    session.close();
    await mock.close();
  }
});

test("a rejected login fails the join and closes the session", { timeout: TEST_TIMEOUT_MS }, async () => {
  const mock = await startMockKahoot({ pin: PIN, loginError: "NONEXISTING_SESSION" });
  const session = new KahootSession({
    pin: PIN,
    name: "spectre-test",
    reserveBase: mock.url,
    cometdBase: mock.wsUrl,
    WebSocketImpl: WebSocket,
    wsOptions: {},
  });
  const events = [];
  session.on("login", () => events.push("login"));
  session.on("close", () => events.push("close"));

  try {
    await assert.rejects(
      () => session.join(),
      (error) => error?.code === "SESSION_CLOSED" && /NONEXISTING_SESSION/.test(error.message),
    );
    assert.equal(session.connected, false);
    assert.deepEqual(events, ["close"], "a rejected login emits no login event and closes the session");
  } finally {
    session.close();
    await mock.close();
  }
});
