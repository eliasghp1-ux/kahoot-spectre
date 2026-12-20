// SPECTRE HTTP API router — the /api surface the dashboard, CLI, and tests speak to.
// Implements the server/routes.js contract and the HTTP API section of ARCHITECTURE.md (agent 11).

import { Router } from "express";

import { LICENSE_PLANS, LicenseStore } from "./licenses.js";

/**
 * Route table. Every entry is served as `/api<path>` and as `<path>`, so the router
 * answers correctly whether the app mounts it with `app.use(router)` or
 * `app.use("/api", router)`.
 *
 *   GET  /api/state            → { data: snapshot }
 *   GET  /api/health           → { version, uptimeSec, demo }
 *   POST /api/target           { pin, quizId? }                     → { target }
 *   POST /api/main/join        { name? }                            → { main }
 *   POST /api/main/answer      { choice }                           → { sent }
 *   POST /api/modules          { name, enabled }                    → { modules }
 *   POST /api/bots/spawn       { count, namePrefix?, nameMode?, nameStyle?, names?,
 *                                joinDelayMs?, accuracy?, delayMinMs?, delayMaxMs?,
 *                                mode?, autoAnswer?, reactionSpam? }      → { bots }
 *   POST /api/bots/stop        { ids? }                             → { stopped }
 *   POST /api/flood/start      { count, nameMode?, nameStyle?, namePrefix?, names?, autoAnswer?, reactionSpam? } → { bots }
 *   POST /api/flood/stop                                            → { stopped }
 *   POST /api/oracle/load      { quizId }                           → { oracle }
 *   POST /api/oracle/resolve   { pin }                              → { quizId, title }
 *   GET  /api/oracle/search?q=                                      → { results }
 *   POST /api/recon/scan       { start, end, concurrency? }         → { recon }
 *   POST /api/recon/stop                                            → { recon }
 *   POST /api/report                                                → { path }
 *   POST /api/settings         { settings }                         → { settings }
 *   POST /api/reset                                                 → { state }
 *   GET  /api/admin/licenses                                        → { licenses, stats, plans, access }
 *   POST /api/admin/licenses   { count?, plan?, days?, note? }      → { keys, records }
 *   POST /api/admin/licenses/revoke { id? | prefix? }               → { license }
 *   GET  /api/admin/orders                                          → { orders, stats, enabled }
 *   GET  /api/admin/pay-health                                      → { checks }
 *   GET  /api/announcements                                         → { announcements }
 *   GET  /api/admin/announcements                                   → { announcements, latest }
 *   POST /api/admin/announcements   { text, level? }                → { announcement }
 *   POST /api/admin/announcements/clear                             → { cleared }
 *   DELETE /api/admin/announcements/:id                             → { announcement }
 *   GET  /api/admin/users                                           → { users, stats }
 *   POST /api/admin/users/create    { username, password, displayName?, plan?, days?, role? } → { user }
 *   POST /api/admin/users/ban       { id, reason? }                 → { user, kicked }
 *   POST /api/admin/users/unban     { id }                          → { user }
 *   POST /api/admin/users/kick      { id }                          → { kicked }
 *   POST /api/admin/users/delete    { id }                          → { deleted, kicked }
 *   POST /api/admin/users/role      { id, role }                    → { user }
 *   POST /api/admin/users/password  { id, password }                → { user }
 *   POST /api/admin/users/license   { id, plan, days? }             → { user }
 *   POST /api/admin/users/revoke-license { id }                     → { user }
 */

/** Module keys accepted by `POST /api/modules` (mirrors `state.modules`). */
export const MODULE_KEYS = Object.freeze([
  "autoAnswer",
  "flooder",
  "swarm",
  "humanizer",
  "adaptiveKey",
  "autoRejoin",
  "blindGuess",
]);

/** Name styles accepted by `settings.nameStyle` (mirrors `server/kahoot/names.js` STYLES). */
const NAME_STYLES = Object.freeze(["ghost", "agent", "meme", "clean", "unicode"]);

/** Bot statuses that mean "still in the game" when counting how many were stopped. */
const ACTIVE_BOT_STATUSES = new Set(["joining", "lobby", "live"]);

/** PINs are 6 to 8 digits. */
const PIN_PATTERN = /^\d{6,8}$/;

/** Kahoot quiz ids are UUID-shaped; bare 32-char hex is accepted as well. */
const QUIZ_ID_PATTERNS = Object.freeze([
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{32}$/i,
]);

/** Fallback version when the snapshot carries none. */
const DEFAULT_VERSION = "1.2.0";

/**
 * Numeric setting ranges, mirroring `server/config.js` so the API never accepts a
 * value the config layer would immediately clamp back.
 */
const NUMERIC_SETTINGS = Object.freeze({
  delayMinMs: Object.freeze({ min: 0, max: 10000, integer: true }),
  delayMaxMs: Object.freeze({ min: 0, max: 15000, integer: true }),
  accuracy: Object.freeze({ min: 0, max: 100, integer: false }),
  joinDelayMs: Object.freeze({ min: 0, max: 5000, integer: true }),
  maxBots: Object.freeze({ min: 1, max: 500, integer: true }),
});

/** An invalid request body: carries the status the wrapper should answer with. */
class RequestError extends Error {
  /**
   * @param {number} status HTTP status to answer with (4xx/5xx).
   * @param {string} message Human-readable reason shown to the caller.
   */
  constructor(status, message) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}

/**
 * True when `value` is a plain object literal (not null, not an array, not a class instance).
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * True when `key` is an own property of `target`.
 * @param {object} target
 * @param {string} key
 * @returns {boolean}
 */
function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * Build the pair of paths a route answers on: the documented `/api/...` form and the
 * bare form used when the app mounts this router under `/api`.
 * @param {string} routePath Path starting with a slash, e.g. `"/state"`.
 * @returns {string[]}
 */
function apiPaths(routePath) {
  return [`/api${routePath}`, routePath];
}

/**
 * Read the JSON body installed by the app's `express.json()`; anything that is not a
 * plain object (missing body, array, scalar) reads as an empty object so field
 * validation produces the clear "field is required" message instead of a crash.
 * @param {import("express").Request} req
 * @returns {Record<string, unknown>}
 */
function readBody(req) {
  return isPlainObject(req.body) ? req.body : {};
}

/**
 * Send `{ ok: true, data }`.
 * @param {import("express").Response} res
 * @param {unknown} data Payload under the documented `data` key.
 * @param {number} [status] HTTP status, defaults to 200.
 * @returns {void}
 */
function respondOk(res, data, status = 200) {
  res.status(status).json({ ok: true, data });
}

/**
 * Send `{ ok: false, error }`.
 * @param {import("express").Response} res
 * @param {number} status HTTP status.
 * @param {string} error Human-readable message.
 * @returns {void}
 */
function respondError(res, status, error) {
  res.status(status).json({ ok: false, error });
}

/**
 * Map a thrown error to an HTTP status. RequestError wins; known engine/oracle codes
 * map to their natural status; an upstream `.status` in the 4xx/5xx range is passed
 * through; everything else is a 500.
 * @param {unknown} error
 * @returns {number}
 */
function statusForError(error) {
  if (error instanceof RequestError) return error.status;

  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "PIN_NOT_FOUND" || code === "QUIZ_NOT_FOUND" || code === "NOT_FOUND") return 404;
  if (
    code === "INVALID_INPUT" ||
    code === "INVALID_PIN" ||
    code === "INVALID_QUIZ_ID" ||
    code === "INVALID_NAME" ||
    code === "INVALID_CHOICE" ||
    code === "INVALID_RANGE"
  ) {
    return 400;
  }
  if (code === "NO_TARGET" || code === "NO_QUESTION" || code === "BOT_CAP") return 409;
  if (code === "RESERVE_FAILED" || code === "CHALLENGE_INVALID" || code === "UPSTREAM_ERROR" || code === "NETWORK_ERROR") {
    return 502;
  }

  const status = Number(error?.status ?? error?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
  return 500;
}

/**
 * Extract the caller-facing message from a thrown error.
 * @param {unknown} error
 * @returns {string}
 */
function messageForError(error) {
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  return message.length > 0 ? message : "internal error";
}

/**
 * Wrap a route handler so it may be sync or async: thrown errors and rejected
 * promises become `{ ok: false, error }` responses instead of crashing the process.
 * @param {(req: import("express").Request, res: import("express").Response) => unknown} handler
 * @returns {import("express").RequestHandler}
 */
function wrap(handler) {
  return function wrappedRoute(req, res, next) {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        if (res.headersSent) {
          next(error);
          return;
        }
        const status = statusForError(error);
        // Unexpected 5xx messages can carry host paths or stack detail — only deliberate
        // RequestError messages (and all 4xx diagnostics) are echoed to the caller.
        const message = status >= 500 && !(error instanceof RequestError) ? "internal error" : messageForError(error);
        respondError(res, status, message);
      });
  };
}

/**
 * Describe a numeric range for an error message.
 * @param {number} min
 * @param {number} max
 * @returns {string}
 */
function rangeHint(min, max) {
  return max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `between ${min} and ${max}`;
}

/**
 * Validate an integer within `[min, max]`, or throw a 400.
 * @param {unknown} value
 * @param {string} field Field name used in the error message.
 * @param {{min?: number, max?: number}} [bounds]
 * @returns {number}
 */
function requireInteger(value, field, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new RequestError(400, `${field} must be an integer`);
  }
  if (value < min || value > max) {
    throw new RequestError(400, `${field} must be ${rangeHint(min, max)}`);
  }
  return value;
}

/**
 * Validate a finite number within `[min, max]`, or throw a 400.
 * @param {unknown} value
 * @param {string} field
 * @param {{min: number, max: number}} bounds
 * @returns {number}
 */
function requireNumber(value, field, { min, max }) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RequestError(400, `${field} must be a finite number`);
  }
  if (value < min || value > max) {
    throw new RequestError(400, `${field} must be ${rangeHint(min, max)}`);
  }
  return value;
}

/**
 * Validate a boolean, or throw a 400.
 * @param {unknown} value
 * @param {string} field
 * @returns {boolean}
 */
function requireBoolean(value, field) {
  if (typeof value !== "boolean") {
    throw new RequestError(400, `${field} must be true or false`);
  }
  return value;
}

/**
 * Validate a non-empty trimmed string, or throw a 400.
 * @param {unknown} value
 * @param {string} field
 * @param {{min?: number, max?: number}} [bounds]
 * @returns {string}
 */
function requireString(value, field, { min = 1, max = 64 } = {}) {
  if (typeof value !== "string") {
    throw new RequestError(400, `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length < min) {
    throw new RequestError(400, `${field} must not be empty`);
  }
  if (text.length > max) {
    throw new RequestError(400, `${field} must be at most ${max} characters`);
  }
  return text;
}

/**
 * Normalize a PIN from a string or an integer to its digit string, or null when invalid.
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizePin(value) {
  const text = typeof value === "number" && Number.isInteger(value) ? String(value) : value;
  if (typeof text !== "string") return null;
  const pin = text.trim();
  return PIN_PATTERN.test(pin) ? pin : null;
}

/**
 * Validate a 6–8 digit PIN, or throw a 400.
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
function requirePin(value, field = "pin") {
  const pin = normalizePin(value);
  if (pin === null) {
    throw new RequestError(400, `${field} must be 6 to 8 digits`);
  }
  return pin;
}

/**
 * Validate a UUID-shaped quiz id, or throw a 400.
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
function requireQuizId(value, field = "quizId") {
  if (typeof value !== "string") {
    throw new RequestError(400, `${field} must be a quiz UUID`);
  }
  const quizId = value.trim();
  if (!QUIZ_ID_PATTERNS.some((pattern) => pattern.test(quizId))) {
    throw new RequestError(400, `${field} must be a quiz UUID like 0b19a583-2a4c-4b7e-9f1d-1c2d3e4f5a6b`);
  }
  return quizId;
}

/**
 * Validate a known module key, or throw a 400 listing the accepted keys.
 * @param {unknown} value
 * @returns {string}
 */
function requireModuleKey(value) {
  if (typeof value !== "string" || !MODULE_KEYS.includes(value)) {
    throw new RequestError(400, `name must be one of ${MODULE_KEYS.join(", ")}`);
  }
  return value;
}

/**
 * Validate an array of non-empty bot id strings, or throw a 400.
 * @param {unknown} value
 * @param {string} field
 * @returns {string[]}
 */
function requireStringArray(value, field) {
  if (!Array.isArray(value)) {
    throw new RequestError(400, `${field} must be an array of bot ids`);
  }
  if (value.length > 500) {
    throw new RequestError(400, `${field} must have at most 500 entries`);
  }
  return value.map((item, index) => requireString(item, `${field}[${index}]`, { min: 1, max: 64 }));
}

/**
 * Validate the optional bot-naming fields shared by `POST /api/bots/spawn` and
 * `POST /api/flood/start`, writing accepted values onto `options`:
 *   nameMode   "random" | "custom"
 *   nameStyle  one of NAME_STYLES (per-batch override of settings.nameStyle)
 *   namePrefix custom stem → `<prefix><n>` (trimmed, 1..24 chars; empty string ignored)
 *   names      explicit custom names, 1..24 chars each, at most 200 entries
 * @param {Record<string, unknown>} body
 * @param {Record<string, unknown>} options
 * @returns {Record<string, unknown>} the same options object, for chaining
 */
function readNamingOptions(body, options) {
  if (body.nameMode !== undefined && body.nameMode !== null) {
    if (body.nameMode !== "random" && body.nameMode !== "custom") {
      throw new RequestError(400, "nameMode must be random or custom");
    }
    options.nameMode = body.nameMode;
  }
  if (body.nameStyle !== undefined && body.nameStyle !== null) {
    if (typeof body.nameStyle !== "string" || !NAME_STYLES.includes(body.nameStyle)) {
      throw new RequestError(400, `nameStyle must be one of ${NAME_STYLES.join(", ")}`);
    }
    options.nameStyle = body.nameStyle;
  }
  if (body.namePrefix !== undefined && body.namePrefix !== null) {
    if (typeof body.namePrefix !== "string") {
      throw new RequestError(400, "namePrefix must be a string");
    }
    if (body.namePrefix.trim().length > 0) {
      options.namePrefix = requireString(body.namePrefix, "namePrefix", { min: 1, max: 24 });
    }
  }
  if (body.names !== undefined && body.names !== null) {
    if (!Array.isArray(body.names)) {
      throw new RequestError(400, "names must be an array of names");
    }
    if (body.names.length > 200) {
      throw new RequestError(400, "names must contain at most 200 entries");
    }
    const names = body.names.map((item, index) => requireString(item, `names[${index}]`, { min: 1, max: 24 }));
    if (names.length > 0) options.names = names;
  }
  return options;
}

/**
 * Merge a validated settings patch over the current settings. Only known keys are
 * merged (unknown keys in the patch are ignored, unknown keys already present are
 * preserved); every accepted value is range-checked, and the delay window is kept
 * consistent.
 * @param {Record<string, unknown>} current Settings currently in the store.
 * @param {Record<string, unknown>} patch Caller-supplied settings object.
 * @returns {Record<string, unknown>}
 */
function mergeSettings(current, patch) {
  const merged = { ...current };

  for (const [key, rule] of Object.entries(NUMERIC_SETTINGS)) {
    if (!hasOwn(patch, key)) continue;
    merged[key] = rule.integer
      ? requireInteger(patch[key], `settings.${key}`, { min: rule.min, max: rule.max })
      : requireNumber(patch[key], `settings.${key}`, { min: rule.min, max: rule.max });
  }

  if (hasOwn(patch, "nameStyle")) {
    const style = patch.nameStyle;
    if (typeof style !== "string" || !NAME_STYLES.includes(style)) {
      throw new RequestError(400, `settings.nameStyle must be one of ${NAME_STYLES.join(", ")}`);
    }
    merged.nameStyle = style;
  }

  if (
    typeof merged.delayMinMs === "number" &&
    typeof merged.delayMaxMs === "number" &&
    merged.delayMaxMs < merged.delayMinMs
  ) {
    throw new RequestError(400, "settings.delayMaxMs must be greater than or equal to settings.delayMinMs");
  }

  return merged;
}

/**
 * Prefer a named object from an engine return value, falling back to the store snapshot.
 * @param {unknown} result Value returned by the engine.
 * @param {string} key Documented data key (e.g. "oracle", "recon").
 * @param {() => unknown} fallback Snapshot reader used when the engine returned nothing usable.
 * @returns {unknown}
 */
function pickFromResult(result, key, fallback) {
  if (isPlainObject(result) && isPlainObject(result[key])) return result[key];
  return fallback();
}

/**
 * Prefer a bot list from an engine return value, falling back to the store snapshot.
 * @param {unknown} result Value returned by the engine.
 * @param {{get: () => any}} store State store.
 * @returns {unknown[]}
 */
function pickBots(result, store) {
  if (Array.isArray(result)) return result;
  if (isPlainObject(result) && Array.isArray(result.bots)) return result.bots;
  return store.get().bots;
}

/**
 * Prefer a target object from an engine return value, falling back to the snapshot.
 * @param {unknown} result Value returned by `engine.setTarget`.
 * @param {any} snapshot Current state snapshot.
 * @returns {any}
 */
function pickTarget(result, snapshot) {
  if (isPlainObject(result)) {
    if (isPlainObject(result.target)) return result.target;
    if (hasOwn(result, "pin")) return result;
  }
  return snapshot.target;
}

/**
 * Count how many bots actually left an active state across a stop operation. The
 * engine and the demo controller both return the post-stop bot list, so an array
 * result is the full roster — never a count — and the active-state diff below is
 * the authoritative number.
 * @param {unknown} result Engine return value (a number, a bot list, or `{ stopped }`).
 * @param {any[]} beforeBots Bot list captured before the call.
 * @param {any[]} afterBots Bot list read after the call.
 * @returns {number}
 */
function resolveStoppedCount(result, beforeBots, afterBots) {
  if (typeof result === "number" && Number.isFinite(result)) return result;
  if (isPlainObject(result) && typeof result.stopped === "number") return result.stopped;

  const stillActive = new Set(
    afterBots.filter((bot) => ACTIVE_BOT_STATUSES.has(bot?.status)).map((bot) => bot?.id),
  );
  return beforeBots.filter((bot) => ACTIVE_BOT_STATUSES.has(bot?.status) && !stillActive.has(bot?.id)).length;
}

/**
 * Build the SPECTRE HTTP API router. Every handler validates its body, answers
 * `{ ok: true, data }` on success and `{ ok: false, error }` with a 4xx/5xx status on
 * failure, and can never crash the process: sync throws and async rejections are both
 * caught and converted to responses.
 *
 * Unknown paths are deliberately not handled here — the app owns the `/api` 404.
 * `express.json()` is installed by the app, not by this router.
 * @param {{store: {get: Function, patch: Function, set: Function}, engine: Record<string, any>, config: Record<string, any>}} deps
 * @returns {import("express").Router}
 */
export function createRouter({ store, engine, config, licenses = null, auth = null, access = "closed", payments = null, announcements = null, adminHub = null } = {}) {
  if (!store || typeof store.get !== "function") {
    throw new TypeError("createRouter requires a store with get()");
  }
  if (!engine || typeof engine !== "object") {
    throw new TypeError("createRouter requires an engine object");
  }

  /** Settings to fall back on when the snapshot has none yet. */
  const configSettings = () => (isPlainObject(config?.settings) ? config.settings : {});

  const router = Router();

  router.get(
    apiPaths("/state"),
    wrap((_req, res) => {
      respondOk(res, store.get());
    }),
  );

  router.get(
    apiPaths("/health"),
    wrap((_req, res) => {
      const snapshot = store.get();
      const app = isPlainObject(snapshot?.app) ? snapshot.app : {};
      const health = {
        version: typeof app.version === "string" ? app.version : DEFAULT_VERSION,
        uptimeSec: Number.isFinite(app.uptimeSec) ? app.uptimeSec : 0,
        demo: app.demo === true,
      };
      // Flat fields are the documented health shape; `data` mirrors them for envelope readers.
      res.status(200).json({ ok: true, ...health, data: health });
    }),
  );

  router.post(
    apiPaths("/target"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const pin = requirePin(body.pin);
      const quizId =
        body.quizId === undefined || body.quizId === null || body.quizId === ""
          ? null
          : requireQuizId(body.quizId);

      const result = await engine.setTarget({ pin, quizId });
      respondOk(res, { target: pickTarget(result, store.get()) });
    }),
  );

  router.post(
    apiPaths("/main/join"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const options = {};
      if (body.name !== undefined && body.name !== null) {
        options.name = requireString(body.name, "name", { min: 1, max: 40 });
      }

      const result = await engine.joinMain(options);
      const main = isPlainObject(result) && isPlainObject(result.main) ? result.main : store.get().main;
      respondOk(res, { main });
    }),
  );

  router.post(
    apiPaths("/main/answer"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const choice = requireInteger(body.choice, "choice", { min: 0 });

      await engine.answerMain(choice);
      respondOk(res, { sent: true });
    }),
  );

  router.post(
    apiPaths("/modules"),
    wrap((req, res) => {
      const body = readBody(req);
      const name = requireModuleKey(body.name);
      const enabled = requireBoolean(body.enabled, "enabled");

      store.set(`modules.${name}`, enabled);
      respondOk(res, { modules: store.get().modules });
    }),
  );

  router.post(
    apiPaths("/bots/spawn"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const options = readNamingOptions(body, {
        count: requireInteger(body.count, "count", { min: 1, max: 200 }),
      });

      if (body.joinDelayMs !== undefined && body.joinDelayMs !== null) {
        options.joinDelayMs = requireInteger(body.joinDelayMs, "joinDelayMs", { min: 0, max: 60000 });
      }
      if (body.accuracy !== undefined && body.accuracy !== null) {
        options.accuracy = requireNumber(body.accuracy, "accuracy", { min: 0, max: 100 });
      }
      if (body.delayMinMs !== undefined && body.delayMinMs !== null) {
        options.delayMinMs = requireInteger(body.delayMinMs, "delayMinMs", { min: 0, max: 60000 });
      }
      if (body.delayMaxMs !== undefined && body.delayMaxMs !== null) {
        options.delayMaxMs = requireInteger(body.delayMaxMs, "delayMaxMs", { min: 0, max: 60000 });
      }
      if (
        options.delayMinMs !== undefined &&
        options.delayMaxMs !== undefined &&
        options.delayMaxMs < options.delayMinMs
      ) {
        throw new RequestError(400, "delayMaxMs must be greater than or equal to delayMinMs");
      }
      if (body.mode !== undefined && body.mode !== null) {
        const mode = requireString(body.mode, "mode", { min: 1, max: 32 });
        if (!["key", "split", "random"].includes(mode)) {
          throw new RequestError(400, "mode must be key, split or random");
        }
        options.mode = mode;
      }
      if (body.autoAnswer !== undefined && body.autoAnswer !== null) {
        options.autoAnswer = requireBoolean(body.autoAnswer, "autoAnswer");
      }
      if (body.reactionSpam !== undefined && body.reactionSpam !== null) {
        options.reactionSpam = requireBoolean(body.reactionSpam, "reactionSpam");
      }

      const result = await engine.spawnBots(options);
      respondOk(res, { bots: pickBots(result, store) });
    }),
  );

  router.post(
    apiPaths("/bots/stop"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const ids = body.ids === undefined || body.ids === null ? null : requireStringArray(body.ids, "ids");

      const before = store.get().bots;
      const result = await engine.stopBots(ids);
      respondOk(res, { stopped: resolveStoppedCount(result, before, store.get().bots) });
    }),
  );

  router.post(
    apiPaths("/flood/start"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const options = readNamingOptions(body, {
        count: requireInteger(body.count, "count", { min: 1, max: 200 }),
      });
      if (body.autoAnswer !== undefined && body.autoAnswer !== null) {
        options.autoAnswer = requireBoolean(body.autoAnswer, "autoAnswer");
      }
      if (body.reactionSpam !== undefined && body.reactionSpam !== null) {
        options.reactionSpam = requireBoolean(body.reactionSpam, "reactionSpam");
      }

      const result = await engine.startFlood(options);
      respondOk(res, { bots: pickBots(result, store) });
    }),
  );

  router.post(
    apiPaths("/flood/stop"),
    wrap(async (_req, res) => {
      const before = store.get().bots;
      const result = await engine.stopFlood();
      respondOk(res, { stopped: resolveStoppedCount(result, before, store.get().bots) });
    }),
  );

  router.post(
    apiPaths("/oracle/load"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const quizId = requireQuizId(body.quizId);

      const result = await engine.loadQuiz(quizId);
      respondOk(res, { oracle: pickFromResult(result, "oracle", () => store.get().oracle) });
    }),
  );

  router.post(
    apiPaths("/oracle/resolve"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const pin = requirePin(body.pin);

      let quizId = null;
      let title = "";

      // Prefer a dedicated resolver when the engine exposes one (no state change).
      if (typeof engine.resolvePin === "function") {
        const resolved = await engine.resolvePin(pin);
        if (isPlainObject(resolved)) {
          if (typeof resolved.quizId === "string") quizId = resolved.quizId;
          if (typeof resolved.title === "string") title = resolved.title;
        }
      }

      // Fall back to the documented targeting path, which resolves the PIN's quiz.
      if (quizId === null) {
        const result = await engine.setTarget({ pin, quizId: null });
        const target = pickTarget(result, store.get());
        if (target && typeof target.quizId === "string") quizId = target.quizId;
        if (title === "" && target && typeof target.quizTitle === "string") title = target.quizTitle;
      }

      if (quizId === null) {
        throw new RequestError(404, `no quiz found for PIN ${pin}`);
      }
      respondOk(res, { quizId, title });
    }),
  );

  router.get(
    apiPaths("/oracle/search"),
    wrap(async (req, res) => {
      const rawQuery = Array.isArray(req.query?.q) ? req.query.q[0] : req.query?.q;
      const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
      if (query.length === 0) {
        throw new RequestError(400, "q is required and must be a non-empty search string");
      }
      if (query.length > 120) {
        throw new RequestError(400, "q must be at most 120 characters");
      }

      const result = await engine.searchQuiz(query);
      const results = Array.isArray(result)
        ? result
        : isPlainObject(result) && Array.isArray(result.results)
          ? result.results
          : [];
      respondOk(res, { results });
    }),
  );

  router.post(
    apiPaths("/recon/scan"),
    wrap(async (req, res) => {
      const body = readBody(req);
      const MAX_PIN = 99_999_999;
      const MAX_SCAN_RANGE = 100_000;
      const start = requireInteger(body.start, "start", { min: 0, max: MAX_PIN });
      const end = requireInteger(body.end, "end", { min: 0, max: MAX_PIN });
      if (end < start) {
        throw new RequestError(400, "end must be greater than or equal to start");
      }
      if (end - start + 1 > MAX_SCAN_RANGE) {
        throw new RequestError(400, `range must cover at most ${MAX_SCAN_RANGE} PINs — scan it in slices`);
      }

      const options = { start, end };
      if (body.concurrency !== undefined && body.concurrency !== null) {
        options.concurrency = requireInteger(body.concurrency, "concurrency", { min: 1, max: 64 });
      }

      // Progress streams over the WebSocket; this resolves with the final recon state.
      const result = await engine.scanPins(options);
      respondOk(res, { recon: pickFromResult(result, "recon", () => store.get().recon) });
    }),
  );

  router.post(
    apiPaths("/recon/stop"),
    wrap(async (_req, res) => {
      await engine.stopScan();
      respondOk(res, { recon: store.get().recon });
    }),
  );

  router.post(
    apiPaths("/report"),
    wrap(async (req, res) => {
      requireOwner(req);
      if (typeof engine.writeReport !== "function") {
        throw new RequestError(501, "engine.writeReport is not available");
      }

      const result = await engine.writeReport();
      const reportPath =
        typeof result === "string" ? result : isPlainObject(result) && typeof result.path === "string" ? result.path : null;
      if (reportPath === null || reportPath.length === 0) {
        throw new RequestError(500, "engine.writeReport() did not return a file path");
      }
      // Never echo the host's absolute filesystem layout to a client.
      respondOk(res, { path: reportPath.split(/[\\/]/).pop() });
    }),
  );

  router.post(
    apiPaths("/settings"),
    wrap(async (req, res) => {
      const body = readBody(req);
      if (!isPlainObject(body.settings)) {
        throw new RequestError(400, "settings must be an object");
      }

      const snapshot = store.get();
      const current = isPlainObject(snapshot?.settings) ? snapshot.settings : configSettings();
      const merged = mergeSettings(current, body.settings);

      store.patch({ settings: merged });
      if (typeof engine.applySettings === "function") {
        await engine.applySettings(merged);
      }

      respondOk(res, { settings: store.get().settings });
    }),
  );

  router.post(
    apiPaths("/reset"),
    wrap(async (_req, res) => {
      if (typeof engine.reset !== "function") {
        throw new RequestError(501, "engine.reset is not available");
      }

      await engine.reset();
      respondOk(res, { state: store.get() });
    }),
  );

  /* ---------------------------------------------------------- owner: licenses */

  /** Owner-only guard. With auth disabled (no store) every local caller is trusted. */
  const requireOwner = (req) => {
    if (!auth) return;
    if (req.user?.role !== "owner") {
      throw new RequestError(403, "owner account required");
    }
  };

  const licensePlans = () =>
    Object.values(LICENSE_PLANS).map((plan) => ({ id: plan.id, label: plan.label, days: plan.days }));

  router.get(
    apiPaths("/admin/licenses"),
    wrap(async (req, res) => {
      requireOwner(req);
      if (!licenses) {
        respondOk(res, { licenses: [], stats: { total: 0, unused: 0, active: 0, expired: 0, revoked: 0 }, plans: licensePlans(), access });
        return;
      }
      respondOk(res, { licenses: licenses.list(), stats: licenses.stats(), plans: licensePlans(), access });
    }),
  );

  router.post(
    apiPaths("/admin/licenses"),
    wrap(async (req, res) => {
      requireOwner(req);
      if (!licenses) throw new RequestError(409, "license store is not enabled on this instance");
      const body = readBody(req);
      const count = body.count === undefined ? 1 : requireInteger(body.count, "count", { min: 1, max: 100 });
      const plan = body.plan === undefined ? "month" : requireString(body.plan, "plan", { min: 1, max: 24 });
      const days =
        body.days === undefined ? undefined : body.days === null ? null : requireInteger(body.days, "days", { min: 1, max: 3650 });
      const note = body.note === undefined ? "" : requireString(body.note, "note", { min: 0, max: 80 }).slice(0, 80);
      let minted;
      try {
        minted = await licenses.create({ count, plan, days, note });
      } catch (error) {
        throw new RequestError(error.status || 400, messageForError(error));
      }
      respondOk(res, { keys: minted.keys, records: minted.records });
    }),
  );

  router.post(
    apiPaths("/admin/licenses/revoke"),
    wrap(async (req, res) => {
      requireOwner(req);
      if (!licenses) throw new RequestError(409, "license store is not enabled on this instance");
      const body = readBody(req);
      const id = typeof body.id === "string" ? body.id : undefined;
      const prefix = typeof body.prefix === "string" ? body.prefix : undefined;
      if (!id && !prefix) throw new RequestError(400, "id or prefix is required");
      let revoked;
      try {
        revoked = await licenses.revoke({ id, prefix });
      } catch (error) {
        throw new RequestError(error.status || 400, messageForError(error));
      }
      // A redeemed key that gets revoked must also flip the account's entitlement snapshot.
      if (auth && revoked.redeemedBy) {
        const account = auth.findById(revoked.redeemedBy);
        if (account) {
          await auth.setLicense(revoked.redeemedBy, {
            ...(account.license || { plan: revoked.plan, days: revoked.days, expiresAt: revoked.expiresAt, keyPrefix: revoked.prefix }),
            revoked: true,
          });
        }
      }
      respondOk(res, { license: revoked });
    }),
  );

  /* ------------------------------------------------------------ owner: orders */

  router.get(
    apiPaths("/admin/orders"),
    wrap(async (req, res) => {
      requireOwner(req);
      if (!payments) {
        respondOk(res, { orders: [], stats: { total: 0, pending: 0, paid: 0, expired: 0 }, enabled: false });
        return;
      }
      respondOk(res, { orders: payments.list(), stats: payments.stats(), enabled: payments.enabled });
    }),
  );

  /** Owner diagnostics: can this host reach each chain backend and the rate source? */
  router.get(
    apiPaths("/admin/pay-health"),
    wrap(async (req, res) => {
      requireOwner(req);
      if (!payments) {
        respondOk(res, { checks: [] });
        return;
      }
      respondOk(res, { checks: await payments.probe() });
    }),
  );

  /* --------------------------------------------------- owner: broadcasts */

  const requireAnnouncements = () => {
    if (!announcements) throw new RequestError(409, "announcement store is not enabled on this instance");
    return announcements;
  };

  /** Latest announcements, readable by every signed-in operator (behind the /api auth gate). */
  router.get(
    apiPaths("/announcements"),
    wrap((_req, res) => {
      respondOk(res, { announcements: announcements ? announcements.list() : [] });
    }),
  );

  router.get(
    apiPaths("/admin/announcements"),
    wrap((req, res) => {
      requireOwner(req);
      const store_ = requireAnnouncements();
      respondOk(res, { announcements: store_.list(), latest: store_.latest() });
    }),
  );

  router.post(
    apiPaths("/admin/announcements"),
    wrap(async (req, res) => {
      requireOwner(req);
      const store_ = requireAnnouncements();
      const body = readBody(req);
      const item = await store_.publish({
        text: body.text,
        level: body.level,
        by: req.user?.username || "owner",
      });
      // Live sockets see it at once; history is what a reload or late login reads.
      if (typeof adminHub?.broadcastAnnouncement === "function") adminHub.broadcastAnnouncement(item);
      respondOk(res, { announcement: item }, 201);
    }),
  );

  router.post(
    apiPaths("/admin/announcements/clear"),
    wrap(async (req, res) => {
      requireOwner(req);
      const store_ = requireAnnouncements();
      const cleared = await store_.clear();
      respondOk(res, { cleared });
    }),
  );

  router.delete(
    apiPaths("/admin/announcements/:id"),
    wrap(async (req, res) => {
      requireOwner(req);
      const store_ = requireAnnouncements();
      const removed = await store_.remove(String(req.params.id || ""));
      respondOk(res, { announcement: removed });
    }),
  );

  /* ----------------------------------------------------- owner: accounts */

  const requireAccounts = () => {
    if (!auth) throw new RequestError(409, "account store is not enabled on this instance");
    return auth;
  };

  /** Ids with a live socket right now; empty when the router runs without a socket hub. */
  const onlineIds = () => {
    const ids = typeof adminHub?.onlineUserIds === "function" ? adminHub.onlineUserIds() : [];
    return new Set(Array.isArray(ids) ? ids : []);
  };

  const findAccount = (id) => {
    const account = auth.findById(id);
    if (!account) throw new RequestError(404, "account not found");
    return account;
  };

  router.get(
    apiPaths("/admin/users"),
    wrap((req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const online = onlineIds();
      const users = accounts.listUsers().map((user) => ({ ...user, online: online.has(user.id) }));
      const stats = {
        total: users.length,
        owners: users.filter((user) => user.role === "owner").length,
        banned: users.filter((user) => user.banned === true).length,
        online: users.filter((user) => user.online).length,
        activeLicenses: users.filter((user) => LicenseStore.entitlement(user).active).length,
      };
      respondOk(res, { users, stats });
    }),
  );

  /**
   * Owner-provisioned account: creates the login and attaches an active plan snapshot in
   * one step. No session is minted — the owner hands the credentials to the holder, who
   * signs in normally. `plan` defaults to lifetime (the account has access on creation);
   * `days` overrides the plan's default duration; `role` is operator unless owner is asked.
   */
  router.post(
    apiPaths("/admin/users/create"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const planId = body.plan === undefined || body.plan === null ? "lifetime" : requireString(body.plan, "plan", { min: 1, max: 24 });
      const plan = LICENSE_PLANS[planId];
      if (!plan) throw new RequestError(400, `plan must be one of ${Object.keys(LICENSE_PLANS).join(", ")}`);
      const days =
        plan.days === null
          ? null
          : body.days === undefined || body.days === null
            ? plan.days
            : requireInteger(body.days, "days", { min: 1, max: 3650 });
      const role = body.role === undefined || body.role === null ? "operator" : requireString(body.role, "role", { min: 1, max: 16 });
      if (role !== "owner" && role !== "operator") throw new RequestError(400, "role must be owner or operator");
      const expiresAt = days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString();
      let user;
      try {
        user = await accounts.adminCreate({
          username: body.username,
          password: body.password,
          displayName: body.displayName,
          role,
          license: { plan: plan.id, days, expiresAt, keyPrefix: "admin-create", revoked: false },
        });
      } catch (error) {
        throw new RequestError(error.status || 400, messageForError(error));
      }
      respondOk(res, { user }, 201);
    }),
  );

  router.post(
    apiPaths("/admin/users/ban"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      const target = findAccount(id);
      if (req.user?.id === id) throw new RequestError(400, "you cannot ban your own account");
      if (target.role === "owner") throw new RequestError(400, "demote the owner before banning");
      const reason = body.reason === undefined || body.reason === null ? "" : requireString(body.reason, "reason", { min: 0, max: 200 });
      const user = await accounts.ban(id, { reason, by: req.user?.username || "owner" });
      const kicked = typeof adminHub?.kickUser === "function" ? adminHub.kickUser(id, "banned by owner") : 0;
      respondOk(res, { user, kicked });
    }),
  );

  router.post(
    apiPaths("/admin/users/unban"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      findAccount(id);
      const user = await accounts.unban(id);
      respondOk(res, { user });
    }),
  );

  router.post(
    apiPaths("/admin/users/kick"),
    wrap((req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      findAccount(id);
      const kicked = typeof adminHub?.kickUser === "function" ? adminHub.kickUser(id, "kicked by owner") : 0;
      respondOk(res, { kicked });
    }),
  );

  router.post(
    apiPaths("/admin/users/role"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      const role = requireString(body.role, "role", { min: 1, max: 16 });
      findAccount(id);
      if (req.user?.id === id) throw new RequestError(400, "you cannot change your own role");
      const user = await accounts.setRole(id, role);
      respondOk(res, { user });
    }),
  );

  router.post(
    apiPaths("/admin/users/password"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      findAccount(id);
      if (req.user?.id === id) throw new RequestError(400, "use account settings to change your own password");
      const user = await accounts.adminSetPassword(id, body.password);
      const kicked = typeof adminHub?.kickUser === "function" ? adminHub.kickUser(id, "password reset by owner") : 0;
      respondOk(res, { user, kicked });
    }),
  );

  router.post(
    apiPaths("/admin/users/license"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      findAccount(id);
      const planId = requireString(body.plan, "plan", { min: 1, max: 24 });
      const plan = LICENSE_PLANS[planId];
      if (!plan) throw new RequestError(400, `plan must be one of ${Object.keys(LICENSE_PLANS).join(", ")}`);
      const days =
        plan.days === null
          ? null
          : body.days === undefined || body.days === null
            ? plan.days
            : requireInteger(body.days, "days", { min: 1, max: 3650 });
      const expiresAt = days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString();
      const user = await accounts.setLicense(id, { plan: plan.id, days, expiresAt, keyPrefix: "admin-grant", revoked: false });
      respondOk(res, { user });
    }),
  );

  router.post(
    apiPaths("/admin/users/revoke-license"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      const target = findAccount(id);
      if (!target.license) throw new RequestError(400, "that account has no license to revoke");
      const user = await accounts.setLicense(id, { ...target.license, revoked: true });
      const kicked = typeof adminHub?.kickUser === "function" ? adminHub.kickUser(id, "license revoked by owner") : 0;
      respondOk(res, { user, kicked });
    }),
  );

  router.post(
    apiPaths("/admin/users/delete"),
    wrap(async (req, res) => {
      requireOwner(req);
      const accounts = requireAccounts();
      const body = readBody(req);
      const id = requireString(body.id, "id", { min: 1, max: 64 });
      const target = findAccount(id);
      if (req.user?.id === id) throw new RequestError(400, "you cannot delete your own account");
      if (target.role === "owner") throw new RequestError(400, "demote the owner before deleting");
      const kicked = typeof adminHub?.kickUser === "function" ? adminHub.kickUser(id, "account removed by owner") : 0;
      const deleted = await accounts.removeUser(id);
      if (!deleted) throw new RequestError(404, "account not found");
      respondOk(res, { deleted: true, kicked });
    }),
  );

  return router;
}
