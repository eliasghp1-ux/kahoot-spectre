// Mock Kahoot server for SPECTRE integration tests: reserve endpoint + Bayeux CometD socket.
// Implements ARCHITECTURE.md "Test fixtures" (agent 20).

import http from "node:http";
import { randomInt, randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

const MODULUS = 77;
const CODE_BASE = 48;
const PRINTABLE_MIN = 32;
const PRINTABLE_MAX = 126;
const MESSAGE_LENGTH = 6;
const DEFAULT_OFFSET = 37;
const DEFAULT_PIN = "1234567";
const SOCKET_OPEN = 1;
const HANDSHAKE_ADVICE = Object.freeze({ timeout: 60000, interval: 0 });
const CONNECT_REPLY_DELAY_MS = 20;
const LOGIN_RESPONSE_DELAY_MS = 5;
// The solver strips whitespace from the message literal and the message must sit
// inside a single-quoted JS string, so space, quote, and backslash are unusable.
const UNSAFE_MESSAGE_CODES = new Set([0x20, 0x27, 0x5c]);

/**
 * Solution character codes reachable at `index` for a printable message
 * character under the documented algorithm.
 *
 * @param {number} index Zero-based message position.
 * @param {number} offset Challenge offset.
 * @returns {number[]} Reachable solution character codes.
 */
function reachableSolutionCodes(index, offset) {
  const codes = new Set();
  for (let code = PRINTABLE_MIN; code <= PRINTABLE_MAX; code++) {
    codes.add(((code * index + offset) % MODULUS) + CODE_BASE);
  }
  return [...codes];
}

/**
 * Brute-force the printable message character that decodes to `targetCode` at
 * `index`. Whitespace, quote, and backslash are skipped: the solver strips
 * whitespace and the character must survive a single-quoted JS literal.
 *
 * @param {number} index Zero-based message position.
 * @param {number} offset Challenge offset.
 * @param {number} targetCode Desired solution character code.
 * @returns {string|null} Matching message character, or null when unreachable.
 */
function findMessageChar(index, offset, targetCode) {
  for (let code = PRINTABLE_MIN; code <= PRINTABLE_MAX; code++) {
    if (UNSAFE_MESSAGE_CODES.has(code)) continue;
    if (((code * index + offset) % MODULUS) + CODE_BASE !== targetCode) continue;
    return String.fromCharCode(code);
  }
  return null;
}

/**
 * Render challenge text in the shape the solver expects: a pure-arithmetic
 * `offset = ...;` and a single `this, '<message>'` literal.
 *
 * @param {string} message Challenge message.
 * @param {number} offset Challenge offset.
 * @returns {string} Challenge body.
 */
function renderChallenge(message, offset) {
  const left = Math.floor(offset / 2);
  const right = offset - left;
  return [
    "(function(){",
    "  var nonce = 7731;",
    "  var offset = " + left + " + " + right + ";",
    "  return this, '" + message + "';",
    "}());",
  ].join("\n");
}

/**
 * XOR a session id with the cycling solution string (latin1) and base64 it.
 *
 * @param {string} sessionId ASCII session id.
 * @param {string} solution Solution string produced from the message.
 * @returns {string} Base64 session token.
 */
function encodeSessionToken(sessionId, solution) {
  const idBytes = Buffer.from(sessionId, "latin1");
  const tokenBytes = Buffer.alloc(idBytes.length);
  for (let index = 0; index < idBytes.length; index++) {
    tokenBytes[index] = idBytes[index] ^ solution.charCodeAt(index % solution.length);
  }
  return tokenBytes.toString("base64");
}

/**
 * Build a challenge/token pair that solves to `sessionId`: choose the
 * solution characters first, then brute-force the message characters.
 *
 * @param {string} sessionId Known ASCII session id.
 * @returns {{ challenge: string, token: string, message: string, solution: string }}
 */
function buildChallengePair(sessionId) {
  const offset = DEFAULT_OFFSET;
  const solutionCodes = [];
  for (let index = 0; index < MESSAGE_LENGTH; index++) {
    const reachable = reachableSolutionCodes(index, offset);
    const start = index === 0 ? 0 : randomInt(reachable.length);
    let picked = null;
    for (let attempt = 0; attempt < reachable.length; attempt++) {
      const candidate = reachable[(start + attempt) % reachable.length];
      if (findMessageChar(index, offset, candidate) !== null) {
        picked = candidate;
        break;
      }
    }
    if (picked === null) {
      throw new Error("mockKahoot: no reachable solution code at message index " + index);
    }
    solutionCodes.push(picked);
  }
  let message = "";
  for (let index = 0; index < solutionCodes.length; index++) {
    const char = findMessageChar(index, offset, solutionCodes[index]);
    if (char === null) {
      throw new Error("mockKahoot: no printable message character for solution code " + solutionCodes[index]);
    }
    message += char;
  }
  const solution = String.fromCharCode(...solutionCodes);
  return { challenge: renderChallenge(message, offset), token: encodeSessionToken(sessionId, solution), message, solution };
}

/**
 * Coerce a Bayeux publish payload to an object when it is a JSON string.
 *
 * @param {unknown} data Published payload.
 * @returns {Record<string, unknown>|null} Packet object or null.
 */
function asPacket(data) {
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" ? data : null;
}

/**
 * Send one Bayeux frame, ignoring sockets that already closed mid-flight.
 *
 * @param {import("ws").WebSocket} socket Target socket.
 * @param {object[]} messages Bayeux messages.
 */
function sendFrame(socket, messages) {
  if (socket.readyState !== SOCKET_OPEN) return;
  try {
    socket.send(JSON.stringify(messages));
  } catch {
    // Socket closed between the readyState check and the send.
  }
}

/**
 * Start a local stand-in for Kahoot: an HTTP reserve endpoint and a Bayeux
 * CometD websocket on the same server. No real network is touched.
 *
 * @param {{ pin?: string, userAgent?: string }} [options] Session PIN and the
 *   user agent the caller expects the client to report (recorded, not enforced).
 * @returns {Promise<{
 *   pin: string,
 *   url: string,
 *   wsUrl: string,
 *   sessionId: string,
 *   challenge: string,
 *   token: string,
 *   expectedUserAgent: string|null,
 *   packets: Array<{ channel: string, data: unknown, clientId: string }>,
 *   emit: (packet: object, channel?: string) => void,
 *   waitForPacket: (typeOrPredicate: string|((packet: any) => boolean), timeoutMs?: number) => Promise<any>,
 *   close: () => Promise<void>
 * }>} Mock handle.
 */
export async function startMockKahoot({ pin = DEFAULT_PIN, userAgent, loginError = null } = {}) {
  const sessionId = randomUUID();
  const { challenge, token } = buildChallengePair(sessionId);
  const packets = [];
  const waiters = new Set();
  const clients = new Set();
  let clientSequence = 0;
  let closePromise = null;

  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const reserveMatch = /^\/reserve\/session\/([^/]+)\/?$/.exec(requestUrl.pathname);
    let requestedPin = reserveMatch ? reserveMatch[1] : null;
    if (requestedPin !== null) {
      try {
        requestedPin = decodeURIComponent(requestedPin);
      } catch {
        // Keep the raw segment when it is not valid percent-encoding.
      }
    }
    if (request.method !== "GET" || requestedPin !== pin) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    const body = JSON.stringify({ challenge });
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "x-kahoot-session-token": token,
      "x-kahoot-gameserver": "mock",
    });
    response.end(body);
  });

  server.on("clientError", (error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("error", () => {
    // Teardown races during close are not test failures.
  });

  server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (!/^\/cometd\/[^/]+\/[^/]+$/.test(pathname)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (client) => {
      wss.emit("connection", client, request);
    });
  });

  /**
   * Resolve every waiter whose predicate matches the freshly captured packet.
   *
   * @param {{ channel: string, data: unknown, clientId: string }} record Captured publish.
   */
  function notifyWaiters(record) {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(record.data)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(record.data);
    }
  }

  wss.on("connection", (socket) => {
    const clientId = "mock-client-" + ++clientSequence;
    clients.add(socket);

    /**
     * Store a published packet, wake waiters, and answer a login with the
     * loginResponse the real server would send.
     *
     * @param {{ channel: string, data: unknown }} message Published Bayeux message.
     */
    const capture = (message) => {
      const record = { channel: message.channel, data: message.data, clientId };
      packets.push(record);
      notifyWaiters(record);
      const packet = asPacket(message.data);
      if (packet && packet.type === "login") {
        const timer = setTimeout(() => {
          const loginData = loginError
            ? { type: "loginResponse", error: loginError, description: "Session doesn't exist" }
            : { type: "loginResponse", gameid: packet.gameid, content: { playerId: "p1" } };
          sendFrame(socket, [{ channel: "/service/controller", data: loginData }]);
        }, LOGIN_RESPONSE_DELAY_MS);
        timer.unref?.();
      }
    };

    socket.on("message", (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const messages = Array.isArray(frame) ? frame : [frame];
      const acknowledgements = [];
      for (const message of messages) {
        if (!message || typeof message !== "object" || typeof message.channel !== "string") continue;
        switch (message.channel) {
          case "/meta/handshake":
            acknowledgements.push({
              id: message.id,
              channel: message.channel,
              successful: true,
              version: "1.0",
              supportedConnectionTypes: ["websocket"],
              clientId,
              advice: HANDSHAKE_ADVICE,
            });
            break;
          case "/meta/subscribe":
            acknowledgements.push({
              id: message.id,
              channel: message.channel,
              successful: true,
              subscription: message.subscription,
              clientId,
            });
            break;
          case "/meta/connect": {
            const timer = setTimeout(() => {
              sendFrame(socket, [
                { id: message.id, channel: message.channel, successful: true, clientId, advice: HANDSHAKE_ADVICE },
              ]);
            }, CONNECT_REPLY_DELAY_MS);
            timer.unref?.();
            break;
          }
          case "/meta/disconnect":
            acknowledgements.push({ id: message.id, channel: message.channel, successful: true, clientId });
            break;
          default:
            acknowledgements.push({ id: message.id, channel: message.channel, successful: true, clientId });
            capture(message);
            break;
        }
      }
      if (acknowledgements.length > 0) sendFrame(socket, acknowledgements);
    });

    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => clients.delete(socket));
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mockKahoot: server did not bind a TCP port");
  const url = "http://127.0.0.1:" + address.port;
  const wsUrl = "ws://127.0.0.1:" + address.port + "/cometd";

  /**
   * Push a server packet to every connected client.
   *
   * @param {object} packet Service packet (its `type`/numeric `id` drives the client event).
   * @param {string} [channel] Bayeux service channel; current Kahoot sends live player
   *   messages on "/service/player", legacy fixtures and controller frames use "/service/controller".
   */
  function emit(packet, channel = "/service/controller") {
    const frame = JSON.stringify([{ channel, data: packet }]);
    for (const socket of clients) {
      if (socket.readyState !== SOCKET_OPEN) continue;
      try {
        socket.send(frame);
      } catch {
        // Client vanished between the readyState check and the send.
      }
    }
  }

  /**
   * Resolve with the first captured packet matching a type (or predicate),
   * including packets that already arrived.
   *
   * @param {string|((packet: any) => boolean)} typeOrPredicate Packet type or predicate over the data payload.
   * @param {number} [timeoutMs] Wait budget.
   * @returns {Promise<any>} Captured packet data.
   */
  function waitForPacket(typeOrPredicate, timeoutMs = 3000) {
    const predicate =
      typeof typeOrPredicate === "function"
        ? typeOrPredicate
        : (packet) => Boolean(asPacket(packet)) && asPacket(packet).type === typeOrPredicate;
    const label = typeof typeOrPredicate === "function" ? "predicate" : String(typeOrPredicate);
    for (const record of packets) {
      if (predicate(record.data)) return Promise.resolve(record.data);
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('mockKahoot: no packet matching "' + label + '" within ' + timeoutMs + "ms"));
      }, timeoutMs);
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  }

  /**
   * Tear down sockets and the HTTP server. Idempotent.
   *
   * @returns {Promise<void>} Resolves once the port is released.
   */
  function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("mockKahoot: closed before the packet arrived"));
      }
      waiters.clear();
      for (const socket of clients) {
        try {
          socket.terminate();
        } catch {
          // Socket already closed.
        }
      }
      clients.clear();
      await new Promise((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    })();
    return closePromise;
  }

  return {
    pin,
    url,
    wsUrl,
    sessionId,
    challenge,
    token,
    expectedUserAgent: userAgent ?? null,
    packets,
    emit,
    waitForPacket,
    close,
  };
}
