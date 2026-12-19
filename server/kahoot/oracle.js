// server/kahoot/oracle.js — public Kahoot REST answer-key oracle: normalize quizzes, fetch by UUID, search, resolve PINs.
// Implements ARCHITECTURE.md §7 (answer-key oracle) and the server/kahoot/oracle.js module interface (agent 04).

const QUIZ_ENDPOINT = "https://play.kahoot.it/rest/kahoots";
const SEARCH_ENDPOINT = "https://create.kahoot.it/rest/kahoots";
const PIN_ENDPOINT = "https://kahoot.it/rest/challenges/pin";
const GAMEPLAY_ENDPOINT = "https://apis.kahoot.it/gameplay-services/events/v1/game";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_QUESTION_TIME_MS = 20000;
const DEFAULT_TITLE = "Untitled quiz";
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 50;

const UUID_EXACT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_EMBEDDED_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/i;
const TITLE_KEYS = new Set(["title", "name", "quiztitle"]);
const PIN_PATTERN = /^\d+$/;

/**
 * @param {string} code Machine-readable error code (QUIZ_NOT_FOUND, ORACLE_HTTP, ORACLE_TIMEOUT, INVALID_QUIZ_ID).
 * @param {string} message Human-readable description.
 * @param {{ status?: number, meta?: object|null }} [options]
 * @returns {Error}
 */
function makeOracleError(code, message, { status = 0, meta = null } = {}) {
  const error = new Error(message);
  error.name = "OracleError";
  error.code = code;
  error.status = status;
  if (meta !== null) error.meta = meta;
  return error;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string|null} Trimmed non-empty string, or null.
 */
function readNonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * @param {unknown} timeoutMs
 * @returns {number} Positive timeout in milliseconds.
 */
function normalizeTimeout(timeoutMs) {
  const numeric = Number(timeoutMs);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : DEFAULT_TIMEOUT_MS;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isAbortError(error) {
  return Boolean(error) && (error.name === "AbortError" || error.code === "ABORT_ERR");
}

/**
 * GET a JSON document with the browser UA and an AbortController timeout.
 * Resolves for every HTTP status; `json` is null for non-200 or unparseable bodies.
 *
 * @param {string} url
 * @param {{ fetchImpl: Function, timeoutMs: number, userAgent: string }} options
 * @returns {Promise<{ status: number, json: unknown, parseError: Error|null }>}
 */
async function requestJson(url, { fetchImpl, timeoutMs, userAgent }) {
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), normalizeTimeout(timeoutMs));
  try {
    const response = await doFetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": userAgent || USER_AGENT,
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: controller.signal,
    });
    const status = Number(response?.status ?? 0);
    if (status !== 200) return { status, json: null, parseError: null };
    try {
      const json = await response.json();
      return { status, json, parseError: null };
    } catch (parseError) {
      return { status, json: null, parseError };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {unknown} value Raw `time` field from a quiz question.
 * @returns {number} Milliseconds.
 */
function normalizeQuestionTime(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_QUESTION_TIME_MS;
}

/**
 * @param {unknown} rawChoice
 * @param {number} index
 * @returns {{ index: number, text: string, correct: boolean }}
 */
function normalizeChoice(rawChoice, index) {
  if (!isRecord(rawChoice)) return { index, text: "", correct: false };
  const labelSource = rawChoice.answer ?? rawChoice.text ?? "";
  const label = typeof labelSource === "string" ? labelSource : String(labelSource);
  return { index, text: label.trim(), correct: rawChoice.correct === true };
}

/**
 * Coerce a slider field to a finite number, or null.
 * @param {unknown} value
 * @returns {number|null}
 */
function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

/**
 * Normalize a slider `choiceRange` (start/end/step/correct/tolerance/unit).
 * @param {unknown} rawQuestion
 * @returns {Record<string, number|string>|null}
 */
function normalizeSliderRange(rawQuestion) {
  if (!isRecord(rawQuestion)) return null;
  const source = isRecord(rawQuestion.choiceRange)
    ? rawQuestion.choiceRange
    : isRecord(rawQuestion.slider)
      ? rawQuestion.slider
      : rawQuestion;
  const start = finiteNumber(source.start ?? source.minRange ?? source.min);
  const end = finiteNumber(source.end ?? source.maxRange ?? source.max);
  const step = finiteNumber(source.step);
  const correct = finiteNumber(source.correct ?? source.correctAnswer);
  const tolerance = finiteNumber(source.tolerance);
  if (start === null && end === null && correct === null) return null;
  /** @type {Record<string, number|string>} */
  const range = {};
  if (start !== null) range.start = start;
  if (end !== null) range.end = end;
  if (step !== null) range.step = step;
  if (correct !== null) range.correct = correct;
  if (tolerance !== null) range.tolerance = tolerance;
  if (typeof source.unit === "string" && source.unit.trim() !== "") range.unit = source.unit.trim();
  return range;
}

/**
 * @param {unknown} raw
 * @returns {{ width: number, height: number }|null}
 */
function normalizeImageMetadata(raw) {
  if (!isRecord(raw)) return null;
  const width = finiteNumber(raw.width);
  const height = finiteNumber(raw.height);
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * @param {unknown} raw
 * @returns {Array<Record<string, unknown>>}
 */
function normalizeChoiceShapes(raw) {
  if (!Array.isArray(raw)) return [];
  const shapes = [];
  for (const shape of raw) {
    if (!isRecord(shape)) continue;
    const copy = { ...shape };
    if (typeof copy.type === "string") copy.type = copy.type.trim().toLowerCase();
    shapes.push(copy);
  }
  return shapes;
}

/**
 * @param {unknown} rawQuestion
 * @param {number} index
 * @returns {{ index: number, type: string, text: string, time: number,
 *   choices: Array<{ index: number, text: string, correct: boolean }>, correct: number[] }}
 */
function normalizeQuestion(rawQuestion, index) {
  if (!isRecord(rawQuestion)) {
    throw makeOracleError("QUIZ_NOT_FOUND", `Question at index ${index} is not an object`, { status: 0 });
  }
  const type = readNonEmptyString(rawQuestion.type) ?? "quiz";
  const lowerType = type.toLowerCase();
  const text = readNonEmptyString(rawQuestion.question) ?? readNonEmptyString(rawQuestion.text) ?? "";
  const time = normalizeQuestionTime(rawQuestion.time);
  const rawChoices = Array.isArray(rawQuestion.choices) ? rawQuestion.choices : [];
  const choices = rawChoices.map((rawChoice, choiceIndex) => normalizeChoice(rawChoice, choiceIndex));
  const normalized = { index, type, text, time, choices, correct: [] };

  // Jumble choices arrive in the correct top-to-bottom order with every `correct` flag false.
  if (lowerType === "jumble") {
    normalized.correct = choices.map((choice) => choice.index);
    if (choices.length > 0) normalized.ordered = true;
    return normalized;
  }
  if (lowerType === "survey") return normalized;

  normalized.correct = choices.filter((choice) => choice.correct).map((choice) => choice.index);

  if (lowerType === "open_ended") {
    const flagged = choices.filter((choice) => choice.correct).map((choice) => choice.text).filter(Boolean);
    const accepted = flagged.length > 0 ? flagged : choices.map((choice) => choice.text).filter(Boolean);
    if (accepted.length > 0) normalized.accepted = accepted;
    return normalized;
  }
  if (lowerType === "slider") {
    const range = normalizeSliderRange(rawQuestion);
    if (range) normalized.choiceRange = range;
    const meta = normalizeImageMetadata(rawQuestion.imageMetadata);
    if (meta) normalized.imageMetadata = meta;
    return normalized;
  }
  if (lowerType === "pin_it") {
    const shapes = normalizeChoiceShapes(rawQuestion.choiceShapes);
    if (shapes.length > 0) normalized.choiceShapes = shapes;
    const meta = normalizeImageMetadata(rawQuestion.imageMetadata);
    if (meta) normalized.imageMetadata = meta;
    return normalized;
  }
  if (lowerType === "drop_pin") {
    const meta = normalizeImageMetadata(rawQuestion.imageMetadata);
    if (meta) normalized.imageMetadata = meta;
    return normalized;
  }
  return normalized;
}

/**
 * Validate and normalize a raw Kahoot quiz payload into the SPECTRE oracle shape.
 *
 * @param {unknown} raw Raw JSON from `GET https://play.kahoot.it/rest/kahoots/{uuid}`.
 * @returns {{ quizId: string|null, title: string, questionCount: number,
 *   questions: Array<{ index: number, type: string, text: string, time: number,
 *     choices: Array<{ index: number, text: string, correct: boolean }>, correct: number[] }> }}
 * @throws {Error} `.code === "QUIZ_NOT_FOUND"` when `raw` is not an object, `raw.questions` is not an array,
 *   or a question entry is not an object.
 */
export function normalizeQuiz(raw) {
  if (!isRecord(raw) || !Array.isArray(raw.questions)) {
    throw makeOracleError("QUIZ_NOT_FOUND", "Quiz payload is missing a questions array", { status: 0 });
  }
  const questions = raw.questions.map((rawQuestion, index) => normalizeQuestion(rawQuestion, index));
  return {
    quizId: readNonEmptyString(raw.uuid) ?? readNonEmptyString(raw.quizId),
    title: readNonEmptyString(raw.title) ?? DEFAULT_TITLE,
    questionCount: questions.length,
    questions,
  };
}

/**
 * @param {unknown} quizId
 * @returns {string} Trimmed UUID.
 * @throws {Error} `.code === "INVALID_QUIZ_ID"` for non-UUID input.
 */
function validateQuizId(quizId) {
  const candidate = typeof quizId === "string" ? quizId.trim() : "";
  if (!UUID_EXACT_PATTERN.test(candidate)) {
    throw makeOracleError("INVALID_QUIZ_ID", `Quiz id ${JSON.stringify(quizId)} is not a UUID`, { status: 400 });
  }
  return candidate;
}

/**
 * Fetch a public quiz by UUID and return it normalized.
 *
 * @param {string} quizId UUID of the quiz (8-4-4-4-12 hex).
 * @param {{ fetchImpl?: Function, timeoutMs?: number, userAgent?: string }} [options]
 * @returns {Promise<ReturnType<typeof normalizeQuiz>>}
 * @throws {Error} `.code === "INVALID_QUIZ_ID"` (bad UUID, no request made), `"QUIZ_NOT_FOUND"` (HTTP 404 or
 *   missing/invalid quiz payload), `"ORACLE_HTTP"` with `.status` (non-200 or network failure, status 0),
 *   `"ORACLE_TIMEOUT"` (request aborted by timeout).
 */
export async function fetchQuiz(
  quizId,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, userAgent = USER_AGENT } = {},
) {
  const uuid = validateQuizId(quizId);
  const timeout = normalizeTimeout(timeoutMs);

  let response;
  try {
    response = await requestJson(`${QUIZ_ENDPOINT}/${encodeURIComponent(uuid)}`, {
      fetchImpl,
      timeoutMs: timeout,
      userAgent,
    });
  } catch (cause) {
    if (isAbortError(cause)) {
      throw makeOracleError("ORACLE_TIMEOUT", `Quiz request for ${uuid} timed out after ${timeout}ms`, {
        status: 0,
        meta: { quizId: uuid },
      });
    }
    throw makeOracleError("ORACLE_HTTP", `Quiz request for ${uuid} failed: ${cause?.message ?? "network error"}`, {
      status: 0,
      meta: { quizId: uuid, cause },
    });
  }

  if (response.status === 404) {
    throw makeOracleError("QUIZ_NOT_FOUND", `Quiz ${uuid} was not found`, {
      status: 404,
      meta: { quizId: uuid },
    });
  }
  if (response.status !== 200) {
    throw makeOracleError("ORACLE_HTTP", `Oracle responded with HTTP ${response.status} for quiz ${uuid}`, {
      status: response.status,
      meta: { quizId: uuid },
    });
  }
  if (response.parseError) {
    throw makeOracleError("QUIZ_NOT_FOUND", `Quiz ${uuid} payload was not valid JSON`, {
      status: 200,
      meta: { quizId: uuid, cause: response.parseError },
    });
  }

  const normalized = normalizeQuiz(response.json);
  if (!normalized.quizId) normalized.quizId = uuid;
  return normalized;
}

/**
 * @param {unknown} limit
 * @returns {number} Integer in [1, MAX_SEARCH_LIMIT].
 */
function boundSearchLimit(limit) {
  const numeric = Number(limit);
  if (!Number.isFinite(numeric)) return DEFAULT_SEARCH_LIMIT;
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(numeric)));
}

/**
 * @param {unknown} cover Raw `card.cover` value.
 * @returns {unknown} Cover URL/value when present, otherwise null.
 */
function readCover(cover) {
  if (typeof cover === "string") return cover.trim() || null;
  return cover ?? null;
}

/**
 * Search public Kahoot quizzes by free-text query.
 *
 * @param {string} query Search text. Empty/whitespace returns [] without a request.
 * @param {{ limit?: number, fetchImpl?: Function, timeoutMs?: number, userAgent?: string }} [options]
 * @returns {Promise<Array<{ uuid: string|null, title: string, description: string, cover: unknown }>>}
 * @throws {Error} `.code === "ORACLE_HTTP"` with `.status` on non-200 or network failure (status 0);
 *   `"ORACLE_TIMEOUT"` when aborted by timeout.
 */
export async function searchQuizzes(
  query,
  { limit = DEFAULT_SEARCH_LIMIT, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, userAgent = USER_AGENT } = {},
) {
  const searchText = typeof query === "string" ? query.trim() : "";
  if (!searchText) return [];

  const timeout = normalizeTimeout(timeoutMs);
  const boundedLimit = boundSearchLimit(limit);
  const url = `${SEARCH_ENDPOINT}?query=${encodeURIComponent(searchText)}&limit=${boundedLimit}`;

  let response;
  try {
    response = await requestJson(url, { fetchImpl, timeoutMs: timeout, userAgent });
  } catch (cause) {
    if (isAbortError(cause)) {
      throw makeOracleError("ORACLE_TIMEOUT", `Search request timed out after ${timeout}ms`, { status: 0 });
    }
    throw makeOracleError("ORACLE_HTTP", `Search request failed: ${cause?.message ?? "network error"}`, {
      status: 0,
      meta: { cause },
    });
  }

  if (response.status !== 200) {
    throw makeOracleError("ORACLE_HTTP", `Search responded with HTTP ${response.status}`, {
      status: response.status,
    });
  }
  if (!isRecord(response.json)) {
    throw makeOracleError("ORACLE_HTTP", "Search returned an unreadable payload", { status: 200 });
  }

  const entities = Array.isArray(response.json.entities) ? response.json.entities : [];
  const results = [];
  for (const entity of entities) {
    const card = isRecord(entity) && isRecord(entity.card) ? entity.card : null;
    if (!card) continue;
    results.push({
      uuid: readNonEmptyString(card.uuid),
      title: readNonEmptyString(card.title) ?? "",
      description: readNonEmptyString(card.description) ?? "",
      cover: readCover(card.cover),
    });
  }
  return results;
}

/**
 * @param {unknown} pin
 * @returns {string} Digit-only PIN string, or "" when the input is not PIN-shaped.
 */
function normalizePin(pin) {
  if (typeof pin === "number") {
    return Number.isInteger(pin) && pin >= 0 ? String(pin) : "";
  }
  if (typeof pin === "string") {
    const trimmed = pin.trim();
    return PIN_PATTERN.test(trimmed) ? trimmed : "";
  }
  return "";
}

/**
 * Depth-first scan of arbitrary JSON for the first UUID-shaped string and the first
 * title-like string stored under a `title`, `name`, or `quizTitle` key.
 *
 * @param {unknown} root Parsed JSON document.
 * @returns {{ quizId: string|null, title: string|null }}
 */
function scanForQuizIdentity(root) {
  const found = { quizId: null, title: null };
  const seen = new WeakSet();

  const isComplete = () => found.quizId !== null && found.title !== null;

  const visit = (node) => {
    if (isComplete()) return;
    if (typeof node === "string") {
      if (found.quizId === null) {
        const match = UUID_EMBEDDED_PATTERN.exec(node);
        if (match) found.quizId = match[0].toLowerCase();
      }
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
        if (isComplete()) return;
      }
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (found.quizId === null) {
        const keyMatch = UUID_EMBEDDED_PATTERN.exec(key);
        if (keyMatch) found.quizId = keyMatch[0].toLowerCase();
      }
      if (found.title === null && TITLE_KEYS.has(key.toLowerCase()) && typeof value === "string" && value.trim()) {
        found.title = value.trim();
        if (isComplete()) return;
        continue;
      }
      visit(value);
      if (isComplete()) return;
    }
  };

  visit(root);
  return found;
}

/**
 * Read the public gameplay-services "ghost answers" feed for one live game.
 *
 * The player client itself calls this (GET `…/gameplay-services/events/v1/game/{gameApiId}/answers`,
 * Authorization: null) to show ghost answers. The feed is empty until the game's first answer
 * is recorded, then every record repeats the game's quiz UUID as `kahootId` and every graded
 * answer carries `answerData.choiceIndex` + `answerData.isCorrect` while the block is still open.
 * Never throws: returns [] on network failure, timeout, non-200, or a non-array body.
 *
 * @param {string} gameApiId `gameApiId` from the player recovery packet (id 17, top level).
 * @param {{ fetchImpl?: Function, timeoutMs?: number, userAgent?: string }} [options]
 * @returns {Promise<Array<{ kahootId: string|null, blockIndex: number|null, choiceIndex: number|null,
 *   isCorrect: boolean|null, nickname: string, type: string }>>}
 */
export async function fetchGameAnswers(
  gameApiId,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, userAgent = USER_AGENT } = {},
) {
  const gameId = typeof gameApiId === "string" ? gameApiId.trim() : "";
  if (!UUID_EXACT_PATTERN.test(gameId)) return [];

  let response;
  try {
    response = await requestJson(`${GAMEPLAY_ENDPOINT}/${encodeURIComponent(gameId)}/answers`, {
      fetchImpl,
      timeoutMs: normalizeTimeout(timeoutMs),
      userAgent,
    });
  } catch {
    return [];
  }
  if (response.status !== 200 || !Array.isArray(response.json)) return [];

  const answers = [];
  for (const record of response.json) {
    if (!isRecord(record)) continue;
    const event = isRecord(record.event) ? record.event : {};
    const answerData = isRecord(event.answerData) ? event.answerData : {};
    // The live wire keys blocks by `gameBlockIndex` (the client calls it questionNumber and
    // echoes it as `questionIndex` in answer packets). The feed's `inGameBlockIndex` is that
    // same game-session index; `originalBlockIndex` is the block's position in the source quiz
    // and drifts whenever blocks are skipped or replayed — only fall back to it when in-game is absent.
    // Number(null) is 0, so a missing index must be rejected before coercion — never treat
    // an absent block index as block 0.
    const readBlockIndex = (value) => {
      if (value === null || value === undefined || value === "") return NaN;
      const numeric = Number(value);
      return Number.isInteger(numeric) && numeric >= 0 ? numeric : NaN;
    };
    const inGameBlock = readBlockIndex(event.inGameBlockIndex);
    const originalBlock = readBlockIndex(event.originalBlockIndex);
    const block = Number.isInteger(inGameBlock) ? inGameBlock : originalBlock;
    answers.push({
      kahootId: readNonEmptyString(record.kahootId),
      blockIndex: Number.isInteger(block) && block >= 0 ? block : null,
      choiceIndex: Number.isInteger(answerData.choiceIndex) ? answerData.choiceIndex : null,
      isCorrect: typeof answerData.isCorrect === "boolean" ? answerData.isCorrect : null,
      nickname: typeof event.nickname === "string" ? event.nickname : "",
      type: readNonEmptyString(answerData.type) ?? readNonEmptyString(event.type) ?? "",
    });
  }
  return answers;
}

/**
 * Resolve a game PIN to its quiz UUID and title via the public challenge endpoint.
 * Never throws: returns null on 400/404, any other non-200, network failure, timeout, bad JSON, or no UUID found.
 *
 * @param {string|number} pin Game PIN (digits).
 * @param {{ fetchImpl?: Function, timeoutMs?: number, userAgent?: string }} [options]
 * @returns {Promise<{ quizId: string, title: string|null }|null>}
 */
export async function resolvePin(
  pin,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, userAgent = USER_AGENT } = {},
) {
  try {
    const pinText = normalizePin(pin);
    if (!pinText) return null;

    const response = await requestJson(`${PIN_ENDPOINT}/${encodeURIComponent(pinText)}`, {
      fetchImpl,
      timeoutMs: normalizeTimeout(timeoutMs),
      userAgent,
    });
    if (response.status !== 200 || response.json == null) return null;

    const identity = scanForQuizIdentity(response.json);
    if (!identity.quizId) return null;
    return { quizId: identity.quizId, title: identity.title ?? null };
  } catch {
    return null;
  }
}
