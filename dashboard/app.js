// SPECTRE dashboard controller — single-page console: lock on, join as main, answer,
// run the bot flooder with random or custom names, watch the live stream.
// Speaks the HTTP API in server/routes.js + /api/auth/*, and the /ws frames
// { type: "state" | "log" | "recon" | "announcement", data }.

// stealthed module URL: index.html (no-store) carries stealth.js's content hash in a meta
// tag, so a stealth.js edit busts Cloudflare's static-asset cache without touching app.js.
const stealthVersion = document.querySelector('meta[name="spectre-stealth"]')?.getAttribute("content") || "";
let initStealth = () => ({ enter() {}, exit() {}, toggle() {}, refresh() {}, get active() { return false; } });
try {
  const stealthModule = await import(stealthVersion ? `./stealth.js?v=${stealthVersion}` : "./stealth.js");
  if (typeof stealthModule.initStealth === "function") initStealth = stealthModule.initStealth;
} catch (error) {
  console.warn("SPECTRE disguise module failed to load", error);
}

/* --- constants ---------------------------------------------------- */

const API_TIMEOUT_MS = 15000;
const BOT_RENDER_CAP = 80;
const LOG_RENDER_CAP = 80;
const LOG_STORE_CAP = 400;
const TOAST_CAP = 5;
const RECONNECT_STEPS = [500, 1000, 2000, 4000, 8000, 15000];
const MODULE_NAMES = ["autoAnswer", "flooder", "swarm", "humanizer", "adaptiveKey", "autoRejoin", "blindGuess"];
const NAME_STYLES = ["ghost", "agent", "meme", "clean", "unicode"];
const ANSWER_SHAPES = ["triangle", "diamond", "circle", "square"];
const PANELS = ["play", "bots", "system", "admin"];
const STATUS_KINDS = {
  live: "live", online: "live", joining: "warn", resolving: "warn", lobby: "info", scanning: "info",
  error: "danger", dead: "danger", ended: "muted", stopped: "muted", idle: "muted",
};
const KEY_SOURCE_LABELS = {
  live: "live stream",
  learned: "learned from reveals",
  swarm: "learned from reveals",
  index: "quiz lookup",
  api: "quiz lookup",
  text: "text match",
  guess: "blind guess",
  none: "no key",
};

/* --- dom ---------------------------------------------------------- */

/** @param {string} id @returns {HTMLElement|null} */
function byId(id) { return document.getElementById(id); }
/** @param {EventTarget|null} node @param {string} type @param {Function} handler */
function on(node, type, handler) { if (node) node.addEventListener(type, handler); }
/** @param {string} id @param {string} event @param {Function} handler */
function bind(id, event, handler) { on(byId(id), event, handler); }
/** @param {string} tag @param {string|null} className @param {string|number} [text] @returns {HTMLElement} */
function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
/** @param {string} id @param {string|number} value */
function setText(id, value) {
  const node = byId(id);
  if (!node) return;
  const text = String(value);
  if (node.textContent !== text) node.textContent = text;
}
/** @param {string} id @param {string} value */
function setStatus(id, value) {
  const node = byId(id);
  if (!node) return;
  const status = String(value || "idle").toLowerCase();
  const canonical = status === "active" ? "live" : status;
  node.textContent = status;
  node.dataset.state = canonical;
  node.dataset.kind = STATUS_KINDS[canonical] || "muted";
}
/** Rebuild a host only when its signature changed (keeps focus, avoids churn). */
function rebuild(host, signature, builder) {
  if (!host || host.dataset.signature === signature) return;
  host.dataset.signature = signature;
  const fragment = document.createDocumentFragment();
  builder(fragment);
  host.replaceChildren(fragment);
}
/** @param {string} selector @param {Element} [root] */
function all(selector, root) { return Array.from((root || document).querySelectorAll(selector)); }

/* --- format ------------------------------------------------------- */

const intFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const decimalFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const fmtInt = (value) => intFormat.format(Number.isFinite(Number(value)) ? Number(value) : 0);
const fmtMs = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? `${decimalFormat.format(Number(value))} ms` : "—");
const pad2 = (part) => String(part).padStart(2, "0");
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const short = (value) => String(value).replace(/\s+/g, " ").trim();

/** @param {unknown} value @param {number} min @param {number} max @param {number} fallback */
function clampInt(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}
/** @param {Date} date */
function fmtClock(date) { return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`; }
/** @param {number} milliseconds @returns {string} mm:ss */
function fmtDuration(milliseconds) {
  const total = Math.max(0, Math.ceil((Number(milliseconds) || 0) / 1000));
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}
/** @param {number} timestamp */
function fmtLogTime(timestamp) {
  const date = new Date(Number(timestamp) || Date.now());
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}
/** @param {number} timestamp */
function fmtStamp(timestamp) {
  const date = new Date(Number(timestamp) || Date.now());
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

/* --- toasts ------------------------------------------------------- */

/** @param {"ok"|"danger"|"warn"|"info"} level @param {string} message @param {number} [ttl] */
function toast(level, message, ttl = 4200) {
  const host = byId("toasts");
  if (!host) return;
  const node = h("div", `toast toast-${level}`);
  node.dataset.level = level;
  node.setAttribute("role", level === "danger" ? "alert" : "status");
  node.append(h("span", "toast-msg", message));
  host.append(node);
  while (host.children.length > TOAST_CAP) host.firstElementChild?.remove();

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    node.classList.add("leaving");
    window.setTimeout(() => node.remove(), 200);
  };
  node.addEventListener("click", close);
  window.setTimeout(close, ttl);
}

/* --- modal -------------------------------------------------------- */

/** @type {((value: boolean) => void)|null} */
let modalResolve = null;

/** @param {string} title @param {string} message @param {Array<{label:string,danger?:boolean,primary?:boolean,value?:any}>} actions */
function openModal(title, message, actions) {
  const shell = byId("modal");
  if (!shell) return;
  setText("modal-title", title);
  const body = byId("modal-body");
  if (body) {
    body.replaceChildren(h("p", "modal-text", message));
    const row = h("div", "modal-actions");
    for (const action of actions || []) {
      const button = h("button", `btn${action.primary ? " btn-primary" : ""}${action.danger ? " btn-danger" : ""}`, action.label);
      button.type = "button";
      button.addEventListener("click", () => closeModal(Boolean(action.value)));
      row.append(button);
    }
    body.append(row);
  }
  shell.classList.remove("hidden");
  shell.setAttribute("aria-hidden", "false");
}
/** @param {boolean} [result] */
function closeModal(result = false) {
  const shell = byId("modal");
  if (shell) {
    shell.classList.add("hidden");
    shell.setAttribute("aria-hidden", "true");
  }
  if (modalResolve) {
    const resolve = modalResolve;
    modalResolve = null;
    resolve(result);
  }
}
/** @param {{title:string,message:string,confirmLabel?:string,danger?:boolean}} options @returns {Promise<boolean>} */
function confirmAction({ title, message, confirmLabel = "confirm", danger = false }) {
  return new Promise((resolve) => {
    if (!byId("modal")) { resolve(window.confirm(message)); return; }
    if (modalResolve) modalResolve(false);
    modalResolve = resolve;
    openModal(title, message, [
      { label: "cancel", value: false },
      { label: confirmLabel, value: true, danger, primary: !danger },
    ]);
  });
}

/* --- http --------------------------------------------------------- */

/**
 * JSON request with a hard 15s abort. Throws an Error carrying the server message.
 * @param {"GET"|"POST"|"DELETE"} method @param {string} path @param {object} [body]
 */
async function api(method, path, body) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    if (text) { try { payload = JSON.parse(text); } catch { payload = null; } }
    if (!response.ok || (payload && payload.ok === false)) {
      const error = new Error(payload?.error ? String(payload.error) : `${response.status} ${response.statusText || "request failed"}`);
      error.status = response.status;
      if (response.status === 401) handleUnauthenticated();
      throw error;
    }
    return payload && typeof payload === "object" && "data" in payload ? payload.data : payload;
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error("request timed out");
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Run an action with the button marked busy; failures land as a danger toast.
 * @template T @param {HTMLElement|null} button @param {() => Promise<T>} action @returns {Promise<T|null>}
 */
async function withBusy(button, action) {
  if (button && button.dataset.busy === "true") return null;
  if (button) { button.dataset.busy = "true"; button.disabled = true; }
  try {
    return await action();
  } catch (error) {
    toast("danger", error && error.message ? error.message : "request failed");
    return null;
  } finally {
    if (button) { delete button.dataset.busy; button.disabled = false; }
  }
}

/** POST an action with busy state and an optional success toast (string or formatter). */
function postAction(button, path, body, success) {
  return withBusy(button, async () => {
    const result = await api("POST", path, body);
    if (success) toast("ok", typeof success === "function" ? success(result) : success);
    return result;
  });
}

/* --- state store -------------------------------------------------- */

const store = {
  /** @type {any|null} */
  snapshot: null,
  log: /** @type {Array<{ts:number,level:string,msg:string}>} */ ([]),
  clearedAt: 0,
  filter: "",
  quizResults: /** @type {Array<any>} */ ([]),
};

let renderFrame = 0;
let renderFaulted = false;

/** @param {any} snapshot */
function handleSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  store.snapshot = snapshot;
  if (Array.isArray(snapshot.log)) {
    const merged = new Map();
    for (const entry of [...store.log, ...snapshot.log]) {
      if (entry && entry.ts !== undefined) merged.set(`${entry.ts}|${entry.level}|${entry.msg}`, entry);
    }
    store.log = Array.from(merged.values()).sort((a, b) => a.ts - b.ts).slice(-LOG_STORE_CAP);
  }
  scheduleRender();
}
/** @param {{ts:number,level:string,msg:string}} entry */
function handleLog(entry) {
  if (!entry || typeof entry !== "object" || !entry.msg) return;
  const key = `${entry.ts}|${entry.level}|${entry.msg}`;
  if (store.log.some((existing) => `${existing.ts}|${existing.level}|${existing.msg}` === key)) return;
  store.log.push({ ts: Number(entry.ts) || Date.now(), level: String(entry.level || "info"), msg: String(entry.msg) });
  if (store.log.length > LOG_STORE_CAP) store.log.splice(0, store.log.length - LOG_STORE_CAP);
  scheduleRender();
}
/** @param {{scanned?:number,found?:Array<any>}} progress */
function handleRecon(progress) {
  if (!progress || !store.snapshot) return;
  const recon = store.snapshot.recon || (store.snapshot.recon = { running: false, scanned: 0, found: [], startedAt: null });
  if (Number.isFinite(Number(progress.scanned))) recon.scanned = Number(progress.scanned);
  if (Array.isArray(progress.found)) recon.found = progress.found;
  scheduleRender();
}
function scheduleRender() {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    render();
  });
}
function render() {
  renderConnection();
  const snapshot = store.snapshot;
  if (!snapshot) {
    renderLogs();
    return;
  }
  const sections = [renderChrome, renderTarget, renderMain, renderQuestion, renderModules, renderBots,
    renderReactions, renderLogs, renderSettings, renderOracle, renderRecon];
  for (const section of sections) {
    try {
      section(snapshot);
    } catch (error) {
      if (!renderFaulted) {
        renderFaulted = true;
        toast("danger", `render fault: ${error && error.message ? error.message : "unknown"}`);
      }
    }
  }
  try {
    stealth?.refresh();
  } catch { /* disguise refresh must never break the console render */ }
}

/* --- console panels ------------------------------------------------ */

let activePanel = "play";
let stealth = null;

/** @param {string} name @param {{focus?: boolean}} [options] */
function setPanel(name, options = {}) {
  // The admin tab exists in the DOM for every user but opens for the owner only.
  const allowed = name !== "admin" || currentUser?.role === "owner";
  const next = PANELS.includes(name) && allowed ? name : "play";
  activePanel = next;
  for (const tab of all(".console-tab[data-panel-tab]")) {
    const on = tab.dataset.panelTab === next;
    tab.classList.toggle("active", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const panel of all(".panel[data-panel]")) {
    const on = panel.dataset.panel === next;
    panel.classList.toggle("active", on);
    panel.hidden = !on;
  }
  if (next === "admin" && currentUser?.role === "owner") {
    // Opening the console pulls a fresh roster so online counts and bans are current.
    refreshAdmin();
  }
  if (next === "play" && logFollow) {
    const logHost = byId("log-list");
    if (logHost) logHost.scrollTop = logHost.scrollHeight;
  }
  if (options.focus) {
    try { history.replaceState(null, "", `#${next}`); } catch { /* file:// or sandboxed */ }
  }
}

function wireTabs() {
  for (const tab of all(".console-tab[data-panel-tab]")) {
    on(tab, "click", () => setPanel(tab.dataset.panelTab || "play", { focus: true }));
  }
  const initial = String(location.hash || "").replace(/^#/, "");
  setPanel(PANELS.includes(initial) ? initial : "play");
}

/* --- websocket link ----------------------------------------------- */

let socket = null;
let socketLive = false;
let reconnectIndex = 0;
let reconnectTimer = 0;
let intentionalClose = false;
let hadLink = false;
let socketDenied = "";

function renderConnection() {
  const demo = Boolean(store.snapshot?.app?.demo);
  const mode = demo ? "demo" : socketLive ? "online" : "offline";
  const dot = byId("conn-dot");
  if (dot) dot.dataset.state = mode;
  const label = byId("conn-label");
  const text = socketLive ? (demo ? "linked · demo" : "online") : "offline";
  if (label && label.textContent !== text) label.textContent = text;
}
function connect() {
  if (typeof WebSocket === "undefined") return;
  intentionalClose = false;
  socketDenied = "";
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  let link = null;
  try {
    link = new WebSocket(`${scheme}://${location.host}/ws`);
    socket = link;
  } catch {
    scheduleReconnect();
    return;
  }

  link.addEventListener("open", () => {
    if (socket !== link) return;
    socketLive = true;
    reconnectIndex = 0;
    if (hadLink) toast("ok", "link restored");
    hadLink = true;
    renderConnection();
  });

  link.addEventListener("message", (event) => {
    if (socket !== link) return;
    let frame = null;
    try { frame = JSON.parse(String(event.data)); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    if (frame.type === "state") handleSnapshot(frame.data);
    else if (frame.type === "log") handleLog(frame.data);
    else if (frame.type === "recon") handleRecon(frame.data);
    else if (frame.type === "announcement") handleAnnouncement(frame.data);
    else if (frame.type === "denied") {
      // Server refused the feed. Some hosted edges swallow the close frame that follows, so
      // the refusal arrives as data: stop reconnecting and route the operator to the gate.
      socketDenied = String(frame.reason || "denied");
      intentionalClose = true;
      try { link.close(); } catch { /* already closed */ }
      socket = null;
      socketLive = false;
      renderConnection();
      if (socketDenied === "license inactive") toast("err", "license inactive — renew to reopen the live feed");
      else if (socketDenied === "authentication required") handleUnauthenticated();
      else if (socketDenied === "banned by owner") lockApp("this account has been banned");
      else if (socketDenied === "kicked by owner") toast("warn", "kicked by the owner — reload the page to reconnect");
      else if (socketDenied === "password reset by owner" || socketDenied === "account removed by owner" || socketDenied === "removed by owner") {
        lockApp("session ended by the owner — sign in again");
      }
    }
  });

  link.addEventListener("close", (event) => {
    if (socket !== link) return;
    socketLive = false;
    socket = null;
    renderConnection();
    // 1008 = handshake refused: the session cookie is gone. Back to the gate.
    if (event?.code === 1008 && !intentionalClose) {
      handleUnauthenticated();
      return;
    }
    if (!intentionalClose) scheduleReconnect();
  });

  link.addEventListener("error", () => {
    try { link.close(); } catch { /* the close event drives reconnect */ }
  });
}
function scheduleReconnect() {
  if (reconnectTimer) return;
  const step = RECONNECT_STEPS[Math.min(reconnectIndex, RECONNECT_STEPS.length - 1)];
  reconnectIndex += 1;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = 0;
    connect();
  }, step + Math.floor(Math.random() * 250));
}

/* --- render ------------------------------------------------------- */

function renderChrome(snapshot) {
  byId("demo-badge")?.classList.toggle("hidden", !snapshot.app?.demo);
}
function renderTarget(snapshot) {
  const target = snapshot.target || {};
  setText("target-pin", target.pin ? String(target.pin) : "—");
  setText("target-title", target.quizTitle || (target.pin ? "auto-discovered from the game" : "auto-discovered from the game"));
  setStatus("target-status", target.status || "idle");
  const chip = target.pin ? `${target.pin}${target.quizTitle ? " · " + target.quizTitle : ""}` : "no target";
  setText("target-chip", chip);

  const total = Number(target.questionCount) || Number(snapshot.question?.total) || 0;
  const current = Number(snapshot.question?.number) || 0;
  const pct = total > 0 ? clamp((current / total) * 100, 0, 100) : 0;
  const fill = byId("target-progress");
  if (fill) fill.style.width = `${pct}%`;
  const wrap = byId("target-progress-wrap");
  if (wrap) {
    wrap.setAttribute("aria-valuenow", String(Math.round(pct)));
    wrap.setAttribute("aria-valuetext", total > 0 ? `${current} / ${total}` : target.pin ? "waiting" : "—");
  }
}
function renderMain(snapshot) {
  const main = snapshot.main || {};
  setText("main-player-name", main.name || "not joined");
  setText("main-score", fmtInt(main.score));
  setText("main-rank", main.rank ? `#${fmtInt(main.rank)}` : "—");
  setText("main-streak", fmtInt(main.streak));
  setText("main-correct", fmtInt(main.correctCount));
  setText("main-wrong", fmtInt(main.wrongCount));
  setStatus("main-status", main.connected ? (snapshot.question?.status === "live" ? "live" : "lobby") : "idle");
}

function questionRemainingMs(question) {
  const now = Date.now();
  const endsAt = Number(question?.endsAt);
  if (Number.isFinite(endsAt) && endsAt > 0) return Math.max(0, endsAt - now);
  const startedAt = Number(question?.startedAt);
  const available = Number(question?.timeAvailable) || 0;
  if (Number.isFinite(startedAt) && startedAt > 0 && available > 0) return Math.max(0, startedAt + available - now);
  return question?.status === "live" ? available : 0;
}
function updateTimer(snapshot) {
  const question = snapshot?.question || {};
  const remaining = questionRemainingMs(question);
  setText("q-timer", fmtDuration(remaining));
  const fill = byId("q-timer-fill");
  if (!fill) return;
  const windowMs = Number(question.timeAvailable) > 0 ? Number(question.timeAvailable) : 0;
  const ratio = windowMs > 0 ? clamp(remaining / windowMs, 0, 1) : 0;
  fill.style.width = `${Math.round(ratio * 100)}%`;
  fill.dataset.low = remaining > 0 && remaining <= 5000 ? "true" : "false";
}
function choiceLabel(choice, index) {
  if (typeof choice === "string") return choice;
  const text = choice && typeof choice === "object" ? choice.text ?? choice.answer ?? choice.label : null;
  return text === null || text === undefined ? `choice ${index + 1}` : String(text);
}
function renderAnswers(snapshot) {
  const host = byId("answers");
  if (!host) return;
  const question = snapshot.question || {};
  const choices = Array.isArray(question.choices) ? question.choices : [];
  const declared = Number(question.numberOfChoices ?? question.choiceCount ?? 0);
  const count = choices.length || (declared > 0 ? declared : 0);
  const correct = Array.isArray(question.correct) ? question.correct.map(Number) : [];
  const signature = [question.blockIndex, question.number, count, choices.map(choiceLabel).join("\u0001"),
    correct.join(","), question.status, snapshot.main?.lastChoice].join("|");

  rebuild(host, signature, (fragment) => {
    if (count === 0) {
      fragment.append(h("p", "answers-empty",
        question.status === "active" || question.status === "ready"
          ? "question live — choices arrive with the live packet"
          : "no answer tiles yet"));
      return;
    }
    for (let index = 0; index < count; index += 1) {
      const tile = h("button", "answer-tile");
      tile.type = "button";
      tile.dataset.index = String(index);
      tile.dataset.state = "idle";
      const label = choices.length ? choiceLabel(choices[index], index) : `choice ${index + 1}`;
      tile.append(
        h("span", `answer-shape shape-${ANSWER_SHAPES[index % ANSWER_SHAPES.length]}`),
        h("span", "answer-text", label.replace(/\//g, "/\u200B")),
        h("span", "answer-key mono", String(index + 1)),
      );
      tile.addEventListener("click", () => submitAnswer(index, tile));
      fragment.append(tile);
    }
  });

  const lastChoice = Number(snapshot.main?.lastChoice);
  const revealed = correct.length > 0;
  for (const tile of all(".answer-tile[data-index]", host)) {
    const index = Number(tile.dataset.index);
    const state = correct.includes(index) ? "correct" : revealed ? "wrong" : lastChoice === index ? "chosen" : "idle";
    tile.dataset.state = state;
    tile.classList.toggle("correct", state === "correct");
    tile.classList.toggle("wrong", state === "wrong");
    tile.classList.toggle("chosen", state === "chosen");
    tile.classList.toggle("dim", revealed && state !== "correct" && state !== "chosen");
    if (state === "chosen") tile.setAttribute("aria-pressed", "true");
    else tile.removeAttribute("aria-pressed");
  }
}
function renderQuestion(snapshot) {
  const question = snapshot.question || {};
  setText("q-number", fmtInt(question.number));
  setText("q-total", fmtInt(question.total));

  let text = short(question.text || "");
  const questionIndex = Number(question.questionIndex);
  const oracleQuestion = Number.isFinite(questionIndex)
    ? snapshot.oracle?.questions?.find((entry) => Number(entry.index) === questionIndex)
    : null;
  if (!text && oracleQuestion?.text) text = short(oracleQuestion.text);
  if (!text) text = question.status === "live" || question.status === "active" ? "question in flight — reading the live packet" : "waiting for a target";
  setText("q-text", text);

  const source = String(question.source || "none").toLowerCase();
  setStatus("q-status", question.status || "idle");
  byId("q-status")?.setAttribute("data-source", source);
  setText("q-source", `key · ${KEY_SOURCE_LABELS[source] || source}`);
  renderAnswers(snapshot);
  updateTimer(snapshot);
}

function applyModuleState(moduleEl, enabled) {
  moduleEl.dataset.on = enabled ? "true" : "false";
  const toggle = moduleEl.querySelector(".switch");
  if (!toggle) return;
  toggle.classList.toggle("on", enabled);
  toggle.setAttribute("aria-checked", enabled ? "true" : "false");
}
function updateModuleCount() {
  const rows = all(".module[data-module]");
  const on = rows.filter((moduleEl) => moduleEl.dataset.on === "true").length;
  setText("module-count", `${fmtInt(on)} of ${fmtInt(rows.length)} on`);
}
function renderModules(snapshot) {
  const modules = snapshot.modules || {};
  for (const moduleEl of all(".module[data-module]")) {
    if (moduleEl.dataset.module) applyModuleState(moduleEl, Boolean(modules[moduleEl.dataset.module]));
  }
  updateModuleCount();
}

function renderBots(snapshot) {
  const bots = Array.isArray(snapshot.bots) ? snapshot.bots : [];
  setText("bot-count", fmtInt(bots.length));
  const visible = bots.slice(0, BOT_RENDER_CAP);
  const signature = `${bots.length}|${visible.map((bot) => `${bot.id}:${bot.name}:${bot.status}:${bot.score}:${bot.flood ? 1 : 0}:${bot.autoAnswer ? 1 : 0}:${bot.reactionSpam ? 1 : 0}:${bot.reactionsSent || 0}:${bot.lastReaction || ""}`).join("|")}`;

  rebuild(byId("bot-grid"), signature, (fragment) => {
    for (const bot of visible) {
      const status = String(bot.status || "idle");
      const row = h("div", "bot-row");
      row.dataset.status = status;
      const reactionNote = bot.reactionSpam ? `reactions ${fmtInt(bot.reactionsSent || 0)}${bot.lastReaction ? ` · last ${bot.lastReaction}` : ""}` : "";
      row.title = [bot.name || "bot", `status ${status}`, `score ${fmtInt(bot.score)}`, bot.autoAnswer ? "auto-answer" : "", reactionNote, bot.latencyMs ? `${fmtMs(bot.latencyMs)}` : ""].filter(Boolean).join(" · ");
      const tag = [bot.flood ? "flood" : "pool", bot.autoAnswer ? "auto" : "", bot.reactionSpam ? "rx" : ""].filter(Boolean).join(" · ");
      row.append(
        h("span", "bot-name", short(bot.name || "ghost")),
        h("span", "bot-tag mono", tag),
        h("span", "bot-status", status),
        h("span", "bot-score mono", fmtInt(bot.score)),
      );
      fragment.append(row);
    }
    if (bots.length > visible.length) fragment.append(h("p", "hint bot-more", `+${fmtInt(bots.length - visible.length)} more not shown`));
  });
  const split = byId("bot-grid")?.closest(".bots-split");
  if (split) split.hidden = bots.length === 0;
  const empty = byId("bot-empty");
  if (empty) empty.hidden = bots.length > 0;
  const stopAll = byId("stop-all-btn");
  if (stopAll) stopAll.disabled = bots.length === 0;
}

/** Side feed: latest reaction per bot, newest first, plus the running total and director pace. */
function renderReactions(snapshot) {
  const bots = Array.isArray(snapshot.bots) ? snapshot.bots : [];
  setText("reaction-count", fmtInt(Number(snapshot.stats?.reactionsSent) || 0));
  const director = snapshot.reactions && typeof snapshot.reactions === "object" ? snapshot.reactions : {};
  const rate = Number(director.ratePerSec) || 0;
  const cooldown = Number(director.cooldownMs) || 0;
  const trend = Array.isArray(director.trend) && director.trend.length ? ` · hot ${director.trend.join(" ")}` : "";
  setText(
    "reaction-rate",
    director.active
      ? `${rate.toFixed(1)}/s · ${fmtInt(Number(director.bots) || 0)} bots · ${(cooldown / 1000).toFixed(1)}s each${trend}`
      : "director idle"
  );
  const active = bots
    .filter((bot) => (Number(bot.reactionsSent) || 0) > 0)
    .sort((a, b) => (Number(b.lastReactionAt) || 0) - (Number(a.lastReactionAt) || 0))
    .slice(0, 12);
  const signature = active
    .map((bot) => `${bot.id}:${bot.reactionsSent}:${bot.lastReaction || ""}:${bot.lastReactionAt || 0}`)
    .join("|");
  rebuild(byId("reaction-feed"), signature, (fragment) => {
    for (const bot of active) {
      const row = h("div", "reaction-row");
      row.append(
        h("span", "reaction-who", short(bot.name || "ghost")),
        h("span", "reaction-what mono", `${bot.lastReaction || "·"} ×${fmtInt(bot.reactionsSent)}`),
      );
      fragment.append(row);
    }
  });
  const empty = byId("reaction-empty");
  if (empty) empty.hidden = active.length > 0;
}

let logFollow = true;

function renderLogs() {
  const host = byId("log-list");
  if (!host) return;
  const filter = store.filter.trim().toLowerCase();
  const entries = store.log.filter((entry) => {
    if (entry.ts <= store.clearedAt) return false;
    if (!filter) return true;
    return `${entry.level} ${entry.msg}`.toLowerCase().includes(filter);
  }).slice(-LOG_RENDER_CAP);
  const signature = `${entries.length}|${entries[entries.length - 1]?.ts || 0}|${filter}|${store.clearedAt}`;
  const changed = host.dataset.signature !== signature;
  const hidden = host.clientHeight === 0;
  const previousTop = host.scrollTop;
  rebuild(host, signature, (fragment) => {
    for (const entry of entries) {
      const line = h("div", "log-line");
      line.dataset.level = String(entry.level || "info");
      line.append(
        h("span", "log-ts", fmtLogTime(entry.ts)),
        h("span", "log-level", String(entry.level || "info").toUpperCase()),
        h("span", "log-msg", entry.msg),
      );
      fragment.append(line);
    }
    if (!entries.length) fragment.append(h("p", "hint log-empty", filter ? `no events match “${store.filter}”` : "no events yet"));
  });
  if (!changed || hidden) return;
  host.scrollTop = logFollow ? host.scrollHeight : previousTop;
}

function syncValue(node, value) {
  if (!node || document.activeElement === node) return;
  const next = String(value ?? "");
  if (node.tagName === "SELECT") {
    if (node.value === next) return;
    if (next && !Array.from(node.options || []).some((option) => option.value === next)) {
      const option = h("option", null, next);
      option.value = next;
      node.append(option);
    }
    node.value = next;
    return;
  }
  if ("value" in node && node.value !== next) node.value = next;
}
function renderSettings(snapshot) {
  const settings = snapshot.settings || {};
  syncValue(byId("set-delay-min"), settings.delayMinMs ?? 350);
  syncValue(byId("set-delay-max"), settings.delayMaxMs ?? 1200);
  syncValue(byId("set-accuracy"), settings.accuracy ?? 100);
  syncValue(byId("set-join-delay"), settings.joinDelayMs ?? 120);
  syncValue(byId("set-name-style"), settings.nameStyle || NAME_STYLES[0]);
  syncValue(byId("set-max-bots"), settings.maxBots ?? 100);
}

function renderOracle(snapshot) {
  const oracle = snapshot.oracle || {};
  setText("oracle-title", oracle.title || (oracle.loaded ? "untitled quiz" : "no key yet"));
  const meta = oracle.loaded
    ? [`${fmtInt(oracle.questionCount)} questions`, oracle.quizId].filter(Boolean).join(" · ")
    : "optional";
  setText("oracle-meta", meta);

  const questions = Array.isArray(oracle.questions) ? oracle.questions : [];
  const signature = questions
    .map((question) => `${question.index}:${question.text || ""}:${(question.correct || []).join(",")}:${(question.choices || []).length}`)
    .join(";");
  rebuild(byId("oracle-questions"), `${oracle.quizId}|${oracle.title}|${oracle.loaded}|${signature}`, (fragment) => {
    for (const question of questions) {
      const card = h("article", "oracle-question");
      const head = h("header");
      head.append(h("span", "oracle-index mono", `Q${fmtInt(Number(question.index) + 1)}`), h("span", "oracle-text", short(question.text || "untitled question")));
      card.append(head);
      const list = h("ul", "oracle-choices");
      const correctSet = new Set((Array.isArray(question.correct) ? question.correct : []).map(Number));
      for (const choice of Array.isArray(question.choices) ? question.choices : []) {
        const item = h("li", "oracle-choice", short(choice.text || "—"));
        const isCorrect = choice.correct === true || correctSet.has(Number(choice.index));
        item.dataset.correct = isCorrect ? "true" : "false";
        list.append(item);
      }
      card.append(list);
      fragment.append(card);
    }
  });

  const empty = byId("oracle-empty");
  if (empty) empty.hidden = questions.length > 0;
  renderQuizResults();
}
function renderQuizResults() {
  const results = store.quizResults;
  rebuild(byId("quiz-results"), results.map((result) => result.uuid).join("|"), (fragment) => {
    for (const result of results) {
      const button = h("button", "quiz-result");
      button.type = "button";
      button.dataset.uuid = String(result.uuid || "");
      button.append(h("strong", "quiz-result-title", short(result.title || result.uuid || "untitled")),
        h("span", "quiz-result-hint", short(result.description || result.uuid || "")));
      button.addEventListener("click", () => loadQuiz(button, result.uuid));
      fragment.append(button);
    }
  });
}

function renderRecon(snapshot) {
  const recon = snapshot.recon || {};
  const found = Array.isArray(recon.found) ? recon.found : [];
  setText("recon-scanned", fmtInt(recon.scanned));
  setText("recon-found", fmtInt(found.length));
  setStatus("recon-state", recon.running ? "scanning" : recon.scanned > 0 ? "stopped" : "idle");

  rebuild(byId("recon-list"), found.map((item) => (typeof item === "object" && item !== null ? item.pin : item)).join("|"), (fragment) => {
    for (const item of found) {
      const pin = typeof item === "object" && item !== null ? item.pin ?? "—" : item;
      const chip = h("button", "recon-chip mono", pin);
      chip.type = "button";
      chip.title = "use this PIN";
      chip.addEventListener("click", () => {
        const input = byId("pin-input");
        if (input) { input.value = String(pin).replace(/\D/g, "").slice(0, 8); input.focus(); }
      });
      fragment.append(chip);
    }
  });
}

/* --- actions ------------------------------------------------------ */

async function connectTarget(button) {
  const pinInput = byId("pin-input");
  const pin = String(pinInput?.value || "").replace(/\D/g, "");
  if (!/^\d{6,8}$/.test(pin)) { toast("danger", "PIN must be 6–8 digits"); pinInput?.focus(); return; }
  const quizId = String(byId("quiz-input")?.value || "").trim();
  await postAction(button, "/api/target", quizId ? { pin, quizId } : { pin },
    (result) => `target ${result?.target?.pin || pin} · ${result?.target?.status || "resolving"}`);
}

async function joinMain(button) {
  const input = byId("main-name");
  let name = String(input?.value || "").trim();
  if (!name) {
    name = `ghost_${Math.floor(100 + Math.random() * 900)}`;
    if (input) input.value = name;
  }
  await postAction(button, "/api/main/join", { name }, (result) => `joined as ${result?.main?.name || name}`);
}

let answerPending = false;

async function submitAnswer(index, tile) {
  if (answerPending) return;
  answerPending = true;
  if (tile) { tile.dataset.pending = "true"; tile.disabled = true; }
  try {
    await api("POST", "/api/main/answer", { choice: index });
    toast("ok", `answer ${index + 1} sent`);
  } catch (error) {
    toast("danger", error && error.message ? error.message : "answer failed");
  } finally {
    answerPending = false;
    if (tile) { delete tile.dataset.pending; tile.disabled = false; }
  }
}

async function toggleModule(moduleEl) {
  const name = moduleEl.dataset.module;
  if (!name) return;
  const enabled = moduleEl.dataset.on !== "true";
  applyModuleState(moduleEl, enabled);
  updateModuleCount();
  try {
    const result = await api("POST", "/api/modules", { name, enabled });
    if (result?.modules && store.snapshot) {
      store.snapshot.modules = { ...store.snapshot.modules, ...result.modules };
      renderModules(store.snapshot);
    }
  } catch (error) {
    applyModuleState(moduleEl, !enabled);
    updateModuleCount();
    toast("danger", error && error.message ? error.message : "module toggle failed");
  }
}

/** Show the naming fields that match the selected flooder mode. */
function syncFloodFields() {
  const custom = byId("flood-name-mode")?.value === "custom";
  byId("flood-style-field")?.classList.toggle("hidden", custom);
  byId("flood-custom-fields")?.classList.toggle("hidden", !custom);
  byId("flood-names-field")?.classList.toggle("hidden", !custom);
  const hint = byId("flood-hint");
  if (hint) {
    hint.textContent = custom
      ? "a prefix becomes prefix1, prefix2, … · pasted names are used in order · blanks fill with random names."
      : "each bot gets a unique random name in the chosen style.";
  }
}

/** Build the naming part of a spawn/flood body from the flooder controls. */
function readNaming() {
  const custom = byId("flood-name-mode")?.value === "custom";
  if (!custom) {
    const style = String(byId("flood-name-style")?.value || "ghost");
    return { nameMode: "random", nameStyle: NAME_STYLES.includes(style) ? style : "ghost" };
  }
  const naming = { nameMode: "custom" };
  const prefix = String(byId("flood-prefix")?.value || "").trim().slice(0, 24);
  if (prefix) naming.namePrefix = prefix;
  const raw = String(byId("flood-names")?.value || "");
  const names = raw.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean).slice(0, 200).map((entry) => entry.slice(0, 24));
  if (names.length) naming.names = names;
  return naming;
}

/** Whether the flooder's auto-answer toggle is on. */
function readAutoAnswer() {
  return byId("flood-autoanswer")?.getAttribute("aria-checked") === "true";
}

/** Flip the flooder auto-answer toggle. */
function toggleFloodAutoAnswer() {
  const toggle = byId("flood-autoanswer");
  if (!toggle) return;
  const next = toggle.getAttribute("aria-checked") !== "true";
  toggle.classList.toggle("on", next);
  toggle.setAttribute("aria-checked", next ? "true" : "false");
}

/** Whether the flooder's reaction-spam toggle is on. */
function readReactionSpam() {
  return byId("flood-reactions")?.getAttribute("aria-checked") === "true";
}

/** Flip the flooder reaction-spam toggle. */
function toggleFloodReactions() {
  const toggle = byId("flood-reactions");
  if (!toggle) return;
  const next = toggle.getAttribute("aria-checked") !== "true";
  toggle.classList.toggle("on", next);
  toggle.setAttribute("aria-checked", next ? "true" : "false");
}

async function startFlood(button) {
  const count = clampInt(byId("flood-count")?.value, 1, 200, 25);
  const autoAnswer = readAutoAnswer();
  const reactionSpam = readReactionSpam();
  const payload = { count, ...readNaming(), autoAnswer, reactionSpam };
  const extra = `${autoAnswer ? " · auto-answer on (perfect score)" : ""}${reactionSpam ? " · reactions on" : ""}`;
  await postAction(button, "/api/flood/start", payload, `flood started — ${fmtInt(count)} bots${extra}`);
}

async function spawnPool(button) {
  const count = clampInt(byId("flood-count")?.value, 1, 200, 10);
  const autoAnswer = readAutoAnswer();
  const reactionSpam = readReactionSpam();
  const payload = { count, ...readNaming(), autoAnswer, reactionSpam };
  const extra = `${autoAnswer ? " · auto-answer on (perfect score)" : ""}${reactionSpam ? " · reactions on" : ""}`;
  await postAction(button, "/api/bots/spawn", payload, `spawn requested — ${fmtInt(count)} bots${extra}`);
}

function stopFlood(button) {
  return postAction(button, "/api/flood/stop", undefined, (result) => `flood stopped (${fmtInt(result?.stopped ?? 0)})`);
}

function stopAllBots(button) {
  return postAction(button, "/api/bots/stop", {}, (result) => {
    const stopped = Number(result?.stopped) || 0;
    return `stopped ${fmtInt(stopped)} bot${stopped === 1 ? "" : "s"}`;
  });
}

async function searchQuizzes(button) {
  const query = String(byId("quiz-search")?.value || "").trim();
  if (query.length < 2) { toast("danger", "type at least 2 characters"); return; }
  await withBusy(button, async () => {
    const result = await api("GET", `/api/oracle/search?q=${encodeURIComponent(query)}`);
    store.quizResults = Array.isArray(result?.results) ? result.results : [];
    renderQuizResults();
    toast("ok", `${fmtInt(store.quizResults.length)} result${store.quizResults.length === 1 ? "" : "s"}`);
  });
}
async function loadQuiz(button, quizId) {
  const id = String(quizId || byId("quiz-input")?.value || "").trim();
  if (!id) { toast("danger", "enter a quiz uuid to pre-load (optional)"); return; }
  await postAction(button, "/api/oracle/load", { quizId: id }, (result) => `key pre-loaded: ${result?.oracle?.title || id}`);
}

async function startRecon(button) {
  const start = clampInt(byId("recon-start")?.value, 0, 99999999, 0);
  const end = clampInt(byId("recon-end")?.value, 0, 99999999, 0);
  if (!start || !end || start > end) { toast("danger", "range must be numeric and start ≤ end"); return; }
  const concurrency = clampInt(byId("recon-concurrency")?.value, 1, 64, 8);
  await postAction(button, "/api/recon/scan", { start, end, concurrency }, `scanning ${fmtInt(end - start + 1)} pins`);
}
function stopRecon(button) { return postAction(button, "/api/recon/stop", undefined, "scan stopped"); }
function writeReport(button) {
  return postAction(button, "/api/report", undefined, (result) => `report → ${result?.path || "written"}`);
}

async function saveSettings(button) {
  const min = clampInt(byId("set-delay-min")?.value, 0, 10000, 350);
  const max = clampInt(byId("set-delay-max")?.value, 0, 15000, 1200);
  const settings = {
    delayMinMs: Math.min(min, max),
    delayMaxMs: Math.max(min, max),
    accuracy: clampInt(byId("set-accuracy")?.value, 0, 100, 100),
    joinDelayMs: clampInt(byId("set-join-delay")?.value, 0, 5000, 120),
    nameStyle: String(byId("set-name-style")?.value || "ghost"),
    maxBots: clampInt(byId("set-max-bots")?.value, 1, 500, 100),
  };
  await withBusy(button, async () => {
    const result = await api("POST", "/api/settings", { settings });
    if (result?.settings && store.snapshot) store.snapshot.settings = result.settings;
    scheduleRender();
    toast("ok", "settings saved");
  });
}

async function resetConsole(button) {
  const confirmed = await confirmAction({
    title: "reset console",
    danger: true,
    confirmLabel: "reset",
    message: "Stops every bot, drops the target, clears the main session and wipes the log. This cannot be undone.",
  });
  if (!confirmed) return;
  const result = await postAction(button, "/api/reset", undefined, "console reset");
  if (result) store.clearedAt = 0;
}

function clearLogView() {
  store.clearedAt = Date.now();
  scheduleRender();
  toast("ok", "log view cleared");
}
function exportLog() {
  const filter = store.filter.trim().toLowerCase();
  const entries = store.log.filter((entry) => entry.ts > store.clearedAt && (!filter || `${entry.level} ${entry.msg}`.toLowerCase().includes(filter)));
  if (!entries.length) { toast("danger", "nothing to export"); return; }
  const text = entries
    .map((entry) => `${new Date(entry.ts).toISOString()} ${String(entry.level).toUpperCase().padEnd(5)} ${entry.msg}`)
    .join("\r\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const anchor = h("a");
  anchor.href = url;
  anchor.download = `spectre-${fmtStamp(Date.now())}.log`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast("ok", `exported ${fmtInt(entries.length)} line${entries.length === 1 ? "" : "s"}`);
}

/* --- auth gate ---------------------------------------------------- */

/** Signed-in account, or null while the gate is up. */
let currentUser = null;
/** "login" | "register" — which half of the gate is showing. */
let authMode = "login";
let authNeedsSetup = false;
let authSignupsOpen = false;
let authDisabled = false;
let authLicenseRequired = false;
let authBusy = false;
/** Referral code captured from `?ref=CODE` on the invite link. */
let authReferralInvite = "";

/** @param {string} message */
function showAuthError(message) {
  const node = byId("auth-error");
  if (!node) return;
  node.textContent = message || "";
  node.classList.toggle("hidden", !message);
}

/** @param {"login"|"register"} mode */
function setAuthMode(mode) {
  const canRegister = authNeedsSetup || authSignupsOpen || authLicenseRequired;
  authMode = authNeedsSetup || (mode === "register" && canRegister) ? "register" : "login";
  const register = authMode === "register";

  const loginTab = byId("auth-login-tab");
  const registerTab = byId("auth-register-tab");
  if (loginTab) {
    loginTab.hidden = authNeedsSetup;
    loginTab.classList.toggle("active", !register);
    loginTab.setAttribute("aria-selected", register ? "false" : "true");
  }
  if (registerTab) {
    registerTab.hidden = !canRegister;
    registerTab.classList.toggle("active", register);
    registerTab.setAttribute("aria-selected", register ? "true" : "false");
  }
  // One option only (first-run owner, or closed sign-ups): the segmented control is noise.
  const tabs = byId("auth-tabs");
  if (tabs) tabs.hidden = authNeedsSetup || !canRegister;

  byId("auth-display-field")?.classList.toggle("hidden", !register);
  byId("auth-confirm-field")?.classList.toggle("hidden", !register);
  const needsLicense = register && authLicenseRequired && !authNeedsSetup;
  byId("auth-license-field")?.classList.toggle("hidden", !needsLicense);
  const license = byId("auth-license");
  if (license) license.required = needsLicense;
  // Referral codes are optional on every sign-up form (first-run owner setup excepted).
  const showReferral = register && !authNeedsSetup && !authDisabled;
  byId("auth-referral-field")?.classList.toggle("hidden", !showReferral);
  const referral = byId("auth-referral");
  if (referral) {
    referral.required = false;
    if (showReferral && authReferralInvite && !referral.value) referral.value = authReferralInvite;
  }
  const submit = byId("auth-submit");
  if (submit) submit.textContent = register ? "create account" : "sign in";
  const password = byId("auth-password");
  if (password) password.setAttribute("autocomplete", register ? "new-password" : "current-password");
  const hint = byId("auth-hint");
  if (hint) hint.textContent = register ? "10 characters minimum · hashed locally" : "10 characters minimum";
  const heading = byId("auth-heading");
  if (heading) heading.textContent = register ? (authNeedsSetup ? "create the owner account" : "create your account") : "sign in to your console";
  const copy = byId("auth-copy");
  if (copy) {
    copy.textContent = register
      ? authReferralInvite
        ? "You were invited — create an account with this code and get 24 hours free, no key needed."
        : needsLicense
          ? "Paste the access key from your order, or a friend's referral code for 24 hours free."
          : "Pick a username and a password. This account stays on this server."
      : "One account per access key. Sign in to lock a PIN and start playing.";
  }
  const note = byId("auth-note");
  if (note) {
    note.textContent = authNeedsSetup
      ? "first account becomes the owner"
      : register && showReferral
        ? needsLicense
          ? "an access key or a referral code opens your account — one key, one account"
          : "referral codes give 24 hours free — accounts stay on this server"
        : needsLicense
          ? "every account needs an unused access key — one key, one account"
          : canRegister
            ? "accounts stay on this server"
            : "sign-ups are closed — sign in with your account";
  }
  showAuthError("");
}

/** @param {string} [reason] */
function lockApp(reason) {
  currentUser = null;
  referralView = null;
  renderReferral();
  if (stealth?.active) stealth.exit();
  document.body.classList.add("auth-locked");
  const screen = byId("auth-screen");
  if (screen) screen.hidden = false;
  const password = byId("auth-password");
  if (password) password.value = "";
  showAuthError(reason || "");
  syncPlan();
  window.setTimeout(() => byId("auth-username")?.focus(), 80);
}

function handleUnauthenticated() {
  if (!currentUser) return;
  intentionalClose = true;
  try { socket?.close(); } catch { /* already closed */ }
  socket = null;
  socketLive = false;
  lockApp("session ended — sign in again");
}

function syncAccount() {
  const name = currentUser?.displayName || currentUser?.username || "—";
  setText("who-name", name);
  setText("account-name", name);
  setText("account-username", `@${currentUser?.username || "—"}`);
  const role = byId("account-role");
  if (role) role.textContent = currentUser?.role || "operator";
  const display = byId("account-display");
  if (display && document.activeElement !== display) display.value = currentUser?.displayName || "";
  const canSignOut = Boolean(currentUser) && !authDisabled;
  for (const id of ["side-logout", "account-logout"]) {
    const node = byId(id);
    if (node) node.hidden = !canSignOut;
  }
  syncPlan();
}

/** Plan badge on the account card + visibility of the owner key vault. */
function syncPlan() {
  const badge = byId("account-plan");
  const lic = currentUser?.license || null;
  let label = "no plan";
  if (currentUser?.role === "owner") label = "owner · unlimited";
  else if (lic?.revoked) label = "revoked — renew";
  else if (lic?.plan && lic?.active !== false) {
    const until = lic.expiresAt ? `until ${String(lic.expiresAt).slice(0, 10)}` : "lifetime";
    const expired = lic.expiresAt && Date.parse(lic.expiresAt) <= Date.now();
    label = expired ? "expired — renew" : `${lic.plan} · ${until}`;
  }
  if (badge) {
    badge.textContent = label;
    badge.dataset.state = label.includes("renew") || label.includes("expired") ? "danger" : "ok";
  }
  const vault = byId("licenses-card");
  if (vault) vault.hidden = !currentUser || currentUser.role !== "owner" || authDisabled;
  // The admin console tab and panel exist only for the owner account.
  const isOwner = Boolean(currentUser) && currentUser.role === "owner";
  const adminTab = byId("tab-admin");
  if (adminTab) adminTab.hidden = !isOwner;
  const adminPanel = byId("panel-admin");
  if (!isOwner && adminPanel) {
    adminPanel.classList.remove("active");
    adminPanel.hidden = true;
    if (activePanel === "admin") setPanel("play");
  }
}

/** @param {any} user */
function enterApp(user) {
  currentUser = user || null;
  authNeedsSetup = false;
  document.body.classList.remove("auth-locked");
  const screen = byId("auth-screen");
  if (screen) screen.hidden = true;
  byId("auth-form")?.reset();
  showAuthError("");
  syncAccount();
  startDashboard();
  if (currentUser?.role === "owner") {
    loadLicenses();
    loadAdminUsers();
  }
  loadAnnouncements();
  loadReferral();
  if (currentUser && currentUser.tutorialSeen === false) {
    currentUser.tutorialSeen = true;
    api("POST", "/api/auth/prefs", { tutorialSeen: true }).catch(() => { /* non-critical */ });
  }
}

/** @param {SubmitEvent} [event] */
async function submitAuth(event) {
  event?.preventDefault();
  if (authBusy) return;

  const username = String(byId("auth-username")?.value || "").trim();
  const password = String(byId("auth-password")?.value || "");
  const register = authMode === "register";
  const needsLicense = register && authLicenseRequired && !authNeedsSetup;
  const licenseKey = String(byId("auth-license")?.value || "").trim();
  const referralCode = register ? String(byId("auth-referral")?.value || "").trim() : "";

  if (!username) { showAuthError("enter a username"); byId("auth-username")?.focus(); return; }
  if (!password) { showAuthError("enter a password"); byId("auth-password")?.focus(); return; }
  if (register && password !== String(byId("auth-confirm")?.value || "")) {
    showAuthError("passwords do not match");
    byId("auth-confirm")?.focus();
    return;
  }
  if (needsLicense && !licenseKey && !referralCode) {
    showAuthError("paste the access key you were sent, or a friend's referral code");
    byId("auth-license")?.focus();
    return;
  }

  const button = byId("auth-submit");
  authBusy = true;
  if (button) { button.disabled = true; button.dataset.busy = "true"; }
  showAuthError("");

  try {
    const displayName = String(byId("auth-display")?.value || "").trim();
    const registerBody = { username, password };
    if (displayName) registerBody.displayName = displayName;
    if (needsLicense && licenseKey) registerBody.licenseKey = licenseKey;
    if (!licenseKey && referralCode) registerBody.referralCode = referralCode;
    const data = register
      ? await api("POST", "/api/auth/register", registerBody)
      : await api("POST", "/api/auth/login", { username, password });
    enterApp(data?.user || null);
  } catch (error) {
    showAuthError(error?.message || "sign in failed");
    byId("auth-password")?.select();
  } finally {
    authBusy = false;
    if (button) { button.disabled = false; delete button.dataset.busy; }
  }
}

async function signOut() {
  try {
    await api("POST", "/api/auth/logout", {});
  } catch {
    /* the cookie is cleared server-side either way; a dead session still signs out */
  }
  intentionalClose = true;
  try { socket?.close(); } catch { /* already gone */ }
  socket = null;
  socketLive = false;
  // Re-read who may register now: the first account closes sign-ups unless the
  // server runs with SPECTRE_SIGNUPS=open, so a stale flag would show a dead tab.
  try {
    const status = await api("GET", "/api/auth/status");
    authNeedsSetup = status?.needsSetup === true;
    authSignupsOpen = status?.signupsOpen === true || authNeedsSetup;
    authLicenseRequired = status?.licenseRequired === true;
  } catch {
    authSignupsOpen = false;
  }
  setAuthMode(authNeedsSetup ? "register" : "login");
  lockApp("");
  toast("ok", "signed out");
}

/** Bring the landing's access card into view, optionally switching it to register. */
function focusAccess(mode) {
  if (mode) setAuthMode(mode);
  const screen = byId("auth-screen");
  screen?.scrollIntoView({ behavior: "smooth", block: "center" });
  window.setTimeout(() => byId("auth-username")?.focus({ preventScroll: true }), 260);
}

/* --- crypto checkout ---------------------------------------------- */

/** Display names for plan ids; prices come from GET /api/pay/config. */
const PAY_PLAN_NAMES = { day: "Day pass", week: "Week pass", month: "Month pass", lifetime: "Lifetime" };

/** @type {{enabled: boolean, plans: Array<{id:string,label:string,days:number|null,eur:number}>, coins: Array<{id:string,name:string,network:string,address:string}>}|null} */
let payConfig = null;
/** @type {any|null} */
let payOrder = null;
let payBusy = false;
let payPollTimer = 0;
let payTickTimer = 0;

/** @param {string} message @param {"ok"|"err"|""} [kind] */
function payStatus(message, kind = "") {
  const node = byId("checkout-status");
  if (!node) return;
  node.textContent = message || "";
  node.dataset.kind = kind;
}

/** @param {number} milliseconds */
function fmtCountdown(milliseconds) {
  const total = Math.max(0, Math.ceil((Number(milliseconds) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${pad2(minutes)}:${pad2(seconds)}` : `${pad2(minutes)}:${pad2(seconds)}`;
}

async function loadPayConfig() {
  try {
    payConfig = await api("GET", "/api/pay/config");
  } catch {
    payConfig = null;
  }
  renderPayConfig();
}

function renderPayConfig() {
  const start = byId("checkout-start");
  const coinSelect = byId("checkout-coin");
  const planSelect = byId("checkout-plan");
  const config = payConfig;
  if (!config) {
    if (start) start.disabled = true;
    payStatus("checkout is unreachable right now — reload the page in a moment.", "err");
    return;
  }
  if (Array.isArray(config.coins) && coinSelect) {
    const current = coinSelect.value;
    coinSelect.replaceChildren();
    for (const coin of config.coins) {
      const option = document.createElement("option");
      option.value = coin.id;
      option.textContent = `${coin.name} (${coin.id})`;
      coinSelect.append(option);
    }
    if (config.coins.some((coin) => coin.id === current)) coinSelect.value = current;
  }
  if (Array.isArray(config.plans) && planSelect) {
    const current = planSelect.value;
    planSelect.replaceChildren();
    for (const plan of config.plans) {
      const option = document.createElement("option");
      option.value = plan.id;
      option.textContent = `${PAY_PLAN_NAMES[plan.id] || plan.label} — €${plan.eur}`;
      planSelect.append(option);
    }
    if (config.plans.some((plan) => plan.id === current)) planSelect.value = current;
  }
  if (start) start.disabled = !config.enabled;
  if (!config.enabled) payStatus("crypto checkout is not enabled on this instance.", "err");
  updateCheckoutPlanLabel();
}

/** Plan id → the phrase that completes the checkout heading "Pay for …". */
const PAY_PLAN_PHRASES = { day: "a day pass", week: "a week pass", month: "a month pass", lifetime: "lifetime" };

function updateCheckoutPlanLabel() {
  const planSelect = byId("checkout-plan");
  const label = byId("checkout-plan-label");
  if (!planSelect || !label) return;
  label.textContent = PAY_PLAN_PHRASES[planSelect.value] || "your key";
}

function renderPayOrder() {
  const order = payOrder;
  const pick = byId("checkout-pick");
  const orderWrap = byId("checkout-order");
  const ticket = byId("checkout-ticket");
  const check = byId("checkout-check");
  const txWrap = byId("checkout-tx-wrap");
  const paid = byId("checkout-paid");
  const planSelect = byId("checkout-plan");
  const coinSelect = byId("checkout-coin");
  const stateChip = byId("checkout-state");
  const net = byId("checkout-net-note");
  const txLink = byId("checkout-tx-link");

  const exists = Boolean(order);
  const isPaid = Boolean(order) && order.status === "paid";
  const sub = byId("checkout-sub");
  if (sub) {
    sub.textContent = !exists
      ? "Pick a coin and open an order. The amount is the EUR price at the live rate plus a few digits that are yours alone — send it in one transfer and the key is issued here."
      : isPaid
        ? "Payment confirmed. Copy the key below, or create your account with it."
        : "Send the exact amount in one transfer. This page re-checks the chain every 12 seconds and issues your key here the moment it confirms.";
  }
  pick?.classList.toggle("hidden", exists);
  orderWrap?.classList.toggle("hidden", !exists);
  ticket?.classList.toggle("hidden", !exists || isPaid);
  txWrap?.classList.toggle("hidden", !exists || isPaid);
  check?.classList.toggle("hidden", !exists || isPaid);
  if (planSelect) planSelect.disabled = exists;
  if (coinSelect) coinSelect.disabled = exists;
  if (!exists) {
    paid?.classList.add("hidden");
    setText("checkout-key", "—");
    if (txLink) { txLink.removeAttribute("href"); txLink.classList.add("hidden"); }
    setText("checkout-timer", "2:00:00");
    renderPayCountdown();
    return;
  }
  const state = isPaid ? "paid" : order.status === "expired" ? "expired" : "open";
  setText("checkout-amount", `${order.amount} ${order.coin}`);
  setText("checkout-address", order.address);
  setText("checkout-network", `${order.coin} address`);
  setText("checkout-coin-note", `${order.coinName || order.coin} (${order.coin})`);
  setText("checkout-state", state);
  if (stateChip) stateChip.dataset.state = state;
  setText("checkout-summary", `${PAY_PLAN_NAMES[order.plan] || order.planLabel || order.plan} · €${order.eur} · ${order.coinName || order.coin} (${order.coin})`);
  if (net) {
    const network = String(order.network || "").trim();
    net.textContent = network ? `network · ${network}` : "";
    net.classList.toggle("hidden", !network);
  }
  renderPayCountdown();
  paid?.classList.toggle("hidden", !isPaid);
  setText("checkout-key", isPaid ? order.licenseKey || "—" : "—");
  if (txLink) {
    const explorer = isPaid && typeof order.explorerTx === "string" && order.explorerTx.startsWith("https://") ? order.explorerTx : "";
    if (explorer) { txLink.href = explorer; txLink.classList.remove("hidden"); }
    else { txLink.removeAttribute("href"); txLink.classList.add("hidden"); }
  }
}

function renderPayCountdown() {
  window.clearInterval(payTickTimer);
  payTickTimer = 0;
  const timer = byId("checkout-timer");
  if (!payOrder) {
    if (timer) delete timer.dataset.expired;
    return;
  }
  const paint = () => {
    if (!payOrder) return;
    const remaining = Date.parse(payOrder.expiresAt) - Date.now();
    const done = remaining <= 0 || payOrder.status === "expired";
    setText("checkout-timer", done ? "expired" : fmtCountdown(remaining));
    if (timer) timer.dataset.expired = done ? "true" : "false";
    if (done) {
      window.clearInterval(payTickTimer);
      payTickTimer = 0;
      const stateChip = byId("checkout-state");
      if (stateChip && payOrder.status === "pending") {
        stateChip.textContent = "expired";
        stateChip.dataset.state = "expired";
      }
    }
  };
  paint();
  if (payOrder.status === "pending") payTickTimer = window.setInterval(paint, 1000);
}

function stopPayPolling() {
  window.clearInterval(payPollTimer);
  payPollTimer = 0;
}

function schedulePayPolling() {
  stopPayPolling();
  payPollTimer = window.setInterval(() => {
    if (!payOrder || payOrder.status === "paid") { stopPayPolling(); return; }
    refreshPayOrder();
  }, 12000);
}

async function refreshPayOrder() {
  if (!payOrder) return;
  const id = payOrder.id;
  try {
    const data = await api("GET", `/api/pay/order/${encodeURIComponent(id)}`);
    if (!payOrder || payOrder.id !== id || !data?.order) return;
    payOrder = data.order;
    renderPayOrder();
    if (payOrder.status === "paid") {
      stopPayPolling();
      payStatus("", "");
      toast("ok", "payment confirmed — key issued");
    } else if (payOrder.status === "expired") {
      stopPayPolling();
      payStatus("order expired — a transfer mined within 15 minutes after expiry still settles: paste the transaction id and check.", "");
    }
  } catch {
    /* transient network error — the next tick retries */
  }
}

async function startPayOrder(button) {
  if (payBusy) return;
  const plan = byId("checkout-plan")?.value || "week";
  const coin = byId("checkout-coin")?.value || "BTC";
  payBusy = true;
  const label = button ? button.textContent : "";
  if (button) { button.disabled = true; button.dataset.busy = "true"; button.textContent = "opening order…"; }
  payStatus("opening order — fetching the live rate…", "");
  try {
    const data = await api("POST", "/api/pay/order", { plan, coin });
    payOrder = data?.order || null;
    if (!payOrder) throw new Error("the server did not return an order");
    const txid = byId("checkout-txid");
    if (txid) txid.value = "";
    renderPayOrder();
    payStatus("order open — send the exact amount, then wait. This page re-checks the chain every 12 seconds; leave it open.", "");
    schedulePayPolling();
  } catch (error) {
    payStatus(error?.message || "could not open an order", "err");
  } finally {
    payBusy = false;
    if (button) { button.disabled = false; delete button.dataset.busy; button.textContent = label; }
  }
}

async function checkPayOrder(button) {
  if (!payOrder || payBusy) return;
  const id = payOrder.id;
  const txid = String(byId("checkout-txid")?.value || "").trim();
  payBusy = true;
  const label = button ? button.textContent : "";
  if (button) { button.disabled = true; button.dataset.busy = "true"; button.textContent = "checking…"; }
  payStatus(txid ? "checking that transaction on-chain…" : "checking the wallet for your transfer…", "");
  try {
    const data = await api("POST", `/api/pay/order/${encodeURIComponent(id)}/check`, txid ? { txid } : {});
    if (!payOrder || payOrder.id !== id) return;
    payOrder = data?.order || payOrder;
    renderPayOrder();
    if (payOrder.status === "paid") {
      stopPayPolling();
      payStatus("", "");
      toast("ok", "payment confirmed — key issued");
    } else if (txid) {
      payStatus("no confirmed transfer with that id yet — wait a minute and check again.", "");
    } else if (payOrder.status === "expired") {
      payStatus("order expired — a transfer mined within 15 minutes after expiry still settles: paste the transaction id and check.", "");
    } else {
      payStatus("no matching transfer yet — keep this open, it keeps checking on its own.", "");
    }
  } catch (error) {
    payStatus(error?.message || "check failed", "err");
  } finally {
    payBusy = false;
    if (button) { button.disabled = false; delete button.dataset.busy; button.textContent = label; }
  }
}

function resetPayOrder() {
  stopPayPolling();
  window.clearInterval(payTickTimer);
  payTickTimer = 0;
  payOrder = null;
  const txid = byId("checkout-txid");
  if (txid) txid.value = "";
  renderPayOrder();
  payStatus("", "");
}

function openCheckout(planId) {
  const section = byId("checkout");
  if (!section) return;
  section.classList.remove("hidden");
  const planSelect = byId("checkout-plan");
  if (planSelect && planId && !payOrder) {
    planSelect.value = planId;
    updateCheckoutPlanLabel();
  }
  if (!payConfig) loadPayConfig();
  section.scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeCheckout() {
  const section = byId("checkout");
  if (section) section.classList.add("hidden");
  resetPayOrder();
}

function onCheckoutChoiceChange() {
  updateCheckoutPlanLabel();
  if (payOrder) resetPayOrder();
}

function useCheckoutKey() {
  const key = payOrder?.licenseKey;
  if (!key) return;
  const input = byId("auth-license");
  if (input) input.value = key;
  focusAccess("register");
  toast("ok", "key filled in — create your account");
}

/** @param {string} value @param {HTMLElement|null} button */
async function copyCheckoutValue(value, button) {
  const text = String(value || "");
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    if (button) {
      const label = button.textContent;
      button.textContent = "copied";
      window.setTimeout(() => { button.textContent = label; }, 1400);
    }
    toast("ok", "copied");
  } catch {
    toast("warn", "copy failed — select the text manually");
  }
}

function wireCheckout() {
  bind("checkout-close", "click", closeCheckout);
  bind("checkout-plan", "change", onCheckoutChoiceChange);
  bind("checkout-coin", "change", onCheckoutChoiceChange);
  bind("checkout-start", "click", () => startPayOrder(byId("checkout-start")));
  bind("checkout-check", "click", () => checkPayOrder(byId("checkout-check")));
  bind("checkout-copy-address", "click", () => copyCheckoutValue(payOrder?.address, byId("checkout-copy-address")));
  bind("checkout-copy-amount", "click", () => copyCheckoutValue(payOrder?.amount, byId("checkout-copy-amount")));
  bind("checkout-copy-key", "click", () => copyCheckoutValue(payOrder?.licenseKey, byId("checkout-copy-key")));
  bind("checkout-register", "click", useCheckoutKey);
  bind("checkout-new", "click", () => { resetPayOrder(); byId("checkout-plan")?.focus(); });
  loadPayConfig();
}

function wireLanding() {
  bind("landing-enter", "click", () => focusAccess(authNeedsSetup || authLicenseRequired ? "register" : "login"));
  bind("have-key-link", "click", (event) => { event.preventDefault(); focusAccess("register"); });
  bind("land-close-key", "click", () => focusAccess("register"));
  for (const cta of all("[data-plan-cta]")) {
    on(cta, "click", (event) => { event.preventDefault(); openCheckout(cta.dataset.planCta || "week"); });
  }
  wireCheckout();
}

/** Footer status line: reads the real /api/health and stays hidden if it fails. */
async function loadLandingStatus() {
  const node = byId("land-status");
  if (!node) return;
  try {
    const health = await api("GET", "/api/health");
    if (!health || !health.version) return;
    node.textContent = `console online · v${health.version}${health.demo ? " · demo" : ""}`;
    node.hidden = false;
  } catch {
    /* no answer — leave it hidden; a status line that guesses is worse than none */
  }
}

function wireAuth() {
  bind("auth-form", "submit", submitAuth);
  bind("auth-login-tab", "click", () => { if (authMode !== "login") setAuthMode("login"); });
  bind("auth-register-tab", "click", () => { if (authMode !== "register") setAuthMode("register"); });
  bind("auth-username", "input", () => showAuthError(""));
  bind("auth-password", "input", () => showAuthError(""));
  bind("auth-confirm", "input", () => showAuthError(""));
  bind("auth-license", "input", () => showAuthError(""));
  bind("auth-referral", "input", (event) => {
    if (event.target instanceof HTMLInputElement) {
      event.target.value = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
    }
    showAuthError("");
  });
}

/* --- account panel ------------------------------------------------ */

/** @param {string} message @param {"ok"|"err"} [kind] */
function accountMessage(message, kind) {
  const node = byId("account-msg");
  if (!node) return;
  node.textContent = message || "";
  node.dataset.kind = kind || "";
}

/** @param {HTMLElement|null} button */
function saveDisplayName(button) {
  const value = String(byId("account-display")?.value || "").trim();
  if (!value) { accountMessage("display name cannot be empty", "err"); return Promise.resolve(); }
  return withBusy(button, async () => {
    const data = await api("POST", "/api/auth/prefs", { displayName: value });
    if (data?.user) currentUser = data.user;
    syncAccount();
    accountMessage("saved", "ok");
    toast("ok", "display name saved");
  });
}

/** @param {HTMLElement|null} button */
function changePassword(button) {
  const currentPassword = String(byId("account-current")?.value || "");
  const newPassword = String(byId("account-new")?.value || "");
  if (!currentPassword || !newPassword) { accountMessage("both password fields are required", "err"); return Promise.resolve(); }
  if (newPassword.length < 10) { accountMessage("new password needs 10 characters", "err"); return Promise.resolve(); }
  return withBusy(button, async () => {
    const data = await api("POST", "/api/auth/password", { currentPassword, newPassword });
    if (data?.user) currentUser = data.user;
    const current = byId("account-current");
    const next = byId("account-new");
    if (current) current.value = "";
    if (next) next.value = "";
    accountMessage("changed · other sessions signed out", "ok");
    toast("ok", "password changed");
  });
}

/* --- referrals ---------------------------------------------------- */

/** @type {{code:string, invited:Array<{username:string, at:string|null, rewarded:boolean}>, count:number, daysEarned:number, referredBy:any}|null} */
let referralView = null;

/** @param {string} code */
function referralLink(code) {
  const origin = location.origin && location.origin !== "null" ? location.origin : "";
  return `${origin}/?ref=${encodeURIComponent(code)}`;
}

/** Normalize a `?ref=` invite code from the URL; "" when absent or malformed. */
function readInviteCode() {
  try {
    const raw = new URLSearchParams(location.search).get("ref") || "";
    return raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
  } catch {
    return "";
  }
}

function renderReferral() {
  const view = referralView;
  const code = view?.code || "";
  const codeInput = byId("referral-code");
  if (codeInput) codeInput.value = code || "—";
  const linkInput = byId("referral-link");
  if (linkInput) linkInput.value = code ? referralLink(code) : "—";
  const count = Number(view?.count) || 0;
  const earned = Number(view?.daysEarned) || 0;
  setText("referral-count", `${fmtInt(count)} invited${earned > 0 ? ` · +${fmtInt(earned)} day${earned === 1 ? "" : "s"}` : ""}`);
  const hint = byId("referral-hint");
  if (hint) {
    hint.textContent = view?.referredBy?.username
      ? `you joined with @${view.referredBy.username}'s code — share yours: a friend gets 24 hours free, you get +1 day when they sign up.`
      : "share the link — a friend who creates an account with your code gets 24 hours free, and your plan gains a day.";
  }
  const host = byId("referral-list");
  if (host) {
    host.replaceChildren();
    for (const entry of view?.invited || []) {
      const row = h("div", "referral-row");
      row.dataset.rewarded = entry.rewarded ? "true" : "false";
      row.append(
        h("span", "referral-who", `@${entry.username}`),
        h("span", "muted mono referral-when", fmtWhen(entry.at || "")),
        h("span", "pill referral-flag", entry.rewarded ? "+1 day" : "no bonus"),
      );
      host.append(row);
    }
  }
  const empty = byId("referral-empty");
  if (empty) empty.hidden = (view?.invited?.length || 0) > 0;
}

async function loadReferral() {
  if (!currentUser) return;
  try {
    const data = await api("GET", "/api/auth/referral");
    referralView = data?.referral || null;
  } catch {
    referralView = null;
  }
  renderReferral();
}

/* --- owner key vault ---------------------------------------------- */

let licenseView = { licenses: [], stats: null, plans: [], access: "" };

/** @param {string} text @param {string} label */
async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast("ok", `${label} copied`);
  } catch {
    toast("warn", "clipboard blocked — select and copy by hand");
  }
}

/** @param {string[]} keys @param {string} [hostId] */
function showMintedKeys(keys, hostId = "license-keys") {
  const host = byId(hostId);
  if (!host) return;
  host.replaceChildren();
  if (keys.length === 0) { host.hidden = true; return; }
  host.hidden = false;
  host.append(h("div", "keys-out-head", keys.length === 1 ? "new key — click to copy (shown once)" : `${keys.length} new keys — click each to copy (shown once)`));
  for (const key of keys) {
    const line = h("button", "key-line");
    line.type = "button";
    line.append(h("span", null, key), h("span", null, "copy"));
    line.addEventListener("click", () => copyText(key, "key"));
    host.append(line);
  }
}

function renderLicenses() {
  const { licenses, stats, plans, access } = licenseView;
  if (stats) {
    const parts = [`${fmtInt(stats.unused)} unused`, `${fmtInt(stats.active)} active`];
    if (Number(stats.expired) > 0) parts.push(`${fmtInt(stats.expired)} expired`);
    if (Number(stats.revoked) > 0) parts.push(`${fmtInt(stats.revoked)} revoked`);
    setText("license-stats", parts.join(" · "));
  } else {
    setText("license-stats", "0 unused");
  }
  setText("admin-keys-stats", stats ? `${fmtInt(stats.unused)} unused` : "0 unused");
  const accessBadge = byId("license-access-badge");
  if (accessBadge) {
    accessBadge.textContent = access ? `${access} mode` : "license";
    accessBadge.title = "how new accounts are admitted on this instance";
  }
  const planSelect = byId("license-plan");
  if (planSelect && plans.length > 0 && planSelect.dataset.synced !== "true") {
    planSelect.dataset.synced = "true";
    const currentValue = planSelect.value;
    planSelect.replaceChildren();
    for (const plan of plans) {
      const duration = plan.days === null || plan.days === undefined
        ? "never expires"
        : plan.label || `${plan.days} day${plan.days === 1 ? "" : "s"}`;
      const option = h("option", null, `${plan.id} — ${duration}`);
      option.value = plan.id;
      planSelect.append(option);
    }
    planSelect.value = plans.some((plan) => plan.id === currentValue) ? currentValue : plans[0]?.id || "month";
  }

  const list = byId("license-list");
  if (list) {
    list.replaceChildren();
    // The server returns the list newest first; keep that order so freshly minted keys stay on top.
    for (const record of licenses) {
      const status = String(record.status || "unused");
      const row = h("div", "lic-row");
      row.dataset.status = status;
      const who = record.redeemedByName ? `@${record.redeemedByName}` : record.note ? String(record.note) : "—";
      const when = record.expiresAt ? `exp ${String(record.expiresAt).slice(0, 10)}` : status === "unused" ? "not redeemed" : "never expires";
      row.append(
        h("span", "mono lic-key", `${record.prefix}…`),
        h("span", "lic-plan", record.plan || "—"),
        h("span", "pill lic-status", status),
        h("span", "lic-who", who),
        h("span", "lic-when", when),
      );
      if (status !== "revoked") {
        const revoke = h("button", "btn btn-danger btn-sm lic-action", "revoke");
        revoke.type = "button";
        revoke.addEventListener("click", () => revokeLicense(record));
        row.append(revoke);
      } else {
        row.append(h("span", "lic-action muted mono", "—"));
      }
      list.append(row);
    }
  }
  const empty = byId("license-empty");
  if (empty) empty.hidden = licenses.length > 0;
  syncAdminPlanSelects();
  const adminKeyStats = byId("admin-keys-stats");
  if (adminKeyStats) adminKeyStats.textContent = stats ? `${fmtInt(stats.unused)} unused` : "0 unused";
}

async function loadLicenses() {
  if (currentUser?.role !== "owner") return;
  try {
    const data = await api("GET", "/api/admin/licenses");
    licenseView = {
      licenses: Array.isArray(data?.licenses) ? data.licenses : [],
      stats: data?.stats || null,
      plans: Array.isArray(data?.plans) ? data.plans : [],
      access: data?.access || "",
    };
    renderLicenses();
  } catch (error) {
    toast("danger", error?.message || "could not load access keys");
  }
}

/** @param {HTMLElement|null} button */
function mintLicenses(button) {
  const plan = byId("license-plan")?.value || "month";
  const count = Math.max(1, Math.min(100, Number(byId("license-count")?.value) || 1));
  const note = String(byId("license-note")?.value || "").trim();
  return withBusy(button, async () => {
    const data = await api("POST", "/api/admin/licenses", { plan, count, note });
    showMintedKeys(Array.isArray(data?.keys) ? data.keys : []);
    toast("ok", `${count} ${plan} key${count === 1 ? "" : "s"} minted`);
    await loadLicenses();
  });
}

/** @param {any} record */
async function revokeLicense(record) {
  const ok = await confirmAction({
    title: "revoke access key",
    message: `Revoke ${record.prefix}… (${record.plan})? ${record.redeemedByName ? `@${record.redeemedByName} loses access immediately.` : "The key can no longer be redeemed."}`,
    confirmLabel: "revoke",
    danger: true,
  });
  if (!ok) return;
  try {
    await api("POST", "/api/admin/licenses/revoke", { id: record.id });
    toast("ok", `key ${record.prefix}… revoked`);
    await loadLicenses();
  } catch (error) {
    toast("danger", error?.message || "revoke failed");
  }
}

/* --- announcements + owner admin console -------------------------- */

const ANNOUNCEMENT_TEXT_MAX = 280;
const ANNOUNCEMENT_STORE_MAX = 50;
const ANNOUNCEMENT_DISMISS_KEY = "spectre-announcement-dismissed";
const ADMIN_PLAN_FALLBACK = [
  { id: "day", label: "24 hours", days: 1 },
  { id: "week", label: "7 days", days: 7 },
  { id: "month", label: "30 days", days: 30 },
  { id: "lifetime", label: "lifetime", days: null },
];

/** Newest first, same order the server returns. */
let announcementItems = [];
/** @type {Array<any>} */
let adminUsers = [];
/** @type {{total?:number,owners?:number,banned?:number,online?:number,activeLicenses?:number}|null} */
let adminStats = null;

/** Accepts epoch milliseconds or an ISO timestamp string (announcement `at`, ban `bannedAt`). */
/** @param {number|string} timestamp */
function fmtWhen(timestamp) {
  const ms = typeof timestamp === "number" ? timestamp : Date.parse(String(timestamp));
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function readDismissedAnnouncement() {
  try { return localStorage.getItem(ANNOUNCEMENT_DISMISS_KEY) || ""; } catch { return ""; }
}
/** @param {string} id */
function writeDismissedAnnouncement(id) {
  try { localStorage.setItem(ANNOUNCEMENT_DISMISS_KEY, id); } catch { /* private mode */ }
}

/** Show the latest broadcast as a banner under the header unless this browser dismissed it. */
function renderAnnouncementBar() {
  const bar = byId("announcement-bar");
  if (!bar) return;
  const item = announcementItems[0] || null;
  if (!item || readDismissedAnnouncement() === String(item.id)) {
    bar.hidden = true;
    return;
  }
  const alert = item.level === "alert";
  bar.hidden = false;
  bar.dataset.level = alert ? "alert" : "info";
  setText("announcement-level", alert ? "alert" : "notice");
  setText("announcement-text", item.text);
  setText("announcement-meta", `${item.by || "owner"} · ${fmtWhen(item.at)}`);
}

function dismissAnnouncement() {
  const item = announcementItems[0];
  if (!item) return;
  writeDismissedAnnouncement(String(item.id));
  renderAnnouncementBar();
}

/** A live broadcast arrived over the socket (or as the response to sending one). */
function handleAnnouncement(item) {
  if (!item || typeof item !== "object" || !item.text) return;
  const id = String(item.id || "");
  if (!id || announcementItems.some((entry) => entry.id === id)) return;
  announcementItems = [item, ...announcementItems].slice(0, ANNOUNCEMENT_STORE_MAX);
  renderAnnouncementBar();
  renderAdminAnnouncements();
  toast(item.level === "alert" ? "warn" : "ok", `broadcast — ${item.text}`);
}

async function loadAnnouncements() {
  if (!currentUser) return;
  try {
    const data = await api("GET", "/api/announcements");
    announcementItems = Array.isArray(data?.announcements) ? data.announcements.slice(0, ANNOUNCEMENT_STORE_MAX) : [];
    renderAnnouncementBar();
    renderAdminAnnouncements();
  } catch {
    /* the banner is optional; the console still runs without it */
  }
}

function updateBroadcastCount() {
  const text = String(byId("admin-broadcast-text")?.value || "");
  setText("admin-broadcast-count", `${text.length} / ${ANNOUNCEMENT_TEXT_MAX}`);
}

/** @param {HTMLElement|null} button */
function sendBroadcast(button) {
  const input = byId("admin-broadcast-text");
  const text = String(input?.value || "").trim();
  const level = byId("admin-broadcast-level")?.value === "alert" ? "alert" : "info";
  if (!text) { toast("warn", "write a message first"); input?.focus(); return Promise.resolve(null); }
  if (text.length > ANNOUNCEMENT_TEXT_MAX) { toast("warn", `keep it under ${ANNOUNCEMENT_TEXT_MAX} characters`); return Promise.resolve(null); }
  return withBusy(button, async () => {
    const data = await api("POST", "/api/admin/announcements", { text, level });
    if (input) { input.value = ""; updateBroadcastCount(); }
    if (data?.announcement) handleAnnouncement(data.announcement);
    return data;
  });
}

function renderAdminAnnouncements() {
  const host = byId("admin-announcements");
  if (!host) return;
  host.replaceChildren();
  for (const item of announcementItems) {
    const alert = item.level === "alert";
    const row = h("div", "admin-row");
    row.dataset.level = alert ? "alert" : "info";
    const body = h("div", "admin-row-main");
    const head = h("div", "admin-row-head");
    const levelBadge = h("span", "badge", alert ? "alert" : "info");
    levelBadge.dataset.kind = alert ? "danger" : "info";
    head.append(levelBadge, h("span", "muted mono admin-row-meta", `${item.by || "owner"} · ${fmtWhen(item.at)}`));
    body.append(head, h("p", "admin-row-text", item.text));
    const remove = h("button", "btn btn-danger btn-sm", "delete");
    remove.type = "button";
    remove.addEventListener("click", () => deleteAnnouncement(item, remove));
    row.append(body, remove);
    host.append(row);
  }
  const empty = byId("admin-announcements-empty");
  if (empty) empty.hidden = announcementItems.length > 0;
}

/** @param {any} item @param {HTMLElement|null} [button] */
function deleteAnnouncement(item, button) {
  return withBusy(button, async () => {
    await api("DELETE", `/api/admin/announcements/${encodeURIComponent(String(item.id || ""))}`);
    announcementItems = announcementItems.filter((entry) => entry.id !== item.id);
    renderAnnouncementBar();
    renderAdminAnnouncements();
    toast("ok", "broadcast deleted");
  });
}

async function clearAnnouncements() {
  const ok = await confirmAction({
    title: "clear broadcast history",
    message: "Remove every stored broadcast from the history? Nothing new is sent and open banners stay until dismissed.",
    confirmLabel: "clear all",
    danger: true,
  });
  if (!ok) return;
  await withBusy(null, async () => {
    const data = await api("POST", "/api/admin/announcements/clear", {});
    announcementItems = [];
    renderAnnouncementBar();
    renderAdminAnnouncements();
    const cleared = Number(data?.cleared) || 0;
    toast("ok", `${fmtInt(cleared)} broadcast${cleared === 1 ? "" : "s"} cleared`);
  });
}

/** @param {any} user */
function userPlanLabel(user) {
  if (user.role === "owner") return "owner · unlimited";
  const lic = user.license;
  if (!lic) return "no plan";
  if (lic.revoked) return "revoked";
  const until = lic.expiresAt ? String(lic.expiresAt).slice(0, 10) : "lifetime";
  const expired = Boolean(lic.expiresAt) && Date.parse(lic.expiresAt) <= Date.now();
  return expired ? `${lic.plan || "plan"} · expired` : `${lic.plan || "plan"} · ${until}`;
}

function renderAdminStats() {
  const stats = adminStats || {};
  const total = Number(stats.total ?? adminUsers.length);
  const online = Number(stats.online ?? 0);
  setText("admin-stat-total", fmtInt(total));
  setText("admin-stat-online", fmtInt(online));
  setText("admin-stat-active", fmtInt(stats.activeLicenses ?? 0));
  setText("admin-stat-banned", fmtInt(stats.banned ?? 0));
  setText("admin-stat-owners", fmtInt(stats.owners ?? 0));
  setText("admin-online", `${fmtInt(online)} online`);
  setText("admin-users-count", `${fmtInt(total)} account${total === 1 ? "" : "s"}`);
}

function renderAdminUsers() {
  const host = byId("admin-users");
  if (!host) return;
  host.replaceChildren();
  const plans = Array.isArray(licenseView.plans) && licenseView.plans.length > 0 ? licenseView.plans : ADMIN_PLAN_FALLBACK;
  for (const user of adminUsers) {
    const isSelf = user.id === currentUser?.id;
    const banned = user.banned === true;
    const row = h("div", "user-row");
    row.dataset.banned = banned ? "true" : "false";
    row.dataset.online = user.online ? "true" : "false";

    const head = h("div", "user-row-head");
    const identity = h("div", "user-row-id");
    identity.append(h("strong", null, user.displayName || user.username), h("span", "mono muted", ` @${user.username}`));
    const badges = h("div", "user-row-badges");
    const roleBadge = h("span", "badge", user.role === "owner" ? "owner" : "operator");
    roleBadge.dataset.kind = user.role === "owner" ? "live" : "info";
    badges.append(roleBadge);
    if (user.online) {
      const online = h("span", "badge", "online");
      online.dataset.kind = "live";
      badges.append(online);
    }
    if (banned) {
      const flag = h("span", "badge", "banned");
      flag.dataset.kind = "danger";
      badges.append(flag);
    }
    const planLabel = userPlanLabel(user);
    const planBadge = h("span", "badge badge-count", planLabel);
    planBadge.dataset.kind = planLabel === "revoked" || planLabel.includes("expired") ? "warn" : "info";
    badges.append(planBadge);
    const invitedCount = Array.isArray(user.referrals) ? user.referrals.length : 0;
    if (invitedCount > 0) {
      const refBadge = h("span", "badge badge-count", `invited ${invitedCount}`);
      refBadge.dataset.kind = "info";
      badges.append(refBadge);
    }
    head.append(identity, badges);
    row.append(head);

    if (banned) {
      const when = user.bannedAt ? fmtWhen(Date.parse(user.bannedAt)) : "";
      row.append(h("p", "user-row-note muted", `banned${when ? ` ${when}` : ""}${user.bannedReason ? ` — ${user.bannedReason}` : ""}`));
    }
    if (user.referredBy?.username) {
      row.append(h("p", "user-row-note muted", `joined via @${user.referredBy.username}'s referral code`));
    }

    if (isSelf) {
      row.append(h("p", "user-row-note muted", "this is your account — change your own password from the account card on the system tab."));
      host.append(row);
      continue;
    }

    const actions = h("div", "user-row-actions");
    if (banned) {
      const unban = h("button", "btn btn-primary btn-sm", "unban");
      unban.type = "button";
      unban.addEventListener("click", () => unbanUser(user));
      actions.append(unban);
    } else {
      const ban = h("button", "btn btn-danger btn-sm", "ban");
      ban.type = "button";
      ban.addEventListener("click", () => banUser(user));
      actions.append(ban);
    }
    const kick = h("button", "btn btn-ghost btn-sm", "kick");
    kick.type = "button";
    kick.disabled = !user.online;
    kick.title = user.online ? "cut every live socket for this account" : "no live session right now";
    kick.addEventListener("click", () => kickUser(user));
    actions.append(kick);

    const roleBtn = h("button", "btn btn-ghost btn-sm", user.role === "owner" ? "demote" : "make owner");
    roleBtn.type = "button";
    roleBtn.addEventListener("click", () => setUserRole(user));
    actions.append(roleBtn);

    const del = h("button", "btn btn-danger btn-sm", "delete");
    del.type = "button";
    del.addEventListener("click", () => deleteUser(user));
    actions.append(del);
    row.append(actions);

    const tools = h("div", "user-row-tools");
    const pw = h("input", "input input-sm user-pw");
    pw.type = "password";
    pw.maxLength = 200;
    pw.placeholder = "new password (6+)";
    pw.autocomplete = "new-password";
    pw.setAttribute("aria-label", `new password for ${user.username}`);
    const pwBtn = h("button", "btn btn-ghost btn-sm", "set password");
    pwBtn.type = "button";
    pwBtn.addEventListener("click", () => resetUserPassword(user, pwBtn, pw));
    pw.addEventListener("keydown", (event) => { if (event.key === "Enter") pwBtn.click(); });

    const planSelect = h("select", "select user-plan-select");
    planSelect.setAttribute("aria-label", `plan for ${user.username}`);
    for (const plan of plans) {
      const option = h("option", null, plan.label ? `${plan.id} — ${plan.label}` : String(plan.id));
      option.value = String(plan.id);
      planSelect.append(option);
    }
    const preferred = user.license?.plan && plans.some((plan) => plan.id === user.license.plan) ? user.license.plan : "month";
    if (plans.some((plan) => plan.id === preferred)) planSelect.value = preferred;
    const planBtn = h("button", "btn btn-ghost btn-sm", "grant plan");
    planBtn.type = "button";
    planBtn.addEventListener("click", () => grantUserLicense(user, planBtn, planSelect));

    tools.append(pw, pwBtn, planSelect, planBtn);
    if (user.license && !user.license.revoked) {
      const revoke = h("button", "btn btn-danger btn-sm", "revoke plan");
      revoke.type = "button";
      revoke.addEventListener("click", () => revokeUserLicense(user));
      tools.append(revoke);
    }
    row.append(tools);
    host.append(row);
  }
  const empty = byId("admin-users-empty");
  if (empty) empty.hidden = adminUsers.length > 0;
}

async function loadAdminUsers() {
  if (currentUser?.role !== "owner") return;
  try {
    const data = await api("GET", "/api/admin/users");
    adminUsers = Array.isArray(data?.users) ? data.users : [];
    adminStats = data?.stats || null;
    renderAdminStats();
    renderAdminUsers();
  } catch (error) {
    toast("danger", error?.message || "could not load accounts");
  }
}

function refreshAdmin() {
  return Promise.all([loadAdminUsers(), loadAnnouncements()]);
}

/** Fill the admin-tab plan selects from the server plan list (falls back to the four known plans). */
function syncAdminPlanSelects() {
  const plans = Array.isArray(licenseView.plans) && licenseView.plans.length > 0 ? licenseView.plans : ADMIN_PLAN_FALLBACK;
  for (const id of ["admin-key-plan", "admin-create-plan"]) {
    const select = byId(id);
    if (!select || select.dataset.synced === "true") continue;
    select.dataset.synced = "true";
    const currentValue = select.value;
    select.replaceChildren();
    for (const plan of plans) {
      const duration = plan.days === null || plan.days === undefined ? "never expires" : plan.label || `${plan.days} day${plan.days === 1 ? "" : "s"}`;
      const option = h("option", null, `${plan.id} — ${duration}`);
      option.value = plan.id;
      select.append(option);
    }
    select.value = plans.some((plan) => plan.id === currentValue) ? currentValue : plans[0]?.id || "month";
  }
}

/** @param {HTMLElement|null} button */
function createAdminUser(button) {
  const username = String(byId("admin-create-username")?.value || "").trim().toLowerCase();
  const password = String(byId("admin-create-password")?.value || "");
  const displayName = String(byId("admin-create-display")?.value || "").trim();
  const plan = byId("admin-create-plan")?.value || "lifetime";
  const role = byId("admin-create-role")?.value === "owner" ? "owner" : "operator";
  if (!/^[a-z0-9][a-z0-9._-]{2,23}$/.test(username)) {
    toast("warn", "username must be 3–24 chars: letters, digits, dot, dash or underscore");
    byId("admin-create-username")?.focus();
    return Promise.resolve(null);
  }
  if (password.length < 6) {
    toast("warn", "password needs at least 6 characters");
    byId("admin-create-password")?.focus();
    return Promise.resolve(null);
  }
  return withBusy(button, async () => {
    const body = { username, password, plan, role };
    if (displayName) body.displayName = displayName;
    const data = await api("POST", "/api/admin/users/create", body);
    const created = data?.user;
    for (const id of ["admin-create-username", "admin-create-password", "admin-create-display"]) {
      const input = byId(id);
      if (input) input.value = "";
    }
    const label = `created @${created?.username || username}`;
    setText("admin-create-msg", label);
    toast("ok", `${label} · ${plan} access`);
    await loadAdminUsers();
    await loadLicenses();
    return data;
  });
}

/** @param {HTMLElement|null} button */
function mintAdminKeys(button) {
  const plan = byId("admin-key-plan")?.value || "month";
  const count = Math.max(1, Math.min(100, Number(byId("admin-key-count")?.value) || 1));
  const note = String(byId("admin-key-note")?.value || "").trim();
  return withBusy(button, async () => {
    const data = await api("POST", "/api/admin/licenses", { plan, count, note });
    showMintedKeys(Array.isArray(data?.keys) ? data.keys : [], "admin-key-keys");
    const noteInput = byId("admin-key-note");
    if (noteInput) noteInput.value = "";
    toast("ok", `${count} ${plan} key${count === 1 ? "" : "s"} minted`);
    await loadLicenses();
    return data;
  });
}

/** @param {any} user */
async function banUser(user) {
  const reason = String(byId("admin-ban-reason")?.value || "").trim();
  const ok = await confirmAction({
    title: "ban account",
    message: `Ban @${user.username}?${reason ? ` Reason: ${reason}.` : ""} Live sessions end now and the account cannot sign in until unbanned.`,
    confirmLabel: "ban",
    danger: true,
  });
  if (!ok) return;
  await withBusy(null, async () => {
    const data = await api("POST", "/api/admin/users/ban", { id: user.id, reason });
    const input = byId("admin-ban-reason");
    if (input) input.value = "";
    const kicked = Number(data?.kicked) || 0;
    toast("ok", `@${user.username} banned${kicked ? ` · ${kicked} session${kicked === 1 ? "" : "s"} cut` : ""}`);
    await loadAdminUsers();
  });
}

/** @param {any} user */
function unbanUser(user) {
  return withBusy(null, async () => {
    await api("POST", "/api/admin/users/unban", { id: user.id });
    toast("ok", `@${user.username} unbanned`);
    await loadAdminUsers();
  });
}

/** @param {any} user */
function kickUser(user) {
  return withBusy(null, async () => {
    const data = await api("POST", "/api/admin/users/kick", { id: user.id });
    const kicked = Number(data?.kicked) || 0;
    toast("ok", kicked ? `@${user.username} kicked · ${kicked} session${kicked === 1 ? "" : "s"} cut` : `@${user.username} has no live session`);
    await loadAdminUsers();
  });
}

/** @param {any} user */
async function setUserRole(user) {
  const next = user.role === "owner" ? "operator" : "owner";
  const ok = await confirmAction({
    title: next === "owner" ? "promote to owner" : "demote to operator",
    message: next === "owner"
      ? `Give @${user.username} full owner access, including this admin console and every account?`
      : `Remove owner access from @${user.username}? The last remaining owner cannot be demoted.`,
    confirmLabel: next === "owner" ? "promote" : "demote",
    danger: next !== "owner",
  });
  if (!ok) return;
  await withBusy(null, async () => {
    await api("POST", "/api/admin/users/role", { id: user.id, role: next });
    toast("ok", `@${user.username} is now ${next}`);
    await loadAdminUsers();
  });
}

/** @param {any} user @param {HTMLElement|null} button @param {HTMLInputElement|null} input */
function resetUserPassword(user, button, input) {
  const password = String(input?.value || "");
  if (password.length < 6) { toast("warn", "new password needs at least 6 characters"); input?.focus(); return Promise.resolve(null); }
  return withBusy(button, async () => {
    const data = await api("POST", "/api/admin/users/password", { id: user.id, password });
    if (input) input.value = "";
    toast("ok", `@${user.username} password reset${Number(data?.kicked) ? " · sessions signed out" : ""}`);
    await loadAdminUsers();
  });
}

/** @param {any} user @param {HTMLElement|null} button @param {HTMLSelectElement|null} select */
function grantUserLicense(user, button, select) {
  const plan = String(select?.value || "month");
  return withBusy(button, async () => {
    await api("POST", "/api/admin/users/license", { id: user.id, plan });
    toast("ok", `@${user.username} granted ${plan}`);
    await loadAdminUsers();
  });
}

/** @param {any} user */
async function revokeUserLicense(user) {
  const ok = await confirmAction({
    title: "revoke plan",
    message: `Revoke @${user.username}'s plan? Live sessions end now and the console locks until you grant a plan again.`,
    confirmLabel: "revoke",
    danger: true,
  });
  if (!ok) return;
  await withBusy(null, async () => {
    const data = await api("POST", "/api/admin/users/revoke-license", { id: user.id });
    toast("ok", `@${user.username} plan revoked${Number(data?.kicked) ? " · session cut" : ""}`);
    await loadAdminUsers();
  });
}

/** @param {any} user */
async function deleteUser(user) {
  const ok = await confirmAction({
    title: "delete account",
    message: `Delete @${user.username} permanently? Live sessions end now and the account cannot be recovered.`,
    confirmLabel: "delete",
    danger: true,
  });
  if (!ok) return;
  await withBusy(null, async () => {
    await api("POST", "/api/admin/users/delete", { id: user.id });
    toast("ok", `@${user.username} deleted`);
    await loadAdminUsers();
  });
}

/* --- wiring ------------------------------------------------------- */

function wireModules() {
  for (const moduleEl of all(".module[data-module]")) {
    on(moduleEl, "click", (event) => {
      if (event.target instanceof Element && event.target.closest("input, a")) return;
      toggleModule(moduleEl);
    });
    const toggle = moduleEl.querySelector(".switch");
    if (toggle && !(toggle instanceof HTMLButtonElement)) {
      toggle.setAttribute("role", "switch");
      if (!toggle.hasAttribute("tabindex")) toggle.setAttribute("tabindex", "0");
      on(toggle, "keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleModule(moduleEl); }
      });
    }
    applyModuleState(moduleEl, moduleEl.dataset.on === "true");
  }
}

function wireActions() {
  const clicks = [
    ["target-btn", () => connectTarget(byId("target-btn"))],
    ["main-join-btn", () => joinMain(byId("main-join-btn"))],
    ["oracle-load-btn", () => loadQuiz(byId("oracle-load-btn"))],
    ["flood-start", () => startFlood(byId("flood-start"))],
    ["spawn-btn", () => spawnPool(byId("spawn-btn"))],
    ["flood-stop", () => stopFlood(byId("flood-stop"))],
    ["stop-all-btn", () => stopAllBots(byId("stop-all-btn"))],
    ["quiz-search-btn", () => searchQuizzes(byId("quiz-search-btn"))],
    ["recon-run", () => startRecon(byId("recon-run"))],
    ["recon-stop", () => stopRecon(byId("recon-stop"))],
    ["set-save", () => saveSettings(byId("set-save"))],
    ["report-btn", () => writeReport(byId("report-btn"))],
    ["reset-btn", () => resetConsole(byId("reset-btn"))],
    ["log-clear", clearLogView],
    ["log-export", exportLog],
    ["modal-close", () => closeModal(false)],
    ["account-save", () => saveDisplayName(byId("account-save"))],
    ["account-password-btn", () => changePassword(byId("account-password-btn"))],
    ["account-logout", signOut],
    ["side-logout", signOut],
    ["referral-copy-code", () => copyText(referralView?.code || "", "referral code")],
    ["referral-copy-link", () => copyText(referralView?.code ? referralLink(referralView.code) : "", "invite link")],
    ["license-mint", () => mintLicenses(byId("license-mint"))],
    ["admin-broadcast-send", () => sendBroadcast(byId("admin-broadcast-send"))],
    ["admin-create-btn", () => createAdminUser(byId("admin-create-btn"))],
    ["admin-key-mint", () => mintAdminKeys(byId("admin-key-mint"))],
    ["admin-announcements-clear", clearAnnouncements],
    ["admin-refresh", refreshAdmin],
    ["announcement-dismiss", dismissAnnouncement],
  ];
  for (const [id, handler] of clicks) bind(id, "click", handler);
  bind("admin-broadcast-text", "input", updateBroadcastCount);
  bind("admin-broadcast-text", "keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) byId("admin-broadcast-send")?.click();
  });
  bind("admin-create-username", "keydown", (event) => { if (event.key === "Enter") byId("admin-create-btn")?.click(); });
  bind("admin-create-password", "keydown", (event) => { if (event.key === "Enter") byId("admin-create-btn")?.click(); });

  bind("pin-input", "keydown", (event) => { if (event.key === "Enter") byId("target-btn")?.click(); });
  bind("pin-input", "input", (event) => {
    if (event.target instanceof HTMLInputElement) event.target.value = event.target.value.replace(/\D/g, "").slice(0, 8);
  });
  bind("main-name", "keydown", (event) => { if (event.key === "Enter") byId("main-join-btn")?.click(); });
  bind("quiz-input", "keydown", (event) => { if (event.key === "Enter") byId("oracle-load-btn")?.click(); });
  bind("quiz-search", "keydown", (event) => { if (event.key === "Enter") byId("quiz-search-btn")?.click(); });
  bind("flood-count", "keydown", (event) => { if (event.key === "Enter") byId("flood-start")?.click(); });
  bind("flood-prefix", "keydown", (event) => { if (event.key === "Enter") byId("flood-start")?.click(); });
  bind("flood-name-mode", "change", syncFloodFields);
  bind("flood-autoanswer", "click", toggleFloodAutoAnswer);
  bind("flood-autoanswer-row", "click", (event) => {
    if (event.target instanceof Element && event.target.closest("#flood-autoanswer")) return;
    toggleFloodAutoAnswer();
  });
  bind("flood-reactions", "click", toggleFloodReactions);
  bind("flood-reactions-row", "click", (event) => {
    if (event.target instanceof Element && event.target.closest("#flood-reactions")) return;
    toggleFloodReactions();
  });
  bind("log-filter", "input", (event) => { store.filter = String(event.target?.value || ""); scheduleRender(); });
  const logHost = byId("log-list");
  on(logHost, "scroll", () => {
    if (!logHost || logHost.clientHeight === 0) return;
    logFollow = logHost.scrollHeight - logHost.scrollTop - logHost.clientHeight < 24;
  });
  bind("account-display", "keydown", (event) => { if (event.key === "Enter") byId("account-save")?.click(); });
  bind("account-new", "keydown", (event) => { if (event.key === "Enter") byId("account-password-btn")?.click(); });
  bind("modal", "click", (event) => { if (event.target === byId("modal")) closeModal(false); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && byId("modal") && !byId("modal").classList.contains("hidden")) closeModal(false);
  });
}

/* --- boot --------------------------------------------------------- */

let clockSecond = -1;

function tick() {
  const now = new Date();
  if (now.getSeconds() !== clockSecond) {
    clockSecond = now.getSeconds();
    setText("clock", fmtClock(now));
  }
  if (store.snapshot) updateTimer(store.snapshot);
}

async function loadInitialState() {
  try {
    handleSnapshot(await api("GET", "/api/state"));
  } catch {
    toast("warn", "state endpoint unreachable — waiting for link");
  }
}

let dashboardStarted = false;

function startDashboard() {
  if (dashboardStarted) {
    connect();
    return;
  }
  dashboardStarted = true;
  wireModules();
  wireActions();
  wireTabs();
  stealth = initStealth(() => store.snapshot);
  syncFloodFields();
  const mainName = byId("main-name");
  if (mainName && !mainName.value) mainName.value = `ghost_${Math.floor(100 + Math.random() * 900)}`;
  renderConnection();
  render();
  loadInitialState();
  connect();
  window.setInterval(tick, 250);
  tick();
  window.addEventListener("pagehide", () => {
    intentionalClose = true;
    try { socket?.close(); } catch { /* nothing left to close */ }
  });
  console.info("SPECTRE dashboard online");
}

async function boot() {
  wireAuth();
  wireLanding();
  loadLandingStatus();

  let status = null;
  try {
    status = await api("GET", "/api/auth/status");
  } catch {
    setAuthMode("login");
    lockApp("console unreachable — is the server running?");
    return;
  }

  authDisabled = status?.authDisabled === true;
  authNeedsSetup = status?.needsSetup === true;
  authSignupsOpen = status?.signupsOpen === true || authNeedsSetup;
  authLicenseRequired = status?.licenseRequired === true;
  authReferralInvite = readInviteCode();

  if (status?.authenticated && status?.user) {
    enterApp(status.user);
    return;
  }
  setAuthMode(authNeedsSetup || authReferralInvite ? "register" : "login");
  lockApp("");
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
