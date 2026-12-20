// Public-quiz key adoption tests: live Kahoot question packets no longer carry `correct`
// flags — the key comes from the public quiz API once the quiz UUID is known (game over /
// START_QUIZ) or matched from cache/library by the question fingerprint.

import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

import { KahootSession } from "../server/kahoot/session.js";
import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";
import { startMockKahoot } from "./helpers/mockKahoot.js";

const PIN = "1234567";
const QUIZ_UUID = "0888b5e3-3047-47f7-a0ea-de955f9d099b";
const OTHER_UUID = "7dce399d-bfb9-4aa5-b027-0bf1b9a1e806";
const QUIZ_TITLE = "Sports Team Quiz";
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

/**
 * One live-wire `/service/player` frame: numeric id, type "message", JSON-string content.
 *
 * @param {object} mock Mock handle.
 * @param {number} id Numeric player message id.
 * @param {unknown} content Parsed content to serialize.
 */
function sendWire(mock, id, content) {
  mock.emit({ id, type: "message", content: JSON.stringify(content) }, PLAYER_CHANNEL);
}

/** Live question choices never carry `correct` on this protocol version. */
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

const SPORTS_QUIZ = makeQuiz({
  questions: [
    {
      text: "Name the sports team",
      choices: ["Chicago Bears", "Vancouver Grizzlies", "Washington Cougars", "Chicago Cubs"],
      correct: 0,
    },
    {
      text: "Second question",
      choices: ["Mercury", "Venus", "Earth", "Mars"],
      correct: 2,
    },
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

test("game-over quiz UUID is fetched from the public API and answers the next game from cache", { timeout: 15000 }, async () => {
  const mock1 = await startMockKahoot({ pin: PIN });
  const fetchCalls = [];
  const searchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      if (uuid !== QUIZ_UUID) throw new Error("unexpected quiz id " + uuid);
      return SPORTS_QUIZ;
    },
    searchQuizzesImpl: async (query) => {
      searchCalls.push(query);
      return [];
    },
  });

  let session1;
  let session2;
  let mock2;
  try {
    session1 = await joinSession(mock1);
    engine.mainSession = session1;
    engine.wireMain(session1);

    // Fresh game start: START_QUIZ has only firstGameBlockData and block count, no quiz UUID.
    const liveSportChoices = SPORTS_QUIZ.questions[0].choices.map((choice) => choice.text);
    sendWire(mock1, 9, {
      totalGameBlockCount: 2,
      firstGameBlockData: { type: "quiz", choices: liveChoices(liveSportChoices) },
    });
    sendWire(mock1, 1, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 20000,
      numberOfChoices: 4,
      type: "quiz",
      title: SPORTS_QUIZ.questions[0].text,
      choices: liveChoices(liveSportChoices),
    });
    sendWire(mock1, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 19800,
      numberOfChoices: 4,
      type: "quiz",
      title: SPORTS_QUIZ.questions[0].text,
      choices: liveChoices(liveSportChoices),
    });
    await sleep(120);

    // No correct flags on the wire -> no answer and no invented key.
    assert.equal(mock1.packets.some((record) => record.data?.id === 45), false);
    assert.equal(store.get().question.status, "active");
    assert.deepEqual(store.get().question.correct, []);
    assert.equal(store.get().question.source, "none");
    assert.equal(store.get().target.status, "live");
    assert.equal(store.get().stats.answersSent, 0);
    assert.equal(searchCalls.length, 2, "library search: once at GET_READY, one active-phase retry at START_QUESTION");

    // REVEAL_RANKING ends the game and carries quizId + quizTitle.
    sendWire(mock1, 13, { quizId: QUIZ_UUID, quizTitle: QUIZ_TITLE, totalScore: 321, rank: 10 });
    await until(() => store.get().oracle.loaded === true && fetchCalls.length === 1);

    const afterGame = store.get();
    assert.deepEqual(fetchCalls, [QUIZ_UUID]);
    assert.equal(afterGame.oracle.source, "api");
    assert.equal(afterGame.oracle.quizId, QUIZ_UUID);
    assert.equal(afterGame.oracle.title, QUIZ_TITLE);
    assert.equal(afterGame.oracle.questions.length, 2);
    assert.deepEqual(afterGame.oracle.questions[0].correct, [0]);
    assert.equal(afterGame.target.quizId, QUIZ_UUID);
    assert.equal(afterGame.target.status, "ended");
    assert.equal(afterGame.stats.answersSent, 0);

    // Next game (new target): active quiz key is cleared, cache survives.
    engine.closingMain = true;
    session1.close();
    await mock1.close();
    engine.closingMain = false;
    engine.resetQuizState();
    store.patch({
      target: { pin: PIN, status: "lobby", quizId: null, quizTitle: null, questionCount: 0 },
      question: { blockIndex: null, questionIndex: null, number: 0, total: 0, text: "", choices: [], correct: [], status: "idle", source: "none" },
      main: { connected: false, name: "", playerId: null, score: 0, rank: null, streak: 0, lastChoice: null, lastCorrect: null, correctCount: 0, wrongCount: 0 },
      stats: { botsAlive: 0, botsTotal: 0, answersSent: 0, correct: 0, wrong: 0, accuracy: 0, avgLatency: 0, questionsSeen: 0 },
      oracle: { loaded: false, quizId: null, title: "", questionCount: 0, source: "none", questions: [] },
    });

    mock2 = await startMockKahoot({ pin: PIN });
    session2 = await joinSession(mock2);
    engine.mainSession = session2;
    engine.wireMain(session2);

    // Same quiz replayed (even without a quizId in the first packet): fingerprint hits cache.
    sendWire(mock2, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 19900,
      numberOfChoices: 4,
      type: "quiz",
      title: SPORTS_QUIZ.questions[0].text + ".", // live titles sometimes carry punctuation
      choices: liveChoices(liveSportChoices), // live titles sometimes carry punctuation
    });
    const answerPacket = await mock2.waitForPacket((packet) => packet?.id === 45);
    const answer = JSON.parse(answerPacket.content);
    assert.deepEqual(answer, { type: "quiz", choice: 0, questionIndex: 0 });
    assert.equal(answerPacket.type, "message");
    assert.equal(Number(answerPacket.gameid), Number(PIN));
    assert.equal(answerPacket.host, "kahoot.it");

    await until(() => store.get().stats.answersSent === 1);
    const live = store.get();
    assert.deepEqual(live.question.correct, [0]);
    assert.equal(live.question.source, "index");
    assert.equal(live.main.lastChoice, 0);
    assert.equal(live.oracle.loaded, true);
    assert.equal(live.oracle.source, "api");
    assert.equal(fetchCalls.length, 1, "cached quiz is not fetched again");
    assert.equal(searchCalls.length, 2, "cache hit skips the library search");

    // REVEAL_ANSWER scores the answered block against the live reveal.
    sendWire(mock2, 8, {
      hasAnswer: true,
      correctChoices: [0],
      isCorrect: true,
      choice: 0,
      totalScore: 947,
      rank: 1,
      type: "quiz",
    });
    await until(() => store.get().question.status === "revealed");
    const revealed = store.get();
    assert.equal(revealed.main.score, 947);
    assert.equal(revealed.main.rank, 1);
    assert.equal(revealed.main.lastCorrect, true);
    assert.equal(revealed.main.correctCount, 1);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session1?.close(); } catch {}
    try { session2?.close(); } catch {}
    await mock1.close();
    if (mock2) await mock2.close();
  }
});

test("unknown live quiz is matched by question fingerprint through search and answers in live choice order", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const fetchCalls = [];
  const searchCalls = [];
  const otherQuiz = makeQuiz({
    quizId: OTHER_UUID,
    title: "Unrelated quiz",
    questions: [
      { text: "Something else", choices: ["One", "Two", "Three", "Four"], correct: 1 },
      { text: "Another thing", choices: ["Five", "Six", "Seven", "Eight"], correct: 3 },
    ],
  });
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      await sleep(10);
      return uuid === QUIZ_UUID ? SPORTS_QUIZ : otherQuiz;
    },
    searchQuizzesImpl: async (query) => {
      searchCalls.push(query);
      return [
        { uuid: OTHER_UUID, title: otherQuiz.title },
        { uuid: QUIZ_UUID, title: QUIZ_TITLE },
      ];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    // Live choice order differs from the quiz's order: correct text "Chicago Bears" sits at live index 2.
    const reorderedLive = ["Chicago Cubs", "Washington Cougars", "Chicago Bears", "Vancouver Grizzlies"];
    sendWire(mock, 2, {
      gameBlockIndex: 0,
      questionIndex: 0,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 19900,
      numberOfChoices: 4,
      type: "quiz",
      title: "Name the sports team.",
      choices: liveChoices(reorderedLive),
    });
    const answerPacket = await mock.waitForPacket((packet) => packet?.id === 45);
    const answer = JSON.parse(answerPacket.content);
    assert.deepEqual(answer, { type: "quiz", choice: 2, questionIndex: 0 });

    await until(() => store.get().stats.answersSent === 1);
    const first = store.get();
    assert.deepEqual(first.question.correct, [2], "correct index mapped onto the live choice order");
    assert.deepEqual(first.question.choices.map((choice) => choice.text), reorderedLive);
    assert.equal(first.question.source, "index");
    assert.equal(first.oracle.source, "api");
    assert.equal(first.oracle.quizId, QUIZ_UUID);
    assert.equal(first.oracle.title, QUIZ_TITLE);
    assert.equal(first.oracle.questions.length, 2);
    assert.equal(searchCalls.length, 1);
    assert.deepEqual(fetchCalls.slice().sort(), [QUIZ_UUID, OTHER_UUID].sort());

    // Second block answers directly from the loaded key; no second search/fetch.
    sendWire(mock, 2, {
      gameBlockIndex: 1,
      questionIndex: 1,
      totalGameBlockCount: 2,
      timeAvailable: 20000,
      timeRemaining: 19900,
      numberOfChoices: 4,
      type: "quiz",
      title: "Second question",
      choices: liveChoices(["Mercury", "Venus", "Earth", "Mars"]),
    });
    const secondPacket = await mock.waitForPacket(
      (packet) => packet?.id === 45 && JSON.parse(packet.content).questionIndex === 1
    );
    assert.deepEqual(JSON.parse(secondPacket.content), { type: "quiz", choice: 2, questionIndex: 1 });
    await until(() => store.get().stats.answersSent === 2);
    assert.equal(searchCalls.length, 1);
    assert.equal(fetchCalls.length, 2);
    assert.equal(store.get().question.source, "index");
    assert.deepEqual(store.get().question.correct, [2]);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("ghost-answer feed names the quiz UUID from gameApiId and answers the open block", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const GAME_API_ID = "4faa4c53-bd24-4bb5-b06e-7b7dc809d164";
  const feedCalls = [];
  const fetchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      if (uuid !== QUIZ_UUID) throw new Error("unexpected quiz id " + uuid);
      return SPORTS_QUIZ;
    },
    searchQuizzesImpl: async () => [],
    fetchGameAnswersImpl: async (gameApiId) => {
      feedCalls.push(gameApiId);
      // The feed is empty until the first answer is recorded; an ungraded (e.g. timeout)
      // record still repeats the quiz UUID as `kahootId`.
      return [
        { kahootId: QUIZ_UUID, blockIndex: 0, choiceIndex: null, isCorrect: null, nickname: "", type: "content" },
      ];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    // Recovery snapshot mid-question: only gameApiId + block timing, no quiz UUID, no choices.
    sendWire(mock, 17, {
      gameApiId: GAME_API_ID,
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 19500,
        numberOfChoices: 4,
        type: "quiz",
      },
    });

    const answerPacket = await mock.waitForPacket((packet) => packet?.id === 45, 4000);
    assert.deepEqual(JSON.parse(answerPacket.content), { type: "quiz", choice: 0, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);

    const live = store.get();
    assert.equal(feedCalls.length >= 1, true);
    assert.equal(feedCalls[0], GAME_API_ID, "poll hit the gameplay feed for this gameApiId");
    assert.deepEqual(fetchCalls, [QUIZ_UUID], "quiz UUID came from the feed's kahootId");
    assert.equal(live.oracle.loaded, true);
    assert.equal(live.oracle.quizId, QUIZ_UUID);
    assert.equal(live.oracle.title, QUIZ_TITLE);
    assert.equal(live.target.quizId, QUIZ_UUID);
    assert.deepEqual(live.question.correct, [0]);
    assert.equal(live.question.source, "index");
    assert.equal(live.main.lastChoice, 0);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("ghost-answer feed graded choiceIndex answers a block when the quiz key fetch fails", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const GAME_API_ID = "f394c9e0-f709-436b-8123-3129899493f2";
  const feedCalls = [];
  const fetchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      throw new Error("quiz is not public");
    },
    searchQuizzesImpl: async () => [],
    fetchGameAnswersImpl: async (gameApiId) => {
      feedCalls.push(gameApiId);
      // Another player answered correctly: choiceIndex 2 in the live choice order.
      return [
        { kahootId: OTHER_UUID, blockIndex: 0, choiceIndex: 2, isCorrect: true, nickname: "ghost", type: "quiz" },
      ];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 17, {
      gameApiId: GAME_API_ID,
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 19500,
        numberOfChoices: 4,
        type: "quiz",
      },
    });

    const answerPacket = await mock.waitForPacket((packet) => packet?.id === 45, 4000);
    assert.deepEqual(JSON.parse(answerPacket.content), { type: "quiz", choice: 2, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);

    const live = store.get();
    assert.equal(feedCalls[0], GAME_API_ID);
    assert.deepEqual(fetchCalls, [OTHER_UUID], "the quiz UUID was tried once");
    assert.equal(live.oracle.loaded, false);
    assert.deepEqual(live.question.correct, [2]);
    assert.equal(live.question.source, "learned");
    assert.equal(live.main.lastChoice, 2);

    // A UUID whose key fetch failed is not re-fetched on later feed polls.
    await sleep(900);
    assert.deepEqual(fetchCalls, [OTHER_UUID]);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("game feed names an unlisted quiz UUID from gameApiId and answers the open block", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const GAME_API_ID = "4faa4c53-bd24-4bb5-b06e-7b7dc809d164";
  const feedCalls = [];
  const fetchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      if (uuid !== QUIZ_UUID) throw new Error("unexpected quiz id " + uuid);
      return SPORTS_QUIZ;
    },
    searchQuizzesImpl: async () => [],
    fetchGameAnswersImpl: async (gameApiId) => {
      feedCalls.push(gameApiId);
      return [
        // A recorded non-answer still names the quiz UUID; no graded choice here so only
        // the public quiz fetch can supply the key.
        { kahootId: QUIZ_UUID, blockIndex: 0, choiceIndex: null, isCorrect: null, nickname: "", type: "content" },
      ];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    // Join mid-question: recovery state 3 has the gameApiId but no choices and no key.
    sendWire(mock, 17, {
      gameApiId: GAME_API_ID,
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 19500,
        numberOfChoices: 4,
        type: "quiz",
      },
    });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: 0, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);

    const state = store.get();
    assert.equal(feedCalls[0], GAME_API_ID);
    assert.deepEqual(fetchCalls, [QUIZ_UUID]);
    assert.equal(state.oracle.loaded, true);
    assert.equal(state.oracle.quizId, QUIZ_UUID);
    assert.equal(state.oracle.title, QUIZ_TITLE);
    assert.equal(state.target.quizId, QUIZ_UUID);
    assert.equal(state.question.source, "index");
    assert.deepEqual(state.question.correct, [0]);
    assert.equal(state.main.lastChoice, 0);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});

test("game feed graded answers cover a block while the public quiz key is unavailable", { timeout: 15000 }, async () => {
  const mock = await startMockKahoot({ pin: PIN });
  const GAME_API_ID = "f394c9e0-f709-436b-8123-3129899493f2";
  const feedCalls = [];
  const fetchCalls = [];
  const { store, engine } = createEngine({
    fetchQuizImpl: async (uuid) => {
      fetchCalls.push(uuid);
      throw new Error("quiz is not public");
    },
    searchQuizzesImpl: async () => [],
    fetchGameAnswersImpl: async (gameApiId) => {
      feedCalls.push(gameApiId);
      return [
        { kahootId: OTHER_UUID, blockIndex: 0, choiceIndex: 2, isCorrect: true, nickname: "ghost", type: "quiz" },
      ];
    },
  });
  let session;
  try {
    session = await joinSession(mock);
    engine.mainSession = session;
    engine.wireMain(session);

    sendWire(mock, 17, {
      gameApiId: GAME_API_ID,
      state: 3,
      data: {
        gameBlockIndex: 0,
        questionIndex: 0,
        totalGameBlockCount: 2,
        timeAvailable: 20000,
        timeRemaining: 19500,
        numberOfChoices: 4,
        type: "quiz",
      },
    });

    const packet = await mock.waitForPacket((p) => p?.id === 45, 4000);
    assert.deepEqual(JSON.parse(packet.content), { type: "quiz", choice: 2, questionIndex: 0 });
    await until(() => store.get().stats.answersSent === 1);

    const state = store.get();
    assert.equal(feedCalls[0], GAME_API_ID);
    assert.deepEqual(fetchCalls, [OTHER_UUID]);
    assert.equal(state.oracle.loaded, false);
    assert.equal(state.question.source, "learned");
    assert.deepEqual(state.question.correct, [2]);
    assert.equal(state.main.lastChoice, 2);

    // A UUID the public API does not serve is attempted once, not on every feed poll.
    await sleep(900);
    assert.deepEqual(fetchCalls, [OTHER_UUID]);
  } finally {
    engine.closingMain = true;
    engine.shutdown();
    try { session?.close(); } catch {}
    await mock.close();
  }
});
