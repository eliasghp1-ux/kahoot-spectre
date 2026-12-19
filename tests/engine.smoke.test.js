// tests/engine.smoke.test.js — engine + store + demo integration smoke test.
// No network: exercises settings clamping, demo state flow, bot sync, and report writing.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SpectreStore } from "../server/state.js";
import { SpectreEngine } from "../server/engine.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("engine clamps settings and exposes them in state", () => {
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  const settings = engine.applySettings({
    delayMinMs: -50,
    delayMaxMs: 99999,
    accuracy: 140,
    joinDelayMs: 6000,
    maxBots: 900,
    nameStyle: "ghost",
  });
  assert.equal(settings.delayMinMs, 0);
  assert.equal(settings.delayMaxMs, 15000);
  assert.equal(settings.accuracy, 100);
  assert.equal(settings.joinDelayMs, 5000);
  assert.equal(settings.maxBots, 500);
  assert.deepEqual(store.get().settings, settings);
  engine.shutdown();
});

test("demo mode seeds a live game, bots, and a question", async (t) => {
  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  t.after(() => engine.shutdown());

  await engine.startDemo();
  await sleep(1400);

  const state = store.get();
  assert.equal(state.app.demo, true);
  assert.equal(state.target.pin, "424242");
  assert.equal(state.target.status, "live");
  assert.ok(state.bots.length >= 20, "demo seeds at least 20 bots");
  assert.ok(state.bots.every((bot) => typeof bot.name === "string" && bot.name.length > 0));
  assert.equal(state.question.status, "active");
  assert.equal(state.question.choices.length, 4);
  assert.ok(state.question.text.length > 0);
  assert.ok(state.question.endsAt > Date.now() - 10_000);
  assert.ok(state.stats.questionsSeen >= 1);
  assert.equal(state.oracle.loaded, true);
  assert.equal(state.oracle.questions.length, 10);

  const added = await engine.spawnBots({ count: 3 });
  assert.ok(added.length >= state.bots.length);
  await sleep(200);
  assert.ok(store.get().bots.length >= state.bots.length + 3);

  const stopped = await engine.stopBots();
  assert.ok(Array.isArray(stopped));

  engine.stopDemo();
  assert.equal(store.get().app.demo, false);
});

test("report writing produces a hashed JSON file", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-report-"));
  const previous = process.cwd();
  process.chdir(dir);
  t.after(async () => {
    process.chdir(previous);
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SpectreStore();
  const engine = new SpectreEngine({ store, config: {} });
  t.after(() => engine.shutdown());

  const report = await engine.writeReport();
  assert.match(report.sha256, /^[a-f0-9]{64}$/);
  const body = await readFile(report.path, "utf8");
  const parsed = JSON.parse(body);
  assert.equal(parsed.target.status, "idle");
  assert.ok(Array.isArray(parsed.log));
  assert.ok(report.path.endsWith(".json"));
});
