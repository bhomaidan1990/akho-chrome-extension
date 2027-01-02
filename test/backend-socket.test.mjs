import assert from "node:assert/strict";
import test from "node:test";

import {
  backoffDelay,
  createBackendSocket,
  validateBackendEndpoint,
} from "../src/backendSocket.js";

class FakeSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    this.listeners.set(type, fn);
  }
  emit(type, event = {}) {
    this.listeners.get(type)?.(event);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  receive(message) {
    this.emit("message", { data: JSON.stringify(message) });
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1006, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
}

function harness() {
  FakeSocket.instances = [];
  const store = {};
  const timers = [];
  const messages = [];
  const client = createBackendSocket({
    WebSocketImpl: FakeSocket,
    storage: {
      get: async (key) => ({ [key]: store[key] }),
      set: async (value) => Object.assign(store, value),
      remove: async (key) => delete store[key],
    },
    onMessage: (message) => messages.push(message),
    setTimeoutImpl: (fn, delay) => {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeoutImpl: () => undefined,
  });
  return { client, store, timers, messages };
}

test("endpoint validation is generic and fail closed", () => {
  assert.equal(
    validateBackendEndpoint("ws://127.0.0.1:8090/api/browser-extension"),
    "ws://127.0.0.1:8090/api/browser-extension",
  );
  assert.throws(() => validateBackendEndpoint("http://127.0.0.1:8090"));
  assert.throws(() => validateBackendEndpoint("ws://example.com/socket"));
  assert.throws(() =>
    validateBackendEndpoint("wss://user:pass@example.com/socket"),
  );
});

test("pair requires explicit action, persists pairing, disconnect stops reconnect", async () => {
  const { client, store, timers } = harness();
  await assert.rejects(
    client.connect("ws://127.0.0.1:8090/api/browser-extension"),
    /explicit user action/,
  );
  await client.connect("ws://127.0.0.1:8090/api/browser-extension", {
    explicit: true,
  });
  const socket = FakeSocket.instances[0];
  socket.open();
  assert.deepEqual(socket.sent, [{ type: "bridge:discover" }]);
  socket.receive({
    type: "pair:complete",
    pairingId: "pair-1",
    installationId: "install-1",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.backendSocketPairing.pairingId, "pair-1");
  assert.equal(client.state().paired, true);
  client.disconnect();
  assert.equal(timers.length, 0);
});

test("reconnect uses capped exponential backoff", async () => {
  const { client, timers } = harness();
  await client.connect("ws://localhost:8090/api/browser-extension", {
    explicit: true,
  });
  FakeSocket.instances[0].open();
  FakeSocket.instances[0].close();
  assert.equal(timers[0].delay, 500);
  timers[0].fn();
  assert.equal(FakeSocket.instances.length, 2);
  FakeSocket.instances[1].close();
  assert.equal(timers[1].delay, 1000);
  assert.equal(backoffDelay(20), 30000);
  client.disconnect();
});

test("stale pairing is rejected and cleared fail closed", async () => {
  const { client, store, messages } = harness();
  await client.connect("ws://127.0.0.1:8090/api/browser-extension", {
    explicit: true,
  });
  const socket = FakeSocket.instances[0];
  socket.open();
  socket.receive({
    type: "pair:complete",
    pairingId: "pair-1",
    installationId: "install-1",
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.receive({ type: "pair:revoked", pairingId: "pair-old" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.backendSocketPairing, undefined);
  assert.equal(client.state().paired, false);
  assert.equal(socket.readyState, 3);
  assert.equal(messages.some((m) => m.type === "pair:revoked"), false);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function pairedClient() {
  const h = harness();
  await h.client.connect("ws://127.0.0.1:8090/api/browser-extension", { explicit: true });
  const socket = FakeSocket.instances[0];
  socket.open();
  socket.receive({ type: "pair:complete", pairingId: "pair-1", installationId: "install-1" });
  await tick();
  return { ...h, socket };
}

test("matching revoked pairing is invalidated, forwarded, and not reconnected", async () => {
  const { client, store, timers, messages, socket } = await pairedClient();
  socket.receive({ type: "pair:revoked", pairingId: "pair-1", installationId: "install-1" });
  await tick();
  assert.equal(store.backendSocketPairing, undefined);
  assert.equal(client.state().paired, false);
  assert.match(client.state().lastError, /revoked/);
  assert.equal(messages.some((m) => m.type === "pair:revoked"), true);
  assert.equal(timers.length, 0);
});

test("backend restart reconnect presents pairing and accepts same-installation re-pair", async () => {
  const { client, store, timers, socket } = await pairedClient();
  socket.close(1006, "backend restarting");
  assert.equal(timers[0].delay, 500);
  assert.match(client.state().lastError, /reconnecting in 500 ms/);
  assert.equal(client.state().reconnecting, true);
  timers[0].fn();
  const next = FakeSocket.instances[1];
  next.open();
  assert.deepEqual(next.sent, [{
    type: "bridge:discover", pairingId: "pair-1", installationId: "install-1",
  }]);
  next.receive({ type: "pair:complete", pairingId: "pair-2", installationId: "install-1" });
  await tick();
  assert.equal(store.backendSocketPairing.pairingId, "pair-2");
  assert.equal(client.state().lastError, undefined);
  next.close(1006);
  assert.equal(timers[1].delay, 500);
  client.disconnect();
});

test("stale pairing close code clears pairing without reconnect", async () => {
  const { client, store, timers, socket } = await pairedClient();
  socket.close(1008, "stale-pairing");
  await tick();
  assert.equal(store.backendSocketPairing, undefined);
  assert.match(client.state().lastError, /close 1008: stale-pairing/);
  assert.equal(timers.length, 0);
});

test("flapping backend keeps increasing backoff until a valid message", async () => {
  const { client, timers } = harness();
  await client.connect("ws://127.0.0.1:8090/api/browser-extension", { explicit: true });
  FakeSocket.instances[0].open();
  FakeSocket.instances[0].close(1006);
  timers[0].fn();
  FakeSocket.instances[1].open();
  FakeSocket.instances[1].close(1006);
  assert.deepEqual(timers.map((t) => t.delay), [500, 1000]);
  assert.equal(client.state().reconnectAttempt, 2);
  client.disconnect();
});

test("pair complete from a different installation is rejected fail closed", async () => {
  const { client, store, socket } = await pairedClient();
  socket.receive({ type: "pair:complete", pairingId: "pair-x", installationId: "install-2" });
  await tick();
  assert.equal(store.backendSocketPairing, undefined);
  assert.match(client.state().lastError, /different installation/);
});
