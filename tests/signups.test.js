// tests/signups.test.js — HTTP sign-up gate: first account becomes owner, later sign-ups are
// refused by default (public domain safe) and allowed when signups="open".

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";

import { AuthStore } from "../server/auth.js";
import { createAuthRouter } from "../server/auth-routes.js";

/**
 * Boot a throwaway HTTP surface with the auth router mounted.
 * @param {{signups?: "open"|"closed"}} [options]
 */
async function boot({ signups = "closed" } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-signups-"));
  const auth = new AuthStore({ dir });
  await auth.load();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ auth, signups }));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** @param {string} base @param {string} route @param {object} body */
async function post(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

/** @param {string} base */
async function status(base) {
  const res = await fetch(`${base}/api/auth/status`);
  return (await res.json()).data;
}

test("sign-ups close after the owner exists by default", async () => {
  const ctx = await boot({ signups: "closed" });
  try {
    const before = await status(ctx.base);
    assert.equal(before.needsSetup, true);
    assert.equal(before.signupsOpen, true, "first-run setup is open");

    const owner = await post(ctx.base, "/api/auth/register", {
      username: "operator",
      password: "correct horse battery",
    });
    assert.equal(owner.status, 201);
    assert.equal(owner.json.data.user.role, "owner");

    const after = await status(ctx.base);
    assert.equal(after.needsSetup, false);
    assert.equal(after.signupsOpen, false, "public sign-ups closed once the owner exists");

    const stranger = await post(ctx.base, "/api/auth/register", {
      username: "stranger",
      password: "another long password",
    });
    assert.equal(stranger.status, 403);
    assert.equal(stranger.json.code, "SIGNUPS_CLOSED");

    const login = await post(ctx.base, "/api/auth/login", {
      username: "operator",
      password: "correct horse battery",
    });
    assert.equal(login.status, 200, "the existing owner can still sign in");
  } finally {
    await ctx.close();
  }
});

test("signups=open keeps registration open up to the account cap", async () => {
  const ctx = await boot({ signups: "open" });
  try {
    const first = await post(ctx.base, "/api/auth/register", { username: "operator", password: "correct horse battery" });
    assert.equal(first.status, 201);
    const second = await post(ctx.base, "/api/auth/register", { username: "friend", password: "a long second password" });
    assert.equal(second.status, 201);
    assert.equal(second.json.data.user.role, "operator");
    const current = await status(ctx.base);
    assert.equal(current.signupsOpen, true);
    assert.equal(current.needsSetup, false);
  } finally {
    await ctx.close();
  }
});
