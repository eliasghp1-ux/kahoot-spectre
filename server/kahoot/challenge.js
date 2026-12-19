// SPECTRE Kahoot challenge module: reserves PIN sessions over HTTP, evaluates the offset
// arithmetic without eval, and decodes the session token into the CometD session id.
// Implements ARCHITECTURE.md "server/kahoot/challenge.js (agent 01)".

const DEFAULT_RESERVE_BASE = "https://kahoot.it";
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

const PIN_PATTERN = /^\d{6,8}$/;
const MAX_OFFSET_EXPRESSION_LENGTH = 512;
const OFFSET_PATTERN = /offset\s*=\s*([^;]+);/;
const MESSAGE_PATTERN = /this,\s*'([^']*)'/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const PRINTABLE_ASCII_PATTERN = /^[\x20-\x7e]+$/;
const SESSION_ID_MIN_LENGTH = 16;
const SESSION_ID_MAX_LENGTH = 128;
const CHALLENGE_MODULUS = 77;
const CHALLENGE_CHAR_BASE = 48;

/**
 * Error thrown by every failing operation in this module.
 * `code` is one of `PIN_NOT_FOUND`, `RESERVE_FAILED`, `CHALLENGE_INVALID`.
 * `status` is the HTTP status when a response was received (0 otherwise).
 * `meta` carries structured context for logs; it is never required for control flow.
 */
export class KahootError extends Error {
  /**
   * @param {string} code machine-readable failure code
   * @param {string} [message] human-readable detail, defaults to `code`
   * @param {{ status?: number|null, meta?: object|null, cause?: unknown }} [details] extra context
   */
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = "KahootError";
    this.code = code;
    this.status = details.status ?? null;
    this.meta = details.meta ?? null;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/**
 * Evaluates a pure arithmetic expression (`+ - * / %`, parentheses, unary signs, decimal
 * numbers) with a recursive-descent parser. Never uses `eval` or `Function`.
 *
 * @param {string} expression arithmetic text captured from `offset = ...;`
 * @returns {number} finite numeric result
 * @throws {KahootError} code `CHALLENGE_INVALID` on non-arithmetic input or division/modulo by zero
 */
export function evaluateOffset(expression) {
  if (typeof expression !== "string") {
    throw new KahootError("CHALLENGE_INVALID", "Offset expression must be a string");
  }
  const source = expression;
  if (source.length === 0 || source.length > MAX_OFFSET_EXPRESSION_LENGTH) {
    throw new KahootError(
      "CHALLENGE_INVALID",
      `Offset expression length must be 1..${MAX_OFFSET_EXPRESSION_LENGTH}`,
      { meta: { length: source.length } },
    );
  }

  let position = 0;

  const fail = (detail) => {
    throw new KahootError("CHALLENGE_INVALID", `Invalid offset expression: ${detail}`, {
      meta: { expression: source.slice(0, 120), position },
    });
  };

  const skipWhitespace = () => {
    while (position < source.length && /\s/.test(source[position])) position += 1;
  };

  const parseNumber = () => {
    skipWhitespace();
    const start = position;
    while (position < source.length && source[position] >= "0" && source[position] <= "9") position += 1;
    if (position < source.length && source[position] === ".") {
      position += 1;
      const fractionStart = position;
      while (position < source.length && source[position] >= "0" && source[position] <= "9") position += 1;
      if (position === fractionStart) fail("decimal point without digits");
    }
    if (position === start) fail("expected a number");
    const value = Number(source.slice(start, position));
    if (!Number.isFinite(value)) fail("number literal is not finite");
    return value;
  };

  const parsePrimary = () => {
    skipWhitespace();
    if (position >= source.length) fail("unexpected end of expression");
    const character = source[position];
    if (character === "(") {
      position += 1;
      const parenthesized = parseExpression();
      skipWhitespace();
      if (source[position] !== ")") fail(`missing closing parenthesis at position ${position}`);
      position += 1;
      return parenthesized;
    }
    if (character >= "0" && character <= "9") return parseNumber();
    return fail(`unexpected character '${character}' at position ${position}`);
  };

  const parseUnary = () => {
    skipWhitespace();
    const character = source[position];
    if (character === "+") {
      position += 1;
      return parseUnary();
    }
    if (character === "-") {
      position += 1;
      return -parseUnary();
    }
    return parsePrimary();
  };

  const parseTerm = () => {
    let value = parseUnary();
    for (;;) {
      skipWhitespace();
      const operator = source[position];
      if (operator !== "*" && operator !== "/" && operator !== "%") break;
      position += 1;
      const right = parseUnary();
      if ((operator === "/" || operator === "%") && right === 0) fail("division by zero");
      if (operator === "*") value *= right;
      else if (operator === "/") value /= right;
      else value %= right;
      if (!Number.isFinite(value)) fail("result is not finite");
    }
    return value;
  };

  const parseExpression = () => {
    let value = parseTerm();
    for (;;) {
      skipWhitespace();
      const operator = source[position];
      if (operator !== "+" && operator !== "-") break;
      position += 1;
      const right = parseTerm();
      value = operator === "+" ? value + right : value - right;
      if (!Number.isFinite(value)) fail("result is not finite");
    }
    return value;
  };

  const result = parseExpression();
  skipWhitespace();
  if (position !== source.length) fail(`unexpected trailing input '${source.slice(position)}'`);
  if (!Number.isFinite(result)) fail("result is not finite");
  return result;
}

/**
 * Turns the challenge message into the keystream used for the token XOR:
 * `String.fromCharCode(((codePoint * index + offset) % 77) + 48)` per code point, index starting at 0.
 *
 * @param {string} message message literal from the challenge, already whitespace-stripped
 * @param {number} offset numeric result of `evaluateOffset`
 * @returns {string} solution string (one character per input code point)
 * @throws {KahootError} code `CHALLENGE_INVALID` when inputs are not a string and a finite number
 */
export function decodeChallengeMessage(message, offset) {
  if (typeof message !== "string") {
    throw new KahootError("CHALLENGE_INVALID", "Challenge message must be a string");
  }
  if (typeof offset !== "number" || !Number.isFinite(offset)) {
    throw new KahootError("CHALLENGE_INVALID", "Challenge offset must be a finite number");
  }
  const characters = Array.from(message);
  let solution = "";
  for (let index = 0; index < characters.length; index += 1) {
    const codePoint = characters[index].codePointAt(0);
    solution += String.fromCharCode(
      ((codePoint * index + offset) % CHALLENGE_MODULUS) + CHALLENGE_CHAR_BASE,
    );
  }
  return solution;
}

/**
 * Solves a Kahoot session challenge: extracts `offset = <expr>;` and `this, '<message>'`,
 * evaluates the offset, decodes the message into a keystream, and XORs it against the
 * base64-decoded `x-kahoot-session-token` (keystream cycles).
 *
 * @param {string} sessionTokenB64 base64 `x-kahoot-session-token` header value
 * @param {string} challengeText challenge body from the reserve response
 * @returns {string} printable ASCII session id, 16..128 characters
 * @throws {KahootError} code `CHALLENGE_INVALID` on malformed token, challenge, expression, or result
 */
export function solveChallenge(sessionTokenB64, challengeText) {
  if (typeof sessionTokenB64 !== "string" || sessionTokenB64.trim().length === 0) {
    throw new KahootError("CHALLENGE_INVALID", "Session token must be a non-empty base64 string");
  }
  if (typeof challengeText !== "string" || challengeText.length === 0) {
    throw new KahootError("CHALLENGE_INVALID", "Challenge text must be a non-empty string");
  }

  const offsetMatch = OFFSET_PATTERN.exec(challengeText);
  if (!offsetMatch) {
    throw new KahootError("CHALLENGE_INVALID", "Challenge text does not contain an offset expression");
  }
  const offset = evaluateOffset(offsetMatch[1]);

  const messageMatch = MESSAGE_PATTERN.exec(challengeText);
  if (!messageMatch) {
    throw new KahootError("CHALLENGE_INVALID", "Challenge text does not contain a message literal");
  }
  const message = messageMatch[1].replace(/\s+/g, "");
  if (message.length === 0) {
    throw new KahootError("CHALLENGE_INVALID", "Challenge message literal is empty");
  }

  const compactToken = sessionTokenB64.replace(/\s+/g, "");
  if (!BASE64_PATTERN.test(compactToken) || compactToken.length % 4 === 1) {
    throw new KahootError("CHALLENGE_INVALID", "Session token is not valid base64");
  }
  const tokenBytes = Buffer.from(compactToken, "base64");
  if (tokenBytes.length === 0) {
    throw new KahootError("CHALLENGE_INVALID", "Session token decoded to zero bytes");
  }

  const solution = decodeChallengeMessage(message, offset);
  if (solution.length === 0) {
    throw new KahootError("CHALLENGE_INVALID", "Decoded challenge solution is empty");
  }

  let sessionId = "";
  for (let index = 0; index < tokenBytes.length; index += 1) {
    const keyCode = solution.charCodeAt(index % solution.length);
    sessionId += String.fromCharCode(tokenBytes[index] ^ keyCode);
  }

  if (sessionId.length < SESSION_ID_MIN_LENGTH || sessionId.length > SESSION_ID_MAX_LENGTH) {
    throw new KahootError(
      "CHALLENGE_INVALID",
      `Decoded session id length ${sessionId.length} is outside ${SESSION_ID_MIN_LENGTH}..${SESSION_ID_MAX_LENGTH}`,
      { meta: { length: sessionId.length } },
    );
  }
  if (!PRINTABLE_ASCII_PATTERN.test(sessionId)) {
    throw new KahootError("CHALLENGE_INVALID", "Decoded session id is not printable ASCII");
  }
  return sessionId;
}

/**
 * Calls `GET {reserveBase}/reserve/session/{pin}/?{now}` and returns the raw challenge material.
 * 404 maps to `PIN_NOT_FOUND`; any other non-200, network failure, or timeout maps to
 * `RESERVE_FAILED`; a 200 missing the token header, challenge, or valid JSON maps to
 * `CHALLENGE_INVALID`. A pin that is not 6-8 digits maps to `PIN_NOT_FOUND` with status 0.
 *
 * @param {string|number} pin 6-8 digit game PIN
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, userAgent?: string,
 *           reserveBase?: string, now?: () => number }} [opts] injectable dependencies
 * @returns {Promise<{ pin: string, token: string, challenge: string, gameserver: string|null, status: number }>}
 * @throws {KahootError} code `PIN_NOT_FOUND`, `RESERVE_FAILED`, or `CHALLENGE_INVALID`
 */
export async function reserveSession(pin, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const pinText = typeof pin === "number" ? String(pin) : pin;
  if (typeof pinText !== "string" || !PIN_PATTERN.test(pinText.trim())) {
    throw new KahootError("PIN_NOT_FOUND", "PIN must be 6-8 digits", {
      status: 0,
      meta: { pin: pin ?? null },
    });
  }
  const normalizedPin = pinText.trim();

  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    userAgent = DEFAULT_USER_AGENT,
    reserveBase = DEFAULT_RESERVE_BASE,
    now = Date.now,
  } = options;

  if (typeof fetchImpl !== "function") {
    throw new KahootError("RESERVE_FAILED", "No fetch implementation is available", {
      status: 0,
      meta: { pin: normalizedPin, reason: "no-fetch" },
    });
  }

  const base = String(reserveBase).replace(/\/+$/, "");
  // The `?t` timestamp is the client's session startTime and seeds every
  // randomized answer map (`em` in the player bundle). Retain the exact value sent.
  const reservedAt = Number(now());
  const url = `${base}/reserve/session/${normalizedPin}/?${reservedAt}`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));

  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": userAgent,
          Accept: "application/json, text/plain, */*",
          Referer: "https://kahoot.it/",
          Origin: "https://kahoot.it",
        },
      });
    } catch (error) {
      const reason = timedOut ? "timeout" : error?.name === "AbortError" ? "aborted" : "network";
      throw new KahootError("RESERVE_FAILED", `Reserve request failed (${reason}): ${error?.message ?? error}`, {
        status: 0,
        meta: { pin: normalizedPin, reason },
        cause: error,
      });
    }

    const status = Number(response?.status ?? 0);
    if (status === 404) {
      throw new KahootError("PIN_NOT_FOUND", `PIN ${normalizedPin} was not found`, {
        status: 404,
        meta: { pin: normalizedPin },
      });
    }
    if (status !== 200) {
      throw new KahootError("RESERVE_FAILED", `Reserve request returned HTTP ${status || "unknown"}`, {
        status,
        meta: { pin: normalizedPin },
      });
    }

    const headers = response?.headers;
    const readHeader = (name) =>
      headers && typeof headers.get === "function" ? headers.get(name) : null;
    const tokenRaw = readHeader("x-kahoot-session-token");
    const gameserverRaw = readHeader("x-kahoot-gameserver");
    const token = typeof tokenRaw === "string" ? tokenRaw.trim() : "";
    if (token.length === 0) {
      throw new KahootError("CHALLENGE_INVALID", "Reserve response is missing the x-kahoot-session-token header", {
        status,
        meta: { pin: normalizedPin },
      });
    }

    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (timedOut) {
        throw new KahootError("RESERVE_FAILED", "Reserve response body timed out", {
          status,
          meta: { pin: normalizedPin, reason: "timeout" },
          cause: error,
        });
      }
      throw new KahootError("CHALLENGE_INVALID", "Reserve response body was not valid JSON", {
        status,
        meta: { pin: normalizedPin },
        cause: error,
      });
    }

    const challenge = payload && typeof payload.challenge === "string" ? payload.challenge : "";
    if (challenge.length === 0) {
      throw new KahootError("CHALLENGE_INVALID", "Reserve response is missing the challenge string", {
        status,
        meta: { pin: normalizedPin },
      });
    }

    const gameserver =
      typeof gameserverRaw === "string" && gameserverRaw.trim().length > 0
        ? gameserverRaw.trim()
        : null;

    return { pin: normalizedPin, token, challenge, gameserver, status, reservedAt };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Non-throwing PIN reachability probe. Malformed pins resolve to `{ valid: false, status: 0 }`
 * without touching the network; every failure mode of `reserveSession` collapses to
 * `{ valid: false, status }` (status 0 unless an HTTP status was received).
 *
 * @param {string|number} pin 6-8 digit game PIN
 * @param {Parameters<typeof reserveSession>[1]} [opts] injectable dependencies
 * @returns {Promise<{ valid: boolean, status: number }>}
 */
export async function validatePin(pin, opts = {}) {
  const pinText = typeof pin === "number" ? String(pin) : pin;
  if (typeof pinText !== "string" || !PIN_PATTERN.test(pinText.trim())) {
    return { valid: false, status: 0 };
  }
  try {
    const result = await reserveSession(pinText.trim(), opts ?? {});
    return { valid: true, status: result.status };
  } catch (error) {
    const status =
      error instanceof KahootError && Number.isInteger(error.status) && error.status > 0
        ? error.status
        : 0;
    return { valid: false, status };
  }
}
