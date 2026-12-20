// tests/auth.test.js — account store: hashing, sessions, lockout, persistence, password rotation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  AuthError,
  AuthStore,
  SESSION_COOKIE,
  parseCookies,
  serializeCookie,
  validatePassword,
  validateUsername,
} from "../server/auth.js";

/**
 * Create a throwaway data directory and store.
 * @returns {Promise<{dir: string, store: AuthStore}>}
 */
async function freshStore() {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-auth-"));
  const store = new AuthStore({ dir });
  await store.load();
  return { dir, store };
}

test("first account is owner and public projection hides secrets", async () => {
  const { dir, store } = await freshStore();
  try {
    const { user, session } = await store.register({
      username: "Operator",
      password: "correct horse battery",
      displayName: "Operator",
    });
    assert.equal(user.username, "operator");
    assert.equal(user.role, "owner");
    assert.equal(user.tutorialSeen, false);
    assert.ok(session.token.length >= 40);
    assert.equal("hash" in user, false);
    assert.equal("salt" in user, false);

    const disk = await readFile(path.join(dir, "users.json"), "utf8");
    assert.equal(disk.includes("correct horse battery"), false);
    assert.match(disk, /"hash": "[0-9a-f]{128}"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("username and password rules reject weak input", async () => {
  assert.throws(() => validateUsername("ab"), AuthError);
  assert.throws(() => validateUsername("has space"), AuthError);
  assert.throws(() => validateUsername("-leading"), AuthError);
  assert.equal(validateUsername("  Ghost_01 "), "ghost_01");
  assert.throws(() => validatePassword("short", "ghost_01"), AuthError);
  assert.throws(() => validatePassword("ghost_01", "ghost_01"), AuthError);
  assert.equal(validatePassword("a long enough passphrase", "ghost_01"), "a long enough passphrase");
});

test("duplicate registration is rejected", async () => {
  const { dir, store } = await freshStore();
  try {
    await store.register({ username: "ghost", password: "long enough pass" });
    await assert.rejects(
      store.register({ username: "GHOST", password: "another long pass" }),
      (error) => error instanceof AuthError && error.status === 409,
    );
    assert.equal(store.userCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("login verifies the hash, rejects bad passwords, and mints distinct sessions", async () => {
  const { dir, store } = await freshStore();
  try {
    await store.register({ username: "ghost", password: "long enough pass" });

    await assert.rejects(
      store.login({ username: "ghost", password: "wrong password" }),
      (error) => error instanceof AuthError && error.status === 401,
    );

    const first = await store.login({ username: "ghost", password: "long enough pass" });
    const second = await store.login({ username: "ghost", password: "long enough pass" });
    assert.notEqual(first.session.token, second.session.token);

    assert.equal(store.authenticate(first.session.token)?.username, "ghost");
    assert.equal(store.authenticate(`${first.session.token}x`), null);
    assert.equal(store.authenticate("short"), null);

    store.logout(first.session.token);
    assert.equal(store.authenticate(first.session.token), null);
    assert.equal(store.authenticate(second.session.token)?.username, "ghost");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("five failed attempts lock the account for the window", async () => {
  const { dir, store } = await freshStore();
  try {
    await store.register({ username: "ghost", password: "long enough pass" });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await assert.rejects(
        store.login({ username: "ghost", password: `wrong-${attempt}-password` }),
        (error) => error instanceof AuthError && error.status === 401,
      );
    }
    await assert.rejects(
      store.login({ username: "ghost", password: "wrong-final-password" }),
      (error) => error instanceof AuthError && error.status === 429,
    );
    // Correct credentials stay blocked until the lockout window expires.
    await assert.rejects(
      store.login({ username: "ghost", password: "long enough pass" }),
      (error) => error instanceof AuthError && error.status === 429,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile prefs persist across a reload", async () => {
  const { dir, store } = await freshStore();
  try {
    const { user } = await store.register({ username: "ghost", password: "long enough pass" });
    const updated = await store.updateProfile(user.id, { displayName: "G H O S T", tutorialSeen: true });
    assert.equal(updated.displayName, "G H O S T");
    assert.equal(updated.tutorialSeen, true);

    const reloaded = new AuthStore({ dir });
    await reloaded.load();
    const login = await reloaded.login({ username: "ghost", password: "long enough pass" });
    assert.equal(login.user.displayName, "G H O S T");
    assert.equal(login.user.tutorialSeen, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("password change revokes old sessions and old credentials", async () => {
  const { dir, store } = await freshStore();
  try {
    const { user, session } = await store.register({ username: "ghost", password: "long enough pass" });
    assert.ok(store.authenticate(session.token));

    await assert.rejects(
      store.changePassword(user.id, { currentPassword: "not the password", newPassword: "brand new passphrase" }),
      (error) => error instanceof AuthError && error.status === 401,
    );

    await store.changePassword(user.id, {
      currentPassword: "long enough pass",
      newPassword: "brand new passphrase",
    });
    assert.equal(store.authenticate(session.token), null);
    await assert.rejects(
      store.login({ username: "ghost", password: "long enough pass" }),
      (error) => error instanceof AuthError && error.status === 401,
    );
    const next = await store.login({ username: "ghost", password: "brand new passphrase" });
    assert.equal(next.user.username, "ghost");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt account file is moved aside instead of bricking boot, and sign-ups stay closed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-auth-"));
  try {
    await writeFile(path.join(dir, "users.json"), "{ not json", "utf8");
    const warnings = [];
    const store = new AuthStore({ dir, log: (level, message) => warnings.push(`${level}:${message}`) });
    await store.load();
    // Fail closed: a store that could not be read is not a fresh install.
    assert.equal(store.degraded, true);
    assert.equal(store.hasUsers(), true);
    await assert.rejects(
      () => store.register({ username: "intruder", password: "long enough password" }),
      (error) => error instanceof AuthError && error.status === 503 && error.code === "STORE_DEGRADED",
    );
    assert.ok(warnings.some((line) => line.startsWith("err:")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cookie helpers round-trip and set the expected flags", () => {
  const cookie = serializeCookie(SESSION_COOKIE, "abc+/=", { maxAge: 60, secure: true });
  assert.match(cookie, /^spectre_session=abc%2B%2F%3D/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);

  const parsed = parseCookies("spectre_session=abc%2B%2F%3D; theme=dark; broken");
  assert.equal(parsed.spectre_session, "abc+/=");
  assert.equal(parsed.theme, "dark");
  assert.equal(Object.keys(parsed).length, 2);
});
