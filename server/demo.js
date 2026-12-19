// server/demo.js — SPECTRE demo arena.
// Drives a fully simulated game (no network) so the dashboard, charts, and modules can be exercised.

import { buildBotNames, generateNames } from "./kahoot/names.js";

const DEMO_QUIZ = {
  title: "SPECTRE // Demo Arena",
  questions: [
    {
      text: "Which packet field carries the answer key in a live game?",
      choices: ["choices[].correct", "isCorrect", "correctChoices", "answerKey"],
      correct: [0],
    },
    {
      text: "Which protocol carries the live Kahoot game socket?",
      choices: ["HTTP long-poll", "Bayeux / CometD", "gRPC streaming", "MQTT"],
      correct: [1],
    },
    {
      text: "What does the reserve challenge protect?",
      choices: ["The answer key", "The session token", "The host PIN", "The leaderboard"],
      correct: [1],
    },
    {
      text: "Which field does an answer packet carry?",
      choices: ["choice", "optionId", "selection", "answerKey"],
      correct: [0],
    },
    {
      text: "Which input does the console need to start?",
      choices: ["The game PIN", "The quiz UUID", "The host token", "The quiz array index"],
      correct: [0],
    },
    {
      text: "What does the block offset calibrate?",
      choices: [
        "Socket latency",
        "Question index vs game block index",
        "Bot join order",
        "Timer drift",
      ],
      correct: [1],
    },
    {
      text: "Which module removes mechanical timing?",
      choices: ["Swarm", "Humanizer", "Oracle", "Recon"],
      correct: [1],
    },
    {
      text: "What is the safest bind address for the console?",
      choices: ["0.0.0.0", "127.0.0.1", "::", "The LAN IP"],
      correct: [1],
    },
    {
      text: "What does the CometD connect loop keep alive?",
      choices: ["The Bayeux session", "The HTTP cache", "The quiz key", "The PIN range"],
      correct: [0],
    },
    {
      text: "Which value identifies a question inside an answer packet?",
      choices: ["questionIndex (block index)", "choice", "gameid", "cid"],
      correct: [0],
    },
  ],
};

const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
// Mirrors REACTION_TYPES in server/kahoot/session.js — kept local so the demo never touches the wire.
const DEMO_REACTION_TYPES = Object.freeze([
  "ThumbsUp",
  "Clap",
  "Heart",
  "Haha",
  "Wow",
  "Thinking",
  "Popper",
  "Trophy",
  "Flame",
  "Victory",
]);

export async function startDemoSimulation({ store, engine, log }) {
  const timers = new Set();
  let running = true;
  let questionCursor = 0;
  let demoBots = [];
  let mainScore = 0;
  let mainCorrect = 0;
  let mainWrong = 0;
  let answers = 0;
  let latencyTotal = 0;
  let round = 0;
  let reactions = 0;
  let reactionLoopRunning = false;

  const after = (ms, fn) => {
    if (!running) return null;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (running) {
        try {
          fn();
        } catch (error) {
          log("warn", `demo tick failed: ${error.message}`);
        }
      }
    }, ms);
    timers.add(timer);
    return timer;
  };

  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  const rankBots = () => {
    const sorted = [...demoBots].sort((a, b) => b.score - a.score);
    sorted.forEach((bot, index) => {
      bot.rank = index + 1;
    });
    return sorted;
  };

  const sync = () => {
    rankBots();
    const alive = demoBots.filter((bot) => bot.status !== "stopped").length;
    store.patch({
      bots: demoBots.map((bot) => ({ ...bot })),
      stats: {
        ...store.get().stats,
        botsAlive: alive,
        botsTotal: demoBots.length,
        answersSent: answers,
        reactionsSent: reactions,
        correct: mainCorrect,
        wrong: mainWrong,
        accuracy: mainCorrect + mainWrong > 0 ? Math.round((mainCorrect / (mainCorrect + mainWrong)) * 1000) / 10 : 0,
        avgLatency: answers > 0 ? Math.round(latencyTotal / answers) : 0,
      },
      main: {
        ...store.get().main,
        score: mainScore,
        rank: rankBots().findIndex((bot) => bot.id === "main") + 1 || 1,
        correctCount: mainCorrect,
        wrongCount: mainWrong,
      },
    });
  };

  const seed = () => {
    const names = generateNames(24, { style: "ghost" });
    demoBots = names.map((name, index) => ({
      id: `demo-${index + 1}`,
      name,
      status: index < 18 ? "live" : "lobby",
      score: rand(0, 4200),
      rank: index + 1,
      lastChoice: null,
      lastCorrect: null,
      latencyMs: rand(38, 160),
      joinedAt: Date.now() - rand(30_000, 180_000),
      flood: false,
      autoAnswer: false,
      reactionSpam: false,
      reactionsSent: 0,
      lastReaction: null,
      lastReactionAt: null,
    }));
    mainScore = 0;
    mainCorrect = 0;
    mainWrong = 0;
    answers = 0;
    latencyTotal = 0;
    round = 0;
    reactions = 0;
    reactionLoopRunning = false;
    questionCursor = 0;

    store.patch({
      app: { ...store.get().app, demo: true },
      target: {
        pin: "424242",
        quizId: "demo-arena",
        quizTitle: DEMO_QUIZ.title,
        questionCount: DEMO_QUIZ.questions.length,
        status: "live",
      },
      main: {
        connected: true,
        name: "spectre",
        playerId: "demo-main",
        score: 0,
        rank: 1,
        streak: 0,
        lastChoice: null,
        lastCorrect: null,
        correctCount: 0,
        wrongCount: 0,
      },
      oracle: {
        loaded: true,
        quizId: "demo-arena",
        title: DEMO_QUIZ.title,
        questionCount: DEMO_QUIZ.questions.length,
        source: "live",
        questions: DEMO_QUIZ.questions.map((question, index) => ({
          index,
          type: "quiz",
          text: question.text,
          correct: question.correct,
          choices: question.choices.map((text, choiceIndex) => ({
            index: choiceIndex,
            text,
            correct: question.correct.includes(choiceIndex),
          })),
        })),
      },
      modules: { ...store.get().modules, autoAnswer: true, swarm: true, humanizer: true },
      stats: {
        botsAlive: demoBots.length,
        botsTotal: demoBots.length,
        answersSent: 0,
        reactionsSent: 0,
        correct: 0,
        wrong: 0,
        accuracy: 0,
        avgLatency: 0,
        questionsSeen: 0,
      },
      recon: { running: false, scanned: 0, found: [], startedAt: null },
    });
    sync();
    log("ok", "Demo arena seeded · 24 agents in the lobby");
  };

  const runQuestion = () => {
    if (!running) return;
    const quizQuestion = DEMO_QUIZ.questions[questionCursor % DEMO_QUIZ.questions.length];
    const total = DEMO_QUIZ.questions.length;
    round += 1;
    const startedAt = Date.now();
    const windowMs = 7200;

    store.update((draft) => {
      draft.question = {
        blockIndex: questionCursor,
        questionIndex: questionCursor,
        number: (questionCursor % total) + 1,
        total,
        text: quizQuestion.text,
        choices: quizQuestion.choices.map((text, index) => ({ index, text })),
        correct: quizQuestion.correct,
        startedAt,
        endsAt: startedAt + windowMs,
        timeAvailable: windowMs,
        status: "active",
        source: "live",
      };
      draft.stats.questionsSeen += 1;
      draft.target.status = "live";
    });

    log("info", `Demo Q${(questionCursor % total) + 1} · answer key hit · dispatching`);

    const mainDelay = rand(420, 1100);
    after(mainDelay, () => {
      const correct = Math.random() < 0.94;
      const choice = correct ? pick(quizQuestion.correct) : rand(0, quizQuestion.choices.length - 1);
      const latency = rand(18, 74);
      answers += 1;
      latencyTotal += latency;
      mainScore += correct ? rand(620, 980) : 0;
      if (correct) mainCorrect += 1;
      else mainWrong += 1;
      store.update((draft) => {
        draft.main.lastChoice = choice;
        draft.main.lastCorrect = correct;
        draft.main.streak = correct ? draft.main.streak + 1 : 0;
      });
      sync();
      log(correct ? "ok" : "warn", `Main answered ${choice + 1} · ${latency}ms · ${correct ? "locked" : "missed"}`);
    });

    for (const bot of demoBots) {
      if (bot.status === "stopped") continue;
      const auto = bot.autoAnswer === true;
      after(auto ? rand(180, 520) : rand(500, 3600), () => {
        // Auto-answer flood bots take the correct choice every question and the top score band.
        const correct = auto ? true : Math.random() < 0.82;
        const choice = correct ? pick(quizQuestion.correct) : rand(0, quizQuestion.choices.length - 1);
        bot.lastChoice = choice;
        bot.lastCorrect = correct;
        bot.latencyMs = auto ? rand(22, 68) : rand(28, 190);
        bot.score += correct ? (auto ? rand(920, 1000) : rand(480, 940)) : rand(0, 120);
        if (bot.status === "lobby") bot.status = "live";
        sync();
      });
    }

    after(5600, () => {
      store.update((draft) => {
        draft.question.status = "revealed";
        draft.question.correct = quizQuestion.correct;
      });
      const rank = rankBots().findIndex((bot) => bot.id === "main") + 1;
      store.update((draft) => {
        draft.main.rank = rank || 1;
      });
      log("ok", `Reveal · correct ${quizQuestion.correct.map((i) => i + 1).join(", ")} · rank #${rank || 1}`);
    });

    after(8200, () => {
      questionCursor += 1;
      if (questionCursor >= total) {
        store.patch({
          target: { ...store.get().target, status: "ended" },
          main: { ...store.get().main, rank: 1 },
        });
        log("ok", `Demo game over · ${mainCorrect}/${mainCorrect + mainWrong} correct · restarting`);
        after(4200, () => {
          seed();
          after(900, runQuestion);
        });
      } else {
        runQuestion();
      }
    });
  };

  // Demo reaction spam: while at least one bot has reactionSpam on, a short loop drops 1–3
  // reactions per tick across those bots (staggered 350–900ms) so the side feed visibly moves.
  const reactionTick = () => {
    reactionLoopRunning = false;
    if (!running) return;
    const spammers = demoBots.filter((bot) => bot.reactionSpam === true && bot.status !== "stopped");
    if (spammers.length === 0) return;
    const bursts = Math.min(spammers.length, rand(1, 3));
    for (let index = 0; index < bursts; index += 1) {
      const bot = pick(spammers);
      bot.reactionsSent = (Number(bot.reactionsSent) || 0) + 1;
      bot.lastReaction = pick(DEMO_REACTION_TYPES);
      bot.lastReactionAt = Date.now();
      reactions += 1;
    }
    sync();
    scheduleReactionTick();
  };

  const scheduleReactionTick = () => {
    if (!running || reactionLoopRunning) return;
    reactionLoopRunning = true;
    after(rand(350, 900), reactionTick);
  };

  const addBots = (count = 10, naming = {}) => {
    const wanted = Math.min(Math.max(1, Number(count) || 1), 120 - demoBots.length);
    if (wanted <= 0) return store.get().bots;
    const names = buildBotNames({
      count: wanted,
      nameMode: naming.nameMode,
      namePrefix: naming.namePrefix,
      names: naming.names,
      nameStyle: naming.nameStyle || store.get().settings.nameStyle || "ghost",
      start: Number.isFinite(Number(naming.start)) ? Number(naming.start) : demoBots.length,
    });
    const offset = demoBots.length;
    for (let index = 0; index < wanted; index += 1) {
      demoBots.push({
        id: `demo-${offset + index + 1}`,
        name: names[index] || generateNames(1, { style: "ghost" })[0] || `demo-${offset + index + 1}`,
        status: "lobby",
        score: 0,
        rank: offset + index + 1,
        lastChoice: null,
        lastCorrect: null,
        latencyMs: rand(30, 120),
        joinedAt: Date.now(),
        flood: naming.flood === true,
        autoAnswer: naming.autoAnswer === true,
        reactionSpam: naming.reactionSpam === true,
        reactionsSent: 0,
        lastReaction: null,
        lastReactionAt: null,
      });
    }
    sync();
    if (naming.reactionSpam === true) scheduleReactionTick();
    log("ok", `Demo · ${wanted} agents joined the lobby${naming.reactionSpam === true ? " · reaction spam" : ""}`);
    return store.get().bots;
  };

  const stopBots = (ids = null) => {
    if (!ids) {
      demoBots = demoBots.filter((bot) => bot.status === "stopped");
    } else {
      const set = new Set(ids);
      demoBots = demoBots.filter((bot) => !set.has(bot.id));
    }
    sync();
    log("info", "Demo · agents removed");
    return store.get().bots;
  };

  const stopFlood = () => {
    demoBots = demoBots.filter((bot) => !bot.flood);
    store.set("modules.flooder", false);
    sync();
    return store.get().bots;
  };

  seed();
  after(900, runQuestion);

  return {
    addBots,
    stopBots,
    stopFlood,
    get bots() {
      return demoBots;
    },
    stop() {
      running = false;
      clearTimers();
      store.set("app.demo", false);
      log("info", "Demo arena offline");
    },
  };
}
