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
  let lastError;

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
      lastError,
      reconnectAttempt: attempt,
      reconnecting: Boolean(timer),
    };
  }

  function emitState() {
    onState(state());
  }

  async function failClosed(reason, message) {
    lastError = message ?? `Backend pairing rejected (${reason}), pair again explicitly`;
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
      if (typeof message.pairingId !== "string" || !message.pairingId) {
        await failClosed("stale-pairing");
        return false;
      }
      if (
        message.installationId !== undefined &&
        (typeof message.installationId !== "string" || !message.installationId)
      ) {
        await failClosed("stale-pairing");
        return false;
      }
      if (
        persisted?.installationId &&
        message.installationId &&
        message.installationId !== persisted.installationId
      ) {
        await failClosed(
          "stale-pairing",
          "Backend pairing belongs to a different installation, stale pairing cleared, pair again explicitly",
        );
        return false;
      }
      await savePersisted({
        endpoint,
        pairingId: message.pairingId,
        installationId: message.installationId ?? persisted?.installationId,
        pairedAt: Date.now(),
      });
      attempt = 0;
      lastError = undefined;
      return true;
    }
    if (message?.type === "pair:revoked" || message?.type === "pair:denied") {
      if (
        persisted?.pairingId &&
        message.pairingId &&
        message.pairingId !== persisted.pairingId
      ) {
        await failClosed("stale-pairing");
        return false;
      }
      lastError =
        message.type === "pair:revoked"
          ? "Backend pairing was revoked, stale pairing cleared, pair again explicitly"
          : "Backend denied the pairing request";
      if (persisted?.pairingId) {
        const reason = lastError;
        await failClosed("pairing-invalidated", reason);
      }
      return true;
    }
    if (message?.type === "bridge:connected") {
      if (
        persisted?.installationId &&
        message.installationId &&
        message.installationId !== persisted.installationId
      ) {
        await failClosed(
          "stale-pairing",
          "Backend installation changed, stale pairing cleared, pair again explicitly",
        );
        return false;
      }
      attempt = 0;
      lastError = undefined;
    }
    if (message?.type === "bridge:instances") attempt = 0;
    return true;
  }

  function open(gen) {
    socket = new WebSocketImpl(endpoint);
    const current = socket;
    current.addEventListener("open", () => {
      if (gen !== generation || userClosed || socket !== current) return;
      emitState();
      send({
        type: "bridge:discover",
        ...(persisted?.pairingId ? { pairingId: persisted.pairingId } : {}),
        ...(persisted?.installationId
          ? { installationId: persisted.installationId }
          : {}),
      });
    });
    current.addEventListener("message", (event) => {
      if (gen !== generation) return;
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        void failClosed(
          "invalid-message",
          "Backend sent an invalid message, pairing cleared, pair again explicitly",
        );
        return;
      }
      void inspect(message)
        .then((forward) => {
          if (forward) onMessage(message);
          emitState();
        })
        .catch(() =>
          failClosed(
            "pairing-storage",
            "Backend pairing state could not be saved, pairing cleared, pair again explicitly",
          ),
        );
    });
    current.addEventListener("close", (event) => {
      if (gen !== generation || socket !== current) return;
      socket = undefined;
      if (userClosed) {
        emitState();
        return;
      }
      const code = typeof event?.code === "number" ? event.code : 1006;
      const reason = typeof event?.reason === "string" ? event.reason : "";
      if (
        code === 1008 ||
        code === 4401 ||
        code === 4403 ||
        /stale|revoked|unauthori[sz]ed|pairing/i.test(reason)
      ) {
        void failClosed(
          "stale-pairing",
          `Backend rejected the pairing (close ${code}${reason ? `: ${reason}` : ""}), stale pairing cleared, pair again explicitly`,
        );
        return;
      }
      const delay = backoffDelay(attempt);
      attempt += 1;
      lastError = `Backend WebSocket closed (code ${code}${reason ? `: ${reason}` : ""}), reconnecting in ${delay} ms`;
      timer = schedule(() => {
        timer = undefined;
        if (!userClosed && gen === generation) open(gen);
      }, delay);
      emitState();
    });
    current.addEventListener("error", () => {
      if (gen !== generation || socket !== current || userClosed) return;
      lastError = "Backend WebSocket error, waiting to reconnect";
      emitState();
      try {
        current.close();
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
    lastError = undefined;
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
      throw new Error(
        lastError
          ? `Backend WebSocket is not connected: ${lastError}`
          : "Backend WebSocket is not connected",
      );
    }
    socket.send(JSON.stringify(message));
  }

  function disconnect() {
    userClosed = true;
    lastError = undefined;
    attempt = 0;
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
