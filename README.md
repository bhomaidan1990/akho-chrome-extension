# akho-chrome-extension

Chrome extension split from bhomaidan1990/akho (browser-extension/), with
shared/contracts/browserCrypto.ts vendored at src/contracts/browserCrypto.ts.
History preserved with git filter-repo.

## Akho backend pairing (WebSocket)

The popup "Akho backend" section pairs this Chrome profile with an
akho-backend instance and keeps a WebSocket to it. The existing native
messaging Desktop flow is unchanged; backend pairing grants no tab access
by itself, and the browser-session stop latch still applies after a
service-worker restart.

Pairing input, any of:

- a pairing code or the backend token (`AKHO_TOKEN`, or the generated
  token file in the backend data dir),
- a pairing link:
  `akho-pair://pair?backend=https://host&code=CODE&workspace=ID`,
- JSON: `{"backendUrl":"https://host","pairingCode":"CODE","workspaceId":"ID"}`.

The backend URL defaults to `http://127.0.0.1:8080`. Plain http is
accepted on loopback only; a remote backend needs https, or an SSH or
Tailscale tunnel that ends on loopback. The popup asks Chrome for host
permission for the exact backend origin before pairing. The token is
stored in `chrome.storage.local` (never synced) and is never shown in
status output. Unpair deletes it.

Protocol, as implemented in `src/backendClient.js`:

1. `POST /api/pairing/exchange` with `{"code": "...", "client":
   "akho-chrome-extension"}`. A backend that implements pairing codes
   answers `200 {"token": "...", "workspaceId": "..."}` and the issued
   token is stored, not the code. `401`/`403` means the code is invalid
   or expired. `404`/`405` means the backend has no exchange endpoint
   yet, and the input is treated as the backend token itself.
2. `GET /api/workspaces` with `Authorization: Bearer <token>` validates
   the token and selects the workspace. Nothing is stored when this
   fails.
3. WebSocket to `/ws?workspace=<id>` (ws for loopback http, wss for
   https). Browsers cannot set an `Authorization` header on a WebSocket,
   so the token travels in the `Sec-WebSocket-Protocol` header as
   `akho.bearer.<base64url(token)>`, alongside the `akho.v1` protocol
   the backend must echo. The token never appears in the URL.
4. The backend must answer with the `akho/hello` envelope
   (`schemaVersion: 1`, workspace in `data`) within 10 seconds.
   Outgoing messages are envelopes `{messageType, messageId, data,
   schemaVersion: 1, workspaceId}`; incoming envelopes are forwarded to
   the popup as `browser:backend-message`. A dropped established socket
   reconnects with backoff from 1s to 30s.

Backend status: akho-backend devel `353b79b` implements steps 2 and 4
and the `/ws` envelope, but its upgrade check only accepts the
`Authorization` or `x-akho-token` header, and it has no
`/api/pairing/exchange` endpoint. Direct WebSocket pairing therefore
needs a backend change to accept the `akho.bearer.*` subprotocol (and
echo `akho.v1`), plus the exchange endpoint for short pairing codes.
Until then the socket connects through a proxy that injects the Bearer
header, as the akho-frontend nginx config does for `/ws`. HTTP pairing
validation works directly against the backend today.

## Build, test, package

Node 20 or newer (CI uses 24).

```bash
npm ci --ignore-scripts
npm test            # standalone unit tests
npm run build       # dist/, load unpacked in chrome://extensions
npm run package     # dist/ plus akho-chrome-extension.zip
```

`npm run test:integration` holds the extracted broker, native-host, and
Chrome permission tests. They import the Desktop broker from the old
monorepo (`../../desktop/...`) and need a Puppeteer Chrome download, so
they do not run in this standalone repo yet; they are kept, not deleted,
until the backend broker replaces the Desktop one.

Docker: not applicable, this is a browser extension.
