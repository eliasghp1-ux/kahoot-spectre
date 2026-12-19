// SPECTRE unit tests for the Kahoot challenge module (agent 01): safe offset arithmetic,
// decode/XOR round-trip, reserveSession and validatePin against a mocked fetch. Implements
// ARCHITECTURE.md "tests/challenge.test.js". No real network is touched.

import test from "node:test";
import assert from "node:assert/strict";
import {
  KahootError,
  evaluateOffset,
  decodeChallengeMessage,
  solveChallenge,
  reserveSession,
  validatePin,
} from "../server/kahoot/challenge.js";

const SESSION_ID = "8f14e45f-ceea-467a-9c1e-0f6a1b2c3d4e";
const OFFSET = 298; // 3 * 77 + 67 -> position 0 always yields character code 115 ('s')
const OFFSET_EXPRESSION = "3 * 77 + 67";

// 39 is the single quote that closes the `this, '...'` literal, and 32 is whitespace that
// solveChallenge strips from the literal, so the fixture keeps both out of the raw message.
const EXCLUDED_MESSAGE_CODE = 39;

function bruteForceMessageChar(position, offset, solutionCode) {
  for (let candidateCode = 33; candidateCode <= 126; candidateCode += 1) {
    if (candidateCode === EXCLUDED_MESSAGE_CODE) continue;
    if ((((candidateCode * position + offset) % 77) + 48) === solutionCode) {
      return String.fromCharCode(candidateCode);
    }
  }
  return null;
}

function reachableSolutionChar(position, offset, preferredChar) {
  if (bruteForceMessageChar(position, offset, preferredChar.charCodeAt(0)) !== null) {
    return preferredChar;
  }
  for (let candidateCode = 33; candidateCode <= 126; candidateCode += 1) {
    if (candidateCode === EXCLUDED_MESSAGE_CODE) continue;
    const derivedCode = ((candidateCode * position + offset) % 77) + 48;
    if (derivedCode >= 33 && derivedCode <= 126) return String.fromCharCode(derivedCode);
  }
  throw new Error(`fixture cannot reach a printable solution char at position ${position}`);
}

function buildSolution(seed, offset) {
  return Array.from(seed)
    .map((character, index) => reachableSolutionChar(index, offset, character))
    .join("");
}

function buildMessage(solution, offset) {
  return Array.from(solution)
    .map((character, index) => {
      const messageChar = bruteForceMessageChar(index, offset, character.charCodeAt(0));
      if (messageChar === null) {
        throw new Error(`fixture: no printable message char at position ${index}`);
      }
      return messageChar;
    })
    .join("");
}

function xorEncode(sessionId, solution) {
  const bytes = Buffer.alloc(sessionId.length);
  for (let index = 0; index < sessionId.length; index += 1) {
    bytes[index] = sessionId.charCodeAt(index) ^ solution.charCodeAt(index % solution.length);
  }
  return bytes;
}

function renderChallenge(message, offsetExpression, { sprinkleWhitespace = true } = {}) {
  const renderedMessage = sprinkleWhitespace
    ? Array.from(message)
        .map((character, index) => (index > 0 && index % 6 === 0 ? `\t${character}` : character))
        .join("")
    : message;
  return [
    "(function(){",
    "  var _ = function() { return 0; };",
    "})();",
    `this, '${renderedMessage}';`,
    `offset = ${offsetExpression};`,
  ].join("\n");
}

function buildFixture({
  sessionId = SESSION_ID,
  offset = OFFSET,
  offsetExpression = OFFSET_EXPRESSION,
  seed = SESSION_ID,
} = {}) {
  const solution = buildSolution(seed, offset);
  const message = buildMessage(solution, offset);
  const token = xorEncode(sessionId, solution).toString("base64");
  const challengeText = renderChallenge(message, offsetExpression);
  return { sessionId, offset, solution, message, token, challengeText };
}

function assertKahootError(action, expectedCode, label = "") {
  assert.throws(
    action,
    (error) => {
      assert.ok(error instanceof KahootError, `${label} expected KahootError, got ${error?.stack ?? error}`);
      assert.equal(error.name, "KahootError");
      assert.equal(error.code, expectedCode, `${label} expected code ${expectedCode}, got ${error.code}`);
      return true;
    },
    label || undefined,
  );
}

async function assertRejectsKahoot(promise, expectedCode, expectedStatus) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof KahootError, `expected KahootError, got ${error?.stack ?? error}`);
    assert.equal(error.code, expectedCode);
    if (expectedStatus !== undefined) assert.equal(error.status, expectedStatus);
    return true;
  });
}

function mockResponse({ status = 200, headers = {}, jsonBody = null, jsonError = null } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headerMap.get(String(name).toLowerCase()) ?? null },
    async json() {
      if (jsonError) throw jsonError;
      return jsonBody;
    },
  };
}

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  return { fetchImpl, calls };
}

test("KahootError: carries code, status and meta", () => {
  const error = new KahootError("PIN_NOT_FOUND", "missing", { status: 404, meta: { pin: "123456" } });
  assert.ok(error instanceof Error);
  assert.equal(error.name, "KahootError");
  assert.equal(error.code, "PIN_NOT_FOUND");
  assert.equal(error.status, 404);
  assert.deepEqual(error.meta, { pin: "123456" });
  const bare = new KahootError("RESERVE_FAILED");
  assert.equal(bare.message, "RESERVE_FAILED");
  assert.equal(bare.status, null);
  assert.equal(bare.meta, null);
});

test("evaluateOffset: arithmetic precedence, parentheses, unary signs, division and modulo", () => {
  assert.equal(evaluateOffset("2+3*4"), 14);
  assert.equal(evaluateOffset("(2+3)*4"), 20);
  assert.equal(evaluateOffset("2 + 3 * 4 - 12 / 3"), 10);
  assert.equal(evaluateOffset("10 - 4 - 3"), 3);
  assert.equal(evaluateOffset("100 / 5 / 2"), 10);
  assert.equal(evaluateOffset("17 % 5"), 2);
  assert.equal(evaluateOffset("10 % 4 * 2"), 4);
  assert.equal(evaluateOffset("5 % 7"), 5);
  assert.equal(evaluateOffset("-5 + 8"), 3);
  assert.equal(evaluateOffset("2 * -3"), -6);
  assert.equal(evaluateOffset("-(2 + 3) * 4"), -20);
  assert.equal(evaluateOffset("--5"), 5);
  assert.equal(evaluateOffset("+4 - -6"), 10);
  assert.equal(evaluateOffset("7 / 2"), 3.5);
  assert.equal(evaluateOffset("6.5 + 3.5"), 10);
  assert.equal(evaluateOffset("3 * 77 + 67"), 298);
  assert.equal(evaluateOffset("  ( 6 + 4 ) * ( 2 - 5 ) / 3  "), -10);
  assert.equal(evaluateOffset("((((1))))"), 1);
});

test("evaluateOffset: rejects non-arithmetic input with CHALLENGE_INVALID and never executes it", () => {
  const hostileInputs = [
    "",
    "   ",
    "2+",
    "*3",
    "(2+3",
    "2+3)",
    "2 ** 3",
    "Math.max(1, 2)",
    "process.exit()",
    "1; process.exit(0)",
    "0x10",
    "1e2",
    "2 3",
    "abc",
    "'1' + '2'",
    "`1`",
    "1/0",
    "5 % 0",
    "3 / (2 - 2)",
    "1 +",
    "1..2",
    "1.",
    ".5",
    "this.offset",
    "globalThis",
    "1,2",
    "2//3",
    "[1][0]",
  ];
  for (const expression of hostileInputs) {
    assertKahootError(
      () => evaluateOffset(expression),
      "CHALLENGE_INVALID",
      `expression ${JSON.stringify(expression)}`,
    );
  }
  assertKahootError(() => evaluateOffset(null), "CHALLENGE_INVALID", "null");
  assertKahootError(() => evaluateOffset(42), "CHALLENGE_INVALID", "number");
  assertKahootError(() => evaluateOffset(undefined), "CHALLENGE_INVALID", "undefined");
  assertKahootError(() => evaluateOffset("(".repeat(600) + "1"), "CHALLENGE_INVALID", "oversized");
});

test("decodeChallengeMessage: known hand-computed vectors and index weighting", () => {
  assert.equal(decodeChallengeMessage("abc", 5), "5Ja");
  assert.equal(decodeChallengeMessage("A", 0), "0");
  assert.equal(decodeChallengeMessage("", 5), "");
  assert.equal(decodeChallengeMessage("Z", 5), "5");
  assert.equal(decodeChallengeMessage("Z", 5), decodeChallengeMessage("a", 5));
  assertKahootError(() => decodeChallengeMessage(null, 5), "CHALLENGE_INVALID", "non-string message");
  assertKahootError(() => decodeChallengeMessage("abc", Number.NaN), "CHALLENGE_INVALID", "NaN offset");
  assertKahootError(() => decodeChallengeMessage("abc", Infinity), "CHALLENGE_INVALID", "infinite offset");
  assertKahootError(() => decodeChallengeMessage("abc", "5"), "CHALLENGE_INVALID", "string offset");
});

test("solveChallenge: synthetic fixture round-trips to the chosen session id", () => {
  const fixture = buildFixture();
  assert.equal(fixture.solution[0], "s");
  assert.equal(fixture.solution.length, SESSION_ID.length);
  assert.equal(fixture.message.length, fixture.solution.length);
  assert.match(fixture.challengeText, /offset\s*=\s*3 \* 77 \+ 67;/);
  assert.match(fixture.challengeText, /\t/);

  assert.equal(decodeChallengeMessage(fixture.message, fixture.offset), fixture.solution);
  assert.equal(solveChallenge(fixture.token, fixture.challengeText), fixture.sessionId);

  const compactChallenge = renderChallenge(fixture.message, OFFSET_EXPRESSION, {
    sprinkleWhitespace: false,
  });
  assert.equal(solveChallenge(fixture.token, compactChallenge), fixture.sessionId);
});

test("solveChallenge: token whitespace is tolerated", () => {
  const fixture = buildFixture();
  const wrappedToken = `${fixture.token.slice(0, 12)}\r\n  ${fixture.token.slice(12)}\n`;
  assert.equal(solveChallenge(wrappedToken, fixture.challengeText), fixture.sessionId);
});

test("solveChallenge: offset precedence flows through end to end (2 + 3 * 4 = 14)", () => {
  const fixture = buildFixture({ offset: 14, offsetExpression: "2 + 3 * 4" });
  assert.equal(fixture.solution[0], ">");
  assert.equal(solveChallenge(fixture.token, fixture.challengeText), fixture.sessionId);
  assert.notEqual(decodeChallengeMessage(fixture.message, 20), fixture.solution);
});

test("solveChallenge: division and modulo offsets round-trip", () => {
  const divided = buildFixture({ offset: 42, offsetExpression: "84 / 2" });
  assert.equal(divided.solution[0], "Z");
  assert.equal(solveChallenge(divided.token, divided.challengeText), divided.sessionId);

  const modulo = buildFixture({ offset: 2, offsetExpression: "100 % 7" });
  assert.equal(modulo.solution[0], "2");
  assert.equal(solveChallenge(modulo.token, modulo.challengeText), modulo.sessionId);
});

test("solveChallenge: rejects malformed tokens and challenges with CHALLENGE_INVALID", () => {
  const fixture = buildFixture();
  const cases = [
    ["missing offset", fixture.token, fixture.challengeText.replace(/offset\s*=\s*[^;]+;/, "")],
    ["missing message", fixture.token, fixture.challengeText.replace(/this,\s*'[^']*';/, "")],
    [
      "non-arithmetic offset",
      fixture.token,
      fixture.challengeText.replace("3 * 77 + 67", "process.exit()"),
    ],
    ["division by zero offset", fixture.token, fixture.challengeText.replace("3 * 77 + 67", "1 / 0")],
    ["empty token", "", fixture.challengeText],
    ["whitespace-only token", "   \n", fixture.challengeText],
    ["non-base64 token", "!!!!not-base64!!!!", fixture.challengeText],
    ["non-string token", null, fixture.challengeText],
    ["non-string challenge", fixture.token, null],
    ["empty challenge", fixture.token, ""],
  ];
  for (const [label, token, challenge] of cases) {
    assertKahootError(() => solveChallenge(token, challenge), "CHALLENGE_INVALID", label);
  }
});

test("solveChallenge: rejects decoded ids that are non-printable or outside 16..128 chars", () => {
  const fixture = buildFixture({ sessionId: "abcdefghijklmnop" });

  const scrambled = Buffer.from(fixture.token, "base64")
    .map((byte) => byte ^ 0xff)
    .toString("base64");
  assertKahootError(
    () => solveChallenge(scrambled, fixture.challengeText),
    "CHALLENGE_INVALID",
    "non-printable result",
  );

  const solution = decodeChallengeMessage(fixture.message, fixture.offset);
  const shortToken = xorEncode("short-id", solution).toString("base64");
  assertKahootError(
    () => solveChallenge(shortToken, fixture.challengeText),
    "CHALLENGE_INVALID",
    "too short",
  );

  const longToken = xorEncode("a".repeat(129), solution).toString("base64");
  assertKahootError(
    () => solveChallenge(longToken, fixture.challengeText),
    "CHALLENGE_INVALID",
    "too long",
  );
});

test("reserveSession: returns pin, token, challenge, gameserver and status from a 200", async () => {
  const challenge = "var _ = 0;\nthis, 'abc';\noffset = 5;";
  const { fetchImpl, calls } = mockFetch(() =>
    mockResponse({
      status: 200,
      headers: {
        "X-Kahoot-Session-Token": "  dG9rZW4=  ",
        "X-Kahoot-Gameserver": "play.kahoot.it",
      },
      jsonBody: { challenge, gameId: 99 },
    }),
  );
  const result = await reserveSession("123456", {
    fetchImpl,
    reserveBase: "https://kahoot.test/",
    userAgent: "SPECTRE-Test-UA/1.0",
    now: () => 1700000000000,
  });
  assert.deepEqual(result, {
    pin: "123456",
    token: "dG9rZW4=",
    challenge,
    gameserver: "play.kahoot.it",
    status: 200,
    reservedAt: 1700000000000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://kahoot.test/reserve/session/123456/?1700000000000");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["User-Agent"], "SPECTRE-Test-UA/1.0");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("reserveSession: gameserver is null when absent, default UA and trailing-slash base are handled", async () => {
  const { fetchImpl, calls } = mockFetch(() =>
    mockResponse({
      headers: { "x-kahoot-session-token": "dG9rZW4=" },
      jsonBody: { challenge: "offset = 1;" },
    }),
  );
  const result = await reserveSession("004242", {
    fetchImpl,
    reserveBase: "https://kahoot.test",
    now: () => 42,
  });
  assert.equal(result.pin, "004242");
  assert.equal(result.gameserver, null);
  assert.equal(result.status, 200);
  assert.equal(calls[0].url, "https://kahoot.test/reserve/session/004242/?42");
  assert.match(calls[0].init.headers["User-Agent"], /^Mozilla\/5\.0 /);
});

test("reserveSession: numeric pins are normalized to digit strings", async () => {
  const { fetchImpl, calls } = mockFetch(() =>
    mockResponse({
      headers: { "x-kahoot-session-token": "dG9rZW4=" },
      jsonBody: { challenge: "offset = 1;" },
    }),
  );
  const result = await reserveSession(424242, {
    fetchImpl,
    reserveBase: "https://kahoot.test",
    now: () => 7,
  });
  assert.equal(result.pin, "424242");
  assert.equal(calls[0].url, "https://kahoot.test/reserve/session/424242/?7");
});

test("reserveSession: rejects pins that are not 6-8 digits without calling fetch", async () => {
  const badPins = [
    "12345",
    "123456789",
    "12ab56",
    "",
    " 12345 ",
    "-123456",
    "123 456",
    "123456.0",
    null,
    undefined,
    12345,
    123456789012,
  ];
  for (const pin of badPins) {
    const { fetchImpl, calls } = mockFetch(() =>
      mockResponse({ jsonBody: { challenge: "offset = 1;" } }),
    );
    await assertRejectsKahoot(
      reserveSession(pin, { fetchImpl }),
      "PIN_NOT_FOUND",
      0,
    );
    assert.equal(calls.length, 0, `fetch must not run for pin ${JSON.stringify(pin)}`);
  }
});

test("reserveSession: maps HTTP and payload failures to KahootError codes", async () => {
  const notFound = mockFetch(() => mockResponse({ status: 404 }));
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: notFound.fetchImpl }),
    "PIN_NOT_FOUND",
    404,
  );

  const forbidden = mockFetch(() => mockResponse({ status: 403 }));
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: forbidden.fetchImpl }),
    "RESERVE_FAILED",
    403,
  );

  const serverError = mockFetch(() => mockResponse({ status: 503 }));
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: serverError.fetchImpl }),
    "RESERVE_FAILED",
    503,
  );

  const networkDown = mockFetch(() => {
    throw new TypeError("fetch failed");
  });
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: networkDown.fetchImpl }),
    "RESERVE_FAILED",
    0,
  );

  const tokenless = mockFetch(() => mockResponse({ jsonBody: { challenge: "offset = 1;" } }));
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: tokenless.fetchImpl }),
    "CHALLENGE_INVALID",
    200,
  );

  const noChallengeField = mockFetch(() =>
    mockResponse({
      headers: { "x-kahoot-session-token": "dG9rZW4=" },
      jsonBody: { somethingElse: true },
    }),
  );
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: noChallengeField.fetchImpl }),
    "CHALLENGE_INVALID",
    200,
  );

  const nonJson = mockFetch(() =>
    mockResponse({
      headers: { "x-kahoot-session-token": "dG9rZW4=" },
      jsonError: new SyntaxError("Unexpected token < in JSON"),
    }),
  );
  await assertRejectsKahoot(
    reserveSession("123456", { fetchImpl: nonJson.fetchImpl }),
    "CHALLENGE_INVALID",
    200,
  );
});

test("reserveSession: aborts a hanging fetch after timeoutMs and reports RESERVE_FAILED", async () => {
  let sawAbort = false;
  const hangingFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        sawAbort = true;
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  const startedAt = Date.now();
  await assert.rejects(
    reserveSession("123456", { fetchImpl: hangingFetch, timeoutMs: 25 }),
    (error) => {
      assert.ok(error instanceof KahootError);
      assert.equal(error.code, "RESERVE_FAILED");
      assert.equal(error.status, 0);
      assert.equal(error.meta.reason, "timeout");
      return true;
    },
  );
  assert.equal(sawAbort, true);
  assert.ok(Date.now() - startedAt < 5000, "timeout should fire promptly");
});

test("validatePin: reports { valid, status } for reachable, missing, failing and malformed pins", async () => {
  const good = mockFetch(() =>
    mockResponse({
      headers: { "x-kahoot-session-token": "dG9rZW4=" },
      jsonBody: { challenge: "offset = 1;" },
    }),
  );
  assert.deepEqual(await validatePin("123456", { fetchImpl: good.fetchImpl }), {
    valid: true,
    status: 200,
  });
  assert.equal(good.calls.length, 1);

  const missing = mockFetch(() => mockResponse({ status: 404 }));
  assert.deepEqual(await validatePin("654321", { fetchImpl: missing.fetchImpl }), {
    valid: false,
    status: 404,
  });

  const broken = mockFetch(() => mockResponse({ status: 503 }));
  assert.deepEqual(await validatePin("654321", { fetchImpl: broken.fetchImpl }), {
    valid: false,
    status: 503,
  });

  const offline = mockFetch(() => {
    throw new Error("socket hang up");
  });
  assert.deepEqual(await validatePin("654321", { fetchImpl: offline.fetchImpl }), {
    valid: false,
    status: 0,
  });

  const synchronousThrower = () => {
    throw new Error("sync boom");
  };
  assert.deepEqual(await validatePin("654321", { fetchImpl: synchronousThrower }), {
    valid: false,
    status: 0,
  });

  const malformed = mockFetch(() => mockResponse({}));
  assert.deepEqual(await validatePin("12ab", { fetchImpl: malformed.fetchImpl }), {
    valid: false,
    status: 0,
  });
  assert.deepEqual(await validatePin("123456", { fetchImpl: malformed.fetchImpl }), {
    valid: false,
    status: 200,
  });

  const hangingFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  assert.deepEqual(await validatePin("123456", { fetchImpl: hangingFetch, timeoutMs: 20 }), {
    valid: false,
    status: 0,
  });
});
