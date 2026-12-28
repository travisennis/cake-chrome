import {renderMarkdown} from "./markdown.js";
import {
  ATTACHMENT_DRAFT_KEY,
  CONTENT_MODE_BOTH,
  CONTENT_MODE_FULL,
  CONTENT_MODE_SELECTION,
  MAX_PAGES,
  MAX_SELECTION_TOTAL,
  MAX_TEXT_TOTAL,
  PAGES_CAPABILITY,
  PROJECT_LINKS_CAPABILITY,
  PAGE_TEXT_BYTES,
  PAGE_TITLE_BYTES,
  PAGE_URL_BYTES,
  SELECTION_BYTES,
  TAB_GROUP_NONE,
  applyLinkEdits,
  applyPageEdits,
  attachmentDraft,
  capturedLinkPage,
  capturedPage,
  dedupeTabs,
  extractPage,
  filterTabs,
  includedPages,
  mergeCapturedPages,
  normalizeContentMode,
  pageBudget,
  pageContent,
  pageHasContent,
  pageHasLink,
  restoreAttachmentDraft,
  selectEligibleTabs,
  tabEligibility,
  tabSections,
  trimPagesToBudget,
  truncateUtf8,
  wireLinkPage,
  wirePage,
} from "./attachments.js";
import {createNativeClient, PROTOCOL_VERSION} from "./native-client.js";
import {
  SUBMISSION_ACCEPTED,
  SUBMISSION_FAILED,
  SUBMISSION_PENDING,
  SUBMISSION_REJECTED,
  SUBMISSION_UNCONFIRMED,
  REMOTE_BUSY_REASON,
  errorGuidance,
  eventConversationApplies,
  formatElapsed,
  helloCursor,
  historyEntryView,
  isNearBottom,
  newSessionView,
  operationConversationApplies,
  pendingSendGate,
  resetView,
  sendGate,
  shouldClearComposer,
  stateApplies,
  submissionActions,
  workspaceSwitchView,
} from "./view-state.js";

const MAX_PAGE_TEXT = PAGE_TEXT_BYTES;
const MAX_SELECTION = SELECTION_BYTES;
const MAX_PAGE_URL = PAGE_URL_BYTES;
const MAX_PAGE_TITLE = PAGE_TITLE_BYTES;
const PAGE_EDIT_NOTE = "Every field below is sent as shown. Clear a field to remove it.";
const PAGE_EMPTY_NOTE = "Add page text or selected text, or remove the page.";
const PAGE_LINK_NOTE = "Only the URL and title are attached. Cake can fetch page content with its tools.";
const PAGE_LINK_EMPTY_NOTE = "Add a URL, or remove the link.";
const MAX_SESSIONS = 100;
const REASONING_STATUS_DELAY_MS = 3000;
const PROJECT_TOOLS_CAPABILITY = "project-tools";
const MCP_SERVER_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const MCP_REASON_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MCP_HINT = 200;
const CONVERSATION_STORAGE_PREFIX = "conversation:";
const WORKSPACE_STORAGE_PREFIX = "workspace:";
const VIEW_START_STORAGE_PREFIX = "viewStartSeq:";
const SETUP_COMMANDS = "cake-chrome-host install\ncake-chrome-host doctor";
const GROUP_COLORS = {
  grey: "#8a8f98",
  blue: "#4c8dff",
  red: "#e5484d",
  yellow: "#f5b301",
  green: "#30a46c",
  pink: "#e93d82",
  purple: "#8e4ec6",
  cyan: "#00a2c7",
  orange: "#f76b15",
};

const ui = {
  status: document.getElementById("status"),
  turnTimer: document.getElementById("turn-timer"),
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
  remoteBusy: document.getElementById("remote-busy"),
  mcpStatus: document.getElementById("mcp-status"),
  mcpList: document.getElementById("mcp-list"),
  workspace: document.getElementById("workspace"),
  workspaceMode: document.getElementById("workspace-mode"),
  authority: document.getElementById("authority"),
  authorityMode: document.getElementById("authority-mode"),
  authorityWorkspace: document.getElementById("authority-workspace"),
  authorityName: document.getElementById("authority-name"),
  authorityPath: document.getElementById("authority-path"),
  authorityDetail: document.getElementById("authority-detail"),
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
  attachPages: document.getElementById("attach-pages"),
  detach: document.getElementById("detach"),
  attachmentChip: document.getElementById("attachment-chip"),
  attachmentAdd: document.getElementById("attachment-add"),
  attachmentLabel: document.getElementById("attachment-label"),
  attachmentTitle: document.getElementById("attachment-title"),
  attachmentPreview: document.getElementById("attachment-preview"),
  attachmentNote: document.getElementById("attachment-note"),
  pageDialog: document.getElementById("page-dialog"),
  pageHeading: document.getElementById("page-heading"),
  pageMeta: document.getElementById("page-meta"),
  pageModeField: document.getElementById("page-mode-field"),
  pageMode: document.getElementById("page-mode"),
  pageUrl: document.getElementById("page-url"),
  pageTitle: document.getElementById("page-title"),
  pageTextField: document.getElementById("page-text-field"),
  pageText: document.getElementById("page-text"),
  pageSelectionField: document.getElementById("page-selection-field"),
  pageSelection: document.getElementById("page-selection"),
  pageCount: document.getElementById("page-count"),
  selectionCount: document.getElementById("selection-count"),
  selectionNote: document.getElementById("selection-note"),
  pageSave: document.getElementById("page-save"),
  pageCancel: document.getElementById("page-cancel"),
  pageClose: document.getElementById("page-close"),
  pageRemove: document.getElementById("page-remove"),
  tabsDialog: document.getElementById("tabs-dialog"),
  tabsHeading: document.getElementById("tabs-heading"),
  tabsNote: document.getElementById("tabs-note"),
  tabsScope: document.getElementById("tabs-scope"),
  tabsSearch: document.getElementById("tabs-search"),
  tabsSelectAll: document.getElementById("tabs-select-all"),
  tabsClear: document.getElementById("tabs-clear"),
  tabsCount: document.getElementById("tabs-count"),
  tabsList: document.getElementById("tabs-list"),
  tabsProgress: document.getElementById("tabs-progress"),
  tabsProgressText: document.getElementById("tabs-progress-text"),
  tabsCancelRead: document.getElementById("tabs-cancel-read"),
  tabsCancel: document.getElementById("tabs-cancel"),
  tabsClose: document.getElementById("tabs-close"),
  tabsRead: document.getElementById("tabs-read"),
  capturedDialog: document.getElementById("captured-dialog"),
  capturedHeading: document.getElementById("captured-heading"),
  capturedMeta: document.getElementById("captured-meta"),
  capturedList: document.getElementById("captured-list"),
  capturedNote: document.getElementById("captured-note"),
  capturedFailures: document.getElementById("captured-failures"),
  capturedTrim: document.getElementById("captured-trim"),
  capturedCancel: document.getElementById("captured-cancel"),
  capturedClose: document.getElementById("captured-close"),
  capturedRemove: document.getElementById("captured-remove"),
  capturedSave: document.getElementById("captured-save"),
  transcript: document.getElementById("transcript"),
  jumpLatest: document.getElementById("jump-latest"),
  prompt: document.getElementById("prompt"),
  send: document.getElementById("send"),
  sendNote: document.getElementById("send-note"),
  stop: document.getElementById("stop"),
  usage: document.getElementById("usage"),
};

let client = null;
let windowId = 0;
let conversationId = "";
let lastSeq = 0;
let viewStartSeq = 0;
let viewStartInitialized = false;
let attachedOnce = false;
let viewMode = "compose";
let hadHello = false;
let reconnectTimer = null;
let currentRequest = null;
let currentTurn = null;
const submissions = new Map();
let helloLatestSeq = 0;
let resetSinceHello = false;
let turnTimerHandle = null;
let turnTimerTurn = "";
let turnStartedAt = 0;
let modelWaitStartedAt = 0;
let assistantTextSeen = false;
let busy = false;
let remoteBusy = false;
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
let liveSession = "";
const newSessionRequests = new Set();
let mcpState = emptyMCPState();
const mcpFeedback = new Map();
let mcpPendingRequest = "";
let mcpPendingServer = "";
let mcpAttachPending = false;
let mcpAuthoritative = false;
let compactingRows = [];
let attachedPage = null;
let attachedPages = [];
let attachmentPersist = Promise.resolve();
let pageDraft = null;
let pageDraftIsNew = false;
let pageEditIndex = null;
let hasPagesCapability = false;
let hasProjectToolsCapability = false;
let hasProjectLinksCapability = false;
let pickerTabs = [];
let pickerGroups = [];
let pickerWindowOrder = [];
let pickerCurrentWindowId = null;
let pickerSelected = new Set();
let pickerBusy = false;
let pickerCancelled = false;
let pickerAppend = false;
let capturedBatch = [];
let capturedExisting = false;
let capturedReadFailures = [];
let capturedNote = "";
let capturedBusy = false;
let assistantNode = null;
let assistantItem = null;
let assistantByItem = new Map();
let toolNodes = new Map();
let markdownFrame = 0;
let markdownPending = new Set();
let sawAssistantFinal = false;
let followOutput = true;
let setupVisible = false;
let announceTimer = 0;

// Project mode attaches only page URLs and titles; Cake fetches content itself.
function projectLinkMode() {
  return Boolean(selectedWorkspace);
}

function setStatus(label, state) {
  ui.status.textContent = label;
  ui.status.dataset.state = state;
}

function startTurnTimer(turnID) {
  const id = String(turnID || "");
  if (turnTimerHandle !== null && turnTimerTurn === id) {
    return;
  }
  stopTurnTimer();
  turnTimerTurn = id;
  turnStartedAt = Date.now();
  ui.turnTimer.hidden = false;
  ui.turnTimer.title = "Elapsed time for this turn";
  updateTurnTimer();
  turnTimerHandle = setInterval(updateTurnTimer, 500);
}

function updateTurnTimer() {
  ui.turnTimer.textContent = formatElapsed(Date.now() - turnStartedAt);
  if (
    busy &&
    modelWaitStartedAt > 0 &&
    !assistantTextSeen &&
    Date.now() - modelWaitStartedAt >= REASONING_STATUS_DELAY_MS &&
    ui.status.textContent === "Streaming"
  ) {
    setStatus("Reasoning…", "streaming");
  }
}

function beginModelWait() {
  assistantTextSeen = false;
  modelWaitStartedAt = Date.now();
}

function resetModelWait() {
  assistantTextSeen = false;
  modelWaitStartedAt = 0;
}

function noteAssistantOutput() {
  assistantTextSeen = true;
  if (ui.status.textContent === "Reasoning…" || ui.status.textContent === "Reconnecting to active turn…") {
    setStatus("Streaming", "streaming");
  }
}

function stopTurnTimer() {
  if (turnTimerHandle !== null) {
    clearInterval(turnTimerHandle);
    turnTimerHandle = null;
  }
  turnTimerTurn = "";
  turnStartedAt = 0;
  resetModelWait();
  ui.turnTimer.hidden = true;
  ui.turnTimer.textContent = "";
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
    if (retry === "pages") {
      startPagesPicker();
      return;
    }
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
  if (!next) {
    stopTurnTimer();
  }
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

function updateRemoteBusyNotice() {
  if (ui.remoteBusy) {
    ui.remoteBusy.hidden = !remoteBusy;
  }
}

function setRemoteBusy(next, {announceChange = true} = {}) {
  const value = Boolean(next);
  if (remoteBusy === value) {
    updateRemoteBusyNotice();
    return;
  }
  remoteBusy = value;
  updateRemoteBusyNotice();
  updateSend();
  updateSessionControls();
  updateSessionsNote();
  if (announceChange && value) {
    announce("Cake is running in another window.");
  }
}

function refreshWorkspacesIfPending() {
  if (workspacesRefreshPending && hadHello && !busy && !replaying) {
    workspacesRefreshPending = false;
    requestWorkspaces();
  }
}

function updateSend() {
  const projectUnsupported = Boolean(selectedWorkspace) && hadHello && !hasProjectToolsCapability;
  const gate = sendGate({
    connected: hadHello,
    busy,
    replaying,
    remoteBusy,
    mode: viewMode,
    projectUnsupported,
    prompt: ui.prompt.value,
    submissionState: activeSubmissionState(),
  });
  ui.send.disabled = gate.disabled;
  ui.send.title = gate.reason || "Ask Cake";
  ui.sendNote.hidden = !gate.disabled;
  ui.sendNote.textContent = gate.reason;
  updateSubmissionControls();
}

function activeSubmissionState() {
  let unconfirmed = false;
  for (const entry of submissions.values()) {
    if (entry.state === SUBMISSION_PENDING) {
      return SUBMISSION_PENDING;
    }
    if (entry.state === SUBMISSION_UNCONFIRMED) {
      unconfirmed = true;
    }
  }
  return unconfirmed ? SUBMISSION_UNCONFIRMED : "";
}

function submissionActionsFor(entry) {
  const composerPages = activePages().map((page) =>
    projectLinkMode() ? wireLinkPage(page) : wirePage(page),
  );
  return submissionActions({
    state: entry.state,
    connected: hadHello,
    busy,
    replaying,
    remoteBusy,
    composerPrompt: ui.prompt.value,
    submittedPrompt: entry.prompt,
    submittedDraft: entry.draft,
    composerPages,
    submittedPages: entry.pages,
  });
}

function submissionStatusText(entry) {
  switch (entry.state) {
    case SUBMISSION_PENDING:
      return "Sending…";
    case SUBMISSION_REJECTED:
      return entry.detail ? `Rejected: ${entry.detail}` : "Rejected by the local host.";
    case SUBMISSION_FAILED:
      return entry.detail || "Not sent.";
    case SUBMISSION_UNCONFIRMED:
      return entry.detail || "Delivery unconfirmed. Reconnect before retrying.";
    default:
      return "";
  }
}

function renderSubmissionEntry(entry) {
  const node = entry.node;
  if (!node) {
    return;
  }
  if (entry.state === SUBMISSION_ACCEPTED) {
    promoteSubmissionNode(entry);
    return;
  }
  node.root.className = "message user local-submission";
  node.root.dataset.state = entry.state;
  if (entry.state === SUBMISSION_PENDING) {
    node.root.setAttribute("aria-busy", "true");
  } else {
    node.root.removeAttribute("aria-busy");
  }
  node.status.textContent = submissionStatusText(entry);
  node.status.hidden = false;
  const actions = submissionActionsFor(entry);
  const visible = [
    SUBMISSION_FAILED,
    SUBMISSION_REJECTED,
    SUBMISSION_UNCONFIRMED,
  ].includes(entry.state);
  node.actions.hidden = !visible;
  node.retry.disabled = actions.retry.disabled;
  node.retry.title = actions.retry.reason || "Send this question again with a new request id";
  node.edit.disabled = actions.edit.disabled;
  node.edit.title = actions.edit.reason || "Restore this question and its attachments to the composer";
  node.dismiss.disabled = false;
  node.dismiss.title = "Remove this unsent question from the transcript";
}

function promoteSubmissionNode(entry) {
  const node = entry.node;
  if (!node) {
    return;
  }
  if (!entry.rendered) {
    removeEmpty();
    ui.transcript.append(node.root);
    entry.rendered = true;
  }
  node.root.className = "message user";
  delete node.root.dataset.state;
  node.root.removeAttribute("aria-busy");
  if (node.status) {
    node.status.remove();
  }
  if (node.actions) {
    node.actions.remove();
  }
  entry.node = null;
}

function updateSubmissionControls() {
  for (const entry of submissions.values()) {
    renderSubmissionEntry(entry);
  }
}

function appendSubmissionNode(entry) {
  removeEmpty();
  const root = document.createElement("div");
  root.className = "message user local-submission";
  const meta = document.createElement("span");
  meta.className = "message-meta";
  meta.textContent = "You";
  const body = document.createElement("div");
  body.className = "message-body";
  body.textContent = entry.prompt;
  const status = document.createElement("div");
  status.className = "message-status";
  status.setAttribute("role", "status");
  const actions = document.createElement("div");
  actions.className = "message-actions";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "quiet";
  retry.textContent = "Retry";
  retry.dataset.action = "retry";
  retry.addEventListener("click", () => retrySubmission(entry));
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "quiet";
  edit.textContent = "Edit";
  edit.dataset.action = "edit";
  edit.addEventListener("click", () => editSubmission(entry));
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "quiet";
  dismiss.textContent = "Dismiss";
  dismiss.dataset.action = "dismiss";
  dismiss.addEventListener("click", () => dismissSubmission(entry));
  actions.append(retry, edit, dismiss);
  root.append(meta, body, status, actions);
  entry.node = {root, meta, body, status, actions, retry, edit, dismiss};
  entry.rendered = true;
  ui.transcript.append(root);
  renderSubmissionEntry(entry);
  scrollToBottom({force: true});
}

function buildPromptMessage(entry) {
  const message = {
    v: PROTOCOL_VERSION,
    type: "prompt",
    request_id: entry.requestId,
    prompt: entry.prompt,
  };
  if (conversationId) {
    message.conversation_id = conversationId;
  }
  if (entry.sessionId) {
    message.session_id = entry.sessionId;
  }
  if (entry.workspace) {
    message.workspace = entry.workspace;
  }
  if (entry.pages.length === 1) {
    message.page = {...entry.pages[0]};
  } else if (entry.pages.length > 1) {
    message.pages = entry.pages.map((page) => ({...page}));
  }
  return message;
}

function postSubmission(entry) {
  if (post(buildPromptMessage(entry))) {
    return true;
  }
  entry.state = SUBMISSION_FAILED;
  entry.detail = "Could not send this question to the local host.";
  renderSubmissionEntry(entry);
  updateSend();
  return false;
}

function retrySubmission(entry) {
  const actions = submissionActionsFor(entry);
  if (actions.retry.disabled) {
    return;
  }
  clearError();
  submissions.delete(entry.requestId);
  entry.requestId = crypto.randomUUID();
  entry.state = SUBMISSION_PENDING;
  entry.detail = "";
  entry.evidenceDropped = false;
  submissions.set(entry.requestId, entry);
  renderSubmissionEntry(entry);
  updateSend();
  if (postSubmission(entry)) {
    announce("Question sent again.");
  }
}

function editSubmission(entry) {
  const actions = submissionActionsFor(entry);
  if (actions.edit.disabled) {
    if (actions.edit.reason) {
      announce(actions.edit.reason);
    }
    return;
  }
  if (actions.promptRestorable) {
    ui.prompt.value = entry.prompt;
  }
  if (actions.attachmentsRestorable) {
    const pages = (entry.pageSnapshot || []).map((page) => ({...page}));
    attachedPage = pages.length === 1 ? {...pages[0]} : null;
    attachedPages = pages.length > 1 ? pages.map((page) => ({...page})) : [];
    pageDraft = null;
    pageDraftIsNew = false;
    pageEditIndex = null;
    clearAttachmentNotice();
    renderPage();
  }
  updateSend();
  ui.prompt.focus();
  announce("Question restored to the composer.");
}

function dismissSubmission(entry) {
  if (!entry || entry.state === SUBMISSION_PENDING) {
    return;
  }
  submissions.delete(entry.requestId);
  if (entry.node) {
    entry.node.root.remove();
    entry.node = null;
  }
  entry.rendered = false;
  if (!ui.transcript.children.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = emptyStateText();
    ui.transcript.append(empty);
  }
  updateSend();
  announce("Unsent question dismissed.");
}

function rejectPendingSubmission(requestID, message, code) {
  if (!requestID) {
    return false;
  }
  const entry = submissions.get(requestID);
  if (!entry || (entry.state !== SUBMISSION_PENDING && entry.state !== SUBMISSION_UNCONFIRMED)) {
    return false;
  }
  entry.state = SUBMISSION_REJECTED;
  entry.detail = String(message || code || "The host rejected the question.");
  entry.evidenceDropped = false;
  renderSubmissionEntry(entry);
  updateSend();
  return true;
}

function markPendingSubmissionsUnconfirmed() {
  for (const entry of submissions.values()) {
    if (entry.state !== SUBMISSION_PENDING) {
      continue;
    }
    entry.state = SUBMISSION_UNCONFIRMED;
    entry.detail = "Disconnected before Cake accepted this question.";
    entry.evidenceDropped = false;
    renderSubmissionEntry(entry);
  }
}

function preserveSubmissionsForReset() {
  resetSinceHello = true;
  for (const entry of submissions.values()) {
    entry.rendered = false;
    if (entry.state === SUBMISSION_PENDING || entry.state === SUBMISSION_UNCONFIRMED) {
      entry.state = SUBMISSION_UNCONFIRMED;
      entry.detail = "The host reset its event history before confirming this question.";
      entry.evidenceDropped = true;
    }
    renderSubmissionEntry(entry);
  }
}

function settleSubmissionsAfterReplay(message) {
  const asOf = Number(message?.as_of_seq);
  const reachedLatest = Number.isFinite(asOf)
    ? Math.floor(asOf) >= helloLatestSeq
    : lastSeq >= helloLatestSeq;
  let changed = false;
  for (const entry of submissions.values()) {
    if (
      entry.state === SUBMISSION_UNCONFIRMED &&
      !entry.evidenceDropped &&
      !resetSinceHello &&
      reachedLatest
    ) {
      entry.state = SUBMISSION_FAILED;
      entry.detail = "Cake did not accept this question.";
      changed = true;
    }
    if (!entry.rendered && entry.node) {
      removeEmpty();
      ui.transcript.append(entry.node.root);
      entry.rendered = true;
      changed = true;
    }
    renderSubmissionEntry(entry);
  }
  resetSinceHello = false;
  if (changed) {
    scrollToBottom();
  }
  updateSend();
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
  const unavailable = busy || replaying || viewMode === "history" || !hadHello || pickerBusy;
  const linkMode = projectLinkMode();
  ui.attach.disabled = reading || unavailable;
  ui.attachPages.disabled = unavailable;
  ui.attachPages.title = !hadHello
    ? "Connect to the local host first"
    : !hasPagesCapability
      ? "Update cake-chrome-host to enable multi-page attachments"
      : linkMode && !hasProjectLinksCapability
        ? "Update cake-chrome-host to enable project page links"
        : linkMode
          ? "Choose open tabs to attach their URLs and titles"
          : "Choose open tabs to attach";
  if (!hadHello) {
    ui.attach.title = "Connect to the local host first";
  } else if (linkMode && !hasProjectLinksCapability) {
    ui.attach.title = "Update cake-chrome-host to enable project page links";
  } else if (linkMode) {
    ui.attach.title = activePages().length
      ? "Attach the active tab's URL and replace the attached link"
      : "Attach the active tab's URL after an explicit click";
  } else {
    ui.attach.title = activePages().length
      ? "Read the active tab and replace the attached page"
      : "Read the active tab after an explicit click";
  }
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

function storageScope() {
  return String(windowId);
}

function conversationStorageKey() {
  return `${CONVERSATION_STORAGE_PREFIX}${storageScope()}`;
}

function workspaceStorageKey() {
  return `${WORKSPACE_STORAGE_PREFIX}${storageScope()}`;
}

function viewStartStorageKey() {
  return `${VIEW_START_STORAGE_PREFIX}${storageScope()}`;
}

function attachmentDraftStorageKey() {
  return `${ATTACHMENT_DRAFT_KEY}:${storageScope()}`;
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

async function loadConversationId() {
  const key = conversationStorageKey();
  try {
    const stored = await chrome.storage.session.get(key);
    const existing = stored?.[key];
    if (typeof existing === "string" && existing) {
      conversationId = existing;
      return;
    }
  } catch {
    // A missing session store still gets an in-memory identity.
  }
  conversationId = crypto.randomUUID();
  try {
    await chrome.storage.session.set({[key]: conversationId});
  } catch {
    // The in-memory identity still scopes this panel instance.
  }
}

function saveWorkspaceSelection() {
  chrome.storage.session.set({[workspaceStorageKey()]: selectedWorkspace}).catch(() => {});
}

async function loadWorkspaceSelection() {
  try {
    const key = workspaceStorageKey();
    const stored = await chrome.storage.session.get(key);
    selectedWorkspace = String(stored?.[key] || "");
  } catch {
    selectedWorkspace = "";
  }
}

function saveViewStartSeq() {
  chrome.storage.session.set({[viewStartStorageKey()]: viewStartSeq}).catch(() => {});
}

async function loadViewStartSeq() {
  try {
    const key = viewStartStorageKey();
    const stored = await chrome.storage.session.get(key);
    if (Number.isInteger(stored?.[key]) && stored[key] >= 0) {
      viewStartSeq = stored[key];
      lastSeq = viewStartSeq;
      viewStartInitialized = true;
      return;
    }
  } catch {
    // A missing session cursor starts a fresh view.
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

function requestNewSession() {
  if (!hadHello || !conversationId) {
    return;
  }
  const requestID = crypto.randomUUID();
  newSessionRequests.add(requestID);
  if (newSessionRequests.size > 64) {
    newSessionRequests.delete(newSessionRequests.values().next().value);
  }
  if (!post({
    v: PROTOCOL_VERSION,
    type: "new_session",
    request_id: requestID,
    conversation_id: conversationId,
  })) {
    newSessionRequests.delete(requestID);
  }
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
    option.textContent = workspace.name === workspace.path
      ? workspace.path
      : `${workspace.name} — ${workspace.path}`;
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
    requestNewSession();
    resetSessions();
    beginNewView({
      focus: false,
      clearError: false,
      transition: workspaceSwitchView({lastSeq, workspace: selectedWorkspace}),
    });
    clearAttachmentsForScopeChange();
  }
  if (ui.historyDialog.open) {
    requestSessions();
  }
}

function renderWorkspaceMode() {
  const selected = workspaces.find((workspace) => workspace.path === selectedWorkspace);
  const project = Boolean(selected);
  const checking = project && !hadHello;
  const supported = project && hasProjectToolsCapability;
  const state = !project ? "page" : checking ? "checking" : supported ? "project" : "unsupported";

  ui.workspaceMode.textContent = project ? "Project" : "Page only";
  ui.workspaceMode.dataset.mode = state;
  ui.workspaceMode.title = project
    ? selected.path
    : "Page-only mode: no tools or project configuration.";

  ui.authority.dataset.mode = state;
  ui.authorityWorkspace.hidden = !project;
  ui.authorityName.textContent = selected?.name || "";
  ui.authorityPath.textContent = selected?.path || "";
  if (!project) {
    ui.authorityMode.textContent = "No tools · no project config";
    ui.authorityDetail.textContent =
      "Page text is untrusted reference data. Cake cannot run tools or use project configuration.";
  } else if (checking) {
    ui.authorityMode.textContent = "Project · checking host";
    ui.authorityDetail.textContent = "Connect to the local host to confirm the project tool authority.";
  } else if (!supported) {
    ui.authorityMode.textContent = "Project unavailable · update host";
    ui.authorityDetail.textContent =
      "This host still requires per-tool Chrome approvals. Update cake-chrome-host, run cake-chrome-host install, then reconnect. Page mode still works.";
  } else {
    ui.authorityMode.textContent = "Tools on · Cake policy";
    ui.authorityDetail.textContent =
      "Cake can edit files and run commands in this workspace under your Cake trust, sandbox, hooks, and configured gates. Chrome does not prompt for each tool. Attached pages send only their URL and title; Cake can fetch page content with its tools.";
  }
  updateEmptyState();
  updateSend();
  renderMCPStatus();
}

function emptyStateText() {
  if (!hadHello) {
    return "Cake is offline. Follow the setup steps above, then retry the connection.";
  }
  const selected = workspaces.find((workspace) => workspace.path === selectedWorkspace);
  if (selected) {
    if (!hasProjectToolsCapability) {
      return "Project tools need an updated host. Update cake-chrome-host and reconnect; page mode still works.";
    }
    return `New project session in ${selected.name}. Cake can edit files and run commands under your Cake policy.`;
  }
  return "Page-only session. No tools or project config. Attach this page for context, then ask Cake.";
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
  clearAttachmentNotice();
  if (clear) {
    clearError();
  }
  const next = transition || newSessionView({lastSeq, workspace: selectedWorkspace});
  clearTranscript(emptyStateText());
  ui.usage.textContent = "";
  currentTurn = next.currentTurn;
  currentRequest = next.currentRequest;
  liveSession = next.liveSession || "";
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
  const unavailable = !hadHello || busy || replaying || remoteBusy;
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
  if (remoteBusy) {
    ui.sessionsNote.textContent = "Cake is running in another window; View is available when it finishes.";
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
  if (!sessionID || busy || replaying || remoteBusy || !hadHello) {
    return;
  }
  const requestID = crypto.randomUUID();
  replayRequest = requestID;
  replaySession = sessionID;
  replayResumeCommand = "";
  currentTurn = null;
  currentRequest = null;
  setReplaying(true);
  setStatus("Loading session…", "streaming");
  const message = {
    v: PROTOCOL_VERSION,
    type: "replay",
    request_id: requestID,
    session_id: sessionID,
  };
  if (conversationId) {
    message.conversation_id = conversationId;
  }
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
  hasPagesCapability = false;
  hasProjectToolsCapability = false;
  hasProjectLinksCapability = false;
  mcpAttachPending = false;
  mcpAuthoritative = false;
  mcpPendingRequest = "";
  mcpPendingServer = "";
  setRemoteBusy(false, {announceChange: false});
  renderWorkspaceMode();
  setStatus("Connecting…", "connecting");
  ui.setupRetry.disabled = true;
  updateMenuControls();
  client = createNativeClient({
    onMessage: handleNativeMessage,
    onDisconnect: handleDisconnect,
    onError: (message) => showError(message),
  });
  try {
    if (!client.connect(attachedOnce ? lastSeq : viewStartSeq, conversationId)) {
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
  try {
    return Boolean(client.post(message));
  } catch (error) {
    showError(`Could not send to the local host: ${error?.message || error}`);
    return false;
  }
}

function hostUnavailable(error) {
  client = null;
  hadHello = false;
  hasPagesCapability = false;
  hasProjectToolsCapability = false;
  hasProjectLinksCapability = false;
  mcpAttachPending = false;
  mcpAuthoritative = false;
  mcpPendingRequest = "";
  mcpPendingServer = "";
  workspacesRefreshPending = false;
  renderWorkspaceMode();
  markPendingSubmissionsUnconfirmed();
  setRemoteBusy(false, {announceChange: false});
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
  hasPagesCapability = false;
  hasProjectToolsCapability = false;
  hasProjectLinksCapability = false;
  mcpAttachPending = false;
  mcpAuthoritative = false;
  mcpPendingRequest = "";
  mcpPendingServer = "";
  workspacesRefreshPending = false;
  renderWorkspaceMode();
  markPendingSubmissionsUnconfirmed();
  setRemoteBusy(false, {announceChange: false});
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

function emptyMCPState() {
  return {owner: "", reconnect: false, revision: 0, pending: "", servers: []};
}

function validMCPServerName(value) {
  return typeof value === "string" && MCP_SERVER_PATTERN.test(value);
}

function normalizeMCPServerStatus(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const server = String(raw.server || "");
  if (!validMCPServerName(server) || raw.state !== "unavailable") {
    return null;
  }
  const reason = typeof raw.reason === "string" && MCP_REASON_PATTERN.test(raw.reason)
    ? raw.reason
    : "";
  const hint = typeof raw.hint === "string"
    ? Array.from(raw.hint).slice(0, MAX_MCP_HINT).join("")
    : "";
  return {server, state: "unavailable", reason, hint};
}

function normalizeMCPSnapshot(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const revision = Number(raw.revision);
  if (!Number.isInteger(revision) || revision < 0) {
    return null;
  }
  const owner = typeof raw.owner === "string" ? raw.owner.slice(0, 64) : "";
  if (!owner) {
    return {owner: "", reconnect: false, revision, pending: "", servers: []};
  }
  const pending = validMCPServerName(raw.pending) ? raw.pending : "";
  const byServer = new Map();
  if (Array.isArray(raw.servers)) {
    for (const item of raw.servers) {
      const status = normalizeMCPServerStatus(item);
      if (status) {
        byServer.set(status.server, status);
      }
    }
  }
  const servers = [...byServer.values()].sort((left, right) =>
    left.server < right.server ? -1 : left.server > right.server ? 1 : 0,
  );
  return {owner, reconnect: raw.reconnect === true, revision, pending, servers};
}

function normalizeMCPReconnectResult(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const server = String(raw.server || "");
  const owner = typeof raw.owner === "string" ? raw.owner : "";
  const requestID = typeof raw.request_id === "string" ? raw.request_id : "";
  const revision = Number(raw.revision);
  const state = String(raw.state || "");
  if (!validMCPServerName(server) || !owner || !requestID || !Number.isInteger(revision) || revision < 0) {
    return null;
  }
  if (state !== "ready" && state !== "deferred" && state !== "unavailable") {
    return null;
  }
  const normalized = normalizeMCPServerStatus({...raw, state: "unavailable"});
  return {
    request_id: requestID,
    owner,
    server,
    state,
    reason: state === "unavailable" ? normalized?.reason || "" : "",
    hint: state === "unavailable" ? normalized?.hint || "" : "",
    revision,
  };
}

function applyMCPStatus(message) {
  const next = normalizeMCPSnapshot(message?.mcp);
  if (!next || next.revision < mcpState.revision) {
    return false;
  }
  const ownerChanged = next.owner !== mcpState.owner;
  if (ownerChanged || !next.owner) {
    mcpPendingRequest = "";
    mcpPendingServer = "";
    mcpFeedback.clear();
  }
  const present = new Set(next.servers.map((item) => item.server));
  for (const server of [...mcpFeedback.keys()]) {
    if (!present.has(server)) {
      mcpFeedback.delete(server);
    }
  }
  mcpState = next;
  mcpAuthoritative = true;
  renderMCPStatus();
  return true;
}

function clearMCPStatus() {
  mcpState = emptyMCPState();
  mcpFeedback.clear();
  mcpPendingRequest = "";
  mcpPendingServer = "";
  renderMCPStatus();
}

function handleMCPReconnectResult(message) {
  if (message.conversation_id && !eventConversationApplies({conversation_id: message.conversation_id}, conversationId)) {
    return;
  }
  const result = normalizeMCPReconnectResult(message.mcp_reconnect_result);
  if (!result || !mcpState.owner || result.owner !== mcpState.owner || result.revision < mcpState.revision) {
    return;
  }
  const servers = mcpState.servers.slice();
  const index = servers.findIndex((item) => item.server === result.server);
  let notice = "";
  if (result.state === "unavailable") {
    const entry = {server: result.server, state: "unavailable", reason: result.reason, hint: result.hint};
    if (index >= 0) {
      servers[index] = entry;
    } else {
      servers.push(entry);
    }
    servers.sort((left, right) =>
      left.server < right.server ? -1 : left.server > right.server ? 1 : 0,
    );
    mcpFeedback.set(result.server, {kind: "failed", text: ""});
    notice = `MCP server ${result.server} is still unavailable.`;
  } else {
    if (index >= 0) {
      servers.splice(index, 1);
    }
    mcpFeedback.delete(result.server);
    notice = `MCP server ${result.server} reconnected.`;
  }
  const pending = mcpState.pending === result.server ? "" : mcpState.pending;
  mcpState = {
    ...mcpState,
    revision: Math.max(mcpState.revision, result.revision),
    pending,
    servers,
  };
  if (result.request_id === mcpPendingRequest) {
    mcpPendingRequest = "";
    mcpPendingServer = "";
  }
  renderMCPStatus();
  announce(notice);
}

function renderMCPStatus() {
  const visible = Boolean(
    selectedWorkspace &&
    mcpState.owner &&
    mcpState.servers.length > 0
  );
  ui.mcpStatus.hidden = !visible;
  ui.mcpList.replaceChildren();
  if (!visible) {
    return;
  }
  const pendingAny = Boolean(mcpState.pending) || Boolean(mcpPendingRequest);
  for (const entry of mcpState.servers) {
    const notice = document.createElement("article");
    notice.className = "mcp-notice";
    notice.dataset.server = entry.server;

    const head = document.createElement("div");
    head.className = "mcp-notice-head";
    const title = document.createElement("p");
    title.className = "mcp-notice-title";
    title.textContent = `MCP server "${entry.server}" unavailable.`;
    head.append(title);

    const pendingHere = mcpState.pending === entry.server ||
      (Boolean(mcpPendingRequest) && mcpPendingServer === entry.server);
    if (mcpState.reconnect) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiet mcp-reconnect";
      button.dataset.action = "mcp-reconnect";
      button.dataset.server = entry.server;
      button.disabled = !hadHello || !mcpAuthoritative || pendingAny;
      button.textContent = pendingHere ? "Reconnecting…" : "Reconnect";
      if (!button.disabled) {
        button.title = "Reconnect this MCP server on the current Cake session";
      } else if (pendingAny && !pendingHere) {
        button.title = "Wait for the current MCP reconnect to finish";
      }
      button.addEventListener("click", () => reconnectMCP(entry.server));
      head.append(button);
    }
    notice.append(head);

    if (entry.reason) {
      const reason = document.createElement("p");
      reason.className = "mcp-notice-reason";
      reason.textContent = `Reason: ${entry.reason}.`;
      notice.append(reason);
    }
    if (entry.hint) {
      const hint = document.createElement("p");
      hint.className = "mcp-notice-hint";
      hint.textContent = `Hint: ${entry.hint}`;
      notice.append(hint);
    }

    const feedback = mcpFeedback.get(entry.server);
    const note = document.createElement("p");
    note.className = "mcp-notice-note";
    if (pendingHere) {
      note.textContent = "Reconnecting with the current Cake session settings…";
    } else if (feedback?.kind === "failed") {
      note.textContent = "Reconnect failed. The server is still unavailable.";
    } else if (feedback?.kind === "rejected") {
      note.textContent = `Reconnect rejected: ${feedback.text}`;
    } else if (!mcpState.reconnect) {
      note.textContent =
        "Live reconnect is not available for this Cake session owner. Repair the server externally, then start a new session or restart the Cake session.";
    } else {
      note.textContent =
        "Reconnect attempts this server with the current session settings. Configuration or environment changes require a new session.";
    }
    notice.append(note);
    ui.mcpList.append(notice);
  }
}

function reconnectMCP(server) {
  if (
    !hadHello ||
    !mcpAuthoritative ||
    !mcpState.owner ||
    !mcpState.reconnect ||
    mcpState.pending ||
    mcpPendingRequest ||
    !validMCPServerName(server) ||
    !mcpState.servers.some((entry) => entry.server === server)
  ) {
    return;
  }
  const requestID = crypto.randomUUID();
  mcpPendingRequest = requestID;
  mcpPendingServer = server;
  mcpFeedback.delete(server);
  renderMCPStatus();
  const sent = post({
    v: PROTOCOL_VERSION,
    type: "mcp_reconnect",
    request_id: requestID,
    conversation_id: conversationId,
    owner: mcpState.owner,
    server,
  });
  if (!sent && mcpPendingRequest === requestID) {
    mcpPendingRequest = "";
    mcpPendingServer = "";
    renderMCPStatus();
  }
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
      const latest = Number(message.latest_seq);
      helloLatestSeq = Number.isFinite(latest) && latest >= 0 ? Math.floor(latest) : 0;
      resetSinceHello = false;
      hasPagesCapability =
        Array.isArray(message.capabilities) && message.capabilities.includes(PAGES_CAPABILITY);
      hasProjectToolsCapability =
        Array.isArray(message.capabilities) && message.capabilities.includes(PROJECT_TOOLS_CAPABILITY);
      hasProjectLinksCapability =
        Array.isArray(message.capabilities) && message.capabilities.includes(PROJECT_LINKS_CAPABILITY);
      mcpAttachPending = true;
      mcpAuthoritative = false;
      mcpPendingRequest = "";
      mcpPendingServer = "";
      mcpState = emptyMCPState();
      mcpFeedback.clear();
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
      setRemoteBusy(false, {announceChange: false});
      renderWorkspaceMode();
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
    case "pong":
      break;
    case "error":
      const requestID = String(message.request_id || "");
      const code = String(message.code || "");
      if (requestID && newSessionRequests.delete(requestID) && code === "invalid_message") {
        break;
      }
      const remote = code === "busy" && remoteBusy;
      const text = remote
        ? REMOTE_BUSY_REASON
        : String(message.message || code || "The host rejected the request.");
      const matchedSubmission = rejectPendingSubmission(requestID, text, code);
      if (requestID && requestID === mcpPendingRequest) {
        const server = mcpPendingServer;
        mcpPendingRequest = "";
        mcpPendingServer = "";
        if (mcpState.pending) {
          mcpState = {...mcpState, pending: ""};
        }
        if (server && mcpState.servers.some((entry) => entry.server === server)) {
          const guidance = errorGuidance(code);
          mcpFeedback.set(server, {kind: "rejected", text: guidance?.message || text});
        }
        renderMCPStatus();
      }
      showError(text, remote ? {} : {code});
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
      if (code === "session_not_found") {
        liveSession = "";
      }
      if (!matchedSubmission) {
        if ((code === "busy" || code === "no_active_turn") && (!currentTurn || requestID === currentRequest)) {
          setBusy(false);
        }
        if (
          [
            "workspace_not_allowed",
            "workspaces_unavailable",
            "sessions_unavailable",
            "session_not_found",
            "environment_unavailable",
            "invalid_message",
          ].includes(code) &&
          !currentTurn
        ) {
          currentRequest = null;
          setBusy(false);
          setStatus("Connected", "connected");
        }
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
    case "mcp_status":
      if (message.conversation_id && !eventConversationApplies({conversation_id: message.conversation_id}, conversationId)) {
        break;
      }
      mcpAttachPending = false;
      applyMCPStatus(message);
      break;
    case "mcp_reconnect_result":
      handleMCPReconnectResult(message);
      break;
    case "state":
      applyState(message);
      settleSubmissionsAfterReplay(message);
      break;
    case "event":
      if (!message.event || !Number.isInteger(message.seq) || message.seq <= lastSeq) {
        return;
      }
      if (!eventConversationApplies(message.event, conversationId)) {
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
  resetModelWait();
  const next = resetView({oldestSeq: message.oldest_seq, mode: viewMode});
  lastSeq = next.lastSeq;
  viewStartSeq = next.viewStartSeq;
  viewStartInitialized = next.viewStartInitialized;
  saveViewStartSeq();
  preserveSubmissionsForReset();
  clearTranscript("", {keepSubmissions: true});
  replayRequest = null;
  replaySession = next.replaySession;
  replayResumeCommand = next.replayResumeCommand;
  liveSession = next.liveSession || "";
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

function applyState(message) {
  if (!stateApplies({asOfSeq: message.as_of_seq, lastSeq})) {
    return;
  }
  const operation = message.operation && typeof message.operation === "object"
    ? message.operation
    : {kind: "idle"};
  if (!operationConversationApplies(operation, conversationId)) {
    return;
  }
  if (mcpAttachPending) {
    mcpAttachPending = false;
    mcpAuthoritative = true;
    if (message.mcp && typeof message.mcp === "object") {
      applyMCPStatus(message);
    } else {
      clearMCPStatus();
    }
    renderMCPStatus();
  } else if (message.mcp && typeof message.mcp === "object") {
    applyMCPStatus(message);
  }
  switch (operation.kind) {
    case "turn":
      setRemoteBusy(false, {announceChange: false});
      currentTurn = operation.turn_id ? String(operation.turn_id) : null;
      currentRequest = operation.request_id ? String(operation.request_id) : null;
      currentWorkspace = String(operation.workspace || "");
      if (operation.session_id) {
        liveSession = String(operation.session_id);
      }
      replayRequest = null;
      replaySession = "";
      replayResumeCommand = "";
      setReplaying(false);
      setViewMode("live");
      setBusy(true);
      startTurnTimer(operation.turn_id || "");
      setStatus("Reconnecting to active turn…", "streaming");
      announce("Reconnected to an active turn.");
      break;
    case "replay":
      setRemoteBusy(false, {announceChange: false});
      currentTurn = null;
      currentRequest = null;
      currentWorkspace = String(operation.workspace || "");
      liveSession = "";
      replayRequest = null;
      replaySession = String(operation.session_id || "");
      replayResumeCommand = String(operation.resume_command || "");
      setBusy(false);
      setViewMode("history");
      setReplaying(true);
      setStatus("Reconnecting to active replay…", "streaming");
      announce("Reconnected to an active session replay.");
      break;
    case "idle":
      currentTurn = null;
      currentRequest = null;
      replayRequest = null;
      setBusy(false);
      setReplaying(false);
      setRemoteBusy(Boolean(operation.busy));
      restoreIdleOwner(operation);
      setStatus("Connected", "connected");
      break;
    default:
      break;
  }
}

function renderAcceptedPrompt(event) {
  const requestID = typeof event.request_id === "string" ? event.request_id : "";
  const prompt = typeof event.prompt === "string" ? event.prompt : "";
  const entry = requestID ? submissions.get(requestID) : null;
  if (entry) {
    submissions.delete(requestID);
    entry.state = SUBMISSION_ACCEPTED;
    entry.detail = "";
    entry.evidenceDropped = false;
    promoteSubmissionNode(entry);
    if (shouldClearComposer({current: ui.prompt.value, submitted: entry.draft})) {
      ui.prompt.value = "";
    }
    updateSend();
    return;
  }
  if (prompt) {
    addMessage("user", "You", prompt);
  }
}

function applyEvent(event) {
  switch (event.type) {
    case "turn.accepted":
      setRemoteBusy(false, {announceChange: false});
      renderAcceptedPrompt(event);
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
      startTurnTimer(event.turn_id || "");
      announce("Cake is working.");
      break;
    case "turn.started":
      currentTurn = event.turn_id || currentTurn;
      rememberLiveSession(event.session_id);
      setStatus("Streaming", "streaming");
      startTurnTimer(event.turn_id || currentTurn || "");
      beginModelWait();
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
    case "compaction.started":
      beginCompaction();
      break;
    case "compaction.completed":
      completeCompaction(event);
      break;
    case "session.replay.started":
      setRemoteBusy(false, {announceChange: false});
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
  noteAssistantOutput();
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
  noteAssistantOutput();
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
  resetModelWait();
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
  noteAssistantOutput();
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

function startSessionReplay(event) {
  resetModelWait();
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
  liveSession = next.liveSession || "";
  currentWorkspace = next.currentWorkspace;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
  sawAssistantFinal = false;
  ui.usage.textContent = "";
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

function restoreIdleOwner(operation) {
  const sessionID = typeof operation.session_id === "string" ? operation.session_id : "";
  if (!sessionID) {
    return;
  }
  const workspace = String(operation.workspace || "");
  const mode = String(operation.mode || "");
  if (mode === "project") {
    if (!selectedWorkspace || workspace !== selectedWorkspace) {
      return;
    }
  } else if (mode !== "page" || selectedWorkspace) {
    return;
  }
  liveSession = sessionID;
}

function beginCompaction() {
  removeEmpty();
  const node = document.createElement("div");
  node.className = "compaction-progress";
  node.textContent = "Compacting context…";
  ui.transcript.append(node);
  compactingRows.push(node);
  scrollToBottom();
}

function settleCompactionRows(text) {
  while (compactingRows.length) {
    const node = compactingRows.pop();
    node.className = "compaction-result";
    node.textContent = text;
  }
}

function compactionText(event) {
  const status = String(event.status || "");
  const elapsed = Number.isFinite(event.elapsed_ms) ? formatCompactionElapsed(event.elapsed_ms) : "";
  const duration = elapsed ? ` (${elapsed})` : "";
  if (status === "no_op") {
    return `Context compaction skipped: no change needed${duration}.`;
  }
  if (status === "no_fit") {
    return `Context compaction skipped: no room to compact${duration}.`;
  }
  if (status === "failed") {
    return `Context compaction failed${duration}.`;
  }
  if (status === "interrupted") {
    return "Context compaction interrupted.";
  }
  if (status === "committed") {
    const before = Number.isFinite(event.before_tokens) ? event.before_tokens : null;
    const after = Number.isFinite(event.after_tokens) ? event.after_tokens : null;
    let tokens = "";
    if (before !== null && after !== null) {
      tokens = `${formatNumber(before)} → ${formatNumber(after)} tokens`;
    } else if (after !== null) {
      tokens = `${formatNumber(after)} tokens`;
    } else if (before !== null) {
      tokens = `${formatNumber(before)} tokens`;
    }
    return `Context compacted${tokens ? `: ${tokens}` : ""}${duration}.`;
  }
  return `Context compaction ended${duration}.`;
}

function formatCompactionElapsed(ms) {
  const value = Math.max(0, Number(ms));
  if (value < 1000) {
    return `${Math.round(value)}ms`;
  }
  const seconds = value / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${minutes}m ${remainder}s`;
}

function completeCompaction(event) {
  const node = compactingRows.pop() || document.createElement("div");
  node.className = event.status === "failed" ? "compaction-result failed" : "compaction-result";
  node.textContent = compactionText(event);
  if (!node.parentNode) {
    removeEmpty();
    ui.transcript.append(node);
  }
  scrollToBottom();
}

function completeTurn(event) {
  settleCompactionRows("Context compaction interrupted.");
  setBusy(false);
  setStatus("Connected", "connected");
  const cancelled = event.subtype === "cancelled";
  const interrupted = event.subtype === "interrupted" || event.error === "stopped by user" || cancelled;
  const elapsed = Number.isFinite(event.duration_ms)
    ? ` in ${(event.duration_ms / 1000).toFixed(1)}s`
    : "";
  let footerLabel = "Done";
  if (interrupted) {
    footerLabel = "Stopped";
    addSystem(cancelled ? (event.error || "Cancelled.") : "Stopped.");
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
    rememberLiveSession(event.session_id);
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
  settleCompactionRows("Context compaction interrupted.");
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

function rememberLiveSession(sessionID) {
  const id = String(sessionID || "");
  if (!id) {
    return;
  }
  if (!liveSession || liveSession === id) {
    liveSession = id;
  }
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

function clearTranscript(text = "", {keepSubmissions = false} = {}) {
  compactingRows = [];
  markdownPending.clear();
  if (!keepSubmissions) {
    for (const entry of submissions.values()) {
      entry.node = null;
      entry.rendered = false;
    }
    submissions.clear();
  } else {
    for (const entry of submissions.values()) {
      entry.rendered = false;
    }
  }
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
  const linkMode = projectLinkMode();
  if (linkMode && !hasProjectLinksCapability) {
    showError(
      "Project page links need a newer cake-chrome-host. Install it, reconnect, then try again.",
      {action: "settings", section: "about", command: "cake-chrome-host install"},
    );
    return;
  }
  ui.attach.dataset.reading = "true";
  updateAttachControls();
  try {
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    if (!tab?.id) {
      throw new Error(`There is no active tab to ${linkMode ? "attach" : "read"}.`);
    }
    if (linkMode) {
      const eligibility = tabEligibility(tab);
      if (!eligibility.eligible) {
        throw new Error(eligibility.reason || "This tab cannot be attached");
      }
      pageDraft = capturedLinkPage(tab, Date.now());
    } else {
      const [{result}] = await chrome.scripting.executeScript({
        target: {tabId: tab.id},
        func: extractPage,
        args: [MAX_PAGE_TEXT, MAX_SELECTION],
      });
      if (!result) {
        throw new Error("The page returned no readable text.");
      }
      pageDraft = capturedPage(tab, result, Date.now());
    }
    pageDraftIsNew = true;
    pageEditIndex = null;
    openPageDialog();
  } catch (error) {
    showError(
      `Could not ${linkMode ? "attach this page's URL" : "read this page"}: ${error.message || error}. Click the Cake toolbar icon on the page to grant access, then try again.`,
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
  const linkMode = projectLinkMode();
  ui.pageHeading.textContent = linkMode ? "Link attachment" : "Page attachment";
  ui.pageModeField.hidden = linkMode;
  ui.pageTextField.hidden = linkMode;
  ui.pageSelectionField.hidden = linkMode;
  if (!linkMode) {
    ui.pageMode.value = normalizeContentMode(pageDraft.contentMode, pageDraft);
  }
  ui.pageUrl.value = pageDraft.url;
  ui.pageTitle.value = pageDraft.title;
  ui.pageText.value = linkMode ? "" : pageDraft.text;
  ui.pageSelection.value = linkMode ? "" : pageDraft.selection;
  ui.pageRemove.hidden = !(attachedPage || pageEditIndex !== null);
  ui.pageSave.textContent = linkMode
    ? (pageDraftIsNew ? "Attach link" : "Save link")
    : (pageDraftIsNew ? "Use page" : "Save page");
  updatePageDraftMeta();
  if (!ui.pageDialog.open) {
    ui.pageDialog.showModal();
  }
  (linkMode ? ui.pageUrl : ui.pageText).focus();
}

function updatePageDraftMeta() {
  if (projectLinkMode()) {
    const hasUrl = pageHasLink({url: ui.pageUrl.value});
    ui.pageMeta.textContent = hasUrl ? PAGE_LINK_NOTE : PAGE_LINK_EMPTY_NOTE;
    ui.pageSave.disabled = !hasUrl;
    ui.pageSave.title = hasUrl ? "" : PAGE_LINK_EMPTY_NOTE;
    return;
  }
  const mode = normalizeContentMode(ui.pageMode.value, pageDraft || {});
  const text = truncateUtf8(ui.pageText.value, MAX_PAGE_TEXT);
  const selection = truncateUtf8(ui.pageSelection.value, MAX_SELECTION);
  const content = pageContent({text: text.text, selection: selection.text}, mode);
  const textUnchanged = pageDraft && ui.pageText.value === pageDraft.text;
  const selectionUnchanged = pageDraft && ui.pageSelection.value === pageDraft.selection;
  let textTruncated = "";
  if (mode !== CONTENT_MODE_SELECTION) {
    if (textUnchanged && pageDraft.textTruncated) {
      textTruncated = ` · truncated from ${formatNumber(pageDraft.textLength)} characters`;
    } else if (!textUnchanged && text.truncated) {
      textTruncated = " · edit exceeds 60,000 bytes and will be trimmed on save";
    }
  }
  const count = `${formatNumber(text.text.length)} / ${formatNumber(MAX_PAGE_TEXT)} characters`;
  ui.pageCount.textContent = `${count}${textTruncated}`;

  let selectionTruncated = "";
  if (mode !== CONTENT_MODE_FULL) {
    if (selectionUnchanged && pageDraft.selectionTruncated) {
      selectionTruncated = `truncated from ${formatNumber(pageDraft.selectionLength)} characters`;
    } else if (!selectionUnchanged && selection.truncated) {
      selectionTruncated = "edit exceeds 20,000 bytes and will be trimmed on save";
    }
  }
  ui.selectionCount.textContent = `${formatNumber(selection.text.length)} / ${formatNumber(MAX_SELECTION)} characters`;
  ui.selectionNote.hidden = !selectionTruncated;
  ui.selectionNote.textContent = selectionTruncated;

  const hasContent = Boolean(content.text || content.selection);
  let note = PAGE_EDIT_NOTE;
  if (!hasContent) {
    note = PAGE_EMPTY_NOTE;
  } else if (mode === CONTENT_MODE_SELECTION) {
    note = "Only selected text is sent. Page text stays editable but is not transmitted.";
  } else if (mode === CONTENT_MODE_FULL) {
    note = "Full page text is sent. Selection stays editable but is not transmitted.";
  }
  ui.pageMeta.textContent = note;
  ui.pageSave.disabled = !hasContent;
  ui.pageSave.title = hasContent ? "" : PAGE_EMPTY_NOTE;
}

function pageLabel(page) {
  return String(page?.title || page?.url || "Untitled page");
}

function pageDomain(url) {
  try {
    return new URL(String(url || "")).hostname;
  } catch {
    return "";
  }
}

function groupColor(color) {
  return GROUP_COLORS[String(color || "").toLowerCase()] || "var(--muted)";
}

function activePages() {
  if (attachedPages.length) {
    return attachedPages;
  }
  return attachedPage ? [attachedPage] : [];
}

function previewAttachedPage() {
  if (attachedPages.length) {
    openCapturedDialog(attachedPages, {existing: true});
    return;
  }
  if (!attachedPage) {
    return;
  }
  pageDraft = {...attachedPage};
  pageDraftIsNew = false;
  pageEditIndex = null;
  openPageDialog();
}

function savePageDraft() {
  if (!pageDraft) {
    return;
  }
  const linkMode = projectLinkMode();
  const edited = linkMode
    ? applyLinkEdits(
        pageDraft,
        {
          url: ui.pageUrl.value,
          title: ui.pageTitle.value,
        },
        {
          maxUrlBytes: MAX_PAGE_URL,
          maxTitleBytes: MAX_PAGE_TITLE,
        },
      )
    : applyPageEdits(
        pageDraft,
        {
          url: ui.pageUrl.value,
          title: ui.pageTitle.value,
          text: ui.pageText.value,
          selection: ui.pageSelection.value,
          contentMode: ui.pageMode.value,
        },
        {
          maxUrlBytes: MAX_PAGE_URL,
          maxTitleBytes: MAX_PAGE_TITLE,
          maxTextBytes: MAX_PAGE_TEXT,
          maxSelectionBytes: MAX_SELECTION,
        },
      );
  if (linkMode ? !pageHasLink(edited) : !pageHasContent(edited)) {
    updatePageDraftMeta();
    (linkMode ? ui.pageUrl : ui.pageText).focus();
    return;
  }
  const editingIndex = pageEditIndex;
  pageDraft = null;
  pageDraftIsNew = false;
  pageEditIndex = null;
  ui.pageDialog.close();
  if (editingIndex !== null) {
    capturedBatch[editingIndex] = edited;
    capturedNote = "";
    renderCapturedDialog();
    return;
  }
  attachedPage = edited;
  attachedPages = [];
  persistAttachments();
  clearAttachmentNotice();
  renderPage();
  ui.attachmentPreview.focus({preventScroll: true});
}

function cancelPageDraft() {
  const editingCaptured = pageEditIndex !== null;
  pageDraft = null;
  pageDraftIsNew = false;
  pageEditIndex = null;
  ui.pageDialog.close();
  if (editingCaptured) {
    renderCapturedDialog();
    return;
  }
  const target = activePages().length ? ui.attachmentPreview : ui.attach;
  target.focus({preventScroll: true});
}

function removeAttachedPage() {
  if (pageEditIndex !== null) {
    capturedBatch.splice(pageEditIndex, 1);
    pageDraft = null;
    pageDraftIsNew = false;
    pageEditIndex = null;
    ui.pageDialog.close();
    capturedNote = "";
    renderCapturedDialog();
    return;
  }
  attachedPage = null;
  attachedPages = [];
  pageDraft = null;
  pageDraftIsNew = false;
  ui.pageDialog.close();
  persistAttachments();
  clearAttachmentNotice();
  renderPage();
  ui.attach.focus({preventScroll: true});
}

function renderPage() {
  const pages = activePages();
  const linkMode = projectLinkMode();
  ui.attachPages.textContent = linkMode ? "Attach links…" : "Attach pages…";
  ui.attachmentAdd.title = linkMode ? "Add more links" : "Add more pages";
  ui.attachmentAdd.setAttribute("aria-label", linkMode ? "Add more links" : "Add more pages");
  if (!pages.length) {
    ui.attachmentChip.hidden = true;
    ui.attachmentAdd.hidden = true;
    ui.attachmentLabel.textContent = linkMode ? "Link" : "Page";
    ui.attachmentTitle.textContent = "";
    ui.attachmentTitle.title = "";
    ui.attachmentPreview.title = linkMode
      ? "Preview and edit the attached link"
      : "Preview and edit the attached page";
    ui.attach.textContent = linkMode ? "Attach link" : "Attach page";
    ui.detach.title = linkMode ? "Remove the attached link" : "Remove the attached page";
    ui.detach.setAttribute("aria-label", linkMode ? "Remove attached link" : "Remove attached page");
    updateAttachControls();
    return;
  }
  ui.attachmentChip.hidden = false;
  ui.attachmentAdd.hidden = pages.length < 2;
  if (pages.length === 1) {
    const page = pages[0];
    const title = pageLabel(page);
    ui.attachmentLabel.textContent = linkMode ? "Link" : "Page";
    ui.attachmentTitle.textContent = title;
    ui.attachmentTitle.title = linkMode
      ? `${title}\n${page.url}`
      : `${title}\n${page.url}\n${formatNumber(page.text.length)} characters`;
    ui.attachmentPreview.title = linkMode
      ? "Preview and edit the attached link"
      : "Preview and edit the attached page";
    ui.attach.textContent = linkMode ? "Replace link" : "Replace page";
    ui.detach.title = linkMode ? "Remove the attached link" : "Remove the attached page";
    ui.detach.setAttribute("aria-label", linkMode ? "Remove attached link" : "Remove attached page");
  } else {
    const titles = pages.map(pageLabel);
    const noun = linkMode ? "links" : "pages";
    ui.attachmentLabel.textContent = linkMode ? "Links" : "Pages";
    const summary = `${pages.length} ${noun} · ${titles.slice(0, 2).join(", ")}`;
    ui.attachmentTitle.textContent = `${summary}${titles.length > 2 ? ", …" : ""}`;
    ui.attachmentTitle.title = `${pages.length} ${noun}\n${pages
      .map((page) => `${pageLabel(page)}\n${page.url}`)
      .join("\n\n")}`;
    ui.attachmentPreview.title = linkMode
      ? "Preview and edit the attached links"
      : "Preview and edit the attached pages";
    ui.attach.textContent = linkMode ? "Replace links" : "Replace pages";
    ui.detach.title = linkMode ? "Remove all attached links" : "Remove all attached pages";
    ui.detach.setAttribute("aria-label", linkMode ? "Remove attached links" : "Remove attached pages");
  }
  updateAttachControls();
  updateSubmissionControls();
}

function setAttachmentNotice(text) {
  const value = String(text || "").trim();
  ui.attachmentNote.textContent = value;
  ui.attachmentNote.hidden = !value;
  if (value) {
    announce(value);
  }
}

function clearAttachmentNotice() {
  ui.attachmentNote.textContent = "";
  ui.attachmentNote.hidden = true;
}

function persistAttachments() {
  const pages = activePages().map((page) => ({...page}));
  const draft = pages.length
    ? attachmentDraft({workspace: selectedWorkspace, pages})
    : null;
  attachmentPersist = attachmentPersist
    .then(() => {
      const key = attachmentDraftStorageKey();
      if (!draft) {
        return chrome.storage.session.remove(key);
      }
      return chrome.storage.session.set({[key]: draft});
    })
    .catch(() => {});
  return attachmentPersist;
}

async function loadAttachmentDraft() {
  const key = attachmentDraftStorageKey();
  let stored;
  try {
    stored = await chrome.storage.session.get(key);
  } catch {
    return;
  }
  const draft = stored?.[key];
  const result = restoreAttachmentDraft(draft, {workspace: selectedWorkspace});
  if (result.pages.length) {
    attachedPage = result.pages.length === 1 ? {...result.pages[0]} : null;
    attachedPages = result.pages.length > 1 ? result.pages : [];
    renderPage();
    if (projectLinkMode()) {
      persistAttachments();
    }
    return;
  }
  if (draft && result.hadPages && result.reason === "scope") {
    setAttachmentNotice(
      "Attachments cleared because the panel reopened in a different workspace or mode.",
    );
  }
  if (draft) {
    try {
      await chrome.storage.session.remove(key);
    } catch {
      // A missing session store only means the draft cannot be restored.
    }
  }
}

function clearAttachmentsForScopeChange() {
  const hadPages = activePages().length > 0;
  attachedPage = null;
  attachedPages = [];
  pageDraft = null;
  pageDraftIsNew = false;
  pageEditIndex = null;
  capturedBatch = [];
  capturedReadFailures = [];
  capturedNote = "";
  capturedExisting = false;
  pickerAppend = false;
  if (ui.pageDialog.open) {
    ui.pageDialog.close();
  }
  if (ui.capturedDialog.open) {
    ui.capturedDialog.close();
  }
  if (ui.tabsDialog.open) {
    ui.tabsDialog.close();
  }
  persistAttachments();
  renderPage();
  if (hadPages) {
    setAttachmentNotice(
      "Attachments cleared because the workspace or mode changed. Attach again in the new mode.",
    );
  }
}

function detachPage() {
  attachedPage = null;
  attachedPages = [];
  persistAttachments();
  renderPage();
  clearAttachmentNotice();
}

function startPagesPicker({append = false} = {}) {
  clearError();
  if (busy || replaying || viewMode === "history" || !hadHello || pickerBusy) {
    return;
  }
  if (!hasPagesCapability) {
    showError(
      "Multi-page attachments need a newer cake-chrome-host. Install it, reconnect, then try again.",
      {action: "settings", section: "about", command: "cake-chrome-host install"},
    );
    return;
  }
  if (projectLinkMode() && !hasProjectLinksCapability) {
    showError(
      "Project page links need a newer cake-chrome-host. Install it, reconnect, then try again.",
      {action: "settings", section: "about", command: "cake-chrome-host install"},
    );
    return;
  }
  pickerAppend = Boolean(append);
  let request;
  try {
    request = chrome.permissions.request({
      permissions: ["tabGroups"],
      origins: ["http://*/*", "https://*/*"],
    });
  } catch (error) {
    pickerAppend = false;
    showError(`Could not request tab access: ${error.message || error}`, {
      action: "retry",
      retry: "pages",
    });
    return;
  }
  Promise.resolve(request)
    .then((granted) => {
      if (!granted) {
        pickerAppend = false;
        showError(
          "Chrome did not grant access to tab titles and groups. Attach page still works.",
          {action: "retry", retry: "pages"},
        );
        return undefined;
      }
      if (!hadHello || busy || replaying || viewMode === "history") {
        pickerAppend = false;
        return undefined;
      }
      return openTabsPicker();
    })
    .catch((error) => {
      pickerAppend = false;
      showError(`Could not open the tab picker: ${error.message || error}`);
    });
}

async function openTabsPicker() {
  const linkMode = projectLinkMode();
  ui.tabsHeading.textContent = linkMode ? "Attach links" : "Attach pages";
  ui.tabsNote.textContent = "Reading open tabs…";
  ui.tabsList.replaceChildren();
  ui.tabsCount.textContent = "";
  ui.tabsRead.disabled = true;
  ui.tabsProgress.hidden = true;
  ui.tabsSearch.value = "";
  if (!ui.tabsDialog.open) {
    ui.tabsDialog.showModal();
  }
  try {
    const tabs = await chrome.tabs.query({});
    let groups = [];
    try {
      groups = await chrome.tabGroups.query({});
    } catch {
      groups = [];
    }
    let windows = [];
    try {
      windows = await chrome.windows.getAll({populate: false});
    } catch {
      windows = [];
    }
    let currentWindow = null;
    try {
      currentWindow = await chrome.windows.getCurrent();
    } catch {
      currentWindow = null;
    }
    pickerTabs = dedupeTabs(Array.isArray(tabs) ? tabs : []);
    pickerGroups = Array.isArray(groups) ? groups : [];
    pickerWindowOrder = (Array.isArray(windows) ? windows : [])
      .map((window) => window?.id)
      .filter(Number.isInteger);
    pickerCurrentWindowId = Number.isInteger(currentWindow?.id)
      ? currentWindow.id
      : inferCurrentWindow();
    if (pickerCurrentWindowId !== null) {
      pickerWindowOrder = [
        pickerCurrentWindowId,
        ...pickerWindowOrder.filter((windowId) => windowId !== pickerCurrentWindowId),
      ];
    }
    for (const tab of pickerTabs) {
      if (!pickerWindowOrder.includes(tab.windowId)) {
        pickerWindowOrder.push(tab.windowId);
      }
    }
    pickerSelected = new Set();
    ui.tabsScope.value = pickerCurrentWindowId === null ? "all" : "window";
    const active = pickerTabs.find(
      (tab) => tab.windowId === pickerCurrentWindowId && tab.active && tabEligibility(tab).eligible,
    );
    if (active) {
      pickerSelected.add(active.id);
    }
    if (!ui.tabsDialog.open) {
      return;
    }
    renderTabsPicker();
    ui.tabsNote.textContent = pickerTabs.length
      ? pickerDescription()
      : "No open tabs were found.";
    ui.tabsSearch.focus();
  } catch (error) {
    ui.tabsDialog.close();
    showError(`Could not list open tabs: ${error.message || error}`);
  }
}

function inferCurrentWindow() {
  const active = pickerTabs.find((tab) => tab.active);
  return active ? active.windowId : (pickerTabs[0]?.windowId ?? null);
}

function pickerDescription() {
  return projectLinkMode()
    ? "Select up to 10 tabs. Only the selected URLs and titles are attached."
    : "Select up to 10 tabs. Only the selected pages are read.";
}

function visiblePickerTabs() {
  return filterTabs(pickerTabs, {
    scope: ui.tabsScope.value,
    windowId: pickerCurrentWindowId,
    search: ui.tabsSearch.value,
  });
}

function renderTabsPicker() {
  const visible = visiblePickerTabs();
  const sections = tabSections(visible, pickerGroups, pickerWindowOrder);
  ui.tabsList.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement("p");
    empty.className = "tabs-empty";
    empty.textContent = pickerTabs.length
      ? "No tabs match this filter."
      : "No open tabs were found.";
    ui.tabsList.append(empty);
    updatePickerControls();
    return;
  }
  for (const section of sections) {
    const windowNode = document.createElement("section");
    windowNode.className = "tab-window";
    const windowHead = document.createElement("h3");
    windowHead.className = "tab-window-head";
    windowHead.textContent = pickerWindowLabel(section.windowId);
    windowNode.append(windowHead);
    for (const group of section.groups) {
      const groupNode = document.createElement("section");
      groupNode.className = "tab-group";
      const groupHead = document.createElement("div");
      groupHead.className = "tab-group-head";
      const dot = document.createElement("span");
      dot.className = "group-dot";
      dot.style.setProperty("--group-color", groupColor(group.color));
      const groupTitle = document.createElement("span");
      groupTitle.className = "tab-group-title";
      groupTitle.textContent = group.title;
      groupHead.append(dot, groupTitle);
      if (group.groupId !== TAB_GROUP_NONE) {
        const selectGroup = document.createElement("button");
        selectGroup.type = "button";
        selectGroup.className = "tab-group-select";
        selectGroup.textContent = "Select group";
        selectGroup.dataset.windowId = String(section.windowId);
        selectGroup.dataset.groupId = String(group.groupId);
        selectGroup.disabled = pickerBusy || !group.tabs.some((tab) => tabEligibility(tab).eligible);
        groupHead.append(selectGroup);
      }
      groupNode.append(groupHead);
      for (const tab of group.tabs) {
        groupNode.append(tabRow(tab, group));
      }
      windowNode.append(groupNode);
    }
    ui.tabsList.append(windowNode);
  }
  updatePickerControls();
}

function pickerWindowLabel(windowId) {
  if (windowId === pickerCurrentWindowId) {
    return "This window";
  }
  const index = pickerWindowOrder.indexOf(windowId);
  return index >= 0 ? `Window ${index + 1}` : "Window";
}

function tabRow(tab, group = null) {
  const eligibility = tabEligibility(tab);
  const url = String(tab.url || tab.pendingUrl || "");
  const row = document.createElement("label");
  row.className = "tab-row";
  row.dataset.eligible = String(eligibility.eligible);
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = pickerSelected.has(tab.id);
  checkbox.disabled = pickerBusy || !eligibility.eligible;
  checkbox.dataset.tabId = String(tab.id);
  checkbox.setAttribute("aria-label", pageLabel({title: tab.title, url}));
  const main = document.createElement("span");
  main.className = "tab-main";
  const title = document.createElement("span");
  title.className = "tab-title";
  title.textContent = pageLabel({title: tab.title, url});
  const detail = document.createElement("span");
  detail.className = eligibility.eligible ? "tab-url" : "tab-reason";
  detail.textContent = eligibility.eligible
    ? pageDomain(url) || url
    : eligibility.reason;
  main.append(title, detail);
  const badges = document.createElement("span");
  badges.className = "tab-badges";
  if (group && group.groupId !== TAB_GROUP_NONE) {
    badges.append(tabBadge(group.title));
  }
  if (tab.active) {
    badges.append(tabBadge("Active"));
  }
  if (tab.pinned) {
    badges.append(tabBadge("Pinned"));
  }
  if (tab.status === "loading") {
    badges.append(tabBadge("Loading"));
  }
  row.append(checkbox, main, badges);
  return row;
}

function tabBadge(label) {
  const badge = document.createElement("span");
  badge.className = "tab-badge";
  badge.textContent = label;
  return badge;
}

function updatePickerControls() {
  const count = pickerSelected.size;
  const visible = visiblePickerTabs();
  const selectable = visible.filter((tab) => tabEligibility(tab).eligible);
  ui.tabsCount.textContent = `${count} / ${MAX_PAGES} selected`;
  if (projectLinkMode()) {
    ui.tabsRead.textContent = count === 0
      ? "Attach links"
      : count === 1
        ? "Attach 1 link"
        : `Attach ${count} links`;
    ui.tabsRead.title = count === 0
      ? "Select at least one tab"
      : "Attach the selected URLs and titles";
  } else {
    ui.tabsRead.textContent = count === 0 ? "Read pages" : count === 1 ? "Read 1 page" : `Read ${count} pages`;
    ui.tabsRead.title = count === 0 ? "Select at least one tab" : "Read the selected pages";
  }
  ui.tabsRead.disabled = pickerBusy || count === 0 || count > MAX_PAGES;
  ui.tabsSelectAll.disabled = pickerBusy || !selectable.some((tab) => !pickerSelected.has(tab.id));
  ui.tabsClear.disabled = pickerBusy || count === 0;
  ui.tabsScope.disabled = pickerBusy;
  ui.tabsSearch.disabled = pickerBusy;
  ui.tabsCancel.disabled = pickerBusy;
  ui.tabsClose.disabled = pickerBusy;
  ui.tabsCancelRead.disabled = !pickerBusy;
}

function selectPickerTabs(tabs) {
  const result = selectEligibleTabs(pickerSelected, tabs, MAX_PAGES);
  pickerSelected = result.selected;
  if (result.rejected.length) {
    const noun = result.rejected.length === 1 ? "tab was" : "tabs were";
    ui.tabsNote.textContent = `Only ${MAX_PAGES} pages can be attached; ${result.rejected.length} ${noun} not selected.`;
  } else {
    ui.tabsNote.textContent = pickerDescription();
  }
  renderTabsPicker();
}

function togglePickerTab(checkbox) {
  const tabId = Number(checkbox.dataset.tabId);
  const tab = pickerTabs.find((candidate) => candidate.id === tabId);
  if (!tab) {
    return;
  }
  if (checkbox.checked) {
    if (!tabEligibility(tab).eligible) {
      checkbox.checked = false;
      return;
    }
    if (pickerSelected.size >= MAX_PAGES) {
      checkbox.checked = false;
      ui.tabsNote.textContent = `Only ${MAX_PAGES} pages can be attached. Deselect a tab first.`;
      return;
    }
    pickerSelected.add(tab.id);
  } else {
    pickerSelected.delete(tab.id);
  }
  updatePickerControls();
}

function cancelPickerRead() {
  if (!pickerBusy) {
    return;
  }
  pickerCancelled = true;
  ui.tabsProgressText.textContent = "Cancelling…";
}

function finishCapturedPages(pages, failures) {
  const append = pickerAppend;
  let nextPages = pages;
  let note = "";
  if (append && attachedPages.length) {
    const merged = mergeCapturedPages(attachedPages, pages, MAX_PAGES);
    nextPages = merged.pages;
    const changes = [];
    if (merged.duplicates.length) {
      changes.push(`${merged.duplicates.length} duplicate${merged.duplicates.length === 1 ? "" : "s"} skipped`);
    }
    if (merged.rejected.length) {
      changes.push(`${merged.rejected.length} over the ${MAX_PAGES}-page limit`);
    }
    if (changes.length) {
      note = `Added pages: ${changes.join(" · ")}.`;
    }
  }
  ui.tabsDialog.close();
  openCapturedDialog(nextPages, {
    existing: append && attachedPages.length > 0,
    failures,
    note,
  });
}

async function readSelectedTabs() {
  if (pickerBusy) {
    return;
  }
  const selected = pickerTabs.filter((tab) => pickerSelected.has(tab.id));
  if (!selected.length || selected.length > MAX_PAGES) {
    return;
  }
  if (projectLinkMode()) {
    const pages = selected
      .filter((tab) => tabEligibility(tab).eligible)
      .map((tab) => capturedLinkPage(tab, Date.now()));
    if (!pages.length) {
      ui.tabsNote.textContent = "No selected tabs have an attachable URL.";
      renderTabsPicker();
      showError("Could not attach the selected pages: no eligible URLs.");
      return;
    }
    finishCapturedPages(pages, []);
    return;
  }
  pickerBusy = true;
  pickerCancelled = false;
  ui.tabsProgress.hidden = false;
  ui.tabsProgressText.textContent = `Reading 0 of ${selected.length} pages…`;
  renderTabsPicker();
  const results = new Array(selected.length);
  const failures = [];
  let completed = 0;
  const queue = selected.map((tab, index) => ({tab, index}));
  const worker = async () => {
    while (!pickerCancelled) {
      const item = queue.shift();
      if (!item) {
        return;
      }
      try {
        const injections = await chrome.scripting.executeScript({
          target: {tabId: item.tab.id},
          func: extractPage,
          args: [MAX_PAGE_TEXT, MAX_SELECTION],
        });
        const result = injections?.[0]?.result;
        if (!result) {
          throw new Error("The page returned no readable text or selection.");
        }
        const page = capturedPage(item.tab, result, Date.now());
        if (!page.text && !page.selection) {
          throw new Error("The page has no readable text or selection.");
        }
        results[item.index] = page;
      } catch (error) {
        failures.push({tab: item.tab, error: String(error?.message || error)});
      }
      completed += 1;
      ui.tabsProgressText.textContent = pickerCancelled
        ? "Cancelling…"
        : `Reading ${Math.min(completed, selected.length)} of ${selected.length} pages…`;
    }
  };
  await Promise.all(Array.from({length: Math.min(3, selected.length)}, () => worker()));
  pickerBusy = false;
  if (pickerCancelled) {
    ui.tabsProgress.hidden = true;
    ui.tabsNote.textContent = "Reading cancelled. No pages were kept.";
    renderTabsPicker();
    return;
  }
  const pages = results.filter(Boolean);
  ui.tabsProgress.hidden = true;
  if (!pages.length) {
    ui.tabsNote.textContent = failures.length
      ? `No pages could be read: ${failures[0].error}`
      : "No pages could be read.";
    renderTabsPicker();
    showError(`Could not read the selected pages: ${failures[0]?.error || "unknown error"}`);
    return;
  }
  finishCapturedPages(pages, failures);
}

function normalizeCapturedPage(page) {
  if (projectLinkMode()) {
    return {
      ...applyLinkEdits(page, {}, {maxUrlBytes: MAX_PAGE_URL, maxTitleBytes: MAX_PAGE_TITLE}),
      included: page?.included !== false,
      stale: Boolean(page?.stale),
      staleReason: String(page?.staleReason || ""),
      sourceUrl: String(page?.sourceUrl || page?.url || ""),
    };
  }
  const contentMode = normalizeContentMode(page?.contentMode, page);
  return {
    ...page,
    contentMode,
    included: page?.included !== false,
    stale: Boolean(page?.stale),
    staleReason: String(page?.staleReason || ""),
    sourceUrl: String(page?.sourceUrl || page?.url || ""),
  };
}

function openCapturedDialog(pages, {existing = false, failures = [], note = ""} = {}) {
  if (!pages.length) {
    return;
  }
  capturedBatch = pages.map(normalizeCapturedPage);
  capturedExisting = existing;
  capturedReadFailures = failures;
  capturedNote = note;
  renderCapturedDialog();
  if (!ui.capturedDialog.open) {
    ui.capturedDialog.showModal();
  }
  const focusTarget = ui.capturedSave.disabled ? ui.capturedCancel : ui.capturedSave;
  focusTarget.focus();
  checkCapturedStaleness();
}

function capturedModeLabel(mode) {
  if (mode === CONTENT_MODE_SELECTION) {
    return "Selection only";
  }
  if (mode === CONTENT_MODE_FULL) {
    return "Full page";
  }
  return "Page + selection";
}

function captureTime(value) {
  const date = new Date(Number(value));
  if (!Number.isFinite(date.getTime())) {
    return "";
  }
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function captureSource(page) {
  const parts = [];
  if (Number.isInteger(page?.windowId)) {
    parts.push(`Window ${page.windowId}`);
  }
  if (Number.isInteger(page?.groupId) && page.groupId !== TAB_GROUP_NONE) {
    parts.push(`Group ${page.groupId}`);
  }
  return parts.join(" · ");
}

function captureStatus(page, mode = normalizeContentMode(page?.contentMode, page)) {
  const parts = [];
  if (page.stale) {
    parts.push(page.staleReason || "Source changed");
  }
  if (projectLinkMode()) {
    if (!pageHasLink(page)) {
      parts.push("No URL");
    }
    return parts.join(" · ");
  }
  if (!pageHasContent(page, mode)) {
    parts.push("No content for this mode");
  }
  if (mode !== CONTENT_MODE_SELECTION && page.textTruncated) {
    parts.push(`text truncated from ${formatNumber(page.textLength)} chars`);
  }
  if (mode !== CONTENT_MODE_FULL && page.selectionTruncated) {
    parts.push(`selection truncated from ${formatNumber(page.selectionLength)} chars`);
  }
  if (page.trimmed) {
    if (mode !== CONTENT_MODE_SELECTION && page.trimmed.textChars) {
      parts.push(`${formatNumber(page.trimmed.textChars)} text chars trimmed`);
    }
    if (mode !== CONTENT_MODE_FULL && page.trimmed.selectionChars) {
      parts.push(`${formatNumber(page.trimmed.selectionChars)} selection chars trimmed`);
    }
  }
  return parts.join(" · ");
}

function renderCapturedDialog() {
  const pages = capturedBatch;
  const linkMode = projectLinkMode();
  const budget = pageBudget(pages);
  const selected = includedPages(pages);
  const invalid = selected.filter((page) =>
    linkMode ? !pageHasLink(page) : !pageHasContent(page),
  ).length;
  ui.capturedHeading.textContent = linkMode ? "Attached links" : "Captured pages";
  if (linkMode) {
    let meta = `${pages.length} link${pages.length === 1 ? "" : "s"} · ${selected.length} selected · URLs and titles only`;
    if (capturedReadFailures.length) {
      meta += ` · ${capturedReadFailures.length} tab${capturedReadFailures.length === 1 ? "" : "s"} could not be attached`;
    }
    ui.capturedMeta.textContent = meta;
  } else {
    const truncated = pages.filter((page) => page.textTruncated || page.selectionTruncated).length;
    let meta = `${pages.length} page${pages.length === 1 ? "" : "s"} · ${selected.length} selected`;
    meta += ` · ${formatNumber(budget.textBytes)} / ${formatNumber(MAX_TEXT_TOTAL)} text bytes`;
    meta += ` · ${formatNumber(budget.selectionBytes)} / ${formatNumber(MAX_SELECTION_TOTAL)} selection bytes`;
    if (truncated) {
      meta += ` · ${truncated} truncated to fit`;
    }
    if (budget.over) {
      meta += " · over budget";
    }
    if (capturedReadFailures.length) {
      meta += ` · ${capturedReadFailures.length} tab${capturedReadFailures.length === 1 ? "" : "s"} could not be read`;
    }
    ui.capturedMeta.textContent = meta;
  }
  ui.capturedList.replaceChildren();
  for (const [index, page] of pages.entries()) {
    ui.capturedList.append(capturedCard(page, index));
  }
  ui.capturedNote.hidden = !capturedNote;
  ui.capturedNote.textContent = capturedNote;
  if (capturedReadFailures.length) {
    ui.capturedFailures.hidden = false;
    ui.capturedFailures.textContent = `${linkMode ? "Not attached" : "Not read"}: ${capturedReadFailures
      .map(({tab, error}) => `${pageLabel(tab)} (${error})`)
      .join(" · ")}`;
  } else {
    ui.capturedFailures.hidden = true;
    ui.capturedFailures.textContent = "";
  }
  ui.capturedRemove.hidden = !capturedExisting;
  ui.capturedTrim.hidden = linkMode || !budget.over;
  ui.capturedTrim.disabled = linkMode || !budget.over || capturedBusy;
  if (linkMode) {
    ui.capturedSave.textContent = selected.length === 1
      ? "Use link"
      : selected.length
        ? `Use ${selected.length} links`
        : "Use links";
  } else {
    ui.capturedSave.textContent = selected.length === 1
      ? "Use page"
      : selected.length
        ? `Use ${selected.length} pages`
        : "Use pages";
  }
  const blocked = !selected.length || invalid > 0 || (!linkMode && budget.over) || capturedBusy;
  ui.capturedSave.disabled = blocked;
  ui.capturedSave.title = !selected.length
    ? (linkMode ? "Select at least one link" : "Select at least one page")
    : invalid > 0
      ? (linkMode ? "A selected page has no URL" : "A selected page has no content for its mode")
      : !linkMode && budget.over
        ? "Reduce the set before using pages"
        : (linkMode ? "Use these links" : "Use these captured pages");
}

function capturedCard(page, index) {
  const linkMode = projectLinkMode();
  const mode = normalizeContentMode(page.contentMode, page);
  const card = document.createElement("article");
  card.className = "captured-card";
  card.dataset.index = String(index);
  card.dataset.stale = String(page.stale);
  card.dataset.included = String(page.included !== false);
  const head = document.createElement("div");
  head.className = "captured-head";
  const heading = document.createElement("div");
  heading.className = "captured-heading";
  const include = document.createElement("input");
  include.type = "checkbox";
  include.className = "captured-include";
  include.checked = page.included !== false;
  include.disabled = capturedBusy;
  include.dataset.action = "include";
  include.dataset.index = String(index);
  include.setAttribute("aria-label", `Include ${pageLabel(page)}`);
  include.addEventListener("change", () => {
    capturedBatch[index].included = include.checked;
    capturedNote = "";
    renderCapturedDialog();
  });
  const title = document.createElement("span");
  title.className = "captured-title";
  title.textContent = pageLabel(page);
  const domain = document.createElement("span");
  domain.className = "captured-domain";
  domain.textContent = pageDomain(page.url);
  heading.append(include, title, domain);
  const badges = document.createElement("span");
  badges.className = "captured-badges";
  if (!linkMode) {
    const modeBadge = document.createElement("span");
    modeBadge.className = "captured-badge";
    modeBadge.textContent = capturedModeLabel(mode);
    badges.append(modeBadge);
  }
  const source = captureSource(page);
  if (source) {
    const sourceBadge = document.createElement("span");
    sourceBadge.className = "captured-badge";
    sourceBadge.textContent = source;
    badges.append(sourceBadge);
  }
  if (page.stale) {
    const stale = document.createElement("span");
    stale.className = "captured-badge";
    stale.dataset.state = "stale";
    stale.textContent = "Stale";
    stale.title = page.staleReason || "The source tab changed.";
    badges.append(stale);
  }
  head.append(heading, badges);

  const url = document.createElement("p");
  url.className = "captured-url";
  url.textContent = page.url;
  url.title = page.url;
  const stats = document.createElement("p");
  stats.className = "captured-stats";
  const captured = captureTime(page.capturedAt);
  const capturedLabel = captured ? ` · captured ${captured}` : "";
  if (linkMode) {
    stats.textContent = `URL and title only${capturedLabel}`;
  } else {
    const content = pageContent(page, mode);
    const textBytes = truncateUtf8(content.text, MAX_PAGE_TEXT).bytes;
    const selectionBytes = truncateUtf8(content.selection, MAX_SELECTION).bytes;
    const selection = content.selection
      ? ` · ${formatNumber(content.selection.length)} selection chars · ${formatNumber(selectionBytes)} bytes`
      : "";
    stats.textContent = `${formatNumber(content.text.length)} text chars · ${formatNumber(textBytes)} bytes${selection}${capturedLabel}`;
  }
  const status = captureStatus(page, mode);
  if (status) {
    const statusNode = document.createElement("p");
    statusNode.className = "captured-stats";
    statusNode.textContent = status;
    card.append(head, url, stats, statusNode);
  } else {
    card.append(head, url, stats);
  }

  if (!linkMode) {
    const controls = document.createElement("div");
    controls.className = "captured-controls";
    const modeSelect = document.createElement("select");
    modeSelect.className = "captured-mode";
    modeSelect.dataset.action = "mode";
    modeSelect.dataset.index = String(index);
    modeSelect.setAttribute("aria-label", `Content for ${pageLabel(page)}`);
    for (const [value, label] of [
      [CONTENT_MODE_BOTH, "Page + selection"],
      [CONTENT_MODE_FULL, "Full page"],
      [CONTENT_MODE_SELECTION, "Selection only"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      modeSelect.append(option);
    }
    modeSelect.value = mode;
    modeSelect.disabled = capturedBusy;
    modeSelect.addEventListener("change", () => {
      capturedBatch[index].contentMode = modeSelect.value;
      capturedNote = "";
      renderCapturedDialog();
    });
    controls.append(modeSelect);
    card.append(controls);

    const textDetails = document.createElement("details");
    const textSummary = document.createElement("summary");
    textSummary.textContent = mode === CONTENT_MODE_SELECTION ? "Page text (not sent)" : "Preview text";
    const textPreview = document.createElement("pre");
    textPreview.textContent = page.text || "(No page text)";
    textDetails.append(textSummary, textPreview);
    card.append(textDetails);
    if (page.selection) {
      const selectionDetails = document.createElement("details");
      const selectionSummary = document.createElement("summary");
      selectionSummary.textContent = mode === CONTENT_MODE_FULL ? "Selection (not sent)" : "Preview selection";
      const selectionPreview = document.createElement("pre");
      selectionPreview.textContent = page.selection;
      selectionDetails.append(selectionSummary, selectionPreview);
      card.append(selectionDetails);
    }
  }

  const actions = document.createElement("div");
  actions.className = "captured-actions";
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "quiet";
  edit.dataset.action = "edit";
  edit.dataset.index = String(index);
  edit.textContent = "Edit";
  edit.disabled = capturedBusy;
  edit.addEventListener("click", () => editCapturedPage(index));
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "quiet";
  refresh.dataset.action = "refresh";
  refresh.dataset.index = String(index);
  refresh.textContent = "Refresh";
  refresh.disabled = capturedBusy || !Number.isInteger(page.tabId);
  refresh.title = Number.isInteger(page.tabId)
    ? (linkMode ? "Refresh this link's URL and title from the source tab" : "Read this page again from the source tab")
    : "This page has no source tab";
  refresh.addEventListener("click", () => refreshCapturedPage(index));
  const up = document.createElement("button");
  up.type = "button";
  up.className = "quiet";
  up.dataset.action = "up";
  up.dataset.index = String(index);
  up.textContent = "Up";
  up.disabled = index === 0 || capturedBusy;
  up.addEventListener("click", () => moveCapturedPage(index, -1));
  const down = document.createElement("button");
  down.type = "button";
  down.className = "quiet";
  down.dataset.action = "down";
  down.dataset.index = String(index);
  down.textContent = "Down";
  down.disabled = index >= capturedBatch.length - 1 || capturedBusy;
  down.addEventListener("click", () => moveCapturedPage(index, 1));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "danger";
  remove.dataset.action = "remove";
  remove.dataset.index = String(index);
  remove.textContent = "Remove";
  remove.disabled = capturedBusy;
  remove.addEventListener("click", () => removeCapturedPage(index));
  actions.append(edit, refresh, up, down, remove);
  card.append(actions);
  return card;
}

function moveCapturedPage(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= capturedBatch.length) {
    return;
  }
  [capturedBatch[index], capturedBatch[target]] = [capturedBatch[target], capturedBatch[index]];
  capturedNote = "";
  renderCapturedDialog();
}

function removeCapturedPage(index) {
  capturedBatch.splice(index, 1);
  capturedNote = "";
  renderCapturedDialog();
}

function editCapturedPage(index) {
  if (!capturedBatch[index]) {
    return;
  }
  pageDraft = {...capturedBatch[index]};
  pageDraftIsNew = false;
  pageEditIndex = index;
  openPageDialog();
}

function markCapturedStale(index, reason) {
  const page = capturedBatch[index];
  if (!page) {
    return;
  }
  page.stale = true;
  page.staleReason = reason;
}

async function checkCapturedStaleness() {
  if (!capturedBatch.some((page) => Number.isInteger(page.tabId))) {
    return;
  }
  let tabs;
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }
  if (!ui.capturedDialog.open) {
    return;
  }
  let changed = false;
  for (const [index, page] of capturedBatch.entries()) {
    if (!Number.isInteger(page.tabId)) {
      continue;
    }
    const tab = (Array.isArray(tabs) ? tabs : []).find((item) => item.id === page.tabId);
    if (!tab) {
      if (!page.stale) {
        markCapturedStale(index, "Source tab was closed");
        changed = true;
      }
      continue;
    }
    const currentURL = String(tab.url || "");
    if (page.sourceUrl && currentURL && currentURL !== page.sourceUrl) {
      if (!page.stale) {
        markCapturedStale(index, "Source tab navigated away");
        changed = true;
      }
    } else if (page.stale && (page.staleReason === "Source tab was closed" || page.staleReason === "Source tab navigated away")) {
      page.stale = false;
      page.staleReason = "";
      changed = true;
    }
  }
  if (changed) {
    renderCapturedDialog();
  }
}

async function refreshCapturedPage(index) {
  const page = capturedBatch[index];
  if (!page || capturedBusy) {
    return;
  }
  if (!Number.isInteger(page.tabId)) {
    markCapturedStale(index, "This page has no source tab");
    renderCapturedDialog();
    return;
  }
  capturedBusy = true;
  renderCapturedDialog();
  try {
    let tab;
    try {
      tab = await chrome.tabs.get(page.tabId);
    } catch {
      markCapturedStale(index, "Source tab was closed");
      return;
    }
    const currentURL = String(tab?.url || "");
    if (page.sourceUrl && currentURL && currentURL !== page.sourceUrl) {
      markCapturedStale(index, "Source tab navigated away");
      return;
    }
    if (projectLinkMode()) {
      const refreshed = capturedLinkPage(tab, Date.now());
      if (!pageHasLink(refreshed)) {
        throw new Error("The tab has no URL to attach.");
      }
      capturedBatch[index] = {
        ...refreshed,
        id: page.id,
        contentMode: page.contentMode,
        included: page.included,
      };
      capturedNote = `Refreshed ${pageLabel(capturedBatch[index])}.`;
      announce(capturedNote);
      return;
    }
    const injections = await chrome.scripting.executeScript({
      target: {tabId: page.tabId},
      func: extractPage,
      args: [MAX_PAGE_TEXT, MAX_SELECTION],
    });
    const result = injections?.[0]?.result;
    if (!result) {
      throw new Error("The page returned no readable text or selection.");
    }
    const refreshed = capturedPage(tab, result, Date.now());
    const next = {...refreshed, id: page.id, contentMode: page.contentMode, included: page.included};
    if (!pageHasContent(next)) {
      throw new Error("The page has no readable content for this attachment mode.");
    }
    capturedBatch[index] = next;
    capturedNote = `Refreshed ${pageLabel(capturedBatch[index])}.`;
    announce(capturedNote);
  } catch (error) {
    markCapturedStale(index, `Refresh failed: ${String(error?.message || error)}`);
    showError(`Could not refresh this page: ${String(error?.message || error)}`);
  } finally {
    capturedBusy = false;
    renderCapturedDialog();
  }
}

function trimCapturedPages() {
  const result = trimPagesToBudget(capturedBatch);
  capturedBatch = result.pages;
  const clipped = result.clipped;
  if (!clipped.length) {
    capturedNote = "The set already fits the attachment budget.";
  } else {
    const details = clipped.map((entry) => {
      if (entry.dropped) {
        return `${entry.title} removed (${entry.reason})`;
      }
      const parts = [];
      if (entry.textChars) {
        parts.push(`${formatNumber(entry.textChars)} text chars`);
      }
      if (entry.selectionChars) {
        parts.push(`${formatNumber(entry.selectionChars)} selection chars`);
      }
      return `${entry.title} clipped ${parts.join(" and ")}`;
    });
    capturedNote = `Trimmed to fit: ${details.join(" · ")}.`;
  }
  renderCapturedDialog();
}

function commitCapturedPages(pages) {
  if (pages.length === 1) {
    attachedPage = {...pages[0]};
    attachedPages = [];
  } else {
    attachedPage = null;
    attachedPages = pages.map((page) => ({...page}));
  }
  persistAttachments();
  clearAttachmentNotice();
  renderPage();
  const noun = projectLinkMode() ? "link" : "page";
  announce(pages.length === 1 ? `${noun === "link" ? "Link" : "Page"} attached.` : `${pages.length} ${noun}s attached.`);
}

function saveCapturedPages() {
  const linkMode = projectLinkMode();
  const pages = includedPages(capturedBatch);
  if (!pages.length) {
    showError("Select at least one page before using the set.");
    return;
  }
  if (linkMode) {
    if (pages.some((page) => !pageHasLink(page))) {
      showError("A selected page has no URL. Remove it or edit the URL.");
      return;
    }
    if (pages.length > MAX_PAGES) {
      showError("Only 10 links can be attached. Remove links before using the set.");
      return;
    }
    ui.capturedDialog.close();
    commitCapturedPages(pages);
    ui.attachmentPreview.focus({preventScroll: true});
    return;
  }
  if (pages.some((page) => !pageHasContent(page))) {
    showError("A selected page has no content for its mode. Remove it or change its content mode.");
    return;
  }
  if (pageBudget(pages).over) {
    showError("This page set is over the attachment budget. Trim or remove pages before sending.");
    return;
  }
  ui.capturedDialog.close();
  commitCapturedPages(pages);
  ui.attachmentPreview.focus({preventScroll: true});
}

function cancelCapturedPages() {
  capturedBatch = [];
  capturedReadFailures = [];
  capturedNote = "";
  capturedExisting = false;
  ui.capturedDialog.close();
  ui.attachPages.focus({preventScroll: true});
}

function removeCapturedPages() {
  capturedBatch = [];
  capturedReadFailures = [];
  capturedNote = "";
  capturedExisting = false;
  attachedPage = null;
  attachedPages = [];
  ui.capturedDialog.close();
  persistAttachments();
  clearAttachmentNotice();
  renderPage();
  ui.attach.focus({preventScroll: true});
}

function closeTabsDialog() {
  if (pickerBusy) {
    cancelPickerRead();
    return;
  }
  ui.tabsDialog.close();
}

function sendPrompt() {
  const prompt = ui.prompt.value.trim();
  if (!prompt || !hadHello || busy || replaying || remoteBusy || viewMode === "history") {
    return;
  }
  if (pendingSendGate(activeSubmissionState()).disabled) {
    return;
  }
  if (selectedWorkspace && !hasProjectToolsCapability) {
    showError("Update cake-chrome-host before using project tools; page mode still works.");
    return;
  }
  const linkMode = projectLinkMode();
  const pages = includedPages(activePages());
  if (linkMode) {
    if (pages.length && !hasProjectLinksCapability) {
      showError("Update cake-chrome-host before sending project page links; page mode still works.");
      return;
    }
    if (pages.length > MAX_PAGES) {
      showError("Only 10 links can be attached. Remove links before sending.");
      return;
    }
    if (pages.some((page) => !pageHasLink(page))) {
      showError("An attached link has no URL. Edit or remove it before sending.");
      return;
    }
  } else {
    if (pages.some((page) => !pageHasContent(page))) {
      showError("An attached page has no content for its mode. Edit or remove it before sending.");
      return;
    }
    const budget = pageBudget(pages);
    if (budget.over) {
      showError("This page set is over the attachment budget. Remove pages before sending.");
      return;
    }
  }
  const requestId = crypto.randomUUID();
  const draft = ui.prompt.value;
  const pageSnapshot = pages.map((page) => ({...page}));
  const wirePages = pageSnapshot.map((page) => (linkMode ? wireLinkPage(page) : wirePage(page)));
  const entry = {
    requestId,
    state: SUBMISSION_PENDING,
    prompt,
    draft,
    pages: wirePages,
    pageSnapshot,
    workspace: selectedWorkspace,
    sessionId: liveSession,
    detail: "",
    evidenceDropped: false,
    rendered: false,
    node: null,
  };
  submissions.set(requestId, entry);
  replayRequest = null;
  replaySession = "";
  replayResumeCommand = "";
  currentWorkspace = selectedWorkspace;
  setViewMode("live");
  appendSubmissionNode(entry);
  if (wirePages.length === 1) {
    addSystem(`Attached ${linkMode ? "link" : "page"}: ${pageLabel(wirePages[0])}`);
  } else if (wirePages.length > 1) {
    addSystem(`Attached ${linkMode ? "links" : "pages"}: ${wirePages.map((page) => pageLabel(page)).join(", ")}`);
  }
  scrollToBottom({force: true});
  announce("Question sent.");
  postSubmission(entry);
  updateSend();
}

function stopTurn() {
  if (!busy) {
    return;
  }
  setStatus("Stopping…", "streaming");
  resetModelWait();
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
  requestNewSession();
  beginNewView({
    transition: workspaceSwitchView({lastSeq, workspace: selectedWorkspace}),
  });
  clearAttachmentsForScopeChange();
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
ui.attachPages.addEventListener("click", () => startPagesPicker());
ui.attachmentAdd.addEventListener("click", () => startPagesPicker({append: true}));
ui.attachmentPreview.addEventListener("click", previewAttachedPage);
ui.detach.addEventListener("click", detachPage);
ui.pageSave.addEventListener("click", savePageDraft);
ui.pageCancel.addEventListener("click", cancelPageDraft);
ui.pageClose.addEventListener("click", cancelPageDraft);
ui.pageRemove.addEventListener("click", removeAttachedPage);
ui.tabsClose.addEventListener("click", closeTabsDialog);
ui.tabsCancel.addEventListener("click", closeTabsDialog);
ui.tabsScope.addEventListener("change", renderTabsPicker);
ui.tabsSearch.addEventListener("input", renderTabsPicker);
ui.tabsSelectAll.addEventListener("click", () => selectPickerTabs(visiblePickerTabs()));
ui.tabsClear.addEventListener("click", () => {
  pickerSelected = new Set();
  ui.tabsNote.textContent = pickerDescription();
  renderTabsPicker();
});
ui.tabsList.addEventListener("change", (event) => {
  const checkbox = event.target;
  if (checkbox?.dataset?.tabId !== undefined) {
    togglePickerTab(checkbox);
  }
});
ui.tabsList.addEventListener("click", (event) => {
  const button = event.target?.closest?.("button[data-group-id]");
  if (!button) {
    return;
  }
  const windowId = Number(button.dataset.windowId);
  const groupId = Number(button.dataset.groupId);
  selectPickerTabs(
    visiblePickerTabs().filter(
      (tab) => tab.windowId === windowId && tab.groupId === groupId,
    ),
  );
});
ui.tabsRead.addEventListener("click", readSelectedTabs);
ui.tabsCancelRead.addEventListener("click", cancelPickerRead);
ui.tabsDialog.addEventListener("cancel", (event) => {
  if (!pickerBusy) {
    return;
  }
  event.preventDefault();
  cancelPickerRead();
});
ui.tabsDialog.addEventListener("close", () => {
  if (pickerBusy || ui.tabsDialog.open) {
    return;
  }
  pickerTabs = [];
  pickerGroups = [];
  pickerWindowOrder = [];
  pickerCurrentWindowId = null;
  pickerSelected = new Set();
});
ui.capturedSave.addEventListener("click", saveCapturedPages);
ui.capturedTrim.addEventListener("click", trimCapturedPages);
ui.capturedCancel.addEventListener("click", cancelCapturedPages);
ui.capturedClose.addEventListener("click", cancelCapturedPages);
ui.capturedRemove.addEventListener("click", removeCapturedPages);
ui.capturedDialog.addEventListener("close", () => {
  capturedBatch = [];
  capturedReadFailures = [];
  capturedNote = "";
  capturedExisting = false;
  capturedBusy = false;
  pickerAppend = false;
});
ui.pageDialog.addEventListener("close", () => {
  pageDraft = null;
  pageDraftIsNew = false;
  pageEditIndex = null;
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active && active !== document.body && !ui.pageDialog.contains(active)) {
      return;
    }
    const target = ui.capturedDialog.open
      ? ui.capturedSave
      : activePages().length
        ? ui.attachmentPreview
        : ui.attach;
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
ui.newSession.addEventListener("click", () => {
  requestNewSession();
  beginNewView();
});
ui.historyNew.addEventListener("click", () => {
  requestNewSession();
  beginNewView();
});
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
ui.pageMode.addEventListener("change", updatePageDraftMeta);
for (const field of [ui.pageUrl, ui.pageTitle, ui.pageText, ui.pageSelection]) {
  field.addEventListener("input", updatePageDraftMeta);
}

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    if (ui.pageDialog.open || ui.tabsDialog.open || ui.capturedDialog.open || ui.historyDialog.open) {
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
  await loadWindowIdentity();
  await Promise.all([loadConversationId(), loadViewStartSeq(), loadWorkspaceSelection()]);
  await loadAttachmentDraft();
  ui.pageMode.value = CONTENT_MODE_BOTH;
  ui.pageUrl.maxLength = MAX_PAGE_URL;
  ui.pageTitle.maxLength = MAX_PAGE_TITLE;
  ui.pageText.maxLength = MAX_PAGE_TEXT;
  ui.pageSelection.maxLength = MAX_SELECTION;
  stopTurnTimer();
  clearTranscript(emptyStateText());
  resetSessions();
  renderPage();
  renderWorkspaceMode();
  setViewMode("compose");
  setBusy(false);
  setRemoteBusy(false, {announceChange: false});
  updateWorkspaceControls();
  updateMenuControls();
  updateSend();
  connect();
}

init();
