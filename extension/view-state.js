// Pure view-state helpers shared by the panel and its dependency-free tests.
// This module has no DOM, Chrome, or protocol access.

export const VIEW_COMPOSE = "compose";
export const VIEW_LIVE = "live";
export const VIEW_HISTORY = "history";

export const SUBMISSION_PENDING = "pending";
export const SUBMISSION_ACCEPTED = "accepted";
export const SUBMISSION_REJECTED = "rejected";
export const SUBMISSION_UNCONFIRMED = "unconfirmed";
export const SUBMISSION_FAILED = "failed";

const BOTTOM_THRESHOLD = 80;

export const REMOTE_BUSY_REASON = "Cake is running in another window. Wait for it to finish before asking again.";

export function normalizeViewMode(value) {
  if (value === VIEW_LIVE) {
    return VIEW_LIVE;
  }
  if (value === VIEW_HISTORY) {
    return VIEW_HISTORY;
  }
  return VIEW_COMPOSE;
}

export function normalizeSeq(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    return 0;
  }
  return Math.floor(number);
}

export function helloCursor({latestSeq = 0, fallback = 0} = {}) {
  const latest = normalizeSeq(latestSeq);
  return latest > 0 ? latest : normalizeSeq(fallback);
}

export function stateApplies({asOfSeq, lastSeq = 0} = {}) {
  const asOf = Number(asOfSeq);
  if (!Number.isFinite(asOf) || asOf < 0) {
    return false;
  }
  return Math.floor(asOf) >= normalizeSeq(lastSeq);
}

// Events and state snapshots from an older host omit conversation_id; accept
// those for compatibility. A tagged event or operation must match this panel.
export function eventConversationApplies(event, conversationId = "") {
  const eventConversation = String(event?.conversation_id || "");
  if (!eventConversation) {
    return true;
  }
  const own = String(conversationId || "");
  return Boolean(own) && eventConversation === own;
}

export function operationConversationApplies(operation, conversationId = "") {
  const operationConversation = String(operation?.conversation_id || "");
  if (!operationConversation) {
    return true;
  }
  const own = String(conversationId || "");
  return Boolean(own) && operationConversation === own;
}

export function newSessionView({lastSeq = 0, workspace = ""} = {}) {
  return {
    mode: VIEW_COMPOSE,
    viewStartSeq: normalizeSeq(lastSeq),
    viewStartInitialized: true,
    currentWorkspace: String(workspace || ""),
    currentTurn: null,
    currentRequest: null,
    liveSession: "",
    replaySession: "",
    replayResumeCommand: "",
    busy: false,
    replaying: false,
  };
}

export function workspaceSwitchView({lastSeq = 0, workspace = ""} = {}) {
  return {
    ...newSessionView({lastSeq, workspace}),
    selectedWorkspace: String(workspace || ""),
  };
}

export function historyEntryView({
  lastSeq = 0,
  sessionID = "",
  workspace = "",
  replayMode = "page",
} = {}) {
  const cursor = normalizeSeq(lastSeq);
  return {
    mode: VIEW_HISTORY,
    viewStartSeq: Math.max(0, cursor - 1),
    viewStartInitialized: true,
    currentWorkspace: String(workspace || ""),
    currentTurn: null,
    currentRequest: null,
    liveSession: "",
    replaySession: String(sessionID || ""),
    replayResumeCommand: "",
    replayMode: replayMode === "project" ? "project" : "page",
    busy: false,
    replaying: true,
  };
}

export function resetView({oldestSeq = 0, mode = VIEW_COMPOSE} = {}) {
  const cursor = Math.max(0, normalizeSeq(oldestSeq) - 1);
  return {
    mode: mode === VIEW_HISTORY ? VIEW_COMPOSE : normalizeViewMode(mode),
    lastSeq: cursor,
    viewStartSeq: cursor,
    viewStartInitialized: true,
    currentTurn: null,
    currentRequest: null,
    liveSession: "",
    replaySession: "",
    replayResumeCommand: "",
    busy: false,
    replaying: false,
  };
}

export function formatElapsed(ms) {
  const value = Number(ms);
  const total = Number.isFinite(value) ? Math.max(0, Math.floor(value / 1000)) : 0;
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const pad = (part) => String(part).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

export function sendGate({
  connected = false,
  busy = false,
  replaying = false,
  remoteBusy = false,
  mode = VIEW_COMPOSE,
  projectUnsupported = false,
  prompt = "",
  submissionState = "",
} = {}) {
  if (!connected) {
    return {disabled: true, reason: "Connect to the local Cake host first."};
  }
  const pending = pendingSendGate(submissionState);
  if (pending.disabled) {
    return pending;
  }
  if (remoteBusy) {
    return {disabled: true, reason: REMOTE_BUSY_REASON};
  }
  if (projectUnsupported) {
    return {
      disabled: true,
      reason: "Update cake-chrome-host before using project tools; page mode still works.",
    };
  }
  if (busy) {
    return {disabled: true, reason: "Cake is running. Stop the current turn before asking again."};
  }
  if (replaying) {
    return {disabled: true, reason: "A saved session is loading."};
  }
  if (mode === VIEW_HISTORY) {
    return {disabled: true, reason: "Start a new session before asking Cake."};
  }
  if (!String(prompt || "").trim()) {
    return {disabled: true, reason: "Type a question first."};
  }
  return {disabled: false, reason: ""};
}

export function pendingSendGate(state = "") {
  const value = String(state || "");
  if (value === SUBMISSION_PENDING) {
    return {
      disabled: true,
      reason: "Waiting for Cake to accept the current question. Duplicate sends are ignored.",
    };
  }
  if (value === SUBMISSION_UNCONFIRMED) {
    return {
      disabled: true,
      reason: "A previous question is unconfirmed. Reconnect, dismiss it, or start a new session before sending again.",
    };
  }
  return {disabled: false, reason: ""};
}

export function shouldClearComposer({current = "", submitted = ""} = {}) {
  return String(current ?? "") === String(submitted ?? "");
}

function normalizedPages(pages) {
  return Array.isArray(pages) ? pages : [];
}

export function sameAttachmentSnapshot(left = [], right = []) {
  return JSON.stringify(normalizedPages(left)) === JSON.stringify(normalizedPages(right));
}

export function submissionActions({
  state = "",
  connected = false,
  busy = false,
  replaying = false,
  remoteBusy = false,
  composerPrompt = "",
  submittedPrompt = "",
  submittedDraft = submittedPrompt,
  composerPages = [],
  submittedPages = [],
} = {}) {
  const normalized = String(state || "");
  let retryReason = "";
  if (!connected) {
    retryReason = "Connect to the local Cake host before retrying.";
  } else if (busy) {
    retryReason = "Cake is running. Stop the current turn before retrying.";
  } else if (remoteBusy) {
    retryReason = REMOTE_BUSY_REASON;
  } else if (replaying) {
    retryReason = "A saved session is loading.";
  } else if (normalized === SUBMISSION_PENDING) {
    retryReason = "Cake is still receiving this question.";
  } else if (normalized === SUBMISSION_UNCONFIRMED) {
    retryReason = "Confirm whether Cake received this question before retrying.";
  } else if (normalized !== SUBMISSION_FAILED && normalized !== SUBMISSION_REJECTED) {
    retryReason = normalized === SUBMISSION_ACCEPTED
      ? "This question was accepted."
      : "Only a failed or rejected question can be retried.";
  }
  const retry = {disabled: Boolean(retryReason), reason: retryReason};

  const editable = [SUBMISSION_FAILED, SUBMISSION_REJECTED, SUBMISSION_UNCONFIRMED].includes(normalized);
  const currentPrompt = String(composerPrompt ?? "");
  const draft = String(submittedDraft ?? submittedPrompt ?? "");
  const promptRestorable = currentPrompt.trim() === "" || currentPrompt === draft;
  const currentPages = normalizedPages(composerPages);
  const snapshotPages = normalizedPages(submittedPages);
  const attachmentsRestorable = currentPages.length === 0 || sameAttachmentSnapshot(currentPages, snapshotPages);
  let editReason = "";
  if (!editable) {
    editReason = normalized === SUBMISSION_PENDING
      ? "Wait for Cake to accept or reject this question."
      : normalized === SUBMISSION_ACCEPTED
        ? "This question was accepted."
        : "Only an unsent question can be restored to the composer.";
  } else if (!promptRestorable) {
    editReason = "The composer has a newer draft; this question stays available above.";
  } else if (!attachmentsRestorable) {
    editReason = "The composer has different attachments; this question stays available above.";
  }
  const edit = {disabled: Boolean(editReason), reason: editReason};
  return {retry, edit, promptRestorable, attachmentsRestorable};
}

export function isNearBottom({
  scrollTop = 0,
  scrollHeight = 0,
  clientHeight = 0,
  threshold = BOTTOM_THRESHOLD,
} = {}) {
  const distance = Math.max(0, number(scrollHeight) - number(scrollTop) - number(clientHeight));
  return distance <= Math.max(0, number(threshold));
}

const ERROR_GUIDANCE = {
  workspace_not_allowed: {
    message: "This workspace is not in the host allowlist.",
    action: "settings",
    section: "workspaces",
    command: "cake-chrome-host workspace list",
  },
  workspaces_unavailable: {
    message: "The host could not read its workspace allowlist.",
    action: "settings",
    section: "workspaces",
    command: "cake-chrome-host workspace list",
  },
  environment_unavailable: {
    message: "Cake's environment needs attention.",
    action: "settings",
    section: "environment",
    command: "cake-chrome-host doctor",
  },
  sessions_unavailable: {
    message: "Cake could not list saved sessions for this workspace.",
    action: "retry",
    retry: "sessions",
    command: "cake-chrome-host doctor",
  },
  session_not_found: {
    message: "That session is no longer in this workspace.",
    action: "retry",
    retry: "sessions",
  },
  session_replay_failed: {
    message: "Cake could not replay that saved session.",
    action: "retry",
    retry: "sessions",
    command: "cake-chrome-host doctor",
  },
  busy: {
    message: "Cake is already running. Stop the current turn before trying again.",
    action: "stop",
  },
  mcp_status_stale: {
    message: "The Cake session owner changed. Use the current MCP warning before reconnecting.",
  },
  mcp_reconnect_unsupported: {
    message: "This Cake session owner cannot reconnect MCP servers. Repair the server externally, then start a new session.",
  },
  mcp_reconnect_busy: {
    message: "An MCP reconnect is already running for this session owner.",
  },
  mcp_server_not_failed: {
    message: "That MCP server is no longer unavailable.",
  },
  unknown_mcp_server: {
    message: "This Cake session owner does not know that MCP server.",
  },
  mcp_reconnect_failed: {
    message: "Could not send the reconnect request to Cake. Repair the server externally and start a new session.",
  },
  mcp_reconnect_rejected: {
    message: "Cake rejected the MCP reconnect request. Repair the server externally, then start a new session.",
  },
};

export function errorGuidance(code) {
  const key = String(code || "");
  return ERROR_GUIDANCE[key] || null;
}

function number(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}
