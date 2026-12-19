// SPECTRE config tests — defaults, malformed JSON, env overrides, clamping, merge, atomic save/load.
// Implements the tests/config.test.js contract in ARCHITECTURE.md (agent 10).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CONFIG_FILE,
  DEFAULT_CONFIG,
  NAME_STYLES,
  loadConfig,
  mergeConfig,
  saveConfig,
} from "../server/config.js";

/**
 * Create a fresh temp directory that is removed when the test finishes.
 * @param {import("node:test").TestContext} t
 * @returns {string}
 */
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spectre-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const EXPECTED_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

test("DEFAULT_CONFIG matches the contract and is frozen", () => {
  assert.equal(DEFAULT_CONFIG.port, 4242);
  assert.equal(DEFAULT_CONFIG.host, "127.0.0.1");
  assert.equal(DEFAULT_CONFIG.userAgent, EXPECTED_UA);
  assert.deepEqual(DEFAULT_CONFIG.settings, {
    delayMinMs: 350,
    delayMaxMs: 1200,
    accuracy: 100,
    joinDelayMs: 120,
    nameStyle: "ghost",
    maxBots: 100,
  });
  assert.deepEqual([...NAME_STYLES], ["ghost", "agent", "meme", "clean", "unicode"]);
  assert.ok(Object.isFrozen(DEFAULT_CONFIG));
  assert.ok(Object.isFrozen(DEFAULT_CONFIG.settings));
});

test("empty directory yields defaults with no warnings", (t) => {
  const dir = makeTempDir(t);
  const config = loadConfig({ dir, env: {} });

  assert.equal(config.port, 4242);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.userAgent, EXPECTED_UA);
  assert.deepEqual(config.settings, { ...DEFAULT_CONFIG.settings });
  assert.deepEqual(config.warnings, []);

  // Returned config is a fresh copy, not the frozen singleton.
  config.settings.maxBots = 7;
  config.warnings.push("mutated");
  assert.equal(DEFAULT_CONFIG.settings.maxBots, 100);
  assert.deepEqual(loadConfig({ dir, env: {} }).warnings, []);
});

test("partial config.json merges over defaults and ignores unknown keys", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir, CONFIG_FILE),
    JSON.stringify({
      port: 5050,
      userAgent: "CustomAgent/1.0",
      ignoredTopLevel: true,
      warnings: ["stale warning from disk"],
      settings: { accuracy: 55, nameStyle: "clean", unknownSetting: 9 },
    }),
  );

  const config = loadConfig({ dir, env: {} });
  assert.equal(config.port, 5050);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.userAgent, "CustomAgent/1.0");
  assert.deepEqual(config.settings, {
    delayMinMs: 350,
    delayMaxMs: 1200,
    accuracy: 55,
    joinDelayMs: 120,
    nameStyle: "clean",
    maxBots: 100,
  });
  assert.deepEqual(config.warnings, []);
  assert.ok(!("ignoredTopLevel" in config));
});

test("malformed JSON returns defaults with a warning instead of throwing", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), '{ "port": 4242, "settings": { ');

  const config = loadConfig({ dir, env: {} });
  assert.equal(config.port, 4242);
  assert.equal(config.host, "127.0.0.1");
  assert.deepEqual(config.settings, { ...DEFAULT_CONFIG.settings });
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /malformed JSON/i);
});

test("non-object JSON (array / null / string) falls back to defaults with a warning", (t) => {
  for (const body of ["[1,2,3]", "null", '"just a string"', "42"]) {
    const dir = makeTempDir(t);
    fs.writeFileSync(path.join(dir, CONFIG_FILE), body);
    const config = loadConfig({ dir, env: {} });
    assert.equal(config.port, 4242);
    assert.deepEqual(config.settings, { ...DEFAULT_CONFIG.settings });
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /JSON object/i);
  }
});

test("config.json with a UTF-8 BOM still parses cleanly", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), `\uFEFF${JSON.stringify({ port: 4310 })}`);
  const config = loadConfig({ dir, env: {} });
  assert.equal(config.port, 4310);
  assert.deepEqual(config.warnings, []);
});

test("env SPECTRE_PORT / SPECTRE_HOST override the file and defaults", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify({ port: 5000, host: "0.0.0.0" }));

  const fromFileEnv = loadConfig({
    dir,
    env: { SPECTRE_PORT: "65535", SPECTRE_HOST: "192.168.1.20" },
  });
  assert.equal(fromFileEnv.port, 65535);
  assert.equal(fromFileEnv.host, "192.168.1.20");
  assert.deepEqual(fromFileEnv.warnings, []);

  const trimmed = loadConfig({ dir, env: { SPECTRE_PORT: " 1 ", SPECTRE_HOST: "  localhost  " } });
  assert.equal(trimmed.port, 1);
  assert.equal(trimmed.host, "localhost");
  assert.deepEqual(trimmed.warnings, []);
});

test("invalid SPECTRE_PORT warns and keeps the file/default port", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify({ port: 5000 }));

  for (const bad of ["0", "65536", "-1", "abc", "4242.5", "70000", "0x10", "42 42"]) {
    const config = loadConfig({ dir, env: { SPECTRE_PORT: bad } });
    assert.equal(config.port, 5000, `SPECTRE_PORT=${bad} should not override`);
    assert.equal(config.warnings.length, 1, `SPECTRE_PORT=${bad} should warn`);
    assert.match(config.warnings[0], /SPECTRE_PORT/);
  }

  const emptyDir = makeTempDir(t);
  const fromDefault = loadConfig({ dir: emptyDir, env: { SPECTRE_PORT: "99999" } });
  assert.equal(fromDefault.port, 4242);
  assert.equal(fromDefault.warnings.length, 1);
});

test("blank SPECTRE_HOST warns and keeps the existing host; blank port is ignored", (t) => {
  const dir = makeTempDir(t);
  const config = loadConfig({ dir, env: { SPECTRE_HOST: "   ", SPECTRE_PORT: "" } });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 4242);
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /SPECTRE_HOST/);
});

test("env overrides still apply when config.json is malformed", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), "not json at all");
  const config = loadConfig({ dir, env: { SPECTRE_PORT: "4500" } });
  assert.equal(config.port, 4500);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /malformed JSON/i);
});

test("settings are clamped into range with warnings", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir, CONFIG_FILE),
    JSON.stringify({
      settings: {
        delayMinMs: -100,
        delayMaxMs: 99999,
        accuracy: 150,
        joinDelayMs: 99999,
        maxBots: 10000,
        nameStyle: "not-a-style",
      },
    }),
  );

  const config = loadConfig({ dir, env: {} });
  assert.deepEqual(config.settings, {
    delayMinMs: 0,
    delayMaxMs: 15000,
    accuracy: 100,
    joinDelayMs: 5000,
    nameStyle: "ghost",
    maxBots: 500,
  });
  assert.equal(config.warnings.length, 6);
});

test("lower bounds clamp: accuracy, joinDelayMs, maxBots, delayMaxMs", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir, CONFIG_FILE),
    JSON.stringify({
      settings: {
        delayMinMs: 0,
        delayMaxMs: -250,
        accuracy: -0.5,
        joinDelayMs: -40,
        maxBots: 0,
        nameStyle: "unicode",
      },
    }),
  );

  const config = loadConfig({ dir, env: {} });
  assert.equal(config.settings.delayMinMs, 0);
  assert.equal(config.settings.delayMaxMs, 0);
  assert.equal(config.settings.accuracy, 0);
  assert.equal(config.settings.joinDelayMs, 0);
  assert.equal(config.settings.maxBots, 1);
  assert.equal(config.settings.nameStyle, "unicode");
  assert.equal(config.warnings.length, 4);
});

test("delayMaxMs is kept >= delayMinMs, whether delayMax is explicit or omitted", (t) => {
  const explicitDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(explicitDir, CONFIG_FILE),
    JSON.stringify({ settings: { delayMinMs: 800, delayMaxMs: 200 } }),
  );
  const explicit = loadConfig({ dir: explicitDir, env: {} });
  assert.equal(explicit.settings.delayMinMs, 800);
  assert.equal(explicit.settings.delayMaxMs, 800);
  assert.equal(explicit.warnings.length, 1);
  assert.match(explicit.warnings[0], /delayMaxMs/);

  const omittedDir = makeTempDir(t);
  fs.writeFileSync(path.join(omittedDir, CONFIG_FILE), JSON.stringify({ settings: { delayMinMs: 5000 } }));
  const omitted = loadConfig({ dir: omittedDir, env: {} });
  assert.equal(omitted.settings.delayMinMs, 5000);
  assert.equal(omitted.settings.delayMaxMs, 5000);
  assert.equal(omitted.warnings.length, 1);

  const maxMinDir = makeTempDir(t);
  fs.writeFileSync(
    path.join(maxMinDir, CONFIG_FILE),
    JSON.stringify({ settings: { delayMinMs: 10000, delayMaxMs: 12000 } }),
  );
  const maxMin = loadConfig({ dir: maxMinDir, env: {} });
  assert.equal(maxMin.settings.delayMinMs, 10000);
  assert.equal(maxMin.settings.delayMaxMs, 12000);
  assert.deepEqual(maxMin.warnings, []);
});

test("delayMinMs above 10000 clamps before delayMaxMs is reconciled", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir, CONFIG_FILE),
    JSON.stringify({ settings: { delayMinMs: 12000, delayMaxMs: 20000 } }),
  );
  const config = loadConfig({ dir, env: {} });
  assert.equal(config.settings.delayMinMs, 10000);
  assert.equal(config.settings.delayMaxMs, 15000);
  assert.equal(config.warnings.length, 2);
});

test("wrong-typed values warn and fall back to defaults", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(
    path.join(dir, CONFIG_FILE),
    JSON.stringify({
      port: "4242",
      host: 123,
      userAgent: "",
      settings: {
        delayMinMs: "350",
        delayMaxMs: null,
        accuracy: true,
        joinDelayMs: [],
        maxBots: {},
        nameStyle: 7,
      },
    }),
  );

  const config = loadConfig({ dir, env: {} });
  assert.equal(config.port, 4242);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.userAgent, EXPECTED_UA);
  assert.deepEqual(config.settings, { ...DEFAULT_CONFIG.settings });
  // port, host, userAgent, then six settings fields — each bad value produces one warning.
  assert.equal(config.warnings.length, 9);
});

test("port out of range or non-integer in config.json warns and keeps default", (t) => {
  for (const bad of [0, 65536, -5, 4242.5, "4242", null]) {
    const dir = makeTempDir(t);
    fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify({ port: bad }));
    const config = loadConfig({ dir, env: {} });
    assert.equal(config.port, 4242);
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /port/);
  }
});

test("settings that is not a plain object warns and keeps defaults", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify({ port: 4300, settings: ["nope"] }));
  const config = loadConfig({ dir, env: {} });
  assert.equal(config.port, 4300);
  assert.deepEqual(config.settings, { ...DEFAULT_CONFIG.settings });
  assert.equal(config.warnings.length, 1);
  assert.match(config.warnings[0], /settings/);
});

test("accuracy accepts fractional values within range without rounding", (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify({ settings: { accuracy: 87.5 } }));
  const config = loadConfig({ dir, env: {} });
  assert.equal(config.settings.accuracy, 87.5);
  assert.deepEqual(config.warnings, []);
});

test("saveConfig writes known keys only, 2-space pretty JSON, no warnings key", (t) => {
  const dir = makeTempDir(t);
  saveConfig(
    {
      port: 4600,
      host: "0.0.0.0",
      userAgent: "SpectreTest/2.0",
      extraTopLevel: "drop me",
      warnings: ["must not be persisted"],
      settings: {
        delayMinMs: 100,
        delayMaxMs: 900,
        accuracy: 75,
        joinDelayMs: 60,
        nameStyle: "agent",
        maxBots: 40,
        bogusSetting: true,
      },
    },
    { dir },
  );

  const targetPath = path.join(dir, CONFIG_FILE);
  const raw = fs.readFileSync(targetPath, "utf8");
  const parsed = JSON.parse(raw);

  assert.deepEqual(Object.keys(parsed), ["port", "host", "userAgent", "settings"]);
  assert.deepEqual(Object.keys(parsed.settings), [
    "delayMinMs",
    "delayMaxMs",
    "accuracy",
    "joinDelayMs",
    "nameStyle",
    "maxBots",
  ]);
  assert.ok(!("warnings" in parsed));
  assert.ok(!("extraTopLevel" in parsed));
  assert.ok(!("bogusSetting" in parsed.settings));
  assert.equal(raw, `${JSON.stringify(parsed, null, 2)}\n`);
  assert.match(raw, /\n {2}"port": 4600,/);
  assert.match(raw, /\n {4}"delayMinMs": 100,/);

  // No staging files left behind.
  assert.deepEqual(fs.readdirSync(dir), [CONFIG_FILE]);
});

test("save/load round trip in a temp dir preserves values with no warnings", (t) => {
  const dir = makeTempDir(t);
  const original = {
    port: 4711,
    host: "127.0.0.2",
    userAgent: "RoundTrip/1.0 (Test)",
    settings: {
      delayMinMs: 200,
      delayMaxMs: 2400,
      accuracy: 92.5,
      joinDelayMs: 90,
      nameStyle: "meme",
      maxBots: 37,
    },
  };

  saveConfig(original, { dir });
  const loaded = loadConfig({ dir, env: {} });

  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(
    {
      port: loaded.port,
      host: loaded.host,
      userAgent: loaded.userAgent,
      settings: loaded.settings,
    },
    original,
  );

  // Saving a loaded config (which carries `warnings`) must not persist warnings.
  const dir2 = makeTempDir(t);
  saveConfig(loaded, { dir: dir2 });
  const persisted = JSON.parse(fs.readFileSync(path.join(dir2, CONFIG_FILE), "utf8"));
  assert.ok(!("warnings" in persisted));
  assert.deepEqual(persisted, original);
});

test("saveConfig overwrites atomically on repeated saves and leaves no temp files", (t) => {
  const dir = makeTempDir(t);
  saveConfig({ port: 4001, settings: { maxBots: 10 } }, { dir });
  saveConfig({ port: 4002, settings: { maxBots: 20 } }, { dir });
  saveConfig({ port: 4003, settings: { maxBots: 30 } }, { dir });

  assert.deepEqual(fs.readdirSync(dir), [CONFIG_FILE]);
  const loaded = loadConfig({ dir, env: {} });
  assert.equal(loaded.port, 4003);
  assert.equal(loaded.settings.maxBots, 30);
  assert.deepEqual(loaded.warnings, []);
});

test("saveConfig fills missing keys from defaults and normalizes out-of-range values", (t) => {
  const dir = makeTempDir(t);
  saveConfig({ port: 70000, settings: { accuracy: 150, maxBots: 0, nameStyle: "nope" } }, { dir });

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), "utf8"));
  assert.deepEqual(persisted, {
    port: 4242,
    host: "127.0.0.1",
    userAgent: EXPECTED_UA,
    settings: {
      delayMinMs: 350,
      delayMaxMs: 1200,
      accuracy: 100,
      joinDelayMs: 120,
      nameStyle: "ghost",
      maxBots: 1,
    },
  });
});

test("saveConfig does not mutate the config it is given", (t) => {
  const dir = makeTempDir(t);
  const input = { port: 4444, settings: { accuracy: 150, maxBots: 25 } };
  const snapshot = structuredClone(input);
  saveConfig(input, { dir });
  assert.deepEqual(input, snapshot);
});

test("saveConfig throws on write failure (missing directory / non-object config)", (t) => {
  const dir = makeTempDir(t);
  const missingDir = path.join(dir, "does-not-exist");
  assert.throws(() => saveConfig({ port: 4242 }, { dir: missingDir }), /ENOENT/);
  assert.ok(!fs.existsSync(path.join(missingDir, CONFIG_FILE)));

  const fileAsDir = path.join(dir, "plain-file");
  fs.writeFileSync(fileAsDir, "x");
  assert.throws(() => saveConfig({ port: 4242 }, { dir: fileAsDir }), (error) =>
    ["ENOTDIR", "EEXIST", "ENOENT"].includes(error.code),
  );

  assert.throws(() => saveConfig(null, { dir }), TypeError);
  assert.throws(() => saveConfig([], { dir }), TypeError);
  assert.throws(() => saveConfig("config", { dir }), TypeError);
});

test("mergeConfig deep-merges plain objects and replaces arrays and primitives", () => {
  const base = {
    port: 4242,
    host: "127.0.0.1",
    settings: { delayMinMs: 350, delayMaxMs: 1200, nameStyle: "ghost" },
    allowed: ["a", "b"],
    nested: { keep: { deep: true }, swap: { value: 1 } },
  };
  const patch = {
    settings: { accuracy: 50 },
    allowed: ["z"],
    nested: { swap: null, added: [1, 2] },
  };

  const merged = mergeConfig(base, patch);
  assert.deepEqual(merged, {
    port: 4242,
    host: "127.0.0.1",
    settings: { delayMinMs: 350, delayMaxMs: 1200, nameStyle: "ghost", accuracy: 50 },
    allowed: ["z"],
    nested: { keep: { deep: true }, swap: null, added: [1, 2] },
  });

  // Inputs are untouched and the result shares no references with them.
  assert.deepEqual(base.allowed, ["a", "b"]);
  assert.equal(base.settings.accuracy, undefined);
  assert.deepEqual(patch.nested.swap, null);
  merged.settings.delayMinMs = 9999;
  merged.allowed.push("mutated");
  merged.nested.keep.deep = false;
  assert.equal(base.settings.delayMinMs, 350);
  assert.deepEqual(base.allowed, ["a", "b"]);
  assert.equal(base.nested.keep.deep, true);
});

test("mergeConfig edge cases: undefined patch, non-object patch, object over non-object", () => {
  const base = { settings: { accuracy: 100 }, list: [1, 2, 3] };

  const cloned = mergeConfig(base, undefined);
  assert.deepEqual(cloned, base);
  assert.notEqual(cloned, base);
  assert.notEqual(cloned.settings, base.settings);
  assert.notEqual(cloned.list, base.list);

  assert.deepEqual(mergeConfig(base, { list: [9] }), { settings: { accuracy: 100 }, list: [9] });
  assert.deepEqual(mergeConfig(base, null), null);
  assert.deepEqual(mergeConfig(base, "replace"), "replace");
  assert.deepEqual(mergeConfig(base, [4, 5]), [4, 5]);
  assert.deepEqual(mergeConfig(null, { port: 1 }), { port: 1 });
  assert.deepEqual(mergeConfig({ a: 1 }, { a: { nested: true } }), { a: { nested: true } });
  assert.deepEqual(mergeConfig({ a: [1] }, { a: { nested: true } }), { a: { nested: true } });
  assert.deepEqual(mergeConfig({ a: { nested: true } }, { a: [1] }), { a: [1] });
});
