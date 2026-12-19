// tests/persist.test.js — ReplayStore durability: atomic writes, per-block merge, restart
// survival, concurrent writers, corrupt-file recovery, ordered flag and shuffle map.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  REPLAY_FILE,
  ReplayStore,
  createReplayStore,
  resolveReplayDir,
  sanitizeQuizId,
} from "../server/kahoot/persist.js";

/**
 * Create a throwaway replay directory and register its removal with the test context.
 * @param {import("node:test").TestContext} t
 * @returns {Promise<string>} replay directory path (does not exist until the store writes)
 */
async function freshDir(t) {
  const root = await mkdtemp(path.join(tmpdir(), "spectre-replay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return path.join(root, "replay");
}

test("resolveReplayDir follows the project data-dir convention", () => {
  assert.equal(resolveReplayDir("C:/proj", {}), path.join("C:/proj", "data", "replay"));
  assert.equal(resolveReplayDir("C:/proj", { SPECTRE_DATA: "" }), path.join("C:/proj", "data", "replay"));
  const custom = path.resolve("C:/spectre-data");
  assert.equal(resolveReplayDir("C:/proj", { SPECTRE_DATA: custom }), path.join(custom, "replay"));
});

test("load of an unknown quiz returns an empty object", async (t) => {
  const dir = await freshDir(t);
  const store = new ReplayStore({ dir });
  assert.deepEqual(await store.load("never-seen"), {});
  assert.deepEqual(await store.getQuizIds(), []);
});

test("recordBlock survives a restart in a second store instance", async (t) => {
  const dir = await freshDir(t);
  const first = new ReplayStore({ dir });
  await first.recordBlock("quiz-1", 0, { correct: [1, 3], source: "reveal" });
  await first.recordBlock("quiz-1", 1, { correct: [0], ordered: false, questionIndex: 7, source: "ghost" });

  const restarted = new ReplayStore({ dir });
  const blocks = await restarted.load("quiz-1");
  assert.deepEqual(Object.keys(blocks).sort(), ["0", "1"]);
  assert.deepEqual(blocks["0"].correct, [1, 3]);
  assert.equal(blocks["0"].source, "reveal");
  assert.deepEqual(blocks["1"].correct, [0]);
  assert.equal(blocks["1"].ordered, false);
  assert.equal(blocks["1"].questionIndex, 7);
  assert.equal(typeof blocks["0"].updatedAt, "number");

  // Atomic write leaves exactly one file behind — no temp files.
  assert.deepEqual(await readdir(dir), [REPLAY_FILE]);
});

test("recordBlock merges fields per block instead of replacing the entry", async (t) => {
  const dir = await freshDir(t);
  const store = new ReplayStore({ dir });
  await store.recordBlock("quiz-merge", 0, { correct: [2], source: "reveal", map: { "0": 2 } });
  await store.recordBlock("quiz-merge", 0, { questionIndex: 4 });
  await store.recordBlock("quiz-merge", 1, { correct: [0, 1] });

  const blocks = await store.load("quiz-merge");
  assert.deepEqual(blocks["0"].correct, [2]);
  assert.equal(blocks["0"].source, "reveal");
  assert.equal(blocks["0"].questionIndex, 4);
  assert.deepEqual(blocks["0"].map, { "0": 2 });
  assert.deepEqual(blocks["1"].correct, [0, 1]);
});

test("concurrent recordBlock calls are serialized and lose nothing", async (t) => {
  const dir = await freshDir(t);
  const store = createReplayStore({ dir });
  await Promise.all(
    Array.from({ length: 40 }, (_, index) => store.recordBlock("quiz-burst", index, { correct: [index % 4] })),
  );

  const blocks = await store.load("quiz-burst");
  assert.equal(Object.keys(blocks).length, 40);
  for (let index = 0; index < 40; index += 1) {
    assert.deepEqual(blocks[String(index)].correct, [index % 4]);
  }
  assert.deepEqual(await store.getQuizIds(), ["quiz-burst"]);
});

test("corrupt replay.json is treated as empty and repaired by the next write", async (t) => {
  const dir = await freshDir(t);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, REPLAY_FILE), "{ this is not json", "utf8");

  const warnings = [];
  const store = new ReplayStore({ dir, log: (level, msg) => warnings.push({ level, msg }) });
  assert.deepEqual(await store.load("quiz-corrupt"), {});
  assert.ok(warnings.some((entry) => entry.level === "warn"), "corrupt file should log a warning");

  await store.recordBlock("quiz-corrupt", 0, { correct: [1] });
  const parsed = JSON.parse(await readFile(path.join(dir, REPLAY_FILE), "utf8"));
  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.quizzes["quiz-corrupt"].blocks["0"].correct, [1]);
  assert.deepEqual((await new ReplayStore({ dir }).load("quiz-corrupt"))["0"].correct, [1]);
});

test("ordered flag and shuffle map round-trip through disk", async (t) => {
  const dir = await freshDir(t);
  const store = new ReplayStore({ dir });
  await store.recordBlock("quiz-ordered", 3, {
    correct: [3, 1, 0, 2],
    ordered: true,
    questionIndex: 3,
    source: "ghost-feed",
    map: { "0": 2, "1": 0, "2": 3, "3": 1 },
  });

  const entry = (await new ReplayStore({ dir }).load("quiz-ordered"))["3"];
  assert.deepEqual(entry.correct, [3, 1, 0, 2]);
  assert.equal(entry.ordered, true);
  assert.equal(entry.questionIndex, 3);
  assert.equal(entry.source, "ghost-feed");
  assert.deepEqual(entry.map, { "0": 2, "1": 0, "2": 3, "3": 1 });
});

test("getQuizIds lists persisted quizzes, most recently updated first", async (t) => {
  const dir = await freshDir(t);
  const store = new ReplayStore({ dir });
  await store.recordBlock("quiz-a", 0, { correct: [0] });
  await new Promise((resolve) => setTimeout(resolve, 25));
  await store.recordBlock("quiz-b", 0, { correct: [1] });
  assert.deepEqual(await store.getQuizIds(), ["quiz-b", "quiz-a"]);

  await new Promise((resolve) => setTimeout(resolve, 25));
  await store.recordBlock("quiz-a", 1, { correct: [2] });
  assert.deepEqual(await new ReplayStore({ dir }).getQuizIds(), ["quiz-a", "quiz-b"]);
});

test("quiz ids are sanitized into filename-safe map keys", async (t) => {
  const dir = await freshDir(t);
  const store = new ReplayStore({ dir });
  const safe = sanitizeQuizId("../../etc/passwd");
  assert.match(safe, /^[A-Za-z0-9_-]+$/);
  assert.equal(safe.includes(".."), false);

  await store.recordBlock("../../etc/passwd", 0, { correct: [0] });
  const blocks = await store.load("../../etc/passwd");
  assert.deepEqual(Object.keys(blocks), ["0"]);
  assert.deepEqual(blocks["0"].correct, [0]);
  assert.deepEqual(await readdir(dir), [REPLAY_FILE]);

  await assert.rejects(() => store.recordBlock("", 0, { correct: [0] }), TypeError);
  await assert.rejects(() => store.recordBlock("quiz-a", -1, { correct: [0] }), TypeError);
});

test("a non-object entry is treated as an empty patch and never throws", async (t) => {
  const dir = await freshDir(t);
  const store = new ReplayStore({ dir });
  await store.recordBlock("quiz-empty", 0, null);
  const blocks = await store.load("quiz-empty");
  assert.deepEqual(blocks["0"].correct, []);
  assert.equal(typeof blocks["0"].updatedAt, "number");
});
