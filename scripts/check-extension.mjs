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
const devChromeDefaultID = readFileSync(
  join(root, "scripts", "dev-chrome.sh"),
  "utf8",
).match(/^default_extension_id=([a-p]{32})$/m)?.[1];
assert(
  devChromeDefaultID === extensionID,
  `dev-chrome default ${devChromeDefaultID ?? "(missing)"} does not match the manifest key ID ${extensionID}`,
);

assert(manifest.manifest_version === 3, "manifest_version must be 3");
assert(manifest.background?.service_worker, "background.service_worker is required");
assert(manifest.side_panel?.default_path, "side_panel.default_path is required");
assert(manifest.options_ui?.page === "options.html", "options_ui.page must be options.html");
assert(manifest.options_ui?.open_in_tab === true, "options_ui.open_in_tab must be true");
assert(Array.isArray(manifest.permissions), "permissions must be an array");
for (const permission of ["sidePanel", "nativeMessaging", "scripting", "activeTab", "storage"]) {
  assert(manifest.permissions.includes(permission), `permissions must include ${permission}`);
}
assert(manifest.permissions.length === 5, "the options page must not add permissions");
assert(!manifest.permissions.includes("tabs"), "the extension must not require the tabs permission");
assert(
  JSON.stringify(manifest.optional_permissions) === JSON.stringify(["tabGroups"]),
  "optional_permissions must contain only tabGroups",
);
assert(
  JSON.stringify(manifest.optional_host_permissions) ===
    JSON.stringify(["http://*/*", "https://*/*"]),
  "optional_host_permissions must cover explicit HTTP and HTTPS page reads",
);
for (const relative of [
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  manifest.options_ui.page,
  "panel.js",
  "panel.css",
  "markdown.js",
  "native-client.js",
  "attachments.js",
  "view-state.js",
  "options.js",
  "options.css",
]) {
  assert(existsSync(join(extension, relative)), `extension file is missing: ${relative}`);
}

const html = readFileSync(join(extension, "panel.html"), "utf8");
for (const relative of ["panel.js", "panel.css"]) {
  assert(html.includes(relative), `panel.html must reference ${relative}`);
}
for (const id of [
  "workspace",
  "workspace-mode",
  "authority",
  "authority-mode",
  "authority-workspace",
  "authority-name",
  "authority-path",
  "authority-detail",
  "new-session",
  "menu",
  "menu-history",
  "menu-environment",
  "menu-workspaces",
  "menu-about",
  "menu-reconnect",
  "error-action",
  "error-copy",
  "error-detail",
  "error-detail-text",
  "error-dismiss",
  "remote-busy",
  "mcp-status",
  "mcp-status-heading",
  "mcp-list",
  "setup",
  "setup-settings",
  "setup-copy",
  "setup-retry",
  "setup-detail-text",
  "history-banner",
  "history-copy",
  "history-new",
  "history-dialog",
  "sessions",
  "refresh-sessions",
  "load-session",
  "transcript",
  "jump-latest",
  "attach",
  "attach-pages",
  "attachment-label",
  "attachment-chip",
  "attachment-add",
  "attachment-preview",
  "attachment-note",
  "detach",
  "page-dialog",
  "page-heading",
  "page-meta",
  "page-mode-field",
  "page-mode",
  "page-url",
  "page-title",
  "page-text-field",
  "page-text",
  "page-selection-field",
  "page-selection",
  "page-count",
  "selection-count",
  "page-save",
  "page-cancel",
  "page-remove",
  "tabs-dialog",
  "tabs-heading",
  "tabs-note",
  "tabs-scope",
  "tabs-search",
  "tabs-select-all",
  "tabs-clear",
  "tabs-count",
  "tabs-list",
  "tabs-progress",
  "tabs-progress-text",
  "tabs-cancel-read",
  "tabs-cancel",
  "tabs-close",
  "tabs-read",
  "captured-dialog",
  "captured-heading",
  "captured-meta",
  "captured-list",
  "captured-note",
  "captured-failures",
  "captured-trim",
  "captured-cancel",
  "captured-close",
  "captured-remove",
  "captured-save",
  "prompt",
  "send",
  "send-note",
  "stop",
  "announcer",
]) {
  assert(html.includes(`id="${id}"`), `panel.html must include #${id}`);
}
assert(html.includes(">View</button>"), "the session action must be labelled View");
assert(html.includes('id="announcer"') && html.includes('aria-live="polite"'), "the panel must have a polite announcement region");
assert(html.includes("Jump to latest"), "the panel must have a jump-to-latest control");
const transcriptTag = html.match(/<section[^>]*id="transcript"[^>]*>/)?.[0] || "";
assert(!transcriptTag.includes("aria-live"), "the transcript must not announce every streaming token");
assert(transcriptTag.includes('role="region"'), "the transcript must be a labelled region");
assert(transcriptTag.includes("tabindex=\"0\""), "the transcript must be keyboard-scrollable");
assert(
  html.includes("cake-chrome-host install") && html.includes("cake-chrome-host doctor"),
  "the panel setup state must name the install and doctor commands",
);
assert(!html.includes("diagnostics-list"), "diagnostics belong in the options page");
assert(!html.includes('id="refresh-diagnostics"'), "the panel must not run diagnostics");
assert(!html.includes("page-card"), "page attachment belongs in the composer");
assert(!html.includes("sessions-card"), "sessions belong in the history drawer");
assert(!html.includes('id="approvals"'), "the retired approval tray must not return");

const optionsHtml = readFileSync(join(extension, "options.html"), "utf8");
for (const relative of ["options.js", "options.css"]) {
  assert(optionsHtml.includes(relative), `options.html must reference ${relative}`);
}
for (const id of [
  "workspaces",
  "environment",
  "about",
  "workspace-list",
  "current-workspace",
  "refresh-workspaces",
  "diagnostics-mode",
  "diagnostics-check",
  "diagnostics-note",
  "diagnostics-summary",
  "diagnostics-list",
  "host-version",
  "protocol-version",
  "extension-version",
  "error-text",
  "error-detail",
  "error-detail-text",
  "offline-setup",
  "offline-reconnect",
]) {
  assert(optionsHtml.includes(`id="${id}"`), `options.html must include #${id}`);
}
assert(
  optionsHtml.includes("cake-chrome-host workspace add"),
  "options.html must document workspace add",
);
assert(
  optionsHtml.includes("cake-chrome-host doctor"),
  "options.html must document doctor",
);
assert(
  !optionsHtml.includes("cake-chrome-host approval"),
  "options.html must not document the retired approval commands",
);

for (const relative of ["background.js", "panel.js", "markdown.js", "native-client.js", "attachments.js", "view-state.js", "options.js"]) {
  const result = spawnSync(process.execPath, ["--check", join(extension, relative)], {
    encoding: "utf8",
  });
  assert(result.status === 0, `${relative} does not parse:\n${result.stderr}`);
}

for (const relative of [
  "smoke-chrome.mjs",
  "chrome-harness.mjs",
  "integration/fake-cake.mjs",
  "integration-chrome.mjs",
  "markdown.test.mjs",
  "native-client.test.mjs",
  "view-state.test.mjs",
  "attachments.test.mjs",
  "panel.test.mjs",
]) {
  const result = spawnSync(process.execPath, ["--check", join(root, "scripts", relative)], {
    encoding: "utf8",
  });
  assert(result.status === 0, `scripts/${relative} does not parse:\n${result.stderr}`);
  assert(existsSync(join(root, "scripts", relative)), `scripts/${relative} is missing`);
}

assert(
  readFileSync(join(root, "scripts", "smoke-chrome.mjs"), "utf8").includes('from "./chrome-harness.mjs"'),
  "smoke-chrome.mjs must use the shared Chrome harness",
);
assert(
  !/child_process|\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/.test(
    readFileSync(join(root, "scripts", "integration", "fake-cake.mjs"), "utf8"),
  ),
  "integration fake Cake must not spawn a process or call a model",
);

const panel = readFileSync(join(extension, "panel.js"), "utf8");
assert(
  panel.includes('from "./native-client.js"'),
  "panel.js must use the shared native client",
);
assert(
  panel.includes('from "./attachments.js"'),
  "panel.js must use the bounded attachment helpers",
);
assert(
  !panel.includes("function extractPage"),
  "panel.js must not define an unbounded page extractor",
);
assert(
  panel.includes("chrome.permissions.request"),
  "panel.js must request optional tab access from the picker click",
);
assert(
  panel.includes("chrome.tabGroups.query"),
  "panel.js must list tab groups after access is granted",
);
assert(
  panel.includes("chrome.tabs.query"),
  "panel.js must list tabs only after the picker click",
);
for (const marker of ["startPagesPicker", "readSelectedTabs", "openCapturedDialog", "renderCapturedDialog"]) {
  assert(panel.includes(marker), `panel.js must implement ${marker}`);
}
assert(
  panel.includes("applyPageEdits"),
  "panel.js must build attachments from the current editor fields",
);
assert(
  panel.includes("pageHasContent"),
  "panel.js must block content empty for the selected mode",
);
for (const marker of ["CONTENT_MODE_BOTH", "CONTENT_MODE_FULL", "CONTENT_MODE_SELECTION"]) {
  assert(panel.includes(marker), `panel.js must support ${marker}`);
}
for (const marker of ["moveCapturedPage", "refreshCapturedPage", "trimCapturedPages", "mergeCapturedPages"]) {
  assert(panel.includes(marker), `panel.js must implement ${marker}`);
}
assert(
  panel.includes("ui.pageMode.value"),
  "panel.js must read the content mode when saving",
);
assert(
  panel.includes("ui.attachmentAdd.addEventListener"),
  "panel.js must wire the add-pages tray action",
);
for (const field of ["ui.pageUrl.value", "ui.pageTitle.value", "ui.pageText.value", "ui.pageSelection.value"]) {
  assert(panel.includes(field), `panel.js must read ${field} when saving`);
}
assert(
  panel.includes("!pageHasContent(edited)"),
  "panel.js must refuse a page with no content for its mode",
);
assert(
  panel.includes("message.pages"),
  "panel.js must send the multi-page prompt field",
);
assert(
  panel.includes('from "./markdown.js"'),
  "panel.js must load the local Markdown renderer",
);
assert(
  panel.includes('from "./view-state.js"'),
  "panel.js must use the pure view-state helpers",
);
assert(
  !panel.includes("connectNative"),
  "native messaging belongs in native-client.js",
);
assert(
  !panel.includes('type: "diagnostics"'),
  "panel.js must not request environment diagnostics",
);
assert(
  panel.includes('type: "workspaces"'),
  "panel.js must request the host workspace allowlist",
);
assert(
  panel.includes('type: "sessions"'),
  "panel.js must request sessions for the selected workspace",
);
assert(panel.includes('type: "replay"'), "panel.js must hydrate sessions through cake replay");
assert(
  !panel.includes("chrome.storage.local.set({workspace: selectedWorkspace})") &&
    !panel.includes("chrome.storage.local.set({viewStartSeq})"),
  "workspace and view cursor must not use global local storage",
);
assert(
  panel.includes("chrome.storage.session.set") &&
    panel.includes("conversationStorageKey") &&
    panel.includes("workspaceStorageKey") &&
    panel.includes("viewStartStorageKey"),
  "panel.js must keep per-window conversation, workspace, and view cursor in session storage",
);
assert(
  panel.includes("chrome.windows.getCurrent") && panel.includes("conversation_id"),
  "panel.js must identify the current window and send conversation_id",
);
assert(
  !panel.includes("chrome.storage.session.set({lastSeq})"),
  "panel.js must not persist the transient rendered cursor in session storage",
);
assert(
  panel.includes("chrome.storage.session.set") && panel.includes("ATTACHMENT_DRAFT_KEY"),
  "panel.js must persist the committed attachment set in session storage",
);
assert(
  !/chrome\.storage\.local\.set\([^)]*attachment/i.test(panel),
  "panel.js must not persist page attachments in local storage",
);
for (const marker of ["persistAttachments", "loadAttachmentDraft", "clearAttachmentsForScopeChange"]) {
  assert(panel.includes(marker), `panel.js must implement ${marker}`);
}
for (const marker of [
  "viewStartSeq",
  "viewMode",
  "beginNewView",
  "renderAcceptedPrompt",
  "addSessionFooter",
  "openHistory",
  "openSettings",
  "savePageDraft",
  "newSessionView",
  "workspaceSwitchView",
  "historyEntryView",
  "resetView",
  "sendGate",
  "pendingSendGate",
  "shouldClearComposer",
  "submissionActions",
  "stateApplies",
  "eventConversationApplies",
  "operationConversationApplies",
  "setRemoteBusy",
  "applyState",
  "errorGuidance",
  "jumpToLatest",
  "showSetup",
  "announce",
  "renderSubmissionEntry",
  "retrySubmission",
  "editSubmission",
  "dismissSubmission",
  "rejectPendingSubmission",
  "markPendingSubmissionsUnconfirmed",
  "settleSubmissionsAfterReplay",
]) {
  assert(panel.includes(marker), `panel.js must implement ${marker}`);
}
for (const marker of ['"compose"', '"live"', '"history"']) {
  assert(panel.includes(marker), `panel.js must track the ${marker} view mode`);
}
assert(
  panel.includes("submissions") && panel.includes("renderAcceptedPrompt"),
  "panel.js must track local submissions and deduplicate them against turn.accepted",
);
for (const marker of ['type: "approval"', '"approval.request"', '"approval.resolved"', '"approval.pending"', '"approval_unavailable"']) {
  assert(!panel.includes(marker), `panel.js must not handle retired ${marker}`);
}
assert(panel.includes('"project-tools"'), "panel.js must gate project mode on the project-tools capability");
assert(
  panel.includes("PROJECT_LINKS_CAPABILITY") &&
    panel.includes("projectLinkMode") &&
    panel.includes("wireLinkPage"),
  "panel.js must gate project link attachments on the project-links capability",
);
const attachmentsSource = readFileSync(join(extension, "attachments.js"), "utf8");
assert(
  attachmentsSource.includes('PROJECT_LINKS_CAPABILITY = "project-links"'),
  "attachments.js must advertise the project-links capability",
);
for (const marker of ['"session.replay.started"', '"session.message"', '"session.replay.completed"', '"session.replay.failed"']) {
  assert(panel.includes(marker), `panel.js must handle ${marker}`);
}

const options = readFileSync(join(extension, "options.js"), "utf8");
assert(
  options.includes('from "./native-client.js"'),
  "options.js must use the shared native client",
);
assert(
  options.includes('from "./view-state.js"'),
  "options.js must use the shared error guidance",
);
assert(!options.includes("connectNative"), "native messaging belongs in native-client.js");
assert(!options.includes("chrome.scripting"), "options.js must not read pages");
assert(!options.includes("chrome.tabs"), "options.js must not open or inspect tabs");
assert(!options.includes("markdown.js"), "options.js must not render turn history");
assert(!options.includes("innerHTML"), "options.js must render only text");
assert(options.includes('type: "workspaces"'), "options.js must request the workspace allowlist");
assert(options.includes('type: "diagnostics"'), "options.js must request diagnostics on demand");
for (const forbidden of ['type: "prompt"', 'type: "replay"', 'type: "approval"', 'type: "sessions"']) {
  assert(!options.includes(forbidden), `options.js must not send ${forbidden}`);
}
assert(
  options.includes("chrome.storage.session.get") &&
    options.includes("chrome.windows.getCurrent") &&
    options.includes("WORKSPACE_STORAGE_PREFIX"),
  "options.js must read the current window's panel workspace selection from session storage",
);
assert(
  !options.includes('chrome.storage.local.get("workspace")'),
  "options.js must not read the retired global workspace selection",
);
assert(
  !options.includes("chrome.storage.local.set({workspace:"),
  "options.js must not change the panel workspace selection",
);
assert(
  options.includes("diagnosticsCheck.addEventListener"),
  "options.js must run diagnostics on demand",
);
assert(
  options.includes("workspacesRevision"),
  "options.js must ask an open panel to refresh after a workspace reload",
);
assert(
  panel.includes("workspacesRevision"),
  "panel.js must refresh its workspace selector after Settings reloads the allowlist",
);

const nativeClient = readFileSync(join(extension, "native-client.js"), "utf8");
assert(
  nativeClient.includes('const HOST = "com.travisennis.cake_chrome"'),
  "native-client.js must use the com.travisennis.cake_chrome native host",
);
assert(nativeClient.includes("connectNative"), "native-client.js must own the native port");
assert(nativeClient.includes("chunk_id"), "native-client.js must reassemble chunked messages");
assert(
  nativeClient.includes("conversation_id") && nativeClient.includes("conversationId"),
  "native-client.js must send the window conversation_id in hello",
);

const css = readFileSync(join(extension, "panel.css"), "utf8");
for (const marker of [
  ".app-shell",
  ".transcript",
  ".transcript-wrap",
  ".jump-latest",
  ".compose-dock",
  ".attachment-chip",
  ".attachment-note",
  ".tabs-dialog",
  ".tab-row",
  ".tabs-progress",
  ".captured-card",
  ".captured-mode",
  ".captured-actions",
  ".captured-note",
  ".captured-failures",
  ".authority",
  ".authority-workspace",
  ".page-field",
  ".sheet",
  ".menu",
  ".menu-list",
  ".menu-list::before",
  ".markdown",
  ".md-code-head",
  ".mode-badge",
  ".history-banner",
  ".session-footer",
  ".setup",
  ".error-detail",
  ".send-note",
  ".message-status",
  ".message-actions",
  ".remote-busy",
]) {
  assert(css.includes(marker), `panel.css must style ${marker}`);
}
assert(
  css.includes(".authority-workspace") && css.includes("overflow-wrap: anywhere"),
  "the authority strip must wrap long workspace paths",
);
assert(
  css.includes("body.view-history .compose-dock"),
  "panel.css must hide the compose dock in history view",
);
assert(
  /\.topbar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*20;/s.test(css),
  "panel.css must stack the topbar above the transcript so the menu is clickable",
);
assert(
  css.includes("isolation: isolate"),
  "panel.css must isolate the menu popup surface",
);
assert(
  css.includes("min-height: 2.25rem"),
  "panel.css must keep full-size menu hit targets",
);
assert(
  css.includes("overflow-y: auto"),
  "panel.css must give the transcript its own scroll",
);

const optionsCss = readFileSync(join(extension, "options.css"), "utf8");
for (const marker of [
  ".settings-card",
  ".workspace-list",
  ".diagnostics-list",
  ".command-block",
  ".offline-setup",
  ".error-detail",
  ":focus-visible",
]) {
  assert(optionsCss.includes(marker), `options.css must style ${marker}`);
}

const viewState = readFileSync(join(extension, "view-state.js"), "utf8");
for (const marker of [
  "export function newSessionView",
  "export function workspaceSwitchView",
  "export function historyEntryView",
  "export function resetView",
  "export function sendGate",
  "export function pendingSendGate",
  "export function shouldClearComposer",
  "export function submissionActions",
  "export function stateApplies",
  "export function eventConversationApplies",
  "export function operationConversationApplies",
  "export const REMOTE_BUSY_REASON",
  "export function errorGuidance",
  "export function isNearBottom",
  "export const SUBMISSION_PENDING",
  "export const SUBMISSION_UNCONFIRMED",
]) {
  assert(viewState.includes(marker), `view-state.js must export ${marker}`);
}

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
  `extension v${manifest.version}: ${manifest.permissions.length} permissions, ID ${extensionID}, options page, protocol fixtures present`,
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
