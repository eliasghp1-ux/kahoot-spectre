// KahootSession — one Kahoot player's lifecycle: reserve, solve, CometD login, packet dispatch, answers.
// Implements the "server/kahoot/session.js (agent 03)" contract in ARCHITECTURE.md.

import { EventEmitter } from "node:events";
import { reserveSession, solveChallenge } from "./challenge.js";
import { CometD } from "./cometd.js";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
const DEFAULT_RESERVE_BASE = "https://kahoot.it";
const DEFAULT_COMETD_BASE = "wss://play.kahoot.it/cometd";
const KAHOOT_HOST = "kahoot.it";
const CONTROLLER_CHANNEL = "/service/controller";
const PLAYER_CHANNEL = "/service/player";
const STATUS_CHANNEL = "/service/status";
const SERVICE_CHANNELS = Object.freeze([CONTROLLER_CHANNEL, PLAYER_CHANNEL, STATUS_CHANNEL]);
const SERVICE_CHANNEL_PREFIX = "/service/";
const DEFAULT_LOGIN_TIMEOUT_MS = 10_000;
const NAMERATOR_ACK_ID = 16;
const ANSWER_PACKET_ID = 45;
const REACTION_PACKET_ID = 47;
// ReactionType enum from the live controller v2 bundle (submitReaction → id 47,
// content {reactionType}). The bundle's `limitedReactions` set is the six
// ThumbsUp…Wow; Popper/Trophy/Flame/Victory are the full enum and accepted too.
const REACTION_TYPES = Object.freeze([
  "ThumbsUp",
  "Clap",
  "Heart",
  "Haha",
  "Wow",
  "Thinking",
  "Popper",
  "Trophy",
  "Flame",
  "Victory",
]);
const SCREEN_WIDTH = 1920;
const SCREEN_HEIGHT = 1080;
const PIN_PATTERN = /^\d{6,8}$/;
const MAX_NAME_VISIBLE_CHARS = 15;
const INVISIBLE_CHAR_PATTERN = /^[\p{Cf}\p{Cc}\u00AD\u180E\uFE00-\uFE0F\uFEFF]$/u;
const PACKET_EVENTS = Object.freeze({
  game_start: "gameStart",
  question_ready: "questionReady",
  question_start: "questionStart",
  question: "questionRaw",
  question_end: "questionEnd",
  game_over: "gameOver",
});
// Kahoot's current player protocol wraps every server event as
// `{ id: <numeric>, type: "message", content: "<json string>" }` on /service/player.
// Old test fixtures and legacy clients used string `type` names (PACKET_EVENTS above).
const PLAYER_MESSAGE_EVENTS = Object.freeze({
  1: "questionReady", // GET_READY
  2: "questionStart", // START_QUESTION
  3: "gameOver", // QUIZ_END (legacy clients)
  5: "gameReset", // PLAY_AGAIN
  7: "timeUp", // TIME_UP
  8: "questionEnd", // REVEAL_ANSWER
  9: "gameStart", // START_QUIZ
  10: "controllerReset", // RESET_CONTROLLER
  12: "feedback", // FEEDBACK
  13: "gameOver", // REVEAL_RANKING
  14: "usernameAccepted", // USERNAME_ACCEPTED
});
// Numeric `state` values carried by message id 17 (SEND_RECOVERY_DATA_TO_CONTROLLER).
const PLAYER_STATES = Object.freeze({
  PRE_QUIZ: 0,
  QUIZ_STARTED: 1,
  GET_READY: 2,
  QUESTION_STARTED: 3,
  QUESTION_ENDED: 4,
  SCOREBOARD: 5,
  QUIZ_ENDED: 6,
});

/**
 * Build an `Error` carrying a stable `code` so callers can branch on the failure kind.
 *
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function createError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Count user-visible code points, skipping zero-width, format, and control characters.
 *
 * @param {string} text
 * @returns {number}
 */
function countVisibleChars(text) {
  let visible = 0;
  for (const character of text) {
    if (!INVISIBLE_CHAR_PATTERN.test(character)) visible += 1;
  }
  return visible;
}

/**
 * Parse a packet's `content`: JSON strings decode to objects/values, anything else passes through.
 *
 * @param {unknown} content
 * @returns {unknown}
 */
function parseContent(content) {
  if (typeof content !== "string") return content;
  const trimmed = content.trim();
  if (trimmed === "") return content;
  try {
    return JSON.parse(trimmed);
  } catch {
    return content;
  }
}

/**
 * Normalize a CometD service `data` payload (object, JSON string, or nested lists) into packet objects.
 *
 * @param {unknown} data
 * @returns {object[]}
 */
function normalizePackets(data) {
  let value = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) {
    const packets = [];
    for (const entry of value) packets.push(...normalizePackets(entry));
    return packets;
  }
  return value !== null && typeof value === "object" ? [value] : [];
}

/**
 * Pull the raw status string out of a `status` packet (content string, content.status, or data.status).
 *
 * @param {object} packet
 * @returns {string|null}
 */
function extractStatus(packet) {
  const parsed = parseContent(packet.content);
  if (typeof parsed === "string" && parsed.trim() !== "") return parsed;
  if (parsed !== null && typeof parsed === "object" && typeof parsed.status === "string") return parsed.status;
  return typeof packet.status === "string" ? packet.status : null;
}

/**
 * Coerce a numeric message/state id; returns null for anything that is not a non-negative integer.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function normalizeNumericId(value) {
  let numeric;
  if (typeof value === "number") numeric = value;
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) numeric = Number(value.trim());
  else return null;
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : null;
}

/**
 * Coerce a constructor PIN argument (string or integer) into a trimmed string.
 *
 * @param {unknown} pin
 * @returns {string}
 */
function normalizePin(pin) {
  if (typeof pin === "number" && Number.isInteger(pin)) return String(pin);
  if (typeof pin === "string") return pin.trim();
  return "";
}

/**
 * @param {number} gameId
 * @param {string} name
 * @param {string} userAgent
 * @returns {object} login packet (no `id` field, JSON-string `content`)
 */
function buildLoginPacket(gameId, name, userAgent) {
  return {
    type: "login",
    gameid: gameId,
    name,
    host: KAHOOT_HOST,
    content: JSON.stringify({
      device: { userAgent, screen: { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } },
    }),
  };
}

/**
 * @param {number} gameId
 * @returns {object} id-16 namerator acknowledgement packet
 */
function buildNameratorAckPacket(gameId) {
  return {
    id: NAMERATOR_ACK_ID,
    type: "message",
    gameid: gameId,
    host: KAHOOT_HOST,
    content: JSON.stringify({ usingNamerator: false }),
  };
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate and narrow a per-type answer payload to the fields the Kahoot controller sends for
 * that block type. Returns the cleaned payload or null when invalid.
 *
 * Shapes verified from controller-main.js board callbacks:
 *   quiz/survey     { type, choice:<int> }
 *   jumble          { type:"jumble", choice:[<live choice index>, ...] }
 *   multi select    { type, choice:[<index>, ...] }
 *   slider          { type:"slider", choice:<number> }
 *   open_ended      { type:"open_ended", text:"<string>" }
 *   pin_it          { type:"pin_it", pin:{x,y}, choice:[x,y] }
 *   drop_pin        { type:"drop_pin", pin:{x,y} }
 *
 * @param {unknown} payload
 * @returns {{ type: string, choice?: number|number[], text?: string, pin?: { x: number, y: number } }|null}
 */
function validateAnswerPayload(payload) {
  if (!isPlainObject(payload)) return null;
  const type = typeof payload.type === "string" ? payload.type.trim().toLowerCase() : "";
  if (type === "") return null;

  if (type === "quiz" || type === "survey" || type === "true_false") {
    if (!Number.isInteger(payload.choice) || payload.choice < 0) return null;
    return { type: type === "true_false" ? "quiz" : type, choice: payload.choice };
  }

  if (type === "jumble" || type === "multiple_select_quiz" || type === "multiple_select_poll") {
    if (!Array.isArray(payload.choice) || payload.choice.length === 0) return null;
    if (!payload.choice.every((value) => Number.isInteger(value) && value >= 0)) return null;
    return { type, choice: payload.choice.slice() };
  }

  if (type === "slider") {
    if (typeof payload.choice !== "number" || !Number.isFinite(payload.choice)) return null;
    return { type, choice: payload.choice };
  }

  if (type === "open_ended") {
    if (typeof payload.text !== "string" || payload.text.trim() === "") return null;
    return { type, text: payload.text.slice(0, 500) };
  }

  if (type === "pin_it" || type === "drop_pin") {
    if (!isPlainObject(payload.pin)) return null;
    const { x, y } = payload.pin;
    if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) return null;
    if (type === "drop_pin") return { type, pin: { x, y } };
    const coords = Array.isArray(payload.choice) ? payload.choice : [x, y];
    if (coords.length !== 2 || typeof coords[0] !== "number" || !Number.isFinite(coords[0]) || typeof coords[1] !== "number" || !Number.isFinite(coords[1])) {
      return null;
    }
    return { type, pin: { x, y }, choice: [coords[0], coords[1]] };
  }

  return null;
}

/**
 * @param {number} gameId
 * @param {object} payload validated answer payload (type/choice/text/pin)
 * @param {number} blockIndex
 * @returns {object} id-45 answer packet
 */
function buildAnswerPacket(gameId, payload, blockIndex) {
  return {
    id: ANSWER_PACKET_ID,
    type: "message",
    gameid: gameId,
    host: KAHOOT_HOST,
    content: JSON.stringify({ ...payload, questionIndex: blockIndex }),
  };
}

/**
 * @param {number} gameId
 * @param {string} reactionType one of REACTION_TYPES
 * @returns {object} id-47 reaction packet
 */
function buildReactionPacket(gameId, reactionType) {
  return {
    id: REACTION_PACKET_ID,
    type: "message",
    gameid: gameId,
    host: KAHOOT_HOST,
    content: JSON.stringify({ reactionType }),
  };
}

/**
 * One Kahoot player session: reserves a session for a PIN, solves the challenge, logs in over
 * CometD, dispatches server packets as events, and publishes answer packets.
 *
 * Events (see ARCHITECTURE.md "server/kahoot/session.js"):
 * `lobby` (raw status), `login` (raw loginResponse), `gameStart`, `questionReady`,
 * `questionStart`, `questionRaw`, `questionEnd`, `gameOver` (parsed content), `close`, `error`.
 *
 * @extends EventEmitter
 */
export class KahootSession extends EventEmitter {
  #pin;
  #name;
  #gameId;
  #userAgent;
  #fetchImpl;
  #reserveBase;
  #cometdBase;
  #WebSocketImpl;
  #wsOptions;
  #cometdTimeoutMs;
  #logger;
  #loginTimeoutMs;

  #cometd = null;
  #cometdHandlers = null;
  #sessionId = null;
  #gameserver = null;
  #reserveAt = null;
  #loginResponse = null;
  #loginAckStarted = false;
  #loginEmitted = false;
  #loginPending = null;
  #loginTimedOutError = null;
  #joining = false;
  #joined = false;
  #closed = false;
  #closeEmitted = false;

  /**
   * @param {object} [options]
   * @param {string|number} [options.pin] Kahoot PIN, 6-8 digits
   * @param {string} [options.name] display name, trimmed, 1-15 visible characters
   * @param {string} [options.userAgent] UA used for reserve and the login packet
   * @param {typeof fetch} [options.fetchImpl] fetch implementation for reserveSession
   * @param {typeof WebSocket} [options.WebSocketImpl] WebSocket class passed to CometD
   * @param {object} [options.wsOptions] extra socket options passed through to CometD
   * @param {(level: string, message: string) => void} [options.log] logger sink; never console
   * @param {string} [options.reserveBase] reserve endpoint origin (default "https://kahoot.it")
   * @param {string} [options.cometdBase] CometD websocket base (default "wss://play.kahoot.it/cometd")
   * @param {number} [options.loginTimeoutMs] loginResponse wait window (default 10000)
   * @param {number} [options.cometdTimeoutMs] request timeout forwarded to CometD
   */
  constructor({
    pin,
    name,
    userAgent,
    fetchImpl,
    WebSocketImpl,
    wsOptions,
    log,
    reserveBase,
    cometdBase,
    loginTimeoutMs,
    cometdTimeoutMs,
  } = {}) {
    super();

    const pinText = normalizePin(pin);
    if (!PIN_PATTERN.test(pinText)) {
      throw createError("INVALID_PIN", "pin must be 6 to 8 digits");
    }
    if (typeof name !== "string") {
      throw createError("INVALID_NAME", "name must be a string");
    }
    const trimmedName = name.trim();
    const visibleChars = countVisibleChars(trimmedName);
    if (visibleChars < 1 || visibleChars > MAX_NAME_VISIBLE_CHARS) {
      throw createError("INVALID_NAME", "name must contain 1 to 15 visible characters");
    }

    this.#pin = pinText;
    this.#name = trimmedName;
    this.#gameId = Number.parseInt(pinText, 10);
    this.#userAgent =
      typeof userAgent === "string" && userAgent.trim() !== "" ? userAgent.trim() : DEFAULT_USER_AGENT;
    this.#fetchImpl = typeof fetchImpl === "function" ? fetchImpl : undefined;
    this.#WebSocketImpl = typeof WebSocketImpl === "function" ? WebSocketImpl : undefined;
    this.#wsOptions = wsOptions !== undefined && wsOptions !== null && typeof wsOptions === "object" ? wsOptions : undefined;
    this.#logger = typeof log === "function" ? log : null;
    this.#reserveBase =
      typeof reserveBase === "string" && reserveBase.trim() !== ""
        ? reserveBase.trim().replace(/\/+$/, "")
        : DEFAULT_RESERVE_BASE;
    this.#cometdBase =
      typeof cometdBase === "string" && cometdBase.trim() !== ""
        ? cometdBase.trim().replace(/\/+$/, "")
        : DEFAULT_COMETD_BASE;
    this.#loginTimeoutMs =
      typeof loginTimeoutMs === "number" && Number.isFinite(loginTimeoutMs) && loginTimeoutMs > 0
        ? loginTimeoutMs
        : DEFAULT_LOGIN_TIMEOUT_MS;
    this.#cometdTimeoutMs =
      typeof cometdTimeoutMs === "number" && Number.isFinite(cometdTimeoutMs) && cometdTimeoutMs > 0
        ? cometdTimeoutMs
        : undefined;
  }

  /** @returns {string} the PIN this session targets */
  get pin() {
    return this.#pin;
  }

  /** @returns {string} the trimmed display name */
  get name() {
    return this.#name;
  }

  /**
   * @returns {boolean} true while the underlying CometD transport is connected and the session is open
   */
  get connected() {
    if (this.#closed || this.#closeEmitted) return false;
    const cometd = this.#cometd;
    return Boolean(cometd && cometd.connected);
  }

  /** @returns {string|null} the solved session id, once reserved */
  get sessionId() {
    return this.#sessionId;
  }

  /** @returns {string|null} the gameserver host reported by reserve, if any */
  get gameserver() {
    return this.#gameserver;
  }

  /**
   * The exact `?t` timestamp this session sent when reserving. Kahoot seeds every
   * randomized answer map with `startTime + gameBlockIndex`, where startTime is this
   * value (possibly shifted by network/server delta — see engine's seed calibration).
   *
   * @returns {number|null} epoch milliseconds, or null before join/reserve
   */
  get reserveAt() {
    return this.#reserveAt;
  }

  /** @returns {object|null} the raw loginResponse packet, once received */
  get loginResponse() {
    return this.#loginResponse;
  }

  /**
   * Reserve a session, solve the challenge, connect CometD, subscribe to the three service
   * channels, and publish the login packet. Resolves once the loginResponse has been acknowledged
   * (id-16 namerator packet) and the `login` event has fired.
   *
   * @returns {Promise<{ sessionId: string, gameserver: string|null }>}
   * @throws {Error & { code: string }} codes: INVALID_*, RESERVE_*, CHALLENGE_INVALID, LOGIN_TIMEOUT, SESSION_CLOSED, ALREADY_JOINED
   */
  async join() {
    if (this.#closed || this.#closeEmitted) throw createError("SESSION_CLOSED", "Session is closed");
    if (this.#joining || this.#joined) throw createError("ALREADY_JOINED", "Session join has already been started");

    this.#joining = true;
    this.#loginTimedOutError = null;
    try {
      this.#log("debug", `reserving session for pin=${this.#pin}`);
      const reserved = await reserveSession(this.#pin, {
        fetchImpl: this.#fetchImpl,
        reserveBase: this.#reserveBase,
        userAgent: this.#userAgent,
      });
      this.#assertOpen();
      if (!reserved || typeof reserved.token !== "string" || typeof reserved.challenge !== "string") {
        throw createError("RESERVE_INVALID", "Reserve response is missing token or challenge");
      }

      const sessionId = await solveChallenge(reserved.token, reserved.challenge);
      this.#assertOpen();
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw createError("CHALLENGE_INVALID", "solveChallenge returned an empty session id");
      }
      const gameserver =
        typeof reserved.gameserver === "string" && reserved.gameserver.trim() !== "" ? reserved.gameserver : null;
      const reserveAt = Number.isFinite(reserved.reservedAt) ? reserved.reservedAt : null;
      this.#sessionId = sessionId;
      this.#gameserver = gameserver;
      this.#reserveAt = reserveAt;
      // This is the exact timestamp sent as `?t`; the player bundle uses the same value as
      // game.core.startTime, so it is the seed base for every per-session answer shuffle.
      this.#log("info", `reserved pin=${this.#pin} at ${reserveAt}`);

      const cometdOptions = {};
      if (this.#WebSocketImpl !== undefined) cometdOptions.WebSocketImpl = this.#WebSocketImpl;
      if (this.#wsOptions !== undefined) cometdOptions.wsOptions = this.#wsOptions;
      if (this.#cometdTimeoutMs !== undefined) cometdOptions.timeoutMs = this.#cometdTimeoutMs;
      const cometd = new CometD(`${this.#cometdBase}/${this.#pin}/${sessionId}`, cometdOptions);
      this.#cometd = cometd;
      this.#attachCometd(cometd);

      await cometd.connect();
      this.#assertOpen();
      for (const channel of SERVICE_CHANNELS) {
        await cometd.subscribe(channel);
        this.#assertOpen();
      }

      const loginPromise = this.#armLoginWaiter();
      loginPromise.catch(() => {});
      const publishPromise = cometd.publish(
        CONTROLLER_CHANNEL,
        buildLoginPacket(this.#gameId, this.#name, this.#userAgent),
      );
      publishPromise.catch(() => {});
      // Race the publish against the login waiter so a hung publish can never outlive LOGIN_TIMEOUT.
      await Promise.race([publishPromise, loginPromise]);
      await loginPromise;

      this.#joined = true;
      this.#log("info", `joined pin=${this.#pin} session=${sessionId}`);
      return { sessionId, gameserver, reserveAt };
    } catch (error) {
      if (this.#cometd) this.#finalizeClose("join failed");
      const surfaced = this.#loginTimedOutError ?? error;
      this.#log("warn", `join failed pin=${this.#pin}: ${surfaced?.message ?? surfaced}`);
      throw surfaced;
    } finally {
      this.#joining = false;
    }
  }

  /**
   * Publish the id-45 answer packet for one game block.
   *
   * Accepts either a legacy single-choice index (emits `{type:"quiz", choice, questionIndex}`)
   * or a per-type payload object built by `answers.js`.
   *
   * @param {number|object} choiceOrPayload 0-based answer index, or `{type, choice|text|pin}`
   * @param {number} blockIndex game block index from `question_start` (integer >= 0)
   * @returns {Promise<void>}
   * @throws {Error & { code: string }} INVALID_CHOICE, INVALID_BLOCK_INDEX, NOT_CONNECTED
   */
  async answer(choiceOrPayload, blockIndex) {
    let payload;
    if (typeof choiceOrPayload === "number") {
      if (!Number.isInteger(choiceOrPayload) || choiceOrPayload < 0) {
        throw createError("INVALID_CHOICE", "choice must be an integer >= 0");
      }
      payload = { type: "quiz", choice: choiceOrPayload };
    } else {
      payload = validateAnswerPayload(choiceOrPayload);
      if (!payload) {
        throw createError("INVALID_CHOICE", "answer payload must carry a valid type and choice/text/pin");
      }
    }
    if (!Number.isInteger(blockIndex) || blockIndex < 0) {
      throw createError("INVALID_BLOCK_INDEX", "blockIndex must be an integer >= 0");
    }
    const cometd = this.#cometd;
    if (this.#closed || this.#closeEmitted || !cometd || !cometd.connected) {
      throw createError("NOT_CONNECTED", "Cannot answer: session is not connected");
    }
    await cometd.publish(CONTROLLER_CHANNEL, buildAnswerPacket(this.#gameId, payload, blockIndex));
    const detail = typeof payload.choice === "object" ? JSON.stringify(payload.choice) : (payload.text ?? payload.choice ?? "");
    this.#log("debug", `answer sent type=${payload.type} choice=${detail} blockIndex=${blockIndex}`);
  }

  /**
   * Publish the id-47 reaction packet (`{ reactionType }`) on `/service/controller`.
   *
   * @param {string} reactionType one of REACTION_TYPES (e.g. "Heart", "Clap")
   * @returns {Promise<void>}
   * @throws {Error & { code: string }} INVALID_REACTION, NOT_CONNECTED
   */
  async react(reactionType) {
    const reaction = typeof reactionType === "string" ? reactionType.trim() : "";
    if (!REACTION_TYPES.includes(reaction)) {
      throw createError("INVALID_REACTION", `reactionType must be one of: ${REACTION_TYPES.join(", ")}`);
    }
    const cometd = this.#cometd;
    if (this.#closed || this.#closeEmitted || !cometd || !cometd.connected) {
      throw createError("NOT_CONNECTED", "Cannot react: session is not connected");
    }
    await cometd.publish(CONTROLLER_CHANNEL, buildReactionPacket(this.#gameId, reaction));
    this.#log("debug", `reaction sent reaction=${reaction}`);
  }

  /**
   * Close the session and its CometD transport. Idempotent; emits `close` exactly once.
   *
   * @returns {void}
   */
  close() {
    this.#finalizeClose("closed by caller");
  }

  /**
   * @param {string} level
   * @param {string} message
   * @returns {void}
   */
  #log(level, message) {
    if (!this.#logger) return;
    try {
      this.#logger(level, message);
    } catch {
      // A logging sink must never break the session.
    }
  }

  /**
   * @returns {void}
   * @throws {Error & { code: string }} SESSION_CLOSED when the session has been torn down
   */
  #assertOpen() {
    if (this.#closed || this.#closeEmitted) {
      throw createError("SESSION_CLOSED", "Session closed during join");
    }
  }

  /**
   * Report an internal/transport error via the `error` event when someone listens, else log it.
   *
   * @param {unknown} error
   * @returns {void}
   */
  #reportError(error) {
    const normalized = error instanceof Error ? error : new Error(String(error ?? "Unknown error"));
    this.#log("err", normalized.message);
    if (this.listenerCount("error") === 0) return;
    try {
      this.emit("error", normalized);
    } catch (listenerError) {
      this.#log("warn", `error listener failed: ${listenerError?.message ?? listenerError}`);
    }
  }

  /**
   * Wire CometD events to the session. Listeners are stored so teardown can detach them.
   *
   * @param {CometD} cometd
   * @returns {void}
   */
  #attachCometd(cometd) {
    const onMessage = (message) => this.#handleMessage(message);
    const onError = (error) => {
      if (this.#closed || this.#closeEmitted) return;
      this.#reportError(error);
    };
    const onClose = (info) => {
      const detail =
        info && typeof info === "object"
          ? [info.code !== undefined ? `code=${info.code}` : null, info.reason ? `reason=${info.reason}` : null]
              .filter(Boolean)
              .join(" ")
          : "";
      const reason = detail ? `CometD closed (${detail})` : "CometD closed";
      this.#log("debug", `pin=${this.#pin} ${reason}`);
      this.#finalizeClose(reason);
    };
    this.#cometdHandlers = { onMessage, onError, onClose };
    cometd.on("message", onMessage);
    cometd.on("error", onError);
    cometd.on("close", onClose);
  }

  /**
   * Arm the loginResponse waiter. Resolves with the join result; rejects with LOGIN_TIMEOUT
   * after #loginTimeoutMs or with SESSION_CLOSED if the session closes first.
   *
   * @returns {Promise<{ sessionId: string, gameserver: string|null }>}
   */
  #armLoginWaiter() {
    if (this.#loginEmitted) {
      return Promise.resolve({ sessionId: this.#sessionId, gameserver: this.#gameserver });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#loginPending === null) return;
        const timeoutError = createError(
          "LOGIN_TIMEOUT",
          `No loginResponse within ${this.#loginTimeoutMs}ms for pin ${this.#pin}`,
        );
        this.#loginTimedOutError = timeoutError;
        this.#rejectLoginPending(timeoutError);
        this.#log("warn", timeoutError.message);
        this.#finalizeClose("login timed out");
      }, this.#loginTimeoutMs);
      this.#loginPending = { resolve, reject, timer };
    });
  }

  /**
   * @returns {void}
   */
  #settleLoginPending() {
    const pending = this.#loginPending;
    if (!pending) return;
    this.#loginPending = null;
    clearTimeout(pending.timer);
    pending.resolve({ sessionId: this.#sessionId, gameserver: this.#gameserver });
  }

  /**
   * @param {Error} error
   * @returns {void}
   */
  #rejectLoginPending(error) {
    const pending = this.#loginPending;
    if (!pending) return;
    this.#loginPending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  /**
   * Tear the session down exactly once: clear timers, reject any pending login wait,
   * detach and close CometD, then emit `close`.
   *
   * @param {string} reason
   * @returns {void}
   */
  #finalizeClose(reason) {
    if (this.#closeEmitted) return;
    this.#closeEmitted = true;
    this.#closed = true;

    const cometd = this.#cometd;
    this.#cometd = null;
    this.#rejectLoginPending(createError("SESSION_CLOSED", reason));

    if (cometd) {
      const handlers = this.#cometdHandlers;
      this.#cometdHandlers = null;
      if (handlers && typeof cometd.off === "function") {
        try {
          cometd.off("message", handlers.onMessage);
          cometd.off("error", handlers.onError);
          cometd.off("close", handlers.onClose);
        } catch {
          // Detaching is best-effort; the transport is being discarded anyway.
        }
      }
      try {
        cometd.close();
      } catch (error) {
        this.#log("debug", `cometd close threw: ${error?.message ?? error}`);
      }
    }

    this.#log("debug", `pin=${this.#pin} session closed: ${reason}`);
    try {
      this.emit("close");
    } catch (error) {
      this.#log("warn", `close listener failed: ${error?.message ?? error}`);
    }
  }

  /**
   * Handle a CometD `message` event. Only `/service/*` channels are dispatched; malformed
   * payloads are ignored and handler errors never escape.
   *
   * @param {{ channel?: unknown, data?: unknown }} message
   * @returns {void}
   */
  #handleMessage(message) {
    if (this.#closed || this.#closeEmitted) return;
    try {
      if (message === null || typeof message !== "object") return;
      const { channel, data } = message;
      if (typeof channel !== "string" || !channel.startsWith(SERVICE_CHANNEL_PREFIX)) return;
      for (const packet of normalizePackets(data)) {
        if (this.#closed || this.#closeEmitted) break;
        this.#handlePacket(packet);
      }
    } catch (error) {
      this.#reportError(error);
    }
  }

  /**
   * Dispatch one server packet: controller/status frames by string `type`, player frames by
   * numeric message id (live wire) or legacy string `type` (fixtures/tests).
   *
   * @param {object} packet
   * @returns {void}
   */
  #handlePacket(packet) {
    if (packet === null || typeof packet !== "object" || Array.isArray(packet)) return;
    const type = packet.type;
    if (typeof type !== "string" || type === "") return;

    if (type === "loginResponse") {
      this.#handleLoginResponse(packet);
      return;
    }
    if (type === "status") {
      this.#handleStatus(packet);
      return;
    }
    if (type === "message") {
      const id = normalizeNumericId(packet.id);
      if (id === null) {
        this.#log("debug", "ignoring message packet without numeric id");
        return;
      }
      this.#handlePlayerMessage(id, packet);
      return;
    }
    if (!Object.hasOwn(PACKET_EVENTS, type)) {
      this.#log("debug", `ignoring packet type=${type}`);
      return;
    }
    this.emit(PACKET_EVENTS[type], parseContent(packet.content));
  }

  /**
   * Emit the session event for one live `/service/player` numeric message.
   *
   * @param {number} id Numeric player message id.
   * @param {object} packet Raw service packet.
   * @returns {void}
   */
  #handlePlayerMessage(id, packet) {
    const content = parseContent(packet.content);
    if (id === 17) {
      this.#handleRecovery(content);
      return;
    }
    const eventName = PLAYER_MESSAGE_EVENTS[id];
    if (typeof eventName !== "string") {
      this.#log("debug", `ignoring player message id=${id}`);
      return;
    }
    // The live client's reducer drops REVEAL_ANSWER when hasAnswer is falsy; mirror that so a
    // player who never answered doesn't get a fabricated reveal recorded.
    if (
      id === 8 &&
      content !== null &&
      typeof content === "object" &&
      !Array.isArray(content) &&
      content.hasAnswer === false
    ) {
      this.#log("debug", "ignoring REVEAL_ANSWER with hasAnswer=false");
      return;
    }
    this.emit(eventName, content);
  }

  /**
   * Fan a reconnect/recovery snapshot (id 17) out as the same events live packets would emit.
   *
   * @param {unknown} content Parsed recovery packet content.
   * @returns {void}
   */
  #handleRecovery(content) {
    if (content === null || typeof content !== "object" || Array.isArray(content)) return;
    const state = normalizeNumericId(content.state);
    const data =
      content.data !== null && typeof content.data === "object" && !Array.isArray(content.data)
        ? content.data
        : null;

    // Top-level `gameApiId` is present on every recovery snapshot (lobby through quiz-end) and
    // keys the public gameplay feed; the quiz-end state also carries `data.quizId`/`data.quizTitle`.
    if (typeof content.gameApiId === "string" && content.gameApiId.trim() !== "") {
      this.emit("gameApi", {
        gameApiId: content.gameApiId.trim(),
        state,
        quizId: typeof data?.quizId === "string" ? data.quizId : null,
        quizTitle: typeof data?.quizTitle === "string" ? data.quizTitle : null,
      });
    }

    switch (state) {
      case PLAYER_STATES.QUIZ_STARTED:
        if (data) this.emit("gameStart", data);
        return;
      case PLAYER_STATES.GET_READY: {
        const ready = data?.getReady ?? data;
        if (ready !== null && typeof ready === "object") this.emit("questionReady", ready);
        return;
      }
      case PLAYER_STATES.QUESTION_STARTED:
        if (data) this.emit("questionStart", data);
        return;
      case PLAYER_STATES.QUESTION_ENDED:
      case PLAYER_STATES.SCOREBOARD: {
        const reveal = data?.revealAnswer;
        if (reveal !== null && typeof reveal === "object" && !Array.isArray(reveal) && reveal.hasAnswer !== false) {
          this.emit("questionEnd", reveal);
        }
        return;
      }
      case PLAYER_STATES.QUIZ_ENDED:
        if (data) this.emit("gameOver", data);
        return;
      default:
        this.#log("debug", `ignoring recovery state=${content.state}`);
    }
  }

  /**
   * Emit `lobby` with the raw status value whenever a `status` packet reports ACTIVE.
   *
   * @param {object} packet
   * @returns {void}
   */
  #handleStatus(packet) {
    const rawStatus = extractStatus(packet);
    if (rawStatus === null) return;
    if (rawStatus.trim().toUpperCase() !== "ACTIVE") {
      this.#log("debug", `status=${rawStatus.trim()}`);
      return;
    }
    this.emit("lobby", rawStatus);
  }

  /**
   * Store the raw loginResponse and start the one-time ack + login sequence.
   *
   * @param {object} packet
   * @returns {void}
   */
  #handleLoginResponse(packet) {
    this.#loginResponse = packet;
    const rejection = typeof packet?.error === "string" ? packet.error.trim() : "";
    if (rejection !== "") {
      // The server answered the login with an error (NONEXISTING_SESSION after a host ended
      // the game early, full lobby, kicked…). That is a failed join, not a joined player.
      const detail = typeof packet?.description === "string" && packet.description.trim() !== "" ? ` (${packet.description.trim()})` : "";
      this.#log("warn", `login rejected pin=${this.#pin}: ${rejection}${detail}`);
      this.#finalizeClose(`login rejected: ${rejection}`);
      return;
    }
    if (this.#loginAckStarted) {
      this.#log("debug", "duplicate loginResponse ignored");
      return;
    }
    this.#loginAckStarted = true;
    void this.#completeLogin(packet);
  }

  /**
   * Publish the id-16 namerator acknowledgement once, then emit `login` and release join().
   *
   * @param {object} packet raw loginResponse
   * @returns {Promise<void>}
   */
  async #completeLogin(packet) {
    const cometd = this.#cometd;
    if (cometd && !this.#closed && !this.#closeEmitted) {
      try {
        await cometd.publish(CONTROLLER_CHANNEL, buildNameratorAckPacket(this.#gameId));
      } catch (error) {
        if (!this.#closed && !this.#closeEmitted) {
          this.#log("warn", `namerator ack publish failed: ${error?.message ?? error}`);
        }
      }
    }
    if (this.#closed || this.#closeEmitted) return;
    if (!this.#loginEmitted) {
      this.#loginEmitted = true;
      try {
        this.emit("login", packet);
      } catch (error) {
        this.#reportError(error);
      }
    }
    this.#settleLoginPending();
  }
}

export { REACTION_PACKET_ID, REACTION_TYPES, buildReactionPacket };
