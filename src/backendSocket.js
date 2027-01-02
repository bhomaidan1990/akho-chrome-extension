export const DEFAULT_BACKEND_ENDPOINT =
  "ws://127.0.0.1:8090/api/browser-extension";
export const BACKEND_SOCKET_STORAGE_KEY = "backendSocketPairing";

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 500;

export function validateBackendEndpoint(value) {
  let url;
  try {
    url = new URL(String(value ?? ""));
  } catch {
    throw new Error("Backend endpoint must be a valid ws or wss URL");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("Backend endpoint must use ws or wss");
  }
  if (url.username || url.password) {
    throw new Error("Backend endpoint must not contain credentials");
  }
  const loopback =
    url.hostname === "127.0.0.1" ||
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  if (!loopback && url.protocol !== "wss:") {
    throw new Error("Non-loopback backend endpoint must use wss");
  }
  url.hash = "";
  return url.toString();
}

export function backoffDelay(attempt) {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
}

export function createBackendSocket(options = {}) {
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  const storage = options.storage;
  const onMessage = options.onMessage ?? (() => undefined);
  const onState = options.onState ?? (() => undefined);
  const schedule = options.setTimeoutImpl ?? setTimeout;
  const cancel = options.clearTimeoutImpl ?? clearTimeout;
  let socket;
  let endpoint;
  let persisted;
  let attempt = 0;
  let timer;
  let userClosed = true;
  let generation = 0;

  async function loadPersisted() {
    if (!storage) return undefined;
    const stored = await storage.get(BACKEND_SOCKET_STORAGE_KEY);
    persisted = stored?.[BACKEND_SOCKET_STORAGE_KEY];
    return persisted;
  }

  async function savePersisted(next) {
    persisted = next;
    if (!storage) return;
    if (next) await storage.set({ [BACKEND_SOCKET_STORAGE_KEY]: next });
    else await storage.remove(BACKEND_SOCKET_STORAGE_KEY);
  }

  function state() {
    return {
      connected: socket?.readyState === 1,
      endpoint,
      paired: Boolean(persisted?.pairingId),
      pairingId: persisted?.pairingId,
      installationId: persisted?.installationId,
    };
  }

  function emitState() {
    onState(state());
  }

  async function failClosed(reason) {
    userClosed = true;
    generation += 1;
    if (timer) cancel(timer);
    timer = undefined;
    const current = socket;
    socket = undefined;
    await savePersisted(undefined);
    try {
      current?.close();
    } catch {
      /* already closed */
    }
    emitState();
    return reason;
  }

  async function inspect(message) {
    if (message?.type === "pair:complete") {
      if (!message.pairingId) return failClosed("stale-pairing");
      await savePersisted({
        endpoint,
        pairingId: message.pairingId,
        installationId: message.installationId ?? persisted?.installationId,
        pairedAt: Date.now(),
      });
      return undefined;
    }
    if (
      (message?.type === "pair:revoked" || message?.type === "pair:denied") &&
      persisted?.pairingId &&
      message.pairingId &&
      message.pairingId !== persisted.pairingId
    ) {
      return failClosed("stale-pairing");
    }
    if (
      message?.type === "bridge:connected" &&
      persisted?.installationId &&
      message.installationId &&
      message.installationId !== persisted.installationId
    ) {
      return failClosed("stale-pairing");
    }
    return undefined;
  }

  function open(gen) {
    socket = new WebSocketImpl(endpoint);
    socket.addEventListener("open", () => {
      if (gen !== generation || userClosed) return;
      attempt = 0;
      emitState();
      send({ type: "bridge:discover" });
    });
    socket.addEventListener("message", (event) => {
      if (gen !== generation) return;
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        void failClosed("invalid-message");
        return;
      }
      void inspect(message).then((rejected) => {
        if (!rejected) onMessage(message);
        emitState();
      });
    });
    socket.addEventListener("close", () => {
      if (gen !== generation) return;
      socket = undefined;
      emitState();
      if (userClosed) return;
      const delay = backoffDelay(attempt);
      attempt += 1;
      timer = schedule(() => {
        timer = undefined;
        if (!userClosed && gen === generation) open(gen);
      }, delay);
    });
    socket.addEventListener("error", () => {
      try {
        socket?.close();
      } catch {
        /* close handler reconnects */
      }
    });
  }

  async function connect(nextEndpoint, connectOptions = {}) {
    if (!WebSocketImpl) throw new Error("WebSocket is not available");
    if (connectOptions.explicit !== true) {
      throw new Error("Backend connection requires explicit user action");
    }
    endpoint = validateBackendEndpoint(nextEndpoint);
    await loadPersisted();
    if (persisted?.endpoint && persisted.endpoint !== endpoint) {
      await savePersisted(undefined);
    }
    userClosed = false;
    generation += 1;
    if (timer) cancel(timer);
    timer = undefined;
    attempt = 0;
    try {
      socket?.close();
    } catch {
      /* replaced below */
    }
    open(generation);
    emitState();
    return state();
  }

  function send(message) {
    if (socket?.readyState !== 1) {
      throw new Error("Backend WebSocket is not connected");
    }
    socket.send(JSON.stringify(message));
  }

  function disconnect() {
    userClosed = true;
    generation += 1;
    if (timer) cancel(timer);
    timer = undefined;
    const current = socket;
    socket = undefined;
    try {
      current?.close();
    } catch {
      /* already closed */
    }
    emitState();
    return state();
  }

  return { connect, disconnect, send, state, loadPersisted };
}
