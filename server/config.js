// SPECTRE configuration — defaults, env overrides, clamping, atomic persistence, deep merge.
// Implements the server/config.js contract in ARCHITECTURE.md (agent 10).

import fs from "node:fs";
import path from "node:path";

/** Name of the JSON config file resolved relative to `dir`. */
export const CONFIG_FILE = "config.json";

/** Valid values for `settings.nameStyle` (mirrors server/kahoot/names.js STYLES). */
export const NAME_STYLES = Object.freeze(["ghost", "agent", "meme", "clean", "unicode"]);

/**
 * Built-in configuration. Frozen at both levels so consumers can never mutate
 * the shared baseline; loadConfig/mergeConfig always hand back fresh copies.
 * @type {Readonly<{port:number, host:string, userAgent:string, settings:Readonly<{delayMinMs:number, delayMaxMs:number, accuracy:number, joinDelayMs:number, nameStyle:string, maxBots:number}>}>}
 */
export const DEFAULT_CONFIG = Object.freeze({
  port: 4242,
  host: "127.0.0.1",
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  settings: Object.freeze({
    delayMinMs: 350,
    delayMaxMs: 1200,
    accuracy: 100,
    joinDelayMs: 120,
    nameStyle: "ghost",
    maxBots: 100,
  }),
});

const TOP_LEVEL_KEYS = Object.freeze(["port", "host", "userAgent", "settings"]);
const SETTINGS_KEYS = Object.freeze([
  "delayMinMs",
  "delayMaxMs",
  "accuracy",
  "joinDelayMs",
  "nameStyle",
  "maxBots",
]);

const PORT_MIN = 1;
const PORT_MAX = 65535;

const NUMERIC_RULES = Object.freeze({
  delayMinMs: Object.freeze({ min: 0, max: 10000, integer: true }),
  delayMaxMs: Object.freeze({ min: 0, max: 15000, integer: true }),
  accuracy: Object.freeze({ min: 0, max: 100, integer: false }),
  joinDelayMs: Object.freeze({ min: 0, max: 5000, integer: true }),
  maxBots: Object.freeze({ min: 1, max: 500, integer: true }),
});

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
 * Deep-copy JSON-like values: arrays and plain objects are rebuilt, primitives pass through.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneValue(value) {
  if (Array.isArray(value)) return /** @type {T} */ (value.map(cloneValue));
  if (isPlainObject(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) copy[key] = cloneValue(item);
    return /** @type {T} */ (copy);
  }
  return value;
}

/**
 * Deep-merge two config-shaped values. Plain objects merge key by key; arrays and
 * primitives in `patch` replace whatever `base` held. Neither input is mutated
 * and the result shares no references with either input.
 * @param {unknown} base
 * @param {unknown} patch
 * @returns {any}
 */
export function mergeConfig(base, patch) {
  if (patch === undefined) return cloneValue(base);
  if (isPlainObject(base) && isPlainObject(patch)) {
    const merged = {};
    for (const [key, value] of Object.entries(base)) merged[key] = cloneValue(value);
    for (const [key, value] of Object.entries(patch)) {
      const current = merged[key];
      if (isPlainObject(value)) {
        merged[key] = mergeConfig(isPlainObject(current) ? current : {}, value);
      } else {
        merged[key] = cloneValue(value);
      }
    }
    return merged;
  }
  return cloneValue(patch);
}

/**
 * Validate/clamp one numeric field and push a warning for anything adjusted.
 * @param {unknown} raw
 * @param {{min:number, max:number, integer:boolean}} rule
 * @param {string} field
 * @param {number} fallback
 * @param {string[]} warnings
 * @returns {number}
 */
function sanitizeNumber(raw, rule, field, fallback, warnings) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warnings.push(`settings.${field} must be a finite number; using ${fallback}`);
    return fallback;
  }
  let value = rule.integer ? Math.round(raw) : raw;
  if (value < rule.min) {
    warnings.push(`settings.${field}=${raw} is below ${rule.min}; clamped to ${rule.min}`);
    value = rule.min;
  }
  if (value > rule.max) {
    warnings.push(`settings.${field}=${raw} is above ${rule.max}; clamped to ${rule.max}`);
    value = rule.max;
  }
  return value;
}

/**
 * Apply candidate settings over `target.settings` in place, clamping every range
 * and recording each adjustment in `warnings`.
 * @param {{settings: Record<string, any>}} target
 * @param {Record<string, unknown>} candidate
 * @param {string[]} warnings
 */
function applySettings(target, candidate, warnings) {
  const next = { ...target.settings };

  if (hasOwn(candidate, "delayMinMs")) {
    next.delayMinMs = sanitizeNumber(
      candidate.delayMinMs,
      NUMERIC_RULES.delayMinMs,
      "delayMinMs",
      next.delayMinMs,
      warnings,
    );
  }
  if (hasOwn(candidate, "delayMaxMs")) {
    next.delayMaxMs = sanitizeNumber(
      candidate.delayMaxMs,
      NUMERIC_RULES.delayMaxMs,
      "delayMaxMs",
      next.delayMaxMs,
      warnings,
    );
  }
  if (next.delayMaxMs < next.delayMinMs) {
    warnings.push(
      `settings.delayMaxMs=${next.delayMaxMs} is below delayMinMs=${next.delayMinMs}; raised to ${next.delayMinMs}`,
    );
    next.delayMaxMs = next.delayMinMs;
  }

  for (const field of ["accuracy", "joinDelayMs", "maxBots"]) {
    if (!hasOwn(candidate, field)) continue;
    next[field] = sanitizeNumber(candidate[field], NUMERIC_RULES[field], field, next[field], warnings);
  }

  if (hasOwn(candidate, "nameStyle")) {
    const style = candidate.nameStyle;
    if (typeof style === "string" && NAME_STYLES.includes(style)) {
      next.nameStyle = style;
    } else {
      warnings.push(
        `settings.nameStyle=${JSON.stringify(style)} is not one of ${NAME_STYLES.join(", ")}; using "${next.nameStyle}"`,
      );
    }
  }

  target.settings = next;
}

/**
 * Validate a JSON-sourced port candidate; returns the port or null when invalid.
 * @param {unknown} raw
 * @returns {number|null}
 */
function parsePortNumber(raw) {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null;
  if (raw < PORT_MIN || raw > PORT_MAX) return null;
  return raw;
}

/**
 * Apply a candidate (parsed config.json or a config passed to saveConfig) over
 * `target`, reading only known keys. Invalid values leave the target value in
 * place and push a warning.
 * @param {{port:number, host:string, userAgent:string, settings:Record<string, any>}} target
 * @param {Record<string, unknown>} candidate
 * @param {string[]} warnings
 */
function applyCandidate(target, candidate, warnings) {
  if (hasOwn(candidate, "port")) {
    const port = parsePortNumber(candidate.port);
    if (port === null) {
      warnings.push(
        `port=${JSON.stringify(candidate.port)} is not an integer between ${PORT_MIN} and ${PORT_MAX}; using ${target.port}`,
      );
    } else {
      target.port = port;
    }
  }

  if (hasOwn(candidate, "host")) {
    const host = typeof candidate.host === "string" ? candidate.host.trim() : "";
    if (host.length === 0) {
      warnings.push(`host must be a non-empty string; using "${target.host}"`);
    } else {
      target.host = host;
    }
  }

  if (hasOwn(candidate, "userAgent")) {
    const agent = typeof candidate.userAgent === "string" ? candidate.userAgent.trim() : "";
    if (agent.length === 0) {
      warnings.push("userAgent must be a non-empty string; using the default Chrome UA");
    } else {
      target.userAgent = agent;
    }
  }

  if (hasOwn(candidate, "settings")) {
    if (isPlainObject(candidate.settings)) {
      applySettings(target, candidate.settings, warnings);
    } else {
      warnings.push("settings must be an object; using default settings");
    }
  }
}

/**
 * Apply SPECTRE_PORT / SPECTRE_HOST environment overrides over `target`.
 * @param {{port:number, host:string}} target
 * @param {Record<string, string|undefined>} env
 * @param {string[]} warnings
 */
function applyEnvironment(target, env, warnings) {
  if (!env || typeof env !== "object") return;

  const rawPort = env.SPECTRE_PORT;
  let portFromSpectreEnv = false;
  if (rawPort !== undefined && rawPort !== null) {
    const text = String(rawPort).trim();
    if (text.length > 0) {
      const parsed = /^\d+$/.test(text) ? Number(text) : Number.NaN;
      const port = parsePortNumber(parsed);
      if (port === null) {
        warnings.push(
          `SPECTRE_PORT=${JSON.stringify(rawPort)} is not a port between ${PORT_MIN} and ${PORT_MAX}; keeping ${target.port}`,
        );
      } else {
        target.port = port;
        portFromSpectreEnv = true;
      }
    }
  }

  // Hosting platforms (Render, Railway, Fly, Heroku-style) hand the port in PORT.
  // SPECTRE_PORT wins when both are set; a blank or unset PORT is ignored.
  if (!portFromSpectreEnv && env.PORT !== undefined && env.PORT !== null) {
    const text = String(env.PORT).trim();
    if (text.length > 0) {
      const parsed = /^\d+$/.test(text) ? Number(text) : Number.NaN;
      const port = parsePortNumber(parsed);
      if (port === null) {
        warnings.push(
          `PORT=${JSON.stringify(env.PORT)} is not a port between ${PORT_MIN} and ${PORT_MAX}; keeping ${target.port}`,
        );
      } else {
        target.port = port;
      }
    }
  }

  const rawHost = env.SPECTRE_HOST;
  if (rawHost !== undefined && rawHost !== null) {
    const text = String(rawHost).trim();
    if (text.length > 0) {
      target.host = text;
    } else {
      warnings.push(`SPECTRE_HOST is blank; keeping "${target.host}"`);
    }
  }
}

/**
 * Resolve the writable data directory (accounts, runtime state files): `SPECTRE_DATA`
 * when set — cloud hosts mount a persistent disk there, e.g. `/var/data` on Render —
 * otherwise `<root>/data`. Relative values resolve against the process working directory.
 * @param {string} root Project root directory.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function resolveDataDir(root, env = process.env) {
  const raw = env && typeof env === "object" ? env.SPECTRE_DATA : undefined;
  const text = typeof raw === "string" ? raw.trim() : "";
  return text.length > 0 ? path.resolve(text) : path.join(root, "data");
}

/**
 * Strip a leading UTF-8 byte-order mark, which JSON.parse rejects.
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Load configuration from `<dir>/config.json` merged over DEFAULT_CONFIG, then
 * apply SPECTRE_PORT / SPECTRE_HOST environment overrides and clamp every
 * setting into its valid range. Never throws: a missing file yields defaults;
 * malformed JSON, wrong types, and out-of-range values yield warnings instead.
 * @param {{dir?: string, env?: Record<string, string|undefined>}} [options]
 * @returns {{port:number, host:string, userAgent:string, settings:{delayMinMs:number, delayMaxMs:number, accuracy:number, joinDelayMs:number, nameStyle:string, maxBots:number}, warnings:string[]}}
 */
export function loadConfig({ dir = process.cwd(), env = process.env } = {}) {
  /** @type {string[]} */
  const warnings = [];
  const resolved = cloneValue({
    port: DEFAULT_CONFIG.port,
    host: DEFAULT_CONFIG.host,
    userAgent: DEFAULT_CONFIG.userAgent,
    settings: { ...DEFAULT_CONFIG.settings },
  });

  const configPath = path.join(dir, CONFIG_FILE);
  let rawText = null;
  try {
    rawText = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      warnings.push(`could not read ${CONFIG_FILE} (${error?.code ?? error?.message}); using defaults`);
    }
  }

  if (rawText !== null) {
    let parsed = null;
    let malformed = false;
    try {
      parsed = JSON.parse(stripBom(rawText));
    } catch (error) {
      malformed = true;
      warnings.push(`${CONFIG_FILE} contains malformed JSON (${error.message}); using defaults`);
    }
    if (!malformed) {
      if (isPlainObject(parsed)) {
        applyCandidate(resolved, parsed, warnings);
      } else {
        warnings.push(`${CONFIG_FILE} must contain a JSON object; using defaults`);
      }
    }
  }

  applyEnvironment(resolved, env, warnings);

  return {
    port: resolved.port,
    host: resolved.host,
    userAgent: resolved.userAgent,
    settings: { ...resolved.settings },
    warnings,
  };
}

/**
 * Persist configuration to `<dir>/config.json` atomically (unique staging file
 * written in the same directory, then renamed over the target). Only known keys
 * are written, values are normalized/clamped, `warnings` is never persisted, and
 * the output is pretty-printed with 2-space indentation. Throws on any write or
 * rename failure, removing the staging file first when it was created.
 * @param {object} config
 * @param {{dir?: string}} [options]
 * @returns {void}
 */
export function saveConfig(config, { dir = process.cwd() } = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError("saveConfig expects a plain config object");
  }

  const resolved = cloneValue({
    port: DEFAULT_CONFIG.port,
    host: DEFAULT_CONFIG.host,
    userAgent: DEFAULT_CONFIG.userAgent,
    settings: { ...DEFAULT_CONFIG.settings },
  });
  const discardedWarnings = [];
  applyCandidate(resolved, config, discardedWarnings);

  const payload = {};
  for (const key of TOP_LEVEL_KEYS) {
    payload[key] = key === "settings" ? {} : resolved[key];
  }
  for (const key of SETTINGS_KEYS) {
    payload.settings[key] = resolved.settings[key];
  }

  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const targetPath = path.join(dir, CONFIG_FILE);
  const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 0x100000000).toString(16)}`;
  const stagingPath = path.join(dir, `.${CONFIG_FILE}.${uniqueSuffix}.tmp`);

  let stagingCreated = false;
  try {
    fs.writeFileSync(stagingPath, serialized, { encoding: "utf8", flag: "wx" });
    stagingCreated = true;
    fs.renameSync(stagingPath, targetPath);
  } catch (error) {
    if (stagingCreated) {
      try {
        fs.unlinkSync(stagingPath);
      } catch {
        // Staging file already gone or unreachable; surface the original failure.
      }
    }
    throw error;
  }
}
