import {renderMarkdown} from "./markdown.js";

const HOST = "com.travisennis.cake_chrome";
const PROTOCOL_VERSION = 1;
const MAX_PAGE_TEXT = 60000;
const MAX_SELECTION = 20000;
const MAX_SESSIONS = 100;

const ui = {
  status: document.getElementById("status"),
  reconnect: document.getElementById("reconnect"),
  error: document.getElementById("error"),
  workspace: document.getElementById("workspace"),
  workspaceMode: document.getElementById("workspace-mode"),
  workspaceNote: document.getElementById("workspace-note"),
  refreshWorkspaces: document.getElementById("refresh-workspaces"),
  newSession: document.getElementById("new-session"),
  historyBanner: document.getElementById("history-banner"),
  historySession: document.getElementById("history-session"),
  historyCopy: document.getElementById("history-copy"),
  historyNew: document.getElementById("history-new"),
  diagnosticsNote: document.getElementById("diagnostics-note"),
  refreshDiagnostics: document.getElementById("refresh-diagnostics"),
  diagnosticsSummary: document.getElementById("diagnostics-summary"),
  diagnosticsList: document.getElementById("diagnostics-list"),
  sessions: document.getElementById("sessions"),
  sessionsNote: document.getElementById("sessions-note"),
  refreshSessions: document.getElementById("refresh-sessions"),
  loadSession: document.getElementById("load-session"),
  attach: document.getElementById("attach"),
  detach: document.getElementById("detach"),
  pageMeta: document.getElementById("page-meta"),
  pagePreview: document.getElementById("page-preview"),
  pageText: document.getElementById("page-text"),
  pageCount: document.getElementById("page-count"),
  selectionNote: document.getElementById("selection-note"),
  approvals: document.getElementById("approvals"),
  transcript: document.getElementById("transcript"),
  prompt: document.getElementById("prompt"),
  send: document.getElementById("send"),
  stop: document.getElementById("stop"),
  usage: document.getElementById("usage"),
};

let port = null;
let lastSeq = 0;
let viewStartSeq = 0;
let viewStartInitialized = false;
let attachedOnce = false;
let viewMode = "compose";
let hadHello = false;
let reconnectTimer = null;
let currentRequest = null;
let currentTurn = null;
let busy = false;
let workspaces = [];
let selectedWorkspace = "";
let currentWorkspace = "";
let sessions = [];
let sessionsRequest = "";
let sessionsMode = "";
let sessionsLoaded = false;
let sessionsLoading = false;
let diagnosticsRequest = "";
let diagnosticsMode = "";
let diagnosticsChecks = [];
let diagnosticsLoaded = false;
let diagnosticsLoading = false;
let replaying = false;
let replayRequest = null;
let replaySession = "";
let replayResumeCommand = "";
let attachedPage = null;
let assistantNode = null;
let assistantItem = null;
let assistantByItem = new Map();
let toolNodes = new Map();
let approvalCards = new Map();
let chunkBuffers = new Map();
let markdownFrame = 0;
let markdownPending = new Set();
let sawAssistantFinal = false;

function setStatus(label, state) {
  ui.status.textContent = label;
  ui.status.dataset.state = state;
}

function showError(message) {
  ui.error.textContent = message;
  ui.error.hidden = false;
}

function clearError() {
  ui.error.hidden = true;
  ui.error.textContent = "";
}

function setBusy(next) {
  busy = next;
  ui.stop.hidden = !next;
  ui.stop.disabled = !next;
  updateWorkspaceControls();
  updateSessionControls();
  updateDiagnosticsControls();
  updateDiagnosticsNote();
  updateSend();
}

function updateSend() {
  ui.send.disabled =
    busy || replaying || viewMode === "history" || !hadHello || !ui.prompt.value.trim();
}

function updateWorkspaceControls() {
  ui.workspace.disabled = busy || replaying || !hadHello;
  ui.refreshWorkspaces.disabled = busy || replaying || !hadHello;
  updateNewSession();
}

function updateNewSession() {
  ui.newSession.disabled = busy || replaying || !hadHello;
}

function setReplaying(next) {
  replaying = next;
  updateWorkspaceControls();
  updateSend();
  updateSessionControls();
  updateSessionsNote();
  updateDiagnosticsControls();
  updateDiagnosticsNote();
  updateHistoryBanner();
}

function saveWorkspaceSelection() {
  chrome.storage.local.set({workspace: selectedWorkspace}).catch(() => {});
}

async function loadWorkspaceSelection() {
  try {
    const stored = await chrome.storage.local.get("workspace");
    if (stored && stored.workspace !== undefined) {
      selectedWorkspace = String(stored.workspace || "");
      return;
    }
  } catch {
    selectedWorkspace = "";
    return;
  }
  try {
    const legacy = await chrome.storage.session.get("workspace");
    selectedWorkspace = String(legacy?.workspace || "");
    if (selectedWorkspace) {
      await chrome.storage.local.set({workspace: selectedWorkspace});
    }
    await chrome.storage.session.remove("workspace");
  } catch {
    selectedWorkspace = "";
  }
}

function saveViewStartSeq() {
  chrome.storage.local.set({viewStartSeq}).catch(() => {});
}

async function loadViewStartSeq() {
  try {
    const stored = await chrome.storage.local.get("viewStartSeq");
    if (Number.isInteger(stored?.viewStartSeq) && stored.viewStartSeq >= 0) {
      viewStartSeq = stored.viewStartSeq;
      lastSeq = viewStartSeq;
      viewStartInitialized = true;
      return;
    }
  } catch {
    // Fall through to the legacy session cursor.
  }
  try {
    const legacy = await chrome.storage.session.get("lastSeq");
    if (legacy && Object.prototype.hasOwnProperty.call(legacy, "lastSeq")) {
      viewStartSeq = Math.max(0, Number(legacy.lastSeq) || 0);
      lastSeq = viewStartSeq;
      viewStartInitialized = true;
      await chrome.storage.local.set({viewStartSeq});
      await chrome.storage.session.remove("lastSeq");
      return;
    }
  } catch {
    // A missing legacy cursor starts a fresh view.
  }
  viewStartSeq = 0;
  lastSeq = 0;
  viewStartInitialized = false;
}

function requestWorkspaces() {
  if (!hadHello) {
    return;
  }
  post({v: PROTOCOL_VERSION, type: "workspaces", request_id: crypto.randomUUID()});
}

function setWorkspaces(value) {
  if (!Array.isArray(value)) {
    return;
  }
  workspaces = value
    .filter((workspace) => workspace && typeof workspace.path === "string" && workspace.path)
    .map((workspace) => ({
      path: workspace.path,
      name: String(workspace.name || workspace.path),
    }));
  renderWorkspaces();
}

function renderWorkspaces() {
  const previous = selectedWorkspace || ui.workspace.value;
  ui.workspace.replaceChildren();
  const pageOnly = document.createElement("option");
  pageOnly.value = "";
  pageOnly.textContent = "Page only";
  ui.workspace.append(pageOnly);
  for (const workspace of workspaces) {
    const option = document.createElement("option");
    option.value = workspace.path;
    option.textContent = workspace.name;
    option.title = workspace.path;
    ui.workspace.append(option);
  }
  selectedWorkspace = workspaces.some((workspace) => workspace.path === previous)
    ? previous
    : "";
  ui.workspace.value = selectedWorkspace;
  saveWorkspaceSelection();
  renderWorkspaceMode();
  if (previous !== selectedWorkspace) {
    resetSessions();
    beginNewView({focus: false});
  }
  requestSessions();
  requestDiagnostics();
}

function renderWorkspaceMode() {
  const selected = workspaces.find((workspace) => workspace.path === selectedWorkspace);
  ui.workspaceMode.textContent = selected ? "Project · tools on" : "Page only";
  ui.workspaceMode.dataset.mode = selected ? "project" : "page";
  ui.workspaceMode.title = selected
    ? selected.path
    : "Page-only mode: no tools or project configuration.";
  renderWorkspaceNote();
  updateEmptyState();
}

function renderWorkspaceNote() {
  if (!workspaces.length) {
    ui.workspaceNote.hidden = false;
    ui.workspaceNote.textContent =
      "No project workspaces. Add one with: cake-chrome-host workspace add <path>";
    return;
  }
  ui.workspaceNote.hidden = true;
  ui.workspaceNote.textContent = "";
}

function emptyStateText() {
  const selected = workspaces.find((workspace) => workspace.path === selectedWorkspace);
  if (selected) {
    return `New project session in ${selected.name}. Ask Cake anything; tool use needs approval.`;
  }
  return "Page-only session. Attach this page for context, then ask Cake.";
}

function updateEmptyState() {
  const empty = ui.transcript.querySelector(".empty");
  if (empty) {
    empty.textContent = emptyStateText();
  }
}

function updateHistoryBanner() {
  const history = viewMode === "history";
  ui.historyBanner.hidden = !history;
  if (!history) {
    return;
  }
  ui.historySession.textContent = replaySession ? shortSession(replaySession) : "";
  ui.historySession.title = replaySession;
  const command = replayResumeCommand;
  ui.historyCopy.disabled = !command;
  if (command) {
    ui.historyCopy.dataset.resumeCommand = command;
    ui.historyCopy.title = command;
  } else {
    delete ui.historyCopy.dataset.resumeCommand;
    ui.historyCopy.title = "Loading the saved session…";
  }
}

function setViewMode(next) {
  viewMode = next === "live" ? "live" : next === "history" ? "history" : "compose";
  document.body.classList.toggle("view-history", viewMode === "history");
  updateHistoryBanner();
  updateSend();
  updateNewSession();
}

function beginNewView({focus = true} = {}) {
  clearApprovals();
  clearError();
  clearTranscript(emptyStateText());
  ui.usage.textContent = "";
  currentTurn = null;
  currentRequest = null;
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  sawAssistantFinal = false;
  currentWorkspace = selectedWorkspace;
  viewStartSeq = Math.max(0, lastSeq);
  viewStartInitialized = true;
  saveViewStartSeq();
  setReplaying(false);
  setBusy(false);
  setViewMode("compose");
  if (focus) {
    ui.prompt.focus();
  }
}

function updateSessionControls() {
  const unavailable = !hadHello || busy || replaying;
  ui.sessions.disabled = unavailable || !sessions.length;
  ui.refreshSessions.disabled = !hadHello || busy || replaying;
  ui.loadSession.disabled = unavailable || !ui.sessions.value;
}

function updateSessionsNote() {
  if (!hadHello) {
    ui.sessionsNote.textContent = "Connect to list sessions.";
    return;
  }
  if (replaying) {
    ui.sessionsNote.textContent = "Loading a session through cake replay…";
    return;
  }
  if (sessionsLoading) {
    ui.sessionsNote.textContent = "Loading sessions for this workspace…";
    return;
  }
  if (busy) {
    ui.sessionsNote.textContent = "Sessions are available when Cake is idle.";
    return;
  }
  if (!sessionsLoaded) {
    ui.sessionsNote.textContent = "Choose Refresh to list sessions.";
    return;
  }
  if (!sessions.length) {
    ui.sessionsNote.textContent = "No sessions for this workspace.";
    return;
  }
  const where = sessionsMode === "project" ? "this project" : "the page-only workspace";
  const noun = sessions.length === 1 ? "session" : "sessions";
  ui.sessionsNote.textContent = `${formatNumber(sessions.length)} ${noun} in ${where}. View is read-only; continue in terminal to resume.`;
}

function updateDiagnosticsControls() {
  ui.refreshDiagnostics.disabled = !hadHello || diagnosticsLoading || busy || replaying;
}

function modeLabel(mode) {
  return mode === "project" ? "Project" : "Page-only";
}

function updateDiagnosticsNote() {
  if (!hadHello) {
    ui.diagnosticsNote.textContent = "Connect to check the GUI environment.";
    return;
  }
  if (diagnosticsLoading) {
    ui.diagnosticsNote.textContent = "Checking the host, Cake, private env file, model, and credential…";
    return;
  }
  if (busy || replaying) {
    ui.diagnosticsNote.textContent = "Environment checks pause while Cake is running.";
    return;
  }
  if (!diagnosticsLoaded) {
    ui.diagnosticsNote.textContent = "Check the host, Cake, private env file, model, and credential.";
    return;
  }
  const status = overallDiagnosticStatus(diagnosticsChecks);
  const label = modeLabel(diagnosticsMode);
  if (status === "fail") {
    ui.diagnosticsNote.textContent = `${label} environment needs attention.`;
  } else if (status === "warn") {
    ui.diagnosticsNote.textContent = `${label} environment has warnings.`;
  } else {
    ui.diagnosticsNote.textContent = `${label} environment ready.`;
  }
}

function resetDiagnostics() {
  diagnosticsRequest = "";
  diagnosticsMode = "";
  diagnosticsChecks = [];
  diagnosticsLoaded = false;
  diagnosticsLoading = false;
  ui.diagnosticsSummary.hidden = true;
  ui.diagnosticsSummary.textContent = "";
  ui.diagnosticsSummary.dataset.state = "";
  ui.diagnosticsList.hidden = true;
  ui.diagnosticsList.replaceChildren();
  updateDiagnosticsNote();
  updateDiagnosticsControls();
}

function requestDiagnostics() {
  if (!hadHello) {
    updateDiagnosticsNote();
    updateDiagnosticsControls();
    return;
  }
  if (busy || replaying) {
    updateDiagnosticsNote();
    updateDiagnosticsControls();
    return;
  }
  const requestID = crypto.randomUUID();
  diagnosticsRequest = requestID;
  diagnosticsMode = selectedWorkspace ? "project" : "page";
  diagnosticsChecks = [];
  diagnosticsLoaded = false;
  diagnosticsLoading = true;
  ui.diagnosticsSummary.hidden = true;
  ui.diagnosticsList.hidden = true;
  ui.diagnosticsList.replaceChildren();
  const message = {
    v: PROTOCOL_VERSION,
    type: "diagnostics",
    request_id: requestID,
  };
  if (selectedWorkspace) {
    message.workspace = selectedWorkspace;
  }
  if (!post(message)) {
    diagnosticsRequest = "";
    diagnosticsLoading = false;
  }
  updateDiagnosticsNote();
  updateDiagnosticsControls();
}

function setDiagnosticsMessage(message) {
  diagnosticsRequest = "";
  diagnosticsLoading = false;
  diagnosticsLoaded = true;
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
  updateDiagnosticsNote();
  updateDiagnosticsControls();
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

function renderDiagnostics() {
  ui.diagnosticsList.replaceChildren();
  if (!diagnosticsLoaded) {
    ui.diagnosticsSummary.hidden = true;
    ui.diagnosticsList.hidden = true;
    return;
  }
  const overall = overallDiagnosticStatus(diagnosticsChecks);
  ui.diagnosticsSummary.hidden = false;
  ui.diagnosticsSummary.dataset.state = overall;
  ui.diagnosticsSummary.textContent = `${modeLabel(diagnosticsMode)} environment: ${diagnosticStatusLabel(overall)}`;
  if (!diagnosticsChecks.length) {
    ui.diagnosticsList.hidden = true;
    return;
  }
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

function maybeRefreshDiagnostics(text) {
  if (/environment variable|credential|private environment|api key/i.test(String(text || ""))) {
    requestDiagnostics();
  }
}

function resetSessions() {
  sessions = [];
  sessionsRequest = "";
  sessionsMode = "";
  sessionsLoaded = false;
  sessionsLoading = false;
  ui.sessions.replaceChildren();
  const option = document.createElement("option");
  option.value = "";
  option.textContent = "No sessions loaded";
  ui.sessions.append(option);
  ui.sessions.value = "";
  updateSessionsNote();
  updateSessionControls();
}

function requestSessions() {
  if (!hadHello || busy || replaying) {
    updateSessionsNote();
    updateSessionControls();
    return;
  }
  sessionsLoading = true;
  const requestID = crypto.randomUUID();
  sessionsRequest = requestID;
  const message = {
    v: PROTOCOL_VERSION,
    type: "sessions",
    request_id: requestID,
  };
  if (selectedWorkspace) {
    message.workspace = selectedWorkspace;
  }
  if (!post(message)) {
    sessionsRequest = "";
    sessionsLoading = false;
  }
  updateSessionsNote();
  updateSessionControls();
}

function setSessionsMessage(message) {
  sessionsRequest = "";
  sessionsLoading = false;
  sessionsLoaded = true;
  sessionsMode = message.mode === "project" ? "project" : "page";
  const value = Array.isArray(message.sessions) ? message.sessions : [];
  sessions = value
    .filter((session) => session && typeof session.session_id === "string" && session.session_id)
    .slice(0, MAX_SESSIONS)
    .map((session) => ({
      session_id: session.session_id,
      timestamp: String(session.timestamp || ""),
      first_prompt: String(session.first_prompt || ""),
    }));
  renderSessions();
  updateSessionsNote();
}

function renderSessions() {
  const previous = ui.sessions.value;
  ui.sessions.replaceChildren();
  if (!sessions.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No sessions in this workspace";
    ui.sessions.append(option);
  } else {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a session…";
    ui.sessions.append(placeholder);
    for (const session of sessions) {
      const option = document.createElement("option");
      const prompt = session.first_prompt.trim() || "Untitled session";
      option.value = session.session_id;
      option.textContent = `${formatSessionTime(session.timestamp)} — ${shorten(prompt, 90)}`;
      option.title = `${session.session_id}\n${session.timestamp}\n${prompt}`;
      ui.sessions.append(option);
    }
  }
  ui.sessions.value = sessions.some((session) => session.session_id === previous) ? previous : "";
  updateSessionControls();
}

function formatSessionTime(value) {
  const raw = String(value || "");
  const date = new Date(raw);
  if (!raw || Number.isNaN(date.getTime())) {
    return raw || "Unknown time";
  }
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function shorten(value, limit) {
  const chars = [...String(value || "")];
  return chars.length <= limit ? chars.join("") : `${chars.slice(0, limit).join("")}…`;
}

function loadSelectedSession() {
  const sessionID = ui.sessions.value;
  if (!sessionID || busy || replaying || !hadHello) {
    return;
  }
  const requestID = crypto.randomUUID();
  replayRequest = requestID;
  replaySession = sessionID;
  replayResumeCommand = "";
  currentTurn = null;
  currentRequest = null;
  clearApprovals();
  setReplaying(true);
  setStatus("Loading session…", "streaming");
  const message = {
    v: PROTOCOL_VERSION,
    type: "replay",
    request_id: requestID,
    session_id: sessionID,
  };
  if (selectedWorkspace) {
    message.workspace = selectedWorkspace;
  }
  if (!post(message)) {
    replayRequest = null;
    replaySession = "";
    setReplaying(false);
    setStatus("Connected", "connected");
  }
}

function connect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (port) {
    try {
      port.disconnect();
    } catch {
      // The old port is already gone.
    }
    port = null;
  }
  hadHello = false;
  chunkBuffers.clear();
  setStatus("Connecting…", "connecting");
  let next;
  try {
    next = chrome.runtime.connectNative(HOST);
  } catch (error) {
    hostUnavailable(error);
    return;
  }
  port = next;
  port.onMessage.addListener(handleNativeMessage);
  port.onDisconnect.addListener(handleDisconnect);
  post({
    v: PROTOCOL_VERSION,
    type: "hello",
    last_seq: attachedOnce ? lastSeq : viewStartSeq,
  });
}

function post(message) {
  if (!port) {
    showError("The local host is not connected.");
    return false;
  }
  try {
    port.postMessage(message);
    return true;
  } catch (error) {
    showError(`Could not send to the local host: ${error.message || error}`);
    return false;
  }
}

function hostUnavailable(error) {
  port = null;
  hadHello = false;
  setBusy(false);
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  resetSessions();
  resetDiagnostics();
  setStatus("Offline", "offline");
  const detail = error?.message ? ` (${error.message})` : "";
  updateWorkspaceControls();
  showError(
    `The local Cake host is not available${detail}. Build it with \`just build\` and install the native-messaging manifest; see packaging/README.md.`,
  );
}

function handleDisconnect() {
  const error = chrome.runtime.lastError?.message || "";
  const wasConnected = hadHello;
  const wasReplaying = replaying;
  port = null;
  hadHello = false;
  chunkBuffers.clear();
  disableApprovals("Host disconnected. Reconnect to answer.");
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  resetSessions();
  resetDiagnostics();
  updateWorkspaceControls();
  setStatus("Offline", "offline");
  if (busy) {
    setBusy(false);
    addSystem("The host disconnected while Cake was running.");
  }
  if (wasReplaying) {
    addSystem("The host disconnected while loading the session.");
  }
  if (wasConnected) {
    showError(`The local host disconnected${error ? `: ${error}` : ""}. Reconnecting…`);
    scheduleReconnect();
  } else {
    showError(
      `The local host could not be reached${error ? `: ${error}` : ""}. Build it with \`just build\` and install the native-messaging manifest; see packaging/README.md.`,
    );
  }
}

function scheduleReconnect() {
  if (reconnectTimer) {
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 1500);
}

function handleNativeMessage(message) {
  if (!message || typeof message !== "object") {
    return;
  }
  if (message.type === "chunk") {
    handleChunk(message);
    return;
  }
  if (message.v !== PROTOCOL_VERSION) {
    showError(`The host speaks protocol ${message.v}; this extension speaks protocol ${PROTOCOL_VERSION}.`);
    return;
  }
  switch (message.type) {
    case "hello":
      hadHello = true;
      attachedOnce = true;
      if (!viewStartInitialized) {
        const latest = Number(message.latest_seq);
        viewStartSeq = Number.isInteger(latest) && latest >= 0 ? latest : lastSeq;
        lastSeq = viewStartSeq;
        viewStartInitialized = true;
        saveViewStartSeq();
      }
      clearError();
      setStatus("Connected", "connected");
      updateWorkspaceControls();
      updateDiagnosticsControls();
      updateDiagnosticsNote();
      updateSend();
      requestWorkspaces();
      break;
    case "workspaces":
      setWorkspaces(message.workspaces);
      break;
    case "sessions":
      if (message.request_id === sessionsRequest) {
        setSessionsMessage(message);
      }
      break;
    case "diagnostics":
      if (message.request_id === diagnosticsRequest) {
        setDiagnosticsMessage(message);
      }
      break;
    case "approval.pending":
      for (const event of message.events || []) {
        addApprovalRequest(event);
      }
      break;
    case "pong":
      break;
    case "error":
      const requestID = String(message.request_id || "");
      const diagnosticsRefresh = requestID && requestID === diagnosticsRequest;
      if (!(diagnosticsRefresh && message.code === "busy")) {
        showError(message.message || message.code || "The host rejected the request.");
      }
      if (requestID && requestID === sessionsRequest) {
        resetSessions();
      }
      if (diagnosticsRefresh) {
        diagnosticsRequest = "";
        diagnosticsLoading = false;
        updateDiagnosticsNote();
        updateDiagnosticsControls();
      }
      if (replayRequest && requestID === replayRequest) {
        replayRequest = null;
        replaySession = "";
        replayResumeCommand = "";
        setReplaying(false);
        setStatus("Connected", "connected");
      }
      if (
        (message.code === "busy" || message.code === "no_active_turn") &&
        (!currentTurn || requestID === currentRequest)
      ) {
        setBusy(false);
      }
      if (String(message.code || "").startsWith("approval_") && message.request_id) {
        settleApproval(message.request_id, "deny", message.message || message.code);
      }
      if (
        [
          "workspace_not_allowed",
          "workspaces_unavailable",
          "sessions_unavailable",
          "session_not_found",
          "environment_unavailable",
          "approval_unavailable",
          "invalid_message",
        ].includes(message.code) &&
        !currentTurn
      ) {
        currentRequest = null;
        setBusy(false);
        setStatus("Connected", "connected");
      }
      if (message.code === "workspace_not_allowed") {
        requestWorkspaces();
      }
      if (message.code === "workspaces_unavailable") {
        setWorkspaces([]);
      }
      if (message.code === "environment_unavailable" || message.code === "approval_unavailable") {
        requestDiagnostics();
      }
      break;
    case "reset":
      resetStream(message);
      break;
    case "event":
      if (!message.event || !Number.isInteger(message.seq) || message.seq <= lastSeq) {
        return;
      }
      lastSeq = message.seq;
      applyEvent(message.event);
      break;
    default:
      break;
  }
}

function resetStream(message) {
  const nextViewMode = viewMode === "history" ? "compose" : viewMode;
  lastSeq = Math.max(0, Number(message.oldest_seq || 0) - 1);
  viewStartSeq = lastSeq;
  viewStartInitialized = true;
  saveViewStartSeq();
  chunkBuffers.clear();
  clearApprovals();
  clearTranscript();
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  setViewMode(nextViewMode);
  addSystem("The host trimmed older events; showing the retained stream.");
  currentTurn = null;
  currentRequest = null;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  setBusy(false);
  setStatus("Connected", "connected");
}

function handleChunk(message) {
  if (
    typeof message.chunk_id !== "string" ||
    !Number.isInteger(message.index) ||
    !Number.isInteger(message.count) ||
    typeof message.data !== "string"
  ) {
    return;
  }
  if (message.index < 0 || message.count < 1 || message.index >= message.count) {
    return;
  }
  let buffer = chunkBuffers.get(message.chunk_id);
  if (!buffer || buffer.count !== message.count) {
    buffer = {count: message.count, parts: new Array(message.count), received: 0};
    chunkBuffers.set(message.chunk_id, buffer);
  }
  if (buffer.parts[message.index]) {
    return;
  }
  buffer.parts[message.index] = base64Bytes(message.data);
  buffer.received += 1;
  if (buffer.received !== buffer.count) {
    return;
  }
  chunkBuffers.delete(message.chunk_id);
  const total = buffer.parts.reduce((sum, part) => sum + part.length, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of buffer.parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  try {
    handleNativeMessage(JSON.parse(new TextDecoder().decode(combined)));
  } catch (error) {
    showError(`Could not read a chunked host message: ${error.message || error}`);
  }
}

function base64Bytes(value) {
  const raw = atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    bytes[index] = raw.charCodeAt(index);
  }
  return bytes;
}

function applyEvent(event) {
  switch (event.type) {
    case "turn.accepted":
      finishPendingApprovals("Previous turn ended.");
      currentTurn = event.turn_id || null;
      currentRequest = event.request_id || currentRequest;
      currentWorkspace = String(event.workspace || "");
      if (event.mode === "project") {
        const workspace = workspaces.find((item) => item.path === currentWorkspace);
        addSystem(`Project workspace: ${workspace?.name || currentWorkspace}`);
      }
      sawAssistantFinal = false;
      setBusy(true);
      setStatus("Starting Cake…", "streaming");
      break;
    case "turn.started":
      currentTurn = event.turn_id || currentTurn;
      setStatus("Streaming", "streaming");
      if (event.model || event.model_config) {
        addSystem(`Model: ${event.model_config || event.model}`);
      }
      break;
    case "assistant.delta":
      appendDelta(event);
      break;
    case "assistant.message":
      finalMessage(event);
      break;
    case "assistant.aborted":
      abortMessage(event);
      break;
    case "tool.call":
      addToolCall(event);
      break;
    case "tool.output":
      updateToolOutput(event);
      break;
    case "usage":
      showUsage(event);
      break;
    case "approval.request":
      addApprovalRequest(event);
      break;
    case "approval.resolved":
      settleApproval(event.approval_id, event.decision, event.reason);
      break;
    case "session.replay.started":
      startSessionReplay(event);
      break;
    case "session.message":
      addSessionMessage(event);
      break;
    case "session.tool_call":
      addToolCall(event);
      break;
    case "session.tool_output":
      updateToolOutput(event);
      break;
    case "session.replay.completed":
      completeSessionReplay(event);
      break;
    case "session.replay.failed":
      failSessionReplay(event);
      break;
    case "turn.completed":
      completeTurn(event);
      break;
    case "turn.failed":
      failTurn(event);
      break;
    default:
      break;
  }
}

function appendDelta(event) {
  const text = String(event.text || "");
  if (!text) {
    return;
  }
  const item = event.item_id || null;
  let node = item ? assistantByItem.get(item) : assistantNode;
  if (!node || (item && assistantItem && item !== assistantItem && node === assistantNode)) {
    node = addMessage("assistant", "Cake", "");
    assistantNode = node;
    assistantItem = item;
    if (item) {
      assistantByItem.set(item, node);
    }
  }
  node.text += text;
  scheduleMarkdown(node);
  scrollToBottom();
}

function finalMessage(event) {
  const text = String(event.text || "");
  const item = event.item_id || null;
  let node = item ? assistantByItem.get(item) : assistantNode;
  if (!node) {
    node = addMessage("assistant", "Cake", "");
    assistantNode = node;
    if (item) {
      assistantByItem.set(item, node);
    }
  }
  node.text = text;
  renderMarkdownNode(node);
  assistantItem = item;
  sawAssistantFinal = true;
  scrollToBottom();
}

function abortMessage(event) {
  const item = event.item_id || assistantItem;
  const node = item ? assistantByItem.get(item) : assistantNode;
  if (node) {
    node.root.remove();
  }
  if (item) {
    assistantByItem.delete(item);
  }
  if (node === assistantNode) {
    assistantNode = null;
    assistantItem = null;
  }
}

function addToolCall(event) {
  const details = document.createElement("details");
  details.className = "tool";
  const summary = document.createElement("summary");
  summary.textContent = `Tool: ${event.name || "unknown"}`;
  details.append(summary);
  if (event.arguments) {
    const pre = document.createElement("pre");
    pre.textContent = event.arguments;
    details.append(pre);
  }
  ui.transcript.append(details);
  if (event.call_id) {
    toolNodes.set(event.call_id, details);
  }
  scrollToBottom();
}

function updateToolOutput(event) {
  let details = event.call_id ? toolNodes.get(event.call_id) : null;
  if (!details) {
    details = document.createElement("details");
    details.className = "tool";
    const summary = document.createElement("summary");
    summary.textContent = "Tool output";
    details.append(summary);
    ui.transcript.append(details);
  }
  const pre = document.createElement("pre");
  pre.textContent = String(event.output || "");
  details.append(pre);
  scrollToBottom();
}

function showUsage(event) {
  const parts = [];
  if (Number.isFinite(event.input_tokens)) {
    parts.push(`${formatNumber(event.input_tokens)} in`);
  }
  if (Number.isFinite(event.output_tokens)) {
    parts.push(`${formatNumber(event.output_tokens)} out`);
  }
  if (Number.isFinite(event.remaining_context_tokens)) {
    parts.push(`${formatNumber(event.remaining_context_tokens)} left`);
  } else if (Number.isFinite(event.context_window)) {
    parts.push(`window ${formatNumber(event.context_window)}`);
  }
  if (parts.length) {
    ui.usage.textContent = parts.join(" · ");
  }
}

function addApprovalRequest(event) {
  const id = String(event.approval_id || "");
  if (!id) {
    return;
  }
  const existing = approvalCards.get(id);
  if (existing) {
    existing.event = event;
    if (!existing.resolved) {
      existing.allow.disabled = false;
      existing.deny.disabled = false;
      startApprovalCountdown(existing);
    }
    ui.approvals.hidden = false;
    return;
  }

  const root = document.createElement("section");
  root.className = "approval";
  root.dataset.state = "pending";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Tool approval required");

  const head = document.createElement("div");
  head.className = "approval-head";
  const title = document.createElement("h3");
  title.textContent = "Approval required";
  const tool = document.createElement("span");
  tool.className = "approval-tool";
  tool.textContent = String(event.tool_name || "tool");
  head.append(title, tool);

  const note = document.createElement("p");
  note.className = "approval-note";
  const workspacePath = String(event.workspace || currentWorkspace || "");
  const workspace = workspaces.find((item) => item.path === workspacePath);
  note.textContent = `Cake wants to use this tool in ${workspace?.name || workspacePath || "the project workspace"}.`;
  if (event.call_id) {
    note.textContent += ` Call ${event.call_id}.`;
  }

  const input = document.createElement("pre");
  input.className = "approval-input";
  input.textContent = formatApprovalInput(event.tool_input);

  const actions = document.createElement("div");
  actions.className = "approval-actions";
  const allow = document.createElement("button");
  allow.type = "button";
  allow.className = "approval-allow";
  allow.textContent = "Allow once";
  const deny = document.createElement("button");
  deny.type = "button";
  deny.className = "approval-deny danger";
  deny.textContent = "Deny";
  const countdown = document.createElement("span");
  countdown.className = "approval-countdown";
  const result = document.createElement("span");
  result.className = "approval-result";
  result.hidden = true;
  actions.append(allow, deny, countdown, result);
  root.append(head, note, input, actions);

  const card = {
    id,
    root,
    allow,
    deny,
    countdown,
    result,
    event,
    resolved: false,
    timer: null,
  };
  allow.addEventListener("click", () => answerApproval(card, "allow"));
  deny.addEventListener("click", () => answerApproval(card, "deny"));
  approvalCards.set(id, card);
  ui.approvals.append(root);
  ui.approvals.hidden = false;
  setStatus("Approval needed", "streaming");
  startApprovalCountdown(card);
  scrollToBottom();
}

function formatApprovalInput(value) {
  const raw = String(value || "");
  if (!raw.trim()) {
    return "No arguments";
  }
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function approvalDeadline(event) {
  const parsed = Date.parse(String(event.expires_at || ""));
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  const timeout = Number(event.timeout_ms);
  return Date.now() + (timeout > 0 ? timeout : 45000);
}

function startApprovalCountdown(card) {
  if (card.timer) {
    clearInterval(card.timer);
  }
  const deadline = approvalDeadline(card.event);
  const tick = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      card.countdown.textContent = "Timed out; waiting for host";
      card.allow.disabled = true;
      card.deny.disabled = true;
      if (card.timer) {
        clearInterval(card.timer);
        card.timer = null;
      }
      return;
    }
    card.countdown.textContent = `Denies in ${Math.ceil(remaining / 1000)}s`;
  };
  tick();
  card.timer = setInterval(tick, 500);
}

function answerApproval(card, decision) {
  if (card.resolved) {
    return;
  }
  card.allow.disabled = true;
  card.deny.disabled = true;
  card.countdown.textContent = "Sending…";
  if (!post({
    v: PROTOCOL_VERSION,
    type: "approval",
    approval_id: card.id,
    decision,
  })) {
    card.allow.disabled = false;
    card.deny.disabled = false;
    card.countdown.textContent = "Not sent";
  }
}

function settleApproval(id, decision, reason) {
  const card = approvalCards.get(String(id || ""));
  if (!card || card.resolved) {
    return;
  }
  card.resolved = true;
  if (card.timer) {
    clearInterval(card.timer);
    card.timer = null;
  }
  const state = ["allow", "deny", "timeout"].includes(decision) ? decision : "deny";
  card.root.dataset.state = state;
  card.allow.hidden = true;
  card.deny.hidden = true;
  card.countdown.hidden = true;
  card.result.hidden = false;
  if (state === "allow") {
    card.result.textContent = "Allowed once. Cake continued.";
  } else if (state === "timeout") {
    card.result.textContent = "Denied: no answer before the timeout.";
  } else {
    card.result.textContent = "Denied.";
  }
  const detail = String(reason || "").trim();
  if (detail && state !== "allow" && !detail.startsWith("Denied")) {
    card.result.textContent += ` ${detail}`;
  }
  if (busy) {
    const pending = [...approvalCards.values()].some((item) => !item.resolved);
    setStatus(pending ? "Approval needed" : "Streaming", "streaming");
  }
}

function disableApprovals(reason) {
  for (const card of approvalCards.values()) {
    if (card.resolved) {
      continue;
    }
    if (card.timer) {
      clearInterval(card.timer);
      card.timer = null;
    }
    card.allow.disabled = true;
    card.deny.disabled = true;
    card.countdown.textContent = reason;
  }
}

function finishPendingApprovals(reason) {
  for (const card of approvalCards.values()) {
    if (!card.resolved) {
      settleApproval(card.id, "deny", reason);
    }
  }
}

function clearApprovals() {
  for (const card of approvalCards.values()) {
    if (card.timer) {
      clearInterval(card.timer);
    }
  }
  approvalCards.clear();
  ui.approvals.replaceChildren();
  ui.approvals.hidden = true;
}

function startSessionReplay(event) {
  replayRequest = null;
  replaySession = String(event.session_id || "");
  replayResumeCommand = String(event.resume_command || "");
  currentTurn = null;
  currentRequest = null;
  currentWorkspace = String(event.workspace || currentWorkspace);
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  sawAssistantFinal = false;
  ui.usage.textContent = "";
  clearApprovals();
  // The event handler advances lastSeq before applying this event, so keep
  // the replay-started event itself in the persisted view.
  viewStartSeq = Math.max(0, lastSeq - 1);
  viewStartInitialized = true;
  saveViewStartSeq();
  clearTranscript();
  setViewMode("history");
  const workspace = workspaces.find((item) => item.path === currentWorkspace);
  const where = event.mode === "project" ? workspace?.name || currentWorkspace : "the page-only workspace";
  addSystem(`Session ${shortSession(replaySession)} — ${where}`);
  setReplaying(true);
  setStatus("Loading session…", "streaming");
}

function addSessionMessage(event) {
  const text = String(event.text || "");
  if (!text) {
    return;
  }
  if (event.role === "user") {
    addMessage("user", "You", text);
  } else if (event.role === "assistant") {
    const node = addMessage("assistant", "Cake", "");
    node.text = text;
    renderMarkdownNode(node);
  }
}

function completeSessionReplay(event) {
  if (event.session_id) {
    replaySession = String(event.session_id);
  }
  if (event.resume_command) {
    replayResumeCommand = String(event.resume_command);
  }
  if (!replayResumeCommand && replaySession) {
    replayResumeCommand = fallbackResumeCommand(replaySession);
  }
  setReplaying(false);
  setStatus("Connected", "connected");
  if (!sessionsLoaded) {
    requestSessions();
  }
}

function failSessionReplay(event) {
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  setViewMode("compose");
  setStatus("Connected", "connected");
  const message = String(event.error || "cake replay failed.");
  showError(`Could not load the session: ${message}`);
  addSystem(`Could not load the session: ${message}`);
  if (!sessionsLoaded) {
    requestSessions();
  }
}

function completeTurn(event) {
  finishPendingApprovals("Turn ended before an answer.");
  setBusy(false);
  setStatus("Connected", "connected");
  const interrupted = event.subtype === "interrupted" || event.error === "stopped by user";
  const elapsed = Number.isFinite(event.duration_ms)
    ? ` in ${(event.duration_ms / 1000).toFixed(1)}s`
    : "";
  let footerLabel = "Done";
  if (interrupted) {
    footerLabel = "Stopped";
    addSystem("Stopped.");
  } else if (event.is_error) {
    footerLabel = "Failed";
    showError(event.error || `Cake finished with ${event.subtype || "an error"}.`);
    addSystem(`Cake finished with ${event.subtype || "an error"}.`);
  } else if (!sawAssistantFinal && event.result) {
    finalMessage({text: event.result, item_id: null});
  }
  if (Array.isArray(event.permission_denials) && event.permission_denials.length) {
    addSystem(`Permission denials: ${event.permission_denials.join(", ")}`);
  }
  if (event.session_id) {
    const command = event.resume_command || fallbackResumeCommand(event.session_id);
    addSessionFooter(footerLabel, elapsed, event.session_id, command);
  } else {
    addSystem(`${footerLabel}${elapsed}.`);
  }
  currentTurn = null;
  currentRequest = null;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  requestSessions();
  if (event.is_error) {
    maybeRefreshDiagnostics(event.error || event.subtype || "");
  }
}

function failTurn(event) {
  finishPendingApprovals("Turn ended before an answer.");
  setBusy(false);
  setStatus("Connected", "connected");
  const message = event.error || "Cake failed.";
  showError(message);
  addSystem(`Cake failed: ${message}`);
  currentTurn = null;
  currentRequest = null;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  requestSessions();
  maybeRefreshDiagnostics(message);
}

function fallbackResumeCommand(sessionID) {
  const command = `cake --resume ${sessionID}`;
  if (!currentWorkspace) {
    return command;
  }
  return `cd '${currentWorkspace.replaceAll("'", "'\\''")}' && ${command}`;
}

function addMessage(role, label, text) {
  removeEmpty();
  const root = document.createElement("div");
  root.className = `message ${role}`;
  const meta = document.createElement("span");
  meta.className = "message-meta";
  meta.textContent = label;
  const body = document.createElement("div");
  body.className = "message-body";
  if (role === "assistant") {
    body.classList.add("markdown");
  }
  body.textContent = text;
  root.append(meta, body);
  ui.transcript.append(root);
  scrollToBottom();
  return {root, body, text};
}

function scheduleMarkdown(node) {
  if (node.root.classList.contains("assistant")) {
    markdownPending.add(node);
  }
  if (markdownFrame) {
    return;
  }
  markdownFrame = requestAnimationFrame(() => {
    markdownFrame = 0;
    const pending = [...markdownPending];
    markdownPending.clear();
    for (const item of pending) {
      renderMarkdownNode(item);
    }
    scrollToBottom();
  });
}

function renderMarkdownNode(node) {
  if (!node?.root?.isConnected) {
    return;
  }
  if (node.root.classList.contains("assistant")) {
    node.body.innerHTML = renderMarkdown(node.text);
  }
}

function addSystem(text) {
  removeEmpty();
  const root = document.createElement("div");
  root.className = "message system";
  root.textContent = text;
  ui.transcript.append(root);
  scrollToBottom();
}

function addSessionFooter(label, elapsed, sessionID, command) {
  removeEmpty();
  const footer = document.createElement("div");
  footer.className = "session-footer";
  footer.dataset.sessionId = sessionID;

  const meta = document.createElement("span");
  meta.className = "session-footer-meta";
  meta.textContent = `${label}${elapsed} · Session ${shortSession(sessionID)}`;
  meta.title = sessionID;
  footer.append(meta);

  if (command) {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "quiet session-copy";
    copy.textContent = "Copy resume command";
    copy.title = command;
    copy.dataset.resumeCommand = command;
    copy.addEventListener("click", () => copyText(command, copy));
    footer.append(copy);
  }
  ui.transcript.append(footer);
  scrollToBottom();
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
    showError("Could not copy to the clipboard. Select the command manually instead.");
    button.textContent = "Copy failed";
  }
  setTimeout(() => {
    button.textContent = label;
    delete button.dataset.copied;
  }, 1500);
}

function removeEmpty() {
  const empty = ui.transcript.querySelector(".empty");
  if (empty) {
    empty.remove();
  }
}

function clearTranscript(text = "") {
  markdownPending.clear();
  ui.transcript.replaceChildren();
  if (text) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = text;
    ui.transcript.append(empty);
  }
  scrollToBottom();
}

function scrollToBottom() {
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
  window.scrollTo({top: document.body.scrollHeight});
}

function formatNumber(value) {
  return new Intl.NumberFormat().format(value);
}

function shortSession(value) {
  return String(value).split("-")[0];
}

async function attachCurrentPage() {
  clearError();
  ui.attach.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    if (!tab?.id) {
      throw new Error("There is no active tab to read.");
    }
    const [{result}] = await chrome.scripting.executeScript({
      target: {tabId: tab.id},
      func: extractPage,
    });
    if (!result) {
      throw new Error("The page returned no readable text.");
    }
    attachedPage = {
      url: String(result.url || ""),
      title: String(result.title || ""),
      text: String(result.text || "").slice(0, MAX_PAGE_TEXT),
      selection: String(result.selection || "").slice(0, MAX_SELECTION),
    };
    renderPage();
  } catch (error) {
    showError(
      `Could not read this page: ${error.message || error}. Click the Cake toolbar icon on the page to grant access, then try again.`,
    );
  } finally {
    ui.attach.disabled = false;
  }
}

function extractPage() {
  const body = document.body;
  const text = (body?.innerText || document.documentElement?.innerText || "").trim();
  return {
    url: location.href,
    title: document.title,
    text,
    selection: String(window.getSelection?.() || "").trim(),
  };
}

function renderPage() {
  if (!attachedPage) {
    ui.pageMeta.textContent = "No page attached.";
    ui.pagePreview.hidden = true;
    ui.detach.hidden = true;
    ui.attach.textContent = "Attach current page";
    ui.selectionNote.hidden = true;
    return;
  }
  const title = attachedPage.title || "Untitled page";
  ui.pageMeta.textContent = `${title} — ${attachedPage.url}`;
  ui.pagePreview.hidden = false;
  ui.pageText.value = attachedPage.text;
  ui.pageCount.textContent = `${formatNumber(attachedPage.text.length)} / ${formatNumber(MAX_PAGE_TEXT)} characters`;
  if (attachedPage.selection) {
    ui.selectionNote.hidden = false;
    ui.selectionNote.textContent = `Selection included: ${formatNumber(attachedPage.selection.length)} characters.`;
  } else {
    ui.selectionNote.hidden = true;
  }
  ui.detach.hidden = false;
  ui.attach.textContent = "Refresh page";
}

function detachPage() {
  attachedPage = null;
  ui.pageText.value = "";
  renderPage();
}

function sendPrompt() {
  const prompt = ui.prompt.value.trim();
  if (!prompt || busy || replaying || viewMode === "history" || !hadHello) {
    return;
  }
  const requestId = crypto.randomUUID();
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  currentWorkspace = selectedWorkspace;
  setViewMode("live");
  addMessage("user", "You", prompt);
  if (attachedPage) {
    addSystem(`Attached page: ${attachedPage.title || attachedPage.url}`);
  }
  const message = {
    v: PROTOCOL_VERSION,
    type: "prompt",
    request_id: requestId,
    prompt,
  };
  if (selectedWorkspace) {
    message.workspace = selectedWorkspace;
  }
  if (attachedPage) {
    message.page = attachedPage;
  }
  currentRequest = requestId;
  currentTurn = null;
  clearApprovals();
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  sawAssistantFinal = false;
  setBusy(true);
  setStatus("Starting Cake…", "streaming");
  if (!post(message)) {
    setBusy(false);
    setStatus("Connected", "connected");
    return;
  }
  ui.prompt.value = "";
  updateSend();
}

function stopTurn() {
  if (!busy) {
    return;
  }
  setStatus("Stopping…", "streaming");
  ui.stop.disabled = true;
  post({
    v: PROTOCOL_VERSION,
    type: "stop",
    request_id: currentRequest || "",
    turn_id: currentTurn || "",
  });
}

ui.workspace.addEventListener("change", () => {
  if (busy || replaying) {
    ui.workspace.value = selectedWorkspace;
    return;
  }
  selectedWorkspace = ui.workspace.value;
  saveWorkspaceSelection();
  renderWorkspaceMode();
  beginNewView();
  resetSessions();
  requestSessions();
  requestDiagnostics();
});
ui.refreshWorkspaces.addEventListener("click", requestWorkspaces);
ui.refreshDiagnostics.addEventListener("click", requestDiagnostics);
ui.refreshSessions.addEventListener("click", requestSessions);
ui.sessions.addEventListener("change", updateSessionControls);
ui.loadSession.addEventListener("click", loadSelectedSession);
ui.attach.addEventListener("click", attachCurrentPage);
ui.detach.addEventListener("click", detachPage);
ui.reconnect.addEventListener("click", connect);
ui.newSession.addEventListener("click", () => beginNewView());
ui.historyNew.addEventListener("click", () => beginNewView());
ui.historyCopy.addEventListener("click", () => copyText(replayResumeCommand, ui.historyCopy));
ui.send.addEventListener("click", sendPrompt);
ui.stop.addEventListener("click", stopTurn);

ui.prompt.addEventListener("input", updateSend);
ui.pageText.addEventListener("input", () => {
  if (!attachedPage) {
    return;
  }
  attachedPage.text = ui.pageText.value.slice(0, MAX_PAGE_TEXT);
  ui.pageCount.textContent = `${formatNumber(attachedPage.text.length)} / ${formatNumber(MAX_PAGE_TEXT)} characters`;
});

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    sendPrompt();
  }
});

async function init() {
  await Promise.all([loadViewStartSeq(), loadWorkspaceSelection()]);
  clearTranscript(emptyStateText());
  resetSessions();
  resetDiagnostics();
  renderWorkspaceMode();
  setViewMode("compose");
  updateWorkspaceControls();
  updateSend();
  connect();
}

init();
