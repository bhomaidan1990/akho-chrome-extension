import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const EXT_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsFrame(text) {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length])
    : Buffer.concat([Buffer.from([0x81, 126]), Buffer.from([(data.length >> 8) & 255, data.length & 255])]);
  return Buffer.concat([head, data]);
}
function parseFrames(buf, onText) {
  let off = 0;
  while (buf.length - off >= 2) {
    const len0 = buf[off + 1] & 0x7f;
    let len = len0, hdr = 2;
    if (len0 === 126) { if (buf.length - off < 4) break; len = buf.readUInt16BE(off + 2); hdr = 4; }
    if (buf.length - off < hdr + 4 + len) break;
    const mask = buf.subarray(off + hdr, off + hdr + 4);
    const payload = Buffer.from(buf.subarray(off + hdr + 4, off + hdr + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    if ((buf[off] & 0x0f) === 1) onText(payload.toString());
    off += hdr + 4 + len;
  }
  return buf.subarray(off);
}

test("headless Chrome extension pairs with backend WebSocket endpoint", { skip: !process.env.CHROME_BIN, timeout: 60000 }, async (t) => {
  const received = [];
  const backendSockets = [];
  const server = createServer((req, res) => { res.writeHead(404).end(); });
  server.on("upgrade", (req, socket) => {
    backendSockets.push(socket);
    assert.equal(req.url, "/api/browser-extension");
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = parseFrames(Buffer.concat([buf, chunk]), (text) => {
        const msg = JSON.parse(text);
        received.push(msg);
        if (msg.type === "bridge:discover") {
          const pairingId = msg.pairingId === "pair-headless" ? "pair-headless-2" : "pair-headless";
          socket.write(wsFrame(JSON.stringify({ type: "pair:complete", pairingId, installationId: "install-headless" })));
          socket.write(wsFrame(JSON.stringify({ type: "bridge:connected", installationId: "install-headless" })));
        }
      });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `ws://127.0.0.1:${server.address().port}/api/browser-extension`;
  const profile = await mkdtemp(path.join(os.tmpdir(), "akho-chrome-"));
  const chrome = spawn(process.env.CHROME_BIN, [
    "--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--enable-unsafe-extension-debugging", "--disable-features=BlockInsecurePrivateNetworkRequests,LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights", "--allow-insecure-localhost", "--no-proxy-server", "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => { chrome.kill("SIGKILL"); await new Promise((r) => chrome.once("exit", r)); server.close(); await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const wsUrl = await new Promise((resolve, reject) => {
    let out = "";
    chrome.stderr.on("data", (d) => { out += d; const m = out.match(/DevTools listening on (ws:\S+)/); if (m) resolve(m[1]); });
    chrome.on("exit", () => reject(new Error("chrome exited: " + out)));
    setTimeout(() => reject(new Error("no DevTools: " + out)), 20000);
  });
  const port = new URL(wsUrl).port;
  const browser = new WebSocket(wsUrl);
  await new Promise((r) => browser.addEventListener("open", r, { once: true }));
  const loaded = await new Promise((resolve) => {
    browser.addEventListener("message", (e) => resolve(JSON.parse(e.data)), { once: true });
    browser.send(JSON.stringify({ id: 1, method: "Extensions.loadUnpacked", params: { path: DIST } }));
  });
  assert.equal(loaded.result?.id, EXT_ID, JSON.stringify(loaded));
  browser.close();
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?chrome-extension://${EXT_ID}/src/popup.html`, { method: "PUT" })).json();
  const cdp = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => cdp.addEventListener("open", r, { once: true }));
  let id = 0; const pending = new Map();
  cdp.addEventListener("message", (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id); });
  const call = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); cdp.send(JSON.stringify({ id: i, method, params })); });
  await call("Runtime.enable");
  const evaluate = async (expression) => {
    const res = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.result?.exceptionDetails) throw new Error(JSON.stringify(res.result.exceptionDetails));
    return res.result?.result?.value;
  };
  let state;
  for (let i = 0; i < 50; i++) {
    state = await evaluate(`chrome.runtime.sendMessage({type:"ui:connect-backend",endpoint:${JSON.stringify(endpoint)}}).then(r=>JSON.stringify(r)).catch(e=>String(e))`).catch(() => undefined);
    if (state && !String(state).includes("Error")) break;
    await sleep(200);
  }
  for (let i = 0; i < 150 && !received.some((m) => m.type === "bridge:discover"); i++) await sleep(200);
  assert.ok(received.some((m) => m.type === "bridge:discover"), "bridge:discover received, state=" + state + " received=" + JSON.stringify(received));
  await sleep(500);
  const stored = await evaluate(`chrome.storage.local.get("backendSocketPairing").then(r=>JSON.stringify(r))`);
  assert.match(stored, /pair-headless/);
  backendSockets[0].destroy();
  for (let i = 0; i < 100 && !received.some((m) => m.pairingId === "pair-headless"); i++) await sleep(200);
  assert.ok(received.some((m) => m.type === "bridge:discover" && m.pairingId === "pair-headless" && m.installationId === "install-headless"), "reconnect presents persisted pairing, received=" + JSON.stringify(received));
  let repaired = "";
  for (let i = 0; i < 50 && !repaired.includes("pair-headless-2"); i++) {
    repaired = await evaluate(`chrome.storage.local.get("backendSocketPairing").then(r=>JSON.stringify(r))`);
    await sleep(200);
  }
  assert.match(repaired, /pair-headless-2/);
  cdp.close();
});
