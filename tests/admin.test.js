// tests/admin.test.js — owner admin console: broadcasts, bans, kicks, roles,
// password resets, plan grants, and the owner-only guard on every admin route.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";

import { AuthError, AuthStore } from "../server/auth.js";
import {
  ANNOUNCEMENT_MAX,
  ANNOUNCEMENT_TEXT_MAX,
  AnnouncementError,
  AnnouncementStore,
  validateAnnouncementLevel,
  validateAnnouncementText,
} from "../server/announcements.js";
import { LicenseStore } from "../server/licenses.js";
import { SpectreStore } from "../server/state.js";
import { createRouter } from "../server/routes.js";

const OWNER_PASSWORD = "owner-passphrase-1";
const OPERATOR_PASSWORD = "operator-passphrase-1";

/** Spin up a temp data dir + auth store with an owner and one operator. */
async function freshAuth() {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-admin-auth-"));
  const auth = new AuthStore({ dir });
  await auth.load();
  const owner = await auth.register({ username: "elias", password: OWNER_PASSWORD, displayName: "Elias" });
  const operator = await auth.register({ username: "buyer", password: OPERATOR_PASSWORD, displayName: "Buyer" });
  return {
    dir,
    auth,
    owner,
    operator,
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------------------------------------ store units */

test("AnnouncementStore validates text/level, keeps newest first, caps at 50, and persists", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-announce-"));
  try {
    assert.equal(validateAnnouncementText("  hello \r\nworld  "), "hello \nworld");
    assert.throws(() => validateAnnouncementText("   "), (error) => error instanceof AnnouncementError && error.status === 400);
    assert.throws(() => validateAnnouncementText("x".repeat(ANNOUNCEMENT_TEXT_MAX + 1)), (error) => error.status === 400);
    assert.throws(() => validateAnnouncementText(42), (error) => error.status === 400);
    assert.equal(validateAnnouncementLevel(undefined), "info");
    assert.equal(validateAnnouncementLevel("alert"), "alert");
    assert.throws(() => validateAnnouncementLevel("loud"), (error) => error.status === 400);

    const persisted = [];
    const store = new AnnouncementStore({ dir, onPersist: (name) => persisted.push(name) });
    await store.load();
    assert.deepEqual(store.list(), []);
    assert.equal(store.latest(), null);

    const first = await store.publish({ text: "first notice", by: "elias" });
    const second = await store.publish({ text: "second notice", level: "alert", by: "elias" });
    assert.match(first.id, /^[0-9a-f]{16}$/);
    assert.equal(second.level, "alert");
    assert.ok(Number.isFinite(Date.parse(second.at)));
    assert.deepEqual(store.list().map((item) => item.id), [second.id, first.id], "newest first");
    assert.equal(store.latest().id, second.id);
    assert.ok(persisted.includes("announcements.json"), "onPersist fires so state-sync mirrors the file");

    for (let index = 0; index < ANNOUNCEMENT_MAX + 5; index += 1) {
      await store.publish({ text: `bulk ${index}`, by: "elias" });
    }
    const list = store.list();
    assert.equal(list.length, ANNOUNCEMENT_MAX);
    assert.equal(list[0].text, `bulk ${ANNOUNCEMENT_MAX + 4}`, "newest stays on top");
    assert.equal(list.some((item) => item.id === first.id), false, "oldest rolled off");

    const reloaded = new AnnouncementStore({ dir });
    await reloaded.load();
    assert.equal(reloaded.list().length, ANNOUNCEMENT_MAX);
    assert.equal(reloaded.latest().text, `bulk ${ANNOUNCEMENT_MAX + 4}`);

    const doomed = await reloaded.publish({ text: "delete me" });
    const removed = await reloaded.remove(doomed.id);
    assert.equal(removed.id, doomed.id);
    await assert.rejects(() => reloaded.remove("missing-id"), (error) => error instanceof AnnouncementError && error.status === 404);

    // 50 capped → publish rolls the oldest off (still 50) → remove one leaves 49.
    const cleared = await reloaded.clear();
    assert.equal(cleared, ANNOUNCEMENT_MAX - 1);
    assert.deepEqual(reloaded.list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ban refuses login with 403 ACCOUNT_BANNED, drops sessions, and survives a reload", async () => {
  const { dir, auth, owner, operator, cleanup } = await freshAuth();
  try {
    assert.equal(owner.user.role, "owner");
    assert.equal(operator.user.role, "operator");
    const token = operator.session.token;
    assert.equal(auth.authenticate(token)?.username, "buyer");

    const banned = await auth.ban(operator.user.id, { reason: "  sharing keys  ", by: "elias" });
    assert.equal(banned.banned, true);
    assert.equal(banned.bannedReason, "sharing keys");
    assert.ok(banned.bannedAt);
    assert.equal(auth.authenticate(token), null, "existing session is dropped");

    await assert.rejects(
      () => auth.login({ username: "buyer", password: OPERATOR_PASSWORD }),
      (error) => error instanceof AuthError && error.status === 403 && error.code === "ACCOUNT_BANNED",
    );
    await assert.rejects(
      () => auth.login({ username: "buyer", password: "wrong-password-here" }),
      (error) => error.status === 401,
      "a wrong password still reads as a normal miss",
    );

    // A fresh store reads the ban back from users.json.
    const reloaded = new AuthStore({ dir });
    await reloaded.load();
    const persisted = reloaded.findById(operator.user.id);
    assert.equal(persisted.banned, true);
    assert.equal(persisted.bannedReason, "sharing keys");
    assert.equal("hash" in persisted, false, "public projection hides secrets");
    await assert.rejects(
      () => reloaded.login({ username: "buyer", password: OPERATOR_PASSWORD }),
      (error) => error.code === "ACCOUNT_BANNED",
    );

    const lifted = await reloaded.unban(operator.user.id);
    assert.equal(lifted.banned, false);
    assert.equal(lifted.bannedAt, null);
    assert.equal(lifted.bannedReason, null);
    const back = await reloaded.login({ username: "buyer", password: OPERATOR_PASSWORD });
    assert.equal(back.user.username, "buyer");
    assert.equal(back.user.banned, false);

    await assert.rejects(() => reloaded.ban("missing-id"), (error) => error.status === 404);
    await assert.rejects(() => reloaded.unban("missing-id"), (error) => error.status === 404);
  } finally {
    await cleanup();
  }
});

test("roles guard the last owner; admin password reset and license changes take effect at once", async () => {
  const { auth, owner, operator, cleanup } = await freshAuth();
  try {
    await assert.rejects(() => auth.setRole(operator.user.id, "admin"), (error) => error.code === "INVALID_ROLE");
    await assert.rejects(() => auth.setRole(owner.user.id, "operator"), (error) => error.code === "LAST_OWNER");
    await assert.rejects(() => auth.setRole("missing-id", "operator"), (error) => error.status === 404);

    const promoted = await auth.setRole(operator.user.id, "owner");
    assert.equal(promoted.role, "owner");
    const demoted = await auth.setRole(owner.user.id, "operator");
    assert.equal(demoted.role, "operator");
    // Now buyer is the only owner — demoting them must fail.
    await assert.rejects(() => auth.setRole(operator.user.id, "operator"), (error) => error.code === "LAST_OWNER");

    // Password reset: min length, username equality, session revocation.
    const live = await auth.login({ username: "buyer", password: OPERATOR_PASSWORD });
    await assert.rejects(() => auth.adminSetPassword(operator.user.id, "short"), (error) => error.status === 400);
    await assert.rejects(() => auth.adminSetPassword(operator.user.id, "BUYER"), (error) => error.status === 400);
    await auth.adminSetPassword(operator.user.id, "brand-new-secret-9");
    assert.equal(auth.authenticate(live.session.token), null, "reset signs every session out");
    await assert.rejects(() => auth.login({ username: "buyer", password: OPERATOR_PASSWORD }), (error) => error.status === 401);
    const after = await auth.login({ username: "buyer", password: "brand-new-secret-9" });
    assert.equal(after.user.username, "buyer");

    // License grant → active; revoke → inactive.
    const granted = await auth.setLicense(operator.user.id, { plan: "lifetime", days: null, expiresAt: null, keyPrefix: "admin-grant", revoked: false });
    assert.equal(LicenseStore.entitlement(granted).active, true);
    const revoked = await auth.setLicense(operator.user.id, { ...granted.license, revoked: true });
    assert.equal(LicenseStore.entitlement(revoked).active, false);

    assert.equal(await auth.removeUser(operator.user.id), true);
    assert.equal(auth.findById(operator.user.id), null);
    assert.equal(auth.authenticate(after.session.token), null, "removal drops sessions");
    assert.equal(await auth.removeUser(operator.user.id), false);
  } finally {
    await cleanup();
  }
});

/* -------------------------------------------------------------- http routes */

async function boot() {
  const dir = await mkdtemp(path.join(tmpdir(), "spectre-admin-http-"));
  const auth = new AuthStore({ dir });
  await auth.load();
  const licenses = new LicenseStore({ dir });
  await licenses.load();
  const announcements = new AnnouncementStore({ dir });
  await announcements.load();
  const store = new SpectreStore();

  const owner = await auth.register({ username: "elias", password: OWNER_PASSWORD, displayName: "Elias" });
  const operator = await auth.register({ username: "buyer", password: OPERATOR_PASSWORD, displayName: "Buyer" });

  const hub = {
    online: new Set(),
    broadcasts: [],
    kicks: [],
    onlineUserIds() { return Array.from(this.online); },
    kickUser(userId, reason) {
      this.kicks.push({ userId, reason });
      this.online.delete(userId);
      return 1;
    },
    broadcastAnnouncement(item) { this.broadcasts.push(item); },
  };

  const app = express();
  app.use(express.json());
  // Stand-in for index.js's session middleware: x-test-session carries a real session token.
  app.use("/api", (req, _res, next) => {
    req.user = auth.authenticate(req.headers["x-test-session"]);
    next();
  });
  app.use("/api", createRouter({ store, engine: {}, config: {}, licenses, auth, access: "license", announcements, adminHub: hub }));

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    auth,
    announcements,
    hub,
    owner: { id: owner.user.id, token: owner.session.token },
    operator: { id: operator.user.id, token: operator.session.token },
    async call(method, route, { token, body } = {}) {
      const headers = {};
      if (token) headers["x-test-session"] = token;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetch(`${base}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, json: await response.json() };
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("owner broadcasts over HTTP; every signed-in user reads them; operator is refused", async () => {
  const ctx = await boot();
  try {
    const forbidden = await ctx.call("POST", "/api/admin/announcements", { token: ctx.operator.token, body: { text: "not allowed" } });
    assert.equal(forbidden.status, 403);
    assert.match(forbidden.json.error, /owner account required/);

    const anonymous = await ctx.call("POST", "/api/admin/announcements", { body: { text: "nope" } });
    assert.equal(anonymous.status, 403);

    const sent = await ctx.call("POST", "/api/admin/announcements", {
      token: ctx.owner.token,
      body: { text: "  maintenance in 10 minutes  ", level: "alert" },
    });
    assert.equal(sent.status, 201);
    const item = sent.json.data.announcement;
    assert.equal(item.text, "maintenance in 10 minutes");
    assert.equal(item.level, "alert");
    assert.equal(item.by, "elias");
    assert.equal(ctx.hub.broadcasts.length, 1, "live broadcast fires once");
    assert.equal(ctx.hub.broadcasts[0].id, item.id);

    const empty = await ctx.call("POST", "/api/admin/announcements", { token: ctx.owner.token, body: { text: "   " } });
    assert.equal(empty.status, 400);
    const tooLong = await ctx.call("POST", "/api/admin/announcements", { token: ctx.owner.token, body: { text: "x".repeat(ANNOUNCEMENT_TEXT_MAX + 1) } });
    assert.equal(tooLong.status, 400);
    const badLevel = await ctx.call("POST", "/api/admin/announcements", { token: ctx.owner.token, body: { text: "hi", level: "loud" } });
    assert.equal(badLevel.status, 400);

    const asOperator = await ctx.call("GET", "/api/announcements", { token: ctx.operator.token });
    assert.equal(asOperator.status, 200);
    assert.equal(asOperator.json.data.announcements[0].id, item.id, "operator sees the live broadcast history");

    const history = await ctx.call("GET", "/api/admin/announcements", { token: ctx.owner.token });
    assert.equal(history.status, 200);
    assert.equal(history.json.data.latest.id, item.id);
    assert.equal(history.json.data.announcements.length, 1);

    const opDelete = await ctx.call("DELETE", `/api/admin/announcements/${item.id}`, { token: ctx.operator.token });
    assert.equal(opDelete.status, 403);
    const removed = await ctx.call("DELETE", `/api/admin/announcements/${item.id}`, { token: ctx.owner.token });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.data.announcement.id, item.id);
    const again = await ctx.call("DELETE", `/api/admin/announcements/${item.id}`, { token: ctx.owner.token });
    assert.equal(again.status, 404);

    await ctx.call("POST", "/api/admin/announcements", { token: ctx.owner.token, body: { text: "one" } });
    await ctx.call("POST", "/api/admin/announcements", { token: ctx.owner.token, body: { text: "two" } });
    const cleared = await ctx.call("POST", "/api/admin/announcements/clear", { token: ctx.owner.token, body: {} });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.data.cleared, 2);
    const emptyList = await ctx.call("GET", "/api/announcements", { token: ctx.operator.token });
    assert.deepEqual(emptyList.json.data.announcements, []);
  } finally {
    await ctx.close();
  }
});

test("owner manages accounts over HTTP: list, ban/unban, kick, role, password, plan, delete", async () => {
  const ctx = await boot();
  try {
    const opList = await ctx.call("GET", "/api/admin/users", { token: ctx.operator.token });
    assert.equal(opList.status, 403);

    ctx.hub.online.add(ctx.operator.id);
    const listed = await ctx.call("GET", "/api/admin/users", { token: ctx.owner.token });
    assert.equal(listed.status, 200);
    const users = listed.json.data.users;
    assert.equal(users.length, 2);
    const opRow = users.find((user) => user.id === ctx.operator.id);
    assert.equal(opRow.online, true);
    assert.equal(opRow.banned, false);
    assert.deepEqual(listed.json.data.stats, { total: 2, owners: 1, banned: 0, online: 1, activeLicenses: 0 });

    // Self-protection and owner-target guards.
    const selfBan = await ctx.call("POST", "/api/admin/users/ban", { token: ctx.owner.token, body: { id: ctx.owner.id } });
    assert.equal(selfBan.status, 400);
    const selfDelete = await ctx.call("POST", "/api/admin/users/delete", { token: ctx.owner.token, body: { id: ctx.owner.id } });
    assert.equal(selfDelete.status, 400);
    const selfRole = await ctx.call("POST", "/api/admin/users/role", { token: ctx.owner.token, body: { id: ctx.owner.id, role: "operator" } });
    assert.equal(selfRole.status, 400);
    const selfPassword = await ctx.call("POST", "/api/admin/users/password", { token: ctx.owner.token, body: { id: ctx.owner.id, password: "another-secret-1" } });
    assert.equal(selfPassword.status, 400);
    const missing = await ctx.call("POST", "/api/admin/users/ban", { token: ctx.owner.token, body: { id: "missing-id" } });
    assert.equal(missing.status, 404);

    // Ban: flag set, live socket cut, session dead, login refused with 403.
    const banned = await ctx.call("POST", "/api/admin/users/ban", { token: ctx.owner.token, body: { id: ctx.operator.id, reason: "abuse" } });
    assert.equal(banned.status, 200);
    assert.equal(banned.json.data.user.banned, true);
    assert.equal(banned.json.data.user.bannedReason, "abuse");
    assert.equal(banned.json.data.kicked, 1);
    assert.deepEqual(ctx.hub.kicks.at(-1), { userId: ctx.operator.id, reason: "banned by owner" });
    assert.equal(ctx.auth.authenticate(ctx.operator.token), null);
    await assert.rejects(
      () => ctx.auth.login({ username: "buyer", password: OPERATOR_PASSWORD }),
      (error) => error.status === 403 && error.code === "ACCOUNT_BANNED",
    );

    // Unban lets the account back in.
    const unbanned = await ctx.call("POST", "/api/admin/users/unban", { token: ctx.owner.token, body: { id: ctx.operator.id } });
    assert.equal(unbanned.status, 200);
    assert.equal(unbanned.json.data.user.banned, false);
    const relogin = await ctx.auth.login({ username: "buyer", password: OPERATOR_PASSWORD });
    const operatorToken = relogin.session.token;

    // Kick cuts sockets without touching the account.
    const kicked = await ctx.call("POST", "/api/admin/users/kick", { token: ctx.owner.token, body: { id: ctx.operator.id } });
    assert.equal(kicked.status, 200);
    assert.equal(kicked.json.data.kicked, 1);
    assert.deepEqual(ctx.hub.kicks.at(-1), { userId: ctx.operator.id, reason: "kicked by owner" });
    assert.ok(ctx.auth.authenticate(operatorToken), "kick leaves the session valid");

    // Roles: promote, invalid role, demote back.
    const promoted = await ctx.call("POST", "/api/admin/users/role", { token: ctx.owner.token, body: { id: ctx.operator.id, role: "owner" } });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.json.data.user.role, "owner");
    const invalidRole = await ctx.call("POST", "/api/admin/users/role", { token: ctx.owner.token, body: { id: ctx.operator.id, role: "root" } });
    assert.equal(invalidRole.status, 400);
    const demoted = await ctx.call("POST", "/api/admin/users/role", { token: ctx.owner.token, body: { id: ctx.operator.id, role: "operator" } });
    assert.equal(demoted.status, 200);
    assert.equal(demoted.json.data.user.role, "operator");

    // Password reset: short rejected, valid cuts sessions and rotates the hash.
    const short = await ctx.call("POST", "/api/admin/users/password", { token: ctx.owner.token, body: { id: ctx.operator.id, password: "123" } });
    assert.equal(short.status, 400);
    const reset = await ctx.call("POST", "/api/admin/users/password", { token: ctx.owner.token, body: { id: ctx.operator.id, password: "reset-secret-99" } });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.data.kicked, 1);
    assert.deepEqual(ctx.hub.kicks.at(-1), { userId: ctx.operator.id, reason: "password reset by owner" });
    assert.equal(ctx.auth.authenticate(operatorToken), null, "old session signed out");
    await assert.rejects(() => ctx.auth.login({ username: "buyer", password: OPERATOR_PASSWORD }), (error) => error.status === 401);
    await ctx.auth.login({ username: "buyer", password: "reset-secret-99" });

    // Plan grant: bad plan rejected, lifetime active, week dated, revoke cuts the socket.
    const badPlan = await ctx.call("POST", "/api/admin/users/license", { token: ctx.owner.token, body: { id: ctx.operator.id, plan: "forever" } });
    assert.equal(badPlan.status, 400);
    const granted = await ctx.call("POST", "/api/admin/users/license", { token: ctx.owner.token, body: { id: ctx.operator.id, plan: "lifetime" } });
    assert.equal(granted.status, 200);
    assert.equal(granted.json.data.user.license.plan, "lifetime");
    assert.equal(granted.json.data.user.license.expiresAt, null);
    assert.equal(granted.json.data.user.license.keyPrefix, "admin-grant");
    assert.equal(LicenseStore.entitlement(granted.json.data.user).active, true);

    const week = await ctx.call("POST", "/api/admin/users/license", { token: ctx.owner.token, body: { id: ctx.operator.id, plan: "week" } });
    assert.equal(week.status, 200);
    const expires = Date.parse(week.json.data.user.license.expiresAt);
    assert.ok(expires > Date.now() + 6.9 * 86_400_000 && expires < Date.now() + 7.1 * 86_400_000, "7-day expiry");

    const revoked = await ctx.call("POST", "/api/admin/users/revoke-license", { token: ctx.owner.token, body: { id: ctx.operator.id } });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.data.user.license.revoked, true);
    assert.equal(revoked.json.data.kicked, 1);
    assert.deepEqual(ctx.hub.kicks.at(-1), { userId: ctx.operator.id, reason: "license revoked by owner" });
    const noLicense = await ctx.call("POST", "/api/admin/users/revoke-license", { token: ctx.owner.token, body: { id: ctx.owner.id } });
    assert.equal(noLicense.status, 400);

    // Delete: removed from the store, sockets cut, username free again.
    const deleted = await ctx.call("POST", "/api/admin/users/delete", { token: ctx.owner.token, body: { id: ctx.operator.id } });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.data.deleted, true);
    assert.equal(deleted.json.data.kicked, 1);
    assert.deepEqual(ctx.hub.kicks.at(-1), { userId: ctx.operator.id, reason: "account removed by owner" });
    assert.equal(ctx.auth.findById(ctx.operator.id), null);
    const afterDelete = await ctx.call("GET", "/api/admin/users", { token: ctx.owner.token });
    assert.equal(afterDelete.json.data.users.length, 1);
  } finally {
    await ctx.close();
  }
});

test("owner mints an account that already has access: default lifetime, plan/days/role options, validation", async () => {
  const ctx = await boot();
  try {
    // Guards: anonymous and operator callers are refused.
    const anonymous = await ctx.call("POST", "/api/admin/users/create", { body: { username: "ghost", password: "ghost-secret-1" } });
    assert.equal(anonymous.status, 403);
    const asOperator = await ctx.call("POST", "/api/admin/users/create", { token: ctx.operator.token, body: { username: "ghost", password: "ghost-secret-1" } });
    assert.equal(asOperator.status, 403);
    assert.match(asOperator.json.error, /owner account required/);
    assert.equal(ctx.auth.listUsers().some((user) => user.username === "ghost"), false, "refused calls create nothing");

    // Happy path: plan omitted → lifetime access snapshot attached at creation, no session minted.
    const created = await ctx.call("POST", "/api/admin/users/create", {
      token: ctx.owner.token,
      body: { username: "guest", password: "guest-pass-1", displayName: "Guest One" },
    });
    assert.equal(created.status, 201);
    const user = created.json.data.user;
    assert.equal(user.username, "guest");
    assert.equal(user.displayName, "Guest One");
    assert.equal(user.role, "operator");
    assert.equal(user.banned, false);
    assert.deepEqual(user.license, { plan: "lifetime", days: null, expiresAt: null, keyPrefix: "admin-create", revoked: false });
    assert.equal(LicenseStore.entitlement(user).active, true, "account has access the moment it exists");
    assert.equal(created.json.data.session, undefined, "the owner is not signed in as the new account");
    assert.equal(ctx.auth.authenticate(ctx.owner.token)?.username, "elias", "owner session untouched");

    // The holder can sign in with the credentials the owner hands over.
    const login = await ctx.auth.login({ username: "guest", password: "guest-pass-1" });
    assert.equal(login.user.id, user.id);
    assert.equal(login.user.license.plan, "lifetime");
    assert.equal(LicenseStore.entitlement(login.user).active, true);

    // Plan options: week → dated 7 days out; month with explicit days override; lifetime ignores days.
    const week = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "weeker", password: "weeker-pass-1", plan: "week" } });
    assert.equal(week.status, 201);
    assert.equal(week.json.data.user.license.plan, "week");
    assert.equal(week.json.data.user.license.days, 7);
    const weekExpires = Date.parse(week.json.data.user.license.expiresAt);
    assert.ok(weekExpires > Date.now() + 6.9 * 86_400_000 && weekExpires < Date.now() + 7.1 * 86_400_000, "7-day expiry");
    assert.equal(LicenseStore.entitlement(week.json.data.user).active, true);
    assert.equal(week.json.data.user.displayName, "weeker", "displayName defaults to the handle");

    const shortMonth = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "shorty", password: "shorty-pass-1", plan: "month", days: 3 } });
    assert.equal(shortMonth.status, 201);
    assert.equal(shortMonth.json.data.user.license.days, 3);
    const shortExpires = Date.parse(shortMonth.json.data.user.license.expiresAt);
    assert.ok(shortExpires > Date.now() + 2.9 * 86_400_000 && shortExpires < Date.now() + 3.1 * 86_400_000, "days override wins");

    const lifetimeWithDays = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "forever", password: "forever-pass-1", plan: "lifetime", days: 5 } });
    assert.equal(lifetimeWithDays.status, 201);
    assert.equal(lifetimeWithDays.json.data.user.license.expiresAt, null, "lifetime never expires");
    assert.equal(lifetimeWithDays.json.data.user.license.days, null);

    // Owner role can be granted at creation and the account can act as owner immediately.
    const secondOwner = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "partner", password: "partner-pass-1", role: "owner" } });
    assert.equal(secondOwner.status, 201);
    assert.equal(secondOwner.json.data.user.role, "owner");
    const partnerLogin = await ctx.auth.login({ username: "partner", password: "partner-pass-1" });
    const roster = await ctx.call("GET", "/api/admin/users", { token: partnerLogin.session.token });
    assert.equal(roster.status, 200, "created owner opens owner routes");
    assert.equal(roster.json.data.users.length, 7, "elias + buyer + 5 created");
    assert.equal(roster.json.data.stats.activeLicenses, 5, "every created account is active");
    assert.equal(roster.json.data.stats.owners, 2);

    // Validation: duplicates, unknown plan, unknown role, short password, bad username, bad days.
    const duplicate = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "guest", password: "another-pass-1" } });
    assert.equal(duplicate.status, 409);
    const badPlan = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "nobody1", password: "nobody-pass-1", plan: "forever" } });
    assert.equal(badPlan.status, 400);
    const badRole = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "nobody2", password: "nobody-pass-2", role: "root" } });
    assert.equal(badRole.status, 400);
    const shortPassword = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "nobody3", password: "12345" } });
    assert.equal(shortPassword.status, 400);
    const sameAsName = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "nobody4", password: "NOBODY4" } });
    assert.equal(sameAsName.status, 400);
    const badUsername = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "A!", password: "nobody-pass-5" } });
    assert.equal(badUsername.status, 400);
    const badDays = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "nobody6", password: "nobody-pass-6", plan: "month", days: 0 } });
    assert.equal(badDays.status, 400);
    const tooManyDays = await ctx.call("POST", "/api/admin/users/create", { token: ctx.owner.token, body: { username: "nobody7", password: "nobody-pass-7", plan: "month", days: 4000 } });
    assert.equal(tooManyDays.status, 400);
    const rejected = ctx.auth.listUsers().filter((entry) => entry.username.startsWith("nobody") || entry.username === "nobody4");
    assert.deepEqual(rejected, [], "rejected creates leave no account behind");

    // The created account flows through the existing owner routes (re-grant plan, delete).
    const regrant = await ctx.call("POST", "/api/admin/users/license", { token: ctx.owner.token, body: { id: user.id, plan: "month" } });
    assert.equal(regrant.status, 200);
    assert.equal(regrant.json.data.user.license.plan, "month");
    const deleted = await ctx.call("POST", "/api/admin/users/delete", { token: ctx.owner.token, body: { id: user.id } });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.data.deleted, true);
  } finally {
    await ctx.close();
  }
});
