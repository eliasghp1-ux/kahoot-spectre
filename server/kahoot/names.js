// SPECTRE display-name generator — style-aware, deterministic under an injected RNG.
// Implements the `server/kahoot/names.js` contract in ARCHITECTURE.md (agent 05).

/**
 * Display-name styles supported by the generator.
 * `unicode` draws from the clean pools and threads zero-width joiners between letters.
 * @type {string[]}
 */
export const STYLES = ["ghost", "agent", "meme", "clean", "unicode"];

/** Kahoot hard limit on visible characters. @type {number} */
const HARD_MAX_VISIBLE = 15;

/** Bounded retries before `generateNames` falls back to digit suffixes. @type {number} */
const ATTEMPTS_PER_NAME = 40;

/** Bounded digit-suffix search per name before the space is treated as exhausted. @type {number} */
const SUFFIX_SEARCH_LIMIT = 4096;

/** Zero-width code points that never count toward the visible length. */
const ZERO_WIDTH_PATTERN = /[\u200B-\u200D\u2060\uFEFF]/g;

/** Zero-width characters used by the unicode style. */
const JOINER = "\u200D";
const NON_JOINER = "\u200C";

/** Probability that a given letter boundary in a unicode name receives an accent. */
const ACCENT_CHANCE = 0.35;

/** Substrings that must never appear in a generated name. */
const BLOCKED_TERMS = ["sex", "porn", "rape", "nazi", "hitler", "kkk", "penis", "vagina", "nude"];

/**
 * Word pools per style. Every pool is curated: no slurs, no sexual content.
 * @type {Record<string, { adjectives: string[], nouns: string[] }>}
 */
const POOLS = {
  ghost: {
    adjectives: [
      "silent", "hollow", "pale", "static", "spectral", "moonlit", "voiceless", "drifting",
      "ashen", "misty", "cold", "faint", "umbral", "dusky", "lingering", "quiet",
      "ghostly", "shrouded",
    ],
    nouns: [
      "wraith", "echo", "shade", "spectre", "phantom", "whisper", "revenant", "lantern",
      "veil", "frost", "murmur", "shadow", "drift", "ember", "hush", "wisp",
      "gloam", "pallor", "mist", "glimmer",
    ],
  },
  agent: {
    adjectives: [
      "covert", "black", "tactical", "encrypted", "rogue", "sharp", "iron", "night",
      "deniable", "stealthy", "wired", "precise", "dead", "hardened", "veiled", "quiet",
      "patient", "ruthless",
    ],
    nouns: [
      "operative", "cipher", "signal", "handler", "vector", "protocol", "asset", "courier",
      "relay", "beacon", "keycard", "dossier", "contact", "drop", "brush", "cutout",
      "legend", "tail", "safehouse", "marker",
    ],
  },
  meme: {
    adjectives: [
      "spicy", "cursed", "goated", "chunky", "feral", "sigma", "delulu", "sleepy",
      "unhinged", "blessed", "sus", "cracked", "sweaty", "turbo", "lowkey", "salty",
      "bricked", "zoomer",
    ],
    nouns: [
      "goblin", "potato", "toaster", "gremlin", "noodle", "raccoon", "pigeon", "fridge",
      "sock", "bean", "wizard", "cryptid", "possum", "doorknob", "meatball", "bagel",
      "goose", "cactus", "microwave", "lizard",
    ],
  },
  clean: {
    adjectives: [
      "bright", "calm", "swift", "clear", "northern", "silver", "quiet", "fresh",
      "open", "steady", "golden", "lucid", "tidy", "blue", "warm", "plain",
      "early", "neat",
    ],
    nouns: [
      "comet", "harbor", "meadow", "sparrow", "river", "summit", "cedar", "beacon",
      "orchid", "willow", "canyon", "atlas", "garden", "marble", "falcon", "delta",
      "prism", "quartz", "thistle", "lark",
    ],
  },
};

// The unicode style reuses the clean pools; accents are applied after truncation.
POOLS.unicode = POOLS.clean;

/**
 * Capitalize the first character of a word.
 * @param {string} word
 * @returns {string}
 */
function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Wrap an injected random source so it always yields a finite value in `[0, 1)`.
 * @param {(() => number) | undefined} random
 * @returns {() => number}
 */
function createRng(random) {
  const source = typeof random === "function" ? random : Math.random;
  return () => {
    const value = Number(source());
    if (!Number.isFinite(value)) return 0;
    if (value <= 0) return 0;
    if (value >= 1) return 0.999999999;
    return value;
  };
}

/**
 * Pick one element from a non-empty list using the injected RNG.
 * @template T
 * @param {T[]} list
 * @param {() => number} rng
 * @returns {T}
 */
function pick(list, rng) {
  const index = Math.floor(rng() * list.length);
  return list[index < 0 ? 0 : index >= list.length ? list.length - 1 : index];
}

/**
 * Strip zero-width characters so only visible glyphs remain.
 * @param {string} text
 * @returns {string}
 */
function stripZeroWidth(text) {
  return text.replace(ZERO_WIDTH_PATTERN, "");
}

/**
 * Clamp an arbitrary `maxLen` input to the contract range `[1, 15]`.
 * @param {unknown} maxLen
 * @returns {number}
 */
function clampMaxLen(maxLen) {
  const value = Math.floor(Number(maxLen));
  if (!Number.isFinite(value)) return HARD_MAX_VISIBLE;
  if (value < 1) return 1;
  if (value > HARD_MAX_VISIBLE) return HARD_MAX_VISIBLE;
  return value;
}

/**
 * Clamp an arbitrary `count` input to a non-negative integer.
 * @param {unknown} count
 * @returns {number}
 */
function normalizeCount(count) {
  const value = Math.floor(Number(count));
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

/**
 * Truncate to a visible-character budget, then strip edge whitespace and separators.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function truncateVisible(text, limit) {
  const visible = stripZeroWidth(String(text ?? "")).trim();
  if (!visible) return "";
  const glyphs = [...visible];
  const clipped = glyphs.length > limit ? glyphs.slice(0, limit).join("") : visible;
  return clipped.replace(/^[\s_-]+/, "").replace(/[\s_-]+$/, "");
}

/**
 * True when a candidate carries a blocked substring (case-insensitive).
 * @param {string} name
 * @returns {boolean}
 */
function hasBlockedTerm(name) {
  const lowered = stripZeroWidth(name).toLowerCase();
  return BLOCKED_TERMS.some((term) => lowered.includes(term));
}

/**
 * Thread zero-width joiners/non-joiners between letter pairs without changing visible length.
 * @param {string} text
 * @param {() => number} rng
 * @returns {string}
 */
function accentWithZeroWidth(text, rng) {
  const glyphs = [...text];
  let accented = "";
  for (let index = 0; index < glyphs.length; index += 1) {
    accented += glyphs[index];
    const current = glyphs[index];
    const next = glyphs[index + 1];
    if (!next) break;
    if (!/[A-Za-z]/.test(current) || !/[A-Za-z]/.test(next)) continue;
    if (rng() < ACCENT_CHANCE) accented += rng() < 0.5 ? JOINER : NON_JOINER;
  }
  return accented;
}

/**
 * Style-specific assembly of an adjective/noun pair into a raw candidate name.
 * @type {Record<string, (adjective: string, noun: string, rng: () => number) => string>}
 */
const FORMATTERS = {
  ghost: (adjective, noun, rng) => (
    rng() < 0.5 ? `${capitalize(adjective)}${capitalize(noun)}` : `${adjective}_${noun}`
  ),
  agent: (adjective, noun, rng) => (
    rng() < 0.5
      ? `${adjective.toUpperCase()}_${noun.toUpperCase()}`
      : `${capitalize(adjective)}${capitalize(noun)}`
  ),
  meme: (adjective, noun, rng) => {
    const digits = String(Math.floor(rng() * 90) + 10);
    return rng() < 0.5
      ? `${capitalize(adjective)}${capitalize(noun)}${digits}`
      : `${adjective}_${noun}${digits}`;
  },
  clean: (adjective, noun, rng) => (
    rng() < 0.5 ? `${capitalize(adjective)}${capitalize(noun)}` : `${capitalize(adjective)} ${capitalize(noun)}`
  ),
  unicode: (adjective, noun) => `${capitalize(adjective)}${capitalize(noun)}`,
};

/**
 * Generate a single display name.
 *
 * Deterministic for a given `random` function: the same seed and options always
 * produce the same name. Output is always 1..15 visible characters, never empty,
 * and never starts or ends with whitespace. The `unicode` style threads zero-width
 * joiners/non-joiners between letters; they are excluded from the length budget.
 *
 * @param {object} [options]
 * @param {string} [options.style="ghost"] One of {@link STYLES}; unknown styles fall back to `ghost`.
 * @param {number} [options.maxLen=15] Visible-character budget, clamped to 1..15.
 * @param {() => number} [options.random=Math.random] Uniform RNG in `[0, 1)`.
 * @returns {string} A non-empty display name of at most `maxLen` visible characters.
 */
export function generateName({ style = "ghost", maxLen = 15, random = Math.random } = {}) {
  const resolvedStyle = STYLES.includes(style) ? style : "ghost";
  const limit = clampMaxLen(maxLen);
  const rng = createRng(random);
  const pool = POOLS[resolvedStyle];
  const assemble = FORMATTERS[resolvedStyle];

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const adjective = pick(pool.adjectives, rng);
    const noun = pick(pool.nouns, rng);
    const base = truncateVisible(assemble(adjective, noun, rng), limit);
    if (!base) continue;
    const candidate = resolvedStyle === "unicode" ? accentWithZeroWidth(base, rng) : base;
    if (hasBlockedTerm(candidate)) continue;
    return candidate;
  }

  // Deterministic last resort: never empty, never over the visible cap.
  return truncateVisible("ghost", limit) || "g".slice(0, limit);
}

/**
 * Build a digit-suffixed name that fits the visible budget and is not already taken.
 * @param {object} params
 * @param {string} params.style
 * @param {number} params.limit
 * @param {() => number} params.rng
 * @param {Set<string>} params.seen Lower-cased names already used.
 * @param {number} params.seed Starting counter for the suffix.
 * @returns {string | null} A fresh name, or `null` when the suffix space is exhausted.
 */
function findSuffixedName({ style, limit, rng, seen, seed }) {
  for (let attempt = 0; attempt < SUFFIX_SEARCH_LIMIT; attempt += 1) {
    const counter = (seed + attempt).toString(36);
    const room = limit - counter.length;
    const candidate = room >= 1
      ? truncateVisible(generateName({ style, maxLen: room, random: rng }), room) + counter
      : counter.slice(-limit);
    if (!candidate) continue;
    if (stripZeroWidth(candidate).length > limit) continue;
    if (hasBlockedTerm(candidate)) continue;
    if (!seen.has(candidate.toLowerCase())) return candidate;
  }
  return null;
}

/**
 * Build `<prefix><n>` names with a 1-based counter. The prefix is clipped so the numeric
 * suffix always survives the 15-visible-character cap (a long prefix never swallows the
 * index and collapses the whole batch into one duplicate name).
 *
 * @param {string} prefix Stem for every name; trimmed and clipped to `maxLen`.
 * @param {number} count How many names to build.
 * @param {object} [options]
 * @param {number} [options.start=0] Number of names already issued (the counter continues at `start + 1`; pass the existing bot count to continue a series).
 * @param {number} [options.maxLen=15] Visible-character budget, clamped to 1..15.
 * @returns {string[]} `count` names, empty when the prefix has no visible glyphs.
 */
export function buildPrefixedNames(prefix, count, { start = 0, maxLen = HARD_MAX_VISIBLE } = {}) {
  const limit = clampMaxLen(maxLen);
  const clean = truncateVisible(String(prefix ?? ""), limit);
  const total = normalizeCount(count);
  if (!clean || total === 0) return [];
  const glyphs = [...clean];
  const first = Number.isFinite(Number(start)) ? Math.max(0, Math.floor(Number(start))) : 0;
  const names = [];
  for (let step = 1; step <= total; step += 1) {
    const suffix = String(first + step);
    const room = Math.max(0, limit - suffix.length);
    const stem = glyphs.slice(0, room).join("").replace(/[\s_-]+$/, "");
    names.push(`${stem || "bot"}${suffix}`);
  }
  return names;
}

/**
 * Resolve the final display-name list for a bot batch from the flooder/spawner naming
 * options. Custom mode prefers explicit `names`, then `namePrefix` + counter, then falls
 * back to styled random names; random mode always generates styled unique names; `auto`
 * keeps the legacy behavior (prefix when given, otherwise styled random names).
 *
 * @param {object} options
 * @param {number} options.count Number of names wanted.
 * @param {"auto"|"random"|"custom"} [options.nameMode="auto"]
 * @param {string} [options.namePrefix=""]
 * @param {string[]|null} [options.names=null]
 * @param {string} [options.nameStyle="ghost"] One of {@link STYLES}; unknown styles fall back to `ghost`.
 * @param {number} [options.start=0] Number of names already issued for the prefix counter.
 * @returns {string[]} Up to `count` unique names within the visible cap.
 */
export function buildBotNames({
  count,
  nameMode = "auto",
  namePrefix = "",
  names = null,
  nameStyle = "ghost",
  start = 0,
} = {}) {
  const total = normalizeCount(count);
  if (total === 0) return [];
  const style = STYLES.includes(nameStyle) ? nameStyle : "ghost";
  const mode = nameMode === "custom" || nameMode === "random" ? nameMode : "auto";
  const prefix = truncateVisible(String(namePrefix ?? ""), HARD_MAX_VISIBLE);
  const explicit = Array.isArray(names)
    ? names.map((entry) => truncateVisible(String(entry ?? ""), HARD_MAX_VISIBLE)).filter(Boolean)
    : [];

  if (mode === "random") return generateNames(total, { style });

  const custom = mode === "custom" || mode === "auto";
  if (custom && (explicit.length > 0 || (mode === "auto" && prefix) || (mode === "custom" && !prefix))) {
    const out = [];
    const seen = new Set();
    const push = (candidate) => {
      const key = candidate.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      out.push(candidate);
      return true;
    };
    for (const name of explicit) {
      if (out.length >= total) break;
      push(name);
    }
    if (out.length < total && prefix) {
      for (const name of buildPrefixedNames(prefix, total - out.length + 8, { start })) {
        if (out.length >= total) break;
        push(name);
      }
    }
    if (out.length < total) {
      for (const name of generateNames(total - out.length + 16, { style })) {
        if (out.length >= total) break;
        push(name);
      }
    }
    return out.slice(0, total);
  }

  return prefix ? buildPrefixedNames(prefix, total, { start }) : generateNames(total, { style });
}

/**
 * Generate `count` unique display names.
 *
 * Uniqueness is case-insensitive. Each name gets a bounded number of random
 * attempts, then a bounded digit-suffix search; when the name space is genuinely
 * exhausted the returned array is shorter than requested.
 *
 * @param {number} count Number of names to generate.
 * @param {object} [options]
 * @param {string} [options.style="ghost"] One of {@link STYLES}; unknown styles fall back to `ghost`.
 * @param {number} [options.maxLen=15] Visible-character budget, clamped to 1..15.
 * @param {() => number} [options.random=Math.random] Uniform RNG in `[0, 1)`.
 * @returns {string[]} Unique names, each within the visible cap.
 */
export function generateNames(count, { style = "ghost", maxLen = 15, random = Math.random } = {}) {
  const total = normalizeCount(count);
  if (total === 0) return [];

  const resolvedStyle = STYLES.includes(style) ? style : "ghost";
  const limit = clampMaxLen(maxLen);
  const rng = createRng(random);
  const seen = new Set();
  const names = [];

  for (let index = 0; index < total; index += 1) {
    let placed = false;

    for (let attempt = 0; attempt < ATTEMPTS_PER_NAME && !placed; attempt += 1) {
      const candidate = generateName({ style: resolvedStyle, maxLen: limit, random: rng });
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(candidate);
      placed = true;
    }

    if (placed) continue;

    const suffixed = findSuffixedName({
      style: resolvedStyle,
      limit,
      rng,
      seen,
      seed: index + 1,
    });
    if (!suffixed) break;
    seen.add(suffixed.toLowerCase());
    names.push(suffixed);
  }

  return names;
}
