// SPECTRE disguise — renders a pixel-true Kahoot! player screen over the console.
// `initStealth(getSnapshot)` returns a controller: enter()/exit()/toggle()/refresh().
// While active it swaps the tab title and favicon to Kahoot's, hides the console
// behind `body.stealth-on`, and Esc (or the faint corner button) brings it back.
// The overlay mirrors the real live question + choices from the snapshot when a
// game is in flight, and falls back to the kahoot.it join screen otherwise.

const KAHOOT_TITLE = "Kahoot!";
const KAHOOT_FAVICON =
  "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2064%2064'%3E%3Crect%20width='64'%20height='64'%20rx='14'%20fill='%2346178f'/%3E%3Ctext%20x='32'%20y='45'%20font-family='Arial,sans-serif'%20font-size='38'%20font-weight='900'%20fill='%23ffffff'%20text-anchor='middle'%3EK%3C/text%3E%3C/svg%3E";

const SHAPES = {
  triangle: '<polygon points="20,5 36,33 4,33"/>',
  diamond: '<polygon points="20,3 37,20 20,37 3,20"/>',
  circle: '<circle cx="20" cy="20" r="16"/>',
  square: '<rect x="5" y="5" width="30" height="30" rx="2"/>',
};
const SHAPE_ORDER = ["triangle", "diamond", "circle", "square"];

const WINDOW_MS_DEFAULT = 20000;

function shapeSvg(name) {
  return `<svg viewBox="0 0 40 40" aria-hidden="true">${SHAPES[name] || SHAPES.circle}</svg>`;
}

function choiceText(choice, index) {
  if (typeof choice === "string") return choice;
  const text = choice && typeof choice === "object" ? choice.text ?? choice.answer ?? choice.label : null;
  return text === null || text === undefined ? "" : String(text);
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * @param {() => any} getSnapshot
 */
export function initStealth(getSnapshot) {
  const root = document.getElementById("stealth");
  const button = document.getElementById("stealth-btn");
  if (!root) {
    return { enter() {}, exit() {}, toggle() {}, refresh() {}, get active() { return false; } };
  }

  const originalTitle = document.title;
  const iconLink = document.querySelector('link[rel="icon"]');
  const originalIcon = iconLink ? iconLink.getAttribute("href") : null;

  let active = false;
  let mode = "join"; // "join" | "question"
  let signature = "";
  let tickTimer = 0;
  let current = null; // last snapshot the overlay was drawn from

  root.innerHTML = `
    <div class="k-top">
      <span class="k-logo" aria-hidden="true">Kahoot<span class="k-bang">!</span></span>
      <div class="k-chips">
        <span class="k-chip" id="k-progress-chip"><span class="k-chip-label">Question</span> <strong id="k-progress">–</strong></span>
        <span class="k-chip" id="k-score-chip"><span class="k-chip-label">Score</span> <strong id="k-score">0</strong></span>
      </div>
    </div>
    <div class="k-join" id="k-join">
      <div class="k-join-card">
        <div class="k-join-logo">Kahoot<span>!</span></div>
        <div class="k-join-sub">Join a game of fun learning!</div>
        <div class="k-field" id="k-join-pin">Game PIN</div>
        <div class="k-field k-field-name" id="k-join-name">Nickname</div>
        <button class="k-join-btn" type="button" id="k-join-enter" tabindex="-1">Enter</button>
        <div class="k-join-note">By joining you agree to play nice.</div>
      </div>
    </div>
    <div class="k-game" id="k-game" hidden>
      <div class="k-question-row">
        <div class="k-question-card" id="k-question">Question</div>
        <div class="k-timer" aria-hidden="true">
          <svg viewBox="0 0 120 120">
            <circle class="k-ring-bg" cx="60" cy="60" r="50"></circle>
            <circle class="k-ring-fg" id="k-ring" cx="60" cy="60" r="50" stroke-dasharray="314.159" stroke-dashoffset="0"></circle>
          </svg>
          <span class="k-timer-value" id="k-timer">20</span>
        </div>
      </div>
      <div class="k-answers" id="k-answers"></div>
      <div class="k-bottom">
        <span id="k-qcount">0 / 0</span>
        <span id="k-status">Answer</span>
      </div>
    </div>
    <div class="k-toast" id="k-toast" aria-live="polite"></div>
    <button class="k-exit" id="stealth-exit" type="button" title="leave (Esc)">leave</button>
  `;

  const joinView = root.querySelector("#k-join");
  const gameView = root.querySelector("#k-game");
  const answersHost = root.querySelector("#k-answers");
  const questionEl = root.querySelector("#k-question");
  const progressEl = root.querySelector("#k-progress");
  const progressChip = root.querySelector("#k-progress-chip");
  const scoreEl = root.querySelector("#k-score");
  const timerEl = root.querySelector("#k-timer");
  const ringEl = root.querySelector("#k-ring");
  const qcountEl = root.querySelector("#k-qcount");
  const statusEl = root.querySelector("#k-status");
  const toastEl = root.querySelector("#k-toast");
  const joinPinEl = root.querySelector("#k-join-pin");
  const joinNameEl = root.querySelector("#k-join-name");

  const RING_LEN = 2 * Math.PI * 50;

  function showToast(text, kind) {
    toastEl.textContent = text;
    toastEl.className = `k-toast is-on${kind ? ` is-${kind}` : ""}`;
    window.clearTimeout(showToast._t);
    showToast._t = window.setTimeout(() => { toastEl.className = "k-toast"; }, 1600);
  }

  function readQuestion(snapshot) {
    const question = snapshot?.question || {};
    const live = question.status === "live" || question.status === "active" || question.status === "ready";
    let text = String(question.text || "").trim();
    const index = Number(question.questionIndex);
    const oracle = Number.isFinite(index)
      ? snapshot?.oracle?.questions?.find((entry) => Number(entry.index) === index)
      : null;
    if (!text && oracle?.text) text = String(oracle.text);
    let choices = Array.isArray(question.choices) ? question.choices.map(choiceText) : [];
    if (choices.length === 0 && Array.isArray(oracle?.choices)) choices = oracle.choices.map(choiceText);
    const declared = Number(question.numberOfChoices ?? question.choiceCount ?? oracle?.numberOfChoices ?? 0);
    if (choices.length === 0 && declared > 0) choices = Array.from({ length: declared }, () => "");
    const correct = Array.isArray(question.correct) ? question.correct.map(Number) : [];
    return { question, live, text, choices, correct };
  }

  function renderQuestion(snapshot) {
    const { question, live, text, choices, correct } = readQuestion(snapshot);
    const hasQuestion = live && (text.length > 0 || choices.length > 0);
    if (!hasQuestion) return false;

    mode = "question";
    joinView.hidden = true;
    gameView.hidden = false;

    const number = Number(question.number) || 0;
    const total = Number(question.total) || 0;
    questionEl.textContent = text || " ";
    progressEl.textContent = total > 0 ? `${number} / ${total}` : String(number || "–");
    qcountEl.textContent = total > 0 ? `${number} / ${total}` : `${number}`;
    statusEl.textContent = "Answer";
    scoreEl.textContent = String(Math.round(Number(snapshot?.main?.score) || 0));

    const count = choices.length || 4;
    const tileSig = `${question.blockIndex ?? ""}|${question.number ?? ""}|${text}|${choices.join("\u0001")}|${correct.join(",")}`;
    if (tileSig !== signature) {
      signature = tileSig;
      let markup = "";
      for (let i = 0; i < count; i += 1) {
        const shape = SHAPE_ORDER[i % SHAPE_ORDER.length];
        const label = choices[i] || "";
        const cls = `k-tile${correct.includes(i) ? " is-hinted" : ""}`;
        markup += `<div class="${cls}" data-shape="${shape}" data-index="${i}"><span class="k-shape">${shapeSvg(shape)}</span><span class="k-tile-text">${escapeHtml(label)}</span></div>`;
      }
      answersHost.innerHTML = markup;
      // Mimic a player picking an answer shortly after the tiles appear: outline one
      // tile, never show which one is right.
      const hint = correct.length > 0 ? correct[Math.floor(Math.random() * correct.length)] : Math.floor(Math.random() * count);
      window.setTimeout(() => {
        if (!active || mode !== "question") return;
        const tile = answersHost.querySelector(`.k-tile[data-index="${hint}"]`);
        if (tile) tile.classList.add("is-chosen");
      }, 900);
    }
    return true;
  }

  function renderJoin(snapshot) {
    mode = "join";
    gameView.hidden = true;
    joinView.hidden = false;
    const pin = snapshot?.target?.pin ? String(snapshot.target.pin) : "";
    joinPinEl.textContent = pin ? pin.split("").join(" ") : "Game PIN";
    joinPinEl.style.opacity = pin ? "1" : "0.45";
    const name = snapshot?.main?.name || "";
    joinNameEl.textContent = name || "Nickname";
    joinNameEl.style.opacity = name ? "1" : "0.45";
    progressEl.textContent = "–";
    scoreEl.textContent = String(Math.round(Number(snapshot?.main?.score) || 0));
  }

  function updateTimer() {
    const snapshot = current;
    if (!snapshot) return;
    const question = snapshot.question || {};
    const available = Number(question.timeAvailable) > 0 ? Number(question.timeAvailable) : WINDOW_MS_DEFAULT;
    const now = Date.now();
    let remaining = 0;
    const endsAt = Number(question.endsAt);
    if (Number.isFinite(endsAt) && endsAt > 0) remaining = Math.max(0, endsAt - now);
    else if (Number(question.startedAt) > 0) remaining = Math.max(0, Number(question.startedAt) + available - now);
    else remaining = available;

    const ratio = Math.max(0, Math.min(1, remaining / available));
    timerEl.textContent = String(Math.ceil(remaining / 1000));
    ringEl.style.strokeDashoffset = String(RING_LEN * (1 - ratio));

    // Reveal toast once the timer runs out and we know the answer.
    if (remaining <= 0 && mode === "question") {
      const correct = Array.isArray(question.correct) ? question.correct.map(Number) : [];
      const lastChoice = Number(snapshot.main?.lastChoice);
      if (correct.length > 0 && Number.isFinite(lastChoice)) {
        const good = correct.includes(lastChoice);
        if (toastEl.className === "k-toast") showToast(good ? "Correct!" : "Incorrect", good ? "good" : "bad");
      }
    }
  }

  function refresh() {
    const snapshot = getSnapshot ? getSnapshot() : null;
    current = snapshot || null;
    if (!active) return;
    const onQuestion = renderQuestion(snapshot);
    if (!onQuestion) renderJoin(snapshot);
    updateTimer();
  }

  function swapIdentity(on) {
    if (on) {
      document.title = KAHOOT_TITLE;
      if (iconLink) iconLink.setAttribute("href", KAHOOT_FAVICON);
    } else {
      document.title = originalTitle;
      if (iconLink && originalIcon !== null) iconLink.setAttribute("href", originalIcon);
    }
  }

  function enter() {
    if (active) return;
    active = true;
    signature = "";
    document.body.classList.add("stealth-on");
    root.hidden = false;
    swapIdentity(true);
    refresh();
    window.clearInterval(tickTimer);
    tickTimer = window.setInterval(updateTimer, 250);
    root.focus?.();
  }

  function exit() {
    if (!active) return;
    active = false;
    document.body.classList.remove("stealth-on");
    root.hidden = true;
    swapIdentity(false);
    window.clearInterval(tickTimer);
    tickTimer = 0;
  }

  function toggle() {
    if (active) exit();
    else enter();
  }

  button?.addEventListener("click", toggle);
  root.querySelector("#stealth-exit")?.addEventListener("click", exit);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && active) {
      event.preventDefault();
      event.stopPropagation();
      exit();
    }
  }, true);

  return {
    enter,
    exit,
    toggle,
    refresh,
    get active() { return active; },
  };
}
