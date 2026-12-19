// tests/shuffle.vectors.test.js — independent bundle-literal stress verification of
// server/kahoot/shuffle.js against the live player bundle pv2-player-BHQjW3x1.js.
//
// Literal oracle transcriptions (zero imports from shuffle.js for the oracle):
//   Gf  @98149   mulberry32 (closure mutates its seed argument)
//   Pf  @95464   lodash range(e) (baseRange/createRange transcribed from pv2-app-cwoW5v1n.js)
//   Ff  @95464   identity map { index: index }
//   If  @95464   shuffle map { [displaySlot]: canonicalIndex }
//   Lf  @95713   findKey(map, v => v == canonical) + parseInt
//   LRe @95713   array-of-arrays -> constraint objects [{ slot: canonical }, ...]
//   xze/Sze/Cze  @99974/@100021  TRUE_FALSE gate, no-shuffle predicate, choice-map resolver
//   ant @481090  Object.keys(map).map(k => +k).map(slot => choices[map[slot]]) ...
//   Hi.TrueFalse = "TRUE_FALSE" (pv2-app @55281; referenced as yo.TrueFalse in the player)
//
// Orientation everywhere: map[displaySlot] = canonicalIndex.

import { after, describe, it } from "node:test";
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
} from "../server/kahoot/shuffle.js";

// Counted assertions so the run reports an exact executed-assertion total.
let assertions = 0;
const check = {
  deepEqual(actual, expected, message) {
    assertions++;
    assert.deepEqual(actual, expected, message);
  },
  equal(actual, expected, message) {
    assertions++;
    assert.equal(actual, expected, message);
  },
  ok(value, message) {
    assertions++;
    assert.ok(value, message);
  },
};

after(() => {
  console.log(`# shuffle.vectors assertions: ${assertions}`);
});

// ---- literal bundle oracles ------------------------------------------------

// Gf @98149 (pv2-player-BHQjW3x1.js):
//   Gf=e=>function(){let t=e+=1831565813;return t=Math.imul(t^t>>>15,t|1),
//     t^=t+Math.imul(t^t>>>7,t|61),((t^t>>>14)>>>0)/4294967296}
const GfLit = (e) =>
  function () {
    let t = (e += 1831565813);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

// Pf = e => (0, IRe.default)(e). IRe is lodash range; literal lodash modules
// from pv2-app-cwoW5v1n.js: require__baseRange / require__createRange / require_range.
const toFiniteLit = (value) => {
  if (!value) return value === 0 ? value : 0;
  const n = Number(value);
  if (n === Infinity || n === -Infinity) return (n < 0 ? -1 : 1) * 1.7976931348623157e308;
  return n === n ? n : 0;
};
const baseRangeLit = (start, end, step, fromRight) => {
  let index = -1;
  let length = Math.max(Math.ceil((end - start) / (step || 1)), 0);
  const result = Array(length);
  while (length--) {
    result[fromRight ? length : ++index] = start;
    start += step;
  }
  return result;
};
const PfLit = (value) => {
  let start = toFiniteLit(value);
  let end = start;
  start = 0;
  const step = start < end ? 1 : -1;
  return baseRangeLit(start, end, step);
};
// lodash range(0, e) — the second range call inside If.
const range2Lit = (start, end) => {
  start = toFiniteLit(start);
  end = toFiniteLit(end);
  return baseRangeLit(start, end, start < end ? 1 : -1);
};

// Ff @95464:
//   Ff=e=>{let t=Pf(e),n={};return t.forEach((e,t)=>{n[t]=e}),n}
const FfLit = (e) => {
  const t = PfLit(e);
  const n = {};
  t.forEach((value, index) => {
    n[index] = value;
  });
  return n;
};

// If @95464:
//   If=(e,t=Math.random,n=[])=>Pf(e).reduce((r,i,a)=>{
//     let o=(0,IRe.default)(0,e).filter(e=>!(e in r)),
//       s=o.filter(e=>a!==0||n.every(t=>Object.entries(t).every(([t,n])=>+t!==e||n!==a))),
//       c=s.length?s:o,
//       l=c[Math.floor(t()*c.length)];
//     return{...r,[l]:a}
//   },{})
const IfLit = (e, t = Math.random, n = []) =>
  PfLit(e).reduce((r, i, a) => {
    const o = range2Lit(0, e).filter((x) => !(x in r));
    const s = o.filter(
      (x) => a !== 0 || n.every((c) => Object.entries(c).every(([k, v]) => +k !== x || v !== a)),
    );
    const c = s.length ? s : o;
    const l = c[Math.floor(t() * c.length)];
    return { ...r, [l]: a };
  }, {});

// Lf @95713: parseInt((0, FRe.default)(e, e => e == t) || ``)
// FRe is lodash findKey; baseForOwn walks own enumerable keys in Object.keys order.
const findKeyLit = (object, predicate) => {
  if (object == null) return undefined;
  for (const key of Object.keys(Object(object))) {
    if (predicate(object[key])) return key;
  }
  return undefined;
};
const LfLit = (map, value) => parseInt(findKeyLit(map, (entry) => entry == value) || "");

// LRe @95713: e => e.map(e => Object.fromEntries(e.map((e, t) => [t, e])))
const LReLit = (e) =>
  e.map((entries) => Object.fromEntries(entries.map((value, index) => [index, value])));

// G GameBlockType values (pv2-app-DznEP2m7.js @54869 onward).
const G = {
  Quiz: "quiz",
  Jumble: "jumble",
  ContentBlock: "content",
  Survey: "survey",
  WordCloud: "word_cloud",
  OpenEnded: "open_ended",
  MultipleSelectQuiz: "multiple_select_quiz",
  MultipleSelectPoll: "multiple_select_poll",
  Feedback: "feedback",
  DropPin: "drop_pin",
  PinIt: "pin_it",
  Brainstorming: "brainstorming",
  Slider: "slider",
  Scale: "scale",
  NPS: "nps",
};
const YO_TRUE_FALSE = "TRUE_FALSE"; // Hi.TrueFalse from pv2-app @55281

// Hf @97301: Hf=e=>e&&`choices`in e?e.choices:[]
const HfLit = (e) => (e && "choices" in e ? e.choices : []);
// xze @99974: e=>e.type===G.Quiz&&e.layout===yo.TrueFalse
const xzeLit = (e) => e.type === G.Quiz && e.layout === YO_TRUE_FALSE;
// Sze @99974: e=>!xze(e)&&e.type!==G.OpenEnded
const SzeLit = (e) => !xzeLit(e) && e.type !== G.OpenEnded;

// Cze gate branch (what decides If vs Ff vs {}):
//   o || Sze(e) && t  -> If(a, Gf(n), o ? LRe(i) : void 0) : Ff(a)
const shouldShuffleGateLit = (e, t) => {
  if (!e || e.type === G.ContentBlock) return false;
  return Boolean(e.type === G.Jumble || (SzeLit(e) && t));
};

// Cze @100021:
//   Cze=({gameBlock:e,isRandomAnswersEnabled:t,seed:n,storedAnswerMap:r,validJumbleAnswers:i})=>{
//     if(r)return r;
//     if(!e||e.type===G.ContentBlock)return{};
//     let a=Hf(e).length,o=e.type===G.Jumble;
//     return o||Sze(e)&&t?If(a,Gf(n),o?LRe(i):void 0):Ff(a)
//   }
const CzeLit = ({
  gameBlock: e,
  isRandomAnswersEnabled: t,
  seed: n,
  storedAnswerMap: r,
  validJumbleAnswers: i,
}) => {
  if (r) return r;
  if (!e || e.type === G.ContentBlock) return {};
  const a = HfLit(e).length;
  const o = e.type === G.Jumble;
  return o || (SzeLit(e) && t) ? IfLit(a, GfLit(n), o ? LReLit(i) : undefined) : FfLit(a);
};

// ant @481090:
//   ant=z([Gy,Qy],(e,t)=>Object.keys(t).map(e=>+e).map(n=>e[t[n]])
//     .map(({answer:e,image:t,media:n})=>({answer:e,image:t,media:n})))
// The literal has NO sort and NO bounds filter; integer-index own keys already
// enumerate in ascending order in JS, so the sorted formula agrees on maps
// produced by If. The final projection is kept to mirror the selector exactly.
const antLit = (choices, map) =>
  Object.keys(map)
    .map((key) => +key)
    .map((slot) => choices[map[slot]])
    .map(({ answer, image, media }) => ({ answer, image, media }));

const sortedDisplayFormula = (choices, map) =>
  Object.keys(map)
    .map(Number)
    .sort((a, b) => a - b)
    .map((slot) => choices[map[slot]]);

// ---- vector grid -----------------------------------------------------------

const COUNTS = [2, 3, 4, 5, 6, 7, 8];
const WW1_BASE = 1797543456996; // Date.UTC(2026, 11, 17, 21, 37, 36, 996)
const WW1_RESERVE_SEED = WW1_BASE + 115; // 1797543457111

const SEEDS = [
  // zero / small / negative / boundary / large
  0,
  1,
  42,
  -1,
  -42,
  -115,
  -1797543456996,
  -1797543457111,
  -2147483648,
  -4294967296,
  -9007199254740991,
  0.5,
  -0.5,
  1.5,
  2147483647,
  2147483648,
  4294967295,
  4294967296,
  4294967297,
  9007199254740991,
  // 1797543456996..+40 (includes WW1 base + block offsets 0..11)
  ...Array.from({ length: 41 }, (_, i) => WW1_BASE + i),
  // WW1 reserve seed + block offsets 0..11 (includes live blocks 4..7 at +4..+7)
  ...Array.from({ length: 12 }, (_, i) => WW1_RESERVE_SEED + i),
];

const rangeUpTo = (count) => Array.from({ length: count }, (_, i) => i);
const permutation = (count, shift) => Array.from({ length: count }, (_, i) => (i + shift) % count);

// validJumbleAnswers shapes: LRe turns each array into { slotIndex: value }.
const validJumbleSets = (count) => {
  const identity = permutation(count, 0);
  const reverse = [...identity].reverse();
  const sets = [
    [], // no constraints
    [identity], // canonical 0 pinned to slot 0
    [reverse], // canonical 0 pinned to last slot
    [[count - 1]], // partial array -> { 0: count-1 } only
    [identity, reverse], // intersection for canonical 0 can collapse to empty (fallback)
  ];
  for (let shift = 1; shift < count; shift++) sets.push([permutation(count, shift)]);
  return sets;
};

const makeChoices = (count) =>
  Array.from({ length: count }, (_, i) => ({
    answer: String.fromCharCode(65 + i),
    image: null,
    media: null,
  }));

// ---- literal primitives ----------------------------------------------------

describe("shuffle.vectors: Gf mulberry32 literal cross-check", () => {
  it("matches literal Gf draw-for-draw over the full seed grid", () => {
    for (const seed of SEEDS) {
      const ours = mulberry32(seed);
      const lit = GfLit(seed);
      const ourDraws = Array.from({ length: 12 }, () => ours());
      const litDraws = Array.from({ length: 12 }, () => lit());
      check.deepEqual(ourDraws, litDraws, `seed=${seed}`);
      check.ok(
        ourDraws.every((v) => v >= 0 && v < 1),
        `seed=${seed} draws in [0,1)`,
      );
    }
  });
});

describe("shuffle.vectors: Pf/Ff/LRe literal parity on valid inputs", () => {
  it("range and identityMap match literal Pf/Ff for counts 0..8", () => {
    for (let count = 0; count <= 8; count++) {
      check.deepEqual(range(count), PfLit(count), `range count=${count}`);
      check.deepEqual(identityMap(count), FfLit(count), `identityMap count=${count}`);
    }
  });

  it("constraintsFromSlots matches literal LRe for every generated jumble-answer set", () => {
    for (const count of COUNTS) {
      for (const validSet of validJumbleSets(count)) {
        check.deepEqual(
          constraintsFromSlots(validSet),
          LReLit(validSet),
          `count=${count} validSet=${JSON.stringify(validSet)}`,
        );
      }
    }
  });
});

// ---- shuffleMap vs literal If ---------------------------------------------

describe("shuffle.vectors: shuffleMap vs literal If across count x seed x constraints", () => {
  it("maps deepEqual, RNG draw count === count, Lf parity, inverse property, bijection", () => {
    for (const count of COUNTS) {
      const expectedRange = rangeUpTo(count);
      for (const seed of SEEDS) {
        for (const validSet of validJumbleSets(count)) {
          const constraints = LReLit(validSet);
          const label = `count=${count} seed=${seed} constraints=${JSON.stringify(constraints)}`;

          let ourDraws = 0;
          const ourRng = mulberry32(seed);
          const ourMap = shuffleMap(
            count,
            () => {
              ourDraws++;
              return ourRng();
            },
            constraints,
          );

          let litDraws = 0;
          const litRng = GfLit(seed);
          const litMap = IfLit(
            count,
            () => {
              litDraws++;
              return litRng();
            },
            constraints,
          );

          check.equal(ourDraws, count, `ours RNG draws === count ${label}`);
          check.equal(litDraws, count, `literal RNG draws === count ${label}`);
          check.deepEqual(ourMap, litMap, `map deepEqual ${label}`);

          // Bijection over display slots 0..count-1 and canonical values 0..count-1.
          const slotKeys = Object.keys(ourMap)
            .map(Number)
            .sort((a, b) => a - b);
          const canonicalValues = Object.values(ourMap).sort((a, b) => a - b);
          check.deepEqual(slotKeys, expectedRange, `display slots bijection ${label}`);
          check.deepEqual(canonicalValues, expectedRange, `canonical values bijection ${label}`);

          // Inverse property for every canonical + slotForCanonical parity with literal Lf.
          const slotsForCanonical = [];
          for (const canonical of expectedRange) {
            const slot = slotForCanonical(ourMap, canonical);
            slotsForCanonical.push(slot);
            check.equal(slot, LfLit(litMap, canonical), `slotForCanonical == Lf c=${canonical} ${label}`);
            check.equal(canonicalForSlot(ourMap, slot), canonical, `canonicalForSlot inverse c=${canonical} ${label}`);
            check.equal(ourMap[slot], canonical, `map[slot] === canonical c=${canonical} ${label}`);
            check.ok(
              Number.isInteger(slot) && slot >= 0 && slot < count,
              `slot in range c=${canonical} ${label}`,
            );
          }
          check.deepEqual(
            [...slotsForCanonical].sort((a, b) => a - b),
            expectedRange,
            `slotForCanonical is a bijection ${label}`,
          );
        }
      }
    }
  });

  it("omitted constraints default equals literal If with no constraints", () => {
    for (const count of COUNTS) {
      for (const seed of [0, 1, 42, -1, WW1_BASE, WW1_RESERVE_SEED]) {
        check.deepEqual(
          shuffleMap(count, mulberry32(seed)),
          IfLit(count, GfLit(seed)),
          `count=${count} seed=${seed}`,
        );
      }
    }
  });
});

describe("shuffle.vectors: identity map inverse property", () => {
  it("identityMap is a bijection fixed point for slotForCanonical and canonicalForSlot", () => {
    for (const count of [0, ...COUNTS]) {
      const map = identityMap(count);
      check.deepEqual(map, FfLit(count), `identity literal count=${count}`);
      for (let c = 0; c < count; c++) {
        check.equal(slotForCanonical(map, c), c, `slotForCanonical identity c=${c} count=${count}`);
        check.equal(canonicalForSlot(map, c), c, `canonicalForSlot identity c=${c} count=${count}`);
      }
    }
  });
});

// ---- displayOrder vs literal ant ------------------------------------------

describe("shuffle.vectors: displayOrder vs literal bundle ant", () => {
  it("matches literal ant (no sort, integer keys already ascending) and the sorted formula on every generated map", () => {
    for (const count of COUNTS) {
      const choices = makeChoices(count);
      for (const seed of SEEDS) {
        for (const validSet of validJumbleSets(count)) {
          const constraints = LReLit(validSet);
          const map = shuffleMap(count, mulberry32(seed), constraints);
          const label = `count=${count} seed=${seed} constraints=${JSON.stringify(constraints)}`;

          const keys = Object.keys(map).map(Number);
          check.deepEqual(
            keys,
            [...keys].sort((a, b) => a - b),
            `Object.keys(map) already ascending ${label}`,
          );
          check.deepEqual(displayOrder(choices, map), antLit(choices, map), `displayOrder == ant ${label}`);
          check.deepEqual(
            displayOrder(choices, map),
            sortedDisplayFormula(choices, map),
            `displayOrder == sorted formula ${label}`,
          );
        }
      }
    }
  });

  it("identity maps keep canonical order and count 0 yields []", () => {
    for (const count of [0, ...COUNTS]) {
      const choices = makeChoices(count);
      const map = identityMap(count);
      check.deepEqual(displayOrder(choices, map), choices, `identity display count=${count}`);
      check.deepEqual(displayOrder(choices, map), antLit(choices, map), `identity ant count=${count}`);
      check.deepEqual(
        displayOrder(choices, map),
        sortedDisplayFormula(choices, map),
        `identity sorted count=${count}`,
      );
    }
  });
});

// ---- shouldShuffleAnswers gate --------------------------------------------

describe("shuffle.vectors: shouldShuffleAnswers gate", () => {
  it("implements the named matrix: jumble, TRUE_FALSE, open_ended, content/empty, quiz standard, multiple_select_quiz", () => {
    // jumble always true
    for (const randomAnswers of [false, true]) {
      for (const layout of [undefined, "CLASSIC", "TRUE_FALSE", "anything"]) {
        check.equal(
          shouldShuffleAnswers({ type: "jumble", layout, randomAnswers }),
          true,
          `jumble randomAnswers=${randomAnswers} layout=${layout}`,
        );
      }
    }

    // quiz + TRUE_FALSE false even with randomAnswers on
    for (const randomAnswers of [false, true]) {
      check.equal(
        shouldShuffleAnswers({ type: "quiz", layout: "TRUE_FALSE", randomAnswers }),
        false,
        `quiz TRUE_FALSE randomAnswers=${randomAnswers}`,
      );
      check.equal(
        shouldShuffleAnswers({ type: "quiz", layout: LAYOUT_TRUE_FALSE, randomAnswers }),
        false,
        `quiz LAYOUT_TRUE_FALSE randomAnswers=${randomAnswers}`,
      );
    }

    // open_ended false
    for (const randomAnswers of [false, true]) {
      check.equal(shouldShuffleAnswers({ type: "open_ended", randomAnswers }), false, `open_ended ${randomAnswers}`);
    }

    // content / empty false
    for (const randomAnswers of [false, true]) {
      check.equal(shouldShuffleAnswers({ type: "content", randomAnswers }), false, `content ${randomAnswers}`);
    }
    check.equal(shouldShuffleAnswers({ type: "", randomAnswers: true }), false, "empty type");
    check.equal(shouldShuffleAnswers({ type: undefined, randomAnswers: true }), false, "undefined type");
    check.equal(shouldShuffleAnswers({ randomAnswers: true }), false, "missing type");
    check.equal(shouldShuffleAnswers(), false, "no argument");

    // quiz standard true only when randomAnswers true
    for (const layout of [undefined, null, "", "CLASSIC"]) {
      check.equal(
        shouldShuffleAnswers({ type: "quiz", layout, randomAnswers: false }),
        false,
        `quiz standard off layout=${layout}`,
      );
      check.equal(
        shouldShuffleAnswers({ type: "quiz", layout, randomAnswers: true }),
        true,
        `quiz standard on layout=${layout}`,
      );
    }

    // multiple_select_quiz follows randomAnswers
    check.equal(shouldShuffleAnswers({ type: "multiple_select_quiz", randomAnswers: false }), false);
    check.equal(shouldShuffleAnswers({ type: "multiple_select_quiz", randomAnswers: true }), true);
  });

  it("matches literal Cze gate across all canonical GameBlockType x layout x randomAnswers", () => {
    const layouts = [undefined, null, "", "CLASSIC", YO_TRUE_FALSE];
    for (const type of Object.values(G)) {
      for (const layout of layouts) {
        for (const randomAnswers of [false, true]) {
          const litBlock = layout === undefined ? { type } : { type, layout };
          check.equal(
            shouldShuffleAnswers({ type, layout, randomAnswers }),
            shouldShuffleGateLit(litBlock, randomAnswers),
            `gate parity type=${type} layout=${layout} randomAnswers=${randomAnswers}`,
          );
        }
      }
    }
  });

  it("LAYOUT_TRUE_FALSE equals bundle Hi.TrueFalse", () => {
    check.equal(LAYOUT_TRUE_FALSE, "TRUE_FALSE");
    check.equal(YO_TRUE_FALSE, "TRUE_FALSE");
  });
});

// ---- resolveChoiceMap vs literal Cze --------------------------------------

describe("shuffle.vectors: resolveChoiceMap vs literal Cze", () => {
  const CZE_SEEDS = [0, 1, 42, -1, -1797543456996, WW1_RESERVE_SEED + 4];

  it("matches literal Cze across canonical block types, layouts, counts, seeds, randomAnswers", () => {
    for (const count of COUNTS) {
      const choices = makeChoices(count);
      const validJumbleAnswers = [permutation(count, 1)];
      for (const type of Object.values(G)) {
        for (const layout of [undefined, "CLASSIC", YO_TRUE_FALSE]) {
          for (const randomAnswers of [false, true]) {
            for (const seed of CZE_SEEDS) {
              const ours = resolveChoiceMap({
                type,
                layout,
                randomAnswers,
                seed,
                choicesCount: count,
                validJumbleAnswers,
              });
              const lit = CzeLit({
                gameBlock: { type, layout, choices },
                isRandomAnswersEnabled: randomAnswers,
                seed,
                storedAnswerMap: null,
                validJumbleAnswers,
              });
              check.deepEqual(
                ours,
                lit,
                `Cze parity type=${type} layout=${layout} count=${count} randomAnswers=${randomAnswers} seed=${seed}`,
              );
            }
          }
        }
      }
    }
  });

  it("missing block/content resolves {} like literal Cze", () => {
    check.deepEqual(resolveChoiceMap(), {});
    check.deepEqual(
      CzeLit({
        gameBlock: undefined,
        isRandomAnswersEnabled: true,
        seed: 1,
        storedAnswerMap: null,
        validJumbleAnswers: [],
      }),
      {},
    );
    check.deepEqual(resolveChoiceMap({ type: "content", randomAnswers: true, seed: 1, choicesCount: 4 }), {});
    check.deepEqual(
      CzeLit({
        gameBlock: { type: "content", choices: makeChoices(4) },
        isRandomAnswersEnabled: true,
        seed: 1,
        storedAnswerMap: null,
        validJumbleAnswers: [],
      }),
      {},
    );
  });

  it("storedAnswerMap wins over shuffle and matches literal Cze value", () => {
    const stored = { 0: 3, 1: 2, 2: 1, 3: 0 };
    const ours = resolveChoiceMap({
      type: "quiz",
      layout: "CLASSIC",
      randomAnswers: true,
      seed: WW1_RESERVE_SEED,
      choicesCount: 4,
      storedAnswerMap: stored,
    });
    const lit = CzeLit({
      gameBlock: { type: "quiz", layout: "CLASSIC", choices: makeChoices(4) },
      isRandomAnswersEnabled: true,
      seed: WW1_RESERVE_SEED,
      storedAnswerMap: stored,
      validJumbleAnswers: [],
    });
    check.deepEqual(ours, stored);
    check.deepEqual(ours, lit);
  });
});

// ---- WW1 live reveal vector -----------------------------------------------

describe("shuffle.vectors: WW1 live reveal vector", () => {
  // Logged reserve base: 2026-12-17T21:37:36.996Z -> 1797543456996.
  // Reserve request carried ?t=<base>; +115 reserve offset = 1797543457111,
  // then block offset b (blocks 4..7) gives seed 1797543457111 + b.
  const base = Date.UTC(2026, 11, 17, 21, 37, 36, 996);
  const reserveSeed = 1797543457111;
  const canonical = { 4: 1, 5: 3, 6: 3, 7: 2 };
  const revealSlot = { 4: 2, 5: 3, 6: 2, 7: 0 };

  it("base and seed constants match the logged WW1 vector", () => {
    check.equal(base, WW1_BASE);
    check.equal(WW1_BASE, 1797543456996);
    check.equal(WW1_RESERVE_SEED, reserveSeed);
    check.equal(reserveSeed, 1797543457111);
    check.equal(seedForBlock(WW1_BASE, 115), reserveSeed);
  });

  it("literal If with seed 1797543457111 + block (4..7) maps canonical -> live reveal slot", () => {
    for (const block of [4, 5, 6, 7]) {
      const seed = reserveSeed + block;
      const litMap = IfLit(4, GfLit(seed));
      const ourMap = shuffleMap(4, mulberry32(seed));
      const resolved = resolveChoiceMap({
        type: "quiz",
        layout: "CLASSIC",
        randomAnswers: true,
        seed,
        choicesCount: 4,
      });
      const label = `block=${block} seed=${seed}`;

      check.deepEqual(ourMap, litMap, `map parity ${label}`);
      check.deepEqual(resolved, litMap, `resolveChoiceMap parity ${label}`);
      check.equal(litMap[revealSlot[block]], canonical[block], `literal map[displaySlot] === canonical ${label}`);
      check.equal(LfLit(litMap, canonical[block]), revealSlot[block], `literal Lf canonical -> slot ${label}`);
      check.equal(slotForCanonical(litMap, canonical[block]), revealSlot[block], `literal slotForCanonical ${label}`);
      check.equal(slotForCanonical(ourMap, canonical[block]), revealSlot[block], `shuffle slotForCanonical ${label}`);
      check.equal(canonicalForSlot(litMap, revealSlot[block]), canonical[block], `literal invert reveal ${label}`);
      check.equal(canonicalForSlot(ourMap, revealSlot[block]), canonical[block], `shuffle invert reveal ${label}`);
    }
  });
});
