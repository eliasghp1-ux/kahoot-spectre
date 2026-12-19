// server/kahoot/livekey.js — extract question text, choices and correct flags from live player packets.
// The Kahoot controller bundle builds its question board from the START_QUESTION / GET_READY payload:
//   reduceNewQuestionDataPayload copies `choices`, `title`, `description`, `type`, `layout`,
//   `numberOfChoices`, `gameBlockIndex`, `totalGameBlockCount`, `timeAvailable`, `timeRemaining`
//   verbatim, and QuizBoard reads `choices[i].correct` to score the player's pick.
// That means the live game stream itself carries the answer key, so a PIN is all the console needs.

const UUID_EXACT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TITLE_KEYS = ["title", "question", "gameBlockTitle", "questionText", "text"];
const DESCRIPTION_KEYS = ["description", "gameBlockDescription"];
const TYPE_KEYS = ["gameBlockType", "blockType", "type"];
const MAX_IDENTITY_DEPTH = 6;

/**
 * Coerce a value to a non-negative integer, or null.
 * @param {unknown} value
 * @returns {number|null}
 */
function asInt(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : null;
}

/**
 * Pull the display text out of one choice entry. Live payloads use `answer`; some
 * variants use `text`, `label`, or a plain string.
 * @param {unknown} choice
 * @returns {string}
 */
export function choiceTextOf(choice) {
  if (choice === null || choice === undefined) return "";
  if (typeof choice === "string" || typeof choice === "number") return String(choice);
  if (typeof choice !== "object") return "";
  const source = choice.answer ?? choice.text ?? choice.label ?? choice.title ?? "";
  return typeof source === "string" ? source : String(source ?? "");
}

/**
 * True when a choice entry is explicitly flagged correct. Only `true`, `1`, or `"true"`
 * count — a truthy label or a missing field does not.
 * @param {unknown} choice
 * @returns {boolean}
 */
export function isCorrectChoice(choice) {
  if (!choice || typeof choice !== "object") return false;
  return choice.correct === true || choice.isCorrect === true || choice.correct === 1 || choice.correct === "true";
}

/**
 * Lowercase, strip punctuation, collapse whitespace — the comparison key for question text.
 * @param {unknown} text
 * @returns {string}
 */
export function normalizeQuestionText(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @param {Record<string, unknown>} source
 * @param {string[]} keys
 * @returns {string}
 */
function firstString(source, keys) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

/**
 * Unwrap a packet whose question fields sit one level deep under `payload`.
 * @param {Record<string, unknown>} content
 * @returns {Record<string, unknown>}
 */
function unwrap(content) {
  const direct = Array.isArray(content.choices) || typeof content.title === "string" || typeof content.question === "string";
  if (direct) return content;
  if (content.payload && typeof content.payload === "object" && !Array.isArray(content.payload)) {
    return /** @type {Record<string, unknown>} */ (content.payload);
  }
  return content;
}

/**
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
 * Read the slider range out of a live block payload. The controller reducer exposes it as
 * `slider: {unit, start, end, step}`; raw server blocks use `choiceRange` or top-level
 * `minRange/maxRange/step/unit`. Only start/end/step/unit (and `correct` when the block carries it).
 *
 * @param {Record<string, unknown>} content
 * @returns {Record<string, number|string>|null}
 */
function extractSliderRange(content) {
  const nested =
    content.question && typeof content.question === "object" && !Array.isArray(content.question)
      ? /** @type {Record<string, unknown>} */ (content.question)
      : null;
  const candidates = [content.choiceRange, nested?.choiceRange, content.slider, nested?.slider];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const source = /** @type {Record<string, unknown>} */ (candidate);
    const start = finiteNumber(source.start ?? source.minRange ?? source.min);
    const end = finiteNumber(source.end ?? source.maxRange ?? source.max);
    const step = finiteNumber(source.step);
    const correct = finiteNumber(source.correct ?? source.correctAnswer);
    const tolerance = finiteNumber(source.tolerance);
    if (start === null && end === null && correct === null) continue;
    return buildRange(start, end, step, correct, tolerance, source.unit);
  }
  const start = finiteNumber(content.minRange ?? content.min);
  const end = finiteNumber(content.maxRange ?? content.max);
  const step = finiteNumber(content.step);
  const correct = finiteNumber(content.correct ?? content.correctAnswer);
  if (start === null && end === null && correct === null) return null;
  return buildRange(start, end, step, correct, null, content.unit);
}

/**
 * @param {number|null} start
 * @param {number|null} end
 * @param {number|null} step
 * @param {number|null} correct
 * @param {number|null} tolerance
 * @param {unknown} unit
 * @returns {Record<string, number|string>}
 */
function buildRange(start, end, step, correct, tolerance, unit) {
  /** @type {Record<string, number|string>} */
  const range = {};
  if (start !== null) range.start = start;
  if (end !== null) range.end = end;
  if (step !== null) range.step = step;
  if (correct !== null) range.correct = correct;
  if (tolerance !== null) range.tolerance = tolerance;
  if (typeof unit === "string" && unit.trim() !== "") range.unit = unit.trim();
  return range;
}

/**
 * @param {Record<string, unknown>} content
 * @returns {Array<Record<string, unknown>>|null}
 */
function extractChoiceShapes(content) {
  const nested =
    content.question && typeof content.question === "object" && !Array.isArray(content.question)
      ? /** @type {Record<string, unknown>} */ (content.question)
      : null;
  const raw = Array.isArray(content.choiceShapes)
    ? content.choiceShapes
    : Array.isArray(nested?.choiceShapes)
      ? /** @type {unknown[]} */ (nested.choiceShapes)
      : null;
  if (!raw) return null;
  const shapes = raw
    .filter((shape) => shape !== null && typeof shape === "object" && !Array.isArray(shape))
    .map((shape) => ({ .../** @type {Record<string, unknown>} */ (shape) }));
  return shapes.length > 0 ? shapes : null;
}

/**
 * @param {Record<string, unknown>} content
 * @returns {{ width: number, height: number }|null}
 */
function extractImageMetadata(content) {
  const nested =
    content.question && typeof content.question === "object" && !Array.isArray(content.question)
      ? /** @type {Record<string, unknown>} */ (content.question)
      : null;
  for (const source of [content.imageMetadata, nested?.imageMetadata]) {
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    const meta = /** @type {Record<string, unknown>} */ (source);
    const width = finiteNumber(meta.width);
    const height = finiteNumber(meta.height);
    if (width !== null && height !== null && width > 0 && height > 0) return { width, height };
  }
  return null;
}

/**
 * Normalize a single question/ready/start packet content into the live-key shape.
 * Returns null when the content carries nothing usable (no choices, no text, no indices).
 *
 * @param {unknown} raw Parsed packet content.
 * @returns {{
 *   blockIndex: number|null, questionIndex: number|null, title: string, description: string,
 *   type: string, choices: Array<{ index: number, text: string, correct: boolean }>, correct: number[],
 *   numberOfChoices: number, timeAvailable: number|null, timeRemaining: number|null,
 *   totalGameBlockCount: number|null, pointsMultiplier: number|null, quizId: string|null,
 *   quizTitle: string|null, layout: string, extensiveMode: boolean,
 *   choiceRange?: Record<string, number|string>,
 *   choiceShapes?: Array<Record<string, unknown>>, imageMetadata?: { width: number, height: number }
 * }|null}
 */
export function extractLiveQuestion(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const content = unwrap(/** @type {Record<string, unknown>} */ (raw));

  const rawChoices = Array.isArray(content.choices)
    ? content.choices
    : Array.isArray(content.answers)
      ? content.answers
      : null;
  const choices = rawChoices
    ? rawChoices.map((entry, index) => ({
        index,
        text: choiceTextOf(entry).trim(),
        correct: isCorrectChoice(entry),
      }))
    : [];
  const correct = choices.filter((choice) => choice.correct).map((choice) => choice.index);

  const blockIndex = asInt(content.gameBlockIndex ?? content.blockIndex ?? content.questionNumber);
  const questionIndex = asInt(content.questionIndex);
  const title = firstString(content, TITLE_KEYS);
  const description = firstString(content, DESCRIPTION_KEYS);
  const type = firstString(content, TYPE_KEYS);

  const declaredChoices = asInt(content.numberOfChoices);
  const numberOfChoices = declaredChoices !== null && declaredChoices > 0 ? declaredChoices : choices.length;

  const timeAvailable = asInt(content.timeAvailable ?? content.getReadyTimeAvailable);
  const timeRemaining = asInt(content.timeRemaining ?? content.getReadyTimeRemaining);
  const totalGameBlockCount = asInt(content.totalGameBlockCount);
  const pointsMultiplier = typeof content.pointsMultiplier === "number" ? content.pointsMultiplier : null;

  const rawQuizId = content.quizId ?? content.kahootId ?? null;
  const quizId = typeof rawQuizId === "string" && UUID_EXACT_PATTERN.test(rawQuizId.trim()) ? rawQuizId.trim().toLowerCase() : null;
  const rawQuizTitle = content.quizTitle ?? content.kahootTitle ?? null;
  const quizTitle = typeof rawQuizTitle === "string" && rawQuizTitle.trim() !== "" ? rawQuizTitle.trim() : null;

  const choiceRange = extractSliderRange(content);
  const choiceShapes = extractChoiceShapes(content);
  const imageMetadata = extractImageMetadata(content);
  const ordered = type.toLowerCase() === "jumble";
  // `layout` decides true/false quizzes (never shuffled) and `extensiveMode` tells the
  // engine the choice array is authoritative for display order (no shuffle in the bundle).
  const rawLayout = content.layout ?? content.gameBlockLayout ?? null;
  const layout = typeof rawLayout === "string" ? rawLayout.trim() : "";
  const extensiveMode = content.extensiveMode === true;

  const usable =
    choices.length > 0 ||
    title !== "" ||
    blockIndex !== null ||
    questionIndex !== null ||
    choiceRange !== null ||
    choiceShapes !== null;
  if (!usable) return null;

  /** @type {Record<string, unknown>} */
  const live = {
    blockIndex,
    questionIndex,
    title,
    description,
    type,
    choices,
    correct,
    numberOfChoices,
    timeAvailable,
    timeRemaining,
    totalGameBlockCount,
    pointsMultiplier,
    quizId,
    quizTitle,
    layout,
    extensiveMode,
  };
  if (choiceRange !== null) live.choiceRange = choiceRange;
  if (choiceShapes !== null) live.choiceShapes = choiceShapes;
  if (imageMetadata !== null) live.imageMetadata = imageMetadata;
  if (ordered) live.ordered = true;
  return /** @type {NonNullable<ReturnType<typeof extractLiveQuestion>>} */ (/** @type {unknown} */ (live));
}

/**
 * Merge two live-question observations for the same block, keeping the richer fields from
 * each. Incoming choices win on text; an existing `correct` flag survives if the newer
 * packet dropped it.
 *
 * @param {ReturnType<typeof extractLiveQuestion>|null|undefined} existing
 * @param {NonNullable<ReturnType<typeof extractLiveQuestion>>} incoming
 * @returns {NonNullable<ReturnType<typeof extractLiveQuestion>>}
 */
export function mergeLiveQuestion(existing, incoming) {
  const previous = existing || null;

  let choices;
  if (incoming.choices.length > 0) {
    choices = incoming.choices.map((choice, index) => ({
      index,
      text: choice.text || previous?.choices?.[index]?.text || "",
      correct: choice.correct || Boolean(previous?.choices?.[index]?.correct),
    }));
  } else {
    choices = previous?.choices ? previous.choices.map((choice) => ({ ...choice })) : [];
  }

  const correctSet = new Set();
  for (const value of previous?.correct ?? []) correctSet.add(value);
  for (const value of incoming.correct ?? []) correctSet.add(value);
  for (const choice of choices) if (choice.correct) correctSet.add(choice.index);
  const correct = [...correctSet]
    .filter((value) => Number.isInteger(value) && value >= 0 && (choices.length === 0 || value < choices.length))
    .sort((left, right) => left - right);

  const declaredChoices = Number(incoming.numberOfChoices) || choices.length || Number(previous?.numberOfChoices) || 0;
  const mergedType = incoming.type || previous?.type || "";

  /** @type {Record<string, unknown>} */
  const merged = {
    blockIndex: incoming.blockIndex ?? previous?.blockIndex ?? null,
    questionIndex: incoming.questionIndex ?? previous?.questionIndex ?? null,
    title: incoming.title || previous?.title || "",
    description: incoming.description || previous?.description || "",
    type: mergedType,
    choices,
    correct,
    numberOfChoices: declaredChoices,
    timeAvailable: incoming.timeAvailable ?? previous?.timeAvailable ?? null,
    timeRemaining: incoming.timeRemaining ?? previous?.timeRemaining ?? null,
    totalGameBlockCount: incoming.totalGameBlockCount ?? previous?.totalGameBlockCount ?? null,
    pointsMultiplier: incoming.pointsMultiplier ?? previous?.pointsMultiplier ?? null,
    quizId: incoming.quizId ?? previous?.quizId ?? null,
    quizTitle: incoming.quizTitle ?? previous?.quizTitle ?? null,
    layout: incoming.layout || previous?.layout || "",
    extensiveMode: incoming.extensiveMode === true || previous?.extensiveMode === true,
  };

  const choiceRange = incoming.choiceRange ?? previous?.choiceRange ?? null;
  if (choiceRange) merged.choiceRange = { ...choiceRange };
  const choiceShapes = incoming.choiceShapes ?? previous?.choiceShapes ?? null;
  if (Array.isArray(choiceShapes) && choiceShapes.length > 0) {
    merged.choiceShapes = choiceShapes.map((shape) => ({ ...shape }));
  }
  const imageMetadata = incoming.imageMetadata ?? previous?.imageMetadata ?? null;
  if (imageMetadata && Number.isFinite(imageMetadata.width) && Number.isFinite(imageMetadata.height)) {
    merged.imageMetadata = { width: imageMetadata.width, height: imageMetadata.height };
  }
  if (incoming.ordered === true || previous?.ordered === true || mergedType.toLowerCase() === "jumble") {
    merged.ordered = true;
  }
  return /** @type {NonNullable<ReturnType<typeof extractLiveQuestion>>} */ (/** @type {unknown} */ (merged));
}

/**
 * Depth-first scan of a game-over / ranking payload for the quiz UUID and quiz title.
 * Only keys that say "quiz"/"kahoot" count for the title, so a question's own `title`
 * field is never mistaken for the quiz title.
 *
 * @param {unknown} root
 * @returns {{ quizId: string|null, quizTitle: string|null }|null}
 */
export function extractQuizIdentity(root) {
  const found = { quizId: null, quizTitle: null };
  const seen = new WeakSet();

  const complete = () => found.quizId !== null && found.quizTitle !== null;

  const visit = (node, depth) => {
    if (complete() || depth > MAX_IDENTITY_DEPTH) return;
    if (node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
        if (complete()) return;
      }
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const lower = key.toLowerCase();
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "") continue;
        // Only keys that name the quiz count. Game payloads also carry hostId,
        // organisationId, themeId and other UUIDs that are not the quiz.
        if (
          found.quizId === null &&
          (lower === "quizid" || lower === "kahootid" || lower === "quizuuid") &&
          UUID_EXACT_PATTERN.test(trimmed)
        ) {
          found.quizId = trimmed.toLowerCase();
        }
        if (found.quizTitle === null && (lower === "quiztitle" || lower === "kahoottitle")) {
          found.quizTitle = trimmed;
        }
      } else if (value !== null && typeof value === "object") {
        visit(value, depth + 1);
      }
      if (complete()) return;
    }
  };

  visit(root, 0);
  return found.quizId !== null || found.quizTitle !== null ? found : null;
}
