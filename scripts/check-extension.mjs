import {existsSync, readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extension = join(root, "extension");
const manifestPath = join(extension, "manifest.json");
const manifest = readJSON(manifestPath);

// Chrome derives the extension ID from the manifest key. Keep this value in
// sync with the Chrome Web Store item's Package tab.
const webStoreExtensionID = "gaddbngefogempjehahjimdphmedijnb";
const extensionID = extensionIDFromManifest(manifest);
assert(
  extensionID === webStoreExtensionID,
  `manifest key derives extension ID ${extensionID}, want ${webStoreExtensionID}`,
);

const hostDefaultID = readFileSync(
  join(root, "host", "internal", "config", "native_manifest.go"),
  "utf8",
).match(/DefaultExtensionID\s*=\s*"([a-p]{32})"/)?.[1];
assert(
  hostDefaultID === extensionID,
  `host install default ${hostDefaultID ?? "(missing)"} does not match the manifest key ID ${extensionID}`,
);

assert(manifest.manifest_version === 3, "manifest_version must be 3");
assert(manifest.background?.service_worker, "background.service_worker is required");
assert(manifest.side_panel?.default_path, "side_panel.default_path is required");
assert(Array.isArray(manifest.permissions), "permissions must be an array");
for (const permission of ["sidePanel", "nativeMessaging", "scripting", "activeTab", "storage"]) {
  assert(manifest.permissions.includes(permission), `permissions must include ${permission}`);
}
for (const relative of [
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  "panel.js",
  "panel.css",
  "markdown.js",
]) {
  assert(existsSync(join(extension, relative)), `extension file is missing: ${relative}`);
}

const html = readFileSync(join(extension, "panel.html"), "utf8");
for (const relative of ["panel.js", "panel.css"]) {
  assert(html.includes(relative), `panel.html must reference ${relative}`);
}
assert(html.includes('id="workspace"'), "panel.html must include the workspace selector");
assert(html.includes('id="workspace-mode"'), "panel.html must include the workspace mode badge");
assert(html.includes('id="refresh-workspaces"'), "panel.html must include the workspace refresh control");
assert(html.includes('id="new-session"'), "panel.html must include the new-session action");
assert(html.includes('id="history-banner"'), "panel.html must include the read-only history banner");
assert(html.includes('id="history-copy"'), "panel.html must include the history copy action");
assert(html.includes('id="history-new"'), "panel.html must include the history new-session action");
assert(!html.includes('workspace-card'), "the workspace card belongs in the header, not above the transcript");
assert(html.includes('id="diagnostics-list"'), "panel.html must include the diagnostics list");
assert(html.includes('id="refresh-diagnostics"'), "panel.html must include the diagnostics refresh control");
assert(html.includes('id="sessions"'), "panel.html must include the session selector");
assert(html.includes('id="refresh-sessions"'), "panel.html must include the session refresh control");
assert(html.includes('id="load-session"'), "panel.html must include the session view control");
assert(html.includes('>View</button>'), "the session action must be labelled View");
assert(html.includes('id="approvals"'), "panel.html must include the approval area");

for (const relative of ["background.js", "panel.js", "markdown.js"]) {
  const result = spawnSync(process.execPath, ["--check", join(extension, relative)], {
    encoding: "utf8",
  });
  assert(result.status === 0, `${relative} does not parse:\n${result.stderr}`);
}

const smoke = spawnSync(process.execPath, ["--check", join(root, "scripts", "smoke-chrome.mjs")], {
  encoding: "utf8",
});
assert(smoke.status === 0, `scripts/smoke-chrome.mjs does not parse:\n${smoke.stderr}`);

const panel = readFileSync(join(extension, "panel.js"), "utf8");
assert(
  panel.includes('const HOST = "com.travisennis.cake_chrome"'),
  "panel.js must use the com.travisennis.cake_chrome native host",
);
assert(
  panel.includes('type: "workspaces"'),
  "panel.js must request the host workspace allowlist",
);
assert(
  panel.includes('type: "sessions"'),
  "panel.js must request sessions for the selected workspace",
);
assert(
  panel.includes('type: "diagnostics"'),
  "panel.js must request GUI environment diagnostics",
);
assert(panel.includes('type: "replay"'), "panel.js must hydrate sessions through cake replay");
assert(
  panel.includes('from "./markdown.js"'),
  "panel.js must load the local Markdown renderer",
);
assert(
  panel.includes("chrome.storage.local.set({workspace: selectedWorkspace})"),
  "panel.js must persist the selected workspace in local storage",
);
assert(
  panel.includes("chrome.storage.local.set({viewStartSeq})"),
  "panel.js must persist the view start sequence in local storage",
);
assert(
  !panel.includes("chrome.storage.session.set({lastSeq})"),
  "panel.js must not persist the transient rendered cursor in session storage",
);
for (const marker of ["viewStartSeq", "viewMode", "beginNewView", "addSessionFooter"]) {
  assert(panel.includes(marker), `panel.js must implement ${marker}`);
}
for (const marker of ['"compose"', '"live"', '"history"']) {
  assert(panel.includes(marker), `panel.js must track the ${marker} view mode`);
}
for (const marker of ['type: "approval"', '"approval.request"', '"approval.resolved"', '"approval.pending"', '"approval_unavailable"']) {
  assert(panel.includes(marker), `panel.js must handle ${marker}`);
}
for (const marker of ['"session.replay.started"', '"session.message"', '"session.replay.completed"', '"session.replay.failed"']) {
  assert(panel.includes(marker), `panel.js must handle ${marker}`);
}
const css = readFileSync(join(extension, "panel.css"), "utf8");
assert(css.includes(".approval"), "panel.css must style approval cards");
assert(css.includes(".markdown"), "panel.css must style Markdown answers");
assert(css.includes(".session-controls"), "panel.css must style the session picker");
assert(css.includes(".diagnostics-list"), "panel.css must style the diagnostics list");
assert(css.includes(".mode-badge"), "panel.css must style the workspace mode badge");
assert(css.includes(".history-banner"), "panel.css must style the read-only history banner");
assert(css.includes(".session-footer"), "panel.css must style the session footer");
assert(css.includes("body.view-history"), "panel.css must hide the composer in history view");

const background = readFileSync(join(extension, "background.js"), "utf8");
assert(
  background.includes("chrome.action.onClicked.addListener"),
  "background.js must open the side panel from an action click",
);
assert(
  !background.includes("openPanelOnActionClick: true"),
  "openPanelOnActionClick would skip the activeTab grant",
);

const fixtures = readJSON(join(root, "protocol", "v1", "fixtures.json"));
assert(Array.isArray(fixtures.client) && fixtures.client.length > 0, "client fixtures are required");
assert(Array.isArray(fixtures.server) && fixtures.server.length > 0, "server fixtures are required");
assert(Array.isArray(fixtures.chunks) && fixtures.chunks.length > 0, "chunk fixtures are required");
readJSON(join(root, "protocol", "v1", "schema.json"));
readJSON(join(root, "packaging", "com.travisennis.cake_chrome.json.template"));

console.log(
  `extension v${manifest.version}: ${manifest.permissions.length} permissions, ID ${extensionID}, protocol fixtures present`,
);

function extensionIDFromManifest(manifest) {
  assert(typeof manifest.key === "string" && manifest.key.length > 0, "manifest.key is required");
  const raw = Buffer.from(manifest.key, "base64");
  assert(raw.length > 0, "manifest.key must be valid base64");
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return [...digest]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join("");
}

function readJSON(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}
