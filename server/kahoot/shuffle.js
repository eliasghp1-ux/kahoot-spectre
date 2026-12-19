// server/kahoot/shuffle.js - bundle-exact Kahoot answer shuffle helpers.
//
// Transcribed 1:1 from the live player bundle (pv2-player-BHQjW3x1.js):
//   Gf  @98149  mulberry32 seeded PRNG (mutates internal state; one draw per call)
//   Pf  @95464  lodash range(e) -> [0..e-1]
//   Ff  @95464  identity map {slot: slot}
//   If  @95464  shuffle: canonical index a=0..e-1 picks an unused slot l;
//               constraints only restrict where canonical 0 may land
//   Lf  @95713  reverse lookup canonical -> display slot (lodash findKey + parseInt)
//   LRe @95713  array-of-arrays -> constraint objects {slot: canonical}
//   Cze @100021 choice map resolver (records / content / jumble / randomAnswers)
//
// Orientation everywhere: map[displaySlot] = canonicalIndex.
//   - picking the answer to send: slot = slotForCanonical(map, canonical)
//   - decoding a reveal (correctChoices are display slots): canonical = canonicalForSlot(map, slot)

/** Layout value for true/false quizzes as the bundle compares it (`yo.TrueFalse`). */
export const LAYOUT_TRUE_FALSE = "TRUE_FALSE";

/** Block types that never receive a shuffled choice map. */
const CONTENT_TYPE = "content";

/**
 * Gf: mulberry32 seeded generator returning a function that yields [0, 1).
 * The closure state is mutated and incremented by 1831565813 on every draw.
 *
 * @param {number} seed
 * @returns {() => number}
 */
export function mulberry32(seed) {
  let state = Number(seed);
  return function next() {
    let t = (state += 1831565813);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * lodash range(count): [0, 1, ..., count-1]. Non-positive or non-finite -> [].
 *
 * @param {number} count
 * @returns {number[]}
 */
export function range(count) {
  const n = Math.trunc(Number(count));
  if (!Number.isFinite(n) || n <= 0) return [];
  return Array.from({ length: n }, (_, i) => i);
}

/**
 * Ff: identity choice map `{ "0": 0, "1": 1, ... }`.
 *
 * @param {number} count
 * @returns {Record<string, number>}
 */
export function identityMap(count) {
  const map = {};
  for (const i of range(count)) map[i] = i;
  return map;
}

/**
 * If: shuffle canonical indices into display slots.
 * For canonical a = 0..count-1: draw one PRNG value, pick an unused slot from the
 * candidate pool. Constraints (`[{slot: canonical}, ...]`) only restrict a === 0:
 * a slot is excluded when any constraint maps it to a non-zero canonical.
 * Returns `{ [slot]: canonical }`.
 *
 * @param {number} count
 * @param {() => number} [rng]
 * @param {Array<Record<string|number, number>>} [constraints]
 * @returns {Record<string, number>}
 */
export function shuffleMap(count, rng = Math.random, constraints = []) {
  const list = range(count);
  const slots = range(count);
  const constraintList = Array.isArray(constraints) ? constraints : [];
  const map = {};
  for (const canonical of list) {
    const unused = slots.filter((slot) => !(slot in map));
    let allowed = unused;
    if (canonical === 0) {
      const filtered = unused.filter((slot) =>
        constraintList.every((constraint) =>
          Object.entries(constraint).every(
            ([key, value]) => +key !== slot || value !== canonical,
          ),
        ),
      );
      if (filtered.length > 0) allowed = filtered;
    }
    const pool = allowed.length > 0 ? allowed : unused;
    const pick = pool[Math.floor(rng() * pool.length)];
    map[pick] = canonical;
  }
  return map;
}

/**
 * LRe: array-of-arrays -> constraint objects `{ [slot]: canonical }`.
 * Used for jumble blocks (`validJumbleAnswers`), where entry i is the expected
 * canonical order at slot i.
 *
 * @param {Array<Array<number>|Record<string, number>>} arrays
 * @returns {Array<Record<string, number>>}
 */
export function constraintsFromSlots(arrays) {
  if (!Array.isArray(arrays)) return [];
  return arrays.map((entries) => {
    if (Array.isArray(entries)) {
      const out = {};
      entries.forEach((value, index) => {
        out[index] = value;
      });
      return out;
    }
    if (entries && typeof entries === "object") return { ...entries };
    return {};
  });
}

/**
 * Lf: find the display slot mapped to a canonical index.
 * Mirrors lodash findKey (loose value match) + parseInt(key).
 * Returns NaN when the canonical index is not present.
 *
 * @param {Record<string, number>|null|undefined} map
 * @param {number} canonical
 * @returns {number} display slot, or NaN
 */
export function slotForCanonical(map, canonical) {
  if (!map || typeof map !== "object") return NaN;
  for (const key of Object.keys(map)) {
    // eslint-disable-next-line eqeqeq -- bundle uses loose ==
    if (map[key] == canonical) return parseInt(key, 10);
  }
  return NaN;
}

/**
 * Reverse of slotForCanonical: canonical index shown at a display slot.
 *
 * @param {Record<string, number>|null|undefined} map
 * @param {number} slot
 * @returns {number|undefined}
 */
export function canonicalForSlot(map, slot) {
  if (!map || typeof map !== "object") return undefined;
  const value = map[slot];
  return value === undefined ? undefined : value;
}

/**
 * Order `choices` (canonical/wire order) into display-slot order using the map.
 * Mirrors the `ant` selector: `Object.keys(map).map(Number).map(slot => choices[map[slot]])`.
 *
 * @template T
 * @param {T[]} choices
 * @param {Record<string, number>} map
 * @returns {T[]}
 */
export function displayOrder(choices, map) {
  if (!Array.isArray(choices)) return [];
  if (!map || typeof map !== "object") return choices.slice();
  return Object.keys(map)
    .map((key) => Number(key))
    .filter((slot) => Number.isInteger(slot) && map[slot] >= 0 && map[slot] < choices.length)
    .map((slot) => choices[map[slot]]);
}

/**
 * Mirrors `xze`/`Sze`: true/false-layout quizzes and open-ended blocks are never
 * shuffled; jumble blocks are always shuffled (with jumble constraints); every
 * other answerable block shuffles only when `randomAnswers` is enabled.
 *
 * @param {{ type?: string, layout?: string|null, randomAnswers?: boolean }} block
 * @returns {boolean}
 */
export function shouldShuffleAnswers({ type, layout, randomAnswers } = {}) {
  const kind = String(type ?? "").toLowerCase().trim();
  if (!kind || kind === CONTENT_TYPE) return false;
  if (kind === "jumble") return true;
  const isTrueFalseQuiz =
    kind === "quiz" && String(layout ?? "").toUpperCase().trim() === LAYOUT_TRUE_FALSE;
  if (isTrueFalseQuiz) return false;
  if (kind === "open_ended") return false;
  return Boolean(randomAnswers);
}

/**
 * Cze: resolve the choice map for one block.
 * - storedAnswerMap wins verbatim when present
 * - content/missing block -> {}
 * - jumble -> shuffle with constraints derived from validJumbleAnswers
 * - other answerable blocks with randomAnswers -> plain shuffle
 * - everything else (true/false quiz, open_ended, randomAnswers off) -> identity
 *
 * @param {{
 *   type?: string,
 *   layout?: string|null,
 *   randomAnswers?: boolean,
 *   seed?: number,
 *   choicesCount?: number,
 *   validJumbleAnswers?: Array<Array<number>|Record<string, number>>,
 *   storedAnswerMap?: Record<string, number>|null,
 * }} [input]
 * @returns {Record<string, number>}
 */
export function resolveChoiceMap(input = {}) {
  const {
    type,
    layout = null,
    randomAnswers = false,
    seed = 0,
    choicesCount = 0,
    validJumbleAnswers = [],
    storedAnswerMap = null,
  } = input && typeof input === "object" ? input : {};
  if (storedAnswerMap) return { ...storedAnswerMap };
  const kind = String(type ?? "").toLowerCase().trim();
  if (!kind || kind === CONTENT_TYPE) return {};
  const count = Math.max(0, Math.trunc(Number(choicesCount) || 0));
  const isJumble = kind === "jumble";
  const active = shouldShuffleAnswers({ type: kind, layout, randomAnswers });
  if (active) {
    const constraints = isJumble ? constraintsFromSlots(validJumbleAnswers) : [];
    return shuffleMap(count, mulberry32(seed), constraints);
  }
  return identityMap(count);
}

/**
 * Seed arithmetic from the bundle selectors: `seed = em + blockIndex`,
 * where `em` is the session startTime (= reserve request `?t` when not forced 0).
 *
 * @param {number} startTime
 * @param {number} blockIndex
 * @returns {number}
 */
export function seedForBlock(startTime, blockIndex) {
  return Number(startTime) + Number(blockIndex);
}

/** True when the map is not the identity permutation. */
export function isShuffledMap(map, count) {
  if (!map || typeof map !== "object") return false;
  for (let i = 0; i < count; i++) {
    if (Number(map[i]) !== i) return true;
  }
  return false;
}

/** Normalize an arbitrary map object to numeric values. */
export function normalizeChoiceMap(map) {
  const out = {};
  if (!map || typeof map !== "object") return out;
  for (const key of Object.keys(map)) {
    const value = Number(map[key]);
    const slot = Number(key);
    if (Number.isInteger(slot) && slot >= 0 && Number.isInteger(value) && value >= 0) {
      out[slot] = value;
    }
  }
  return out;
}
