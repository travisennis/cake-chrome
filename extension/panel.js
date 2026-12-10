const HOST = "com.travisennis.cake_chrome";
const PROTOCOL_VERSION = 1;
const MAX_PAGE_TEXT = 60000;
const MAX_SELECTION = 20000;

const ui = {
  status: document.getElementById("status"),
  reconnect: document.getElementById("reconnect"),
  error: document.getElementById("error"),
  workspace: document.getElementById("workspace"),
  workspaceNote: document.getElementById("workspace-note"),
  refreshWorkspaces: document.getElementById("refresh-workspaces"),
  attach: document.getElementById("attach"),
  detach: document.getElementById("detach"),
  pageMeta: document.getElementById("page-meta"),
  pagePreview: document.getElementById("page-preview"),
  pageText: document.getElementById("page-text"),
  pageCount: document.getElementById("page-count"),
  selectionNote: document.getElementById("selection-note"),
  transcript: document.getElementById("transcript"),
  prompt: document.getElementById("prompt"),
  send: document.getElementById("send"),
  stop: document.getElementById("stop"),
  usage: document.getElementById("usage"),
};

let port = null;
let lastSeq = 0;
let hadHello = false;
let reconnectTimer = null;
let currentRequest = null;
let currentTurn = null;
let busy = false;
let workspaces = [];
let selectedWorkspace = "";
let currentWorkspace = "";
let attachedPage = null;
let assistantNode = null;
let assistantItem = null;
let assistantByItem = new Map();
let toolNodes = new Map();
let chunkBuffers = new Map();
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
  updateSend();
}

function updateSend() {
  ui.send.disabled = busy || !hadHello || !ui.prompt.value.trim();
}

function updateWorkspaceControls() {
  ui.workspace.disabled = busy || !hadHello;
  ui.refreshWorkspaces.disabled = !hadHello;
}

function saveWorkspaceSelection() {
  chrome.storage.session.set({workspace: selectedWorkspace}).catch(() => {});
}

async function loadWorkspaceSelection() {
  try {
    const stored = await chrome.storage.session.get("workspace");
    selectedWorkspace = String(stored?.workspace || "");
  } catch {
    selectedWorkspace = "";
  }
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
  pageOnly.textContent = "Page only — no tools";
  ui.workspace.append(pageOnly);
  for (const workspace of workspaces) {
    const option = document.createElement("option");
    option.value = workspace.path;
    option.textContent = `${workspace.name} — ${workspace.path}`;
    option.title = workspace.path;
    ui.workspace.append(option);
  }
  selectedWorkspace = workspaces.some((workspace) => workspace.path === previous)
    ? previous
    : "";
  ui.workspace.value = selectedWorkspace;
  saveWorkspaceSelection();
  renderWorkspaceNote();
}

function renderWorkspaceNote() {
  const selected = workspaces.find((workspace) => workspace.path === selectedWorkspace);
  if (!workspaces.length) {
    ui.workspaceNote.textContent =
      "Page-only mode. Add a project with: cake-chrome-host workspace add <path>";
  } else if (selected) {
    ui.workspaceNote.textContent =
      "Project mode: Cake's normal trust, sandbox, and tools apply.";
  } else {
    ui.workspaceNote.textContent = "Page-only mode: no tools or project configuration.";
  }
}

function saveSeq() {
  chrome.storage.session.set({lastSeq}).catch(() => {});
}

async function loadSeq() {
  try {
    const stored = await chrome.storage.session.get("lastSeq");
    lastSeq = Number(stored?.lastSeq) || 0;
  } catch {
    lastSeq = 0;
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
  post({v: PROTOCOL_VERSION, type: "hello", last_seq: lastSeq});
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
  port = null;
  hadHello = false;
  chunkBuffers.clear();
  updateWorkspaceControls();
  setStatus("Offline", "offline");
  if (busy) {
    setBusy(false);
    addSystem("The host disconnected while Cake was running.");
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
      clearError();
      setStatus("Connected", "connected");
      updateWorkspaceControls();
      updateSend();
      requestWorkspaces();
      break;
    case "workspaces":
      setWorkspaces(message.workspaces);
      break;
    case "pong":
      break;
    case "error":
      showError(message.message || message.code || "The host rejected the request.");
      if (message.code === "busy" || message.code === "no_active_turn") {
        setBusy(false);
      }
      if (
        ["workspace_not_allowed", "workspaces_unavailable", "invalid_message"].includes(message.code) &&
        !currentTurn
      ) {
        currentRequest = null;
        setBusy(false);
        setStatus("Connected", "connected");
      }
      if (message.code === "workspace_not_allowed") {
        requestWorkspaces();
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
      saveSeq();
      applyEvent(message.event);
      break;
    default:
      break;
  }
}

function resetStream(message) {
  lastSeq = Math.max(0, Number(message.oldest_seq || 0) - 1);
  saveSeq();
  chunkBuffers.clear();
  clearTranscript();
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
  node.body.textContent += text;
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
  node.body.textContent = text;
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

function completeTurn(event) {
  setBusy(false);
  setStatus("Connected", "connected");
  const interrupted = event.subtype === "interrupted" || event.error === "stopped by user";
  if (interrupted) {
    addSystem("Stopped.");
  } else if (event.is_error) {
    showError(event.error || `Cake finished with ${event.subtype || "an error"}.`);
    addSystem(`Cake finished with ${event.subtype || "an error"}.`);
  } else {
    if (!sawAssistantFinal && event.result) {
      finalMessage({text: event.result, item_id: null});
    }
    const elapsed = Number.isFinite(event.duration_ms)
      ? ` in ${(event.duration_ms / 1000).toFixed(1)}s`
      : "";
    addSystem(`Done${elapsed}.`);
  }
  if (event.session_id) {
    const command = event.resume_command || fallbackResumeCommand(event.session_id);
    addSystem(`Continue in terminal: ${command}`);
  }
  if (Array.isArray(event.permission_denials) && event.permission_denials.length) {
    addSystem(`Permission denials: ${event.permission_denials.join(", ")}`);
  }
  currentTurn = null;
  currentRequest = null;
  assistantNode = null;
  assistantItem = null;
  assistantByItem.clear();
  toolNodes.clear();
}

function failTurn(event) {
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
  body.textContent = text;
  root.append(meta, body);
  ui.transcript.append(root);
  scrollToBottom();
  return {root, body};
}

function addSystem(text) {
  removeEmpty();
  const root = document.createElement("div");
  root.className = "message system";
  root.textContent = text;
  ui.transcript.append(root);
  scrollToBottom();
}

function removeEmpty() {
  const empty = ui.transcript.querySelector(".empty");
  if (empty) {
    empty.remove();
  }
}

function clearTranscript() {
  ui.transcript.replaceChildren();
  const empty = document.createElement("div");
  empty.className = "empty";
  empty.textContent = "Attach a page, ask a question, and Cake's answer will appear here.";
  ui.transcript.append(empty);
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
  if (!prompt || busy || !hadHello) {
    return;
  }
  const requestId = crypto.randomUUID();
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
  selectedWorkspace = ui.workspace.value;
  saveWorkspaceSelection();
  renderWorkspaceNote();
});
ui.refreshWorkspaces.addEventListener("click", requestWorkspaces);
ui.attach.addEventListener("click", attachCurrentPage);
ui.detach.addEventListener("click", detachPage);
ui.reconnect.addEventListener("click", connect);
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
  await Promise.all([loadSeq(), loadWorkspaceSelection()]);
  clearTranscript();
  updateWorkspaceControls();
  updateSend();
  connect();
}

init();
