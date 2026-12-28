import assert from "node:assert/strict";
import test from "node:test";

import {
  BACKEND_PAIRING_KEY,
  BackendPairingClient,
  backendWsUrl,
  normalizeBackendUrl,
  parsePairingInput,
  wsAuthProtocol,
} from "../src/backendClient.js";

function memoryStorage() {
  const values = new Map();
  return {
    values,
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      values.set(key, value);
    },
    async remove(key) {
      values.delete(key);
    },
  };
}

class FakeSocket {
  static instances = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    FakeSocket.instances.push(this);
    queueMicrotask(() => {
      this.onmessage?.({
        data: JSON.stringify({
          messageType: "akho/hello",
          messageId: "hello",
          data: {
            workspace: { id: "ws1", name: "demo", path: "/ws/demo" },
            schemaVersion: 1,
          },
          schemaVersion: 1,
        }),
      });
    });
  }
  send(text) {
    this.sent.push(text);
  }
  close() {
    this.onclose?.();
  }
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("pairing input accepts a raw token, a pairing link, and JSON", () => {
  assert.deepEqual(parsePairingInput(" abcd 1234 ", "http://127.0.0.1:8080/"), {
    backendUrl: "http://127.0.0.1:8080",
    code: "abcd1234",
    workspaceId: undefined,
  });
  assert.deepEqual(
    parsePairingInput(
      "akho-pair://pair?backend=https%3A%2F%2Fakho.example&code=xyz&workspace=ws1",
    ),
    { backendUrl: "https://akho.example", code: "xyz", workspaceId: "ws1" },
  );
  assert.deepEqual(
    parsePairingInput(
      JSON.stringify({ backendUrl: "https://akho.example/", pairingCode: "p1" }),
    ),
    { backendUrl: "https://akho.example", code: "p1", workspaceId: undefined },
  );
});

test("backend URL rejects credentials and plain http off loopback", () => {
  assert.equal(normalizeBackendUrl("http://localhost:8080/"), "http://localhost:8080");
  assert.throws(() => normalizeBackendUrl("http://192.168.1.5:8080"), /loopback/);
  assert.throws(
    () => normalizeBackendUrl("https://user:pass@akho.example"),
    /credentials/,
  );
  assert.throws(() => parsePairingInput("", "https://akho.example"), /required/);
});

test("websocket URL and subprotocol auth carry no token in the URL", () => {
  assert.equal(
    backendWsUrl("https://akho.example/base", "ws 1"),
    "wss://akho.example/base/ws?workspace=ws+1",
  );
  const protocol = wsAuthProtocol("tok/en+=");
  assert.match(protocol, /^akho\.bearer\.[A-Za-z0-9_-]+$/);
  assert.equal(
    Buffer.from(protocol.slice("akho.bearer.".length), "base64url").toString(),
    "tok/en+=",
  );
});

test("pair validates the token over HTTP, stores it, and completes hello", async () => {
  FakeSocket.instances = [];
  const storage = memoryStorage();
  const calls = [];
  const client = new BackendPairingClient({
    storage,
    WebSocketImpl: FakeSocket,
    fetchImpl: async (url, options = {}) => {
      calls.push([url, options]);
      if (url.endsWith("/api/pairing/exchange")) return jsonResponse(404, {});
      assert.equal(options.headers.Authorization, "Bearer secret-token");
      return jsonResponse(200, { workspaces: [{ id: "ws1", name: "demo" }] });
    },
  });
  const status = await client.pair("secret-token", "http://127.0.0.1:8080");
  assert.equal(status.paired, true);
  assert.equal(status.connected, true);
  assert.equal(status.workspaceId, "ws1");
  assert.equal("token" in status, false);
  assert.equal(storage.values.get(BACKEND_PAIRING_KEY).token, "secret-token");
  assert.equal(FakeSocket.instances[0].url, "ws://127.0.0.1:8080/ws?workspace=ws1");
  assert.equal(FakeSocket.instances[0].protocols[0], "akho.v1");
  assert.match(FakeSocket.instances[0].protocols[1], /^akho\.bearer\./);
  assert.equal(calls.length, 2);
  const messageId = client.send("browser/request", { action: "listTabs" });
  const sent = JSON.parse(FakeSocket.instances[0].sent[0]);
  assert.equal(sent.messageId, messageId);
  assert.equal(sent.schemaVersion, 1);
  assert.equal(sent.workspaceId, "ws1");
});

test("pairing code exchange stores the issued token, not the code", async () => {
  FakeSocket.instances = [];
  const storage = memoryStorage();
  const client = new BackendPairingClient({
    storage,
    WebSocketImpl: FakeSocket,
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith("/api/pairing/exchange")) {
        assert.deepEqual(JSON.parse(options.body), {
          code: "123456",
          client: "akho-chrome-extension",
        });
        return jsonResponse(200, { token: "issued-token", workspaceId: "ws1" });
      }
      assert.equal(options.headers.Authorization, "Bearer issued-token");
      return jsonResponse(200, { workspaces: [{ id: "ws1", name: "demo" }] });
    },
  });
  await client.pair("123 456", "https://akho.example");
  assert.equal(storage.values.get(BACKEND_PAIRING_KEY).token, "issued-token");
});

test("rejected pairing stores nothing", async () => {
  const storage = memoryStorage();
  const client = new BackendPairingClient({
    storage,
    WebSocketImpl: FakeSocket,
    fetchImpl: async (url) =>
      url.endsWith("/api/pairing/exchange")
        ? jsonResponse(404, {})
        : jsonResponse(401, { error: "unauthorized" }),
  });
  await assert.rejects(
    client.pair("wrong", "http://127.0.0.1:8080"),
    /rejected/,
  );
  assert.equal(storage.values.size, 0);
  assert.equal(client.status().paired, false);
});

test("restore reconnects and unpair clears the stored token", async () => {
  FakeSocket.instances = [];
  const storage = memoryStorage();
  storage.values.set(BACKEND_PAIRING_KEY, {
    backendUrl: "http://127.0.0.1:8080",
    token: "secret-token",
    workspaceId: "ws1",
    pairedAt: 1,
  });
  const client = new BackendPairingClient({
    storage,
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse(500, {}),
  });
  assert.equal((await client.restore()).connected, true);
  const status = await client.unpair();
  assert.equal(status.paired, false);
  assert.equal(status.connected, false);
  assert.equal(storage.values.size, 0);
});

test("a dropped established socket schedules one reconnect", async () => {
  FakeSocket.instances = [];
  const timers = [];
  const storage = memoryStorage();
  storage.values.set(BACKEND_PAIRING_KEY, {
    backendUrl: "http://127.0.0.1:8080",
    token: "secret-token",
    workspaceId: "ws1",
  });
  const client = new BackendPairingClient({
    storage,
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => jsonResponse(500, {}),
    setTimeoutImpl: (fn, ms) => {
      timers.push([fn, ms]);
      return timers.length;
    },
    clearTimeoutImpl: () => undefined,
  });
  await client.restore();
  FakeSocket.instances[0].close();
  assert.equal(client.status().connected, false);
  const reconnect = timers.filter(([, ms]) => ms === 1000);
  assert.equal(reconnect.length, 1);
  reconnect[0][0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(client.status().connected, true);
});
