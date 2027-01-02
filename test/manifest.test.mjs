import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import test from "node:test";

const directory = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
  await readFile(resolve(directory, "../public/manifest.json"), "utf8"),
);
const serviceWorker = await readFile(
  resolve(directory, "../src/service_worker.js"),
  "utf8",
);

const BROWSER_EXTENSION_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";
const NATIVE_HOST_NAME = "com.continue.desktop";

test("browser bridge is a Manifest V3 extension with a pinned identity", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "Continue Browser Bridge");
  assert.match(manifest.key, /^[A-Za-z0-9+/]+=*$/);
  assert.ok(manifest.key.length > 100);
  assert.deepEqual(manifest.background, {
    service_worker: "service_worker.js",
    type: "module",
  });
});

test("browser access is optional and requested per site; loopback hosts are explicit for backend", () => {
  assert.deepEqual(manifest.optional_host_permissions, [
    "https://*/*",
    "http://*/*",
  ]);
  assert.ok(!manifest.permissions.includes("<all_urls>"));
  assert.ok(manifest.permissions.includes("nativeMessaging"));
  assert.ok(manifest.permissions.includes("activeTab"));
  assert.ok(manifest.permissions.includes("debugger"));
  assert.ok(manifest.permissions.includes("tabs"));
  assert.ok(manifest.permissions.includes("scripting"));

  // Loopback hosts are for the backend WebSocket, not broad site access.
  const hosts = manifest.host_permissions ?? [];
  assert.ok(hosts.includes("http://127.0.0.1/*"));
  assert.ok(hosts.includes("http://localhost/*"));
  assert.ok(hosts.includes("ws://127.0.0.1/*"));
  assert.ok(hosts.includes("ws://localhost/*"));
});

test("service worker uses the registered native host and pins grant identity", () => {
  assert.ok(
    serviceWorker.includes(`const NATIVE_HOST = "${NATIVE_HOST_NAME}";`),
  );
  assert.ok(
    serviceWorker.includes(
      'role: "extension-origin-grant",\n    extensionId: EXTENSION_ID,',
    ),
  );
  assert.ok(
    serviceWorker.includes(`const EXTENSION_ID = "${BROWSER_EXTENSION_ID}";`),
  );
});

test("extension key derives the pinned extension id used by the service worker", () => {
  const digest = createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest()
    .subarray(0, 16);
  const derivedExtensionId = [...digest]
    .map(
      (byte) =>
        String.fromCharCode(97 + (byte >> 4)) +
        String.fromCharCode(97 + (byte & 15)),
    )
    .join("");
  assert.equal(derivedExtensionId, BROWSER_EXTENSION_ID);
  assert.equal(NATIVE_HOST_NAME, "com.continue.desktop");
});
