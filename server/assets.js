// server/assets.js — renders dashboard/index.html with content-hashed asset URLs.
// Cloudflare's browser-cache TTL (max-age=14400) keeps an old styles.css/app.js in
// visitors' browsers even though the origin sends `no-cache`. A content hash in the
// query string makes every edit a brand-new URL, so a stale cache entry can never
// shadow the shipped file (the red sign-in gate was exactly that stale entry).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/** Assets referenced from index.html that must be cache-busted on every change. */
const VERSIONED_ASSETS = ["styles.css", "stealth.css", "app.js"];

/**
 * app.js as served: its static import of ./stealth.js is pinned to stealth.js's own
 * content hash, because that import sits on a stable URL that Cloudflare would otherwise
 * hold for up to 4h after stealth.js changes.
 */
export function renderAppJs(dashboardDir) {
  const source = readFileSync(path.join(dashboardDir, "app.js"), "utf8");
  const stealthVersion = assetVersion(dashboardDir, "stealth.js");
  return source.replaceAll('from "./stealth.js"', `from "./stealth.js?v=${stealthVersion}"`);
}

/** Bytes actually served for a dashboard asset (app.js is transformed on the way out). */
function assetBody(dashboardDir, name) {
  if (name === "app.js") return Buffer.from(renderAppJs(dashboardDir), "utf8");
  return readFileSync(path.join(dashboardDir, name));
}

/** Short content hash of the served dashboard file — changes whenever the bytes change. */
export function assetVersion(dashboardDir, name) {
  return createHash("sha256").update(assetBody(dashboardDir, name)).digest("hex").slice(0, 10);
}

/**
 * Read dashboard/index.html and pin `./styles.css`, `./stealth.css` and `./app.js` to
 * `?v=<hash>`. Any pre-existing query string is replaced, so the function is idempotent.
 */
export function renderDashboardIndex(dashboardDir) {
  let html = readFileSync(path.join(dashboardDir, "index.html"), "utf8");
  for (const name of VERSIONED_ASSETS) {
    const version = assetVersion(dashboardDir, name);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(\\./${escaped})(?:\\?[^"'\\s>]*)?(?=["'\\s>])`, "g");
    html = html.replace(pattern, `$1?v=${version}`);
  }
  // stealth.js is imported dynamically (not a tag), so its hash rides in a meta tag.
  html = html.replaceAll("__STEALTH_VERSION__", assetVersion(dashboardDir, "stealth.js"));
  return html;
}
