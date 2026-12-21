import {createNativeClient, PROTOCOL_VERSION} from "./native-client.js";
import {errorGuidance} from "./view-state.js";

const WORKSPACE_STORAGE_PREFIX = "workspace:";

const ui = {
  status: document.getElementById("connection-status"),
  reconnect: document.getElementById("reconnect"),
  offlineSetup: document.getElementById("offline-setup"),
  offlineReconnect: document.getElementById("offline-reconnect"),
  error: document.getElementById("error"),
  errorText: document.getElementById("error-text"),
  errorDetail: document.getElementById("error-detail"),
  errorDetailText: document.getElementById("error-detail-text"),
  currentWorkspace: document.getElementById("current-workspace"),
  workspacesNote: document.getElementById("workspaces-note"),
  workspaceList: document.getElementById("workspace-list"),
  refreshWorkspaces: document.getElementById("refresh-workspaces"),
  diagnosticsMode: document.getElementById("diagnostics-mode"),
  diagnosticsCheck: document.getElementById("diagnostics-check"),
  diagnosticsNote: document.getElementById("diagnostics-note"),
  diagnosticsSummary: document.getElementById("diagnostics-summary"),
  diagnosticsList: document.getElementById("diagnostics-list"),
  hostVersion: document.getElementById("host-version"),
  protocolVersion: document.getElementById("protocol-version"),
  extensionVersion: document.getElementById("extension-version"),
};

let client = null;
let connected = false;
let windowId = 0;
let workspaces = [];
let selectedWorkspace = "";
let workspacesRequest = "";
let diagnosticsRequest = "";
let diagnosticsMode = "page";
let diagnosticsChecks = [];
let diagnosticsLoading = false;
let diagnosticsModeInitialized = false;

function setStatus(label, state) {
  ui.status.textContent = label;
  ui.status.dataset.state = state;
}

function showError(message, options = {}) {
  if (typeof options === "string") {
    options = {code: options};
  }
  const raw = String(message || "Something went wrong.");
  const code = String(options.code || "");
  const guidance = errorGuidance(code);
  const short = guidance?.message || raw;
  const detail = options.detail !== undefined
    ? String(options.detail || "")
    : guidance
      ? `${code}: ${raw}`
      : "";
  ui.errorText.textContent = short;
  ui.errorDetail.hidden = !detail;
  ui.errorDetail.open = false;
  ui.errorDetailText.textContent = detail;
  ui.error.hidden = false;
}

function clearError() {
  ui.error.hidden = true;
  ui.errorText.textContent = "";
  ui.errorDetail.hidden = true;
  ui.errorDetail.open = false;
  ui.errorDetailText.textContent = "";
}

function setControls() {
  ui.refreshWorkspaces.disabled = !connected;
  ui.diagnosticsMode.disabled = !connected;
  ui.diagnosticsCheck.disabled = !connected || diagnosticsLoading;
}

function connect() {
  if (client) {
    client.disconnect();
  }
  connected = false;
  workspacesRequest = "";
  diagnosticsRequest = "";
  diagnosticsLoading = false;
  setStatus("Connecting…", "connecting");
  setControls();
  client = createNativeClient({
    onMessage: handleMessage,
    onDisconnect: handleDisconnect,
    onError: showError,
  });
  try {
    if (!client.connect(0)) {
      client = null;
      handleDisconnect("could not send the protocol hello");
    }
  } catch (error) {
    client = null;
    handleDisconnect(error?.message || String(error));
  }
}

function handleDisconnect(error) {
  connected = false;
  workspacesRequest = "";
  diagnosticsRequest = "";
  diagnosticsLoading = false;
  client = null;
  setStatus("Offline", "offline");
  ui.offlineSetup.hidden = false;
  ui.hostVersion.textContent = "Offline";
  ui.workspacesNote.textContent = "Connect to load the host allowlist.";
  ui.diagnosticsNote.textContent = "Connect to run an environment check.";
  setControls();
  showError("The local Cake host is not available. Follow About & setup, then reconnect.", {
    detail: error ? String(error) : "",
  });
}

function handleMessage(message) {
  if (!message || typeof message !== "object") {
    return;
  }
  if (message.v !== PROTOCOL_VERSION) {
    showError(`The host speaks protocol ${message.v}; this extension speaks protocol ${PROTOCOL_VERSION}.`);
    return;
  }
  switch (message.type) {
    case "hello":
      connected = true;
      clearError();
      ui.offlineSetup.hidden = true;
      setStatus("Connected", "connected");
      ui.hostVersion.textContent = message.daemon_version
        ? `cake-chrome-host ${message.daemon_version}`
        : "cake-chrome-host";
      ui.protocolVersion.textContent = String(message.protocol_version || PROTOCOL_VERSION);
      setControls();
      requestWorkspaces();
      break;
    case "workspaces":
      if (message.request_id === workspacesRequest) {
        setWorkspaces(message.workspaces);
      }
      break;
    case "diagnostics":
      if (message.request_id === diagnosticsRequest) {
        setDiagnostics(message);
      }
      break;
    case "error":
      handleHostError(message);
      break;
    default:
      // Options requests only the allowlist and diagnostics. Event frames,
      // replay state, and session history are intentionally ignored.
      break;
  }
}

function handleHostError(message) {
  const requestID = String(message.request_id || "");
  const code = String(message.code || "");
  const text = String(message.message || code || "The host rejected the request.");
  if (requestID === workspacesRequest) {
    workspacesRequest = "";
    ui.workspacesNote.textContent = "Could not load the workspace allowlist.";
    showError(text, {code});
    return;
  }
  if (requestID === diagnosticsRequest) {
    diagnosticsRequest = "";
    diagnosticsLoading = false;
    setControls();
    if (code === "busy") {
      ui.diagnosticsNote.textContent =
        "Environment checks pause while Cake is running. Stop the turn in the panel and try again.";
      return;
    }
    ui.diagnosticsNote.textContent = "Could not check the environment.";
    showError(text, {code});
    return;
  }
  showError(text, {code});
}

function requestWorkspaces() {
  if (!connected) {
    setControls();
    return;
  }
  const requestID = crypto.randomUUID();
  workspacesRequest = requestID;
  ui.workspacesNote.textContent = "Loading the host workspace allowlist…";
  if (!client?.post({
    v: PROTOCOL_VERSION,
    type: "workspaces",
    request_id: requestID,
  })) {
    workspacesRequest = "";
  }
}

function setWorkspaces(value) {
  workspacesRequest = "";
  clearError();
  workspaces = Array.isArray(value)
    ? value
      .filter((workspace) => workspace && typeof workspace.path === "string" && workspace.path)
      .map((workspace) => ({
        path: workspace.path,
        name: String(workspace.name || workspace.path),
      }))
    : [];
  ui.workspacesNote.textContent = workspaces.length
    ? `${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"} in the host allowlist.`
    : "No project workspaces. Add one from a terminal; this page cannot edit the allowlist.";
  ui.workspaceList.hidden = !workspaces.length;
  renderWorkspaceList();
  renderDiagnosticsModes();
  renderCurrentWorkspace();
  chrome.storage.local.set({workspacesRevision: Date.now()}).catch(() => {});
}

function renderWorkspaceList() {
  ui.workspaceList.replaceChildren();
  for (const workspace of workspaces) {
    const item = document.createElement("li");
    item.className = "workspace-item";

    const copy = document.createElement("div");
    copy.className = "workspace-copy";
    const name = document.createElement("span");
    name.className = "workspace-name";
    name.textContent = workspace.name;
    const path = document.createElement("span");
    path.className = "workspace-path";
    path.textContent = workspace.path;
    path.title = workspace.path;
    copy.append(name, path);
    item.append(copy);

    if (workspace.path === selectedWorkspace) {
      const badge = document.createElement("span");
      badge.className = "current-badge";
      badge.textContent = "Current";
      item.append(badge);
    }

    const copyPath = document.createElement("button");
    copyPath.type = "button";
    copyPath.className = "copy-button";
    copyPath.textContent = "Copy path";
    copyPath.addEventListener("click", () => copyText(workspace.path, copyPath));
    item.append(copyPath);

    ui.workspaceList.append(item);
  }
}

function renderDiagnosticsModes() {
  const previous = ui.diagnosticsMode.value;
  const valid = (path) =>
    path === "" || workspaces.some((workspace) => workspace.path === path);
  ui.diagnosticsMode.replaceChildren();
  const page = document.createElement("option");
  page.value = "";
  page.textContent = "Page only";
  ui.diagnosticsMode.append(page);
  for (const workspace of workspaces) {
    const option = document.createElement("option");
    option.value = workspace.path;
    option.textContent = workspace.name;
    option.title = workspace.path;
    ui.diagnosticsMode.append(option);
  }
  let preferred = previous;
  if (!diagnosticsModeInitialized || !valid(previous)) {
    preferred = selectedWorkspace && valid(selectedWorkspace) ? selectedWorkspace : "";
    diagnosticsModeInitialized = true;
  }
  ui.diagnosticsMode.value = preferred;
}

function renderCurrentWorkspace() {
  if (!selectedWorkspace) {
    ui.currentWorkspace.textContent = "Current selection: Page only.";
    return;
  }
  const workspace = workspaces.find((item) => item.path === selectedWorkspace);
  ui.currentWorkspace.textContent = workspace
    ? `Current selection: ${workspace.name} — ${workspace.path}`
    : `Current selection: ${selectedWorkspace} (not in the host allowlist).`;
}

function requestDiagnostics() {
  if (!connected) {
    ui.diagnosticsNote.textContent = "Connect to run an environment check.";
    return;
  }
  const requestID = crypto.randomUUID();
  diagnosticsRequest = requestID;
  diagnosticsLoading = true;
  diagnosticsMode = ui.diagnosticsMode.value ? "project" : "page";
  diagnosticsChecks = [];
  ui.diagnosticsNote.textContent = "Checking the host, Cake, private env file, model, and credential…";
  ui.diagnosticsSummary.hidden = true;
  ui.diagnosticsSummary.textContent = "";
  ui.diagnosticsSummary.dataset.state = "";
  ui.diagnosticsList.hidden = true;
  ui.diagnosticsList.replaceChildren();
  setControls();
  const message = {
    v: PROTOCOL_VERSION,
    type: "diagnostics",
    request_id: requestID,
  };
  if (ui.diagnosticsMode.value) {
    message.workspace = ui.diagnosticsMode.value;
  }
  if (!client?.post(message)) {
    diagnosticsRequest = "";
    diagnosticsLoading = false;
    setControls();
  }
}

function setDiagnostics(message) {
  diagnosticsRequest = "";
  diagnosticsLoading = false;
  clearError();
  const report = message.diagnostics && typeof message.diagnostics === "object"
    ? message.diagnostics
    : {};
  diagnosticsMode = report.mode === "project" ? "project" : "page";
  diagnosticsChecks = Array.isArray(report.checks)
    ? report.checks
      .filter((check) => check && typeof check.id === "string" && check.id)
      .slice(0, 16)
      .map((check) => ({
        id: check.id,
        status: ["ok", "warn", "fail"].includes(check.status) ? check.status : "warn",
        summary: String(check.summary || ""),
        detail: String(check.detail || ""),
        action: String(check.action || ""),
      }))
    : [];
  renderDiagnostics();
  const status = overallDiagnosticStatus(diagnosticsChecks);
  const label = modeLabel(diagnosticsMode);
  if (status === "fail") {
    ui.diagnosticsNote.textContent = `${label} environment needs attention.`;
  } else if (status === "warn") {
    ui.diagnosticsNote.textContent = `${label} environment has warnings.`;
  } else {
    ui.diagnosticsNote.textContent = `${label} environment ready.`;
  }
  setControls();
}

function overallDiagnosticStatus(checks) {
  if (checks.some((check) => check.status === "fail")) {
    return "fail";
  }
  if (checks.some((check) => check.status === "warn")) {
    return "warn";
  }
  return "ok";
}

function diagnosticStatusLabel(status) {
  if (status === "fail") {
    return "Needs attention";
  }
  if (status === "warn") {
    return "Warning";
  }
  return "OK";
}

function diagnosticLabel(id) {
  const labels = {
    host: "Host",
    cake: "Cake",
    "cake-version": "Cake version",
    "env-file": "Private env file",
    model: "Model",
    credential: "Credential",
    approval: "Approval hook",
  };
  return labels[id] || id;
}

function modeLabel(mode) {
  return mode === "project" ? "Project" : "Page-only";
}

function renderDiagnostics() {
  ui.diagnosticsList.replaceChildren();
  if (!diagnosticsChecks.length) {
    ui.diagnosticsSummary.hidden = true;
    ui.diagnosticsList.hidden = true;
    return;
  }
  const overall = overallDiagnosticStatus(diagnosticsChecks);
  ui.diagnosticsSummary.hidden = false;
  ui.diagnosticsSummary.dataset.state = overall;
  ui.diagnosticsSummary.textContent = `${modeLabel(diagnosticsMode)} environment: ${diagnosticStatusLabel(overall)}`;
  ui.diagnosticsList.hidden = false;
  for (const check of diagnosticsChecks) {
    const item = document.createElement("li");
    item.className = "diagnostic";
    item.dataset.status = check.status;

    const head = document.createElement("div");
    head.className = "diagnostic-head";
    const label = document.createElement("span");
    label.className = "diagnostic-label";
    label.textContent = diagnosticLabel(check.id);
    const badge = document.createElement("span");
    badge.className = "diagnostic-status";
    badge.textContent = diagnosticStatusLabel(check.status);
    head.append(label, badge);
    item.append(head);

    if (check.summary) {
      const summary = document.createElement("p");
      summary.className = "diagnostic-summary-text";
      summary.textContent = check.summary;
      item.append(summary);
    }
    if (check.detail) {
      const detail = document.createElement("p");
      detail.className = "diagnostic-detail";
      detail.textContent = check.detail;
      item.append(detail);
    }
    if (check.action) {
      const action = document.createElement("p");
      action.className = "diagnostic-action";
      action.textContent = check.action;
      item.append(action);
    }
    ui.diagnosticsList.append(item);
  }
}

async function copyText(value, button) {
  const text = String(value || "");
  if (!text) {
    return;
  }
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
    button.dataset.copied = "true";
  } catch {
    showError("Could not copy to the clipboard. Select the text manually instead.");
    button.textContent = "Copy failed";
  }
  setTimeout(() => {
    button.textContent = label;
    delete button.dataset.copied;
  }, 1500);
}

function workspaceStorageKey() {
  return `${WORKSPACE_STORAGE_PREFIX}${String(windowId)}`;
}

async function loadWindowIdentity() {
  try {
    const current = await chrome.windows.getCurrent();
    if (Number.isInteger(current?.id)) {
      windowId = current.id;
      return;
    }
  } catch {
    // Fall through to the shared fallback scope.
  }
  windowId = 0;
}

async function loadSelection() {
  const key = workspaceStorageKey();
  try {
    const stored = await chrome.storage.session.get(key);
    selectedWorkspace = String(stored?.[key] || "");
  } catch {
    selectedWorkspace = "";
  }
  renderCurrentWorkspace();
}

ui.reconnect.addEventListener("click", connect);
ui.offlineReconnect.addEventListener("click", connect);
ui.refreshWorkspaces.addEventListener("click", requestWorkspaces);
ui.diagnosticsCheck.addEventListener("click", requestDiagnostics);
ui.diagnosticsMode.addEventListener("change", () => {
  diagnosticsChecks = [];
  diagnosticsRequest = "";
  diagnosticsLoading = false;
  ui.diagnosticsSummary.hidden = true;
  ui.diagnosticsSummary.textContent = "";
  ui.diagnosticsSummary.dataset.state = "";
  ui.diagnosticsList.hidden = true;
  ui.diagnosticsList.replaceChildren();
  ui.diagnosticsNote.textContent = "Choose Check environment to probe this mode.";
  setControls();
});
for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", () => copyText(button.dataset.copy, button));
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session") {
    return;
  }
  const key = workspaceStorageKey();
  if (!changes[key]) {
    return;
  }
  selectedWorkspace = String(changes[key].newValue || "");
  renderWorkspaceList();
  renderCurrentWorkspace();
});

async function init() {
  ui.extensionVersion.textContent = chrome.runtime.getManifest().version;
  ui.protocolVersion.textContent = String(PROTOCOL_VERSION);
  await loadWindowIdentity();
  await loadSelection();
  setControls();
  connect();
}

init();
