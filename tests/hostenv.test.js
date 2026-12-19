// tests/hostenv.test.js — cloud-host env contract: PORT fallback, SPECTRE_PORT precedence,
// and the SPECTRE_DATA directory override.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig, resolveDataDir } from "../server/config.js";

test("PORT env is used when SPECTRE_PORT is absent; SPECTRE_PORT wins when both are set", () => {
  const fromPlatform = loadConfig({ dir: path.join(tmpdir(), "spectre-hostenv-none"), env: { PORT: "10000" } });
  assert.equal(fromPlatform.port, 10000);

  const explicit = loadConfig({ dir: path.join(tmpdir(), "spectre-hostenv-none"), env: { PORT: "10000", SPECTRE_PORT: "4300" } });
  assert.equal(explicit.port, 4300);

  const invalid = loadConfig({ dir: path.join(tmpdir(), "spectre-hostenv-none"), env: { PORT: "not-a-port" } });
  assert.equal(invalid.port, 4242);
  assert.ok(invalid.warnings.some((line) => line.includes("PORT=")), "invalid PORT records a warning");

  const blank = loadConfig({ dir: path.join(tmpdir(), "spectre-hostenv-none"), env: { PORT: "  " } });
  assert.equal(blank.port, 4242);
  assert.equal(blank.warnings.length, 0, "blank PORT is ignored silently");
});

test("resolveDataDir defaults to <root>/data and honors SPECTRE_DATA", async () => {
  const root = path.join(tmpdir(), "spectre-root");
  assert.equal(resolveDataDir(root, {}), path.join(root, "data"));
  assert.equal(resolveDataDir(root, { SPECTRE_DATA: "   " }), path.join(root, "data"));

  const mount = await mkdtemp(path.join(tmpdir(), "spectre-disk-"));
  try {
    assert.equal(resolveDataDir(root, { SPECTRE_DATA: mount }), path.resolve(mount));
    assert.equal(resolveDataDir(root, { SPECTRE_DATA: ` ${mount} ` }), path.resolve(mount));
  } finally {
    await rm(mount, { recursive: true, force: true });
  }
});
