// Pure view-state helpers shared by the panel and its dependency-free tests.
// This module has no DOM, Chrome, or protocol access.

export const VIEW_COMPOSE = "compose";
export const VIEW_LIVE = "live";
export const VIEW_HISTORY = "history";

const BOTTOM_THRESHOLD = 80;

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
  mode = VIEW_COMPOSE,
  projectUnsupported = false,
  prompt = "",
} = {}) {
  if (!connected) {
    return {disabled: true, reason: "Connect to the local Cake host first."};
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
};

export function errorGuidance(code) {
  const key = String(code || "");
  return ERROR_GUIDANCE[key] || null;
}

function number(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}
