// server/kahoot/answers.js — per-type id-45 answer payloads for every Kahoot game block type.
// Shapes come from the live controller bundle (`submitAnswerEpic` forwards the board payload
// verbatim as `gameBlockAnswer({...payload, questionIndex})`):
//   quiz            { type: "quiz", choice: <index> }
//   jumble          { type: "jumble", choice: <order array of live choice indices> }
//   open_ended      { type: "open_ended", text: "<answer text>" }
//   multiple_select { type: "multiple_select_quiz" | "multiple_select_poll", choice: [<indices>] }
//   survey          { type: "survey", choice: <index> }
//   slider          { type: "slider", choice: <numeric value> }
//   pin_it          { type: "pin_it", pin: { x, y }, choice: [x, y] }  // percent 0..100
//   drop_pin        { type: "drop_pin", pin: { x, y } }
// Non-scored voter types (word_cloud, feedback, brainstorming, scale, nps, content) return null.

const CONTENT_TYPES = new Set(["content", "word_cloud", "feedback", "brainstorming", "scale", "nps"]);

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function finite(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return null;
}

/**
 * @param {unknown} type
 * @returns {string} lowercased block type
 */
export function normalizeBlockType(type) {
  return String(type ?? "").toLowerCase().trim();
}

/**
 * Normalize a sliders `choiceRange` / live `{minRange,maxRange,step,unit}` block into one shape.
 *
 * @param {unknown} source
 * @returns {{ start?: number, end?: number, step?: number, correct?: number, tolerance?: number, unit?: string }|null}
 */
export function normalizeSliderRange(source) {
  if (source === null || typeof source !== "object" || Array.isArray(source)) return null;
  const record = /** @type {Record<string, unknown>} */ (source);
  const inner =
    record.choiceRange && typeof record.choiceRange === "object" && !Array.isArray(record.choiceRange)
      ? /** @type {Record<string, unknown>} */ (record.choiceRange)
      : record.slider && typeof record.slider === "object" && !Array.isArray(record.slider)
        ? /** @type {Record<string, unknown>} */ (record.slider)
        : record;
  const start = finite(inner.start ?? inner.minRange ?? record.minRange);
  const end = finite(inner.end ?? inner.maxRange ?? record.maxRange);
  const step = finite(inner.step ?? record.step);
  const correct = finite(inner.correct ?? inner.correctAnswer);
  const tolerance = finite(inner.tolerance);
  const unitSource = inner.unit ?? record.unit;
  const range = {};
  if (start !== null) range.start = start;
  if (end !== null) range.end = end;
  if (step !== null) range.step = step;
  if (correct !== null) range.correct = correct;
  if (tolerance !== null) range.tolerance = tolerance;
  if (typeof unitSource === "string" && unitSource.trim() !== "") range.unit = unitSource.trim();
  return Object.keys(range).length > 0 ? range : null;
}

/**
 * Normalize an image metadata blob down to the dimensions pin-it needs.
 *
 * @param {unknown} meta
 * @returns {{ width: number, height: number }|null}
 */
export function normalizeImageMetadata(meta) {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return null;
  const record = /** @type {Record<string, unknown>} */ (meta);
  const width = finite(record.width);
  const height = finite(record.height);
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * Compute the center of the first pin-it choice shape in percent coordinates (0..100).
 * The controller's `mapPinToPixel` multiplies the submitted percent pin by imageWidth/100 and
 * imageHeight/100 and compares it directly against `choiceShapes`, so shapes are in image
 * pixel space while the wire `pin` / `choice` values are percent.
 *
 * @param {unknown} shapes
 * @param {unknown} imageMetadata
 * @returns {{ x: number, y: number }|null}
 */
export function pinFromChoiceShapes(shapes, imageMetadata) {
  if (!Array.isArray(shapes)) return null;
  const meta = normalizeImageMetadata(imageMetadata);
  for (const shape of shapes) {
    if (shape === null || typeof shape !== "object" || Array.isArray(shape)) continue;
    const record = /** @type {Record<string, unknown>} */ (shape);
    const kind = String(record.type ?? "rect").toLowerCase();
    let centerX = null;
    let centerY = null;
    if (kind === "ellipse" || kind === "circle") {
      centerX = finite(record.x);
      centerY = finite(record.y);
    } else if (kind === "polygon" && Array.isArray(record.points) && record.points.length > 0) {
      const points = record.points
        .filter((point) => point !== null && typeof point === "object")
        .map((point) => ({ x: finite(point.x), y: finite(point.y) }))
        .filter((point) => point.x !== null && point.y !== null);
      if (points.length === 0) continue;
      centerX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
      centerY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
    } else {
      const x = finite(record.x);
      const y = finite(record.y);
      const width = finite(record.width);
      const height = finite(record.height);
      if (x === null || y === null || width === null || height === null) continue;
      centerX = x + width / 2;
      centerY = y + height / 2;
    }
    if (centerX === null || centerY === null) continue;

    let percentX = centerX;
    let percentY = centerY;
    if (meta) {
      percentX = (centerX / meta.width) * 100;
      percentY = (centerY / meta.height) * 100;
    } else if (Math.abs(centerX) > 100 || Math.abs(centerY) > 100) {
      // Pixel-space shape without image dimensions cannot be converted to percent.
      continue;
    }
    const clampPercent = (value) => Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
    return { x: clampPercent(percentX), y: clampPercent(percentY) };
  }
  return null;
}

/**
 * Resolve the block type from the first non-empty candidate.
 *
 * @param {...unknown} candidates
 * @returns {string}
 */
export function resolveBlockType(...candidates) {
  for (const candidate of candidates) {
    const kind = normalizeBlockType(candidate);
    if (kind !== "") return kind;
  }
  return "";
}

/**
 * True when the block type can receive an answer payload at all (excludes content,
 * word_cloud, feedback, brainstorming, scale, nps).
 *
 * @param {...unknown} candidates
 * @returns {boolean}
 */
export function isAnswerableBlockType(...candidates) {
  return !CONTENT_TYPES.has(resolveBlockType(...candidates));
}

/**
 * Pull the per-type metadata a payload needs from whichever source has it.
 *
 * @param {{ key?: object|null, live?: object|null, question?: object|null }} sources
 */
function collectPayloadHints({ key = null, live = null, question = null }) {
  return {
    correct: Array.isArray(key?.correct) ? key.correct.filter((index) => Number.isInteger(index) && index >= 0) : [],
    choices: Array.isArray(key?.choices) ? key.choices : [],
    accepted: Array.isArray(key?.accepted)
      ? key.accepted
      : Array.isArray(question?.accepted)
        ? question.accepted
        : Array.isArray(live?.accepted)
          ? live.accepted
          : [],
    choiceRange: key?.choiceRange ?? question?.choiceRange ?? live?.choiceRange ?? null,
    choiceShapes: key?.choiceShapes ?? question?.choiceShapes ?? live?.choiceShapes ?? null,
    imageMetadata: key?.imageMetadata ?? question?.imageMetadata ?? live?.imageMetadata ?? null,
  };
}

/**
 * Build the id-45 answer content for a block (without `questionIndex`, which `session.answer` adds).
 *
 * @param {{ type?: unknown, key?: object|null, live?: object|null, question?: object|null, choice?: number|null }} input
 * @returns {object|null} payload, or null when the block cannot be answered yet / is not answerable
 */
export function buildAnswerPayload({ type = "", key = null, live = null, question = null, choice = null } = {}) {
  const kind = resolveBlockType(type, key?.type, live?.type, question?.type);
  const hints = collectPayloadHints({ key, live, question });
  const { correct, choices, accepted, choiceRange, choiceShapes, imageMetadata } = hints;

  if (kind === "jumble") {
    if (correct.length === 0) return null;
    return { type: "jumble", choice: correct.slice() };
  }

  if (kind === "open_ended") {
    let text = "";
    if (Array.isArray(accepted) && accepted.length > 0) {
      const first = accepted.find((value) => typeof value === "string" && value.trim() !== "");
      if (first) text = first;
    }
    if (text === "") {
      for (const index of correct) {
        const candidate = choices[index];
        if (typeof candidate === "string" && candidate.trim() !== "") {
          text = candidate;
          break;
        }
      }
    }
    if (text === "") {
      const fallback = choices.find((value) => typeof value === "string" && value.trim() !== "");
      if (fallback) text = fallback;
    }
    if (text === "") return null;
    return { type: "open_ended", text };
  }

  if (kind === "multiple_select_quiz") {
    if (correct.length === 0) return null;
    return { type: "multiple_select_quiz", choice: correct.slice() };
  }

  if (kind === "multiple_select_poll") {
    const selected = correct.length > 0 ? correct.slice() : [0];
    return { type: "multiple_select_poll", choice: selected };
  }

  if (kind === "survey") {
    const option = Number.isInteger(choice) && choice >= 0 ? choice : correct.length > 0 ? correct[0] : 0;
    return { type: "survey", choice: option };
  }

  if (kind === "slider") {
    const value = finite(choiceRange?.correct);
    if (value === null) return null;
    return { type: "slider", choice: value };
  }

  if (kind === "pin_it") {
    const pin = pinFromChoiceShapes(choiceShapes, imageMetadata);
    if (!pin) return null;
    return { type: "pin_it", pin, choice: [pin.x, pin.y] };
  }

  if (kind === "drop_pin") {
    return { type: "drop_pin", pin: { x: 50, y: 50 } };
  }

  if (CONTENT_TYPES.has(kind)) return null;

  // Standard quiz (true/false blocks arrive as `quiz`, REST quizzes may say `true_false`).
  const picked = Number.isInteger(choice) && choice >= 0 ? choice : correct.length > 0 ? correct[0] : null;
  if (picked === null) return null;
  return { type: "quiz", choice: picked };
}

/**
 * A deliberately wrong payload for a block, used when a bot rolls a miss.
 *
 * @param {{ type?: unknown, key?: object|null, live?: object|null, question?: object|null, numberOfChoices?: number }} input
 * @returns {object|null}
 */
export function buildWrongAnswerPayload({ type = "", key = null, live = null, question = null, numberOfChoices = 4 } = {}) {
  const kind = resolveBlockType(type, key?.type, live?.type, question?.type);
  const hints = collectPayloadHints({ key, live, question });
  const { correct, choiceRange, choiceShapes, imageMetadata } = hints;
  const count = Math.max(1, Number.isInteger(numberOfChoices) && numberOfChoices > 0 ? numberOfChoices : 4);

  if (kind === "jumble") {
    const order = correct.length > 1 ? correct.slice().reverse() : Array.from({ length: Math.max(2, count) }, (_, index) => index);
    return { type: "jumble", choice: order };
  }
  if (kind === "open_ended") {
    return { type: "open_ended", text: "wrong answer" };
  }
  if (kind === "multiple_select_quiz") {
    const wrong = [];
    for (let index = 0; index < count && wrong.length === 0; index += 1) {
      if (!correct.includes(index)) wrong.push(index);
    }
    if (wrong.length === 0) wrong.push(0);
    return { type: "multiple_select_quiz", choice: wrong };
  }
  if (kind === "multiple_select_poll") {
    return { type: "multiple_select_poll", choice: [count > 1 ? 1 : 0] };
  }
  if (kind === "survey") {
    return { type: "survey", choice: count > 1 ? 1 : 0 };
  }
  if (kind === "slider") {
    const start = finite(choiceRange?.start);
    const end = finite(choiceRange?.end);
    const answer = finite(choiceRange?.correct);
    let wrong = start !== null ? start : end !== null ? end : 0;
    if (wrong === answer) {
      if (end !== null && end !== answer) wrong = end;
      else wrong = answer + 1;
    }
    return { type: "slider", choice: wrong };
  }
  if (kind === "pin_it") {
    // Corner of the image — furthest from any centered pin-it shape.
    return { type: "pin_it", pin: { x: 1, y: 1 }, choice: [1, 1] };
  }
  if (kind === "drop_pin") {
    return { type: "drop_pin", pin: { x: 50, y: 50 } };
  }
  if (CONTENT_TYPES.has(kind)) return null;

  for (let index = 0; index < count; index += 1) {
    if (!correct.includes(index)) return { type: "quiz", choice: index };
  }
  return { type: "quiz", choice: 0 };
}

/**
 * Random/blind payload for the flooder or the blindGuess module.
 *
 * @param {{ type?: unknown, key?: object|null, live?: object|null, question?: object|null, numberOfChoices?: number, random?: number }} input
 * @returns {object|null}
 */
export function buildBlindGuessPayload({
  type = "",
  key = null,
  live = null,
  question = null,
  numberOfChoices = 4,
  random = Math.random(),
} = {}) {
  const kind = resolveBlockType(type, key?.type, live?.type, question?.type);
  const count = Math.max(1, Number.isInteger(numberOfChoices) && numberOfChoices > 0 ? numberOfChoices : 4);
  if (kind === "" || kind === "quiz" || kind === "true_false") {
    const roll = Math.min(0.999999, Math.max(0, Number.isFinite(random) ? random : Math.random()));
    return { type: "quiz", choice: Math.floor(roll * count) };
  }
  if (kind === "jumble") {
    const base = Array.isArray(key?.correct) && key.correct.length > 1 ? key.correct.slice() : Array.from({ length: Math.max(2, count) }, (_, index) => index);
    return { type: "jumble", choice: base.reverse() };
  }
  if (kind === "slider") {
    const range = collectPayloadHints({ key, live, question }).choiceRange;
    const start = finite(range?.start) ?? 0;
    const end = finite(range?.end) ?? 10;
    const roll = Math.min(0.999999, Math.max(0, Number.isFinite(random) ? random : Math.random()));
    const value = start + (end - start) * roll;
    return { type: "slider", choice: Math.round(value * 100) / 100 };
  }
  return buildWrongAnswerPayload({ type: kind, key, live, question, numberOfChoices: count });
}

/**
 * Short human-readable answer description for logs.
 *
 * @param {object|null} payload
 * @returns {string}
 */
export function describeAnswerPayload(payload) {
  if (!payload || typeof payload !== "object") return "no answer";
  const { type } = payload;
  if (type === "quiz" || type === "survey") return `choice ${Number(payload.choice) + 1}`;
  if (type === "jumble") return `order [${(payload.choice ?? []).map((index) => index + 1).join(", ")}]`;
  if (type === "multiple_select_quiz" || type === "multiple_select_poll") {
    return `choices [${(payload.choice ?? []).map((index) => index + 1).join(", ")}]`;
  }
  if (type === "open_ended") return `text "${payload.text}"`;
  if (type === "slider") return `value ${payload.choice}`;
  if (type === "pin_it" || type === "drop_pin") {
    return `pin (${payload.pin?.x ?? "?"}, ${payload.pin?.y ?? "?"})`;
  }
  return `${type}`;
}
