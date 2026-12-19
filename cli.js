// SPECTRE CLI — interactive console + one-shot commands over the local HTTP API.
// Implements the cli.js contract in ARCHITECTURE.md (agent 16): menu actions and `node cli.js <cmd>`.

import { createInterface } from "node:readline/promises";
import process from "node:process";

/* ------------------------------------------------------------------ config */

const BASE_URL = (process.env.SPECTRE_URL || "http://127.0.0.1:4242").replace(/\/+$/, "");
const COLOR_ENABLED = Boolean(process.stdout.isTTY) && !("NO_COLOR" in process.env);

/** Build an ANSI wrapper, or a pass-through when color is disabled. */
function paint(open) {
  return (value) => (COLOR_ENABLED ? `\u001b[${open}m${value}\u001b[0m` : String(value));
}

const c = {
  dim: paint("2"),
  bold: paint("1"),
  accent: paint("38;5;154"),
  cyan: paint("38;5;81"),
  ok: paint("38;5;78"),
  warn: paint("38;5;214"),
  err: paint("38;5;203"),
};

/* ------------------------------------------------------------------ output */

/** Write one line to stdout. */
const say = (line = "") => process.stdout.write(`${line}\n`);

/** Print an error line without leaving the menu. */
const fail = (message) => say(`${c.err("!")} ${message}`);

/** Collapse whitespace and cap a display string. */
function truncate(value, limit) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= limit ? text || "—" : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** Numeric display with an em dash for missing values. */
function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && value !== null && value !== "" ? String(parsed) : "—";
}

/** Percentage display (stats.accuracy is already 0..100). */
function pct(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${Math.round(parsed * 10) / 10}%` : "—";
}

const STATUS_TONE = {
  live: c.ok, lobby: c.cyan, joining: c.cyan, resolving: c.warn, active: c.ok,
  error: c.err, dead: c.err, stopped: c.dim, ended: c.dim, idle: c.dim,
};

/** Color a status word by tone. */
const tag = (status) => (STATUS_TONE[String(status ?? "idle")] || c.dim)(String(status ?? "idle"));

/* --------------------------------------------------------------- api client */

/** Error carrying the HTTP status of a failed API call. */
class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Opaque session cookie issued by /api/auth/login; memory only, never written to disk. */
let sessionCookie = "";

/** Pull the spectre_session pair out of a Set-Cookie header, if present. */
function captureCookie(response) {
  const header = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie().join(";")
    : response.headers.get("set-cookie") || "";
  const match = header.match(/spectre_session=([^;]+)/);
  if (match) sessionCookie = `spectre_session=${match[1]}`;
}

/**
 * Call the local SPECTRE API and unwrap `{ ok, data }` envelopes.
 * Throws ApiError with the server's message on any non-2xx or `ok: false`.
 */
async function api(method, path, body = null, timeoutMs = 15000) {
  let response;
  try {
    const headers = {};
    if (body !== null) headers["content-type"] = "application/json";
    if (sessionCookie) headers.cookie = sessionCookie;
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError") throw new ApiError(`request timed out after ${timeoutMs}ms`);
    throw new ApiError(`cannot reach ${BASE_URL}`);
  }
  captureCookie(response);

  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }

  if (!response.ok) {
    throw new ApiError(parsed?.error || parsed?.message || truncate(text, 160) || `HTTP ${response.status}`, response.status);
  }
  if (parsed && parsed.ok === false) throw new ApiError(parsed.error || parsed.message || "request rejected", response.status);
  if (parsed && parsed.ok === true && "data" in parsed) return parsed.data;
  return parsed;
}

/** POST /api/auth/login and keep the session cookie in memory. */
async function signIn(username, password) {
  const result = await api("POST", "/api/auth/login", { username, password });
  if (!sessionCookie) throw new ApiError("login succeeded but no session cookie was issued");
  return result;
}

/**
 * Make sure the CLI holds a session. Order: existing cookie → SPECTRE_USER /
 * SPECTRE_PASS env → interactive prompt when a TTY is attached → hard stop.
 * @param {{prompt?: boolean}} [options]
 */
async function ensureAuth({ prompt = false } = {}) {
  let status;
  try {
    status = await api("GET", "/api/auth/status");
  } catch {
    return; // --no-auth server or older build: /api/auth/status missing means nothing to do
  }
  if (status?.authenticated) return;
  if (status?.authDisabled) return;

  const envUser = process.env.SPECTRE_USER;
  const envPass = process.env.SPECTRE_PASS;
  if (envUser && envPass) {
    await signIn(envUser, envPass);
    return;
  }

  if (prompt) {
    if (status?.needsSetup) {
      throw new ApiError("no account exists yet — open the dashboard and create the owner account first");
    }
    const username = await ask("username: ");
    const password = await ask("password: ");
    await signIn(username, password);
    return;
  }

  const hint = status?.needsSetup
    ? "no account exists yet — open the dashboard and create the owner account"
    : "sign in first: set SPECTRE_USER and SPECTRE_PASS, or run `node cli.js` interactively";
  throw new ApiError(hint, 401);
}

/** Probe /api/health; print the start hint and exit 1 when the server is down. */
async function requireServer() {
  try {
    return await api("GET", "/api/health", null, 4000);
  } catch {
    fail(`server offline at ${BASE_URL} — start the server: npm start`);
    process.exit(1);
  }
}

/* ------------------------------------------------------------ input helpers */

let rl = null;

/** Read one line, returning `fallback` for an empty answer. */
async function ask(question, { fallback = "" } = {}) {
  if (!rl) throw new ApiError("no interactive input available");
  const trimmed = (await rl.question(question)).trim();
  return trimmed || fallback;
}

/** Validate a 6–8 digit Kahoot PIN. */
function parsePin(raw) {
  const pin = String(raw ?? "").trim();
  if (!/^\d{6,8}$/.test(pin)) throw new ApiError(`invalid pin: ${raw || "(empty)"} — expected 6-8 digits`);
  return pin;
}

/** Validate a bounded integer option. */
function parseCount(raw, { min = 1, max = 500, label = "count" } = {}) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ApiError(`invalid ${label}: ${raw || "(empty)"} — expected ${min}..${max}`);
  }
  return parsed;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ------------------------------------------------------------------ actions */

/** Render target, main, question, bots and accuracy from a state snapshot. */
function renderStatus(state) {
  const target = state?.target ?? {};
  const main = state?.main ?? {};
  const question = state?.question ?? {};
  const stats = state?.stats ?? {};
  const recon = state?.recon ?? {};
  const label = (text) => c.dim(text.padEnd(9));

  say(`${c.bold("status")} ${c.dim("//")} ${BASE_URL}`);
  say(`${label("target")} ${target.pin ? c.accent(target.pin) : c.dim("—")}  ${truncate(target.quizTitle || "no quiz", 44)}  ${tag(target.status)}`);
  say(`${label("main")} ${main.connected ? c.ok("connected") : c.dim("offline")}  ${truncate(main.name || "—", 24)}  score ${num(main.score)}  rank ${num(main.rank)}  w/l ${num(main.correctCount)}/${num(main.wrongCount)}`);
  say(`${label("question")} #${num(question.number)}/${num(question.total)}  ${tag(question.status)}  src ${question.source ?? "none"}  ${truncate(question.text || "—", 50)}`);
  say(`${label("bots")} ${num(stats.botsAlive)} alive / ${num(stats.botsTotal)} total  answers ${num(stats.answersSent)}  acc ${pct(stats.accuracy)}  lat ${num(stats.avgLatency)}ms`);
  if (recon.running || recon.scanned || (recon.found || []).length) {
    say(`${label("recon")} ${recon.running ? c.warn("running") : c.dim("idle")}  scanned ${num(recon.scanned)}  found ${(recon.found || []).length}`);
  }
}

/** GET /api/state and print the summary block. */
async function showStatus() {
  renderStatus(await api("GET", "/api/state"));
}

/** POST /api/target with a PIN and optional quiz UUID. */
async function setTarget(pinArg, quizArg) {
  const pin = parsePin(pinArg ?? (await ask("pin: ")));
  const quizId = String(quizArg ?? (await ask("quiz uuid (optional): "))).trim();
  const payload = quizId ? { pin, quizId } : { pin };
  const result = await api("POST", "/api/target", payload);
  const target = result?.target ?? result;
  say(`${c.ok("target")}  pin ${target?.pin ?? pin}  ${truncate(target?.quizTitle || "quiz pending", 50)}  ${tag(target?.status || "resolving")}`);
}

/** POST /api/main/join. */
async function joinMain(nameArg) {
  const name = String(nameArg ?? (await ask("name: ", { fallback: "spectre" }))).trim() || "spectre";
  const result = await api("POST", "/api/main/join", { name });
  const main = result?.main ?? result;
  say(`${c.ok("main")}  joined as ${main?.name || name}  ${main?.connected ? c.ok("connected") : c.cyan("joining")}`);
}

/** POST /api/bots/spawn with count, prefix and join delay. */
async function spawnBots(countArg, { prompt = true } = {}) {
  let count;
  let namePrefix = "ghost";
  let joinDelayMs = 120;

  if (prompt) {
    count = parseCount(countArg ?? (await ask("count (blank = 5): ", { fallback: "5" })), { label: "count" });
    namePrefix = await ask("name prefix (blank = ghost): ", { fallback: "ghost" });
    joinDelayMs = parseCount(await ask("join delay ms (blank = 120): ", { fallback: "120" }), { min: 0, max: 5000, label: "join delay" });
  } else {
    count = parseCount(countArg, { label: "count" });
  }

  const result = await api("POST", "/api/bots/spawn", { count, namePrefix, joinDelayMs });
  const bots = Array.isArray(result) ? result : result?.bots ?? [];
  say(`${c.ok("spawn")}  ${bots.length || count} bots  prefix ${namePrefix}  delay ${joinDelayMs}ms`);
  if (bots.length) {
    const names = bots.slice(0, 6).map((bot) => bot?.name || bot?.id || "?");
    say(`  ${names.join(", ")}${bots.length > names.length ? " …" : ""}`);
  }
}

/** POST /api/flood/start. */
async function floodStart(countArg) {
  const count = parseCount(countArg ?? (await ask("flood count (blank = 10): ", { fallback: "10" })), { label: "count", max: 500 });
  const result = await api("POST", "/api/flood/start", { count });
  const bots = Array.isArray(result) ? result : result?.bots ?? [];
  say(`${c.ok("flood")}  started  ${bots.length || count} bots`);
}

/** POST /api/flood/stop. */
async function floodStop() {
  const result = await api("POST", "/api/flood/stop", {});
  say(`${c.ok("flood")}  stopped  ${num(result?.stopped ?? 0)} bots`);
}

/** POST /api/bots/stop for every bot. */
async function stopBots() {
  const result = await api("POST", "/api/bots/stop", {});
  say(`${c.ok("stop")}  ${num(result?.stopped ?? 0)} bots stopped`);
}

/** Load a quiz by UUID, or search titles and pick one. */
async function loadQuiz() {
  const input = await ask("quiz uuid or search: ");
  if (!input) return fail("nothing entered");

  let quizId = input;
  if (!UUID_RE.test(input)) {
    const result = await api("GET", `/api/oracle/search?q=${encodeURIComponent(input)}`);
    const results = Array.isArray(result) ? result : result?.results ?? [];
    if (!results.length) return say(c.dim("no quizzes found"));
    results.slice(0, 8).forEach((item, index) => {
      const uuid = item?.uuid || item?.card?.uuid || "?";
      const title = item?.title || item?.card?.title || "(untitled)";
      say(` ${c.dim(String(index + 1).padStart(2))}  ${c.accent(uuid)}  ${truncate(title, 52)}`);
    });
    const pick = await ask("load # or uuid (blank = cancel): ");
    if (!pick) return say(c.dim("cancelled"));
    const index = Number.parseInt(pick, 10);
    const chosen = Number.isInteger(index) && index >= 1 && index <= results.length
      ? results[index - 1]?.uuid || results[index - 1]?.card?.uuid
      : pick;
    if (!chosen) return fail("could not resolve quiz id");
    quizId = chosen;
  }

  const result = await api("POST", "/api/oracle/load", { quizId });
  const oracle = result?.oracle ?? result;
  say(`${c.ok("quiz")}  ${truncate(oracle?.title || quizId, 60)}  ${num(oracle?.questionCount)} questions`);
}

/** POST /api/recon/scan over a PIN range. */
async function reconScan() {
  const start = parsePin(await ask("start pin: "));
  const end = parsePin(await ask("end pin: "));
  if (Number(start) > Number(end)) throw new ApiError("start pin must be <= end pin");
  const concurrency = parseCount(await ask("concurrency (blank = 8): ", { fallback: "8" }), { min: 1, max: 32, label: "concurrency" });

  const result = await api("POST", "/api/recon/scan", { start, end, concurrency }, 30000);
  const recon = result?.recon ?? result;
  say(`${c.ok("recon")}  ${start}-${end}  concurrency ${concurrency}  ${recon?.running === false ? c.dim("idle") : c.warn("running")}`);
  const found = recon?.found || [];
  if (found.length) say(`  found ${found.length}: ${found.slice(0, 10).map((hit) => hit?.pin ?? hit).join(", ")}`);
}

/** POST /api/report and print the written path. */
async function writeReport() {
  const result = await api("POST", "/api/report", {}, 30000);
  say(`${c.ok("report")}  ${result?.path || "written"}`);
}

/** Print the dashboard URL served by the local server. */
function openDashboard() {
  say(`${c.cyan("dashboard")}  ${BASE_URL}/`);
}

/* --------------------------------------------------------------------- menu */

/** Print the numbered menu once per request. */
function printMenu() {
  const rows = [
    ["1", "status", "s"], ["2", "target PIN", "t"], ["3", "join main", "j"],
    ["4", "spawn bots", "b"], ["5", "flood start", "f"], ["6", "flood stop", "fs"],
    ["7", "stop bots", "x"], ["8", "load quiz", "q"], ["9", "recon scan", "c"],
    ["10", "report", "r"], ["11", "open dashboard", "o"], ["12", "quit", "quit"],
    ["?", "help", "?"],
  ];
  say("");
  say(`${c.bold("SPECTRE")} ${c.dim("//")} ${BASE_URL}`);
  for (const [number, label, key] of rows) say(` ${c.accent(number.padStart(2))}  ${label.padEnd(16)} ${c.dim(key)}`);
}

/** Dispatch one menu line or one-shot command; false means exit. */
async function runCommand(input) {
  const [head, ...rest] = input.split(/\s+/);
  const command = head.toLowerCase();
  const arg = rest[0];

  switch (command) {
    case "1": case "s": case "status":
      await showStatus();
      break;
    case "2": case "t": case "target":
      await setTarget(arg, rest[1]);
      break;
    case "3": case "j": case "join":
      await joinMain(arg);
      break;
    case "4": case "b": case "spawn":
      await spawnBots(arg);
      break;
    case "5": case "f": case "flood":
      if (rest[0] === "stop") await floodStop();
      else await floodStart(arg);
      break;
    case "6": case "fs": case "flood-stop":
      await floodStop();
      break;
    case "7": case "x": case "stop":
      await stopBots();
      break;
    case "8": case "q": case "quiz":
      await loadQuiz();
      break;
    case "9": case "c": case "recon":
      await reconScan();
      break;
    case "10": case "r": case "report":
      await writeReport();
      break;
    case "11": case "o": case "open": case "dashboard":
      openDashboard();
      break;
    case "12": case "quit": case "exit": case "Q":
      return false;
    case "?": case "h": case "help":
      printMenu();
      break;
    default:
      fail(`unknown command: ${head} — ? for help`);
  }
  return true;
}

/* --------------------------------------------------------------- entrypoints */

/** Interactive menu loop; errors stay inside the loop. */
async function interactive() {
  await requireServer();

  rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  rl.on("SIGINT", () => {
    say("");
    process.exit(0);
  });

  await ensureAuth({ prompt: true });

  say(`${c.ok("connected")}  ${BASE_URL}`);
  printMenu();

  for (;;) {
    let answer;
    try {
      answer = await rl.question(`\n${c.accent("spectre")} ${c.dim("›")} `);
    } catch {
      break;
    }
    const trimmed = answer.trim();
    if (!trimmed) continue;
    try {
      if (!(await runCommand(trimmed))) break;
    } catch (error) {
      // Session died under us (server restart, logout elsewhere): sign back in once and retry.
      if (error?.status === 401) {
        try {
          await ensureAuth({ prompt: true });
          if (!(await runCommand(trimmed))) break;
          continue;
        } catch (retryError) {
          fail(retryError?.message || String(retryError));
          continue;
        }
      }
      fail(error?.message || String(error));
    }
  }
  rl.close();
}

/** One-shot usage text. */
function usage() {
  say("usage: node cli.js [status | target <pin> [uuid] | spawn <n> | flood <n> | stop | report]");
  say("       node cli.js            interactive menu (prompts for credentials)");
  say("env:   SPECTRE_URL (default http://127.0.0.1:4242)");
  say("       SPECTRE_USER / SPECTRE_PASS (account credentials for one-shot commands)");
}

/** Run a single command and exit. */
async function oneShot(argv) {
  const [command, ...args] = argv;
  await requireServer();
  await ensureAuth();

  switch (command) {
    case "status":
      await showStatus();
      break;
    case "target":
      if (!args[0]) throw new ApiError("usage: node cli.js target <pin> [quiz-uuid]");
      await setTarget(args[0], args[1] ?? "");
      break;
    case "spawn":
      if (!args[0]) throw new ApiError("usage: node cli.js spawn <n>");
      await spawnBots(args[0], { prompt: false });
      break;
    case "flood":
      if (!args[0]) throw new ApiError("usage: node cli.js flood <n>");
      await floodStart(args[0]);
      break;
    case "stop":
      await stopBots();
      break;
    case "report":
      await writeReport();
      break;
    default:
      usage();
      process.exitCode = 1;
  }
}

process.on("SIGINT", () => process.exit(0));

const argv = process.argv.slice(2);
if (argv.length === 0) {
  await interactive();
} else if (["-h", "--help", "help"].includes(argv[0])) {
  usage();
} else {
  try {
    await oneShot(argv);
  } catch (error) {
    fail(error?.message || String(error));
    process.exitCode = 1;
  }
}
