# akho-chrome-extension

Chrome extension split from bhomaidan1990/akho (browser-extension/), with
shared/contracts/browserCrypto.ts vendored at src/contracts/browserCrypto.ts.
History preserved with git filter-repo.

Status: WebSocket client transport to akho-backend is implemented in
src/backendSocket.js, reusing the existing pairing protocol messages.
Connect backend in the popup is the explicit user action, the endpoint is
generic and persisted with pairing identity only, reconnect uses capped
backoff, stale pairing is cleared fail closed. Native messaging remains
available. Backend WebSocket endpoint for the browser broker is coordinated
separately, real Chrome control proof is tracked in issue #2.
