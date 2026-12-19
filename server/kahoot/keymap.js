// KeyMap: answer-key resolution with learned overrides, offset calibration and text fallback.
// Implements the `server/kahoot/keymap.js` contract in ARCHITECTURE.md.

const DEFAULT_CHOICE_COUNT = 4;
const MIN_TEXT_MATCH_LENGTH = 12;
const TEXT_MATCH_LENGTH = 48;
const OFFSET_OBSERVATIONS_REQUIRED = 2;

const CONFIDENCE_LEARNED = 1;
const CONFIDENCE_QUESTION_INDEX = 0.9;
const CONFIDENCE_OFFSET_INDEX = 0.75;
const CONFIDENCE_TEXT = 0.6;
const CONFIDENCE_NONE = 0;

/**
 * @typedef {object} ResolveRequest
 * @property {number|null} [questionIndex] quiz array index reported by the server, when known
 * @property {number|null} [blockIndex] game block index from `question_start`, when known
 * @property {string} [questionText] question text seen on screen, used for the text fallback
 * @property {number} [numberOfChoices] number of answer tiles offered for the question
 */

/**
 * @typedef {object} ResolveResult
 * @property {number[]} correct 0-based answer indices, ascending, all `< numberOfChoices`
 * @property {string} text question text from the quiz when found, otherwise the incoming text
 * @property {string[]} choices answer texts from the quiz question when found, otherwise empty
 * @property {"learned"|"index"|"text"|"none"} source how the answer key was resolved
 * @property {number} confidence 1 | 0.9 | 0.75 | 0.6 | 0
 */

/**
 * @typedef {object} LearnObservation
 * @property {number} blockIndex game block index whose answer was revealed
 * @property {number|null} [questionIndex] quiz array index reported alongside the block
 * @property {number[]} [correctChoices] 0-based correct indices revealed by the server
 */

function isIndex(value) {
  return Number.isInteger(value) && value >= 0;
}

function normalizeChoiceCount(numberOfChoices) {
  return Number.isInteger(numberOfChoices) && numberOfChoices >= 0
    ? numberOfChoices
    : DEFAULT_CHOICE_COUNT;
}

function normalizeText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TEXT_MATCH_LENGTH);
}

function uniqueSortedIndices(values) {
  if (!Array.isArray(values)) return [];
  const unique = new Set();
  for (const value of values) {
    if (isIndex(value)) unique.add(value);
  }
  return [...unique].sort((left, right) => left - right);
}

/**
 * Dedupe indices while preserving their arrival order (jumble answers are sequences).
 * @param {unknown} values
 * @returns {number[]}
 */
function uniqueOrderedIndices(values) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const ordered = [];
  for (const value of values) {
    if (isIndex(value) && !seen.has(value)) {
      seen.add(value);
      ordered.push(value);
    }
  }
  return ordered;
}

/**
 * @param {unknown} question
 * @returns {string}
 */
function questionType(question) {
  return typeof question?.type === "string" ? question.type.toLowerCase() : "";
}

/**
 * True when a question carries a gradable answer outside `correct[]` (slider range, pin shapes).
 * @param {unknown} question
 * @returns {boolean}
 */
function hasStructuredAnswer(question) {
  const kind = questionType(question);
  if (kind === "slider") {
    const correct = Number(question?.choiceRange?.correct);
    return Number.isFinite(correct);
  }
  if (kind === "pin_it") {
    return Array.isArray(question?.choiceShapes) && question.choiceShapes.length > 0;
  }
  return false;
}

/**
 * Optional per-type fields that only exist on non-standard questions (jumble/open_ended/
 * slider/pin_it). Standard quiz/true_false/survey questions return null so resolve() keeps its
 * exact five-key shape.
 * @param {unknown} question
 * @returns {Record<string, unknown>|null}
 */
function questionExtras(question) {
  if (!question || typeof question !== "object") return null;
  const extras = {};
  const kind = questionType(question);
  if (question.ordered === true || (kind === "jumble" && correctIndicesOf(question).length > 0)) {
    extras.ordered = true;
  }
  if (Array.isArray(question.accepted) && question.accepted.length > 0) {
    extras.accepted = question.accepted.slice();
  }
  if (question.choiceRange && typeof question.choiceRange === "object") {
    extras.choiceRange = { ...question.choiceRange };
  }
  if (Array.isArray(question.choiceShapes) && question.choiceShapes.length > 0) {
    extras.choiceShapes = question.choiceShapes.map((shape) => ({ ...shape }));
  }
  if (question.imageMetadata && typeof question.imageMetadata === "object") {
    extras.imageMetadata = { ...question.imageMetadata };
  }
  return Object.keys(extras).length > 0 ? extras : null;
}

function choiceTexts(question) {
  const choices = Array.isArray(question?.choices) ? question.choices : [];
  return choices.map((choice) =>
    typeof choice === "string" ? choice : String(choice?.text ?? ""),
  );
}

function correctIndicesOf(question) {
  if (Array.isArray(question?.correct)) return question.correct;
  const choices = Array.isArray(question?.choices) ? question.choices : [];
  const derived = [];
  choices.forEach((choice, position) => {
    if (choice && typeof choice === "object" && choice.correct === true) {
      derived.push(isIndex(choice.index) ? choice.index : position);
    }
  });
  return derived;
}

function questionTextOf(question, fallback) {
  const text = question?.text;
  return typeof text === "string" && text.length > 0 ? text : fallback;
}

export class KeyMap {
  #quiz;
  #questionsByIndex;
  #textEntries;
  #learned;
  #orderedBlocks;
  #offset;
  #pendingOffset;

  /**
   * @param {object|null} [quiz] normalized quiz from `oracle.normalizeQuiz`, or null
   */
  constructor(quiz = null) {
    const usable = quiz && typeof quiz === "object" && Array.isArray(quiz.questions);
    this.#quiz = usable ? quiz : null;
    this.#questionsByIndex = new Map();
    this.#textEntries = [];
    this.#learned = new Map();
    this.#orderedBlocks = new Set();
    this.#offset = 0;
    this.#pendingOffset = null;

    if (this.#quiz) {
      this.#quiz.questions.forEach((question, position) => {
        if (!question || typeof question !== "object") return;
        const index = isIndex(question.index) ? question.index : position;
        if (!this.#questionsByIndex.has(index)) this.#questionsByIndex.set(index, question);
        this.#textEntries.push({ question, normalized: normalizeText(question.text) });
      });
    }
  }

  /** @returns {object|null} the normalized quiz backing index and text lookups */
  get quiz() {
    return this.#quiz;
  }

  /** @returns {Map<number, number[]>} blockIndex -> learned correct indices (stored copies) */
  get learned() {
    return this.#learned;
  }

  /** @returns {number} current `blockIndex - questionIndex` calibration offset */
  get offset() {
    return this.#offset;
  }

  /**
   * Resolve the answer key for the current question.
   * Order: learned[blockIndex] -> quiz.questions[questionIndex] -> quiz.questions[blockIndex - offset]
   * -> normalized text match.
   * @param {ResolveRequest} [request]
   * @returns {ResolveResult}
   */
  resolve(request = {}) {
    const {
      questionIndex = null,
      blockIndex = null,
      questionText = "",
      numberOfChoices = DEFAULT_CHOICE_COUNT,
    } = request ?? {};

    const incomingText = typeof questionText === "string" ? questionText : String(questionText ?? "");
    const choiceCount = normalizeChoiceCount(numberOfChoices);
    const wantedQuestion = isIndex(questionIndex) ? questionIndex : null;
    const wantedBlock = isIndex(blockIndex) ? blockIndex : null;

    if (wantedBlock !== null && this.#learned.has(wantedBlock)) {
      const question = this.#questionForBlock(wantedBlock, wantedQuestion);
      const learned = this.#learned.get(wantedBlock);
      const isOrdered = this.#orderedBlocks.has(wantedBlock);
      const correct = (isOrdered ? uniqueOrderedIndices(learned) : uniqueSortedIndices(learned))
        .filter((value) => value < choiceCount);
      if (correct.length > 0) {
        return this.#hit("learned", CONFIDENCE_LEARNED, correct, question, incomingText, isOrdered ? { ordered: true } : null);
      }
      if (question && hasStructuredAnswer(question)) {
        return this.#structuredHit("learned", CONFIDENCE_LEARNED, question, incomingText);
      }
      return this.#miss(question, incomingText);
    }

    if (this.#quiz) {
      if (wantedQuestion !== null) {
        const question = this.#questionsByIndex.get(wantedQuestion);
        if (question) {
          return this.#fromQuestion(question, "index", CONFIDENCE_QUESTION_INDEX, choiceCount, incomingText);
        }
      }

      if (wantedBlock !== null) {
        const question = this.#questionsByIndex.get(wantedBlock - this.#offset);
        if (question) {
          return this.#fromQuestion(question, "index", CONFIDENCE_OFFSET_INDEX, choiceCount, incomingText);
        }
      }

      const needle = normalizeText(incomingText);
      if (needle.length >= MIN_TEXT_MATCH_LENGTH) {
        const match = this.#textEntries.find((entry) => entry.normalized === needle);
        if (match) {
          return this.#fromQuestion(match.question, "text", CONFIDENCE_TEXT, choiceCount, incomingText);
        }
      }
    }

    return this.#miss(null, incomingText);
  }

  /**
   * Record a server-revealed answer key for a game block and calibrate the offset when possible.
   * With a quiz loaded, a new offset needs two distinct blocks reporting the same `blockIndex - questionIndex`.
   * @param {LearnObservation} [observation]
   * @returns {{changed: boolean, calibrated: boolean}}
   */
  learn(observation = {}) {
    const { blockIndex, questionIndex = null, correctChoices = [], ordered = false } = observation ?? {};
    if (!isIndex(blockIndex)) return { changed: false, calibrated: false };

    const orderedGuess = ordered === true;
    const correct = orderedGuess ? uniqueOrderedIndices(correctChoices) : uniqueSortedIndices(correctChoices);
    const previous = this.#learned.get(blockIndex);
    const changed =
      !previous ||
      previous.length !== correct.length ||
      correct.some((value, position) => value !== previous[position]);
    if (changed) this.#learned.set(blockIndex, correct.slice());
    if (orderedGuess) this.#orderedBlocks.add(blockIndex);
    else this.#orderedBlocks.delete(blockIndex);

    let calibrated = false;
    if (isIndex(questionIndex)) {
      const candidate = blockIndex - questionIndex;
      if (candidate === this.#offset) {
        this.#pendingOffset = null;
      } else if (this.#quiz === null) {
        this.#offset = candidate;
        this.#pendingOffset = null;
        calibrated = true;
      } else {
        if (!this.#pendingOffset || this.#pendingOffset.offset !== candidate) {
          this.#pendingOffset = { offset: candidate, blocks: new Set([blockIndex]) };
        } else {
          this.#pendingOffset.blocks.add(blockIndex);
        }
        if (this.#pendingOffset.blocks.size >= OFFSET_OBSERVATIONS_REQUIRED) {
          this.#offset = candidate;
          this.#pendingOffset = null;
          calibrated = true;
        }
      }
    }

    return { changed, calibrated };
  }

  #questionForBlock(blockIndex, questionIndex) {
    if (!this.#quiz) return null;
    if (questionIndex !== null) {
      const direct = this.#questionsByIndex.get(questionIndex);
      if (direct) return direct;
    }
    return this.#questionsByIndex.get(blockIndex - this.#offset) ?? null;
  }

  #fromQuestion(question, source, confidence, choiceCount, incomingText) {
    const ordered = question?.ordered === true || questionType(question) === "jumble";
    const raw = correctIndicesOf(question);
    const correct = (ordered ? uniqueOrderedIndices(raw) : uniqueSortedIndices(raw))
      .filter((value) => value < choiceCount);
    if (correct.length === 0) {
      if (hasStructuredAnswer(question)) return this.#structuredHit(source, confidence, question, incomingText);
      return this.#miss(question, incomingText);
    }
    return this.#hit(source, confidence, correct, question, incomingText, questionExtras(question));
  }

  #hit(source, confidence, correct, question, incomingText, extras = null) {
    const result = {
      correct: correct.slice(),
      text: questionTextOf(question, incomingText),
      choices: choiceTexts(question),
      source,
      confidence,
    };
    return extras ? { ...result, ...extras } : result;
  }

  #structuredHit(source, confidence, question, incomingText) {
    return {
      correct: [],
      text: questionTextOf(question, incomingText),
      choices: choiceTexts(question),
      source,
      confidence,
      ...(questionExtras(question) ?? {}),
    };
  }

  #miss(question, incomingText) {
    return {
      correct: [],
      text: questionTextOf(question, incomingText),
      choices: choiceTexts(question),
      source: "none",
      confidence: CONFIDENCE_NONE,
    };
  }
}
