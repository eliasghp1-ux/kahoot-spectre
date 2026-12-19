// SPECTRE tools/keydump.js — prints a quiz answer key as a table and optionally writes normalized JSON.
// Implements tools/keydump.js from ARCHITECTURE.md §File tree and protocol §7 (answer-key oracle).

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { fetchQuiz, resolvePin, searchQuizzes } from "../server/kahoot/oracle.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_PATTERN = /^\d{6,8}$/;
const QUESTION_COLUMN = 64;
const TYPE_COLUMN = 14;
const TITLE_COLUMN = 80;
const FETCH_TIMEOUT_MS = 12_000;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 50;

const USAGE = `SPECTRE keydump — print the answer key for a Kahoot quiz.

usage:
  node tools/keydump.js <quizId|pin> [--json out.json]
  node tools/keydump.js --search "query" [--limit 8]

  <quizId|pin>        quiz UUID or 6–8 digit PIN
  --json <path>       write the normalized quiz JSON to <path> (creates directories)
  --search <query>    search public quizzes, print uuid + title, then exit
  --limit <n>         search result count, 1–${MAX_SEARCH_LIMIT} (default ${DEFAULT_SEARCH_LIMIT})
  -h, --help          show this help`;

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

/** Wraps text in an ANSI SGR code when stdout is a color-capable TTY. */
function paint(code, text) {
  return useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const dim = (text) => paint("2", text);
const bold = (text) => paint("1", text);

/** Command-line misuse: one-line message, exit 1. */
class UsageError extends Error {}

/** A tool-level failure with a message already fit for the single-line report. */
class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/** Collapses any text to one line so table rows and errors stay readable. */
function oneLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Truncates to a visible-character budget, marking the cut with an ellipsis. */
function truncate(value, max) {
  const clean = oneLine(value);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

/** fetch bound to a hard timeout; an explicit caller signal is left untouched. */
function timeoutFetch(timeoutMs) {
  return (input, init = {}) =>
    fetch(input, init.signal ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** Reads the value of a flag, accepting `--flag value` and `--flag=value`. */
function takeValue(argv, index, inline, flagName) {
  if (inline !== null && inline !== "") return { value: inline, index };
  const candidate = argv[index + 1];
  if (candidate === undefined || candidate.startsWith("--")) {
    throw new UsageError(`${flagName} expects a value`);
  }
  return { value: candidate, index: index + 1 };
}

/** Parses keydump flags and the single positional quiz id / PIN. */
function parseArgs(argv) {
  const options = { target: null, jsonPath: null, search: null, limit: DEFAULT_SEARCH_LIMIT, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const separator = raw.indexOf("=");
    const flag = separator === -1 ? raw : raw.slice(0, separator);
    const inline = separator === -1 ? null : raw.slice(separator + 1);

    switch (flag) {
      case "--json": {
        const taken = takeValue(argv, index, inline, "--json");
        options.jsonPath = taken.value;
        index = taken.index;
        break;
      }
      case "--search": {
        const taken = takeValue(argv, index, inline, "--search");
        if (oneLine(taken.value).length === 0) throw new UsageError("--search expects a non-empty query");
        options.search = taken.value;
        index = taken.index;
        break;
      }
      case "--limit": {
        const taken = takeValue(argv, index, inline, "--limit");
        const parsed = Number(taken.value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_SEARCH_LIMIT) {
          throw new UsageError(`--limit expects an integer between 1 and ${MAX_SEARCH_LIMIT}`);
        }
        options.limit = parsed;
        index = taken.index;
        break;
      }
      case "--help":
      case "-h":
        options.help = true;
        break;
      default: {
        if (raw.startsWith("-")) throw new UsageError(`unknown flag ${raw}`);
        if (options.target === null) {
          options.target = raw;
          break;
        }
        throw new UsageError(`unexpected argument ${raw}`);
      }
    }
  }

  return options;
}

/**
 * Renders a question's correct choices as A–D letters.
 * Survey questions carry no correct choice and render as an em dash.
 */
function answerKey(question) {
  const type = String(question?.type ?? "").toLowerCase();
  if (type.includes("survey")) return "—";

  const indices = Array.isArray(question?.correct)
    ? question.correct
    : Array.isArray(question?.choices)
      ? question.choices.filter((choice) => choice?.correct === true).map((choice) => choice.index)
      : [];

  const letters = indices
    .filter((index) => Number.isInteger(index) && index >= 0 && index < 4)
    .map((index) => "ABCD"[index]);

  return letters.length > 0 ? [...new Set(letters)].sort().join("") : "—";
}

/**
 * Formats a question timer in seconds. Kahoot's raw REST payload reports
 * milliseconds (≥ 5000) while normalized quizzes may already carry seconds
 * (≤ 240), so magnitude decides the unit.
 */
function formatTime(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return "—";
  const seconds = numeric >= 1000 ? numeric / 1000 : numeric;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

/** Resolves the CLI argument to a normalized quiz, printing the PIN hop when used. */
async function loadQuiz(target) {
  if (UUID_PATTERN.test(target)) {
    return { quiz: await fetchQuiz(target, { timeoutMs: FETCH_TIMEOUT_MS }), via: null };
  }

  if (PIN_PATTERN.test(target)) {
    const resolved = await resolvePin(target, { fetchImpl: timeoutFetch(FETCH_TIMEOUT_MS) });
    if (!resolved?.quizId) {
      throw new ToolError("PIN_NOT_RESOLVED", `pin ${target} did not resolve to a quiz`);
    }
    return {
      quiz: await fetchQuiz(resolved.quizId, { timeoutMs: FETCH_TIMEOUT_MS }),
      via: `pin ${target} → ${resolved.quizId}${resolved.title ? ` · ${oneLine(resolved.title)}` : ""}`,
    };
  }

  throw new ToolError("BAD_TARGET", `not a quiz UUID or 6–8 digit PIN: ${oneLine(target)}`);
}

/** Prints the fixed-width answer-key table for a normalized quiz. */
function printQuizTable(quiz) {
  const questions = Array.isArray(quiz?.questions) ? quiz.questions : [];
  const rows = questions.map((question, position) => ({
    n: String(position + 1),
    type: truncate(question?.type ?? "?", TYPE_COLUMN),
    question: truncate(question?.text ?? "", QUESTION_COLUMN),
    key: answerKey(question),
    time: formatTime(question?.time),
  }));

  const numberWidth = Math.max(1, ...rows.map((row) => row.n.length));
  const typeWidth = Math.max("TYPE".length, ...rows.map((row) => row.type.length));

  process.stdout.write(`\n${bold("SPECTRE keydump")} · ${oneLine(quiz?.title ?? "(untitled)")}\n`);
  process.stdout.write(
    `${dim("quiz")} ${quiz?.quizId ?? "?"} · ${quiz?.questionCount ?? questions.length} questions\n\n`,
  );

  const header = [
    "#".padStart(numberWidth),
    "TYPE".padEnd(typeWidth),
    "QUESTION".padEnd(QUESTION_COLUMN),
    "KEY".padEnd(3),
    "TIME",
  ].join("  ");
  process.stdout.write(`${dim(header)}\n`);
  process.stdout.write(`${dim("─".repeat(header.length))}\n`);

  for (const row of rows) {
    const line = [
      row.n.padStart(numberWidth),
      row.type.padEnd(typeWidth),
      row.question.padEnd(QUESTION_COLUMN),
      row.key.padEnd(3),
      row.time,
    ].join("  ");
    process.stdout.write(`${line}\n`);
  }

  if (rows.length === 0) process.stdout.write(`${dim("no questions in this quiz")}\n`);
}

/** Prints the uuid + title of each search hit. */
function printSearchResults(query, results) {
  const list = Array.isArray(results) ? results : [];
  const plural = list.length === 1 ? "" : "s";
  process.stdout.write(
    `\n${bold("SPECTRE keydump")} · search "${oneLine(query)}" · ${list.length} result${plural}\n\n`,
  );

  if (list.length === 0) {
    process.stdout.write(`${dim("no quizzes matched that query")}\n`);
    return;
  }

  const uuidWidth = Math.max(...list.map((item) => String(item?.uuid ?? "").length));
  list.forEach((item, position) => {
    const index = String(position + 1).padStart(2);
    process.stdout.write(
      `${dim(index)}  ${String(item?.uuid ?? "?").padEnd(uuidWidth)}  ${truncate(item?.title ?? "(untitled)", TITLE_COLUMN)}\n`,
    );
  });
}

/** Writes the normalized quiz JSON, then reports the absolute path and SHA-256 of the bytes. */
async function writeQuizJson(quiz, jsonPath) {
  const absolutePath = resolve(process.cwd(), jsonPath);
  await mkdir(dirname(absolutePath), { recursive: true });

  const payload = `${JSON.stringify(quiz, null, 2)}\n`;
  await writeFile(absolutePath, payload, "utf8");
  const digest = createHash("sha256").update(payload, "utf8").digest("hex");

  process.stdout.write(`\n${dim("wrote".padEnd(8))} ${absolutePath}\n`);
  process.stdout.write(`${dim("sha256".padEnd(8))} ${digest}\n`);
}

/** Reduces any thrown value to a single informative line, cause included. */
function describeError(error) {
  if (!error) return "unknown error";
  const message = oneLine(error.message ?? String(error)) || "unknown error";
  const cause = error.cause?.message ? ` (${oneLine(error.cause.message)})` : "";
  return `${message}${cause}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (options.search !== null) {
    const results = await searchQuizzes(options.search, {
      limit: options.limit,
      fetchImpl: timeoutFetch(FETCH_TIMEOUT_MS),
    });
    printSearchResults(options.search, results);
    return 0;
  }

  if (!options.target) throw new UsageError("missing quiz id or pin");

  const { quiz, via } = await loadQuiz(options.target.trim());
  if (via) process.stdout.write(`${dim("source".padEnd(8))} ${via}\n`);

  printQuizTable(quiz);

  if (options.jsonPath) await writeQuizJson(quiz, options.jsonPath);

  return 0;
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`keydump: ${error.message} — usage: node tools/keydump.js <quizId|pin> [--json out.json] [--search "query"]\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`keydump: ${describeError(error)}\n`);
    process.exitCode = 1;
  });
