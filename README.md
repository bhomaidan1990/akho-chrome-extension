# akho-chrome-extension

Chrome extension split from bhomaidan1990/akho (browser-extension/), with
shared/contracts/browserCrypto.ts vendored at src/contracts/browserCrypto.ts.
History preserved with git filter-repo.

## Status

WebSocket client transport to akho-backend is implemented in
`src/backendSocket.js`, reusing the existing pairing protocol messages.
Connect backend in the popup is the explicit user action, the endpoint is
generic and persisted with pairing identity only, reconnect uses capped
backoff, stale pairing is cleared fail closed. Native messaging remains
available.

**Chrome control (tabs + DevTools Protocol)** is implemented and ready:

- `chrome.tabs` + content-script injection for page structure / DOM access
- `chrome.debugger` (CDP 1.3) for console log capture and approved JavaScript
  evaluation (`src/pageDebugger.js`)
- Exact-origin grants via optional host permissions + Desktop approval flow
- Permissions present: `tabs`, `debugger`, `scripting`, `activeTab`,
  `storage`, `sidePanel`, `nativeMessaging`

Backend WebSocket endpoint for the browser broker is coordinated separately.

## Load / develop

```bash
npm install
npm run build
```

Then in Chrome: `chrome://extensions` → Developer mode → Load unpacked →
select the `dist/` directory.

The built extension id is pinned by the public key in `public/manifest.json`
to `pjnnfabgdliijhdadaiaagbagjgehfnf`.

## Tests

```bash
npm test
```

Unit tests for policy, grant flow, backend socket, and manifest identity run
without Chrome. Integration tests that drive real Chrome or the Desktop
broker (page-debugger, native-host, headless pairing, broker) require
`CHROME_BIN` / Puppeteer and, where they use it, the monorepo `../../desktop`
tree; they skip cleanly when either is unavailable, so `npm test` passes in a
standalone checkout with those tests skipped.

## Compatibility

- Manifest V3 only
- Requires Chrome features: service worker modules, `chrome.debugger`,
  `chrome.scripting.executeScript`, optional host permissions, side panel
- CDP 1.3 Runtime / Log domains for console capture and evaluation
