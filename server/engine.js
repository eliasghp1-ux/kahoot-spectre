// server/engine.js — SPECTRE orchestration core.
// Implements the engine contract in ARCHITECTURE.md: target, main player, bots, flood, oracle, recon, reports, demo.

import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { KahootSession } from "./kahoot/session.js";
import { KeyMap } from "./kahoot/keymap.js";
import { ReactionDirector, initialReactionState } from "./reactions.js";
import { BotPool } from "./kahoot/pool.js";
import { buildBotNames, generateName, generateNames } from "./kahoot/names.js";
import { fetchGameAnswers, fetchQuiz, resolvePin, searchQuizzes } from "./kahoot/oracle.js";
import { extractLiveQuestion, extractQuizIdentity, mergeLiveQuestion, normalizeQuestionText } from "./kahoot/livekey.js";
import {
  buildAnswerPayload,
  buildBlindGuessPayload,
  buildWrongAnswerPayload,
  describeAnswerPayload,
  isAnswerableBlockType,
  normalizeBlockType,
  resolveBlockType,
} from "./kahoot/answers.js";
import {
  canonicalForSlot,
  identityMap,
  resolveChoiceMap,
  seedForBlock,
  slotForCanonical,
} from "./kahoot/shuffle.js";
import { createReplayStore } from "./kahoot/persist.js";
import { scanPins } from "./kahoot/pins.js";
import { validatePin } from "./kahoot/challenge.js";
import { startDemoSimulation } from "./demo.js";

const MODULE_KEYS = new Set([
  "autoAnswer",
  "flooder",
  "swarm",
  "humanizer",
  "adaptiveKey",
  "autoRejoin",
  "blindGuess",
]);

const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
];

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

/**
 * Read the quiz's block count out of whichever field the live START_QUIZ payload carries.
 * Current wire uses `totalGameBlockCount` or `quizQuestionAnswers`, legacy fixtures use `gameBlockCount`.
 *
 * @param {unknown} content Parsed START_QUIZ / recovery content.
 * @returns {number} Block count, or 0 when absent.
 */
function gameBlockCountOf(content) {
  if (content === null || typeof content !== "object") return 0;
  const direct = Number(content.gameBlockCount ?? content.totalGameBlockCount);
  if (Number.isFinite(direct) && direct > 0) return Math.trunc(direct);
  if (Array.isArray(content.quizQuestionAnswers)) return content.quizQuestionAnswers.length;
  return 0;
}

/**
 * Fingerprint one question by normalized text plus the unordered set of its choice texts.
 * Live question packets no longer carry `choices[].correct`; this ties a live block to a
 * quiz in the public library or a key cached from an earlier game.
 *
 * @param {{ title?: unknown, text?: unknown, choices?: unknown[] }|null} live
 * @returns {string} "" when the observation lacks a title or at least two choices
 */
function questionFingerprint(live) {
  if (!live || typeof live !== "object") return "";
  const title = normalizeQuestionText(live.title ?? live.text ?? "");
  const choices = (Array.isArray(live.choices) ? live.choices : [])
    .map((choice) =>
      normalizeQuestionText(
        typeof choice === "string" ? choice : choice?.text ?? choice?.answer ?? ""
      )
    )
    .filter(Boolean)
    .sort();
  if (!title || choices.length < 2) return "";
  return `${title}::${choices.join("|")}`;
}

/**
 * Every fingerprint a normalized quiz can be recognized by.
 *
 * @param {{ questions?: Array<{ text?: unknown, choices?: Array<{ text?: unknown }> }> }|null} quiz
 * @returns {Set<string>}
 */
function quizFingerprints(quiz) {
  const fingerprints = new Set();
  for (const question of quiz?.questions ?? []) {
    const fingerprint = questionFingerprint({
      title: question?.text,
      choices: (question?.choices ?? []).map((choice) =>
        typeof choice === "string" ? choice : choice?.text
      ),
    });
    if (fingerprint) fingerprints.add(fingerprint);
  }
  return fingerprints;
}

/**
 * Question types that can carry a correct answer worth discovering from the library.
 *
 * @param {unknown} type
 * @returns {boolean}
 */
function scorableQuestionType(type) {
  const lower = normalizeBlockType(type);
  if (lower === "open_ended" || lower === "slider" || lower === "pin_it") return true;
  return lower === "" || lower.includes("quiz") || lower === "jumble";
}

/**
 * Translate correct indices from a quiz's choice order to the live block's order by matching
 * normalized choice text. Falls back to the original indices when the texts do not line up.
 *
 * @param {number[]} correct Correct indices in `sourceChoices` order.
 * @param {string[]} sourceChoices Choice texts the indices refer to (quiz order).
 * @param {string[]} targetChoices Choice texts on screen (live order).
 * @returns {number[]}
 */
function mapCorrectByChoiceText(correct, sourceChoices, targetChoices) {
  if (!Array.isArray(correct) || correct.length === 0) return correct ?? [];
  if (!Array.isArray(sourceChoices) || !Array.isArray(targetChoices) || targetChoices.length === 0) {
    return correct;
  }
  const sourceTexts = sourceChoices.map((text) => normalizeQuestionText(text));
  const wanted = new Set(correct.map((index) => sourceTexts[index]).filter(Boolean));
  if (wanted.size === 0) return correct;
  const mapped = [];
  targetChoices.forEach((text, index) => {
    if (wanted.has(normalizeQuestionText(text))) mapped.push(index);
  });
  return mapped.length > 0 ? mapped : correct;
}

/**
 * Translate an ordered answer sequence (jumble tokens) from quiz choice order to live choice
 * order by matching normalized choice text. Order is preserved; falls back to the original
 * sequence when any token cannot be matched one-to-one.
 *
 * @param {number[]} order Quiz-order indices in answer order.
 * @param {string[]} sourceChoices Quiz choice texts.
 * @param {string[]} targetChoices Live choice texts.
 * @returns {number[]}
 */
function mapOrderedByChoiceText(order, sourceChoices, targetChoices) {
  if (!Array.isArray(order) || order.length === 0) return order ?? [];
  if (!Array.isArray(sourceChoices) || !Array.isArray(targetChoices) || targetChoices.length === 0) {
    return order.slice();
  }
  const sourceTexts = sourceChoices.map((text) => normalizeQuestionText(text));
  const targetTexts = targetChoices.map((text) => normalizeQuestionText(text));
  const used = new Set();
  const mapped = [];
  for (const sourceIndex of order) {
    const wanted = sourceTexts[sourceIndex];
    if (!wanted) return order.slice();
    let found = -1;
    for (let index = 0; index < targetTexts.length; index += 1) {
      if (used.has(index)) continue;
      if (targetTexts[index] === wanted) {
        found = index;
        break;
      }
    }
    if (found === -1) return order.slice();
    used.add(found);
    mapped.push(found);
  }
  return mapped.length === order.length ? mapped : order.slice();
}

export class SpectreEngine {
  /**
   * @param {{ store: import("./state.js").SpectreStore, config: object, fetchQuizImpl?: Function, searchQuizzesImpl?: Function, fetchGameAnswersImpl?: Function, replayStore?: object, replayDir?: string }} deps
   */
  constructor({
    store,
    config,
    fetchQuizImpl,
    searchQuizzesImpl,
    fetchGameAnswersImpl,
    replayStore = null,
    replayDir = null,
  }) {
    this.store = store;
    this.config = config;
    this.fetchQuizImpl = typeof fetchQuizImpl === "function" ? fetchQuizImpl : fetchQuiz;
    this.searchQuizzesImpl = typeof searchQuizzesImpl === "function" ? searchQuizzesImpl : searchQuizzes;
    this.fetchGameAnswersImpl =
      typeof fetchGameAnswersImpl === "function" ? fetchGameAnswersImpl : fetchGameAnswers;
    this.mainSession = null;
    this.keyMap = new KeyMap(null);
    this.quiz = null;
    // quizId -> { quiz, fingerprints }; survives across target locks so a replay answers instantly.
    this.quizCache = new Map();
    this.quizFetchFailed = new Set();
    // lookup key (normalized title :: choices fingerprint) -> { phase, settled }. One
    // ready-phase attempt per key plus one active-phase retry when the ready attempt missed.
    this.searchedTitles = new Map();
    this.floodIds = new Set();
    this.scanAbort = null;
    this.answerTimers = new Map();
    this.learnedBlocks = new Set();
    this.closingMain = false;
    this.joiningMain = false;
    this.rejoinAttempts = 0;
    this.demoController = null;
    this.lastReady = null;
    this.mainAnsweredBlock = null;
    // Live observations: text + choices for the current block. Correct flags are reveal-only on
    // the modern wire, so keys come from the public quiz API or the reveal-learned cache.
    this.livePending = null;
    this.liveByBlock = new Map();
    this.liveByQuestion = new Map();
    this.pendingMain = null;
    // Game-feed key discovery: recovery packet -> gameApiId -> public ghost-answer feed
    // (quiz UUID on the first recorded answer, graded choiceIndex per block while it is open).
    this.gameApiId = null;
    this.gameAnswerTimer = null;
    this.gameAnswerBusy = false;

    // Durable per-quiz keys learned from reveals and the ghost feed: a private/unlisted quiz
    // (public API 403) seen once is answerable again after a process restart.
    this.replayStore =
      replayStore && typeof replayStore.load === "function" && typeof replayStore.recordBlock === "function"
        ? replayStore
        : typeof replayDir === "string" && replayDir.trim() !== ""
          ? createReplayStore({ dir: replayDir, log: (level, message) => this.log(level, message) })
          : null;
    this.replayApplied = new Map();
    this.replayLoading = new Map();
    this.replayPending = new Map();
    this.quizEpoch = 0;

    // Kahoot randomizes choice display order per player session (seed = that session's `?t`
    // reserve timestamp + gameBlockIndex) when the game has randomAnswers on, and always for
    // jumble blocks. The engine stores answer keys in canonical (wire) order and translates
    // canonical -> display slot when sending + display slot -> canonical on reveal.
    // `randomAnswersKnown` is true only when gameOptions supplied the flag; a mid-game join
    // (recovery states 2-5) never carries gameOptions, so the reveal path can infer it.
    this.randomAnswers = false;
    this.randomAnswersKnown = false;
    this.randomAnswersInferred = false;
    this.shuffleInferenceReverts = 0;
    this.choiceMaps = new WeakMap();
    this.shuffleOffsets = new WeakMap();
    this.shuffleObservations = new WeakMap();

    this.pool = new BotPool({
      createSession: ({ name, pin }) => this.createBotSession({ name, pin }),
      log: (level, message) => this.log(level, message),
    });
    this.pool.on("bot", () => this.syncBots());
    this.pool.on("error", ({ id, error }) => {
      this.log("warn", `bot ${id} failed: ${error?.message || error}`);
    });
    this.pool.on("empty", () => this.syncBots());

    // One director paces every reaction-spam bot inside Kahoot's game-wide reaction budget
    // (see server/reactions.js). It reads the pool live and publishes its plan to `state.reactions`.
    this.reactionDirector = new ReactionDirector({
      getBots: () => this.pool.bots,
      send: (record, reaction) => this.sendBotReaction(record, reaction),
      getMainConnected: () => Boolean(this.mainSession?.connected),
      onState: (snapshot) => this.store.set("reactions", snapshot),
      log: (level, message) => this.log(level, message),
    });
  }

  log(level, message) {
    this.store.log(level, message);
  }

  /** Clamp + persist user settings in the store. */
  applySettings(settings = {}) {
    const current = this.store.get().settings;
    const next = {
      delayMinMs: clamp(Number(settings.delayMinMs ?? current.delayMinMs) || 0, 0, 10000),
      delayMaxMs: clamp(Number(settings.delayMaxMs ?? current.delayMaxMs) || 0, 0, 15000),
      accuracy: clamp(Number(settings.accuracy ?? current.accuracy) || 0, 0, 100),
      joinDelayMs: clamp(Number(settings.joinDelayMs ?? current.joinDelayMs) || 0, 0, 5000),
      nameStyle: String(settings.nameStyle ?? current.nameStyle),
      maxBots: clamp(Number(settings.maxBots ?? current.maxBots) || 1, 1, 500),
    };
    if (next.delayMaxMs < next.delayMinMs) next.delayMaxMs = next.delayMinMs;
    this.store.patch({ settings: next });
    return next;
  }

  /** Pick a realistic UA per session. */
  userAgent() {
    return this.config?.userAgent || pick(UA_POOL);
  }

  createBotSession({ name, pin }) {
    return new KahootSession({
      pin,
      name,
      userAgent: this.userAgent(),
      log: (level, message) => this.log(level, message),
    });
  }

  /** Point SPECTRE at a live PIN and (optionally) resolve its quiz. */
  async setTarget({ pin, quizId = null }) {
    const cleanPin = String(pin ?? "").replace(/\s+/g, "");
    if (!/^\d{6,8}$/.test(cleanPin)) {
      const error = new Error("PIN must be 6-8 digits");
      error.code = "INVALID_PIN";
      throw error;
    }

    this.store.set("target.status", "resolving");
    const probe = await validatePin(cleanPin);
    if (!probe.valid) {
      this.store.set("target.status", "error");
      const error = new Error(`PIN ${cleanPin} is not an active game`);
      error.code = "PIN_NOT_FOUND";
      throw error;
    }

    // New target invalidates the previous game context. The quiz is resolved best-effort:
    // the live game stream alone is enough to answer, so a missing quizId is not fatal.
    await this.teardownSessions();
    this.resetQuizState();
    this.store.set("oracle", {
      loaded: false,
      quizId: null,
      title: "",
      questionCount: 0,
      source: "none",
      questions: [],
    });

    let resolvedQuiz = quizId || null;
    let resolvedTitle = null;
    if (!resolvedQuiz) {
      try {
        const resolved = await resolvePin(cleanPin);
        if (resolved?.quizId) {
          resolvedQuiz = resolved.quizId;
          resolvedTitle = resolved.title || null;
          this.log("info", `PIN ${cleanPin} resolved to quiz ${resolvedQuiz.slice(0, 8)}…`);
        }
      } catch (error) {
        this.log("debug", `PIN resolve skipped: ${error.message}`);
      }
    }

    this.store.patch({
      target: {
        pin: cleanPin,
        quizId: resolvedQuiz,
        quizTitle: resolvedTitle,
        questionCount: 0,
        status: "lobby",
      },
      question: {
        blockIndex: null,
        questionIndex: null,
        number: 0,
        total: 0,
        text: "",
        choices: [],
        correct: [],
        startedAt: null,
        endsAt: null,
        timeAvailable: 0,
        status: "idle",
        source: "none",
      },
      main: {
        connected: false,
        name: "",
        playerId: null,
        score: 0,
        rank: null,
        streak: 0,
        lastChoice: null,
        lastCorrect: null,
        correctCount: 0,
        wrongCount: 0,
      },
    });

    if (resolvedQuiz) {
      try {
        await this.loadQuiz(resolvedQuiz, { quiet: true });
      } catch (error) {
        this.log("warn", `Quiz key not loaded: ${error.message}`);
      }
    }

    if (!resolvedQuiz) {
      this.log("info", `Target locked: PIN ${cleanPin} · key will be discovered from the quiz library or reveals`);
    } else {
      this.log("ok", `Target locked: PIN ${cleanPin}`);
    }
    return this.store.get().target;
  }

  /**
   * Drop the active quiz key and per-game live observations for a new target. The public-quiz
   * cache survives so a quiz seen in an earlier game still answers on the next replay.
   */
  resetQuizState() {
    this.stopGameAnswers();
    this.gameApiId = null;
    this.quiz = null;
    this.keyMap = new KeyMap(null);
    this.learnedBlocks.clear();
    this.searchedTitles.clear();
    this.livePending = null;
    this.liveByBlock.clear();
    this.liveByQuestion.clear();
    this.lastReady = null;
    this.pendingMain = null;
    this.mainAnsweredBlock = null;
    this.resetShuffleState();
    this.quizEpoch += 1;
    this.replayApplied.clear();
    this.replayLoading.clear();
    this.replayPending.clear();
  }

  /**
   * Cache a normalized quiz under its UUID.
   *
   * @param {object|null} quiz
   * @returns {object|null}
   */
  rememberQuiz(quiz) {
    if (!quiz || typeof quiz.quizId !== "string" || quiz.quizId === "") return null;
    const existing = this.quizCache.get(quiz.quizId);
    if (existing) return existing.quiz;
    this.quizCache.set(quiz.quizId, { quiz, fingerprints: quizFingerprints(quiz) });
    return quiz;
  }

  /**
   * Make a normalized quiz the active key source and publish it to the dashboard.
   *
   * @param {object} quiz
   * @param {{ quiet?: boolean }} [options]
   * @returns {object}
   */
  adoptQuiz(quiz, { quiet = false } = {}) {
    this.rememberQuiz(quiz);
    this.quiz = quiz;
    this.keyMap = new KeyMap(quiz);
    this.learnedBlocks.clear();
    this.quizEpoch += 1;
    this.replayApplied.clear();
    this.replayLoading.clear();
    this.replayPending.clear();
    this.store.patch({
      oracle: {
        loaded: true,
        quizId: quiz.quizId,
        title: quiz.title,
        questionCount: quiz.questionCount,
        source: "api",
        questions: quiz.questions.map((question) => ({
          index: question.index,
          type: question.type,
          text: question.text,
          correct: question.correct,
          choices: question.choices.map((choice) => ({ index: choice.index, text: choice.text })),
        })),
      },
      target: {
        ...this.store.get().target,
        quizId: quiz.quizId,
        quizTitle: quiz.title,
        questionCount: quiz.questionCount,
      },
    });
    this.flushReplayPending(quiz.quizId);
    if (!quiet) this.log("ok", `Answer key loaded: ${quiz.title} (${quiz.questionCount} questions)`);
    // Every adoption path — library search, game feed, late quiz identity — funnels here, so a
    // key that lands mid-block answers the active block immediately instead of sitting unused.
    this.wakePendingAnswerers();
    return quiz;
  }

  /**
   * Fetch (or reuse) the public quiz for a UUID learned off the wire and adopt it. When the
   * public API refuses (private / unlisted quiz), seed the key map from persisted replay keys.
   *
   * @param {string} quizId
   * @returns {Promise<object|null>}
   */
  async adoptQuizById(quizId) {
    if (typeof quizId !== "string" || quizId === "") return null;
    if (this.quiz?.quizId === quizId) return this.quiz;
    if (this.quizFetchFailed.has(quizId)) {
      await this.hydrateReplay(quizId);
      this.wakePendingAnswerers();
      return null;
    }
    try {
      const cached = this.quizCache.get(quizId)?.quiz;
      const quiz = cached ?? (await this.fetchQuizImpl(quizId));
      this.adoptQuiz(quiz);
      return quiz;
    } catch (error) {
      this.quizFetchFailed.add(quizId);
      this.log("debug", `Quiz ${quizId.slice(0, 8)}… key unavailable: ${error?.message ?? error}`);
      const applied = await this.hydrateReplay(quizId);
      if (applied > 0) {
        this.noteReplayQuizId(quizId);
        this.wakePendingAnswerers();
      }
      return null;
    }
  }

  /**
   * Seed the current key map from replay.json for one quiz. Runs at most once per quiz per
   * key epoch; concurrent calls share one load and a load that lands after the quiz changed
   * is dropped. Hydrated blocks are not added to `learnedBlocks` so a fresh reveal still
   * re-learns and refreshes the persisted entry.
   *
   * @param {string} quizId
   * @returns {Promise<number>} number of block keys applied
   */
  async hydrateReplay(quizId) {
    if (!this.replayStore) return 0;
    if (typeof quizId !== "string" || quizId === "") return 0;
    if (this.replayApplied.has(quizId)) return this.replayApplied.get(quizId) ?? 0;
    const inflight = this.replayLoading.get(quizId);
    if (inflight) return inflight;
    const epoch = this.quizEpoch;
    const keyMap = this.keyMap;
    const run = (async () => {
      let blocks = {};
      try {
        blocks = await this.replayStore.load(quizId);
      } catch (error) {
        this.log("debug", `Replay load failed: ${error?.message ?? error}`);
        return 0;
      }
      if (epoch !== this.quizEpoch || keyMap !== this.keyMap) return 0;
      let applied = 0;
      let present = 0;
      for (const [rawIndex, entry] of Object.entries(blocks ?? {})) {
        const blockIndex = Number(rawIndex);
        if (!Number.isInteger(blockIndex) || blockIndex < 0) continue;
        const correct = (Array.isArray(entry?.correct) ? entry.correct : [])
          .map(Number)
          .filter((value) => Number.isInteger(value) && value >= 0);
        if (correct.length === 0) continue;
        if (this.learnedBlocks.has(blockIndex)) {
          // Already learned live in this key epoch — still counts as replay keys available.
          present += 1;
          continue;
        }
        const questionIndex = Number.isInteger(entry?.questionIndex) ? entry.questionIndex : null;
        this.keyMap.learn({
          blockIndex,
          questionIndex,
          correctChoices: correct,
          ordered: entry?.ordered === true,
        });
        applied += 1;
      }
      const available = applied + present;
      this.replayApplied.set(quizId, available);
      if (available > 0) {
        this.log(
          "info",
          `Replay key loaded · ${available} block(s) · quiz ${quizId.slice(0, 8)}…`
        );
      }
      return available;
    })();
    this.replayLoading.set(quizId, run);
    try {
      return await run;
    } finally {
      if (this.replayLoading.get(quizId) === run) this.replayLoading.delete(quizId);
    }
  }

  /**
   * Point target/oracle at a quiz UUID discovered from the ghost-answer feed when the
   * public API cannot supply its metadata.
   *
   * @param {string} quizId
   */
  noteReplayQuizId(quizId) {
    if (typeof quizId !== "string" || quizId === "") return;
    const { target, oracle } = this.store.get();
    if (target.quizId !== quizId) this.store.set("target.quizId", quizId);
    if (!oracle.quizId) this.store.set("oracle.quizId", quizId);
    this.flushReplayPending(quizId);
  }

  /**
   * Write one learned block key to the durable replay store (fire-and-forget). Skipped when
   * no replay store is configured. When no quiz UUID is known yet (a private quiz whose
   * reveals land before its identity packet or game-feed poll), the entry waits in
   * `replayPending` and flushes once the UUID arrives.
   *
   * @param {number} blockIndex
   * @param {{ correct: number[], ordered?: boolean, questionIndex?: number|null, source?: string }} entry
   */
  persistReplayBlock(blockIndex, entry) {
    if (!this.replayStore) return;
    const block = Number(blockIndex);
    if (!Number.isInteger(block) || block < 0) return;
    const { target, oracle } = this.store.get();
    const quizId = this.quiz?.quizId ?? target.quizId ?? oracle.quizId ?? null;
    if (typeof quizId !== "string" || quizId.trim() === "") {
      this.replayPending.set(block, entry);
      if (this.replayPending.size > 200) {
        const oldest = this.replayPending.keys().next().value;
        this.replayPending.delete(oldest);
      }
      return;
    }
    this.writeReplayBlock(quizId, block, entry);
  }

  /**
   * Persist every block key buffered before the quiz UUID was known.
   *
   * @param {string} quizId
   */
  flushReplayPending(quizId) {
    if (!this.replayStore || this.replayPending.size === 0) return;
    if (typeof quizId !== "string" || quizId.trim() === "") return;
    const entries = [...this.replayPending.entries()];
    this.replayPending.clear();
    for (const [block, entry] of entries) this.writeReplayBlock(quizId, block, entry);
  }

  /**
   * @param {string} quizId
   * @param {number} block
   * @param {{ correct: number[], ordered?: boolean, questionIndex?: number|null, source?: string }} entry
   */
  writeReplayBlock(quizId, block, entry) {
    Promise.resolve(this.replayStore.recordBlock(quizId, block, entry)).catch((error) => {
      this.log("debug", `Replay persist failed · block ${block}: ${error?.message ?? error}`);
    });
  }

  /**
   * Live question packets carry text + choices but no correct flag. Tie the block to a quiz:
   * cache hit first (a prior game's key), then a public-library search by the question title.
   *
   * @param {object|null} live Merged live observation.
   * @returns {Promise<object|null>}
   */
  async discoverQuizForLive(live, { phase = "active" } = {}) {
    if (this.quiz) {
      this.wakePendingAnswerers();
      return this.quiz;
    }
    // A content block (or a block whose choices have not arrived yet) has no fingerprint; it
    // can still name the quiz by title so the rest of the game answers from the fetched key.
    const fingerprint = questionFingerprint(live);
    if (fingerprint) {
      for (const entry of this.quizCache.values()) {
        if (entry.fingerprints.has(fingerprint)) {
          this.adoptQuiz(entry.quiz);
          this.wakePendingAnswerers();
          return entry.quiz;
        }
      }
    }

    const title = typeof live?.title === "string" ? live.title.trim() : "";
    const searchKey = normalizeQuestionText(title);
    if (searchKey.length < 4) return null;
    // Dedupe by title + choices fingerprint: GET_READY usually carries only the title (no
    // choices -> no fingerprint), so the START_QUESTION lookup has a different key and still
    // runs. A settled ready-phase lookup for the same key earns exactly one active-phase
    // retry — a ready-phase miss or throw must never cost the block its answer.
    const lookupKey = `${searchKey}::${fingerprint}`;
    const prior = this.searchedTitles.get(lookupKey);
    if (prior && !(phase === "active" && prior.settled && prior.phase === "ready")) return null;
    const attempt = { phase, settled: false };
    this.searchedTitles.set(lookupKey, attempt);

    let results = [];
    try {
      results = await this.searchQuizzesImpl(title, { limit: 20 });
    } catch (error) {
      this.log("debug", `Quiz library search unavailable: ${error?.message ?? error}`);
      if (this.searchedTitles.get(lookupKey) === attempt) this.searchedTitles.delete(lookupKey);
      this.retryDiscoveryFromActive(phase, live);
      return null;
    }
    const uuids = [];
    for (const result of Array.isArray(results) ? results : []) {
      const uuid = typeof result?.uuid === "string" ? result.uuid : "";
      if (uuid && !uuids.includes(uuid)) uuids.push(uuid);
    }
    const settlements = await Promise.allSettled(
      uuids.slice(0, 10).map(async (uuid) => {
        const cached = this.quizCache.get(uuid)?.quiz;
        return cached ?? (await this.fetchQuizImpl(uuid));
      })
    );
    const candidates = [];
    for (const outcome of settlements) {
      if (outcome.status !== "fulfilled") continue;
      this.rememberQuiz(outcome.value);
      candidates.push(outcome.value);
    }
    attempt.settled = true;
    if (this.quiz) {
      this.wakePendingAnswerers();
      return this.quiz;
    }
    const liveTitleKey = normalizeQuestionText(live?.quizTitle || live?.title || "");
    const match = candidates.find((quiz) => {
      if (fingerprint) return quizFingerprints(quiz).has(fingerprint);
      // No fingerprint (content block / choices pending): the library hit's quiz title must
      // line up with the live title/quiz title before adopting it as the game's key.
      const quizTitleKey = normalizeQuestionText(quiz?.title ?? "");
      if (!quizTitleKey || !liveTitleKey) return false;
      return (
        quizTitleKey === liveTitleKey ||
        quizTitleKey.includes(liveTitleKey) ||
        liveTitleKey.includes(quizTitleKey)
      );
    });
    if (!match) {
      this.retryDiscoveryFromActive(phase, live);
      return null;
    }
    this.adoptQuiz(match);
    this.wakePendingAnswerers();
    return match;
  }

  /**
   * A ready-phase library lookup that came back empty or threw must not cost the block its
   * answer: once the block is actually live, look the same block up again from the active phase.
   *
   * @param {"ready"|"active"} phase
   * @param {object|null} live
   */
  retryDiscoveryFromActive(phase, live) {
    if (phase !== "ready") return;
    const question = this.store.get().question;
    if (question.status !== "active" || !Number.isInteger(question.blockIndex)) return;
    if (Number.isInteger(live?.blockIndex) && live.blockIndex !== question.blockIndex) return;
    const activeLive = this.liveSnapshot(question.blockIndex, question.questionIndex) ?? live;
    void this.discoverQuizForLive(activeLive, { phase: "active" });
  }

  /**
   * Once a key is adopted or learned mid-block (public quiz fetch from the game feed, or a
   * ghost-answer key), answer the current active block from the key map.
   */
  maybeAnswerMainFromQuiz() {
    const state = this.store.get();
    if (!state.modules.autoAnswer || state.question.status !== "active") return;
    if (state.target.status === "ended") return;
    if (!this.mainSession?.connected) return;
    const { blockIndex, questionIndex, choices, text, endsAt } = state.question;
    if (!Number.isInteger(blockIndex)) return;
    if (this.answerTimers.has("main") || this.mainAnsweredBlock === blockIndex) return;
    const numberOfChoices = clamp(choices?.length || 4, 2, 8);
    const live = this.liveSnapshot(blockIndex, questionIndex);
    const quizQuestion = this.quizQuestionFor(questionIndex, blockIndex);
    const blockType = resolveBlockType(live?.type, quizQuestion?.type);
    const key = this.resolveKey({
      live,
      blockIndex,
      questionIndex,
      questionText: text,
      numberOfChoices,
    });
    const payload = buildAnswerPayload({
      type: blockType,
      key,
      live,
      question: quizQuestion,
    });
    if (!payload) return;
    const liveTexts = (choices ?? []).map((choice) => choice.text);
    const remaining = Number(endsAt || 0) - Date.now();
    if (remaining <= 0) {
      this.log("warn", `Q${state.question.number} · key ${key.source} arrived after time ran out — not answered`);
      return;
    }
    this.store.update((draft) => {
      draft.question.correct = key.correct.slice();
      draft.question.source = key.source;
      if (liveTexts.length) {
        draft.question.choices = liveTexts.map((choiceText, index) => ({
          index,
          text: String(choiceText),
        }));
      }
    });
    this.pendingMain = null;
    // A late key may have less than the humanizer's usual delay left — compress the delay so
    // the answer still leaves before the question closes instead of being silently dropped.
    const delay = Math.min(this.humanDelay(state.settings, remaining), Math.max(0, remaining - 100));
    this.scheduleAnswer("main", this.mainSession, delay, () => {
      this.sendMainAnswer(payload, blockIndex, { source: key.source, delay });
    });
    this.log("ok", `Q${state.question.number} · key ${key.source} · answering in ${(delay / 1000).toFixed(2)}s`);
  }

  /**
   * A key landed from the quiz library, the replay store, or the ghost feed: wake every
   * player still waiting on it — the main session and every flood/spawn bot that armed
   * `pendingBlock` at `question_start`. The live wire carries correct flags only on reveal,
   * so key arrival is the only event that can answer a waiting block.
   */
  wakePendingAnswerers() {
    this.maybeAnswerMainFromQuiz();
    this.maybeAnswerPendingBots();
  }

  /**
   * The recovery packet (id 17) carries the game's `gameApiId` on every state. Remember it,
   * fold in a quiz UUID when the snapshot names one (quiz-end state), and start the feed poll.
   *
   * @param {{ gameApiId?: string, state?: number|null, quizId?: string|null, quizTitle?: string|null }} info
   */
  onMainGameApi(info) {
    const gameApiId = typeof info?.gameApiId === "string" ? info.gameApiId.trim() : "";
    if (gameApiId === "") return;
    this.gameApiId = gameApiId;
    if (typeof info?.quizId === "string" && info.quizId !== "") {
      this.captureQuizIdentity({ quizId: info.quizId, quizTitle: info.quizTitle ?? null });
    }
    this.startGameAnswers();
  }

  /** Stop polling the ghost-answer feed (target change, close, or game over). */
  stopGameAnswers() {
    if (this.gameAnswerTimer) clearTimeout(this.gameAnswerTimer);
    this.gameAnswerTimer = null;
  }

  /**
   * Poll the public gameplay answer feed for the live game until it ends. The feed is empty in
   * the lobby; the first recorded answer names the quiz UUID (`kahootId`), which is the key
   * lookup for every quiz — including unlisted ones the library search never returns.
   */
  startGameAnswers() {
    if (this.gameAnswerTimer || this.gameAnswerBusy || !this.gameApiId) return;
    const tick = async () => {
      this.gameAnswerTimer = null;
      const gameApiId = this.gameApiId;
      if (!gameApiId) return;
      this.gameAnswerBusy = true;
      let records = [];
      try {
        records = await this.fetchGameAnswersImpl(gameApiId);
      } catch {
        records = [];
      }
      this.gameAnswerBusy = false;
      if (this.gameApiId !== gameApiId) return;
      if (Array.isArray(records) && records.length > 0) this.absorbGameAnswers(records);
      const { target } = this.store.get();
      if (this.gameApiId === gameApiId && target.status !== "ended" && !this.closingMain) {
        this.gameAnswerTimer = setTimeout(tick, this.quiz ? 1200 : 700);
      }
    };
    this.gameAnswerTimer = setTimeout(tick, 200);
  }

  /**
   * Fold one ghost-answer feed snapshot into state. The feed names the quiz UUID (`kahootId`)
   * and, for graded answers, the correct `choiceIndex` of their block — usable while the block
   * is still open, so even a quiz the public API does not serve stays answerable.
   *
   * @param {Array<{ kahootId: string|null, blockIndex: number|null, choiceIndex: number|null, isCorrect: boolean|null, nickname?: string }>} records
   */
  absorbGameAnswers(records) {
    if (!Array.isArray(records) || records.length === 0) return;
    const kahootId = records.find(
      (record) => typeof record?.kahootId === "string" && record.kahootId !== ""
    )?.kahootId;
    if (kahootId && this.store.get().target.quizId !== kahootId) {
      this.noteReplayQuizId(kahootId);
    }
    if (kahootId && this.quiz?.quizId !== kahootId && !this.quizFetchFailed.has(kahootId)) {
      this.log("info", `Game feed named the quiz (${kahootId.slice(0, 8)}…) · fetching the key`);
      void this.adoptQuizById(kahootId).then((quiz) => {
        if (quiz) this.wakePendingAnswerers();
      });
    } else if (kahootId && this.quizFetchFailed.has(kahootId)) {
      // Public fetch already failed for this quiz: make sure persisted keys (if any) are seeded.
      void this.hydrateReplay(kahootId).then((applied) => {
        if (applied > 0) this.wakePendingAnswerers();
      });
    }

    const { question, modules } = this.store.get();
    if (question.status !== "active" || !modules.autoAnswer) return;
    if (this.answerTimers.has("main") || this.mainAnsweredBlock === question.blockIndex) return;
    const block = question.blockIndex;
    // A fed `choiceIndex` is the answering ghost's own submitted display slot. In a game
    // whose answers shuffle per player (`randomAnswers` on), that slot is relative to the
    // ghost's session seed — never our board and never the canonical key. Learning it here
    // would answer every shuffled block wrong, so the feed stops teaching keys as soon as
    // randomAnswers is on (known or inferred); reveals and replay carry the canonical key.
    if (this.randomAnswers === true) return;
    const live = this.liveSnapshot(block, question.questionIndex);
    const quizQuestion = this.quizQuestionFor(question.questionIndex, block);
    const blockType = resolveBlockType(live?.type, quizQuestion?.type);
    // `choiceIndex` only describes a single-choice quiz block; jumble order, multi-select
    // sets and slider/pin types cannot be reconstructed from one graded index.
    if (blockType !== "" && blockType !== "quiz" && blockType !== "true_false") return;
    const options = clamp(question.choices?.length || live?.choices?.length || 4, 2, 8);
    const known = new Set(question.correct ?? []);
    for (const record of records) {
      if (record?.blockIndex !== block || record.isCorrect !== true) continue;
      if (!Number.isInteger(record.choiceIndex) || record.choiceIndex < 0 || record.choiceIndex >= options) continue;
      known.add(record.choiceIndex);
    }
    if (known.size === 0 || (question.correct?.length ?? 0) > 0) return;
    // A graded ghost's `choiceIndex` is that ghost's own submitted display slot, not a
    // canonical index: in a shuffled game each controller's slots differ, so folding it
    // into the key map would poison every later answer. Learn from the feed only when the
    // game is known unshuffled, or when the mode is unknown (mid-game join) AND the public
    // quiz fetch already failed hard (private-quiz fallback). Never once shuffled is known
    // or inferred, and not while a public quiz fetch is still in flight — that fetch owns
    // the canonical key.
    if (this.randomAnswers === true) return;
    if (!this.randomAnswersKnown && !this.quizFetchFailed.has(kahootId ?? "")) return;
    const resolved = this.keyMap.resolve({
      questionIndex: question.questionIndex,
      blockIndex: block,
      questionText: question.text,
      numberOfChoices: options,
    });
    if (resolved.correct.length > 0) return; // the quiz key already answers this block
    // A fed `choiceIndex` is the answering ghost's own submitted display slot. When the game
    // shuffles answers, that slot is relative to the ghost's session seed — never our board
    // and never the canonical key — so a shuffled game must not learn keys from this feed.
    // While the mode is still unknown (mid-game join with no gameOptions), hold the feed
    // until the public quiz fetch fails; it is then only the private-quiz fallback.
    if (this.randomAnswers === true) return;
    if (!this.randomAnswersKnown && !(kahootId && this.quizFetchFailed.has(kahootId))) return;
    const correct = [...known].sort((left, right) => left - right);
    this.keyMap.learn({ blockIndex: block, questionIndex: question.questionIndex, correctChoices: correct });
    this.learnedBlocks.add(block);
    this.persistReplayBlock(block, {
      correct: correct.slice(),
      ordered: false,
      questionIndex: Number.isInteger(question.questionIndex) ? question.questionIndex : null,
      source: "ghost-feed",
    });
    this.log(
      "info",
      `Ghost feed key · block ${block} · choice ${correct.map((index) => index + 1).join(", ")}`
    );
    this.wakePendingAnswerers();
  }

  /**
   * Fold a live packet's content into the per-block answer-key map.
   * Returns the merged observation for that packet, or null when nothing usable is inside.
   *
   * @param {unknown} content Parsed packet content.
   */
  absorbLive(content) {
    const incoming = extractLiveQuestion(content);
    if (!incoming) return null;

    let merged = incoming;
    const pending = this.livePending;
    if (pending) {
      const sameBlock = incoming.blockIndex !== null && pending.blockIndex === incoming.blockIndex;
      const sameQuestion = incoming.questionIndex !== null && pending.questionIndex === incoming.questionIndex;
      const incomingUnkeyed = incoming.blockIndex === null && incoming.questionIndex === null;
      const pendingUnkeyed = pending.blockIndex === null && pending.questionIndex === null;
      if (sameBlock || sameQuestion || incomingUnkeyed || pendingUnkeyed) {
        merged = mergeLiveQuestion(pending, incoming);
      }
    }

    this.livePending = merged;
    if (merged.blockIndex !== null) this.liveByBlock.set(merged.blockIndex, merged);
    if (merged.questionIndex !== null) this.liveByQuestion.set(merged.questionIndex, merged);
    this.recordLiveKey(merged);
    return merged;
  }

  /**
   * Look up the merged live observation for a block/question pair.
   *
   * @param {number|null} blockIndex
   * @param {number|null} questionIndex
   */
  liveSnapshot(blockIndex, questionIndex) {
    let live = null;
    if (Number.isInteger(blockIndex) && this.liveByBlock.has(blockIndex)) {
      live = this.liveByBlock.get(blockIndex);
    }
    if (Number.isInteger(questionIndex) && this.liveByQuestion.has(questionIndex)) {
      const byQuestion = this.liveByQuestion.get(questionIndex);
      if (!live) live = byQuestion;
      else if (live !== byQuestion) live = mergeLiveQuestion(live, byQuestion);
    }
    return live;
  }

  /**
   * Find the normalized quiz question backing a live block: questionIndex first, then the
   * offset-calibrated block position.
   *
   * @param {number|null} questionIndex
   * @param {number|null} blockIndex
   * @returns {object|null}
   */
  quizQuestionFor(questionIndex, blockIndex) {
    const questions = Array.isArray(this.quiz?.questions) ? this.quiz.questions : [];
    if (questions.length === 0) return null;
    if (Number.isInteger(questionIndex)) {
      const direct =
        questions.find((question) => question?.index === questionIndex) ?? questions[questionIndex];
      if (direct) return direct;
    }
    if (Number.isInteger(blockIndex)) {
      const derived = blockIndex - this.keyMap.offset;
      const byOffset =
        questions.find((question) => question?.index === derived) ?? questions[derived];
      if (byOffset) return byOffset;
    }
    return null;
  }

  /**
   * Attach per-type metadata (accepted texts, slider range, pin-it shapes, ordered flag) from
   * whichever source carries it. Standard quiz/true-false questions gain no extra keys.
   *
   * @param {object} result Resolve result.
   * @param {object|null} live Merged live observation.
   * @param {object|null} quizQuestion Normalized quiz question.
   * @returns {object}
   */
  attachResolveExtras(result, live, quizQuestion) {
    const candidates = [live, quizQuestion];
    const merged = { ...result };
    const assign = (key, value) => {
      if (value === undefined || value === null) return;
      if (merged[key] === undefined) merged[key] = value;
    };
    if (live?.ordered === true || normalizeBlockType(live?.type) === "jumble") assign("ordered", true);
    for (const source of candidates) {
      if (!source || typeof source !== "object") continue;
      if (Array.isArray(source.accepted) && source.accepted.length > 0) assign("accepted", source.accepted.slice());
      if (source.choiceRange && typeof source.choiceRange === "object") assign("choiceRange", { ...source.choiceRange });
      if (Array.isArray(source.choiceShapes) && source.choiceShapes.length > 0) {
        assign("choiceShapes", source.choiceShapes.map((shape) => ({ ...shape })));
      }
      if (source.imageMetadata && typeof source.imageMetadata === "object") {
        assign("imageMetadata", { ...source.imageMetadata });
      }
    }
    if (
      merged.ordered === undefined &&
      quizQuestion &&
      (quizQuestion.ordered === true || normalizeBlockType(quizQuestion.type) === "jumble")
    ) {
      merged.ordered = true;
    }
    return merged;
  }

  /**
   * Resolve the answer key for one question: live payload first, then KeyMap (learned / quiz / text).
   * Jumble sequences are translated from quiz choice order to live choice order by choice text;
   * single/multi choice indices are mapped the same way.
   *
   * @param {{ live: object|null, blockIndex: number, questionIndex: number, numberOfChoices: number, questionText?: string }} request
   */
  resolveKey({ live, blockIndex, questionIndex, numberOfChoices, questionText = "" }) {
    const quizQuestion = this.quizQuestionFor(questionIndex, blockIndex);
    const liveCorrect = (live?.correct ?? []).filter(
      (index) => Number.isInteger(index) && index >= 0 && index < numberOfChoices
    );
    if (liveCorrect.length > 0) {
      return this.attachResolveExtras(
        {
          correct: liveCorrect,
          text: live?.title || questionText || "",
          choices: (live?.choices ?? []).map((choice) => choice.text),
          source: "live",
          confidence: 1,
        },
        live,
        quizQuestion
      );
    }

    const resolved = this.keyMap.resolve({
      questionIndex,
      blockIndex,
      numberOfChoices,
      questionText: live?.title || questionText || "",
    });
    const liveTexts = live?.choices?.length ? live.choices.map((choice) => choice.text) : null;
    const blockType = resolveBlockType(live?.type, quizQuestion?.type);
    const ordered = resolved.ordered === true || blockType === "jumble";
    let correct = resolved.correct;
    if (liveTexts) {
      correct = ordered
        ? mapOrderedByChoiceText(resolved.correct, resolved.choices, liveTexts)
        : mapCorrectByChoiceText(resolved.correct, resolved.choices, liveTexts);
    }
    return this.attachResolveExtras(
      {
        ...resolved,
        correct,
        text: resolved.text || live?.title || "",
        choices: liveTexts ?? resolved.choices,
      },
      live,
      quizQuestion
    );
  }

  /**
   * Drop every shuffle fact learned from a previous main/bot session: the game-wide
   * `randomAnswers` flag, the unknown/inferred provenance, calibration observations, and
   * per-session maps/offsets. A new session reserves with its own `?t` seed and may land
   * mid-game where no START_QUIZ packet ever states the game options, so stale state must
   * never gate fresh reveal-based inference.
   */
  resetShuffleState() {
    this.randomAnswers = false;
    this.randomAnswersKnown = false;
    this.randomAnswersInferred = false;
    this.shuffleInferenceReverts = 0;
    this.choiceMaps = new WeakMap();
    this.shuffleOffsets = new WeakMap();
    this.shuffleObservations = new WeakMap();
  }

  /**
   * Capture `gameOptions.randomAnswers` off a START_QUIZ / recovery (state 1) payload. The
   * option is game-wide; `reset` clears a stale flag when a new game's start packet omits it.
   *
   * @param {unknown} content Parsed packet data.
   * @param {{ reset?: boolean }} [options]
   */
  captureGameOptions(content, { reset = false } = {}) {
    if (!content || typeof content !== "object") return;
    const options =
      content.gameOptions && typeof content.gameOptions === "object" ? content.gameOptions : content;
    const value = options.randomAnswers;
    if (value === true || value === false) {
      const changed =
        value !== this.randomAnswers || !this.randomAnswersKnown || this.randomAnswersInferred;
      this.randomAnswers = value;
      this.randomAnswersKnown = true;
      this.randomAnswersInferred = false;
      this.shuffleInferenceReverts = 0;
      if (changed) {
        this.choiceMaps = new WeakMap();
        this.shuffleObservations = new WeakMap();
      }
    } else if (reset) {
      // START_QUIZ always states the game options; an absent flag means an unshuffled game.
      this.randomAnswers = false;
      this.randomAnswersKnown = false;
      this.randomAnswersInferred = false;
      this.shuffleInferenceReverts = 0;
      this.choiceMaps = new WeakMap();
      this.shuffleObservations = new WeakMap();
    }
  }

  /**
   * The bundle seeds each block's answer shuffle with `sessionStartTime + gameBlockIndex`.
   * Our session's `reserveAt` is the exact `?t` it reserved with, which is the client's
   * startTime — plus any millisecond offset calibration learned from mismatched reveals.
   *
   * @param {object|null} session
   * @returns {number|null}
   */
  shuffleSeedBase(session) {
    const reserveAt = Number(session?.reserveAt);
    if (!Number.isFinite(reserveAt) || reserveAt <= 0) return null;
    const offset = this.shuffleOffsets.get(session) ?? 0;
    return reserveAt + (Number.isFinite(offset) ? offset : 0);
  }

  /**
   * @param {object|null} live
   * @param {object|null} quizQuestion
   * @param {number} [fallback]
   * @returns {number}
   */
  choicesCountFor(live, quizQuestion, fallback = 0) {
    const declared = Number(live?.numberOfChoices);
    if (Number.isInteger(declared) && declared > 0) return declared;
    const liveCount = Array.isArray(live?.choices) ? live.choices.length : 0;
    if (liveCount > 0) return liveCount;
    const quizCount = Array.isArray(quizQuestion?.choices) ? quizQuestion.choices.length : 0;
    if (quizCount > 0) return quizCount;
    const fallbackCount = Number(fallback);
    return Number.isInteger(fallbackCount) && fallbackCount > 0 ? fallbackCount : 0;
  }

  /**
   * Raw choice map for one block from explicit inputs. Mirrors the bundle's resolver:
   * extensive blocks carry their own display order (identity); otherwise `Cze` gates on
   * type/layout/randomAnswers — jumble always shuffles, TRUE_FALSE + open_ended never do,
   * and every other answerable type shuffles only when `randomAnswers` is on.
   *
   * @param {{ type?: string, layout?: string, extensiveMode?: boolean, randomAnswers?: boolean, count?: number, seed?: number }} input
   * @returns {Record<string, number>}
   */
  rawChoiceMap({ type = "", layout = "", extensiveMode = false, randomAnswers = false, count = 0, seed = 0 } = {}) {
    const choicesCount = Math.max(0, Math.trunc(Number(count) || 0));
    if (extensiveMode === true) return identityMap(choicesCount);
    return resolveChoiceMap({
      type,
      layout: layout || null,
      randomAnswers: Boolean(randomAnswers),
      seed,
      choicesCount,
      validJumbleAnswers: [],
    });
  }

  /**
   * Per-session choice map (`map[displaySlot] = canonicalIndex`) for one block. Cached by
   * the inputs that determine it, so a calibration reset (new WeakMap) rebuilds cleanly.
   *
   * @param {object|null} session
   * @param {number} blockIndex
   * @param {object|null} [live]
   * @param {object|null} [quizQuestion]
   * @param {number} [fallbackCount]
   * @returns {Record<string, number>|null}
   */
  choiceMapFor(session, blockIndex, live = null, quizQuestion = null, fallbackCount = 0) {
    if (!session) return null;
    const base = this.shuffleSeedBase(session);
    const block = Number(blockIndex);
    if (base === null || !Number.isInteger(block) || block < 0) return null;
    const count = this.choicesCountFor(live, quizQuestion, fallbackCount);
    if (count < 2) return null;
    const meta = {
      type: resolveBlockType(live?.type, quizQuestion?.type),
      layout: typeof live?.layout === "string" ? live.layout : "",
      extensiveMode: live?.extensiveMode === true,
      randomAnswers: this.randomAnswers,
      count,
    };
    const key = JSON.stringify(meta);
    let perSession = this.choiceMaps.get(session);
    if (!perSession) {
      perSession = new Map();
      this.choiceMaps.set(session, perSession);
    }
    const cached = perSession.get(block);
    if (cached && cached.key === key) return cached.map;
    const map = this.rawChoiceMap({ ...meta, seed: seedForBlock(base, block) });
    perSession.set(block, { key, map, meta });
    return map;
  }

  /**
   * Convert the canonical index choices in an answer payload into the display slots this
   * session's shuffled board expects. Scalars for slider/open_ended and pin coordinates are
   * untouched; quiz/survey map one index; jumble and multiple-select map their arrays.
   *
   * @param {object|null} session
   * @param {number} blockIndex
   * @param {object|null} payload
   * @param {{ live?: object|null, quizQuestion?: object|null, count?: number }} [context]
   * @returns {object|null}
   */
  toDisplayPayload(session, blockIndex, payload, context = null) {
    if (!payload || typeof payload !== "object") return payload;
    const type = String(payload.type ?? "");
    const single = (type === "quiz" || type === "survey") && Number.isInteger(payload.choice);
    const list =
      (type === "jumble" || type === "multiple_select_quiz" || type === "multiple_select_poll") &&
      Array.isArray(payload.choice);
    if (!single && !list) return payload;

    let live = context?.live ?? null;
    let quizQuestion = context?.quizQuestion ?? null;
    let count = Number(context?.count) || 0;
    if (!context) {
      const question = this.store.get().question;
      const block = Number(blockIndex);
      const questionIndex = question.blockIndex === block ? question.questionIndex : null;
      live = this.liveSnapshot(block, questionIndex);
      quizQuestion = this.quizQuestionFor(questionIndex, block);
      count = this.choicesCountFor(live, quizQuestion, question.choices?.length || 0);
    }
    const map = this.choiceMapFor(session, blockIndex, live, quizQuestion, count);
    if (!map) return payload;
    const toSlot = (index) => {
      if (!Number.isInteger(index)) return index;
      const slot = slotForCanonical(map, index);
      return Number.isInteger(slot) ? slot : index;
    };
    if (single) {
      const slot = toSlot(payload.choice);
      return slot === payload.choice ? payload : { ...payload, choice: slot };
    }
    const mapped = payload.choice.map(toSlot);
    const same = mapped.every((slot, index) => slot === payload.choice[index]);
    return same ? payload : { ...payload, choice: mapped };
  }

  /**
   * Predicted display slots vs a reveal's `correctChoices`. Jumble reveals are ordered
   * sequences; everything else is a set of slots.
   *
   * @param {number[]} predicted
   * @param {number[]} actual
   * @param {boolean} ordered
   * @returns {boolean}
   */
  slotsMatchReveal(predicted, actual, ordered) {
    if (!Array.isArray(predicted) || !Array.isArray(actual)) return false;
    if (predicted.length !== actual.length) return false;
    if (predicted.some((value) => !Number.isInteger(value))) return false;
    if (ordered) return predicted.every((value, index) => value === actual[index]);
    const left = predicted.slice().sort((a, b) => a - b);
    const right = actual.slice().sort((a, b) => a - b);
    return left.every((value, index) => value === right[index]);
  }

  /**
   * Reveal `correctChoices` are display slots. Decode them to canonical indices. When a
   * canonical key was known and maps to different slots than the reveal, the reveal is still
   * decoded with this session's map (so learning stays unbiased) and the mismatch is logged
   * for the seed-offset calibration.
   *
   * @param {{ session?: object|null, blockIndex?: number, questionIndex?: number|null, live?: object|null,
   *   quizQuestion?: object|null, rawSlots?: number[], expectedCanonical?: number[]|null }} input
   * @returns {number[]}
   */
  decodeRevealSlots({
    session = null,
    blockIndex = null,
    questionIndex = null,
    live = null,
    quizQuestion = null,
    rawSlots = [],
    expectedCanonical = null,
  } = {}) {
    const raw = Array.isArray(rawSlots) ? rawSlots.slice() : [];
    const block = Number(blockIndex);
    if (raw.length === 0 || !Number.isInteger(block) || block < 0) return raw;
    let map = this.choiceMapFor(session, block, live, quizQuestion);
    if (!map || Object.keys(map).length === 0) return raw;

    const type = resolveBlockType(live?.type, quizQuestion?.type);
    const ordered = normalizeBlockType(type) === "jumble";
    const expected = Array.isArray(expectedCanonical) ? expectedCanonical : [];
    if (expected.length > 0) {
      let predicted = expected.map((canonical) => slotForCanonical(map, canonical));
      if (!this.slotsMatchReveal(predicted, raw, ordered)) {
        // A mid-game join (recovery states 2–5) carries no gameOptions, so randomAnswers is
        // unknown and the identity map was assumed. A reveal contradicting identity but
        // fitting the shuffled map seeded from this session's reserve timestamp proves the
        // game shuffles answers — adopt randomAnswers=true before decoding/learning.
        if (
          !this.randomAnswersKnown &&
          !this.randomAnswers &&
          this.inferRandomAnswers({
            session,
            blockIndex: block,
            live,
            quizQuestion,
            expected,
            raw,
            ordered,
          })
        ) {
          map = this.choiceMapFor(session, block, live, quizQuestion);
          if (!map || Object.keys(map).length === 0) return raw;
          predicted = expected.map((canonical) => slotForCanonical(map, canonical));
        }
        if (!this.slotsMatchReveal(predicted, raw, ordered)) {
          const calibrated = this.calibrateShuffleSeed({
            session,
            blockIndex: block,
            live,
            quizQuestion,
            expected,
            raw,
            ordered,
          });
          const mode = this.randomAnswersKnown
            ? "gameOptions"
            : this.randomAnswersInferred
              ? "inferred"
              : "unknown";
          this.log(
            "warn",
            `Shuffle map mismatch · block ${block} · expected slots [${predicted.join(", ")}] · reveal [${raw.join(", ")}] · base ${this.shuffleSeedBase(session)} · randomAnswers=${this.randomAnswers} (${mode})${calibrated ? " · re-seeded" : ""}`
          );
          if (calibrated) {
            map = this.choiceMapFor(session, block, live, quizQuestion);
            if (!map || Object.keys(map).length === 0) return raw;
          } else {
            // The reveal contradicts the session map and the offset sweep could not pin a
            // unique seed base yet. Decoding under a map this reveal already disproved would
            // learn a wrong canonical index over the known key, so trust the canonical answer
            // we already have and leave the observation queued for calibration. An inferred
            // randomAnswers=true that keeps contradicting reveals without ever fitting an
            // offset is reverted after a second contradiction so the engine never stays
            // stuck in a wrong shuffle mode.
            if (this.randomAnswersInferred && this.revertShuffleInference(session, block)) {
              map = this.choiceMapFor(session, block, live, quizQuestion);
              if (!map || Object.keys(map).length === 0) return raw;
              predicted = expected.map((canonical) => slotForCanonical(map, canonical));
            }
            return expected.slice();
          }
        }
      }
    }

    const decoded = raw.map((slot) => canonicalForSlot(map, slot));
    if (decoded.some((value) => !Number.isInteger(value))) return raw;
    if (new Set(decoded).size !== decoded.length) return raw;
    return decoded;
  }

  /**
   * Canonical answer indices expected for a reveal, from the active question card when it
   * matches the revealing block, else from the resolved key map. Used to verify a sampled
   * shuffle map and trigger seed calibration; empty when no key is known.
   *
   * @param {{ blockIndex?: number|null, questionIndex?: number|null, live?: object|null, quizQuestion?: object|null, numberOfChoices?: number }} input
   * @returns {number[]}
   */
  revealExpectedCanonical({
    blockIndex = null,
    questionIndex = null,
    live = null,
    quizQuestion = null,
    numberOfChoices = 0,
  } = {}) {
    const stored = this.store.get().question;
    const block = Number(blockIndex);
    if (!Number.isInteger(block) || block < 0) return [];
    if (
      stored.blockIndex === block &&
      Array.isArray(stored.correct) &&
      stored.correct.length > 0 &&
      stored.correct.every((value) => Number.isInteger(value))
    ) {
      return stored.correct.slice();
    }
    const count = this.choicesCountFor(live, quizQuestion, numberOfChoices);
    if (count < 1) return [];
    const key = this.resolveKey({
      live,
      blockIndex: block,
      questionIndex: Number.isInteger(questionIndex) ? questionIndex : block,
      numberOfChoices: count,
      questionText: stored.blockIndex === block ? stored.text || "" : live?.title || "",
    });
    return Array.isArray(key?.correct)
      ? key.correct.filter((value) => Number.isInteger(value))
      : [];
  }

  /**
   * Per-session observation list for one shuffle mode. Observations gathered under
   * randomAnswers=false never constrain an offset sweep run under randomAnswers=true.
   *
   * @param {object} session
   * @param {boolean} mode
   * @returns {Array<{ blockIndex: number, meta: object, expected: number[], raw: number[], ordered: boolean }>}
   */
  shuffleObservationsFor(session, mode) {
    let perSession = this.shuffleObservations.get(session);
    if (!perSession) {
      perSession = new Map();
      this.shuffleObservations.set(session, perSession);
    }
    const key = mode === true ? "true" : "false";
    let list = perSession.get(key);
    if (!list) {
      list = [];
      perSession.set(key, list);
    }
    return list;
  }

  /**
   * A reveal contradicted the current assumption while gameOptions never named the shuffle
   * mode (mid-game join, recovery states 2–5). Under randomAnswers=true, seed the map from
   * this session's reserve timestamp and check the reveal: an exact offset-0 fit is adopted;
   * otherwise the mismatch is filed for the ±2000 ms offset sweep. The mode flips only on a
   * single unique fit across everything observed so far — never on a guess.
   *
   * @param {{ session?: object|null, blockIndex: number, live?: object|null, quizQuestion?: object|null,
   *   expected: number[], raw: number[], ordered: boolean }} input
   * @returns {boolean} true when randomAnswers=true was adopted
   */
  inferRandomAnswers({
    session = null,
    blockIndex,
    live = null,
    quizQuestion = null,
    expected,
    raw,
    ordered,
  }) {
    if (!session || this.randomAnswersKnown || this.randomAnswers) return false;
    const reserveAt = Number(session.reserveAt);
    if (!Number.isFinite(reserveAt) || reserveAt <= 0) return false;
    const count = this.choicesCountFor(live, quizQuestion, 0);
    if (count < 2) return false;
    const meta = {
      type: resolveBlockType(live?.type, quizQuestion?.type),
      layout: typeof live?.layout === "string" ? live.layout : "",
      extensiveMode: live?.extensiveMode === true,
      randomAnswers: true,
      count,
    };
    // Blocks whose map ignores randomAnswers (jumble, TRUE_FALSE, open_ended) carry no
    // signal about the option; leave them to the ordinary offset calibration.
    const probeSeed = seedForBlock(reserveAt, blockIndex);
    const shuffled = this.rawChoiceMap({ ...meta, seed: probeSeed });
    const plain = this.rawChoiceMap({ ...meta, randomAnswers: false, seed: probeSeed });
    const keys = Object.keys(plain);
    if (keys.length === Object.keys(shuffled).length && keys.every((key) => plain[key] === shuffled[key])) {
      return false;
    }

    const observations = this.shuffleObservationsFor(session, true);
    if (!observations.some((entry) => entry.blockIndex === blockIndex)) {
      observations.push({
        blockIndex,
        meta,
        expected: expected.slice(),
        raw: raw.slice(),
        ordered,
      });
      if (observations.length > 12) observations.shift();
    }

    const fitsAt = (offset) =>
      observations.every((entry) => {
        const map = this.rawChoiceMap({
          ...entry.meta,
          seed: seedForBlock(reserveAt + offset, entry.blockIndex),
        });
        const predicted = entry.expected.map((canonical) => slotForCanonical(map, canonical));
        return this.slotsMatchReveal(predicted, entry.raw, entry.ordered);
      });

    const adopt = (offset) => {
      this.randomAnswers = true;
      this.randomAnswersInferred = true;
      this.shuffleInferenceReverts = 0;
      this.shuffleOffsets.set(session, offset);
      this.choiceMaps.delete(session);
      this.log(
        "info",
        `Shuffle inferred · block ${blockIndex} · randomAnswers=true · offset ${offset}ms (reserved ${reserveAt}, seed base ${reserveAt + offset})`
      );
      return true;
    };

    const probeMap = this.rawChoiceMap({ ...meta, seed: probeSeed });
    const probeSlots = expected.map((canonical) => slotForCanonical(probeMap, canonical));

    if (fitsAt(0)) return adopt(0);
    const WINDOW_MS = 2000;
    let winner = null;
    let ambiguous = false;
    for (let offset = -WINDOW_MS; offset <= WINDOW_MS; offset += 1) {
      if (offset === 0) continue;
      if (!fitsAt(offset)) continue;
      if (winner !== null) {
        ambiguous = true;
        break; // ambiguous — keep randomAnswers=false
      }
      winner = offset;
    }
    if (ambiguous || winner === null) {
      this.log(
        "warn",
        `Shuffle probe missed · block ${blockIndex} · base ${reserveAt} · offset 0 predicted [${probeSlots.join(", ")}] · reveal [${raw.join(", ")}] · sweep ${ambiguous ? "ambiguous" : "no fit"}`
      );
      return false;
    }
    return adopt(winner);
  }

  /**
   * An inferred randomAnswers=true keeps contradicting reveals that no offset can explain.
   * Count the contradiction and revert to the unshuffled assumption after the second, so a
   * coincidence on the first reveal never sticks the game in a wrong shuffle mode.
   *
   * @param {object|null} session
   * @param {number} blockIndex
   * @returns {boolean} true when the inference was reverted
   */
  revertShuffleInference(session, blockIndex) {
    this.shuffleInferenceReverts += 1;
    if (this.shuffleInferenceReverts < 2) return false;
    this.randomAnswers = false;
    this.randomAnswersInferred = false;
    this.shuffleInferenceReverts = 0;
    if (session) this.choiceMaps.delete(session);
    this.log("info", `Shuffle inference reverted · block ${blockIndex} · randomAnswers back to false`);
    return true;
  }

  /**
   * A reveal disagreed with the map predicted by this session's reserve timestamp. Collect
   * the observation per session and shuffle mode and, if exactly one millisecond offset in a
   * ±2000 ms window explains every observation seen so far, adopt it and drop that session's
   * cached maps.
   *
   * @param {{ session?: object|null, blockIndex: number, live?: object|null, quizQuestion?: object|null,
   *   expected: number[], raw: number[], ordered: boolean }} input
   * @returns {boolean} true when a new offset was locked.
   */
  calibrateShuffleSeed({ session = null, blockIndex, live = null, quizQuestion = null, expected, raw, ordered }) {
    const reserveAt = Number(session?.reserveAt);
    if (!session || !Number.isFinite(reserveAt) || reserveAt <= 0) return false;
    const count = this.choicesCountFor(live, quizQuestion, 0);
    if (count < 2) return false;
    const meta = {
      type: resolveBlockType(live?.type, quizQuestion?.type),
      layout: typeof live?.layout === "string" ? live.layout : "",
      extensiveMode: live?.extensiveMode === true,
      randomAnswers: this.randomAnswers,
      count,
    };
    const observations = this.shuffleObservationsFor(session, this.randomAnswers);
    if (!observations.some((entry) => entry.blockIndex === blockIndex)) {
      observations.push({ blockIndex, meta, expected: expected.slice(), raw: raw.slice(), ordered });
      if (observations.length > 12) observations.shift();
    }
    const currentOffset = this.shuffleOffsets.get(session) ?? 0;
    const WINDOW_MS = 2000;
    let winner = null;
    for (let offset = -WINDOW_MS; offset <= WINDOW_MS; offset += 1) {
      if (offset === currentOffset) continue;
      const fits = observations.every((entry) => {
        const map = this.rawChoiceMap({
          ...entry.meta,
          seed: seedForBlock(reserveAt + offset, entry.blockIndex),
        });
        const predicted = entry.expected.map((canonical) => slotForCanonical(map, canonical));
        return this.slotsMatchReveal(predicted, entry.raw, entry.ordered);
      });
      if (!fits) continue;
      if (winner !== null) return false; // ambiguous — never lock a guess
      winner = offset;
    }
    if (winner === null) return false;
    this.shuffleOffsets.set(session, winner);
    this.choiceMaps.delete(session);
    this.log(
      "info",
      `Key calibrated · shuffle seed offset now ${winner}ms (seed base ${reserveAt + winner})`
    );
    return true;
  }

  /**
   * Publish the live key into the oracle panel as questions arrive (only while no API quiz owns it).
   *
   * @param {object|null} live Merged live observation.
   */
  recordLiveKey(live) {
    if (!live || !Array.isArray(live.correct) || live.correct.length === 0) return;
    // Jumble live `correct` is an ordered sequence; never sort it into the oracle panel.
    if (live.ordered === true || normalizeBlockType(live.type) === "jumble") return;
    const index = live.questionIndex ?? live.blockIndex;
    if (index === null || index === undefined) return;

    const oracle = this.store.get().oracle;
    if (oracle.loaded && oracle.source !== "live" && oracle.source !== "swarm" && oracle.source !== "none") return;

    const nextEntry = {
      index: Number(index),
      type: live.type || "quiz",
      text: live.title || "",
      correct: live.correct.slice(),
      choices: (live.choices ?? []).map((choice) => ({
        index: choice.index,
        text: choice.text,
        correct: Boolean(choice.correct),
      })),
    };
    const current = Array.isArray(oracle.questions) ? oracle.questions : [];
    const existing = current.find((entry) => Number(entry.index) === nextEntry.index);
    const mergedEntry = existing
      ? {
          ...existing,
          ...nextEntry,
          text: nextEntry.text || existing.text || "",
          choices: nextEntry.choices.length > 0 ? nextEntry.choices : existing.choices || [],
        }
      : nextEntry;
    if (existing && JSON.stringify(existing) === JSON.stringify(mergedEntry) && oracle.source === "live") return;

    const questions = existing
      ? current.map((entry) => (Number(entry.index) === nextEntry.index ? mergedEntry : entry))
      : [...current, mergedEntry].sort((left, right) => Number(left.index) - Number(right.index));
    const target = this.store.get().target;
    this.store.patch({
      oracle: {
        loaded: true,
        quizId: oracle.quizId || target.quizId || live.quizId || null,
        title: oracle.title || live.quizTitle || target.quizTitle || "live game key",
        questionCount:
          Number(oracle.questionCount) > 0
            ? Number(oracle.questionCount)
            : Number(live.totalGameBlockCount) > 0
              ? Number(live.totalGameBlockCount)
              : questions.length,
        source: "live",
        questions,
      },
    });
  }

  /**
   * Capture the quiz UUID/title when a late game packet reveals it (REVEAL_RANKING, game_over).
   *
   * @param {unknown} content Parsed packet content.
   */
  captureQuizIdentity(content) {
    const identity = extractQuizIdentity(content);
    if (!identity) return null;
    const { target, oracle } = this.store.get();
    const nextTarget = { ...target };
    let changed = false;
    if (identity.quizId && !nextTarget.quizId) {
      nextTarget.quizId = identity.quizId;
      changed = true;
    }
    if (identity.quizTitle && !nextTarget.quizTitle) {
      nextTarget.quizTitle = identity.quizTitle;
      changed = true;
    }
    if (changed) {
      this.store.set("target", nextTarget);
      this.log(
        "info",
        `Quiz identified from live stream: ${identity.quizTitle || nextTarget.quizTitle || "untitled"}${identity.quizId ? ` (${identity.quizId.slice(0, 8)}…)` : ""}`
      );
    }
    if (oracle.source === "live") {
      if (identity.quizTitle && (!oracle.title || oracle.title === "live game key")) {
        this.store.set("oracle.title", identity.quizTitle);
      }
      if (identity.quizId && !oracle.quizId) {
        this.store.set("oracle.quizId", identity.quizId);
      }
    }
    // REVEAL_RANKING carries the quiz UUID; fetch the public key now so the next game —
    // including a PLAY_AGAIN replay — answers every block from the library. Blocks revealed
    // before the UUID was known are flushed to the replay store under it as well.
    if (identity.quizId) {
      this.flushReplayPending(identity.quizId);
      void this.adoptQuizById(identity.quizId);
    }
    return identity;
  }

  /**
   * Mirror a live observation onto the dashboard question card while it is waiting or active.
   *
   * @param {object|null} live Merged live observation.
   */
  applyLivePreview(live) {
    if (!live) return;
    const state = this.store.get();
    const status = state.question.status;
    const matchesActive =
      status === "active" &&
      (live.blockIndex !== null
        ? live.blockIndex === state.question.blockIndex
        : live.questionIndex !== null && live.questionIndex === state.question.questionIndex);
    if (status !== "ready" && status !== "idle" && !matchesActive) return;

    const choices = live.choices?.length ? live.choices.map((choice, index) => ({ index, text: choice.text })) : null;
    const hasCorrect = Array.isArray(live.correct) && live.correct.length > 0;
    if (!live.title && !choices && !hasCorrect) return;

    this.store.update((draft) => {
      if (status === "active" && draft.question.blockIndex !== live.blockIndex && live.blockIndex !== null) return;
      if (live.title) draft.question.text = live.title;
      if (choices) draft.question.choices = choices;
      if (hasCorrect) {
        draft.question.correct = live.correct.slice();
        draft.question.source = "live";
      }
      if (live.totalGameBlockCount) draft.question.total = Number(live.totalGameBlockCount) || draft.question.total;
      if (status === "ready") {
        const displayIndex = live.questionIndex ?? live.blockIndex;
        if (displayIndex !== null) draft.question.number = Number(displayIndex) + 1;
      }
    });
  }

  /**
   * A `question`/`question_end` packet arrived after `question_start` and carried the key the
   * start packet lacked — answer the main player now if one is still owed for this block.
   */
  maybeAnswerMainFromLive() {
    const pending = this.pendingMain;
    if (!pending) return;
    const state = this.store.get();
    if (!state.modules.autoAnswer || state.question.status !== "active") return;
    if (this.mainAnsweredBlock === pending.blockIndex) return;

    const live = this.liveSnapshot(pending.blockIndex, pending.questionIndex);
    if (!live) return;
    const quizQuestion = this.quizQuestionFor(pending.questionIndex, pending.blockIndex);
    const blockType = resolveBlockType(live.type, quizQuestion?.type);
    if (!isAnswerableBlockType(blockType)) return;
    const numberOfChoices = clamp(live.choices?.length || pending.numberOfChoices || 4, 2, 8);
    const key = this.resolveKey({
      live,
      blockIndex: pending.blockIndex,
      questionIndex: pending.questionIndex,
      numberOfChoices,
    });
    const payload = buildAnswerPayload({ type: blockType, key, live, question: quizQuestion });
    if (!payload) return;

    this.pendingMain = null;
    this.store.update((draft) => {
      if (draft.question.blockIndex !== pending.blockIndex) return;
      if (live.title) draft.question.text = live.title;
      if (live.choices?.length) draft.question.choices = live.choices.map((choice, index) => ({ index, text: choice.text }));
      draft.question.correct = key.correct.slice();
      draft.question.source = key.source;
    });

    if (this.answerTimers.has("main") || this.mainAnsweredBlock === pending.blockIndex) return;
    const remaining = Number(state.question.endsAt || 0) - Date.now();
    if (remaining <= 250) return;
    const timeRemaining = clamp(remaining, 250, 120000);
    const delay = this.humanDelay(state.settings, timeRemaining);
    this.scheduleAnswer("main", this.mainSession, delay, () => {
      this.sendMainAnswer(payload, pending.blockIndex, { source: key.source, delay });
    });
    this.log("ok", `Key arrived from the live stream · answering in ${(delay / 1000).toFixed(2)}s`);
  }

  /** Fetch and normalize a quiz answer key (cache first, then the public API, then replay). */
  async loadQuiz(quizId, { quiet = false } = {}) {
    const cached = this.quizCache.get(quizId)?.quiz ?? null;
    let normalized;
    try {
      normalized = cached ?? (await this.fetchQuizImpl(quizId));
    } catch (error) {
      this.quizFetchFailed.add(quizId);
      const applied = await this.hydrateReplay(quizId);
      if (applied > 0) {
        this.noteReplayQuizId(quizId);
        const { target, oracle } = this.store.get();
        this.store.patch({
          oracle: {
            ...oracle,
            loaded: true,
            quizId,
            title: oracle.title || target.quizTitle || "replay key",
            questionCount: oracle.questionCount || applied,
            source: "learned",
          },
        });
        this.wakePendingAnswerers();
        return this.store.get().oracle;
      }
      throw error;
    }
    this.adoptQuiz(normalized, { quiet });
    this.wakePendingAnswerers();
    return this.store.get().oracle;
  }

  async searchQuiz(query) {
    const results = await searchQuizzes(query, { limit: 8 });
    this.log("info", `Quiz search "${query}" → ${results.length} results`);
    return results;
  }

  /** Join the operator's main player account. */
  async joinMain({ name }) {
    const target = this.store.get().target;
    if (!target.pin) {
      const error = new Error("Set a target PIN first");
      error.code = "NO_TARGET";
      throw error;
    }
    const cleanName = String(name ?? "").trim().slice(0, 15);
    if (!cleanName) {
      const error = new Error("Player name is required");
      error.code = "INVALID_NAME";
      throw error;
    }

    await this.closeMain();
    this.closingMain = false;
    this.joiningMain = true;
    this.lastReady = null;
    this.pendingMain = null;
    // Fresh session, fresh `?t` seed: a mid-game join receives recovery packets only (no
    // START_QUIZ / gameStart), so stale randomAnswers state from an earlier game must not
    // suppress reveal-based inference for this session.
    this.resetShuffleState();

    const session = new KahootSession({
      pin: target.pin,
      name: cleanName,
      userAgent: this.userAgent(),
      log: (level, message) => this.log(level, message),
    });
    this.mainSession = session;
    this.wireMain(session);

    this.store.patch({
      main: { ...this.store.get().main, name: cleanName, connected: false },
    });

    try {
      const joined = await session.join();
      this.store.patch({
        main: { ...this.store.get().main, connected: true, name: cleanName },
        target: { ...this.store.get().target, status: "lobby" },
      });
      this.rejoinAttempts = 0;
      this.log("ok", `Main player joined as ${cleanName} (${joined.sessionId.slice(0, 8)}…)`);
      return this.store.get().main;
    } catch (error) {
      this.store.patch({ main: { ...this.store.get().main, connected: false } });
      this.log("err", `Main join failed: ${error.message}`);
      if (/login rejected/i.test(String(error?.message ?? ""))) {
        // The server refused the login (NONEXISTING_SESSION / full lobby): this PIN has no
        // reachable session, so stop advertising it as a joinable lobby.
        this.markTargetLost(error.message);
      }
      throw error;
    } finally {
      this.joiningMain = false;
    }
  }

  /**
   * Schedule an auto-rejoin after the main session dies, or end the target once the retry
   * budget is spent. Keeps the console from parking on a dead CometD session when a host
   * ends the game early or the server drops the session with 402::session_unknown.
   *
   * @param {string} reason
   * @returns {void}
   */
  tryAutoRejoin(reason) {
    const { modules, target } = this.store.get();
    const active = target.status === "live" || target.status === "lobby";
    if (!modules.autoRejoin || !active) return;
    if (this.rejoinAttempts >= 3) {
      this.markTargetLost(reason);
      return;
    }
    this.rejoinAttempts += 1;
    const delay = 1500 * this.rejoinAttempts;
    this.log("info", `Auto-rejoin in ${(delay / 1000).toFixed(1)}s (attempt ${this.rejoinAttempts}/3)`);
    setTimeout(() => {
      const current = this.store.get();
      if (!current.modules.autoRejoin || !current.target.pin || this.closingMain) return;
      this.joinMain({ name: current.main.name || "spectre" }).then(
        () => {},
        (error) => {
          this.log("warn", `Rejoin failed: ${error.message}`);
          this.tryAutoRejoin("rejoin failed");
        },
      );
    }, delay);
  }

  /**
   * Mark a live target ended once its session is gone for good (host ended early, PIN
   * expired, rejoins exhausted) so the console stops reporting a ghost live game.
   *
   * @param {string} reason
   * @returns {void}
   */
  markTargetLost(reason) {
    const snapshot = this.store.get();
    if (snapshot.target.status !== "live" && snapshot.target.status !== "lobby") return;
    this.clearAnswerTimer("main");
    this.pendingMain = null;
    this.stopGameAnswers();
    this.store.patch({
      target: { ...snapshot.target, status: "ended" },
      question: { ...snapshot.question, status: "idle" },
    });
    this.log("warn", `Target ended · ${reason}`);
  }

  wireMain(session) {
    session.on("gameApi", (info) => this.onMainGameApi(info));
    session.on("lobby", () => {
      this.store.set("main.connected", true);
      this.store.set("target.status", "lobby");
      this.log("ok", "Main player is in the lobby");
    });
    session.on("login", (content) => {
      const playerId = content?.playerId ?? content?.cid ?? content?.content?.playerId ?? null;
      this.store.patch({
        main: { ...this.store.get().main, connected: true, playerId: playerId ? String(playerId) : null },
        target: { ...this.store.get().target, status: "lobby" },
      });
      this.captureQuizIdentity(content);
    });
    session.on("gameStart", (content) => {
      this.captureQuizIdentity(content);
      this.captureGameOptions(content, { reset: true });
      // START_QUIZ carries the first block's full payload (`firstGameBlockData`); fold it in
      // so block 0 already has its choices/correct flags before GET_READY/START_QUESTION land.
      const firstBlock = content?.firstGameBlockData;
      if (firstBlock && typeof firstBlock === "object") {
        const live = this.absorbLive(firstBlock);
        if (live) this.applyLivePreview(live);
      }
      const count = gameBlockCountOf(content);
      this.store.patch({
        target: {
          ...this.store.get().target,
          status: "live",
          questionCount: count || this.store.get().target.questionCount || 0,
        },
      });
      this.log("info", `Game started · ${count || "?"} blocks`);
    });
    session.on("usernameAccepted", (content) => {
      const name = content?.playerName ?? content?.name;
      if (typeof name === "string" && name.trim() !== "") {
        this.store.set("main.name", name.trim());
      }
    });
    session.on("timeUp", () => {
      // TIME_UP: the block's answer window is over; the reveal follows on REVEAL_ANSWER.
      this.clearAnswerTimer("main");
      this.pendingMain = null;
    });
    session.on("gameReset", () => {
      // PLAY_AGAIN / reset while back in the lobby: no active question is owed anymore.
      this.clearAnswerTimer("main");
      this.pendingMain = null;
      this.mainAnsweredBlock = null;
      this.store.update((draft) => {
        draft.target.status = "lobby";
        draft.question.status = "idle";
        draft.question.startedAt = null;
        draft.question.endsAt = null;
      });
      this.log("info", "Game reset · main player back in the lobby");
    });
    session.on("questionReady", (content) => {
      this.lastReady = content;
      const live = this.absorbLive(content);
      this.captureQuizIdentity(content);
      this.store.update((draft) => {
        draft.question.number = Number(live?.questionIndex ?? content?.questionIndex ?? content?.gameBlockIndex ?? 0) + 1;
        draft.question.total =
          Number(live?.totalGameBlockCount ?? content?.totalGameBlockCount ?? draft.question.total) || draft.question.total;
        draft.question.status = "ready";
      });
      const readyLive = live ?? this.liveSnapshot(
        content?.gameBlockIndex != null ? Number(content.gameBlockIndex) : null,
        content?.questionIndex != null ? Number(content.questionIndex) : null
      );
      this.applyLivePreview(readyLive);
      if (readyLive && !this.quiz && scorableQuestionType(readyLive.type)) {
        void this.discoverQuizForLive(readyLive, { phase: "ready" });
      }
    });
    session.on("questionRaw", (content) => {
      const live = this.absorbLive(content);
      this.captureQuizIdentity(content);
      if (live) {
        this.applyLivePreview(live);
        this.maybeAnswerMainFromLive();
      } else if (content?.questionIndex != null && this.store.get().question.number === 0) {
        this.store.set("question.number", Number(content.questionIndex) + 1);
      }
    });
    session.on("questionStart", (content) => this.onMainQuestion(content));
    session.on("questionEnd", (content) => this.onMainQuestionEnd(content));
    session.on("gameOver", (content) => {
      this.clearAnswerTimer("main");
      this.pendingMain = null;
      this.stopGameAnswers();
      this.captureQuizIdentity(content);
      this.store.patch({
        target: { ...this.store.get().target, status: "ended" },
        main: {
          ...this.store.get().main,
          score: Number(content?.totalScore ?? this.store.get().main.score),
          rank: Number(content?.rank ?? this.store.get().main.rank),
        },
      });
      this.reactionDirector.noteRank(Number(content?.rank) || 0);
      this.log("ok", `Game over · rank ${content?.rank ?? "?"} · score ${content?.totalScore ?? "?"}`);
    });
    session.on("close", () => {
      this.store.set("main.connected", false);
      if (this.closingMain || this.joiningMain) return;
      this.log("warn", "Main socket closed");
      this.tryAutoRejoin("socket closed");
    });
    session.on("error", (error) => this.log("err", `Main session: ${error.message}`));
  }

  onMainQuestion(content) {
    const liveFromContent = this.absorbLive(content);
    this.captureQuizIdentity(content);
    const explicitBlock =
      content?.gameBlockIndex ?? content?.blockIndex ?? liveFromContent?.blockIndex ?? null;
    const blockIndex = Number(
      explicitBlock ??
        content?.questionIndex ??
        this.lastReady?.gameBlockIndex ??
        this.lastReady?.questionIndex ??
        0
    );
    const questionIndex = Number(
      content?.questionIndex ?? liveFromContent?.questionIndex ?? this.lastReady?.questionIndex ?? blockIndex - this.keyMap.offset
    );
    const fromMaps = this.liveSnapshot(blockIndex, questionIndex);
    const liveMerged =
      fromMaps && liveFromContent && fromMaps !== liveFromContent
        ? mergeLiveQuestion(fromMaps, liveFromContent)
        : fromMaps ?? liveFromContent;
    const declaredChoices = Number(content?.numberOfChoices ?? liveMerged?.numberOfChoices ?? 4);
    const numberOfChoices = clamp((liveMerged?.choices?.length || 0) || declaredChoices || 4, 2, 8);
    // `timeRemaining: 0` (or any non-positive value) is a placeholder on some START_QUESTION
    // packets — fall back to the question's full time so the answer deadline isn't 1s.
    const rawRemaining = Number(content?.timeRemaining);
    const rawAvailable = Number(content?.timeAvailable ?? liveMerged?.timeAvailable ?? 20000);
    const availableMs = Number.isFinite(rawAvailable) && rawAvailable > 0 ? rawAvailable : 20000;
    const timeRemaining = clamp(
      Number.isFinite(rawRemaining) && rawRemaining > 0 ? rawRemaining : availableMs,
      1000,
      120000
    );
    const timeAvailable = clamp(availableMs, 1000, 120000);

    const quizQuestion = this.quizQuestionFor(questionIndex, blockIndex);
    const blockType = resolveBlockType(liveMerged?.type, content?.type, quizQuestion?.type);
    const key = this.resolveKey({
      live: liveMerged,
      blockIndex,
      questionIndex,
      numberOfChoices,
      questionText: quizQuestion?.text || "",
    });
    const payload = buildAnswerPayload({
      type: blockType,
      key,
      live: liveMerged,
      question: quizQuestion,
    });

    const nonChoiceType =
      !isAnswerableBlockType(blockType) ||
      blockType === "slider" ||
      blockType === "pin_it" ||
      blockType === "drop_pin";
    const choices =
      key.choices?.length > 0
        ? key.choices.map((text, index) => ({ index, text: String(text) }))
        : nonChoiceType
          ? []
          : Array.from({ length: numberOfChoices }, (_, index) => ({
              index,
              text: String.fromCharCode(65 + index),
            }));

    const displayNumber = Number(this.lastReady?.questionIndex ?? liveMerged?.questionIndex ?? questionIndex) + 1;
    this.store.update((draft) => {
      draft.target.status = "live";
      draft.question = {
        blockIndex,
        questionIndex,
        number: displayNumber,
        total:
          Number(
            content?.totalGameBlockCount ??
              liveMerged?.totalGameBlockCount ??
              this.lastReady?.totalGameBlockCount ??
              draft.question.total
          ) || 0,
        text: liveMerged?.title || key.text || `Question ${displayNumber}`,
        choices,
        correct: key.correct || [],
        startedAt: Date.now(),
        endsAt: Date.now() + timeRemaining,
        timeAvailable,
        status: "active",
        source: key.source,
      };
      draft.stats.questionsSeen += 1;
    });

    this.mainAnsweredBlock = null;
    this.pendingMain = null;
    this.clearAnswerTimer("main");
    const { modules, settings } = this.store.get();

    if (modules.autoAnswer && payload) {
      const delay = this.humanDelay(settings, timeRemaining);
      this.scheduleAnswer("main", this.mainSession, delay, () => {
        this.sendMainAnswer(payload, blockIndex, { source: key.source, delay });
      });
      this.log(
        "ok",
        `Q${displayNumber} · key ${key.source} · answering in ${(delay / 1000).toFixed(2)}s`
      );
    } else if (modules.autoAnswer && modules.blindGuess && isAnswerableBlockType(blockType)) {
      const guess = buildBlindGuessPayload({
        type: blockType,
        key,
        live: liveMerged,
        question: quizQuestion,
        numberOfChoices,
        random: Math.random(),
      });
      if (guess) {
        const delay = this.humanDelay(settings, timeRemaining);
        this.scheduleAnswer("main", this.mainSession, delay, () => {
          this.sendMainAnswer(guess, blockIndex, { source: "guess", delay });
        });
        this.log("warn", `Q${displayNumber} · no key · blind guess in ${(delay / 1000).toFixed(2)}s`);
      }
    } else if (modules.autoAnswer && isAnswerableBlockType(blockType)) {
      // Correct flags are reveal-only on the live wire; the key comes from the quiz library
      // (or a quiz cached from an earlier game), so discovery runs after pendingMain is armed.
      this.pendingMain = { blockIndex, questionIndex, numberOfChoices };
      this.log("info", `Q${displayNumber} · no live key · looking up the quiz`);
    } else {
      this.log("info", `Q${displayNumber} · auto-answer off — manual answer available`);
    }

    if (payload === null && this.quiz) {
      // A key is already adopted but resolveKey missed at schedule time (the quiz landed
      // between packets): let the key map answer the now-active block.
      this.wakePendingAnswerers();
    } else if (
      payload === null &&
      liveMerged &&
      scorableQuestionType(blockType)
    ) {
      void this.discoverQuizForLive(liveMerged, { phase: "active" });
    }
  }

  humanDelay(settings, timeRemaining) {
    if (!this.store.get().modules.humanizer) return randomInt(40, 120);
    const min = clamp(Number(settings.delayMinMs) || 0, 0, 10000);
    const max = Math.max(min, clamp(Number(settings.delayMaxMs) || min, 0, 15000));
    const delay = randomInt(min, max);
    return Math.min(delay, Math.max(120, timeRemaining - 450));
  }

  scheduleAnswer(key, session, delay, action) {
    this.clearAnswerTimer(key);
    const timer = setTimeout(() => {
      this.answerTimers.delete(key);
      try {
        action();
      } catch (error) {
        this.log("warn", `Answer dispatch failed: ${error.message}`);
      }
    }, Math.max(0, delay));
    this.answerTimers.set(key, timer);
  }

  clearAnswerTimer(key) {
    const timer = this.answerTimers.get(key);
    if (timer) clearTimeout(timer);
    this.answerTimers.delete(key);
  }

  /**
   * Cancel reaction pacing for the given ids, or the whole director when ids is null.
   * The director owns a single shared timer, so per-id cleanup only drops those records'
   * reservations; the next sync stops the loop once no eligible spam bots remain.
   */
  clearReactionTimers(ids = null) {
    if (ids == null) {
      this.reactionDirector.stop();
      return;
    }
    const list = Array.isArray(ids) ? ids : ids instanceof Set ? [...ids] : [ids];
    const wanted = new Set(list);
    for (const record of this.pool.bots) {
      if (!wanted.has(record.id)) continue;
      record.reactionReservedAt = null;
      record.reactionRetryAt = 0;
    }
    this.reactionDirector.refresh();
  }

  /** Turn on reaction spam for one bot record and register it with the director. */
  startReactionSpam(record) {
    if (!record) return;
    record.reactionSpam = true;
    record.reactionsSent = Number(record.reactionsSent) || 0;
    record.lastReaction = record.lastReaction ?? null;
    this.reactionDirector.attach(record);
  }

  /**
   * One reaction publish for a bot, called by the ReactionDirector. Counts the send on the
   * record and in `stats.reactionsSent`; rejects so the director can back off on failure.
   */
  async sendBotReaction(record, reaction) {
    const session = record?.session;
    if (!session || !session.connected) {
      const error = new Error("bot session is not connected");
      error.code = "NOT_CONNECTED";
      throw error;
    }
    await session.react(reaction);
    record.reactionsSent = (Number(record.reactionsSent) || 0) + 1;
    record.lastReaction = reaction;
    record.lastReactionAt = Date.now();
    this.store.update((draft) => {
      draft.stats.reactionsSent = (Number(draft.stats.reactionsSent) || 0) + 1;
    });
    this.syncBots();
  }

  sendMainAnswer(payloadOrChoice, blockIndex, { source, delay }) {
    const session = this.mainSession;
    if (!session?.connected) {
      this.log("warn", "Answer skipped: main session is not connected");
      return;
    }
    const payload =
      typeof payloadOrChoice === "number"
        ? { type: "quiz", choice: payloadOrChoice, questionIndex: blockIndex }
        : payloadOrChoice;
    const wireArg =
      typeof payloadOrChoice === "number"
        ? this.toDisplayPayload(session, blockIndex, { type: "quiz", choice: payloadOrChoice }).choice
        : this.toDisplayPayload(session, blockIndex, payloadOrChoice);
    const started = Date.now();
    session
      .answer(wireArg, blockIndex)
      .then(() => {
        const latency = Date.now() - started;
        this.mainAnsweredBlock = blockIndex;
        const choiceDisplay =
          payload.type === "quiz" && Number.isInteger(payload.choice)
            ? payload.choice + 1
            : describeAnswerPayload(payload);
        this.store.update((draft) => {
          // Keep the panel's choice index in canonical choice order (same order as the
          // dashboard tiles); the wire payload above carries the session's display slot.
          draft.main.lastChoice =
            payload.type === "quiz" && Number.isInteger(payload.choice) ? payload.choice : null;
          draft.stats.answersSent += 1;
          const n = draft.stats.answersSent;
          draft.stats.avgLatency = Math.round((draft.stats.avgLatency * (n - 1) + latency) / n);
        });
        this.log("ok", `Main answered choice ${choiceDisplay} (${source}, ${delay}ms delay)`);
      })
      .catch((error) => this.log("err", `Answer rejected: ${error.message}`));
  }

  /** Manual answer from the dashboard. */
  async answerMain(choice) {
    const { question } = this.store.get();
    if (question.status !== "active" || question.blockIndex == null) {
      const error = new Error("No active question");
      error.code = "NO_QUESTION";
      throw error;
    }
    const index = Number(choice);
    if (!Number.isInteger(index) || index < 0 || index >= question.choices.length) {
      const error = new Error("Choice index out of range");
      error.code = "INVALID_CHOICE";
      throw error;
    }
    this.clearAnswerTimer("main");
    const live = this.liveSnapshot(question.blockIndex, question.questionIndex);
    const quizQuestion = this.quizQuestionFor(question.questionIndex, question.blockIndex);
    const wire = this.toDisplayPayload(
      this.mainSession,
      question.blockIndex,
      { type: "quiz", choice: index },
      { live, quizQuestion, count: question.choices.length }
    );
    const wireChoice = Number.isInteger(wire?.choice) ? wire.choice : index;
    await this.mainSession.answer(wireChoice, question.blockIndex);
    this.mainAnsweredBlock = question.blockIndex;
    this.store.update((draft) => {
      draft.main.lastChoice = index;
      draft.stats.answersSent += 1;
    });
    this.log("info", `Manual answer sent: choice ${index + 1}`);
    return { sent: true };
  }

  onMainQuestionEnd(content) {
    this.clearAnswerTimer("main");
    this.pendingMain = null;
    this.captureQuizIdentity(content);
    const rawCorrectChoices = Array.isArray(content?.correctChoices)
      ? content.correctChoices.map(Number).filter((index) => Number.isInteger(index))
      : [];
    const pendingQuestion = this.store.get().question;
    const pendingLive = this.liveSnapshot(pendingQuestion.blockIndex, pendingQuestion.questionIndex);
    const pendingQuiz = this.quizQuestionFor(pendingQuestion.questionIndex, pendingQuestion.blockIndex);
    const expectedCanonical = this.revealExpectedCanonical({
      blockIndex: pendingQuestion.blockIndex,
      questionIndex: pendingQuestion.questionIndex,
      live: pendingLive,
      quizQuestion: pendingQuiz,
      numberOfChoices: pendingQuestion.choices?.length || 0,
    });
    const correctChoices = this.decodeRevealSlots({
      session: this.mainSession,
      blockIndex: pendingQuestion.blockIndex,
      questionIndex: pendingQuestion.questionIndex,
      live: pendingLive,
      quizQuestion: pendingQuiz,
      rawSlots: rawCorrectChoices,
      expectedCanonical,
    });
    const answered = this.mainAnsweredBlock !== null;
    const isCorrect = Boolean(content?.isCorrect);
    const noAnswerReveal = content?.hasAnswer === false && content?.isCorrect === undefined;

    this.store.update((draft) => {
      draft.question.status = "revealed";
      draft.question.correct = correctChoices;
      draft.main.score = Number(content?.totalScore ?? draft.main.score) || 0;
      draft.main.rank = Number(content?.rank ?? draft.main.rank) || null;
      // REVEAL_ANSWER with hasAnswer:false means this player never answered (skipped/too slow):
      // leave the last correctness badge alone instead of stamping a wrong mark.
      if (!noAnswerReveal) draft.main.lastCorrect = isCorrect;
      if (answered) {
        if (isCorrect) {
          draft.main.correctCount += 1;
          draft.main.streak += 1;
          draft.stats.correct += 1;
        } else {
          draft.main.wrongCount += 1;
          draft.main.streak = 0;
          draft.stats.wrong += 1;
        }
        const total = draft.stats.correct + draft.stats.wrong;
        draft.stats.accuracy = total > 0 ? Math.round((draft.stats.correct / total) * 1000) / 10 : 0;
      }
    });
    this.reactionDirector.noteRank(Number(content?.rank) || 0);

    const revealedQuestion = this.store.get().question;
    const revealLive = this.liveSnapshot(revealedQuestion.blockIndex, revealedQuestion.questionIndex);
    const revealQuiz = this.quizQuestionFor(revealedQuestion.questionIndex, revealedQuestion.blockIndex);
    const revealType = resolveBlockType(revealLive?.type, content?.type, revealQuiz?.type);
    this.learnFromReveal({
      blockIndex: revealedQuestion.blockIndex,
      questionIndex: revealedQuestion.questionIndex,
      correctChoices,
      ordered: revealType === "jumble",
    });

    this.log(
      isCorrect ? "ok" : "warn",
      answered
        ? `Reveal · ${isCorrect ? "correct" : "wrong"} · score ${this.store.get().main.score}`
        : `Reveal · no answer sent · correct: ${correctChoices.map((i) => i + 1).join(", ") || "—"}`
    );
  }

  learnFromReveal({ blockIndex, questionIndex, correctChoices, ordered = false }) {
    // Every reveal is a free key observation — keep it even without swarm so a quiz whose
    // public key was not found (or was not fetched in time) is answerable on the next replay.
    if (!correctChoices?.length) return;
    if (blockIndex == null || this.learnedBlocks.has(blockIndex)) return;
    const result = this.keyMap.learn({ blockIndex, questionIndex, correctChoices, ordered });
    this.learnedBlocks.add(blockIndex);
    this.persistReplayBlock(blockIndex, {
      correct: (Array.isArray(correctChoices) ? correctChoices : []).filter(
        (value) => Number.isInteger(value) && value >= 0
      ),
      ordered: ordered === true,
      questionIndex: Number.isInteger(questionIndex) ? questionIndex : null,
      source: "reveal",
    });
    if (result.calibrated) {
      this.log("info", `Key calibrated · block offset now ${this.keyMap.offset}`);
    }
    if (result.changed) {
      this.store.update((draft) => {
        draft.question.correct = correctChoices;
        draft.oracle.source = draft.oracle.loaded ? draft.oracle.source : "swarm";
      });
    }
  }

  /**
   * Spawn a batch of bots.
   * `nameMode`: "random" (styled unique names from `nameStyle`), "custom" (`names[]` and/or
   * `namePrefix` + counter), or "auto" (legacy: prefix when given, otherwise random).
   */
  async spawnBots({
    count = 10,
    namePrefix = "",
    nameMode = "auto",
    nameStyle = null,
    names = null,
    joinDelayMs = null,
    accuracy = null,
    delayMinMs = null,
    delayMaxMs = null,
    mode = "key",
    autoAnswer = false,
    reactionSpam = false,
    flood = false,
  } = {}) {
    const { target, settings, modules } = this.store.get();
    if (!target.pin) {
      const error = new Error("Set a target PIN first");
      error.code = "NO_TARGET";
      throw error;
    }
    const style = ["ghost", "agent", "meme", "clean", "unicode"].includes(nameStyle)
      ? nameStyle
      : settings.nameStyle || "ghost";
    if (this.demoController) {
      return this.demoController.addBots(count, {
        nameMode,
        namePrefix,
        nameStyle: style,
        names,
        autoAnswer: Boolean(autoAnswer),
        reactionSpam: Boolean(reactionSpam),
        flood: Boolean(flood),
        start: this.demoController.bots.length,
      });
    }

    const maxBots = settings.maxBots || 100;
    const capacity = Math.max(0, maxBots - this.pool.size);
    const wanted = clamp(Number(count) || 0, 1, capacity || 1);
    if (capacity <= 0) {
      const error = new Error(`Bot cap reached (${maxBots})`);
      error.code = "BOT_CAP";
      throw error;
    }

    const chosenNames = buildBotNames({
      count: wanted,
      nameMode,
      namePrefix,
      names,
      nameStyle: style,
      start: this.pool.size,
    });

    const records = await this.pool.spawn({
      count: wanted,
      pin: target.pin,
      names: chosenNames.length ? chosenNames : null,
      joinDelayMs: joinDelayMs ?? settings.joinDelayMs,
      style,
    });

    for (const record of records) {
      // Auto-answer bots use the key path at 100% accuracy regardless of the random-flood
      // mode or the global accuracy setting: every question is answered correctly.
      record.mode = autoAnswer ? "key" : mode;
      record.accuracy = autoAnswer ? 100 : accuracy ?? settings.accuracy;
      record.autoAnswer = Boolean(autoAnswer);
      record.reactionSpam = Boolean(reactionSpam);
      record.reactionsSent = 0;
      record.lastReaction = null;
      record.lastReactionAt = null;
      record.delayMinMs = delayMinMs ?? settings.delayMinMs;
      record.delayMaxMs = delayMaxMs ?? settings.delayMaxMs;
      record.flood = Boolean(flood) || mode === "random";
      if (record.flood) this.floodIds.add(record.id);
      this.attachBot(record);
      if (record.reactionSpam) this.startReactionSpam(record);
    }

    if (modules.flooder && mode === "random") {
      this.store.set("modules.flooder", true);
    }
    this.syncBots();
    this.log(
      "ok",
      `Spawned ${records.length} bot${records.length === 1 ? "" : "s"} (${autoAnswer ? "auto-answer" : mode} mode${reactionSpam ? " · reaction spam" : ""})`
    );
    return this.store.get().bots;
  }

  attachBot(record) {
    const session = record.session;
    if (!session) return;

    session.on("lobby", () => this.updateBot(record.id, { status: "lobby" }));
    session.on("login", () => this.updateBot(record.id, { status: "lobby" }));
    session.on("questionReady", (content) => {
      const live = this.absorbLive(content);
      this.applyLivePreview(live);
      if (live && !this.quiz && scorableQuestionType(live.type)) {
        void this.discoverQuizForLive(live, { phase: "ready" });
      }
    });
    session.on("questionRaw", (content) => {
      this.absorbLive(content);
      this.maybeAnswerBotFromLive(record);
    });
    session.on("questionStart", (content) => this.onBotQuestion(record, content));
    session.on("questionEnd", (content) => this.onBotQuestionEnd(record, content));
    session.on("gameStart", (content) => {
      this.captureQuizIdentity(content);
      this.captureGameOptions(content);
      this.updateBot(record.id, { status: "live" });
    });
    session.on("gameApi", (info) => this.onMainGameApi(info));
    session.on("close", () => {
      this.updateBot(record.id, { status: "dead" });
    });
    session.on("error", (error) => {
      this.updateBot(record.id, { status: "dead" });
      this.log("warn", `Bot ${record.name}: ${error.message}`);
    });
  }

  onBotQuestion(record, content) {
    const { modules } = this.store.get();
    if (!modules.autoAnswer && !modules.flooder && !record.autoAnswer) return;
    if (!record.session?.connected) return;

    const absorbed = this.absorbLive(content);
    const explicitBlock = content?.gameBlockIndex ?? content?.blockIndex ?? absorbed?.blockIndex ?? null;
    const blockIndex = Number(
      explicitBlock ??
        content?.questionIndex ??
        this.lastReady?.gameBlockIndex ??
        this.lastReady?.questionIndex ??
        0
    );
    const questionIndex = Number(
      content?.questionIndex ?? absorbed?.questionIndex ?? this.lastReady?.questionIndex ?? blockIndex - this.keyMap.offset
    );
    const live = this.liveSnapshot(blockIndex, questionIndex);
    const mergedLive =
      live && absorbed && live !== absorbed ? mergeLiveQuestion(live, absorbed) : live ?? absorbed;
    const quizQuestion = this.quizQuestionFor(questionIndex, blockIndex);
    const blockType = resolveBlockType(mergedLive?.type, content?.type, quizQuestion?.type);
    const declaredChoices = Number(content?.numberOfChoices ?? mergedLive?.numberOfChoices ?? 4);
    const numberOfChoices = clamp((mergedLive?.choices?.length || 0) || declaredChoices || 4, 2, 8);
    const rawRemaining = Number(content?.timeRemaining);
    const rawAvailable = Number(content?.timeAvailable ?? mergedLive?.timeAvailable ?? 20000);
    const availableMs = Number.isFinite(rawAvailable) && rawAvailable > 0 ? rawAvailable : 20000;
    // `timeRemaining: 0` is a placeholder on some START_QUESTION packets (same as the main
    // path): fall back to the question's full time so the pending deadline isn't 1s.
    const timeRemaining = clamp(
      Number.isFinite(rawRemaining) && rawRemaining > 0 ? rawRemaining : availableMs,
      1000,
      120000
    );
    if (!isAnswerableBlockType(blockType)) {
      record.pendingBlock = null;
      return;
    }
    const key = this.resolveKey({ live: mergedLive, blockIndex, questionIndex, numberOfChoices });
    const payload = buildAnswerPayload({
      type: blockType,
      key,
      live: mergedLive,
      question: quizQuestion,
    });

    record.lastBlockIndex = blockIndex;
    record.lastQuestionIndex = questionIndex;
    record.pendingBlock = null;

    const waitingForKey =
      payload === null &&
      record.mode !== "split" &&
      record.mode !== "random" &&
      (modules.autoAnswer || record.autoAnswer) &&
      !modules.blindGuess;
    if (waitingForKey) {
      // `question` may land a beat after `question_start` with the real choices — keep the block open.
      record.pendingBlock = {
        blockIndex,
        questionIndex,
        numberOfChoices,
        blockType,
        deadline: Date.now() + timeRemaining,
      };
      // The live wire never carries correct flags before reveal, so a bot waiting on the key
      // starts the quiz lookup itself — a flood with no main session joined still finds its key.
      if (!this.quiz && mergedLive && scorableQuestionType(blockType)) {
        void this.discoverQuizForLive(mergedLive, { phase: "active" });
      }
      return;
    }

    this.answerBotForBlock(record, {
      blockIndex,
      questionIndex,
      numberOfChoices,
      timeRemaining,
      key,
      blockType,
      live: mergedLive,
      quizQuestion,
      payload,
    });
  }

  /**
   * A late `question` packet delivered the live key for a bot that was waiting on it.
   *
   * @param {object} record Bot record from the pool.
   */
  maybeAnswerBotFromLive(record) {
    const pending = record.pendingBlock;
    if (!pending || !record.session?.connected) return;
    const { modules } = this.store.get();
    if (!modules.autoAnswer && !modules.flooder && !record.autoAnswer) return;
    const live = this.liveSnapshot(pending.blockIndex, pending.questionIndex);
    const quizQuestion = this.quizQuestionFor(pending.questionIndex, pending.blockIndex);
    const blockType = resolveBlockType(live?.type, pending.blockType, quizQuestion?.type);
    if (!isAnswerableBlockType(blockType)) {
      record.pendingBlock = null;
      return;
    }
    const numberOfChoices = clamp(live?.choices?.length || pending.numberOfChoices || 4, 2, 8);
    const key = this.resolveKey({
      live,
      blockIndex: pending.blockIndex,
      questionIndex: pending.questionIndex,
      numberOfChoices,
    });
    const payload = buildAnswerPayload({ type: blockType, key, live, question: quizQuestion });
    if (
      payload === null &&
      key.correct.length === 0 &&
      record.mode !== "random" &&
      !modules.blindGuess
    ) {
      return;
    }
    record.pendingBlock = null;
    const timeRemaining = clamp(pending.deadline - Date.now(), 0, 120000);
    if (timeRemaining <= 250) return;
    this.answerBotForBlock(record, {
      blockIndex: pending.blockIndex,
      questionIndex: pending.questionIndex,
      numberOfChoices,
      timeRemaining,
      key,
      blockType,
      live,
      quizQuestion,
      payload,
    });
  }

  /**
   * Wake every bot still waiting on a key. Called when a key lands mid-block (quiz adopted,
   * replay hydrated, ghost feed learned) — `questionRaw` alone never carries correct flags.
   */
  maybeAnswerPendingBots() {
    for (const record of this.pool.bots) {
      if (!record?.pendingBlock) continue;
      this.maybeAnswerBotFromLive(record);
    }
  }

  answerBotForBlock(
    record,
    { blockIndex, questionIndex, numberOfChoices, timeRemaining, key, blockType = "", live = null, quizQuestion = null, payload = null }
  ) {
    const { modules } = this.store.get();
    const type = resolveBlockType(blockType, key?.type, live?.type, quizQuestion?.type);
    const hints = { type, key, live, question: quizQuestion };
    const knownPayload =
      payload ?? (key?.correct?.length > 0 || type === "slider" || type === "pin_it" || type === "drop_pin" || type === "open_ended"
        ? buildAnswerPayload(hints)
        : null);
    let chosen = null;
    if (record.mode === "split") {
      chosen =
        buildAnswerPayload({
          ...hints,
          choice: (record.index ?? 0) % numberOfChoices,
        }) ?? buildWrongAnswerPayload({ ...hints, numberOfChoices });
    } else if (record.mode === "random") {
      chosen = buildBlindGuessPayload({ ...hints, numberOfChoices, random: Math.random() });
    } else if (knownPayload) {
      const accuracy = clamp(Number(record.accuracy ?? 100), 0, 100);
      if (Math.random() * 100 <= accuracy) {
        chosen = knownPayload;
      } else {
        chosen = buildWrongAnswerPayload({ ...hints, numberOfChoices }) ?? knownPayload;
      }
    } else if (modules.blindGuess) {
      chosen = buildBlindGuessPayload({ ...hints, numberOfChoices, random: Math.random() });
    }
    if (!chosen) return;

    const isPlainQuiz = chosen.type === "quiz" && Number.isInteger(chosen.choice);
    const wireChosen = this.toDisplayPayload(record.session, blockIndex, chosen, {
      live,
      quizQuestion,
      count: numberOfChoices,
    });
    const answerArg = isPlainQuiz ? wireChosen.choice : wireChosen;

    const min = clamp(Number(record.delayMinMs ?? 0), 0, 10000);
    const max = Math.max(min, clamp(Number(record.delayMaxMs ?? min), 0, 15000));
    // Auto-answer flood bots answer on the fast path even when the humanizer is on, so a
    // correct answer also collects the maximum speed bonus.
    const delay = modules.humanizer && !record.autoAnswer
      ? Math.min(randomInt(min, max), Math.max(100, timeRemaining - 400))
      : randomInt(40, 160);

    record.lastBlockIndex = blockIndex;
    record.lastQuestionIndex = questionIndex;
    record.lastNumberChoices = numberOfChoices;
    const timerKey = `bot:${record.id}:${blockIndex}`;
    this.scheduleAnswer(timerKey, record.session, delay, () => {
      const started = Date.now();
      record.session
        .answer(answerArg, blockIndex)
        .then(() => {
          const latency = Date.now() - started;
          record.lastChoice = isPlainQuiz ? chosen.choice : null;
          record.latencyMs = latency;
          record.status = "live";
          this.store.update((draft) => {
            draft.stats.answersSent += 1;
            const n = draft.stats.answersSent;
            draft.stats.avgLatency = Math.round((draft.stats.avgLatency * (n - 1) + latency) / n);
          });
          this.syncBots();
        })
        .catch((error) => this.log("debug", `Bot ${record.name} answer failed: ${error.message}`));
    });
  }

  onBotQuestionEnd(record, content) {
    record.pendingBlock = null;
    const rawCorrectChoices = Array.isArray(content?.correctChoices)
      ? content.correctChoices.map(Number).filter((index) => Number.isInteger(index))
      : [];
    record.score = Number(content?.totalScore ?? record.score) || 0;
    record.rank = Number(content?.rank ?? record.rank) || null;
    this.reactionDirector.noteRank(Number(record.rank) || 0);
    if (!(content?.hasAnswer === false && content?.isCorrect === undefined)) {
      record.lastCorrect = Boolean(content?.isCorrect);
    }
    this.syncBots();
    const revealLive = this.liveSnapshot(record.lastBlockIndex, record.lastQuestionIndex);
    const revealQuiz = this.quizQuestionFor(record.lastQuestionIndex, record.lastBlockIndex);
    const revealType = resolveBlockType(revealLive?.type, content?.type, revealQuiz?.type);
    const expectedCanonical = this.revealExpectedCanonical({
      blockIndex: record.lastBlockIndex,
      questionIndex: record.lastQuestionIndex,
      live: revealLive,
      quizQuestion: revealQuiz,
      numberOfChoices: Number(record.lastNumberChoices) || 0,
    });
    const correctChoices = this.decodeRevealSlots({
      session: record.session,
      blockIndex: record.lastBlockIndex,
      questionIndex: record.lastQuestionIndex,
      live: revealLive,
      quizQuestion: revealQuiz,
      rawSlots: rawCorrectChoices,
      expectedCanonical,
    });
    this.learnFromReveal({
      blockIndex: record.lastBlockIndex,
      questionIndex: record.lastQuestionIndex,
      correctChoices,
      ordered: revealType === "jumble",
    });
  }

  updateBot(id, patch) {
    const record = this.pool.bots.find((bot) => bot.id === id);
    if (!record) return;
    Object.assign(record, patch);
    this.syncBots();
  }

  syncBots() {
    const bots = this.pool.bots.map((record) => ({
      id: record.id,
      name: record.name,
      status: record.status,
      score: record.score || 0,
      rank: record.rank || null,
      lastChoice: record.lastChoice ?? null,
      lastCorrect: record.lastCorrect ?? null,
      latencyMs: record.latencyMs || 0,
      joinedAt: record.joinedAt || null,
      flood: Boolean(record.flood),
      autoAnswer: Boolean(record.autoAnswer),
      reactionSpam: Boolean(record.reactionSpam),
      reactionsSent: Number(record.reactionsSent) || 0,
      lastReaction: record.lastReaction ?? null,
      lastReactionAt: record.lastReactionAt ?? null,
    }));
    const alive = bots.filter((bot) => bot.status !== "dead" && bot.status !== "stopped").length;
    this.store.patch({
      bots,
      stats: {
        ...this.store.get().stats,
        botsAlive: alive,
        botsTotal: bots.length,
      },
    });
    this.reactionDirector?.refresh();
  }

  async stopBots(ids = null) {
    if (this.demoController) return this.demoController.stopBots(ids);
    const before = this.pool.size;
    this.clearReactionTimers(ids);
    this.pool.stop(ids);
    if (ids) {
      for (const id of ids) this.floodIds.delete(id);
    } else {
      this.floodIds.clear();
      this.store.set("modules.flooder", false);
    }
    this.syncBots();
    this.log("info", `Stopped ${before - this.pool.size + (ids ? 0 : 0)} bot(s)`);
    return this.store.get().bots;
  }

  async startFlood({ count = 25, nameMode = "random", namePrefix = "", nameStyle = null, names = null, autoAnswer = false, reactionSpam = false } = {}) {
    this.store.set("modules.flooder", true);
    const naming = {
      count,
      mode: "random",
      nameMode,
      namePrefix,
      nameStyle,
      names,
      autoAnswer: Boolean(autoAnswer),
      reactionSpam: Boolean(reactionSpam),
      flood: true,
    };
    const label = `${autoAnswer ? " · auto-answer · perfect score" : ""}${reactionSpam ? " · reaction spam" : ""}`;
    if (this.demoController) {
      const before = this.store.get().bots.length;
      const bots = await this.spawnBots(naming);
      this.log("ok", `Flooder active · ${bots.length - before} demo agents${label}`);
      return bots;
    }
    const bots = await this.spawnBots(naming);
    for (const bot of bots) {
      if (bot.status !== "stopped") this.floodIds.add(bot.id);
    }
    this.log("ok", `Flooder active · ${bots.length} bots${label}`);
    return bots;
  }

  async stopFlood() {
    if (this.demoController) {
      this.store.set("modules.flooder", false);
      return this.demoController.stopFlood();
    }
    const ids = [...this.floodIds];
    this.floodIds.clear();
    this.clearReactionTimers(ids);
    if (ids.length) this.pool.stop(ids);
    this.store.set("modules.flooder", false);
    this.syncBots();
    this.log("info", `Flooder stopped · ${ids.length} bots removed`);
    return this.store.get().bots;
  }

  /** Scan a PIN range for live sessions. */
  async scanPins({ start, end, concurrency = 8 } = {}) {
    this.stopScan();
    const from = Number(start);
    const to = Number(end);
    const MAX_PIN = 99_999_999;
    const MAX_SCAN_RANGE = 100_000;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > MAX_PIN) {
      const error = new Error("Invalid PIN range");
      error.code = "INVALID_RANGE";
      throw error;
    }
    if (to - from + 1 > MAX_SCAN_RANGE) {
      const error = new Error(`PIN range must cover at most ${MAX_SCAN_RANGE} values — scan it in slices`);
      error.code = "INVALID_RANGE";
      throw error;
    }
    const controller = new AbortController();
    this.scanAbort = controller;
    this.store.patch({
      recon: { running: true, scanned: 0, found: [], startedAt: Date.now() },
    });
    this.log("info", `Recon started · ${from}–${to} · concurrency ${concurrency}`);

    try {
      const result = await scanPins({
        start: from,
        end: to,
        concurrency: clamp(Number(concurrency) || 8, 1, 32),
        signal: controller.signal,
        onFound: ({ pin, status }) => {
          const recon = this.store.get().recon;
          if (recon.found.length >= 200) return;
          const found = [...recon.found, { pin, status, at: Date.now() }];
          this.store.set("recon.found", found);
          this.log("ok", `Live PIN found: ${pin}`);
        },
      });
      this.store.patch({
        recon: {
          ...this.store.get().recon,
          running: false,
          scanned: result.scanned,
          found: result.found.map((item) => ({ ...item, at: Date.now() })),
        },
      });
      this.log("info", `Recon complete · ${result.scanned} scanned · ${result.found.length} live`);
      return this.store.get().recon;
    } catch (error) {
      this.store.set("recon.running", false);
      this.log("err", `Recon failed: ${error.message}`);
      throw error;
    } finally {
      if (this.scanAbort === controller) this.scanAbort = null;
    }
  }

  stopScan() {
    if (this.scanAbort) {
      this.scanAbort.abort();
      this.scanAbort = null;
      this.store.set("recon.running", false);
      this.log("info", "Recon stopped");
    }
  }

  /** Write a session report to reports/ and return its path. */
  async writeReport() {
    const snapshot = this.store.get();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = path.resolve(process.cwd(), "reports");
    await mkdir(dir, { recursive: true });
    // The PIN is validated to digits upstream; sanitize anyway so a future caller can
    // never steer the report filename out of reports/ with separators or dot segments.
    const pinSegment = String(snapshot.target.pin || "demo").replace(/[^0-9A-Za-z_-]/g, "").slice(0, 24) || "demo";
    const file = path.join(dir, `session-${pinSegment}-${stamp}.json`);
    if (path.dirname(path.resolve(file)) !== dir) {
      throw new Error("report path escaped the reports directory");
    }
    const payload = {
      generatedAt: new Date().toISOString(),
      target: snapshot.target,
      main: snapshot.main,
      stats: snapshot.stats,
      settings: snapshot.settings,
      modules: snapshot.modules,
      bots: snapshot.bots,
      oracle: {
        loaded: snapshot.oracle.loaded,
        quizId: snapshot.oracle.quizId,
        title: snapshot.oracle.title,
        questionCount: snapshot.oracle.questionCount,
      },
      log: snapshot.log,
    };
    const body = JSON.stringify(payload, null, 2);
    await writeFile(file, body, "utf8");
    const hash = createHash("sha256").update(body).digest("hex");
    this.log("ok", `Report written: ${path.relative(process.cwd(), file)} · sha256 ${hash.slice(0, 12)}…`);
    return { path: file, sha256: hash };
  }

  async teardownSessions() {
    this.clearAnswerTimer("main");
    for (const key of [...this.answerTimers.keys()]) this.clearAnswerTimer(key);
    this.clearReactionTimers();
    this.reactionDirector.resetObservedRank();
    await this.closeMain();
    this.pool.stop();
    this.syncBots();
    this.lastReady = null;
    this.learnedBlocks.clear();
    this.livePending = null;
    this.liveByBlock.clear();
    this.liveByQuestion.clear();
    this.pendingMain = null;
    this.mainAnsweredBlock = null;
  }

  async closeMain() {
    this.stopGameAnswers();
    this.gameApiId = null;
    if (!this.mainSession) return;
    this.closingMain = true;
    try {
      this.mainSession.close();
    } catch {
      /* already closed */
    }
    this.mainSession = null;
    this.store.set("main.connected", false);
  }

  async reset() {
    this.stopDemo();
    this.stopScan();
    await this.teardownSessions();
    this.quiz = null;
    this.keyMap = new KeyMap(null);
    this.resetShuffleState();
    this.quizEpoch += 1;
    this.replayApplied.clear();
    this.replayLoading.clear();
    this.replayPending.clear();
    this.floodIds.clear();
    const settings = this.store.get().settings;
    this.store.update((draft) => {
      draft.target = { pin: null, quizId: null, quizTitle: null, questionCount: 0, status: "idle" };
      draft.main = {
        connected: false,
        name: "",
        playerId: null,
        score: 0,
        rank: null,
        streak: 0,
        lastChoice: null,
        lastCorrect: null,
        correctCount: 0,
        wrongCount: 0,
      };
      draft.question = {
        blockIndex: null,
        questionIndex: null,
        number: 0,
        total: 0,
        text: "",
        choices: [],
        correct: [],
        startedAt: null,
        endsAt: null,
        timeAvailable: 0,
        status: "idle",
        source: "none",
      };
      draft.bots = [];
      draft.modules = {
        autoAnswer: true,
        flooder: false,
        swarm: true,
        humanizer: true,
        adaptiveKey: true,
        autoRejoin: true,
        blindGuess: false,
      };
      draft.oracle = {
        loaded: false,
        quizId: null,
        title: "",
        questionCount: 0,
        source: "none",
        questions: [],
      };
      draft.stats = {
        botsAlive: 0,
        botsTotal: 0,
        answersSent: 0,
        reactionsSent: 0,
        correct: 0,
        wrong: 0,
        accuracy: 0,
        avgLatency: 0,
        questionsSeen: 0,
      };
      draft.recon = { running: false, scanned: 0, found: [], startedAt: null };
      draft.reactions = initialReactionState();
      draft.settings = settings;
    });
    this.log("info", "Session reset");
    return this.store.get();
  }

  async startDemo() {
    if (this.demoController) return;
    this.demoController = await startDemoSimulation({
      store: this.store,
      engine: this,
      log: (level, message) => this.log(level, message),
    });
    this.log("ok", "Demo arena online · simulated game running");
  }

  stopDemo() {
    if (!this.demoController) return;
    this.demoController.stop();
    this.demoController = null;
    this.store.set("app.demo", false);
  }

  shutdown() {
    this.stopDemo();
    this.stopScan();
    this.stopGameAnswers();
    this.clearAnswerTimer("main");
    for (const key of [...this.answerTimers.keys()]) this.clearAnswerTimer(key);
    this.clearReactionTimers();
    this.closingMain = true;
    try {
      this.mainSession?.close();
    } catch {
      /* noop */
    }
    this.pool.stop();
  }
}

export { MODULE_KEYS };
