// CometD/Bayeux websocket client for Kahoot's play server: handshake, subscribe,
// connect loop, publish. Implements the `CometD` contract in ARCHITECTURE.md.
import { EventEmitter } from "node:events";
import WebSocket from "ws";

const META_HANDSHAKE = "/meta/handshake";
const META_SUBSCRIBE = "/meta/subscribe";
const META_CONNECT = "/meta/connect";
const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_PUBLISH_FALLBACK_MS = 1500;
const HANDSHAKE_ADVICE = Object.freeze({ timeout: 60000, interval: 0 });

/**
 * Error raised by {@link CometD}. `code` is a stable identifier:
 * TIMEOUT | CLOSED | NOT_CONNECTED | SEND_FAILED | SERIALIZE_FAILED |
 * SOCKET_ERROR | INVALID_CHANNEL | HANDSHAKE_FAILED | SUBSCRIBE_FAILED |
 * PUBLISH_FAILED | CONNECT_FAILED.
 */
class CometDError extends Error {
  constructor(code, message, meta) {
    super(message);
    this.name = "CometDError";
    this.code = code;
    if (meta !== undefined) this.meta = meta;
  }
}

/**
 * Bayeux websocket client for Kahoot's `/cometd/{pin}/{sessionId}` endpoint.
 *
 * Protocol order: `/meta/handshake` -> `/meta/subscribe` -> `/meta/connect`
 * loop (one connect in flight, re-sent after every connect reply) -> publish.
 *
 * Events:
 * - `open` `{ clientId }` after a successful handshake
 * - `message` `{ channel, data }` for every non-`/meta/*` frame
 * - `close` `{ code, reason }` exactly once when the connection ends
 * - `error` `Error` for transport, timeout and protocol failures; never throws
 *   when no listener is attached
 */
export class CometD extends EventEmitter {
  /**
   * @param {string} url CometD websocket URL (`wss://.../cometd/{pin}/{sessionId}`).
   * @param {object} [options]
   * @param {number} [options.timeoutMs=12000] Per-request timeout for handshake/subscribe and the socket open gate.
   * @param {typeof WebSocket} [options.WebSocketImpl=WebSocket] WebSocket constructor; defaults to the `ws` package.
   * @param {object} [options.wsOptions={}] Options forwarded to the WebSocket constructor (e.g. `{ headers }`).
   * @param {() => number} [options.now=Date.now] Clock used for activity timestamps.
   * @param {number} [options.publishFallbackMs=1500] Grace period before an unacknowledged publish resolves.
   */
  constructor(url, {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    WebSocketImpl = WebSocket,
    wsOptions = {},
    now = Date.now,
    publishFallbackMs = DEFAULT_PUBLISH_FALLBACK_MS,
  } = {}) {
    super();
    if (typeof url !== "string" || url.length === 0) {
      throw new TypeError("CometD url must be a non-empty string");
    }
    if (typeof WebSocketImpl !== "function") {
      throw new TypeError("CometD WebSocketImpl must be a constructor");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("CometD timeoutMs must be a non-negative number");
    }
    if (!Number.isFinite(publishFallbackMs) || publishFallbackMs < 0) {
      throw new RangeError("CometD publishFallbackMs must be a non-negative number");
    }

    this._url = url;
    this._timeoutMs = timeoutMs;
    // Bayeux servers may hold /meta/connect for up to advice.timeout before replying.
    this._connectTimeoutMs = Math.max(timeoutMs, HANDSHAKE_ADVICE.timeout + 5000);
    this._publishFallbackMs = publishFallbackMs;
    this._WebSocketImpl = WebSocketImpl;
    this._wsOptions = wsOptions ?? {};
    this._now = now;

    this._socket = null;
    this._clientId = null;
    this._nextId = 1;
    this._pending = new Map();
    this._subscribed = new Set();
    this._connectLoopStarted = false;
    this._connectRequestId = null;
    this._connectPromise = null;
    this._openWaiter = null;
    this._finalized = false;
    this._closeRequested = false;
    this._lastActivityAt = this._now();
  }

  /** Whether the handshake completed and the websocket is still open. */
  get connected() {
    return !this._finalized && this._clientId !== null && this._isSocketOpen();
  }

  /** Bayeux client id assigned by the handshake, or `null` before it succeeds. */
  get clientId() {
    return this._clientId;
  }

  /** Timestamp from the injected clock of the last socket frame or send. */
  get lastActivityAt() {
    return this._lastActivityAt;
  }

  /**
   * Opens the websocket and performs the Bayeux handshake.
   * @returns {Promise<{ clientId: string }>}
   */
  async connect() {
    if (this._finalized) throw new CometDError("CLOSED", "CometD client is closed");
    if (this.connected) return { clientId: this._clientId };
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = this._handshake().catch((error) => {
      this._connectPromise = null;
      throw error;
    });
    return this._connectPromise;
  }

  /**
   * Subscribes to a service channel. The first successful subscribe starts the
   * `/meta/connect` loop.
   * @param {string} channel
   * @returns {Promise<void>}
   */
  async subscribe(channel) {
    if (typeof channel !== "string" || channel.length === 0) {
      throw new CometDError("INVALID_CHANNEL", "CometD subscribe requires a non-empty channel name");
    }
    if (!this.connected) throw new CometDError("NOT_CONNECTED", "CometD subscribe requires a connected client");
    const id = this._nextIdString();
    await this._request("subscribe", {
      id,
      channel: META_SUBSCRIBE,
      subscription: channel,
      clientId: this._clientId,
    });
    this._subscribed.add(channel);
    this._startConnectLoop();
  }

  /**
   * Publishes `data` on a service channel. Resolves when the server acknowledges
   * the message id, or after a short fallback when the server does not ack.
   * @param {string} channel
   * @param {unknown} data
   * @returns {Promise<void>}
   */
  async publish(channel, data) {
    if (typeof channel !== "string" || channel.length === 0) {
      throw new CometDError("INVALID_CHANNEL", "CometD publish requires a non-empty channel name");
    }
    if (!this.connected) throw new CometDError("NOT_CONNECTED", "CometD publish requires a connected client");
    const id = this._nextIdString();
    const fallbackMs = Math.min(this._publishFallbackMs, this._timeoutMs);
    await this._request("publish", { id, channel, data, clientId: this._clientId }, { fallbackMs });
  }

  /**
   * Closes the connection, cancels timers and rejects every pending request.
   * Safe to call more than once.
   */
  close() {
    if (this._closeRequested) return;
    this._closeRequested = true;
    this._teardown({ code: 1000, reason: "client close" });
    this._shutdownSocket(1000, "client close");
  }

  async _handshake() {
    try {
      this._openSocket();
      await this._waitForSocketOpen(this._socket);
      const reply = await this._request("handshake", {
        id: this._nextIdString(),
        version: "1.0",
        minimumVersion: "0.9",
        channel: META_HANDSHAKE,
        supportedConnectionTypes: ["websocket"],
        advice: { ...HANDSHAKE_ADVICE },
      });
      const clientId = reply && typeof reply === "object" && typeof reply.clientId === "string" ? reply.clientId : "";
      if (clientId.length === 0) {
        const error = new CometDError("HANDSHAKE_FAILED", "CometD handshake reply did not contain a clientId");
        this._emitError(error);
        throw error;
      }
      if (this._finalized) throw new CometDError("CLOSED", "CometD client closed during the handshake");
      this._clientId = clientId;
      this._lastActivityAt = this._now();
      this._safeEmit("open", { clientId });
      return { clientId };
    } catch (error) {
      if (!this._finalized && this._socket !== null) {
        this._teardown({ code: 1000, reason: "handshake failed" });
        this._shutdownSocket(1000, "handshake failed");
      }
      throw error;
    }
  }

  _nextIdString() {
    return String(this._nextId++);
  }

  _isSocketOpen() {
    return this._socket !== null && this._socket.readyState === SOCKET_OPEN;
  }

  _openSocket() {
    if (this._socket !== null) return;
    const hasOptions = this._wsOptions !== null && typeof this._wsOptions === "object" && Object.keys(this._wsOptions).length > 0;
    const socket = hasOptions
      ? new this._WebSocketImpl(this._url, this._wsOptions)
      : new this._WebSocketImpl(this._url);
    this._socket = socket;
    this._bindSocket(socket);
  }

  _shutdownSocket(code, reason) {
    const socket = this._socket;
    if (socket === null) return;
    try {
      const readyState = socket.readyState;
      if (readyState === SOCKET_CONNECTING) {
        if (typeof socket.terminate === "function") socket.terminate();
        else socket.close();
      } else if (readyState === SOCKET_OPEN) {
        socket.close(code, reason);
      }
    } catch {
      // Socket already closed or closing; teardown has emitted `close`.
    }
  }

  _waitForSocketOpen(socket) {
    if (socket.readyState === SOCKET_OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        timer: null,
        resolve: () => resolve(),
        reject: (error) => reject(error),
      };
      waiter.timer = setTimeout(() => {
        if (this._openWaiter !== waiter) return;
        this._openWaiter = null;
        const error = new CometDError("TIMEOUT", `CometD websocket did not open within ${this._timeoutMs}ms`);
        waiter.reject(error);
        this._emitError(error);
      }, Math.max(0, this._timeoutMs));
      this._openWaiter = waiter;
    });
  }

  _abortOpenWaiter(error) {
    const waiter = this._openWaiter;
    if (!waiter) return;
    this._openWaiter = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  _bindSocket(socket) {
    const handleOpen = () => this._handleSocketOpen();
    const handleMessage = (raw) => this._handleSocketMessage(raw);
    const handleClose = (code, reason) => this._handleSocketClose(code, reason);
    const handleError = (event) => this._handleSocketError(event);

    if (typeof socket.on === "function") {
      socket.on("open", handleOpen);
      socket.on("message", handleMessage);
      socket.on("close", handleClose);
      socket.on("error", handleError);
      return;
    }
    socket.addEventListener("open", handleOpen);
    socket.addEventListener("message", (event) => handleMessage(event?.data));
    socket.addEventListener("close", (event) => handleClose(event?.code, event?.reason));
    socket.addEventListener("error", (event) => handleError(event));
  }

  _handleSocketOpen() {
    this._lastActivityAt = this._now();
    const waiter = this._openWaiter;
    if (!waiter) return;
    this._openWaiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve();
  }

  _handleSocketMessage(raw) {
    if (this._finalized) return;
    this._lastActivityAt = this._now();
    try {
      const text = this._frameToText(raw);
      if (text !== null) this._processText(text);
    } catch (error) {
      this._emitError(error);
    }
  }

  _handleSocketClose(code, reason) {
    this._lastActivityAt = this._now();
    if (this._finalized) return;
    const closeCode = typeof code === "number" ? code : 1006;
    this._teardown({ code: closeCode, reason: this._closeReasonToText(reason) });
  }

  _handleSocketError(event) {
    if (this._finalized || this._closeRequested) return;
    const error = this._toSocketError(event);
    this._abortOpenWaiter(error);
    this._rejectAllPending(error);
    this._emitError(error);
  }

  _toSocketError(event) {
    let detail = "unknown websocket error";
    if (event instanceof Error) detail = event.message || detail;
    else if (event && typeof event.message === "string") detail = event.message;
    else if (event && event.error instanceof Error) detail = event.error.message || detail;
    const error = new CometDError("SOCKET_ERROR", `CometD websocket error: ${detail}`);
    error.cause = event;
    return error;
  }

  _processText(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // Malformed JSON frame: ignore it.
    }
    const frames = Array.isArray(parsed) ? parsed : [parsed];
    for (const frame of frames) {
      if (frame === null || typeof frame !== "object" || Array.isArray(frame)) continue;
      try {
        this._dispatchFrame(frame);
      } catch (error) {
        this._emitError(error);
      }
    }
  }

  _dispatchFrame(frame) {
    const channel = typeof frame.channel === "string" ? frame.channel : null;
    const id = frame.id === undefined || frame.id === null ? null : String(frame.id);
    const isMetaChannel = channel !== null && channel.startsWith("/meta/");
    const entry = id !== null ? this._pending.get(id) : undefined;

    if (entry !== undefined) {
      this._settlePendingWithFrame(entry, frame);
      return;
    }
    if (isMetaChannel || channel === null) {
      // Unsolicited connect reply (e.g. after a late timeout): keep the loop alive.
      if (channel === META_CONNECT && frame.successful !== false) this._requestNextConnect();
      return;
    }
    // Ack-only frames that outlived their pending entry are not service messages.
    if (frame.successful !== undefined && frame.data === undefined) return;
    this._safeEmit("message", { channel, data: frame.data });
  }

  _settlePendingWithFrame(entry, frame) {
    const pendingEntry = this._takePending(entry.id);
    if (!pendingEntry) return;
    if (frame.successful === false) {
      const suffix = frame.error ? `: ${frame.error}` : "";
      const error = new CometDError(
        `${pendingEntry.kind.toUpperCase()}_FAILED`,
        `CometD ${pendingEntry.kind} on ${pendingEntry.channel} was rejected by the server${suffix}`,
        { reply: frame },
      );
      pendingEntry.reject(error);
      return;
    }
    pendingEntry.resolve(frame);
    if (pendingEntry.kind === "connect") {
      this._requestNextConnect();
    } else if (pendingEntry.kind === "publish" && frame.data !== undefined) {
      const channel = typeof frame.channel === "string" ? frame.channel : pendingEntry.channel;
      this._safeEmit("message", { channel, data: frame.data });
    }
  }

  _takePending(id) {
    const entry = this._pending.get(id);
    if (!entry) return null;
    this._pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.kind === "connect" && this._connectRequestId === id) this._connectRequestId = null;
    return entry;
  }

  _request(kind, frame, { timeoutMs = this._timeoutMs, fallbackMs = null } = {}) {
    return new Promise((resolve, reject) => {
      const socket = this._socket;
      if (this._finalized || socket === null || socket.readyState !== SOCKET_OPEN) {
        reject(new CometDError("NOT_CONNECTED", `Cannot send ${frame.channel}: CometD is not open`));
        return;
      }
      const id = frame.id;
      const isFallback = fallbackMs !== null;
      const delay = Math.max(0, isFallback ? fallbackMs : timeoutMs);
      const entry = { id, kind, channel: frame.channel, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const pendingEntry = this._takePending(id);
        if (pendingEntry !== entry) return;
        if (isFallback) {
          pendingEntry.resolve(undefined);
          return;
        }
        const error = new CometDError("TIMEOUT", `CometD ${kind} request on ${frame.channel} timed out after ${delay}ms`);
        pendingEntry.reject(error);
        this._emitError(error);
      }, delay);
      this._pending.set(id, entry);
      this._sendFrame(socket, frame, (error) => {
        const pendingEntry = this._takePending(id);
        if (pendingEntry !== entry) return;
        pendingEntry.reject(error);
        if (kind === "connect") this._emitError(error);
      });
    });
  }

  _sendFrame(socket, frame, onError) {
    let payload;
    try {
      payload = JSON.stringify([frame]);
    } catch (error) {
      onError(new CometDError("SERIALIZE_FAILED", `CometD could not serialize ${frame.channel} frame: ${error.message}`, { cause: error }));
      return;
    }
    try {
      socket.send(payload);
      this._lastActivityAt = this._now();
    } catch (error) {
      onError(new CometDError("SEND_FAILED", `CometD could not send ${frame.channel} frame: ${error.message}`, { cause: error }));
    }
  }

  _startConnectLoop() {
    if (this._connectLoopStarted || this._finalized) return;
    this._connectLoopStarted = true;
    this._requestNextConnect();
  }

  _requestNextConnect() {
    if (this._finalized || !this._connectLoopStarted || this._connectRequestId !== null) return;
    if (this._clientId === null || !this._isSocketOpen()) return;
    this._sendConnect();
  }

  _sendConnect() {
    const id = this._nextIdString();
    this._connectRequestId = id;
    const frame = { id, channel: META_CONNECT, clientId: this._clientId, connectionType: "websocket" };
    this._request("connect", frame, { timeoutMs: this._connectTimeoutMs }).catch((error) => {
      if (this._connectRequestId === id) this._connectRequestId = null;
      if (this._finalized || !error || error.code === "CLOSED" || error.code === "TIMEOUT") return;
      this._emitError(error);
      // A rejected /meta/connect (e.g. 402::session_unknown) means the server no longer
      // knows this Bayeux client: the session is gone. Tear the transport down so the owner
      // gets a `close` and can re-handshake, instead of parking on a dead socket forever.
      if (error.code === "CONNECT_FAILED") {
        this._teardown({ code: 4402, reason: "connect rejected" });
        this._shutdownSocket(1000, "connect rejected");
      }
    });
  }

  _teardown({ code, reason }) {
    if (this._finalized) return;
    this._finalized = true;
    this._connectLoopStarted = false;
    const closeError = new CometDError("CLOSED", `CometD connection closed (${code}${reason ? `: ${reason}` : ""})`);
    this._abortOpenWaiter(closeError);
    this._rejectAllPending(closeError);
    this._lastActivityAt = this._now();
    this._safeEmit("close", { code, reason });
  }

  _rejectAllPending(error) {
    const entries = [...this._pending.values()];
    this._pending.clear();
    this._connectRequestId = null;
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  _frameToText(raw) {
    if (typeof raw === "string") return raw;
    if (raw === null || raw === undefined) return null;
    if (Array.isArray(raw)) {
      const chunks = raw.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      return Buffer.concat(chunks).toString("utf8");
    }
    return this._bytesToText(raw) ?? String(raw);
  }

  _bytesToText(value) {
    if (typeof value === "string") return value;
    if (Buffer.isBuffer(value)) return value.toString("utf8");
    if (value instanceof ArrayBuffer) return Buffer.from(value).toString("utf8");
    if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
    return null;
  }

  _closeReasonToText(reason) {
    if (reason === null || reason === undefined) return "";
    return this._bytesToText(reason) ?? String(reason);
  }

  _safeEmit(eventName, payload) {
    let listeners;
    try {
      listeners = this.rawListeners(eventName);
    } catch {
      return;
    }
    for (const listener of listeners) {
      try {
        listener.call(this, payload);
      } catch {
        // Listener exceptions are isolated so they never escape the carrier.
      }
    }
  }

  _emitError(error) {
    if (this.listenerCount("error") === 0) return;
    this._safeEmit("error", error);
  }
}
