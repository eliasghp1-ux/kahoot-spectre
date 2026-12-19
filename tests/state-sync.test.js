// tests/state-sync.test.js — GitHub Contents API state mirror: pull/push, 409 retry, store hooks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createStateSync } from "../server/state-sync.js";
import { AuthStore } from "../server/auth.js";
import { LicenseStore } from "../server/licenses.js";

/** Minimal in-memory GitHub Contents API: GET/PUT with sha checking. */
function fakeGitHub(initial = {}) {
  const store = new Map();
  let seq = 0;
  for (const [name, text] of Object.entries(initial)) store.set(name, { text, sha: `sha-${++seq}` });
  const calls = [];
  let forceConflictOnce = false;
  const fetchImpl = async (url, init = {}) => {
    const name = decodeURIComponent(String(url).split("/contents/")[1] || "");
    const method = init.method || "GET";
    calls.push({ method, name, body: init.body ? JSON.parse(init.body) : null });
    if (method === "GET") {
      if (!store.has(name)) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      const entry = store.get(name);
      return new Response(
        JSON.stringify({ sha: entry.sha, encoding: "base64", content: Buffer.from(entry.text, "utf8").toString("base64") }),
        { status: 200 },
      );
    }
    if (method === "PUT") {
      const body = JSON.parse(init.body);
      const current = store.get(name);
      if (forceConflictOnce) {
        forceConflictOnce = false;
        store.set(name, { text: current ? current.text : "", sha: `sha-${++seq}` });
        return new Response(JSON.stringify({ message: "sha mismatch" }), { status: 409 });
      }
      if (current && body.sha !== current.sha) return new Response(JSON.stringify({ message: "sha mismatch" }), { status: 409 });
      store.set(name, { text: Buffer.from(body.content, "base64").toString("utf8"), sha: `sha-${++seq}` });
      return new Response(JSON.stringify({ content: { sha: store.get(name).sha } }), { status: 201 });
    }
    return new Response("", { status: 405 });
  };
  return {
    fetchImpl,
    store,
    calls,
    conflictNextPut: () => {
      forceConflictOnce = true;
    },
  };
}

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), "spectre-sync-"));
}

test("disabled without repo or token; no-op handle never throws", async () => {
  const dir = await tempDir();
  try {
    const off = createStateSync({ env: {}, dir });
    assert.equal(off.enabled, false);
    assert.equal(await off.pull(), 0);
    assert.equal(await off.push("users.json"), false);
    await off.flush();
    off.onPersist("users.json");
    const badSlug = createStateSync({ env: { SPECTRE_STATE_REPO: "not-a-repo", SPECTRE_STATE_TOKEN: "t" }, dir });
    assert.equal(badSlug.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pull restores missing files, skips existing local files, rejects corrupt remote JSON", async () => {
  const dir = await tempDir();
  try {
    const gh = fakeGitHub({
      "users.json": JSON.stringify({ version: 1, users: [{ id: "u1" }] }),
      "licenses.json": "{ not json",
    });
    const sync = createStateSync({
      env: { SPECTRE_STATE_REPO: "owner/private-state", SPECTRE_STATE_TOKEN: "tok" },
      dir,
      fetchImpl: gh.fetchImpl,
    });
    assert.equal(sync.enabled, true);
    assert.equal(await sync.pull(), 1);
    assert.equal(JSON.parse(await readFile(path.join(dir, "users.json"), "utf8")).users[0].id, "u1");
    assert.equal(existsSync(path.join(dir, "licenses.json")), false, "corrupt remote blob must not be written");

    // Existing local file is authoritative and untouched.
    await writeFile(path.join(dir, "users.json"), JSON.stringify({ version: 1, users: [{ id: "local" }] }));
    assert.equal(await sync.pull(), 0);
    assert.equal(JSON.parse(await readFile(path.join(dir, "users.json"), "utf8")).users[0].id, "local");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("push creates a missing remote file without sha, updates with sha, and skips unchanged", async () => {
  const dir = await tempDir();
  try {
    const gh = fakeGitHub();
    const sync = createStateSync({
      env: { SPECTRE_STATE_REPO: "owner/private-state", SPECTRE_STATE_TOKEN: "tok" },
      dir,
      fetchImpl: gh.fetchImpl,
    });
    const local = path.join(dir, "users.json");
    await writeFile(local, JSON.stringify({ version: 1, users: [] }));
    assert.equal(await sync.push("users.json"), true);
    const firstPut = gh.calls.filter((c) => c.method === "PUT").at(-1);
    assert.equal(firstPut.body.sha, undefined, "first upload must omit sha on an empty repo");
    const shaAfterFirst = gh.store.get("users.json").sha;

    // Unchanged content: GET only, no PUT.
    const putsBefore = gh.calls.filter((c) => c.method === "PUT").length;
    assert.equal(await sync.push("users.json"), false);
    assert.equal(gh.calls.filter((c) => c.method === "PUT").length, putsBefore);

    // Changed content: PUT carries the previous sha.
    await writeFile(local, JSON.stringify({ version: 1, users: [{ id: "a" }] }));
    assert.equal(await sync.push("users.json"), true);
    const secondPut = gh.calls.filter((c) => c.method === "PUT").at(-1);
    assert.equal(secondPut.body.sha, shaAfterFirst);
    assert.equal(JSON.parse(gh.store.get("users.json").text).users[0].id, "a");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a 409 sha conflict is retried once with the refreshed sha", async () => {
  const dir = await tempDir();
  try {
    const gh = fakeGitHub({ "licenses.json": JSON.stringify({ version: 1, licenses: [] }) });
    const sync = createStateSync({
      env: { SPECTRE_STATE_REPO: "owner/private-state", SPECTRE_STATE_TOKEN: "tok" },
      dir,
      fetchImpl: gh.fetchImpl,
    });
    await writeFile(path.join(dir, "licenses.json"), JSON.stringify({ version: 1, licenses: [{ hash: "h", plan: "day" }] }));
    gh.conflictNextPut();
    assert.equal(await sync.push("licenses.json"), true);
    assert.equal(gh.calls.filter((c) => c.method === "PUT").length, 2);
    assert.equal(JSON.parse(gh.store.get("licenses.json").text).licenses[0].hash, "h");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AuthStore and LicenseStore onPersist hooks mirror saves to the remote", async () => {
  const dir = await tempDir();
  try {
    const gh = fakeGitHub();
    const sync = createStateSync({
      env: { SPECTRE_STATE_REPO: "owner/private-state", SPECTRE_STATE_TOKEN: "tok" },
      dir,
      fetchImpl: gh.fetchImpl,
    });
    const auth = new AuthStore({ dir, onPersist: sync.onPersist });
    await auth.load();
    await auth.register({ username: "operator", password: "correct horse battery", displayName: "Operator" });
    const licenses = new LicenseStore({ dir, onPersist: sync.onPersist });
    await licenses.load();
    await licenses.create({ count: 1, plan: "day" });
    await sync.flush();
    assert.ok(gh.store.has("users.json"), "users.json should be mirrored after register");
    assert.ok(gh.store.has("licenses.json"), "licenses.json should be mirrored after mint");
    const mirroredUsers = JSON.parse(gh.store.get("users.json").text);
    assert.equal(mirroredUsers.users[0].username, "operator");
    const mirroredLicenses = JSON.parse(gh.store.get("licenses.json").text);
    assert.equal(mirroredLicenses.licenses.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
