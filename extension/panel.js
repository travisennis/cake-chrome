import {renderMarkdown} from "./markdown.js";
import {
  PAGE_TEXT_BYTES,
  SELECTION_BYTES,
  extractPage,
  truncateUtf8,
  wirePage,
} from "./attachments.js";
import {createNativeClient, PROTOCOL_VERSION} from "./native-client.js";
import {
  errorGuidance,
  helloCursor,
  historyEntryView,
  isNearBottom,
  newSessionView,
  resetView,
  sendGate,
  workspaceSwitchView,
} from "./view-state.js";

const MAX_PAGE_TEXT = PAGE_TEXT_BYTES;
const MAX_SELECTION = SELECTION_BYTES;
const MAX_SESSIONS = 100;
const SETUP_COMMANDS = "cake-chrome-host install\ncake-chrome-host doctor";

const ui = {
  status: document.getElementById("status"),
  announcer: document.getElementById("announcer"),
  menu: document.getElementById("menu"),
  menuButton: document.getElementById("menu-button"),
  menuHistory: document.getElementById("menu-history"),
  menuEnvironment: document.getElementById("menu-environment"),
  menuWorkspaces: document.getElementById("menu-workspaces"),
  menuAbout: document.getElementById("menu-about"),
  menuReconnect: document.getElementById("menu-reconnect"),
  setup: document.getElementById("setup"),
  setupText: document.getElementById("setup-text"),
  setupSettings: document.getElementById("setup-settings"),
  setupCopy: document.getElementById("setup-copy"),
  setupRetry: document.getElementById("setup-retry"),
  setupDetail: document.getElementById("setup-detail"),
  setupDetailText: document.getElementById("setup-detail-text"),
  error: document.getElementById("error"),
  errorText: document.getElementById("error-text"),
  errorAction: document.getElementById("error-action"),
  errorCopy: document.getElementById("error-copy"),
  errorDismiss: document.getElementById("error-dismiss"),
  errorDetail: document.getElementById("error-detail"),
  errorDetailText: document.getElementById("error-detail-text"),
  workspace: document.getElementById("workspace"),
  workspaceMode: document.getElementById("workspace-mode"),
  newSession: document.getElementById("new-session"),
  historyBanner: document.getElementById("history-banner"),
  historySession: document.getElementById("history-session"),
  historyCopy: document.getElementById("history-copy"),
  historyNew: document.getElementById("history-new"),
  historyDialog: document.getElementById("history-dialog"),
  historyClose: document.getElementById("history-close"),
  sessions: document.getElementById("sessions"),
  sessionsNote: document.getElementById("sessions-note"),
  refreshSessions: document.getElementById("refresh-sessions"),
  loadSession: document.getElementById("load-session"),
  attach: document.getElementById("attach"),
  detach: document.getElementById("detach"),
  attachmentChip: document.getElementById("attachment-chip"),
  attachmentTitle: document.getElementById("attachment-title"),
  attachmentPreview: document.getElementById("attachment-preview"),
  pageDialog: document.getElementById("page-dialog"),
  pageMeta: document.getElementById("page-meta"),
  pageText: document.getElementById("page-text"),
  pageCount: document.getElementById("page-count"),
  selectionNote: document.getElementById("selection-note"),
  pageSave: document.getElementById("page-save"),
  pageCancel: document.getElementById("page-cancel"),
  pageClose: document.getElementById("page-close"),
  pageRemove: document.getElementById("page-remove"),
  approvals: document.getElementById("approvals"),
  transcript: document.getElementById("transcript"),
  jumpLatest: document.getElementById("jump-latest"),
  prompt: document.getElementById("prompt"),
  send: document.getElementById("send"),
  sendNote: document.getElementById("send-note"),
  stop: document.getElementById("stop"),
  usage: document.getElementById("usage"),
};

let client = null;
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
let workspacesRefreshPending = false;
let selectedWorkspace = "";
let currentWorkspace = "";
let sessions = [];
let sessionsRequest = "";
let sessionsMode = "";
let sessionsLoaded = false;
let sessionsLoading = false;
let replaying = false;
let replayRequest = null;
let replaySession = "";
let replayResumeCommand = "";
let attachedPage = null;
let pageDraft = null;
let pageDraftIsNew = false;
let assistantNode = null;
let assistantItem = null;
let assistantByItem = new Map();
let toolNodes = new Map();
let approvalCards = new Map();
let markdownFrame = 0;
let markdownPending = new Set();
let sawAssistantFinal = false;
let followOutput = true;
let setupVisible = false;
let announceTimer = 0;

function setStatus(label, state) {
  ui.status.textContent = label;
  ui.status.dataset.state = state;
}

function announce(text) {
  const value = String(text || "").trim();
  if (!value) {
    return;
  }
  clearTimeout(announceTimer);
  ui.announcer.textContent = "";
  announceTimer = setTimeout(() => {
    ui.announcer.textContent = value;
  }, 30);
}

function showError(message, options = {}) {
  if (typeof options === "string") {
    options = {code: options};
  }
  const raw = String(message || "Something went wrong.");
  const code = String(options.code || "");
  const guidance = errorGuidance(code);
  const short = guidance?.message || raw;
  const action = String(options.action || guidance?.action || "");
  const section = String(options.section || guidance?.section || "");
  const retry = String(options.retry || guidance?.retry || "");
  const command = String(options.command || guidance?.command || "");
  const detail = options.detail !== undefined
    ? String(options.detail || "")
    : guidance
      ? `${code}: ${raw}`
      : "";

  ui.errorText.textContent = short;
  ui.errorAction.hidden = !action;
  ui.errorAction.textContent = actionLabel(action);
  ui.errorAction.dataset.action = action;
  ui.errorAction.dataset.section = section;
  ui.errorAction.dataset.retry = retry;
  ui.errorCopy.hidden = !command;
  ui.errorCopy.dataset.command = command;
  ui.errorCopy.title = command;
  ui.errorDetail.hidden = !detail;
  ui.errorDetail.open = false;
  ui.errorDetailText.textContent = detail;
  ui.error.hidden = false;
}

function actionLabel(action) {
  if (action === "settings") {
    return "Open Settings";
  }
  if (action === "retry") {
    return "Retry";
  }
  if (action === "stop") {
    return "Stop";
  }
  return "Action";
}

function clearError() {
  ui.error.hidden = true;
  ui.errorText.textContent = "";
  ui.errorAction.hidden = true;
  ui.errorAction.textContent = "";
  delete ui.errorAction.dataset.action;
  delete ui.errorAction.dataset.section;
  delete ui.errorAction.dataset.retry;
  ui.errorCopy.hidden = true;
  delete ui.errorCopy.dataset.command;
  ui.errorCopy.title = "";
  ui.errorDetail.hidden = true;
  ui.errorDetail.open = false;
  ui.errorDetailText.textContent = "";
}

function showSetup(detail = "") {
  const first = !setupVisible;
  setupVisible = true;
  ui.setup.hidden = false;
  ui.setupDetail.hidden = !detail;
  ui.setupDetail.open = false;
  ui.setupDetailText.textContent = String(detail || "");
  ui.setupRetry.disabled = false;
  clearError();
  updateEmptyState();
  if (first) {
    announce("Cake host offline. Setup steps and Settings are available.");
  }
}

function hideSetup() {
  if (!setupVisible && ui.setup.hidden) {
    return;
  }
  setupVisible = false;
  ui.setup.hidden = true;
  ui.setupDetail.hidden = true;
  ui.setupDetail.open = false;
  ui.setupDetailText.textContent = "";
  updateEmptyState();
}

function runErrorAction() {
  const action = ui.errorAction.dataset.action || "";
  if (action === "settings") {
    openSettings(ui.errorAction.dataset.section || "");
    return;
  }
  if (action === "stop") {
    stopTurn();
    return;
  }
  if (action === "retry") {
    const retry = ui.errorAction.dataset.retry || "connect";
    clearError();
    if (retry === "sessions") {
      if (ui.historyDialog.open) {
        requestSessions();
      } else {
        openHistory();
      }
      return;
    }
    connect();
  }
}

function setBusy(next) {
  busy = next;
  ui.stop.hidden = !next;
  ui.stop.disabled = !next;
  updateWorkspaceControls();
  updateSessionControls();
  updateMenuControls();
  updateAttachControls();
  updateSend();
  updateTranscriptBusy();
  if (!next) {
    refreshWorkspacesIfPending();
  }
}

function updateTranscriptBusy() {
  ui.transcript.setAttribute("aria-busy", busy || replaying ? "true" : "false");
}

function refreshWorkspacesIfPending() {
  if (workspacesRefreshPending && hadHello && !busy && !replaying) {
    workspacesRefreshPending = false;
    requestWorkspaces();
  }
}

function updateSend() {
  const gate = sendGate({
    connected: hadHello,
    busy,
    replaying,
    mode: viewMode,
    prompt: ui.prompt.value,
  });
  ui.send.disabled = gate.disabled;
  ui.send.title = gate.reason || "Ask Cake";
  ui.sendNote.hidden = !gate.disabled;
  ui.sendNote.textContent = gate.reason;
}

function updateWorkspaceControls() {
  ui.workspace.disabled = busy || replaying || !hadHello;
  updateNewSession();
  updateMenuControls();
  updateAttachControls();
}

function updateNewSession() {
  ui.newSession.disabled = busy || replaying || !hadHello;
}

function updateMenuControls() {
  ui.menuHistory.disabled = !hadHello || replaying;
  ui.menuReconnect.hidden = hadHello;
  ui.menuHistory.title = hadHello ? "View saved sessions" : "Connect to view sessions";
}

function updateAttachControls() {
  const reading = ui.attach.dataset.reading === "true";
  ui.attach.disabled = reading || busy || replaying || viewMode === "history" || !hadHello;
}

function setReplaying(next) {
  replaying = next;
  updateWorkspaceControls();
  updateSend();
  updateSessionControls();
  updateSessionsNote();
  updateMenuControls();
  updateAttachControls();
  updateHistoryBanner();
  updateTranscriptBusy();
  if (!next) {
    refreshWorkspacesIfPending();
  }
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
    beginNewView({
      focus: false,
      clearError: false,
      transition: workspaceSwitchView({lastSeq, workspace: selectedWorkspace}),
    });
  }
  if (ui.historyDialog.open) {
    requestSessions();
  }
}

function renderWorkspaceMode() {
  const selected = workspaces.find((workspace) => workspace.path === selectedWorkspace);
  ui.workspaceMode.textContent = selected ? "Project · tools on" : "Page only";
  ui.workspaceMode.dataset.mode = selected ? "project" : "page";
  ui.workspaceMode.title = selected
    ? selected.path
    : "Page-only mode: no tools or project configuration.";
  updateEmptyState();
}

function emptyStateText() {
  if (!hadHello) {
    return "Cake is offline. Follow the setup steps above, then retry the connection.";
  }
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
  updateAttachControls();
}

function beginNewView({focus = true, clearError: clear = true, transition = null} = {}) {
  clearApprovals();
  if (clear) {
    clearError();
  }
  const next = transition || newSessionView({lastSeq, workspace: selectedWorkspace});
  clearTranscript(emptyStateText());
  ui.usage.textContent = "";
  currentTurn = next.currentTurn;
  currentRequest = next.currentRequest;
  replayRequest = null;
  replaySession = next.replaySession;
  replayResumeCommand = next.replayResumeCommand;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  sawAssistantFinal = false;
  currentWorkspace = next.currentWorkspace;
  viewStartSeq = next.viewStartSeq;
  viewStartInitialized = next.viewStartInitialized;
  saveViewStartSeq();
  setReplaying(next.replaying);
  setBusy(next.busy);
  setViewMode(next.mode);
  announce("New session.");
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
    ui.sessionsNote.textContent = "Sessions are listed here; View is available when Cake is idle.";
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

function openHistory() {
  if (!hadHello) {
    showError("The local host is not connected.", {action: "retry", retry: "connect"});
    return;
  }
  closeMenu();
  try {
    if (!ui.historyDialog.open) {
      ui.historyDialog.showModal();
      requestAnimationFrame(() => {
        const target = sessions.length ? ui.sessions : ui.refreshSessions;
        target.focus({preventScroll: true});
      });
    }
    requestSessions();
  } catch (error) {
    showError(`Could not open history: ${error.message || error}`);
  }
}

function refreshHistoryIfOpen() {
  if (ui.historyDialog.open) {
    requestSessions();
  }
}

function requestSessions() {
  if (!hadHello || replaying || !ui.historyDialog.open) {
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
  updateSessionControls();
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
    return;
  }
  ui.historyDialog.close();
}

function connect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (client) {
    client.disconnect();
    client = null;
  }
  hadHello = false;
  setStatus("Connecting…", "connecting");
  ui.setupRetry.disabled = true;
  updateMenuControls();
  client = createNativeClient({
    onMessage: handleNativeMessage,
    onDisconnect: handleDisconnect,
    onError: (message) => showError(message),
  });
  try {
    if (!client.connect(attachedOnce ? lastSeq : viewStartSeq)) {
      client = null;
      hostUnavailable("could not send the protocol hello");
    }
  } catch (error) {
    client = null;
    hostUnavailable(error);
  }
}

function post(message) {
  if (!client) {
    showError("The local host is not connected.", {action: "retry", retry: "connect"});
    return false;
  }
  return client.post(message);
}

function hostUnavailable(error) {
  client = null;
  hadHello = false;
  workspacesRefreshPending = false;
  setBusy(false);
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  resetSessions();
  setStatus("Offline", "offline");
  const detail = error?.message ? error.message : error ? String(error) : "";
  updateWorkspaceControls();
  showSetup(detail);
}

function handleDisconnect(error) {
  const wasConnected = hadHello;
  const wasReplaying = replaying;
  client = null;
  hadHello = false;
  workspacesRefreshPending = false;
  disableApprovals("Host disconnected. Reconnect to answer.");
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  resetSessions();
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
    showSetup(`The local host disconnected${error ? `: ${error}` : ""}. Reconnecting…`);
    scheduleReconnect();
  } else {
    showSetup(error ? String(error) : "The local host could not be reached.");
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
  if (message.v !== PROTOCOL_VERSION) {
    showError(`The host speaks protocol ${message.v}; this extension speaks protocol ${PROTOCOL_VERSION}.`);
    return;
  }
  switch (message.type) {
    case "hello":
      hadHello = true;
      attachedOnce = true;
      workspacesRefreshPending = false;
      if (!viewStartInitialized) {
        viewStartSeq = helloCursor({latestSeq: message.latest_seq, fallback: lastSeq});
        lastSeq = viewStartSeq;
        viewStartInitialized = true;
        saveViewStartSeq();
      }
      clearError();
      hideSetup();
      setStatus("Connected", "connected");
      updateWorkspaceControls();
      updateMenuControls();
      updateAttachControls();
      updateSend();
      updateTranscriptBusy();
      updateEmptyState();
      requestWorkspaces();
      announce("Connected to the local Cake host.");
      break;
    case "workspaces":
      setWorkspaces(message.workspaces);
      break;
    case "sessions":
      if (message.request_id === sessionsRequest) {
        setSessionsMessage(message);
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
      const code = String(message.code || "");
      const text = String(message.message || code || "The host rejected the request.");
      showError(text, {code});
      if (requestID && requestID === sessionsRequest) {
        resetSessions();
      }
      if (replayRequest && requestID === replayRequest) {
        replayRequest = null;
        replaySession = "";
        replayResumeCommand = "";
        setReplaying(false);
        setStatus("Connected", "connected");
      }
      if ((code === "busy" || code === "no_active_turn") && (!currentTurn || requestID === currentRequest)) {
        setBusy(false);
      }
      if (code.startsWith("approval_") && message.request_id) {
        settleApproval(message.request_id, "deny", text);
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
        ].includes(code) &&
        !currentTurn
      ) {
        currentRequest = null;
        setBusy(false);
        setStatus("Connected", "connected");
      }
      if (code === "workspace_not_allowed") {
        requestWorkspaces();
      }
      if (code === "workspaces_unavailable") {
        setWorkspaces([]);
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
  const next = resetView({oldestSeq: message.oldest_seq, mode: viewMode});
  lastSeq = next.lastSeq;
  viewStartSeq = next.viewStartSeq;
  viewStartInitialized = next.viewStartInitialized;
  saveViewStartSeq();
  clearApprovals();
  clearTranscript();
  replayRequest = null;
  replaySession = next.replaySession;
  replayResumeCommand = next.replayResumeCommand;
  setReplaying(next.replaying);
  setViewMode(next.mode);
  addSystem("The host trimmed older events; showing the retained stream.");
  currentTurn = next.currentTurn;
  currentRequest = next.currentRequest;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  setBusy(next.busy);
  setStatus("Connected", "connected");
  updateTranscriptBusy();
  announce("The host trimmed older events. The retained conversation is showing.");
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
      announce("Cake is working.");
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
  ui.approvals.scrollTop = ui.approvals.scrollHeight;
  setStatus("Approval needed", "streaming");
  startApprovalCountdown(card);
  scrollToBottom();
  announce(`Approval required for ${String(event.tool_name || "a tool")}.`);
  if (!ui.pageDialog.open && !ui.historyDialog.open) {
    allow.focus({preventScroll: true});
  }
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
  const next = historyEntryView({
    lastSeq,
    sessionID: event.session_id,
    workspace: event.workspace || currentWorkspace,
    replayMode: event.mode,
  });
  replayRequest = null;
  replaySession = next.replaySession;
  replayResumeCommand = next.replayResumeCommand;
  currentTurn = next.currentTurn;
  currentRequest = next.currentRequest;
  currentWorkspace = next.currentWorkspace;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  sawAssistantFinal = false;
  ui.usage.textContent = "";
  clearApprovals();
  viewStartSeq = next.viewStartSeq;
  viewStartInitialized = next.viewStartInitialized;
  saveViewStartSeq();
  clearTranscript();
  setViewMode(next.mode);
  const workspace = workspaces.find((item) => item.path === currentWorkspace);
  const where = next.replayMode === "project" ? workspace?.name || currentWorkspace : "the page-only workspace";
  addSystem(`Session ${shortSession(replaySession)} — ${where}`);
  setReplaying(next.replaying);
  setStatus("Loading session…", "streaming");
  announce("Loading saved session.");
  ui.historyNew.focus({preventScroll: true});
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
  announce("Saved session loaded read-only.");
  refreshHistoryIfOpen();
}

function failSessionReplay(event) {
  const message = String(event.error || "cake replay failed.");
  replaySession = "";
  replayResumeCommand = "";
  setReplaying(false);
  setViewMode("compose");
  setStatus("Connected", "connected");
  showError(message, {code: "session_replay_failed"});
  addSystem(`Could not load the session: ${message}`);
  announce("Saved session failed to load.");
  refreshHistoryIfOpen();
  ui.prompt.focus();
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
  announce(interrupted ? "Stopped." : event.is_error ? "Cake failed." : "Answer complete.");
  currentTurn = null;
  currentRequest = null;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  refreshHistoryIfOpen();
}

function failTurn(event) {
  finishPendingApprovals("Turn ended before an answer.");
  setBusy(false);
  setStatus("Connected", "connected");
  const message = event.error || "Cake failed.";
  showError(message);
  addSystem(`Cake failed: ${message}`);
  announce("Cake failed.");
  currentTurn = null;
  currentRequest = null;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  refreshHistoryIfOpen();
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
  scrollToBottom({force: role === "user"});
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
    enhanceCodeBlocks(node.body);
  }
}

function enhanceCodeBlocks(body) {
  for (const block of body.querySelectorAll(".md-code")) {
    if (block.querySelector(".md-code-head")) {
      continue;
    }
    const head = document.createElement("div");
    head.className = "md-code-head";
    const language = block.querySelector(".md-code-lang");
    if (language) {
      head.append(language);
    }
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "quiet md-copy";
    copy.textContent = "Copy";
    copy.title = "Copy code block";
    copy.setAttribute("aria-label", "Copy code block");
    copy.addEventListener("click", () => {
      copyText(block.querySelector("code")?.textContent || "", copy);
    });
    head.append(copy);
    block.prepend(head);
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
  followOutput = true;
  scrollToBottom({force: true});
}

function transcriptNearBottom() {
  return isNearBottom({
    scrollTop: ui.transcript.scrollTop,
    scrollHeight: ui.transcript.scrollHeight,
    clientHeight: ui.transcript.clientHeight,
  });
}

function updateJumpLatest() {
  ui.jumpLatest.hidden = followOutput && transcriptNearBottom();
}

function scrollToBottom({force = false} = {}) {
  if (force) {
    followOutput = true;
  }
  if (!followOutput) {
    updateJumpLatest();
    return;
  }
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
  updateJumpLatest();
}

function jumpToLatest() {
  followOutput = true;
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  ui.transcript.scrollTo({
    top: ui.transcript.scrollHeight,
    behavior: reduceMotion ? "auto" : "smooth",
  });
  updateJumpLatest();
}

function formatNumber(value) {
  return new Intl.NumberFormat().format(value);
}

function shortSession(value) {
  return String(value).split("-")[0];
}

async function attachCurrentPage() {
  clearError();
  ui.attach.dataset.reading = "true";
  updateAttachControls();
  try {
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    if (!tab?.id) {
      throw new Error("There is no active tab to read.");
    }
    const [{result}] = await chrome.scripting.executeScript({
      target: {tabId: tab.id},
      func: extractPage,
      args: [MAX_PAGE_TEXT, MAX_SELECTION],
    });
    if (!result) {
      throw new Error("The page returned no readable text.");
    }
    pageDraft = {
      url: String(result.url || ""),
      title: String(result.title || ""),
      text: String(result.text || ""),
      selection: String(result.selection || ""),
      textLength: Number(result.textLength) || 0,
      textBytes: Number(result.textBytes) || 0,
      textTruncated: Boolean(result.textTruncated),
      selectionLength: Number(result.selectionLength) || 0,
      selectionBytes: Number(result.selectionBytes) || 0,
      selectionTruncated: Boolean(result.selectionTruncated),
    };
    pageDraftIsNew = true;
    openPageDialog();
  } catch (error) {
    showError(
      `Could not read this page: ${error.message || error}. Click the Cake toolbar icon on the page to grant access, then try again.`,
    );
  } finally {
    delete ui.attach.dataset.reading;
    updateAttachControls();
  }
}

function openPageDialog() {
  if (!pageDraft) {
    return;
  }
  const title = pageDraft.title || "Untitled page";
  ui.pageMeta.textContent = pageDraft.url ? `${title} — ${pageDraft.url}` : title;
  ui.pageText.value = pageDraft.text;
  ui.pageRemove.hidden = !attachedPage;
  ui.pageSave.textContent = pageDraftIsNew ? "Use page" : "Save page";
  updatePageDraftMeta();
  if (!ui.pageDialog.open) {
    ui.pageDialog.showModal();
  }
  ui.pageText.focus();
}

function updatePageDraftMeta() {
  const bounded = truncateUtf8(ui.pageText.value, MAX_PAGE_TEXT);
  const unchanged = pageDraft && ui.pageText.value === pageDraft.text;
  const truncated = unchanged && pageDraft.textTruncated
    ? ` · truncated from ${formatNumber(pageDraft.textLength)} characters`
    : "";
  ui.pageCount.textContent = `${formatNumber(bounded.text.length)} / ${formatNumber(MAX_PAGE_TEXT)} characters${truncated}`;
  if (pageDraft?.selection) {
    const selectionLength = pageDraft.selectionLength || pageDraft.selection.length;
    const selectionTruncated = pageDraft.selectionTruncated
      ? ` (truncated from ${formatNumber(selectionLength)} characters)`
      : "";
    ui.selectionNote.hidden = false;
    ui.selectionNote.textContent = `Selection included: ${formatNumber(pageDraft.selection.length)} characters${selectionTruncated}.`;
  } else {
    ui.selectionNote.hidden = true;
  }
}

function previewAttachedPage() {
  if (!attachedPage) {
    return;
  }
  pageDraft = {...attachedPage};
  pageDraftIsNew = false;
  openPageDialog();
}

function savePageDraft() {
  if (!pageDraft) {
    return;
  }
  const edited = ui.pageText.value;
  const bounded = truncateUtf8(edited, MAX_PAGE_TEXT);
  const unchanged = edited === pageDraft.text;
  attachedPage = {
    url: pageDraft.url,
    title: pageDraft.title,
    text: bounded.text,
    selection: pageDraft.selection,
    textLength: unchanged ? pageDraft.textLength : edited.length,
    textBytes: unchanged ? pageDraft.textBytes : bounded.bytes,
    textTruncated: unchanged ? pageDraft.textTruncated : bounded.truncated,
    selectionLength: pageDraft.selectionLength,
    selectionBytes: pageDraft.selectionBytes,
    selectionTruncated: pageDraft.selectionTruncated,
  };
  pageDraft = null;
  pageDraftIsNew = false;
  ui.pageDialog.close();
  renderPage();
  ui.attachmentPreview.focus({preventScroll: true});
}

function cancelPageDraft() {
  pageDraft = null;
  pageDraftIsNew = false;
  ui.pageDialog.close();
  const target = attachedPage ? ui.attachmentPreview : ui.attach;
  target.focus({preventScroll: true});
}

function removeAttachedPage() {
  attachedPage = null;
  pageDraft = null;
  pageDraftIsNew = false;
  ui.pageDialog.close();
  renderPage();
  ui.attach.focus({preventScroll: true});
}

function renderPage() {
  if (!attachedPage) {
    ui.attachmentChip.hidden = true;
    ui.attachmentTitle.textContent = "";
    ui.attachmentTitle.title = "";
    ui.attach.textContent = "Attach page";
    ui.attach.title = "Read the active tab after an explicit click";
    updateAttachControls();
    return;
  }
  const title = attachedPage.title || "Untitled page";
  ui.attachmentChip.hidden = false;
  ui.attachmentTitle.textContent = title;
  ui.attachmentTitle.title = `${title}\n${attachedPage.url}\n${formatNumber(attachedPage.text.length)} characters`;
  ui.attach.textContent = "Replace page";
  ui.attach.title = "Read the active tab and replace the attached page";
  updateAttachControls();
}

function detachPage() {
  attachedPage = null;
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
  scrollToBottom({force: true});
  const page = attachedPage ? wirePage(attachedPage) : null;
  if (page) {
    addSystem(`Attached page: ${page.title || page.url}`);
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
  if (page) {
    message.page = page;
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
  announce("Question sent.");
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

function closeMenu() {
  ui.menu.open = false;
}

function openSettings(section = "") {
  closeMenu();
  const url = chrome.runtime.getURL(`options.html${section ? `#${section}` : ""}`);
  try {
    const opening = chrome.tabs.create({url});
    if (opening?.catch) {
      opening.catch(() => window.open(url, "_blank", "noopener"));
    }
  } catch {
    window.open(url, "_blank", "noopener");
  }
}

ui.workspace.addEventListener("change", () => {
  if (busy || replaying) {
    ui.workspace.value = selectedWorkspace;
    return;
  }
  selectedWorkspace = ui.workspace.value;
  saveWorkspaceSelection();
  renderWorkspaceMode();
  beginNewView({
    transition: workspaceSwitchView({lastSeq, workspace: selectedWorkspace}),
  });
  resetSessions();
  announce("Workspace changed.");
  if (ui.historyDialog.open) {
    requestSessions();
  }
});
ui.menuHistory.addEventListener("click", openHistory);
ui.menuEnvironment.addEventListener("click", () => openSettings("environment"));
ui.menuWorkspaces.addEventListener("click", () => openSettings("workspaces"));
ui.menuAbout.addEventListener("click", () => openSettings("about"));
ui.menuReconnect.addEventListener("click", () => {
  closeMenu();
  connect();
});
ui.setupSettings.addEventListener("click", () => openSettings("about"));
ui.setupCopy.addEventListener("click", () => copyText(SETUP_COMMANDS, ui.setupCopy));
ui.setupRetry.addEventListener("click", connect);
ui.errorAction.addEventListener("click", runErrorAction);
ui.errorCopy.addEventListener("click", () => copyText(ui.errorCopy.dataset.command || "", ui.errorCopy));
ui.errorDismiss.addEventListener("click", clearError);
ui.refreshSessions.addEventListener("click", requestSessions);
ui.sessions.addEventListener("change", updateSessionControls);
ui.loadSession.addEventListener("click", loadSelectedSession);
ui.historyClose.addEventListener("click", () => ui.historyDialog.close());
ui.attach.addEventListener("click", attachCurrentPage);
ui.attachmentPreview.addEventListener("click", previewAttachedPage);
ui.detach.addEventListener("click", detachPage);
ui.pageSave.addEventListener("click", savePageDraft);
ui.pageCancel.addEventListener("click", cancelPageDraft);
ui.pageClose.addEventListener("click", cancelPageDraft);
ui.pageRemove.addEventListener("click", removeAttachedPage);
ui.pageDialog.addEventListener("close", () => {
  pageDraft = null;
  pageDraftIsNew = false;
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active && active !== document.body && !ui.pageDialog.contains(active)) {
      return;
    }
    const target = attachedPage ? ui.attachmentPreview : ui.attach;
    if (target.hidden) {
      return;
    }
    target.focus({preventScroll: true});
  });
});
ui.historyDialog.addEventListener("close", () => {
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active && active !== document.body && !ui.historyDialog.contains(active)) {
      return;
    }
    if (viewMode === "history") {
      ui.historyNew.focus({preventScroll: true});
    } else if (!replaying) {
      ui.menuButton.focus({preventScroll: true});
    }
  });
});
ui.newSession.addEventListener("click", () => beginNewView());
ui.historyNew.addEventListener("click", () => beginNewView());
ui.historyCopy.addEventListener("click", () => copyText(replayResumeCommand, ui.historyCopy));
ui.send.addEventListener("click", sendPrompt);
ui.stop.addEventListener("click", stopTurn);
ui.jumpLatest.addEventListener("click", jumpToLatest);
ui.transcript.addEventListener("scroll", () => {
  followOutput = transcriptNearBottom();
  updateJumpLatest();
});
window.addEventListener("resize", updateJumpLatest);

ui.prompt.addEventListener("input", updateSend);
ui.pageText.addEventListener("input", updatePageDraftMeta);

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    if (ui.pageDialog.open || ui.historyDialog.open) {
      return;
    }
    event.preventDefault();
    sendPrompt();
  }
  if (event.key === "Escape" && ui.menu.open) {
    closeMenu();
    ui.menuButton.focus({preventScroll: true});
  }
});
document.addEventListener("click", (event) => {
  if (ui.menu.open && !ui.menu.contains(event.target)) {
    closeMenu();
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.workspacesRevision || !hadHello) {
    return;
  }
  if (busy || replaying) {
    workspacesRefreshPending = true;
    return;
  }
  requestWorkspaces();
});

async function init() {
  await Promise.all([loadViewStartSeq(), loadWorkspaceSelection()]);
  ui.pageText.maxLength = MAX_PAGE_TEXT;
  clearTranscript(emptyStateText());
  resetSessions();
  renderPage();
  renderWorkspaceMode();
  setViewMode("compose");
  updateWorkspaceControls();
  updateMenuControls();
  updateSend();
  connect();
}

init();
