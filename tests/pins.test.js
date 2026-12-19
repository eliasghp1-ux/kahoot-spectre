// Unit tests for the SPECTRE PIN probe and range scanner (tests/pins.test.js).
// Covers the "server/kahoot/pins.js (agent 08)" contract in ARCHITECTURE.md with a mocked fetch.

import test from "node:test";
import assert from "node:assert/strict";
import { probePin, scanPins } from "../server/kahoot/pins.js";

const RESERVE_PATTERN = /^https:\/\/kahoot\.it\/reserve\/session\/(\d+)\/\?(\d+)$/;

/**
 * Build a fetch mock that answers the reserve endpoint for 6-8 digit PINs.
 * `statusFor(pin)` returns the HTTP status; returning "throw" simulates a network failure.
 */
function createReserveMock({ statusFor, latencyMs = 0, onRequest } = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const match = RESERVE_PATTERN.exec(url);
    assert.ok(match, `unexpected reserve URL: ${url}`);
    assert.equal(init?.method, "GET");
    const pin = match[1];
    requests.push(pin);
    if (onRequest) onRequest(pin, requests.length);
    if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    const status = statusFor ? statusFor(pin) : pin.endsWith("3") ? 200 : 404;
    if (status === "throw") throw new Error(`network failure for ${pin}`);
    return { status, body: null };
  };
  return { fetchImpl, requests };
}

function sortedPins(hits) {
  return hits.map((hit) => hit.pin).sort();
}

test("scanPins finds every pin ending in 3 across a small range", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const statusFor = (pin) => (pin.endsWith("3") ? 200 : 404);
  const baseMock = createReserveMock({ statusFor, latencyMs: 4 });
  const fetchImpl = async (url, init) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      return await baseMock.fetchImpl(url, init);
    } finally {
      inFlight -= 1;
    }
  };
  const notified = [];

  const outcome = await scanPins({
    start: 100000,
    end: 100025,
    concurrency: 4,
    delayMs: 0,
    fetchImpl,
    onFound: (hit) => notified.push(hit),
  });

  const expectedPins = ["100003", "100013", "100023"];
  assert.equal(outcome.scanned, 26);
  assert.equal(outcome.errors, 0);
  assert.equal(outcome.aborted, false);
  assert.deepEqual(sortedPins(outcome.found), expectedPins);
  assert.ok(outcome.found.every((hit) => hit.status === 200));
  assert.deepEqual(sortedPins(notified), expectedPins);
  assert.ok(notified.every((hit) => hit.status === 200));

  assert.equal(baseMock.requests.length, 26);
  assert.equal(new Set(baseMock.requests).size, 26);
  assert.deepEqual([...baseMock.requests].sort(), baseMock.requests, "pins are claimed ascending");
  assert.equal(baseMock.requests[0], "100000");
  assert.equal(baseMock.requests[25], "100025");

  assert.ok(maxInFlight <= 4, `worker pool exceeded concurrency: ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, `expected parallel workers, saw ${maxInFlight} in flight`);
});

test("scanPins stops claiming new pins when aborted mid-scan", async () => {
  const controller = new AbortController();
  const mock = createReserveMock({ statusFor: (pin) => (pin.endsWith("3") ? 200 : 404) });
  const notified = [];

  const outcome = await scanPins({
    start: 300000,
    end: 300020,
    concurrency: 1,
    delayMs: 1,
    signal: controller.signal,
    fetchImpl: mock.fetchImpl,
    onFound: (hit) => {
      notified.push(hit);
      controller.abort();
    },
  });

  assert.equal(outcome.aborted, true);
  assert.equal(outcome.scanned, 4);
  assert.equal(outcome.errors, 0);
  assert.deepEqual(outcome.found, [{ pin: "300003", status: 200 }]);
  assert.deepEqual(notified, [{ pin: "300003", status: 200 }]);
  assert.deepEqual(mock.requests, ["300000", "300001", "300002", "300003"]);
});

test("scanPins skips all work when the signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const mock = createReserveMock();

  const outcome = await scanPins({
    start: 400000,
    end: 400050,
    concurrency: 4,
    delayMs: 0,
    signal: controller.signal,
    fetchImpl: mock.fetchImpl,
  });

  assert.deepEqual(outcome, { scanned: 0, found: [], errors: 0, aborted: true });
  assert.equal(mock.requests.length, 0);
});

test("probePin resolves status 0 on network failure and timeout without throwing", async () => {
  const failingFetch = async () => {
    throw new Error("socket hang up");
  };
  const networkOutcome = await probePin("482913", { fetchImpl: failingFetch });
  assert.deepEqual(networkOutcome, { pin: "482913", exists: false, status: 0 });

  const throwingFetch = () => {
    throw new Error("synchronous fetch failure");
  };
  const syncOutcome = await probePin("482913", { fetchImpl: throwingFetch });
  assert.deepEqual(syncOutcome, { pin: "482913", exists: false, status: 0 });

  const hangingFetch = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => reject(new Error("request aborted")),
        { once: true },
      );
    });
  const startedAt = Date.now();
  const timeoutOutcome = await probePin("482913", { fetchImpl: hangingFetch, timeoutMs: 30 });
  assert.deepEqual(timeoutOutcome, { pin: "482913", exists: false, status: 0 });
  assert.ok(Date.now() - startedAt < 2000, "timeout resolved promptly");
});

test("probePin maps 200 to exists, 404 to absent, and keeps the timestamped URL shape", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, userAgent: init.headers["user-agent"] });
    const pin = RESERVE_PATTERN.exec(url)[1];
    if (pin === "123456") return { status: 200, body: null };
    if (pin === "1234567") return { status: 404, body: null };
    if (pin === "12345678") return { status: 500, body: null };
    return { status: 404, body: null };
  };

  const live = await probePin("123456", { fetchImpl, now: () => 1700000000000 });
  assert.deepEqual(live, { pin: "123456", exists: true, status: 200 });
  assert.equal(calls[0].url, "https://kahoot.it/reserve/session/123456/?1700000000000");
  assert.equal(calls[0].method, "GET");
  assert.match(calls[0].userAgent, /Chrome\//);

  const missing = await probePin("1234567", { fetchImpl });
  assert.deepEqual(missing, { pin: "1234567", exists: false, status: 404 });

  const serverError = await probePin("12345678", { fetchImpl });
  assert.deepEqual(serverError, { pin: "12345678", exists: false, status: 500 });
  assert.match(calls[2].url, /^https:\/\/kahoot\.it\/reserve\/session\/12345678\/\?\d+$/);
});

test("probePin rejects invalid PIN input without calling fetch", async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return { status: 200, body: null };
  };

  const invalidInputs = ["12345", "123456789", "12345a", "12 456", "", " 123456", null, undefined, 123456];
  for (const candidate of invalidInputs) {
    const outcome = await probePin(candidate, { fetchImpl });
    assert.equal(outcome.exists, false, `expected no match for ${String(candidate)}`);
    assert.equal(outcome.status, 0, `expected status 0 for ${String(candidate)}`);
  }
  assert.equal(fetchCalls, 0);
});

test("scanPins counts transport and unexpected-status failures as errors", async () => {
  const statusFor = (pin) => {
    if (pin.endsWith("1")) return 200;
    if (pin.endsWith("2")) return "throw";
    if (pin.endsWith("3")) return 500;
    return 404;
  };
  const mock = createReserveMock({ statusFor });

  const outcome = await scanPins({
    start: 500000,
    end: 500011,
    concurrency: 3,
    delayMs: 0,
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(outcome.scanned, 12);
  assert.equal(outcome.aborted, false);
  assert.deepEqual(sortedPins(outcome.found), ["500001", "500011"]);
  assert.equal(outcome.errors, 2);
});

test("scanPins normalizes bounds, clamps to range, and rejects bad bounds", async () => {
  const numericMock = createReserveMock({ statusFor: () => 404 });

  const stringBounds = await scanPins({
    start: "100000",
    end: "100002",
    concurrency: 1,
    delayMs: 0,
    fetchImpl: numericMock.fetchImpl,
  });
  assert.equal(stringBounds.scanned, 3);
  assert.deepEqual(numericMock.requests, ["100000", "100001", "100002"]);

  const lowerClampMock = createReserveMock({ statusFor: () => 404 });
  const lowerClamped = await scanPins({
    start: -25,
    end: 1,
    concurrency: 1,
    delayMs: 0,
    fetchImpl: lowerClampMock.fetchImpl,
  });
  assert.equal(lowerClamped.scanned, 2);
  assert.deepEqual(lowerClampMock.requests, ["000000", "000001"]);

  const upperClampMock = createReserveMock({ statusFor: () => 404 });
  const upperClamped = await scanPins({
    start: 99999996.9,
    end: 100000005,
    concurrency: 1,
    delayMs: 0,
    fetchImpl: upperClampMock.fetchImpl,
  });
  assert.equal(upperClamped.scanned, 4);
  assert.deepEqual(upperClampMock.requests, ["99999996", "99999997", "99999998", "99999999"]);

  let fetchCalls = 0;
  const countingFetch = async () => {
    fetchCalls += 1;
    return { status: 404, body: null };
  };
  const invalidCases = [
    { start: "abc", end: 100 },
    { start: 100, end: "abc" },
    { start: undefined, end: undefined },
    { start: null, end: 100 },
    { start: 100, end: 50 },
    { start: Number.NaN, end: Number.POSITIVE_INFINITY },
  ];
  for (const bounds of invalidCases) {
    const outcome = await scanPins({ ...bounds, fetchImpl: countingFetch });
    assert.deepEqual(outcome, { scanned: 0, found: [], errors: 0, aborted: false });
  }
  assert.equal(fetchCalls, 0);
});

test("scanPins caps the found list at 500 but reports every hit to onFound", async () => {
  const mock = createReserveMock({ statusFor: () => 200 });
  let notifiedCount = 0;

  const outcome = await scanPins({
    start: 700000,
    end: 700599,
    concurrency: 32,
    delayMs: 0,
    fetchImpl: mock.fetchImpl,
    onFound: () => {
      notifiedCount += 1;
    },
  });

  assert.equal(outcome.scanned, 600);
  assert.equal(outcome.errors, 0);
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.found.length, 500);
  assert.equal(notifiedCount, 600);
  assert.equal(outcome.found[0].pin, "700000");
  assert.equal(outcome.found[499].pin.length, 6);
});

test("scanPins waits delayMs between consecutive requests on a single worker", async () => {
  const mock = createReserveMock({ statusFor: () => 404 });
  const startedAt = Date.now();

  const outcome = await scanPins({
    start: 800000,
    end: 800002,
    concurrency: 1,
    delayMs: 20,
    fetchImpl: mock.fetchImpl,
  });

  const elapsedMs = Date.now() - startedAt;
  assert.equal(outcome.scanned, 3);
  assert.equal(mock.requests.length, 3);
  assert.ok(elapsedMs >= 30, `expected two 20ms gaps between three requests, got ${elapsedMs}ms`);
});
