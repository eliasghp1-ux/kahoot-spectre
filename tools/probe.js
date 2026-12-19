// SPECTRE tools/probe.js — probes one PIN end to end: validate → reserve → solve → join → oracle.
// Implements tools/probe.js from ARCHITECTURE.md §File tree, protocol §1–3 and §7, exit codes 0/1/2.

import { validatePin, reserveSession, solveChallenge } from "../server/kahoot/challenge.js";
import { resolvePin } from "../server/kahoot/oracle.js";

const PIN_PATTERN = /^\d{6,8}$/;
const DEFAULT_JOIN_TIMEOUT_MS = 15_000;
const ORACLE_TIMEOUT_MS = 8_000;
const SESSION_PREFIX_CHARS = 8;

const USAGE = `SPECTRE probe — verify the reserve → challenge → session pipeline for one PIN.

usage: node tools/probe.js --pin 1234567 [--join NAME] [--json]

  --pin <digits>     Kahoot PIN, 6–8 digits (required, or pass it positionally)
  --join <name>      after solving, join the lobby as <name>; exits after login or timeout
  --timeout <ms>     join timeout in milliseconds (default ${DEFAULT_JOIN_TIMEOUT_MS})
  --oracle           resolve the PIN to a quiz through the public REST oracle (default)
  --no-oracle        skip the oracle step
  --json             print one JSON object instead of the human report
  -h, --help         show this help

exit codes: 0 ok · 1 invalid pin / not found · 2 network or protocol failure`;

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

/** Wraps text in an ANSI SGR code when stdout is a color-capable TTY. */
function paint(code, text) {
  return useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const dim = (text) => paint("2", text);
const green = (text) => paint("32", text);
const red = (text) => paint("31", text);
const yellow = (text) => paint("33", text);

/** Command-line misuse: reported with the usage block, never as a network fault. */
class UsageError extends Error {}

/** A step failure carrying the exact process exit code the contract assigns it. */
class ProbeFailure extends Error {
  constructor(code, message, exitCode) {
    super(message);
    this.name = "ProbeFailure";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** Collapses any message to a single line so reports stay parseable by eye. */
function oneLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Milliseconds since a `performance.now()` mark, rounded and clamped at zero. */
function elapsedSince(startedAt) {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

/** fetch bound to a hard timeout; an explicit caller signal is left untouched. */
function timeoutFetch(timeoutMs) {
  return (input, init = {}) =>
    fetch(input, init.signal ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** JSON.parse that returns null instead of throwing on opaque server content. */
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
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

/** Parses probe flags; a bare 6–8 digit argument is accepted as the PIN. */
function parseArgs(argv) {
  const options = {
    pin: null,
    joinName: null,
    json: false,
    oracle: true,
    timeoutMs: DEFAULT_JOIN_TIMEOUT_MS,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const separator = raw.indexOf("=");
    const flag = separator === -1 ? raw : raw.slice(0, separator);
    const inline = separator === -1 ? null : raw.slice(separator + 1);

    switch (flag) {
      case "--pin": {
        const taken = takeValue(argv, index, inline, "--pin");
        options.pin = taken.value;
        index = taken.index;
        break;
      }
      case "--join": {
        const taken = takeValue(argv, index, inline, "--join");
        options.joinName = taken.value;
        index = taken.index;
        break;
      }
      case "--timeout": {
        const taken = takeValue(argv, index, inline, "--timeout");
        const parsed = Number(taken.value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new UsageError("--timeout expects a positive number of milliseconds");
        }
        options.timeoutMs = parsed;
        index = taken.index;
        break;
      }
      case "--json":
        options.json = true;
        break;
      case "--oracle":
        options.oracle = true;
        break;
      case "--no-oracle":
        options.oracle = false;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default: {
        if (raw.startsWith("-")) throw new UsageError(`unknown flag ${raw}`);
        if (options.pin === null && PIN_PATTERN.test(raw)) {
          options.pin = raw;
          break;
        }
        throw new UsageError(`unexpected argument ${raw}`);
      }
    }
  }

  return options;
}

/** Human-mode writer; every call is a no-op under --json so stdout stays one object. */
function createReporter(jsonMode) {
  return {
    header(text) {
      if (jsonMode) return;
      process.stdout.write(`${text}\n`);
    },
    line(label, detail) {
      if (jsonMode) return;
      process.stdout.write(`${dim(label.padEnd(10))} ${detail}\n`);
    },
    done(ok, detail) {
      if (jsonMode) return;
      const label = ok ? green("ok".padEnd(10)) : red("fail".padEnd(10));
      process.stdout.write(`${label} ${detail}\n`);
    },
  };
}

/** Summarizes the raw lobby status payload without dumping unknown fields. */
function summarizeStatus(raw) {
  if (typeof raw === "string") return oneLine(raw) || "status";
  if (raw && typeof raw === "object") {
    const content = typeof raw.content === "string" ? safeJson(raw.content) : raw.content;
    const status = raw.status ?? content?.status ?? null;
    if (typeof status === "string" && status.length > 0) return status;
    const keys = Object.keys(raw);
    return keys.length > 0 ? `keys: ${keys.slice(0, 6).join(", ")}` : "status";
  }
  return "status";
}

/** Summarizes a loginResponse to identity fields only — never the raw payload. */
function summarizeLogin(raw) {
  if (!raw || typeof raw !== "object") return "loginResponse";
  const content = typeof raw.content === "string" ? safeJson(raw.content) : raw.content;
  const source = content && typeof content === "object" ? content : raw;
  const name = source.name ?? raw.name ?? null;
  const playerId = source.playerId ?? source.playerID ?? raw.playerId ?? null;

  const details = [];
  if (typeof name === "string" && name.length > 0) details.push(`name=${oneLine(name)}`);
  if (playerId !== null && playerId !== undefined) details.push(`playerId=${playerId}`);
  if (details.length === 0) {
    const keys = Object.keys(source);
    details.push(keys.length > 0 ? `keys: ${keys.slice(0, 6).join(", ")}` : "loginResponse");
  }
  return details.join(" · ");
}

/** Formats the CometD close payload when the transport drops mid-join. */
function summarizeClose(info) {
  if (!info || typeof info !== "object") return "closed";
  const code = info.code ?? "?";
  const reason = oneLine(info.reason ?? "") || "no reason";
  return `code=${code} · ${reason}`;
}

/** Maps any thrown value to the contract's exit code (1 = not found, 2 = everything else). */
function exitCodeFor(error) {
  if (error instanceof ProbeFailure) return error.exitCode;
  if (error?.code === "PIN_NOT_FOUND" || error?.status === 404) return 1;
  return 2;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`probe: ${error.message}\n\n${USAGE}\n`);
      return 1;
    }
    throw error;
  }

  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (!options.pin) {
    process.stderr.write(`probe: missing --pin\n\n${USAGE}\n`);
    return 1;
  }

  const pin = options.pin.trim();
  if (!PIN_PATTERN.test(pin)) {
    process.stderr.write(`probe: invalid PIN "${oneLine(pin)}" — expected 6–8 digits\n`);
    return 1;
  }

  const reporter = createReporter(options.json);
  const runStartedAt = performance.now();
  const result = {
    ok: false,
    tool: "probe",
    pin,
    startedAt: new Date().toISOString(),
    elapsedMs: 0,
    steps: {},
    error: null,
  };

  const finalize = (exitCode) => {
    result.elapsedMs = elapsedSince(runStartedAt);
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return exitCode;
  };

  reporter.header(`SPECTRE probe · PIN ${pin}`);

  try {
    // 1 — does the PIN exist at all?
    const validateStartedAt = performance.now();
    const validation = await validatePin(pin);
    const validationStatus = validation?.status ?? null;
    const valid = Boolean(validation?.valid);
    result.steps.validate = {
      ok: valid,
      valid,
      status: validationStatus,
      elapsedMs: elapsedSince(validateStartedAt),
    };
    reporter.line(
      "validate",
      `${validationStatus ?? "?"} · ${valid ? "valid" : "not found"} · ${result.steps.validate.elapsedMs} ms`,
    );
    if (!valid) {
      const notFound = validationStatus === 404;
      throw new ProbeFailure(
        notFound ? "PIN_NOT_FOUND" : "VALIDATE_FAILED",
        notFound
          ? `PIN ${pin} not found (404)`
          : `PIN ${pin} failed validation (status ${validationStatus ?? "unknown"})`,
        notFound ? 1 : 2,
      );
    }

    // 2 — reserve: challenge text + session token header + gameserver host.
    const reserveStartedAt = performance.now();
    const reservation = await reserveSession(pin);
    const hasToken = typeof reservation?.token === "string" && reservation.token.length > 0;
    const gameserver =
      typeof reservation?.gameserver === "string" && reservation.gameserver.length > 0
        ? reservation.gameserver
        : null;
    const reserveMs = elapsedSince(reserveStartedAt);
    result.steps.reserve = {
      ok: hasToken,
      status: reservation?.status ?? null,
      token: hasToken, // boolean only — the raw token never leaves this process
      gameserver,
      challengeLength: typeof reservation?.challenge === "string" ? reservation.challenge.length : 0,
      elapsedMs: reserveMs,
    };
    reporter.line(
      "reserve",
      `${reservation?.status ?? "?"} · token ${hasToken ? "yes" : "no"} · gameserver ${gameserver ?? "none"} · ${reserveMs} ms`,
    );
    if (!hasToken) throw new ProbeFailure("RESERVE_FAILED", "reserve returned no session token", 2);
    if (typeof reservation?.challenge !== "string" || reservation.challenge.length === 0) {
      throw new ProbeFailure("CHALLENGE_INVALID", "reserve returned no challenge text", 2);
    }

    // 3 — solve: the session id stays redacted to length + prefix.
    const solveStartedAt = performance.now();
    const sessionId = solveChallenge(reservation.token, reservation.challenge);
    const solveMs = elapsedSince(solveStartedAt);
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new ProbeFailure("CHALLENGE_INVALID", "solveChallenge returned no session id", 2);
    }
    const sessionPrefix = sessionId.slice(0, SESSION_PREFIX_CHARS);
    result.steps.solve = {
      ok: true,
      sessionIdLength: sessionId.length,
      sessionIdPrefix: sessionPrefix,
      elapsedMs: solveMs,
    };
    reporter.line("session", `${sessionId.length} chars · prefix ${sessionPrefix}… · ${solveMs} ms`);

    // 4 — oracle: best effort, a miss never changes the exit code.
    if (options.oracle) {
      const oracleStartedAt = performance.now();
      try {
        const resolved = await resolvePin(pin, { fetchImpl: timeoutFetch(ORACLE_TIMEOUT_MS) });
        const oracleMs = elapsedSince(oracleStartedAt);
        if (resolved?.quizId) {
          result.steps.oracle = {
            ok: true,
            found: true,
            quizId: resolved.quizId,
            title: resolved.title ?? "",
            elapsedMs: oracleMs,
          };
          reporter.line(
            "oracle",
            `found · ${oneLine(resolved.title ?? "(untitled)")} · ${resolved.quizId} · ${oracleMs} ms`,
          );
        } else {
          result.steps.oracle = {
            ok: false,
            found: false,
            elapsedMs: oracleMs,
            note: "pin did not resolve to a quiz",
          };
          reporter.line("oracle", yellow("not found (best effort)"));
        }
      } catch (error) {
        const oracleMs = elapsedSince(oracleStartedAt);
        result.steps.oracle = {
          ok: false,
          found: false,
          elapsedMs: oracleMs,
          error: oneLine(error?.message ?? error),
        };
        reporter.line("oracle", yellow(`skipped (${oneLine(error?.message ?? error)})`));
      }
    }

    // 5 — optional lobby join: live lobby/login lines with timings, exit on login or timeout.
    if (options.joinName) {
      const joinStartedAt = performance.now();
      const events = [];
      const { KahootSession } = await import(
        new URL("../server/kahoot/session.js", import.meta.url).href
      );
      const session = new KahootSession({ pin, name: options.joinName });

      const outcome = await new Promise((resolveOutcome) => {
        let settled = false;
        let timer = null;

        const settle = (value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolveOutcome(value);
        };

        const record = (event, detail) => {
          const entry = { event, atMs: elapsedSince(joinStartedAt), detail };
          events.push(entry);
          if (!options.json) {
            process.stdout.write(
              `${dim("join".padEnd(10))} ${event.padEnd(10)} +${entry.atMs} ms · ${detail}\n`,
            );
          }
        };

        timer = setTimeout(() => settle({ joined: false, reason: "timeout" }), options.timeoutMs);
        session.on("lobby", (raw) => record("lobby", summarizeStatus(raw)));
        session.on("login", (raw) => {
          record("login", summarizeLogin(raw));
          settle({ joined: true, reason: "login" });
        });
        session.on("gameStart", (content) =>
          record("gameStart", `blocks=${content?.gameBlockCount ?? "?"}`),
        );
        session.on("close", (info) => {
          record("close", summarizeClose(info));
          settle({ joined: false, reason: "closed" });
        });
        session.on("error", (error) => {
          record("error", oneLine(error?.message ?? error));
          settle({ joined: false, reason: "error" });
        });

        Promise.resolve()
          .then(() => session.join())
          .catch((error) => {
            record("joinFailed", oneLine(error?.message ?? error));
            settle({ joined: false, reason: "joinFailed" });
          });
      });

      try {
        session.close();
      } catch {
        /* socket already gone */
      }

      const joinMs = elapsedSince(joinStartedAt);
      result.steps.join = {
        ok: outcome.joined,
        joined: outcome.joined,
        reason: outcome.reason,
        events,
        elapsedMs: joinMs,
      };
      if (!outcome.joined) {
        reporter.line("join", red(`${outcome.reason} after ${joinMs} ms`));
        const timedOut = outcome.reason === "timeout";
        throw new ProbeFailure(
          timedOut ? "JOIN_TIMEOUT" : "JOIN_FAILED",
          timedOut
            ? `join did not reach login within ${options.timeoutMs} ms`
            : `join failed (${outcome.reason}) after ${joinMs} ms`,
          2,
        );
      }
      reporter.line("join", green(`logged in · ${joinMs} ms`));
    }

    result.ok = true;
    reporter.done(true, `probe complete in ${elapsedSince(runStartedAt)} ms`);
    return finalize(0);
  } catch (error) {
    const code = error?.code ?? "PROBE_FAILED";
    result.ok = false;
    result.error = { code, message: oneLine(error?.message ?? error) };
    reporter.done(false, `${code} · ${result.error.message}`);
    return finalize(exitCodeFor(error));
  }
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode;
    // Belt and braces: a lingering socket must not keep the CLI alive after the report.
    const guard = setTimeout(() => process.exit(exitCode), 250);
    guard.unref();
  })
  .catch((error) => {
    process.stderr.write(`probe: ${oneLine(error?.message ?? error)}\n`);
    process.exitCode = 2;
  });
