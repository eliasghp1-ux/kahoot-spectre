// tests/oracle.test.js — unit tests for the public Kahoot REST oracle: normalizeQuiz, fetchQuiz, searchQuizzes, resolvePin.
// Covers ARCHITECTURE.md §7 (answer-key oracle); every HTTP call uses a mock fetch, never the real network.

import test from "node:test";
import assert from "node:assert/strict";

import { normalizeQuiz, fetchQuiz, searchQuizzes, resolvePin } from "../server/kahoot/oracle.js";

const QUIZ_UUID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const SECOND_UUID = "11111111-2222-4333-8444-555555555555";
const THIRD_UUID = "9f8e7d6c-5b4a-4382-9170-6f5e4d3c2b1a";

/**
 * @param {unknown} body Value returned by `response.json()`.
 * @param {number} [status]
 * @returns {{ ok: boolean, status: number, json: () => Promise<unknown> }}
 */
function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

/**
 * Raw quiz payload shaped like `GET https://play.kahoot.it/rest/kahoots/{uuid}`.
 * Includes a standard quiz question, a true/false question, a survey, and a text-keyed choice question.
 *
 * @returns {object}
 */
function makeQuizFixture() {
  return {
    uuid: QUIZ_UUID,
    title: "  SPECTRE Basics  ",
    questions: [
      {
        type: "quiz",
        question: "  Which port does SPECTRE bind?  ",
        time: 20000,
        choices: [
          { answer: " 4242 ", correct: true },
          { answer: "8080", correct: false },
          { answer: "3000" },
          { answer: "9000", correct: "true" },
        ],
      },
      {
        type: "true_false",
        question: "Kahoot surveys mark a correct answer.",
        time: 10000,
        choices: [
          { answer: "True", correct: false },
          { answer: "False", correct: true },
        ],
      },
      {
        type: "survey",
        question: "How is the signal tonight?",
        time: 30000,
        choices: [
          { answer: "Clean", correct: false },
          { text: "  Noisy  ", correct: true },
        ],
      },
      {
        type: "quiz",
        question: "Fallback choice text",
        time: 15000,
        choices: [
          { text: "  From text field  ", correct: true },
          { answer: "From answer field", correct: false },
        ],
      },
    ],
  };
}

test("normalizeQuiz maps quiz, true/false, and survey questions into the normalized shape", () => {
  const normalized = normalizeQuiz(makeQuizFixture());

  assert.deepEqual(normalized, {
    quizId: QUIZ_UUID,
    title: "SPECTRE Basics",
    questionCount: 4,
    questions: [
      {
        index: 0,
        type: "quiz",
        text: "Which port does SPECTRE bind?",
        time: 20000,
        choices: [
          { index: 0, text: "4242", correct: true },
          { index: 1, text: "8080", correct: false },
          { index: 2, text: "3000", correct: false },
          { index: 3, text: "9000", correct: false },
        ],
        correct: [0],
      },
      {
        index: 1,
        type: "true_false",
        text: "Kahoot surveys mark a correct answer.",
        time: 10000,
        choices: [
          { index: 0, text: "True", correct: false },
          { index: 1, text: "False", correct: true },
        ],
        correct: [1],
      },
      {
        index: 2,
        type: "survey",
        text: "How is the signal tonight?",
        time: 30000,
        choices: [
          { index: 0, text: "Clean", correct: false },
          { index: 1, text: "Noisy", correct: true },
        ],
        correct: [],
      },
      {
        index: 3,
        type: "quiz",
        text: "Fallback choice text",
        time: 15000,
        choices: [
          { index: 0, text: "From text field", correct: true },
          { index: 1, text: "From answer field", correct: false },
        ],
        correct: [0],
      },
    ],
  });
});

test("normalizeQuiz falls back to 'Untitled quiz', null quizId, and default question time", () => {
  assert.deepEqual(normalizeQuiz({ questions: [] }), {
    quizId: null,
    title: "Untitled quiz",
    questionCount: 0,
    questions: [],
  });

  const normalized = normalizeQuiz({
    quizId: SECOND_UUID,
    title: "   ",
    questions: [{ text: "  Only the text key  ", choices: [] }],
  });

  assert.equal(normalized.quizId, SECOND_UUID);
  assert.equal(normalized.title, "Untitled quiz");
  assert.deepEqual(normalized.questions, [
    { index: 0, type: "quiz", text: "Only the text key", time: 20000, choices: [], correct: [] },
  ]);
});

test("normalizeQuiz throws QUIZ_NOT_FOUND for missing or invalid payloads", () => {
  const invalidPayloads = [
    null,
    undefined,
    "not an object",
    42,
    [],
    {},
    { questions: null },
    { questions: "nope" },
    { questions: { 0: { question: "object, not array" } } },
    { questions: [null] },
  ];

  for (const payload of invalidPayloads) {
    assert.throws(
      () => normalizeQuiz(payload),
      (error) => {
        assert.equal(error.code, "QUIZ_NOT_FOUND");
        return true;
      },
    );
  }
});

test("fetchQuiz requests the quiz endpoint with browser UA and returns the normalized quiz", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(makeQuizFixture());
  };

  const normalized = await fetchQuiz(`  ${QUIZ_UUID}  `, { fetchImpl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://play.kahoot.it/rest/kahoots/${QUIZ_UUID}`);
  assert.equal(calls[0].init.method, "GET");
  assert.match(calls[0].init.headers["User-Agent"], /Chrome\/\d+/);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(normalized.quizId, QUIZ_UUID);
  assert.equal(normalized.title, "SPECTRE Basics");
  assert.equal(normalized.questionCount, 4);
  assert.deepEqual(normalized.questions[0].correct, [0]);
  assert.deepEqual(normalized.questions[2].correct, []);
});

test("fetchQuiz backfills quizId from the requested UUID when the payload omits it", async () => {
  const payload = makeQuizFixture();
  delete payload.uuid;
  delete payload.quizId;

  const normalized = await fetchQuiz(QUIZ_UUID, { fetchImpl: async () => jsonResponse(payload) });

  assert.equal(normalized.quizId, QUIZ_UUID);
  assert.equal(normalized.questionCount, 4);
});

test("fetchQuiz throws QUIZ_NOT_FOUND on HTTP 404", async () => {
  await assert.rejects(
    fetchQuiz(QUIZ_UUID, { fetchImpl: async () => jsonResponse({ error: "not found" }, 404) }),
    (error) => {
      assert.equal(error.code, "QUIZ_NOT_FOUND");
      assert.equal(error.status, 404);
      return true;
    },
  );
});

test("fetchQuiz throws ORACLE_HTTP with the response status on non-200", async () => {
  await assert.rejects(
    fetchQuiz(QUIZ_UUID, { fetchImpl: async () => jsonResponse({ error: "unavailable" }, 503) }),
    (error) => {
      assert.equal(error.code, "ORACLE_HTTP");
      assert.equal(error.status, 503);
      return true;
    },
  );
});

test("fetchQuiz throws QUIZ_NOT_FOUND when a 200 body is not valid JSON", async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      throw new SyntaxError("Unexpected token < in JSON");
    },
  });

  await assert.rejects(
    fetchQuiz(QUIZ_UUID, { fetchImpl }),
    (error) => {
      assert.equal(error.code, "QUIZ_NOT_FOUND");
      return true;
    },
  );
});

test("fetchQuiz wraps network failures as ORACLE_HTTP with status 0", async () => {
  const failingFetch = async () => {
    throw new TypeError("fetch failed");
  };

  await assert.rejects(
    fetchQuiz(QUIZ_UUID, { fetchImpl: failingFetch }),
    (error) => {
      assert.equal(error.code, "ORACLE_HTTP");
      assert.equal(error.status, 0);
      return true;
    },
  );
});

test("fetchQuiz rejects non-UUID input before calling fetch", async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return jsonResponse(makeQuizFixture());
  };

  const invalidIds = [
    "",
    "   ",
    "not-a-uuid",
    "a1b2c3d4e5f64a7b8c9d0e1f2a3b4c5d",
    "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5g",
    "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d-extra",
    "../../rest/kahoots",
    null,
    undefined,
    12345,
  ];

  for (const invalidId of invalidIds) {
    await assert.rejects(
      fetchQuiz(invalidId, { fetchImpl }),
      (error) => {
        assert.equal(error.code, "INVALID_QUIZ_ID");
        assert.equal(error.status, 400);
        return true;
      },
    );
  }
  assert.equal(fetchCalls, 0);
});

test("fetchQuiz aborts a hanging request after timeoutMs and throws ORACLE_TIMEOUT", async () => {
  const hangingFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const abortError = new Error("This operation was aborted");
        abortError.name = "AbortError";
        reject(abortError);
      });
    });

  await assert.rejects(
    fetchQuiz(QUIZ_UUID, { fetchImpl: hangingFetch, timeoutMs: 15 }),
    (error) => {
      assert.equal(error.code, "ORACLE_TIMEOUT");
      return true;
    },
  );
});

test("searchQuizzes maps entities[].card and sends the encoded query plus default limit", async () => {
  const calls = [];
  const body = {
    entities: [
      {
        card: {
          uuid: QUIZ_UUID,
          title: "  Signal 101  ",
          description: "  Deep space trivia  ",
          cover: "https://media.kahoot.it/cover.png",
        },
      },
      { card: { uuid: SECOND_UUID, title: "No Description" } },
      { notACard: true },
      null,
    ],
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(body);
  };

  const results = await searchQuizzes("  space race  ", { fetchImpl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://create.kahoot.it/rest/kahoots?query=space%20race&limit=8");
  assert.equal(calls[0].init.method, "GET");
  assert.match(calls[0].init.headers["User-Agent"], /Chrome\/\d+/);
  assert.deepEqual(results, [
    {
      uuid: QUIZ_UUID,
      title: "Signal 101",
      description: "Deep space trivia",
      cover: "https://media.kahoot.it/cover.png",
    },
    { uuid: SECOND_UUID, title: "No Description", description: "", cover: null },
  ]);
});

test("searchQuizzes honors a custom limit", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse({ entities: [] });
  };

  const results = await searchQuizzes("ghosts", { limit: 3, fetchImpl });

  assert.deepEqual(results, []);
  assert.deepEqual(calls, ["https://create.kahoot.it/rest/kahoots?query=ghosts&limit=3"]);
});

test("searchQuizzes returns [] for empty queries without fetching, and for empty entity lists", async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return jsonResponse({ entities: [] });
  };

  assert.deepEqual(await searchQuizzes("", { fetchImpl }), []);
  assert.deepEqual(await searchQuizzes("   ", { fetchImpl }), []);
  assert.equal(fetchCalls, 0);

  assert.deepEqual(await searchQuizzes("nothing matches", { fetchImpl }), []);
  assert.equal(fetchCalls, 1);

  assert.deepEqual(
    await searchQuizzes("missing entities key", { fetchImpl: async () => jsonResponse({}) }),
    [],
  );
});

test("searchQuizzes throws ORACLE_HTTP on non-200", async () => {
  await assert.rejects(
    searchQuizzes("kahoot", { fetchImpl: async () => jsonResponse({ message: "slow down" }, 429) }),
    (error) => {
      assert.equal(error.code, "ORACLE_HTTP");
      assert.equal(error.status, 429);
      return true;
    },
  );
});

test("resolvePin deep-scans nested JSON for the first UUID-shaped string and title-like string", async () => {
  const calls = [];
  const body = {
    challenge: {
      quiz: {
        meta: { lang: "en", tags: ["signal", "oracle"] },
        uuid: QUIZ_UUID,
        title: "  Deep Scan Quiz  ",
      },
      pin: "1234567",
      session: { name: "later-name-ignored" },
    },
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(body);
  };

  const resolved = await resolvePin(1234567, { fetchImpl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://kahoot.it/rest/challenges/pin/1234567");
  assert.equal(calls[0].init.method, "GET");
  assert.match(calls[0].init.headers["User-Agent"], /Chrome\/\d+/);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.deepEqual(resolved, { quizId: QUIZ_UUID, title: "Deep Scan Quiz" });
});

test("resolvePin scans arrays, embedded UUID text, and a quizTitle key", async () => {
  const body = {
    payload: {
      items: [{ meta: { deep: [{ ref: `urn:kahoot:${THIRD_UUID}` }] } }],
      quizTitle: "Buried In Arrays",
    },
  };
  const fetchImpl = async () => jsonResponse(body);

  assert.deepEqual(await resolvePin("7654321", { fetchImpl }), {
    quizId: THIRD_UUID,
    title: "Buried In Arrays",
  });
});

test("resolvePin accepts a UUID-shaped object key and a name key", async () => {
  const body = { cache: { [SECOND_UUID]: { name: "Keyed Quiz" } } };
  const fetchImpl = async () => jsonResponse(body);

  assert.deepEqual(await resolvePin("111222", { fetchImpl }), {
    quizId: SECOND_UUID,
    title: "Keyed Quiz",
  });
});

test("resolvePin returns a null title when only a UUID is present", async () => {
  const fetchImpl = async () => jsonResponse({ result: { quiz: { uuid: QUIZ_UUID } } });

  assert.deepEqual(await resolvePin("123456", { fetchImpl }), { quizId: QUIZ_UUID, title: null });
});

test("resolvePin returns null for 400 and 404 responses", async () => {
  for (const status of [400, 404]) {
    const result = await resolvePin("123456", {
      fetchImpl: async () => jsonResponse({ error: "no such pin" }, status),
    });
    assert.equal(result, null);
  }
});

test("resolvePin never throws: null on server errors, bad JSON, network failures, and malformed bodies", async () => {
  const pin = "654321";
  const responders = [
    async () => jsonResponse({}, 500),
    async () => ({
      ok: true,
      status: 200,
      async json() {
        throw new SyntaxError("Unexpected end of JSON input");
      },
    }),
    async () => {
      throw new TypeError("fetch failed");
    },
    async () => jsonResponse({ title: "No UUID here", name: "still none" }),
    async () => jsonResponse({ quiz: { uuid: "not-a-uuid", title: "Bad uuid" } }),
    async () => jsonResponse("plain string body"),
    async () => jsonResponse(null),
  ];

  for (const fetchImpl of responders) {
    assert.equal(await resolvePin(pin, { fetchImpl }), null);
  }
});

test("resolvePin returns null for a non-numeric PIN without calling fetch", async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return jsonResponse({});
  };

  for (const pin of ["", "   ", "abc123", "12 34", null, undefined, -12]) {
    assert.equal(await resolvePin(pin, { fetchImpl }), null);
  }
  assert.equal(fetchCalls, 0);
});
