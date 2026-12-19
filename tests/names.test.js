// Tests for the SPECTRE display-name generator.
// Implements the `tests/names.test.js` contract in ARCHITECTURE.md (agent 05).

import test from "node:test";
import assert from "node:assert/strict";
import { STYLES, buildBotNames, buildPrefixedNames, generateName, generateNames } from "../server/kahoot/names.js";

const ZERO_WIDTH_PATTERN = /[\u200B-\u200D\u2060\uFEFF]/g;
const ZERO_WIDTH_AT_EDGE = /^[\u200B-\u200D\u2060\uFEFF]|[\u200B-\u200D\u2060\uFEFF]$/;

/**
 * Strip zero-width characters so only visible glyphs are measured.
 * @param {string} name
 * @returns {string}
 */
function visible(name) {
  return name.replace(ZERO_WIDTH_PATTERN, "");
}

/**
 * Seeded PRNG (mulberry32) so every assertion is reproducible.
 * @param {number} seed
 * @returns {() => number}
 */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

test("STYLES exposes the five contract styles in order", () => {
  assert.deepEqual(STYLES, ["ghost", "agent", "meme", "clean", "unicode"]);
});

test("generateName caps visible length at 15 for every style", () => {
  for (const style of STYLES) {
    const random = seeded(1000 + style.length);
    for (let index = 0; index < 400; index += 1) {
      const name = generateName({ style, random });
      const view = visible(name);
      assert.ok(view.length >= 1, `${style}: empty visible name`);
      assert.ok([...view].length <= 15, `${style}: ${name} exceeds 15 visible chars`);
      assert.ok(!ZERO_WIDTH_AT_EDGE.test(name), `${style}: zero-width at edge of ${JSON.stringify(name)}`);
    }
  }
});

test("generateName honours custom maxLen down to 1", () => {
  for (const style of STYLES) {
    for (const maxLen of [1, 2, 5, 8, 12]) {
      const random = seeded(77 + maxLen + style.length);
      for (let index = 0; index < 80; index += 1) {
        const name = generateName({ style, maxLen, random });
        const view = visible(name);
        assert.ok(view.length >= 1, `${style} maxLen=${maxLen}: empty`);
        assert.ok([...view].length <= maxLen, `${style} maxLen=${maxLen}: ${JSON.stringify(name)} too long`);
      }
    }
  }
});

test("maxLen above 15 is clamped to the hard cap", () => {
  for (const style of STYLES) {
    const random = seeded(42 + style.length);
    for (let index = 0; index < 200; index += 1) {
      const name = generateName({ style, maxLen: 99, random });
      assert.ok([...visible(name)].length <= 15, `${style}: ${name} broke hard cap`);
    }
  }
});

test("generateName never returns an empty name or unknown style crash", () => {
  for (const style of [...STYLES, "nope", "", undefined]) {
    const name = generateName({ style, maxLen: 1, random: seeded(5) });
    assert.equal(typeof name, "string");
    assert.ok(name.length >= 1);
    assert.ok(visible(name).length === 1);
  }
  assert.equal(typeof generateName(), "string");
  assert.ok(generateName().length >= 1);
});

test("generateName is deterministic under a seeded random per style", () => {
  for (const style of STYLES) {
    const first = generateName({ style, maxLen: 15, random: seeded(20261216) });
    const second = generateName({ style, maxLen: 15, random: seeded(20261216) });
    assert.equal(first, second, `${style}: seeded generateName diverged`);

    for (let index = 0; index < 50; index += 1) {
      const a = seeded(9000 + index);
      const b = seeded(9000 + index);
      assert.equal(
        generateName({ style, random: a }),
        generateName({ style, random: b }),
        `${style}: diverged at index ${index}`,
      );
    }
  }
});

test("generateNames is deterministic under a seeded random", () => {
  for (const style of STYLES) {
    const first = generateNames(40, { style, random: seeded(31337) });
    const second = generateNames(40, { style, random: seeded(31337) });
    assert.deepEqual(first, second, `${style}: seeded generateNames diverged`);
  }
});

test("no name has leading or trailing whitespace", () => {
  for (const style of STYLES) {
    const random = seeded(4242 + style.length);
    for (let index = 0; index < 300; index += 1) {
      const name = generateName({ style, maxLen: 15, random });
      assert.equal(name, name.trim(), `${style}: edge whitespace in ${JSON.stringify(name)}`);
      const view = visible(name);
      assert.equal(view, view.trim(), `${style}: edge whitespace (visible) in ${JSON.stringify(name)}`);
    }
  }
  for (const style of STYLES) {
    const names = generateNames(300, { style, random: seeded(8080) });
    for (const name of names) {
      assert.equal(name, name.trim(), `${style}: edge whitespace in ${JSON.stringify(name)}`);
    }
  }
});

test("generateNames returns 300 unique names (case-insensitive) for every style", () => {
  for (const style of STYLES) {
    const names = generateNames(300, { style, maxLen: 15, random: seeded(555 + style.length) });
    assert.equal(names.length, 300, `${style}: expected 300 names`);
    const lowered = new Set(names.map((name) => name.toLowerCase()));
    assert.equal(lowered.size, 300, `${style}: duplicate names in 300-name batch`);
    for (const name of names) {
      assert.ok(visible(name).length >= 1 && [...visible(name)].length <= 15, `${style}: bad length ${name}`);
    }
  }
});

test("generateNames returns the exact requested count across sizes and styles", () => {
  for (const style of STYLES) {
    for (const count of [0, 1, 2, 7, 50, 120]) {
      const names = generateNames(count, { style, maxLen: 15, random: seeded(count * 31 + style.length) });
      assert.equal(names.length, count, `${style}: expected ${count}`);
      assert.equal(new Set(names.map((name) => name.toLowerCase())).size, count, `${style}: dup at count ${count}`);
    }
  }
});

test("generateNames stays unique when maxLen forces collisions and suffixes", () => {
  for (const style of STYLES) {
    const names = generateNames(120, { style, maxLen: 6, random: seeded(606) });
    assert.equal(names.length, 120, `${style}: expected 120 short names`);
    assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 120, `${style}: duplicate short names`);
    for (const name of names) {
      const view = visible(name);
      assert.ok(view.length >= 1 && [...view].length <= 6, `${style}: ${name} exceeds maxLen 6`);
      assert.equal(name, name.trim());
    }
  }
});

test("unicode style inserts zero-width accents without inflating visible length", () => {
  const random = seeded(2026);
  let accented = 0;
  for (let index = 0; index < 300; index += 1) {
    const name = generateName({ style: "unicode", maxLen: 15, random });
    if (/[\u200C\u200D]/.test(name)) accented += 1;
    assert.ok([...visible(name)].length <= 15, `unicode visible length exceeded: ${JSON.stringify(name)}`);
    assert.ok(!ZERO_WIDTH_AT_EDGE.test(name), `zero-width at edge: ${JSON.stringify(name)}`);
  }
  assert.ok(accented > 0, "unicode style never produced a zero-width accent");
});

test("unicode style with accents still respects a tight maxLen", () => {
  const random = seeded(11);
  for (let index = 0; index < 200; index += 1) {
    const name = generateName({ style: "unicode", maxLen: 4, random });
    assert.ok([...visible(name)].length <= 4, `unicode maxLen 4 exceeded: ${JSON.stringify(name)}`);
    assert.ok([...visible(name)].length >= 1, "unicode returned empty");
  }
});

test("only unicode style carries zero-width characters", () => {
  for (const style of STYLES) {
    const random = seeded(321);
    let foundZeroWidth = false;
    for (let index = 0; index < 200; index += 1) {
      if (ZERO_WIDTH_PATTERN.test(generateName({ style, random }))) foundZeroWidth = true;
      ZERO_WIDTH_PATTERN.lastIndex = 0;
    }
    if (style === "unicode") {
      assert.equal(foundZeroWidth, true, "unicode style should emit zero-width accents");
    } else {
      assert.equal(foundZeroWidth, false, `${style} style must not emit zero-width characters`);
    }
  }
});

test("names avoid blocked terms and keep to safe characters", () => {
  const blocked = ["sex", "porn", "rape", "nazi", "hitler", "kkk", "penis", "vagina", "nude"];
  for (const style of STYLES) {
    const names = generateNames(300, { style, random: seeded(777) });
    for (const name of names) {
      const lowered = visible(name).toLowerCase();
      for (const term of blocked) {
        assert.ok(!lowered.includes(term), `${style}: blocked term ${term} in ${name}`);
      }
      assert.match(visible(name), /^[A-Za-z0-9 _-]+$/, `${style}: unexpected glyph in ${name}`);
    }
  }
});

/* --- custom / random naming options (flooder + spawner) ----------- */

test("buildPrefixedNames counts from 1 and honours start", () => {
  assert.deepEqual(buildPrefixedNames("ghost", 3), ["ghost1", "ghost2", "ghost3"]);
  assert.deepEqual(buildPrefixedNames("ghost", 3, { start: 5 }), ["ghost6", "ghost7", "ghost8"]);
  assert.deepEqual(buildPrefixedNames("", 4), []);
  assert.deepEqual(buildPrefixedNames("ghost", 0), []);
});

test("buildPrefixedNames clips a long prefix so the counter survives the 15-char cap", () => {
  const names = buildPrefixedNames("a_very_long_prefix_stem", 12);
  assert.equal(names.length, 12);
  for (const [index, name] of names.entries()) {
    assert.ok([...visible(name)].length <= 15, `too long: ${name}`);
    assert.ok(name.endsWith(String(index + 1)), `suffix swallowed: ${name}`);
  }
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 12);
});

test("buildBotNames random mode returns styled unique names and ignores custom fields", () => {
  const names = buildBotNames({
    count: 8,
    nameMode: "random",
    nameStyle: "agent",
    namePrefix: "ignored",
    names: ["explicit"],
  });
  assert.equal(names.length, 8);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 8);
  assert.ok(!names.includes("explicit"));
  for (const name of names) assert.ok([...visible(name)].length <= 15);
});

test("buildBotNames custom mode uses explicit names first, then prefix, then random fill", () => {
  const names = buildBotNames({
    count: 6,
    nameMode: "custom",
    namePrefix: "bot",
    names: ["Alex", "alex", "  Sam  ", "x".repeat(40)],
  });
  assert.equal(names.length, 6);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 6);
  assert.equal(names[0], "Alex");
  assert.equal(names[1], "Sam");
  assert.ok(names[2].startsWith("x") && [...visible(names[2])].length <= 15);
  assert.deepEqual(names.slice(3), ["bot1", "bot2", "bot3"]);
});

test("buildBotNames custom mode clips to count and falls back to random when blank", () => {
  const clipped = buildBotNames({ count: 2, nameMode: "custom", names: ["one", "two", "three"] });
  assert.deepEqual(clipped, ["one", "two"]);

  const blank = buildBotNames({ count: 5, nameMode: "custom", nameStyle: "meme", namePrefix: "", names: [] });
  assert.equal(blank.length, 5);
  assert.equal(new Set(blank.map((name) => name.toLowerCase())).size, 5);
  for (const name of blank) assert.ok([...visible(name)].length <= 15);
});

test("buildBotNames auto mode keeps legacy prefix/random behaviour and never exceeds count", () => {
  assert.deepEqual(buildBotNames({ count: 4, namePrefix: "crew" }), ["crew1", "crew2", "crew3", "crew4"]);
  const random = buildBotNames({ count: 6, nameStyle: "clean" });
  assert.equal(random.length, 6);
  assert.equal(new Set(random.map((name) => name.toLowerCase())).size, 6);
  const unknown = buildBotNames({ count: 3, nameStyle: "does-not-exist" });
  assert.equal(unknown.length, 3);
  assert.deepEqual(buildBotNames({ count: 0 }), []);
});
