// tests/dashboard.test.js — static contract for the dashboard shell: no inline scripts,
// a purely black-and-white stylesheet, and the `[hidden]` rule the auth gate depends on.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { assetVersion, renderAppJs, renderDashboardIndex } from "../server/assets.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(path.join(ROOT, "dashboard", "index.html"), "utf8");
const css = readFileSync(path.join(ROOT, "dashboard", "styles.css"), "utf8");
const js = readFileSync(path.join(ROOT, "dashboard", "app.js"), "utf8");

test("dashboard HTML loads one external module and no inline script", () => {
  const scripts = html.match(/<script\b[^>]*>/gi) || [];
  assert.equal(scripts.length, 1, "exactly one script tag");
  assert.match(scripts[0], /\bsrc="\.\/app\.js"/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "no inline script body");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "no inline event handlers");
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css"/);
});

test("auth gate ids the controller wires are present", () => {
  for (const id of ["auth-screen", "auth-form", "auth-tabs", "auth-login-tab", "auth-register-tab", "auth-username", "auth-password", "auth-confirm", "auth-submit", "auth-error", "auth-note"]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  assert.match(js, /screen\.hidden\s*=\s*true/, "enterApp hides the gate via the hidden attribute");
  assert.match(js, /screen\.hidden\s*=\s*false/, "lockApp shows the gate via the hidden attribute");
});

test("styles.css keeps the [hidden] override so the gate can close", () => {
  // `.auth-screen { display:flex }` beats the UA `[hidden]` rule unless author CSS forces it.
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  assert.match(css, /\.auth-screen\s*\{[^}]*display:\s*flex/);
});

test("served index.html pins content-hashed asset URLs", () => {
  // Cloudflare caps browser cache TTL at 4h regardless of origin `no-cache`, so a stale
  // styles.css/app.js can outlive a deploy unless the URL itself changes.
  const rendered = renderDashboardIndex(path.join(ROOT, "dashboard"));
  const hash = (body) => createHash("sha256").update(body).digest("hex").slice(0, 10);
  assert.match(rendered, new RegExp(`href="\\./styles\\.css\\?v=${hash(css)}"`));
  assert.match(rendered, new RegExp(`src="\\./app\\.js\\?v=${hash(renderAppJs(path.join(ROOT, "dashboard")))}"`), "app.js version hashes the served (stealth-pinned) body");
  assert.match(js, /await import\(stealthVersion \? `\.\/stealth\.js\?v=\$\{stealthVersion\}` : "\.\/stealth\.js"\)/);

  // The app.js hash flips when stealth.js changes — its import URL is pinned inside the body.
  const tmp = path.join(ROOT, "dashboard");
  const before = renderDashboardIndex(tmp);
  assert.match(before, new RegExp(`name="spectre-stealth" content="[0-9a-f]{10}"`), "no placeholder left unrendered");
  assert.match(before, new RegExp(`content="${assetVersion(tmp, "stealth.js")}"`));
  assert.equal(rendered, renderDashboardIndex(path.join(ROOT, "dashboard")), "idempotent");
});

test("flooder auto-answer toggle is wired from the UI to the API", () => {
  assert.match(html, /id="flood-autoanswer"/, "auto-answer switch exists");
  assert.match(html, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="auto-answer flood bots"|aria-label="auto-answer flood bots"/);
  assert.match(js, /function readAutoAnswer\(\)/);
  assert.match(js, /function toggleFloodAutoAnswer\(\)/);
  assert.match(js, /autoAnswer/);
  const floodStart = js.slice(js.indexOf("async function startFlood"), js.indexOf("async function spawnPool"));
  assert.match(floodStart, /autoAnswer/, "startFlood sends the toggle");
  assert.match(js, /\/api\/flood\/start/, "flood start endpoint");
});

test("flooder reaction-spam toggle and side reaction feed are wired from the UI to the API", () => {
  assert.match(html, /id="flood-reactions"/, "reaction spam switch exists");
  assert.match(html, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="spam reactions from flood bots"/);
  assert.match(html, /id="flood-reactions-row"/);
  assert.match(html, /id="reaction-feed"/, "side reaction feed exists");
  assert.match(html, /id="reaction-count"/, "reaction total exists");
  assert.match(html, /id="reaction-rate"/, "director pace readout exists");
  assert.match(html, /id="reaction-empty"/, "reaction feed empty state exists");
  assert.match(js, /function readReactionSpam\(\)/);
  assert.match(js, /function toggleFloodReactions\(\)/);
  assert.match(js, /function renderReactions\(snapshot\)/);
  assert.match(js, /snapshot\.reactions/, "renderReactions reads the director state slice");
  assert.match(js, /"reaction-rate"/, "renderReactions updates the pace readout");
  assert.match(js, /director idle/, "idle readout for the director");
  assert.match(js, /renderReactions, renderLogs/, "reaction feed is part of the render pipeline");
  const floodStart = js.slice(js.indexOf("async function startFlood"), js.indexOf("async function spawnPool"));
  assert.match(floodStart, /reactionSpam/, "startFlood sends the toggle");
  const spawnPool = js.slice(js.indexOf("async function spawnPool"), js.indexOf("function stopFlood"));
  assert.match(spawnPool, /reactionSpam/, "spawnPool sends the toggle");
  assert.match(js, /bind\("flood-reactions", "click", toggleFloodReactions\)/);
  assert.match(js, /bind\("flood-reactions-row", "click"/);
});

test("landing, console tabs, and owner key vault ids exist", () => {
  for (const id of ["landing", "landing-enter", "have-key-link", "console-tabs", "tab-play", "tab-bots", "tab-system", "tab-admin", "panel-play", "panel-bots", "panel-system", "panel-admin", "announcement-bar", "announcement-text", "announcement-dismiss", "account-plan", "licenses-card", "license-plan", "license-count", "license-note", "license-mint", "license-keys", "license-list", "license-empty", "license-stats", "auth-license", "auth-license-field"]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  assert.equal((html.match(/data-panel-tab=/g) || []).length, 4, "four console tabs");
  assert.equal((html.match(/class="panel[ "]/g) || []).length, 4, "four panels");
  assert.match(js, /function setPanel\(name/);
  assert.match(js, /function wireTabs\(\)/);
  assert.match(js, /PANELS = \["play", "bots", "system", "admin"\]/);
});

test("license field, licenseRequired status, and owner admin calls are wired", () => {
  assert.match(js, /authLicenseRequired = status\?\.licenseRequired === true/);
  assert.match(js, /registerBody\.licenseKey = licenseKey/);
  assert.match(js, /function loadLicenses\(\)/);
  assert.match(js, /function mintLicenses\(button\)/);
  assert.match(js, /function revokeLicense\(record\)/);
  assert.match(js, /function renderLicenses\(\)/);
  assert.match(js, /api\("GET", "\/api\/admin\/licenses"\)/);
  assert.match(js, /api\("POST", "\/api\/admin\/licenses"/);
  assert.match(js, /api\("POST", "\/api\/admin\/licenses\/revoke"/);
  assert.match(js, /bind\("auth-license", "input"/);
});

test("stealth disguise: dedicated stylesheet, overlay ids, module, and Kahoot identity swap", () => {
  const stealthJs = readFileSync(path.join(ROOT, "dashboard", "stealth.js"), "utf8");
  const stealthCss = readFileSync(path.join(ROOT, "dashboard", "stealth.css"), "utf8");
  assert.match(html, /<link rel="stylesheet" href="\.\/stealth\.css"/);
  assert.match(html, /id="stealth-btn"/);
  assert.match(html, /id="stealth"\s+class="stealth"\s+hidden/);
  assert.match(js, /await import\(stealthVersion \? `\.\/stealth\.js\?v=\$\{stealthVersion\}` : "\.\/stealth\.js"\)/);
  assert.match(js, /stealth = initStealth\(\(\) => store\.snapshot\)/);
  assert.match(js, /stealth\?\.refresh\(\)/);
  assert.match(stealthJs, /export function initStealth\(getSnapshot\)/);
  assert.match(stealthJs, /document\.title = KAHOOT_TITLE/);
  assert.match(stealthJs, /classList\.add\("stealth-on"\)/);
  assert.match(stealthJs, /classList\.remove\("stealth-on"\)/);
  assert.match(stealthJs, /event\.key === "Escape" && active/);
  assert.match(stealthJs, /id="stealth-exit"/);
  // The disguise sheet carries the real Kahoot palette (purple + the four answer tiles).
  for (const hex of ["#46178f", "#e21b3c", "#1368ce", "#d89e00", "#26890c"]) {
    assert.ok(stealthCss.toLowerCase().includes(hex), `${hex} is in stealth.css`);
  }
  assert.match(stealthCss, /body\.stealth-on \.app/);
  const rendered = renderDashboardIndex(path.join(ROOT, "dashboard"));
  const hash = (body) => createHash("sha256").update(body).digest("hex").slice(0, 10);
  assert.match(rendered, new RegExp(`href="\\./stealth\\.css\\?v=${hash(stealthCss)}"`));
  assert.match(rendered, new RegExp(`<meta name="spectre-stealth" content="${hash(stealthJs)}"`));
  assert.equal(rendered.includes("__STEALTH_VERSION__"), false, "placeholder always replaced");
});

test("styles.css is strictly black and white — every color has r === g === b", () => {
  const hexes = css.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.ok(hexes.length > 20, "palette present");
  for (const hex of hexes) {
    let body = hex.slice(1);
    if (body.length === 3 || body.length === 4) body = body.slice(0, 3).split("").map((c) => c + c).join("");
    if (body.length !== 6) continue;
    const r = body.slice(0, 2).toLowerCase();
    const g = body.slice(2, 4).toLowerCase();
    const b = body.slice(4, 6).toLowerCase();
    assert.ok(r === g && g === b, `${hex} is grayscale`);
  }
  const fns = css.match(/rgba?\([^)]*\)/g) || [];
  for (const fn of fns) {
    const [r, g, b] = (fn.match(/[\d.]+/g) || []).map(Number);
    assert.ok(r === g && g === b, `${fn} is grayscale`);
  }
  assert.doesNotMatch(css, /\b(hsl|hsla|oklch|lab|lch|color-mix)\s*\(/i, "no other color syntaxes");
});

test("paid product shell: landing page, embedded access card, license field, and three console tabs", () => {
  const stealthCss = readFileSync(path.join(ROOT, "dashboard", "stealth.css"), "utf8");
  for (const id of ["landing", "landing-enter", "how", "features", "pricing", "faq", "have-key-link"]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  assert.match(html, /class="landing"/);
  assert.match(css, /body\.auth-locked\s+\.landing\s*\{[^}]*display:\s*block/);
  assert.match(html, /id="auth-screen" class="auth-screen"/);
  const landingAt = html.indexOf('id="landing"');
  const authAt = html.indexOf('id="auth-screen"');
  const appAt = html.indexOf('id="app-shell"');
  assert.ok(landingAt > 0 && authAt > landingAt && authAt < appAt, "access card sits inside the landing hero");
  for (const id of ["auth-license-field", "auth-license"]) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(js, /authLicenseRequired/);
  assert.match(js, /licenseKey/);
  assert.match(js, /licenseRequired/);

  for (const tab of ["play", "bots", "system", "admin"]) {
    assert.match(html, new RegExp(`data-panel-tab="${tab}"`), `tab ${tab} exists`);
    assert.match(html, new RegExp(`data-panel="${tab}"`), `panel ${tab} exists`);
  }
  assert.match(html, /id="console-tabs"/);
  assert.match(js, /function setPanel\(/);
  assert.match(js, /function wireTabs\(/);
  assert.doesNotMatch(html, /<details[^>]*id="advanced"/, "old details wrapper is gone");
  const playPanel = html.slice(html.indexOf('data-panel="play"'), html.indexOf('data-panel="bots"'));
  assert.match(playPanel, /id="target-btn"/);
  assert.match(playPanel, /id="main-join-btn"/);
  const botsPanel = html.slice(html.indexOf('data-panel="bots"'), html.indexOf('data-panel="system"'));
  assert.match(botsPanel, /id="flood-start"/);
  assert.match(botsPanel, /id="reaction-feed"/);
  assert.match(stealthCss, /#46178f/, "disguise sheet keeps the real Kahoot palette out of styles.css");
  assert.match(stealthCss, /#e21b3c/);
  assert.match(stealthCss, /#1368ce/);
  assert.match(stealthCss, /#d89e00/);
  assert.match(stealthCss, /#26890c/);

  const rendered = renderDashboardIndex(path.join(ROOT, "dashboard"));
  assert.match(rendered, new RegExp(`href="\\./stealth\\.css\\?v=`), "stealth.css is cache-busted too");
});

test("disguise button + overlay are wired through stealth.js", () => {
  const stealthJs = readFileSync(path.join(ROOT, "dashboard", "stealth.js"), "utf8");
  assert.match(html, /id="stealth-btn"/);
  assert.match(html, /id="stealth"[^>]*hidden/);
  assert.match(html, /href="\.\/stealth\.css"/);
  assert.match(html, /<meta name="spectre-stealth" content="__STEALTH_VERSION__"/);
  assert.match(js, /const stealthVersion = document\.querySelector\('meta\[name="spectre-stealth"\]'\)/);
  assert.match(js, /initStealth\(\(\) => store\.snapshot\)/);
  assert.match(stealthJs, /export function initStealth\(getSnapshot\)/);
  assert.match(stealthJs, /KAHOOT_TITLE = "Kahoot!"/);
  assert.match(stealthJs, /document\.title = KAHOOT_TITLE/);
  assert.match(stealthJs, /event\.key === "Escape"/);
  assert.match(stealthJs, /stealth-on/);
  assert.match(stealthJs, /id="stealth-exit"/);
  assert.match(stealthJs, /data-shape/);
  assert.match(stealthJs, /id="k-join-pin"/);
  assert.match(stealthJs, /k-join/);
  assert.match(stealthJs, /k-ring|k-timer/);
  // The served app.js (renderAppJs) pins its stealth import; its own ?v= hashes that body.
  const assetsJs = readFileSync(path.join(ROOT, "server", "assets.js"), "utf8");
  const indexJs = readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  assert.match(assetsJs, /export function renderAppJs\(dashboardDir\)/);
  assert.match(assetsJs, /stealth\.js\?v=\$\{stealthVersion\}/);
  assert.match(indexJs, /renderAppJs, renderDashboardIndex/);
  assert.match(indexJs, /app\.get\("\/app\.js",[\s\S]*renderAppJs\(DASHBOARD\)/);
});

test("owner key vault is wired from the UI to /api/admin/licenses", () => {
  for (const id of ["licenses-card", "license-plan", "license-count", "license-note", "license-mint", "license-keys", "license-list", "license-empty", "license-stats", "account-plan"]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  assert.match(js, /function loadLicenses\(/);
  assert.match(js, /function mintLicenses\(/);
  assert.match(js, /function revokeLicense\(/);
  assert.match(js, /\/api\/admin\/licenses/);
  assert.match(js, /\/api\/admin\/licenses\/revoke/);
  assert.match(js, /\["license-mint",/);
});

test("share card: og/twitter meta, canonical, og-card.png served, and X share link", () => {
  assert.match(html, /<link rel="canonical" href="https:\/\/kahoothack\.cv\/" \/>/);
  assert.match(html, /<meta property="og:type" content="website" \/>/);
  assert.match(html, /<meta property="og:url" content="https:\/\/kahoothack\.cv\/" \/>/);
  assert.match(html, /<meta property="og:title" content="SPECTRE — win every Kahoot" \/>/);
  assert.match(html, /<meta property="og:image" content="https:\/\/kahoothack\.cv\/og-card\.png" \/>/);
  assert.match(html, /<meta property="og:image:width" content="1600" \/>/);
  assert.match(html, /<meta property="og:image:height" content="900" \/>/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/kahoothack\.cv\/og-card\.png" \/>/);
  assert.match(html, /class="land-share[^"]*"[^>]*href="https:\/\/twitter\.com\/intent\/tweet\?/);
  const png = readFileSync(path.join(ROOT, "dashboard", "og-card.png"));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "og-card.png is a PNG");
  assert.ok(png.length > 20_000, "og-card.png carries the rendered ad card");
  assert.match(css, /\.land-foot \.land-share/);
});

test("owner admin console + announcement banner are wired", () => {
  for (const id of [
    "announcement-bar", "announcement-level", "announcement-text", "announcement-meta", "announcement-dismiss",
    "admin-broadcast-text", "admin-broadcast-level", "admin-broadcast-send", "admin-broadcast-count",
    "admin-announcements", "admin-announcements-empty", "admin-announcements-clear",
    "admin-stats", "admin-stat-total", "admin-stat-online", "admin-stat-active", "admin-stat-banned", "admin-stat-owners",
    "admin-online", "admin-refresh", "admin-users", "admin-users-empty", "admin-users-count", "admin-ban-reason",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  assert.match(html, /id="tab-admin"[^>]*hidden/, "admin tab starts hidden");
  assert.match(html, /id="panel-admin"[^>]*hidden/, "admin panel starts hidden");
  assert.match(html, /id="announcement-bar"[^>]*hidden/, "announcement banner starts hidden");

  // WS: live broadcasts reach the banner; owner-side denials lock or notify the console.
  assert.match(js, /frame\.type === "announcement"\) handleAnnouncement\(frame\.data\)/);
  assert.match(js, /socketDenied === "banned by owner"\) lockApp\("this account has been banned"\)/);
  assert.match(js, /socketDenied === "kicked by owner"\)/);
  assert.match(js, /lockApp\("session ended by the owner — sign in again"\)/);

  // Owner gating: setPanel refuses admin for non-owners; syncAccount hides the tab; tab open refreshes the roster.
  assert.match(js, /const allowed = name !== "admin" \|\| currentUser\?\.role === "owner"/);
  assert.match(js, /adminTab\.hidden = !isOwner/);
  assert.match(js, /if \(next === "admin" && currentUser\?\.role === "owner"\) \{[\s\S]*?refreshAdmin\(\);/);
  assert.match(js, /if \(currentUser\?\.role === "owner"\) \{\s*loadLicenses\(\);\s*loadAdminUsers\(\);\s*\}[\s\S]*?loadAnnouncements\(\);/);

  for (const fn of [
    "renderAnnouncementBar", "dismissAnnouncement", "handleAnnouncement", "loadAnnouncements", "updateBroadcastCount",
    "sendBroadcast", "renderAdminAnnouncements", "deleteAnnouncement", "clearAnnouncements", "userPlanLabel",
    "renderAdminStats", "renderAdminUsers", "loadAdminUsers", "refreshAdmin", "banUser", "unbanUser", "kickUser",
    "setUserRole", "resetUserPassword", "grantUserLicense", "revokeUserLicense", "deleteUser",
  ]) {
    assert.match(js, new RegExp(`function ${fn}\\(`), `${fn} exists`);
  }
  for (const route of [
    "/api/announcements", "/api/admin/announcements", "/api/admin/announcements/clear", "/api/admin/announcements/",
    "/api/admin/users", "/api/admin/users/ban", "/api/admin/users/unban", "/api/admin/users/kick", "/api/admin/users/role",
    "/api/admin/users/password", "/api/admin/users/license", "/api/admin/users/revoke-license", "/api/admin/users/delete",
  ]) {
    assert.ok(js.includes(`"${route}`) || js.includes(route), `route ${route} referenced`);
  }
  assert.match(js, /\["admin-broadcast-send", \(\) => sendBroadcast\(byId\("admin-broadcast-send"\)\)\]/);
  assert.match(js, /\["admin-announcements-clear", clearAnnouncements\]/);
  assert.match(js, /\["admin-refresh", refreshAdmin\]/);
  assert.match(js, /\["announcement-dismiss", dismissAnnouncement\]/);
  assert.match(js, /bind\("admin-broadcast-text", "input", updateBroadcastCount\)/);

  // fmtWhen must accept the ISO `at` string the server stores (not only epoch ms).
  assert.match(js, /typeof timestamp === "number" \? timestamp : Date\.parse\(String\(timestamp\)\)/);
  assert.match(js, /fmtWhen\(item\.at\)/);
  assert.match(js, /fmtWhen\(Date\.parse\(user\.bannedAt\)\)/);

  // Admin CSS: grayscale tokens only, scoped panel rules, user row grid.
  assert.match(css, /\.announce \{/);
  assert.match(css, /\.announce\[data-level="alert"\]/);
  assert.match(css, /\.panel\[data-panel="admin"\]/);
  assert.match(css, /\.user-row/);
});

test("referral system: invite code field, referral card, and dashboard calls are wired", () => {
  for (const id of [
    "auth-referral-field", "auth-referral", "referral-card", "referral-code", "referral-link",
    "referral-copy-code", "referral-copy-link", "referral-count", "referral-hint", "referral-list", "referral-empty",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  assert.match(html, /id="auth-referral-field"[^>]*class="field hidden"|class="field hidden"[^>]*id="auth-referral-field"/, "referral field starts hidden");

  for (const fn of ["readInviteCode", "referralLink", "renderReferral", "loadReferral"]) {
    assert.match(js, new RegExp(`function ${fn}\\(`), `${fn} exists`);
  }
  assert.match(js, /registerBody\.referralCode = referralCode/);
  assert.match(js, /api\("GET", "\/api\/auth\/referral"\)/);
  assert.match(js, /\["referral-copy-code", \(\) => copyText\(referralView\?\.code \|\| "", "referral code"\)\]/);
  assert.match(js, /\["referral-copy-link", \(\) => copyText\(referralView\?\.code \? referralLink\(referralView\.code\) : "", "invite link"\)\]/);
  assert.match(js, /authReferralInvite = readInviteCode\(\)/);
  assert.match(js, /setAuthMode\(authNeedsSetup \|\| authReferralInvite \? "register" : "login"\)/);
  assert.match(js, /loadAnnouncements\(\);\s*loadReferral\(\);/);
  assert.match(js, /bind\("auth-referral", "input"/);
  assert.match(js, /byId\("auth-referral-field"\)\?\.classList\.toggle\("hidden", !showReferral\)/);
  assert.match(css, /\.referral-code-row/);
  assert.match(css, /\.referral-row\[data-rewarded="true"\]/);
});

test("owner provisioning: create-account card and admin mint-keys card are wired to the API", () => {
  for (const id of [
    "admin-create-card", "admin-create-msg", "admin-create-username", "admin-create-password", "admin-create-display",
    "admin-create-plan", "admin-create-role", "admin-create-btn",
    "admin-keys-card", "admin-keys-stats", "admin-key-plan", "admin-key-count", "admin-key-note", "admin-key-mint", "admin-key-keys",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  }
  // Both cards live inside the owner-only admin panel, not the public vault card.
  const adminPanel = html.slice(html.indexOf('data-panel="admin"'), html.indexOf('id="stealth"'));
  for (const id of ["admin-create-card", "admin-create-username", "admin-create-password", "admin-create-plan", "admin-create-role", "admin-create-btn", "admin-keys-card", "admin-key-plan", "admin-key-count", "admin-key-mint", "admin-key-keys"]) {
    assert.match(adminPanel, new RegExp(`id="${id}"`), `#${id} sits in the admin panel`);
  }
  assert.match(adminPanel, /id="admin-create-plan"[\s\S]*?<option value="lifetime" selected>/, "create-account defaults to lifetime access");
  assert.match(adminPanel, /id="admin-create-role"[\s\S]*?<option value="operator" selected>/, "role defaults to operator");
  assert.match(adminPanel, /id="admin-key-keys"[^>]*hidden/, "minted keys output starts hidden");
  assert.match(html, /id="admin-create-password"[^>]*placeholder="min 6 characters"/);

  // JS: functions, route, click map, enter-to-submit.
  for (const fn of ["syncAdminPlanSelects", "createAdminUser", "mintAdminKeys"]) {
    assert.match(js, new RegExp(`function ${fn}\\(`), `${fn} exists`);
  }
  assert.match(js, /function showMintedKeys\(keys, hostId = "license-keys"\)/);
  assert.match(js, /api\("POST", "\/api\/admin\/users\/create"/);
  assert.match(js, /api\("POST", "\/api\/admin\/licenses", \{ plan, count, note \}\)/);
  assert.match(js, /\["admin-create-btn", \(\) => createAdminUser\(byId\("admin-create-btn"\)\)\]/);
  assert.match(js, /\["admin-key-mint", \(\) => mintAdminKeys\(byId\("admin-key-mint"\)\)\]/);
  assert.match(js, /bind\("admin-create-username", "keydown"/);
  assert.match(js, /bind\("admin-create-password", "keydown"/);
  assert.match(js, /showMintedKeys\(Array\.isArray\(data\?\.keys\) \? data\.keys : \[\], "admin-key-keys"\)/);
  assert.match(js, /setText\("admin-create-msg", label\)/);
  assert.match(js, /body = \{ username, password, plan, role \}/);
  assert.match(js, /syncAdminPlanSelects\(\)/);
  assert.match(js, /ADMIN_PLAN_FALLBACK = \[[\s\S]*?id: "lifetime"[\s\S]*?days: null/);

  // CSS: three-column form on desktop, collapsing with the other owner forms.
  assert.match(css, /\.admin-create-form \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/);
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.admin-create-form \{ grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\); \}/);
  assert.match(css, /@media \(max-width: 560px\) \{[\s\S]*?\.admin-create-form \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});

test("premium motion: restrained keyframes, reduced-motion gate, no extra tabs or ids", () => {
  // The global reduce rule stays intact and zeroes every transition/animation.
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ animation-duration: 0\.001ms !important;/);
  // Decorative loops only run inside a no-preference block.
  const gateAt = css.indexOf("@media (prefers-reduced-motion: no-preference)");
  assert.ok(gateAt > 0, "no-preference motion gate exists");
  const gated = css.slice(gateAt);
  for (const name of ["rise-in", "view-rise", "panel-in", "faq-in", "specimen-sweep", "status-pulse", "dot-breathe"]) {
    assert.match(css, new RegExp(`@keyframes ${name} \\{`), `${name} keyframes present`);
  }
  assert.match(gated, /\.land-copy > \* \{ animation: rise-in/);
  assert.match(gated, /\.specimen-bar i::after/);
  assert.match(gated, /animation-timeline: view\(\)/);
  assert.match(gated, /scroll-behavior: smooth/);
  assert.match(css, /\.panel\.active \{ animation: panel-in/);
  assert.match(css, /\.specimen:hover \{ transform: translate\(-2px, -2px\)/);
  assert.match(css, /\.price-col:hover \{ transform: translateY\(-4px\)/);
  // The pass adds no tabs, panels, or inline script surface.
  assert.equal((html.match(/data-panel-tab=/g) || []).length, 4, "still four console tabs");
  assert.equal((html.match(/class="panel[ "]/g) || []).length, 4, "still four panels");
});
