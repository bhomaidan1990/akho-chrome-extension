export const BACKEND_PAIRING_KEY = "akhoBackendPairing";
export const BACKEND_WS_PROTOCOL = "akho.v1";
const SCHEMA_VERSION = 1;
const HELLO_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_MS = 30_000;

function isLoopback(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

export function normalizeBackendUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error("Backend URL is required");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Backend URL is not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Backend URL must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("Backend URL must not contain credentials");
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new Error(
      "Plain http backend URLs are only allowed on loopback; use https or an SSH/Tailscale tunnel to loopback",
    );
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function cleanCode(value) {
  return String(value ?? "").replace(/\s+/g, "");
}

export function parsePairingInput(input, backendUrl) {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("Pairing code or token is required");
  let code = cleanCode(raw);
  let url = backendUrl;
  let workspaceId;
  if (raw.startsWith("{")) {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error("Pairing payload is not valid JSON");
    }
    code = cleanCode(body.token ?? body.pairingCode ?? body.code);
    url = body.backendUrl ?? body.backend ?? url;
    workspaceId = body.workspaceId ?? body.workspace;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Pairing link is not a valid URL");
    }
    code = cleanCode(
      parsed.searchParams.get("token") ??
        parsed.searchParams.get("pairingCode") ??
        parsed.searchParams.get("code"),
    );
    url =
      parsed.searchParams.get("backendUrl") ??
      parsed.searchParams.get("backend") ??
      (parsed.protocol === "http:" || parsed.protocol === "https:"
        ? parsed.origin
        : url);
    workspaceId =
      parsed.searchParams.get("workspaceId") ??
      parsed.searchParams.get("workspace") ??
      undefined;
  }
  if (!code) throw new Error("Pairing code or token is required");
  if (code.length > 4096) throw new Error("Pairing code or token is too long");
  return {
    backendUrl: normalizeBackendUrl(url),
    code,
    workspaceId: workspaceId ? String(workspaceId) : undefined,
  };
}

export function backendWsUrl(backendUrl, workspaceId) {
  const url = new URL(normalizeBackendUrl(backendUrl));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
  if (workspaceId) url.searchParams.set("workspace", workspaceId);
  return url.toString();
}

export function wsAuthProtocol(token) {
  const bytes = new TextEncoder().encode(String(token));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `akho.bearer.${encoded}`;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export class BackendPairingClient {
  constructor({
    storage,
    fetchImpl = (...args) => fetch(...args),
    WebSocketImpl = WebSocket,
    onMessage = () => undefined,
    onState = () => undefined,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    randomId = () => crypto.randomUUID(),
  } = {}) {
    if (!storage) throw new Error("storage adapter is required");
    this.storage = storage;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.onMessage = onMessage;
    this.onState = onState;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.randomId = randomId;
    this.pairing = undefined;
    this.socket = undefined;
    this.connected = false;
    this.workspace = undefined;
    this.closed = false;
    this.reconnectMs = 1000;
    this.reconnectTimer = undefined;
    this.helloWaiter = undefined;
  }

  status() {
    return {
      paired: !!this.pairing,
      connected: this.connected,
      backendUrl: this.pairing?.backendUrl,
      workspaceId: this.workspace?.id ?? this.pairing?.workspaceId,
      workspaceName: this.workspace?.name,
      pairedAt: this.pairing?.pairedAt,
    };
  }

  emitState() {
    this.onState(this.status());
  }

  async restore({ connect = true } = {}) {
    const stored = await this.storage.get(BACKEND_PAIRING_KEY);
    if (stored?.backendUrl && stored?.token) {
      this.pairing = {
        backendUrl: normalizeBackendUrl(stored.backendUrl),
        token: String(stored.token),
        workspaceId: stored.workspaceId,
        pairedAt: stored.pairedAt,
      };
      if (connect) await this.connect().catch(() => undefined);
    }
    this.emitState();
    return this.status();
  }

  async pair(input, backendUrl) {
    const parsed = parsePairingInput(input, backendUrl);
    let token = parsed.code;
    let workspaceId = parsed.workspaceId;
    const exchange = await this.fetchImpl(
      `${parsed.backendUrl}/api/pairing/exchange`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: parsed.code,
          client: "akho-chrome-extension",
        }),
      },
    ).catch(() => undefined);
    if (exchange?.ok) {
      const body = await readJson(exchange);
      if (!body.token) {
        throw new Error("Backend pairing exchange returned no token");
      }
      token = String(body.token);
      workspaceId = body.workspaceId ?? body.workspace?.id ?? workspaceId;
    } else if (exchange && exchange.status !== 404 && exchange.status !== 405) {
      throw new Error(
        exchange.status === 401 || exchange.status === 403
          ? "Pairing code was rejected or has expired"
          : `Backend pairing failed with HTTP ${exchange.status}`,
      );
    }
    const workspaces = await this.fetchWorkspaces(parsed.backendUrl, token);
    const workspace =
      workspaces.find((entry) => entry.id === workspaceId) ?? workspaces[0];
    if (!workspace) throw new Error("Backend returned no workspace");
    this.disconnectSocket();
    this.closed = false;
    this.pairing = {
      backendUrl: parsed.backendUrl,
      token,
      workspaceId: workspace.id,
      pairedAt: Date.now(),
    };
    await this.storage.set(BACKEND_PAIRING_KEY, this.pairing);
    await this.connect();
    return this.status();
  }

  async fetchWorkspaces(backendUrl, token) {
    let response;
    try {
      response = await this.fetchImpl(`${backendUrl}/api/workspaces`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      throw new Error("Could not reach the Akho backend");
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error("Pairing code or token was rejected by the backend");
    }
    if (!response.ok) {
      throw new Error(`Backend workspace check failed with HTTP ${response.status}`);
    }
    const body = await readJson(response);
    return Array.isArray(body.workspaces) ? body.workspaces : [];
  }

  async connect() {
    if (!this.pairing) throw new Error("Pair with the Akho backend first");
    if (this.connected) return this.status();
    this.closed = false;
    this.disconnectSocket();
    const socket = new this.WebSocketImpl(
      backendWsUrl(this.pairing.backendUrl, this.pairing.workspaceId),
      [BACKEND_WS_PROTOCOL, wsAuthProtocol(this.pairing.token)],
    );
    this.socket = socket;
    const hello = new Promise((resolve, reject) => {
      const timer = this.setTimeoutImpl(() => {
        reject(new Error("Backend WebSocket hello timed out"));
        socket.close();
      }, HELLO_TIMEOUT_MS);
      this.helloWaiter = {
        resolve: (value) => {
          this.clearTimeoutImpl(timer);
          resolve(value);
        },
        reject: (error) => {
          this.clearTimeoutImpl(timer);
          reject(error);
        },
      };
    });
    socket.onmessage = (event) => this.handleMessage(event.data);
    socket.onclose = () => this.handleClose(socket);
    socket.onerror = () => {
      this.helloWaiter?.reject(
        new Error(
          "Backend WebSocket connection failed; check the backend URL and pairing",
        ),
      );
      this.helloWaiter = undefined;
    };
    await hello;
    return this.status();
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message?.messageType === "akho/hello") {
      const schemaVersion = message.data?.schemaVersion ?? message.schemaVersion;
      if (schemaVersion !== SCHEMA_VERSION) {
        this.helloWaiter?.reject(
          new Error(`Unsupported backend schema version ${schemaVersion}`),
        );
        this.helloWaiter = undefined;
        this.socket?.close();
        return;
      }
      this.workspace = message.data?.workspace;
      this.connected = true;
      this.reconnectMs = 1000;
      this.helloWaiter?.resolve(this.status());
      this.helloWaiter = undefined;
      this.emitState();
      return;
    }
    if (typeof message?.messageType === "string") {
      this.onMessage(message);
    }
  }

  handleClose(socket) {
    if (this.socket !== socket) return;
    const wasConnected = this.connected;
    this.socket = undefined;
    this.connected = false;
    this.helloWaiter?.reject(
      new Error(
        "Backend WebSocket closed before hello; the backend may not accept subprotocol auth yet",
      ),
    );
    this.helloWaiter = undefined;
    this.emitState();
    if (this.closed || !this.pairing || !wasConnected) return;
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.closed || !this.pairing || this.reconnectTimer !== undefined) return;
    const wait = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, MAX_RECONNECT_MS);
    this.reconnectTimer = this.setTimeoutImpl(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch(() => this.scheduleReconnect());
    }, wait);
  }

  disconnectSocket() {
    if (this.reconnectTimer !== undefined) {
      this.clearTimeoutImpl(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const socket = this.socket;
    this.socket = undefined;
    this.connected = false;
    socket?.close();
  }

  disconnect() {
    this.closed = true;
    this.disconnectSocket();
    this.emitState();
    return this.status();
  }

  async unpair() {
    this.disconnect();
    this.pairing = undefined;
    this.workspace = undefined;
    await this.storage.remove(BACKEND_PAIRING_KEY);
    this.emitState();
    return this.status();
  }

  send(messageType, data) {
    if (!this.connected || !this.socket) {
      throw new Error("Backend WebSocket is not connected");
    }
    const message = {
      messageType: String(messageType),
      messageId: this.randomId(),
      data,
      schemaVersion: SCHEMA_VERSION,
      workspaceId: this.status().workspaceId,
    };
    this.socket.send(JSON.stringify(message));
    return message.messageId;
  }
}
