// Tests for the CometD/Bayeux websocket client (server/kahoot/cometd.js).
// Uses a local `ws` server speaking minimal Bayeux; never touches the real network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { CometD } from "../server/kahoot/cometd.js";

const CLIENT_ID = "client-abc-123";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  assert.ok(predicate(), "condition was not met before the wait deadline");
}

/**
 * Minimal Bayeux server: handshake -> clientId, subscribe ack, a limited number
 * of connect replies (further connects are held open like a real long-poll),
 * publish ack + echo of the service message.
 */
async function startMockBayeux({
  clientId = CLIENT_ID,
  silentChannels = [],
  rejectedChannels = [],
  holdHandshake = false,
  ackPublish = true,
  echoPublish = true,
  connectReplies = 1,
  rejectConnect = null,
} = {}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const { port } = wss.address();
  const silent = new Set(silentChannels);
  const rejected = new Set(rejectedChannels);
  const state = { frames: [], connections: 0, connects: 0, headers: null, allArrayFramed: true };

  wss.on("connection", (socket, request) => {
    state.connections += 1;
    state.headers = request.headers;
    let repliesSent = 0;
    const send = (frame) => {
      if (socket.readyState === 1) socket.send(JSON.stringify([frame]));
    };
    socket.on("error", () => {});
    socket.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (!Array.isArray(parsed)) state.allArrayFramed = false;
      for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
        state.frames.push(frame);
        const channel = frame.channel;
        if (channel === "/meta/handshake") {
          if (holdHandshake) continue;
          send({
            id: frame.id, channel, successful: true, version: "1.0", minimumVersion: "0.9",
            supportedConnectionTypes: ["websocket"], clientId, advice: { timeout: 60000, interval: 0 },
          });
        } else if (channel === "/meta/subscribe") {
          if (silent.has(frame.subscription)) continue;
          if (rejected.has(frame.subscription)) {
            send({ id: frame.id, channel, subscription: frame.subscription, successful: false, error: "403::subscription not allowed", clientId });
            continue;
          }
          send({ id: frame.id, channel, subscription: frame.subscription, successful: true, clientId });
        } else if (channel === "/meta/connect") {
          state.connects += 1;
          if (rejectConnect) {
            send({ id: frame.id, channel, successful: false, error: rejectConnect, clientId });
            continue;
          }
          if (repliesSent >= connectReplies) continue;
          repliesSent += 1;
          send({ id: frame.id, channel, successful: true, clientId, advice: { timeout: 60000, interval: 0 } });
        } else if (typeof channel === "string" && channel.startsWith("/service/")) {
          if (ackPublish) send({ id: frame.id, channel, successful: true });
          if (echoPublish) send({ channel, data: frame.data });
        }
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    state,
    received(channel) {
      return state.frames.filter((frame) => frame.channel === channel);
    },
    push(channel, data) {
      for (const socket of wss.clients) if (socket.readyState === 1) socket.send(JSON.stringify([{ channel, data }]));
    },
    pushRaw(text) {
      for (const socket of wss.clients) if (socket.readyState === 1) socket.send(text);
    },
    dropClients() {
      for (const socket of wss.clients) socket.terminate();
    },
    async close() {
      for (const socket of wss.clients) socket.terminate();
      await new Promise((resolve) => wss.close(() => resolve()));
    },
  };
}

test("connect() performs the Bayeux handshake and returns the clientId", async (t) => {
  const mock = await startMockBayeux();
  const client = new CometD(mock.url, { timeoutMs: 1000 });
  t.after(async () => { client.close(); await mock.close(); });

  const opened = [];
  client.on("open", (info) => opened.push(info));

  const result = await client.connect();
  assert.deepEqual(result, { clientId: CLIENT_ID });
  assert.equal(client.clientId, CLIENT_ID);
  assert.equal(client.connected, true);
  assert.deepEqual(opened, [{ clientId: CLIENT_ID }]);
  assert.equal(mock.state.allArrayFramed, true);

  // A second connect() while connected reuses the session instead of re-handshaking.
  assert.deepEqual(await client.connect(), { clientId: CLIENT_ID });

  const handshakes = mock.received("/meta/handshake");
  assert.equal(handshakes.length, 1);
  assert.equal(handshakes[0].id, "1");
  assert.equal(handshakes[0].version, "1.0");
  assert.equal(handshakes[0].minimumVersion, "0.9");
  assert.deepEqual(handshakes[0].supportedConnectionTypes, ["websocket"]);
  assert.deepEqual(handshakes[0].advice, { timeout: 60000, interval: 0 });
});

test("subscribe() sends /meta/subscribe and starts the /meta/connect loop", async (t) => {
  const mock = await startMockBayeux({ connectReplies: 1 });
  const client = new CometD(mock.url, { timeoutMs: 1000 });
  t.after(async () => { client.close(); await mock.close(); });

  await client.connect();
  await client.subscribe("/service/controller");
  await client.subscribe("/service/player");
  assert.equal(client.connected, true);

  await waitFor(() => mock.state.connects >= 2);

  const subscribes = mock.received("/meta/subscribe");
  assert.deepEqual(subscribes.map((frame) => frame.subscription), ["/service/controller", "/service/player"]);
  for (const frame of subscribes) {
    assert.equal(frame.clientId, CLIENT_ID);
    assert.equal(typeof frame.id, "string");
  }

  const connects = mock.received("/meta/connect");
  assert.ok(connects.length >= 2, "connect loop should re-send after each /meta/connect reply");
  for (const frame of connects) {
    assert.equal(frame.clientId, CLIENT_ID);
    assert.equal(frame.connectionType, "websocket");
  }

  const ids = mock.state.frames.map((frame) => Number(frame.id));
  for (let index = 1; index < ids.length; index += 1) {
    assert.ok(ids[index] > ids[index - 1], `ids should strictly increase: ${ids.join(",")}`);
  }
});

test("publish() sends the frame, resolves on the ack, and dispatches service messages", async (t) => {
  const mock = await startMockBayeux();
  const client = new CometD(mock.url, { timeoutMs: 1000 });
  t.after(async () => { client.close(); await mock.close(); });

  const messages = [];
  client.on("message", (message) => messages.push(message));

  await client.connect();
  await client.subscribe("/service/controller");

  const packet = { id: 16, type: "message", gameid: 1234567, host: "kahoot.it", content: "{\"usingNamerator\":false}" };
  await client.publish("/service/controller", packet);

  const published = mock.received("/service/controller");
  assert.equal(published.length, 1);
  assert.equal(published[0].clientId, CLIENT_ID);
  assert.equal(typeof published[0].id, "string");
  assert.deepEqual(published[0].data, packet);

  await waitFor(() => messages.length >= 1);
  assert.deepEqual(messages[0], { channel: "/service/controller", data: packet });

  mock.push("/service/player", { type: "question_start", content: "{\"gameBlockIndex\":2}" });
  await waitFor(() => messages.length >= 2);
  assert.deepEqual(messages[1], {
    channel: "/service/player",
    data: { type: "question_start", content: "{\"gameBlockIndex\":2}" },
  });
  assert.ok(messages.every((message) => !message.channel.startsWith("/meta/")));
});

test("publish() resolves via the fallback timer when the server never acknowledges", async (t) => {
  const mock = await startMockBayeux({ ackPublish: false, echoPublish: false });
  const client = new CometD(mock.url, { timeoutMs: 5000, publishFallbackMs: 150 });
  t.after(async () => { client.close(); await mock.close(); });

  const messages = [];
  client.on("message", (message) => messages.push(message));

  await client.connect();
  await client.subscribe("/service/controller");

  const startedAt = Date.now();
  const outcome = await client.publish("/service/player", { type: "login" });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(outcome, undefined);
  assert.ok(elapsedMs >= 120, `publish should wait for the fallback, elapsed ${elapsedMs}ms`);
  assert.ok(elapsedMs < 1500, `publish fallback should be short, elapsed ${elapsedMs}ms`);

  const publishFrame = mock.received("/service/player")[0];
  assert.ok(publishFrame, "publish frame should have been sent");

  // A late ack for the already-settled publish id must not surface as a message.
  mock.pushRaw(JSON.stringify([{ id: publishFrame.id, channel: "/service/player", successful: true }]));
  await delay(30);
  assert.equal(messages.length, 0);
});

test("malformed frames and throwing message listeners never break the connection", async (t) => {
  const mock = await startMockBayeux();
  const client = new CometD(mock.url, { timeoutMs: 1000 });
  t.after(async () => { client.close(); await mock.close(); });

  const delivered = [];
  client.on("message", (message) => {
    if (message.channel === "/service/player") throw new Error("listener exploded");
    delivered.push(message);
  });
  client.on("message", (message) => delivered.push(message));

  await client.connect();
  await client.subscribe("/service/controller");

  mock.pushRaw("not json at all {{{");
  mock.pushRaw(JSON.stringify([null, 7, "text", { data: { orphan: true } }, [1, 2, 3]]));
  mock.push("/service/player", { type: "boom" });
  mock.push("/service/controller", { type: "still-alive" });

  await waitFor(() => delivered.some((message) => message.data?.type === "still-alive"));

  // The first listener threw for /service/player; the second still got it and the socket stayed live.
  assert.equal(delivered.filter((message) => message.channel === "/service/player").length, 1);
  assert.deepEqual(delivered.find((message) => message.data?.type === "still-alive"), {
    channel: "/service/controller",
    data: { type: "still-alive" },
  });

  await client.publish("/service/controller", { type: "after-malformed" });
  assert.equal(mock.received("/service/controller").length, 1);
  assert.equal(client.connected, true);
});

test("close() is idempotent, emits close once, and rejects pending requests", async (t) => {
  const mock = await startMockBayeux({ silentChannels: ["/service/silent"] });
  const client = new CometD(mock.url, { timeoutMs: 5000 });
  t.after(async () => { client.close(); await mock.close(); });

  const closes = [];
  client.on("close", (info) => closes.push(info));

  await client.connect();
  const pendingSubscribe = client.subscribe("/service/silent");
  await waitFor(() => mock.received("/meta/subscribe").some((frame) => frame.subscription === "/service/silent"));

  client.close();

  await assert.rejects(pendingSubscribe, (error) => error.code === "CLOSED");
  assert.equal(client.connected, false);
  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 1000);
  assert.equal(typeof closes[0].reason, "string");

  client.close();
  await delay(20);
  assert.equal(closes.length, 1);

  await assert.rejects(client.connect(), (error) => error.code === "CLOSED");
  await assert.rejects(client.subscribe("/service/controller"), (error) => error.code === "NOT_CONNECTED");
  await assert.rejects(client.publish("/service/controller", { type: "x" }), (error) => error.code === "NOT_CONNECTED");
});

test("a server-side socket drop rejects pending requests and emits close", async (t) => {
  const mock = await startMockBayeux({ silentChannels: ["/service/silent"] });
  const client = new CometD(mock.url, { timeoutMs: 5000 });
  t.after(async () => { client.close(); await mock.close(); });

  const closes = [];
  client.on("close", (info) => closes.push(info));

  await client.connect();
  await client.subscribe("/service/controller");
  const pendingSubscribe = client.subscribe("/service/silent");
  await waitFor(() => mock.received("/meta/subscribe").some((frame) => frame.subscription === "/service/silent"));

  mock.dropClients();

  await assert.rejects(pendingSubscribe, (error) => error.code === "CLOSED");
  await waitFor(() => closes.length === 1);
  assert.equal(closes[0].code, 1006);
  assert.equal(client.connected, false);
});

test("request timeout rejects subscribe and emits error while the connection stays up", async (t) => {
  const mock = await startMockBayeux({ silentChannels: ["/service/silent"] });
  const client = new CometD(mock.url, { timeoutMs: 150 });
  t.after(async () => { client.close(); await mock.close(); });

  const errors = [];
  client.on("error", (error) => errors.push(error));

  await client.connect();
  await assert.rejects(client.subscribe("/service/silent"), (error) => error.code === "TIMEOUT");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "TIMEOUT");
  assert.equal(client.connected, true);

  // The socket is still usable after a timed-out request.
  await client.subscribe("/service/controller");
  assert.equal(mock.received("/meta/subscribe").length, 2);
});

test("connect() rejects on handshake timeout and tears the socket down", async (t) => {
  const mock = await startMockBayeux({ holdHandshake: true });
  const client = new CometD(mock.url, { timeoutMs: 120 });
  t.after(async () => { client.close(); await mock.close(); });

  const errors = [];
  const closes = [];
  const opens = [];
  client.on("error", (error) => errors.push(error));
  client.on("close", (info) => closes.push(info));
  client.on("open", (info) => opens.push(info));

  await assert.rejects(client.connect(), (error) => error.code === "TIMEOUT");
  assert.equal(opens.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "TIMEOUT");
  assert.equal(closes.length, 1);
  assert.equal(client.connected, false);
});

test("negative Bayeux acks reject subscribe and do not start the connect loop", async (t) => {
  const mock = await startMockBayeux({ rejectedChannels: ["/service/forbidden"] });
  const client = new CometD(mock.url, { timeoutMs: 1000 });
  t.after(async () => { client.close(); await mock.close(); });

  await client.connect();
  await assert.rejects(client.subscribe("/service/forbidden"), (error) => error.code === "SUBSCRIBE_FAILED");
  await delay(40);
  assert.equal(mock.received("/meta/connect").length, 0);
  assert.equal(client.connected, true);
});

test("wsOptions headers reach the upgrade request and the injected clock tracks activity", async (t) => {
  const mock = await startMockBayeux();
  let clock = 5000;
  const client = new CometD(mock.url, {
    timeoutMs: 1000,
    now: () => clock,
    wsOptions: { headers: { Origin: "https://kahoot.it", "User-Agent": "SPECTRE-test/1.0" } },
  });
  t.after(async () => { client.close(); await mock.close(); });

  assert.equal(client.lastActivityAt, 5000);
  clock = 7500;
  await client.connect();

  assert.equal(mock.state.headers.origin, "https://kahoot.it");
  assert.equal(mock.state.headers["user-agent"], "SPECTRE-test/1.0");
  assert.equal(client.lastActivityAt, 7500);
});

test("a rejected /meta/connect closes the transport so the owner can re-handshake", async (t) => {
  const mock = await startMockBayeux({ rejectConnect: "402::session_unknown" });
  const client = new CometD(mock.url, { timeoutMs: 1000 });
  t.after(async () => { client.close(); await mock.close(); });

  const errors = [];
  const closes = [];
  client.on("error", (error) => errors.push(error));
  client.on("close", (info) => closes.push(info));

  await client.connect();
  await client.subscribe("/service/controller");
  await waitFor(() => closes.length === 1);
  assert.equal(client.connected, false);
  assert.ok(errors.some((error) => error.code === "CONNECT_FAILED"), "rejection surfaces as CONNECT_FAILED");
  assert.equal(closes[0].code, 4402);
});
