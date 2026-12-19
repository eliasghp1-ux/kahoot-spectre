// Tests for server/kahoot/shuffle.js — bundle-exact answer shuffle primitives.
// Cross-checks against literal copies of the player-bundle functions (Gf, If, Lf)
// and the WW1 seed vector (base 1797543456996 + 115, blocks 4-7).

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  LAYOUT_TRUE_FALSE,
  mulberry32,
  range,
  identityMap,
  shuffleMap,
  constraintsFromSlots,
  slotForCanonical,
  canonicalForSlot,
  displayOrder,
  shouldShuffleAnswers,
  resolveChoiceMap,
  seedForBlock,
  isShuffledMap,
  normalizeChoiceMap,
} from "../server/kahoot/shuffle.js";

// ---- literal bundle copies (oracle) ---------------------------------------

const GfLit = (e) =>
  function () {
    let t = (e += 1831565813);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

const rangeLit = (e) => Array.from({ length: e }, (_, i) => i);

const IfLit = (e, t = Math.random, n = []) =>
  rangeLit(e).reduce((r, i, a) => {
    const o = rangeLit(e).filter((x) => !(x in r));
    const s = o.filter(
      (x) => a !== 0 || n.every((c) => Object.entries(c).every(([k, v]) => +k !== x || v !== a)),
    );
    const c = s.length ? s : o;
    const l = c[Math.floor(t() * c.length)];
    return { ...r, [l]: a };
  }, {});

const LfLit = (map, value) => {
  const key = Object.keys(map ?? {}).find((k) => map[k] == value);
  return parseInt(key ?? "", 10);
};

function draws(fn, n) {
  return Array.from({ length: n }, () => fn());
}

// ---- primitives ------------------------------------------------------------

describe("shuffle: Gf (mulberry32)", () => {
  it("matches the literal bundle generator draw-for-draw", () => {
    for (const seed of [0, 1, 42, 115, 1797543456996, 1797543457111, 0x7fffffff, 4294967296]) {
      const ours = mulberry32(seed);
      const lit = GfLit(seed);
      assert.deepEqual(draws(ours, 12), draws(lit, 12), `seed ${seed}`);
    }
  });

  it("mutates its own closure state and stays in [0, 1)", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    assert.equal(a(), b());
    for (let i = 0; i < 50; i++) {
      const v = a();
      assert.ok(v >= 0 && v < 1);
    }
  });
});

describe("shuffle: range / identity / map orientation", () => {
  it("range mirrors lodash range for non-negative ints and degrades to [] otherwise", () => {
    assert.deepEqual(range(0), []);
    assert.deepEqual(range(4), [0, 1, 2, 3]);
    assert.deepEqual(range(-3), []);
    assert.deepEqual(range(2.9), [0, 1]);
  });

  it("identityMap is {slot: slot}", () => {
    assert.deepEqual(identityMap(4), { 0: 0, 1: 1, 2: 2, 3: 3 });
    assert.deepEqual(identityMap(0), {});
  });

  it("slotForCanonical mirrors lodash findKey + parseInt, including slot 0 and missing", () => {
    const map = { 0: 2, 1: 0, 2: 3, 3: 1 };
    for (const canonical of [0, 1, 2, 3]) {
      assert.equal(slotForCanonical(map, canonical), LfLit(map, canonical));
    }
    assert.equal(slotForCanonical(map, 0), 1);
    assert.equal(slotForCanonical(map, 2), 0);
    assert.ok(Number.isNaN(slotForCanonical(map, 9)));
    assert.ok(Number.isNaN(slotForCanonical(null, 0)));
    assert.ok(Number.isNaN(slotForCanonical({ 0: 5, 1: 6 }, 0)));
    assert.equal(canonicalForSlot(map, 2), 3);
    assert.equal(canonicalForSlot(map, 9), undefined);
  });

  it("displayOrder mirrors the ant selector", () => {
    const choices = ["two", "four", "six", "eight"];
    const map = { 0: 2, 1: 0, 2: 3, 3: 1 };
    assert.deepEqual(displayOrder(choices, map), ["six", "two", "eight", "four"]);
    assert.deepEqual(displayOrder(choices, identityMap(4)), choices);
  });

  it("isShuffledMap / normalizeChoiceMap", () => {
    assert.equal(isShuffledMap(identityMap(4), 4), false);
    assert.equal(isShuffledMap({ 0: 1, 1: 0, 2: 2, 3: 3 }, 4), true);
    assert.equal(isShuffledMap({}, 0), false);
    assert.deepEqual(normalizeChoiceMap({ 0: "1", 1: "0", bad: 2 }), { 0: 1, 1: 0 });
    assert.deepEqual(normalizeChoiceMap(null), {});
  });
});

describe("shuffle: If shuffleMap", () => {
  it("matches the literal bundle If for counts 1..6 across seeds", () => {
    for (const count of [1, 2, 3, 4, 5, 6]) {
      for (const seed of [0, 5, 115, 1797543457111, 1797601426919, 987654321]) {
        const ours = shuffleMap(count, mulberry32(seed));
        const lit = IfLit(count, GfLit(seed));
        assert.deepEqual(ours, lit, `count=${count} seed=${seed}`);
      }
    }
  });

  it("matches literal If with constraints (jumble style)", () => {
    const constraints = [
      { 0: 2, 1: 0 },
      { 0: 1, 1: 2 },
      { 0: 0, 1: 1 },
    ];
    for (const seed of [0, 1, 99, 1797543457111]) {
      const ours = shuffleMap(3, mulberry32(seed), constraints);
      const lit = IfLit(3, GfLit(seed), constraints);
      assert.deepEqual(ours, lit, `seed=${seed}`);
    }
  });

  it("consumes exactly count RNG draws even when the pool collapses to one slot", () => {
    for (const count of [1, 2, 3, 4, 5]) {
      let calls = 0;
      const inner = mulberry32(12345);
      const rng = () => {
        calls++;
        return inner();
      };
      shuffleMap(count, rng);
      assert.equal(calls, count, `count ${count}`);
    }
  });

  it("always returns a permutation map[slot] = canonical", () => {
    for (let seed = 0; seed < 200; seed++) {
      const count = 2 + (seed % 5);
      const map = shuffleMap(count, mulberry32(seed));
      const values = Object.values(map).sort((a, b) => a - b);
      assert.deepEqual(values, range(count));
      assert.equal(Object.keys(map).length, count);
    }
  });
});

describe("shuffle: constraintsFromSlots (LRe)", () => {
  it("maps arrays to {slot: canonical} objects and passes objects through", () => {
    assert.deepEqual(constraintsFromSlots([[2, 0], [1, 2]]), [{ 0: 2, 1: 0 }, { 0: 1, 1: 2 }]);
    assert.deepEqual(constraintsFromSlots([{ 0: 1, 2: 3 }]), [{ 0: 1, 2: 3 }]);
    assert.deepEqual(constraintsFromSlots(null), []);
  });
});

// ---- WW1 live vector -------------------------------------------------------

describe("shuffle: WW1 reveal vector", () => {
  // WW1 pin 8499111, reserve base from the console log 2026-12-17T21:37:36.996Z.
  // 4-choice quiz blocks 4-7 were shuffled with randomAnswers ON.
  const base = Date.UTC(2026, 11, 17, 21, 37, 36, 996); // 1797543456996
  const t = base + 115;
  const canonical = { 4: 1, 5: 3, 6: 3, 7: 2 };
  const revealSlot = { 4: 2, 5: 3, 6: 2, 7: 0 }; // live id=8 correctChoices

  it("seed constant matches the logged base", () => {
    assert.equal(base, 1797543456996);
    assert.equal(seedForBlock(base, 115), 1797543457111);
  });

  it("slice to slot and reverse slot to canonical both match the live reveal", () => {
    for (const block of [4, 5, 6, 7]) {
      const map = shuffleMap(4, mulberry32(t + block));
      assert.equal(slotForCanonical(map, canonical[block]), revealSlot[block], `slot block ${block}`);
      assert.equal(canonicalForSlot(map, revealSlot[block]), canonical[block], `canonical block ${block}`);
      // The raw canonical the pre-fix console sent decoded to the wrong answer on
      // blocks whose canonical is not fixed in its own slot:
      if (canonical[block] !== revealSlot[block]) {
        assert.notEqual(canonicalForSlot(map, canonical[block]), canonical[block]);
      }
    }
  });
});

// ---- Cze resolver ----------------------------------------------------------

describe("shuffle: shouldShuffleAnswers / resolveChoiceMap", () => {
  it("shouldShuffleAnswers mirrors xze/Sze gating", () => {
    assert.equal(shouldShuffleAnswers({ type: "quiz", randomAnswers: true }), true);
    assert.equal(shouldShuffleAnswers({ type: "quiz", randomAnswers: false }), false);
    assert.equal(
      shouldShuffleAnswers({ type: "quiz", layout: LAYOUT_TRUE_FALSE, randomAnswers: true }),
      false,
    );
    assert.equal(shouldShuffleAnswers({ type: "open_ended", randomAnswers: true }), false);
    assert.equal(shouldShuffleAnswers({ type: "jumble", randomAnswers: false }), true);
    assert.equal(shouldShuffleAnswers({ type: "content", randomAnswers: true }), false);
    assert.equal(shouldShuffleAnswers({ type: "", randomAnswers: true }), false);
  });

  it("storedAnswerMap wins verbatim (as a copy)", () => {
    const stored = { 0: 3, 1: 2, 2: 1, 3: 0 };
    const map = resolveChoiceMap({
      type: "quiz",
      randomAnswers: true,
      seed: 5,
      choicesCount: 4,
      storedAnswerMap: stored,
    });
    assert.deepEqual(map, stored);
    assert.notEqual(map, stored);
  });

  it("content / missing type returns {}", () => {
    assert.deepEqual(resolveChoiceMap({ type: "content", choicesCount: 4 }), {});
    assert.deepEqual(resolveChoiceMap({ type: undefined, choicesCount: 4 }), {});
    assert.deepEqual(resolveChoiceMap(), {});
  });

  it("quiz shuffles only when randomAnswers is on and layout is not TRUE_FALSE", () => {
    const seed = 1797543457111;
    assert.deepEqual(
      resolveChoiceMap({ type: "quiz", randomAnswers: true, seed, choicesCount: 4 }),
      shuffleMap(4, mulberry32(seed)),
    );
    assert.deepEqual(
      resolveChoiceMap({ type: "quiz", randomAnswers: false, seed, choicesCount: 4 }),
      identityMap(4),
    );
    assert.deepEqual(
      resolveChoiceMap({
        type: "quiz",
        layout: LAYOUT_TRUE_FALSE,
        randomAnswers: true,
        seed,
        choicesCount: 2,
      }),
      identityMap(2),
    );
  });

  it("open_ended never shuffles; jumble always shuffles with validJumbleAnswers constraints", () => {
    const seed = 424242;
    assert.deepEqual(
      resolveChoiceMap({ type: "open_ended", randomAnswers: true, seed, choicesCount: 4 }),
      identityMap(4),
    );
    const validJumbleAnswers = [[0, 1, 2], [2, 0, 1], [1, 2, 0]];
    const jumble = resolveChoiceMap({
      type: "jumble",
      randomAnswers: false,
      seed,
      choicesCount: 3,
      validJumbleAnswers,
    });
    assert.deepEqual(jumble, shuffleMap(3, mulberry32(seed), constraintsFromSlots(validJumbleAnswers)));
    assert.deepEqual(jumble, IfLit(3, GfLit(seed), constraintsFromSlots(validJumbleAnswers)));
  });

  it("multiple_select_quiz uses the same randomAnswers gate", () => {
    const seed = 77;
    assert.deepEqual(
      resolveChoiceMap({ type: "multiple_select_quiz", randomAnswers: true, seed, choicesCount: 5 }),
      shuffleMap(5, mulberry32(seed)),
    );
    assert.deepEqual(
      resolveChoiceMap({ type: "multiple_select_quiz", randomAnswers: false, seed, choicesCount: 5 }),
      identityMap(5),
    );
  });
});
