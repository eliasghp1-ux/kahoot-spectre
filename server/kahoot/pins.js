// PIN probe and range scanner for SPECTRE (server/kahoot/pins.js).
// Implements the "server/kahoot/pins.js (agent 08)" module contract in ARCHITECTURE.md.

const RESERVE_URL_BASE = "https://kahoot.it/reserve/session";
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 64;
const MIN_PIN_NUMBER = 0;
const MAX_PIN_NUMBER = 99999999;
const FOUND_CAP = 500;
const PIN_PATTERN = /^\d{6,8}$/;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

function clampPinNumber(value) {
  if (value < MIN_PIN_NUMBER) return MIN_PIN_NUMBER;
  if (value > MAX_PIN_NUMBER) return MAX_PIN_NUMBER;
  return value;
}

function toBoundInteger(value) {
  let numeric;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    numeric = Number(value);
  } else {
    return null;
  }
  if (!Number.isFinite(numeric)) return null;
  return clampPinNumber(Math.trunc(numeric));
}

function formatPin(pinNumber) {
  return String(pinNumber).padStart(6, "0");
}

function isUnexpectedStatus(status) {
  return status === 0 || (status !== 200 && status !== 404);
}

/**
 * Probe a single Kahoot PIN by reserving a session for it.
 *
 * Sends `GET https://kahoot.it/reserve/session/{pin}/?{now}`. A `200` status means the PIN
 * exists, `404` means it does not, and any other status is reported as-is with `exists: false`.
 * Invalid PIN strings, missing fetch implementations, network failures and timeouts resolve to
 * `{ pin, exists: false, status: 0 }`. This function never throws.
 *
 * @param {string} pin A 6-8 digit PIN string.
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] Fetch implementation; defaults to `globalThis.fetch`.
 * @param {number} [options.timeoutMs=8000] Per-request timeout in milliseconds.
 * @param {() => number} [options.now] Clock used for the cache-busting query string.
 * @param {AbortSignal} [options.signal] Optional signal that cancels an in-flight probe.
 * @returns {Promise<{ pin: string, exists: boolean, status: number }>} Probe outcome.
 */
export async function probePin(pin, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = Date.now,
    signal,
  } = options ?? {};

  const normalizedPin = typeof pin === "string" ? pin : String(pin ?? "");
  const failure = { pin: normalizedPin, exists: false, status: 0 };

  if (typeof pin !== "string" || !PIN_PATTERN.test(pin)) return failure;
  if (signal?.aborted) return failure;
  if (typeof fetchImpl !== "function") return failure;

  const parsedTimeout = Number(timeoutMs);
  const effectiveTimeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;
  const stamp = typeof now === "function" ? now() : Date.now();
  const url = `${RESERVE_URL_BASE}/${pin}/?${stamp}`;

  const controller = new AbortController();
  let timer = null;
  let abortListener = null;
  let timedOut = false;

  const timeoutGate = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve({ cancelled: true });
    }, effectiveTimeoutMs);
  });

  const abortGate = new Promise((resolve) => {
    if (!signal) return;
    abortListener = () => {
      controller.abort();
      resolve({ cancelled: true });
    };
    signal.addEventListener("abort", abortListener, { once: true });
  });

  const fetchGate = Promise.resolve()
    .then(() =>
      fetchImpl(url, {
        method: "GET",
        headers: {
          "user-agent": DEFAULT_USER_AGENT,
          accept: "application/json, text/plain, */*",
        },
        signal: controller.signal,
      }),
    )
    .then(
      (response) => ({ response }),
      () => ({ cancelled: true }),
    );

  try {
    const outcome = await Promise.race([fetchGate, timeoutGate, abortGate]);
    if (!outcome || outcome.cancelled || !outcome.response) return failure;

    const parsedStatus = Number(outcome.response.status);
    const status = Number.isFinite(parsedStatus) ? parsedStatus : 0;
    const body = outcome.response.body;
    if (body && typeof body.cancel === "function") {
      try {
        await body.cancel();
      } catch {
        // The body was already consumed or closed; nothing left to release.
      }
    }
    if (timedOut) return failure;
    return { pin, exists: status === 200, status };
  } catch {
    return failure;
  } finally {
    clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

/**
 * Scan an inclusive ascending range of numeric PINs with a bounded worker pool.
 *
 * Bounds are coerced to integers and clamped to `0..99999999`; non-numeric or inverted bounds
 * yield an empty result. PINs are zero-padded to at least 6 digits (6-8 digits total). Each
 * worker waits `delayMs` between its own requests, probes through {@link probePin}, and the scan
 * stops claiming new PINs as soon as `signal.aborted` is set. A single failing PIN never rejects
 * the scan: transport failures and unexpected statuses are tallied in `errors`.
 *
 * @param {object} [options]
 * @param {number|string} [options.start] First PIN number in the range (inclusive).
 * @param {number|string} [options.end] Last PIN number in the range (inclusive).
 * @param {number} [options.concurrency=8] Maximum simultaneous probes (capped at 64).
 * @param {number} [options.delayMs=60] Pause between consecutive requests on each worker.
 * @param {AbortSignal} [options.signal] Signal that stops the scan.
 * @param {(hit: { pin: string, status: number }) => void} [options.onFound] Called for every existing PIN.
 * @param {typeof fetch} [options.fetchImpl] Fetch implementation passed to {@link probePin}.
 * @param {number} [options.timeoutMs=8000] Per-request timeout passed to {@link probePin}.
 * @param {() => number} [options.now] Clock passed to {@link probePin}.
 * @returns {Promise<{ scanned: number, found: Array<{ pin: string, status: number }>, errors: number, aborted: boolean }>}
 */
export async function scanPins(options = {}) {
  const {
    start,
    end,
    concurrency = DEFAULT_CONCURRENCY,
    delayMs = 60,
    signal,
    onFound,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = Date.now,
  } = options ?? {};

  const found = [];
  let scanned = 0;
  let errors = 0;

  const firstPin = toBoundInteger(start);
  const lastPin = toBoundInteger(end);
  if (firstPin === null || lastPin === null || lastPin < firstPin) {
    return { scanned, found, errors, aborted: Boolean(signal?.aborted) };
  }

  const requestedConcurrency = Math.trunc(Number(concurrency));
  const workerBudget =
    Number.isFinite(requestedConcurrency) && requestedConcurrency >= 1
      ? Math.min(requestedConcurrency, MAX_CONCURRENCY)
      : DEFAULT_CONCURRENCY;
  const parsedDelay = Number(delayMs);
  const gapMs = Number.isFinite(parsedDelay) && parsedDelay > 0 ? parsedDelay : 0;
  const totalPins = lastPin - firstPin + 1;
  const workerCount = Math.min(workerBudget, totalPins);
  const notifyFound = typeof onFound === "function" ? onFound : null;

  let cursor = firstPin;

  async function waitBetweenRequests(ms) {
    if (ms <= 0 || signal?.aborted) return;
    await new Promise((resolve) => {
      let pauseTimer = null;
      const finish = () => {
        clearTimeout(pauseTimer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      pauseTimer = setTimeout(finish, ms);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  async function runWorker() {
    let hasRequested = false;
    while (cursor <= lastPin) {
      if (signal?.aborted) break;
      const candidate = cursor;
      cursor += 1;

      if (hasRequested) {
        await waitBetweenRequests(gapMs);
        if (signal?.aborted) break;
      }
      hasRequested = true;

      const pin = formatPin(candidate);
      const result = await probePin(pin, { fetchImpl, timeoutMs, now, signal });
      const status = Number(result?.status) || 0;

      // A status-0 result produced after the abort signal fired was cancelled in flight,
      // not a completed probe, so it is neither scanned nor an error.
      if (status === 0 && signal?.aborted) break;

      scanned += 1;
      if (isUnexpectedStatus(status)) errors += 1;
      if (result?.exists) {
        const hit = { pin, status };
        if (found.length < FOUND_CAP) found.push(hit);
        if (notifyFound) {
          try {
            notifyFound({ pin, status });
          } catch {
            // A faulty progress callback must not tear down the scan.
          }
        }
      }
    }
  }

  const workers = [];
  for (let index = 0; index < workerCount; index += 1) workers.push(runWorker());
  await Promise.all(workers);

  return { scanned, found, errors, aborted: Boolean(signal?.aborted) };
}
