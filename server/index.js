// server/index.js — SPECTRE HTTP + WebSocket entrypoint.
// Serves the dashboard, the JSON API, and the live state socket; boots demo mode with --demo.
// Auth is on by default; --no-auth (or SPECTRE_AUTH=off) is the explicit local-trust escape hatch.

import express from "express";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

import { SpectreStore } from "./state.js";
import { loadConfig, resolveDataDir } from "./config.js";
import { SpectreEngine } from "./engine.js";
import { resolveReplayDir } from "./kahoot/persist.js";
import { createRouter } from "./routes.js";
import { renderAppJs, renderDashboardIndex } from "./assets.js";
import { AuthStore, SESSION_COOKIE, parseCookies } from "./auth.js";
import { createAuthRouter } from "./auth-routes.js";
import { LICENSE_PLANS, LicenseStore } from "./licenses.js";
import { AnnouncementStore } from "./announcements.js";
import { createStateSync } from "./state-sync.js";
import { createPayments } from "./payments.js";
import { createPayRouter } from "./pay-routes.js";
import {
  createRateLimiter,
  isAllowedOrigin,
  requireJsonBody,
  requireSameOrigin,
  securityHeaders,
} from "./security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DASHBOARD = path.join(ROOT, "dashboard");
const DATA = resolveDataDir(ROOT);
const VERSION = "1.2.11";

const argv = process.argv.slice(2);
const demoMode = argv.includes("--demo");
const authDisabled = argv.includes("--no-auth") || String(process.env.SPECTRE_AUTH || "").toLowerCase() === "off";
// Closed by default: the first account is the owner; after that HTTP sign-ups are refused.
// SPECTRE_SIGNUPS=open re-enables open registration up to the store's 20-account cap.
const signups = String(process.env.SPECTRE_SIGNUPS || "").toLowerCase() === "open" ? "open" : "closed";
// Who may create an account after the owner exists:
//   license (default) — only a valid unused key from the owner's key vault (paid product)
//   open              — anyone, up to the 20-account cap (SPECTRE_SIGNUPS=open alias)
//   closed            — nobody; no key can open the door
const accessRaw = String(process.env.SPECTRE_ACCESS || "").toLowerCase();
const access = ["license", "open", "closed"].includes(accessRaw) ? accessRaw : signups === "open" ? "open" : "license";
// Behind Render / a TLS reverse proxy, trust exactly one hop so req.ip and `req.secure`
// read the real client instead of the proxy's loopback socket.
const trustProxyRaw = process.env.SPECTRE_TRUST_PROXY;
const trustProxy = trustProxyRaw === "1" ? 1 : trustProxyRaw === "0" ? false : process.env.RENDER ? 1 : false;
const portFlag = argv.indexOf("--port");
const hostFlag = argv.indexOf("--host");

const config = loadConfig({ dir: ROOT });
if (portFlag >= 0 && argv[portFlag + 1]) {
  const parsed = Number(argv[portFlag + 1]);
  if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) config.port = parsed;
}
if (hostFlag >= 0 && argv[hostFlag + 1]) config.host = argv[hostFlag + 1];

const store = new SpectreStore({ version: VERSION });
store.patch({ settings: config.settings });
if (demoMode) store.set("app.demo", true);

const engine = new SpectreEngine({ store, config, replayDir: resolveReplayDir(ROOT) });

/* ------------------------------------------------------------ state mirror */

// Optional GitHub-backed mirror of users.json + licenses.json so a hosted instance on
// an ephemeral filesystem keeps its accounts and keys across restarts and redeploys.
const stateSync = createStateSync({
  dir: DATA,
  log: (level, message) => store.log(level, message),
});
if (stateSync.enabled) await stateSync.pull();

/* ---------------------------------------------------------------- accounts */

const auth = new AuthStore({
  dir: DATA,
  log: (level, message) => store.log(level, message),
  onPersist: stateSync.onPersist,
});
await auth.load();
if (authDisabled) store.log("warn", "auth disabled by flag — every local request is trusted");

const licenses = new LicenseStore({
  dir: DATA,
  log: (level, message) => store.log(level, message),
  onPersist: stateSync.onPersist,
});
// Crypto checkout mints license keys on payment, so the store loads whenever either
// the license gate or the payment flow needs it.
const payments = createPayments({
  dir: DATA,
  licenses,
  log: (level, message) => store.log(level, message),
  onPersist: stateSync.onPersist,
});
if (access === "license" || payments.enabled) await licenses.load();
if (payments.enabled) await payments.load();

/* ------------------------------------------------------------ broadcasts */

// Owner announcements: history persists (and mirrors to the state repo); delivery is the
// live `announcement` socket frame, sent by the admin hub below.
const announcements = new AnnouncementStore({
  dir: DATA,
  log: (level, message) => store.log(level, message),
  onPersist: stateSync.onPersist,
});
await announcements.load();

/**
 * Live-console controls the admin routes call into. `wss`, `rejectSocket` and `broadcast`
 * are declared further down, but these methods only run after boot, when all three exist.
 */
const adminHub = {
  /** Distinct account ids with an open socket right now. */
  onlineUserIds() {
    const ids = new Set();
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN && client.user?.id) ids.add(client.user.id);
    }
    return [...ids];
  },
  /** Cut every open socket of one account. Returns how many sockets were dropped. */
  kickUser(userId, reason = "removed by owner") {
    let cut = 0;
    for (const client of wss.clients) {
      if (client.user?.id !== userId) continue;
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        rejectSocket(client, reason);
        cut += 1;
      }
    }
    return cut;
  },
  /** Push one announcement to every entitled socket. */
  broadcastAnnouncement(item) {
    broadcast({ type: "announcement", data: item });
  },
};

/* ------------------------------------------------------------------- http */

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", trustProxy);
// Flat query parsing: nested `a[b]=c` objects have no consumer in this API and are a
// classic parameter-pollution vector.
app.set("query parser", "simple");

app.use(securityHeaders());
app.use(createRateLimiter({ windowMs: 60 * 1000, max: 1500, name: "global", message: "too many requests — slow down" }));
// Header-only guards run before the body parser so a cross-site request is rejected
// before its payload is buffered and parsed.
app.use(requireSameOrigin());
app.use(express.json({ limit: "256kb", strict: true }));
app.use(requireJsonBody());
// Per-user API JSON must never be stored by an intermediary cache.
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Vary", "Cookie");
  next();
});

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  name: "auth",
  message: "too many auth requests — wait a few minutes",
});
const apiLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 600, name: "api" });
// Credential endpoints get their own tighter bucket on top of the router-wide auth limiter.
const loginLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 40,
  name: "login",
  message: "too many sign-in attempts — wait a few minutes",
});
app.use("/api/auth/login", loginLimiter);
app.use("/api/auth/register", loginLimiter);

app.use(
  "/api/auth",
  authLimiter,
  createAuthRouter({ auth, disabled: authDisabled, signups: access === "open" ? "open" : "closed", licenses: access === "license" ? licenses : null }),
);

// Crypto checkout is public: a buyer pays and gets a license key before an account exists.
app.use("/api/pay", createPayRouter({ payments }));

/** Paths that stay public: health probes for the CLI and boot checks. */
const PUBLIC_API = new Set(["/health", "/api/health"]);

app.use("/api", apiLimiter, (req, res, next) => {
  if (authDisabled) {
    req.user = null;
    next();
    return;
  }
  if (PUBLIC_API.has(req.path)) {
    next();
    return;
  }
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const user = auth.authenticate(token);
  if (!user) {
    res.status(401).json({ ok: false, error: "sign in required", code: "UNAUTHENTICATED" });
    return;
  }
  // Paid-product gate: a non-owner account whose key ran out (or was revoked) can sign
  // in and read its own status, but every other API call answers 402 until renewed.
  if (access === "license" && user.role !== "owner" && !LicenseStore.entitlement(user).active) {
    res.status(402).json({ ok: false, error: "license expired or revoked — renew to continue", code: "LICENSE_INACTIVE" });
    return;
  }
  req.user = user;
  next();
});

app.use("/api", createRouter({ store, engine, config, licenses, auth, access, payments, announcements, adminHub }));

/** index.html with content-hashed asset URLs; never cached so a deploy lands at once. */
const sendIndex = (res, status = 200) => {
  res.status(status);
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(renderDashboardIndex(DASHBOARD));
};

app.get(["/", "/index.html"], (_req, res) => sendIndex(res));

// app.js is loaded through `?v=<hash>` (uncacheable URL), but its static import of
// ./stealth.js would otherwise sit behind Cloudflare's 4h static-asset cache under a
// stable URL. Pin that import to stealth.js's own content hash as it is served.
app.get("/app.js", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.type("application/javascript").send(renderAppJs(DASHBOARD));
});

app.use(
  express.static(DASHBOARD, {
    index: false,
    extensions: ["html"],
    etag: true,
    maxAge: 0,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  }),
);

app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    res.status(404).json({ ok: false, error: "Unknown API route" });
    return;
  }
  sendIndex(res, 404);
});

app.use((error, _req, res, _next) => {
  const rawStatus = Number(error?.status ?? error?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  store.log("err", `HTTP ${status}: ${error?.message || error}`);
  if (res.headersSent) return;
  // Never echo an unexpected 5xx message (host paths, stack detail) to the client.
  const message = status >= 500 ? "internal error" : error?.message || "request failed";
  res.status(status).json({ ok: false, error: message });
});

/* -------------------------------------------------------------------- ws */

const server = createServer(app);
// Bound slow/oversized requests at the socket layer: a client that dribbles headers or
// holds a half-sent body is cut loose instead of pinning a connection indefinitely.
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.maxHeadersCount = 100;
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

/**
 * True while a socket's account may still read console state. Re-reads the account on
 * every broadcast so a revoke or expiry cuts live sockets too, not only new handshakes.
 * @param {import("ws").WebSocket & { user?: { id: string, role: string } }} client
 * @returns {boolean}
 */
const socketEntitled = (client) => {
  if (authDisabled) return true;
  // Re-check the session itself, not only the license: logout, password change and
  // session expiry must cut live sockets too.
  if (!client.sessionToken) return false;
  const fresh = auth.authenticate(client.sessionToken);
  if (!fresh) return false;
  client.user = fresh;
  if (access !== "license" || fresh.role === "owner") return true;
  return LicenseStore.entitlement(fresh).active;
};

/**
 * Refuse a socket that failed a gate. A close frame sent as the very first thing on a fresh
 * upgrade is dropped by some hosted proxies (Render/Cloudflare edge), leaving the socket open
 * and silent until an idle timeout. The reason therefore ships as a data frame first, the close
 * handshake follows, and a grace timer tears the TCP socket down if the peer never answers.
 * @param {import("ws").WebSocket} socket
 * @param {string} reason
 * @param {number} [code]
 */
const rejectSocket = (socket, reason, code = 1008) => {
  try {
    socket.send(JSON.stringify({ type: "denied", reason }));
  } catch {
    /* socket never reached OPEN */
  }
  try {
    socket.close(code, reason);
  } catch {
    /* already closing */
  }
  const grace = setTimeout(() => {
    try {
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    } catch {
      /* socket gone */
    }
  }, 400);
  if (typeof grace.unref === "function") grace.unref();
};

const broadcast = (payload) => {
  const frame = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (!socketEntitled(client)) {
      rejectSocket(client, "session ended or license inactive");
      continue;
    }
    // Backpressure: a slow reader must not grow the sender queue without bound.
    if (client.bufferedAmount > 4 * 1024 * 1024) {
      try {
        client.terminate();
      } catch {
        /* already gone */
      }
      continue;
    }
    if (client.bufferedAmount > 512 * 1024) continue;
    try {
      client.send(frame);
    } catch {
      /* client vanished mid-frame */
    }
  }
};

let stateFrame = null;
const flushState = () => {
  stateFrame = null;
  broadcast({ type: "state", data: store.get() });
};
const scheduleState = () => {
  if (stateFrame) return;
  stateFrame = setTimeout(flushState, 80);
};

store.onState(scheduleState);
store.onLog((entry) => broadcast({ type: "log", data: entry }));

wss.on("connection", (socket, request) => {
  const origin = request.headers.origin;
  if (origin) {
    let wellFormed = false;
    try {
      new URL(origin);
      wellFormed = true;
    } catch {
      /* malformed Origin header */
    }
    if (!wellFormed) {
      rejectSocket(socket, "invalid origin");
      return;
    }
    if (!isAllowedOrigin(origin, request.headers.host)) {
      rejectSocket(socket, "cross-origin socket rejected");
      return;
    }
  }

  if (!authDisabled) {
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    const user = auth.authenticate(token);
    if (!user) {
      rejectSocket(socket, "authentication required");
      return;
    }
    // Paid gate: a revoked/expired operator keeps auth routes but no live state feed.
    if (access === "license" && user.role !== "owner" && !LicenseStore.entitlement(user).active) {
      rejectSocket(socket, "license inactive");
      return;
    }
    socket.user = user;
    socket.sessionToken = token;
  }

  // Cap live sockets per account and overall so one client cannot exhaust the process.
  let owned = 0;
  for (const client of wss.clients) {
    if (socket.user && client.user && client.user.id === socket.user.id) owned += 1;
  }
  if (wss.clients.size > 300 || owned >= 8) {
    rejectSocket(socket, "too many live connections");
    return;
  }

  socket.isAlive = true;
  socket.on("pong", () => {
    socket.isAlive = true;
  });
  socket.on("error", () => {
    /* never crash on a client socket */
  });

  try {
    socket.send(JSON.stringify({ type: "state", data: store.get() }));
  } catch {
    /* client already gone */
  }
});

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (socket.isAlive === false) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    try {
      socket.ping();
    } catch {
      /* noop */
    }
  }
}, 30_000);

const sessionSweep = setInterval(() => auth.pruneSessions(), 10 * 60 * 1000);
sessionSweep.unref();

// Quiet sweep of pending crypto orders so a buyer who closes the tab still gets their key
// minted when the transfer confirms.
const paySweep = setInterval(() => {
  payments.pollPending(3).catch(() => {});
}, 30_000);
paySweep.unref();

/* ------------------------------------------------------------------ boot */

const banner = () => {
  const mode = demoMode ? "DEMO" : "LIVE";
  const accessLabel = authDisabled ? "OFF" : access;
  const lines = [
    "",
    "  \x1b[38;5;255m███████╗██████╗ ███████╗ ██████╗████████╗██████╗ ███████╗\x1b[0m",
    "  \x1b[38;5;255m██╔════╝██╔══██╗██╔════╝██╔════╝╚══██╔══╝██╔══██╗██╔════╝\x1b[0m",
    "  \x1b[38;5;255m███████╗██████╔╝█████╗  ██║        ██║   ██████╔╝█████╗\x1b[0m",
    "  \x1b[38;5;255m╚════██║██╔═══╝ ██╔══╝  ██║        ██║   ██╔══██╗██╔══╝\x1b[0m",
    "  \x1b[38;5;255m███████║██║     ███████╗╚██████╗   ██║   ██║  ██║███████╗\x1b[0m",
    "  \x1b[38;5;255m╚══════╝╚═╝     ╚══════╝ ╚═════╝   ╚═╝   ╚═╝  ╚═╝╚══════╝\x1b[0m",
    "",
    `  \x1b[38;5;245msilent. precise. everywhere.\x1b[0m`,
    "",
    `  \x1b[38;5;255m▸\x1b[0m console   \x1b[4mhttp://${config.host}:${config.port}\x1b[0m`,
    `  \x1b[38;5;255m▸\x1b[0m mode      ${mode}`,
    `  \x1b[38;5;255m▸\x1b[0m auth      ${authDisabled ? "OFF" : "ON"}`,
    `  \x1b[38;5;255m▸\x1b[0m access    ${accessLabel}${accessLabel === "license" ? ` (${Object.keys(LICENSE_PLANS).join("/")})` : ""}`,
    `  \x1b[38;5;255m▸\x1b[0m state     ${stateSync.enabled ? `github ${stateSync.repo}` : "local"}`,
    `  \x1b[38;5;255m▸\x1b[0m payments  ${payments.enabled ? payments.config().coins.map((c) => c.id).join("/") : "off"}`,
    `  \x1b[38;5;255m▸\x1b[0m version   ${VERSION}`,
    "",
  ];
  console.log(lines.join("\n"));
};

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`\n[spectre] port ${config.port} is already in use. Run: npm start -- --port ${config.port + 1}\n`);
    process.exit(1);
  }
  console.error(`[spectre] server error: ${error.message}`);
  process.exit(1);
});

server.listen(config.port, config.host, async () => {
  banner();
  for (const warning of config.warnings || []) {
    store.log("warn", `config: ${warning}`);
    console.log(`  \x1b[38;5;214m!\x1b[0m config: ${warning}`);
  }
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(String(config.host));
  if (!loopback) {
    const warning = `bound to ${config.host} — the console is reachable beyond this machine. Put it behind TLS.`;
    store.log("warn", warning);
    console.log(`  \x1b[38;5;214m!\x1b[0m ${warning}`);
  }
  if (!authDisabled && !auth.hasUsers()) {
    store.log("info", "No accounts yet — the first sign-up becomes the owner account.");
    console.log("  \x1b[38;5;245mfirst run: create the owner account in the browser\x1b[0m");
  } else if (!authDisabled && signups !== "open") {
    store.log("info", "Sign-ups closed — existing accounts only (SPECTRE_SIGNUPS=open to allow more).");
  }
  if (demoMode) {
    await engine.startDemo();
  } else {
    store.log("info", "Console ready · set a PIN to begin");
  }
  console.log("  \x1b[38;5;245mpress ctrl+c to stop\x1b[0m\n");
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat);
  clearInterval(sessionSweep);
  clearInterval(paySweep);
  console.log("\n[spectre] shutting down…");
  engine.shutdown();
  for (const socket of wss.clients) {
    try {
      socket.close(1001, "server shutdown");
    } catch {
      /* noop */
    }
  }
  wss.close();
  // Give a queued state-mirror upload a short window to finish before the process exits.
  const finish = () => server.close(() => process.exit(0));
  if (stateSync.enabled) {
    const cap = setTimeout(finish, 1500);
    stateSync.flush().finally(() => {
      clearTimeout(cap);
      finish();
    });
  } else {
    finish();
  }
  setTimeout(() => process.exit(0), 800).unref();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", (reason) => {
  store.log("err", `Unhandled rejection: ${reason?.message || reason}`);
});
// An uncaught exception leaves the process in an undefined state — log it and exit so
// the supervisor restarts a clean instance instead of serving from a broken one.
process.on("uncaughtException", (error) => {
  store.log("err", `Uncaught exception: ${error?.stack || error}`);
  process.exit(1);
});
