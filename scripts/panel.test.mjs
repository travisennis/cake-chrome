import assert from "node:assert/strict";
import test from "node:test";

import {ATTACHMENT_DRAFT_KEY} from "../extension/attachments.js";

const TEST_WINDOW_ID = 1;
const CONVERSATION_KEY = `conversation:${TEST_WINDOW_ID}`;
const WORKSPACE_KEY = `workspace:${TEST_WINDOW_ID}`;
const VIEW_START_KEY = `viewStartSeq:${TEST_WINDOW_ID}`;
const ATTACHMENT_KEY = `${ATTACHMENT_DRAFT_KEY}:${TEST_WINDOW_ID}`;

function element(tag = "div") {
  return {
    tagName: String(tag).toUpperCase(),
    listeners: {},
    children: [],
    attrs: {},
    dataset: {},
    style: {setProperty() {}},
    classList: {
      values: new Set(),
      add(...names) { for (const name of names) this.values.add(name); },
      remove(...names) { for (const name of names) this.values.delete(name); },
      contains(name) { return this.values.has(name); },
      toggle(name, on) { if (on) this.values.add(name); else this.values.delete(name); },
    },
    hidden: false,
    open: false,
    disabled: false,
    checked: false,
    value: "",
    textContent: "",
    title: "",
    type: "",
    maxLength: 0,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    append(...nodes) {
      for (const node of nodes) {
        if (node) node.parentNode = this;
        this.children.push(node);
      }
    },
    replaceChildren(...nodes) {
      for (const child of this.children) {
        if (child) child.parentNode = null;
      }
      this.children = [];
      this.append(...nodes);
    },
    remove() {
      const parent = this.parentNode;
      if (!parent) return;
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1);
      this.parentNode = null;
    },
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains(node) { return node === this; },
    closest() { return null; },
    focus() { document.activeElement = this; },
    scrollTo() {},
    showModal() { this.open = true; },
    close() {
      this.open = false;
      for (const fn of this.listeners.close || []) fn();
    },
    click() { for (const fn of this.listeners.click || []) fn({target: this, preventDefault() {}}); },
    emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn({target: this, preventDefault() {}, ...event}); },
  };
}

function installDom() {
  const elements = new Map();
  const document = {
    activeElement: null,
    body: element("body"),
    documentElement: element("html"),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, element(id));
      return elements.get(id);
    },
    createElement(tag) { return element(tag); },
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  document.activeElement = document.body;
  globalThis.document = document;
  globalThis.window = globalThis;
  globalThis.matchMedia = () => ({matches: false});
  globalThis.addEventListener = () => {};
  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 1;
  };
  return {elements, document};
}

function storageGet(state, key) {
  if (typeof key === "string") {
    return Object.prototype.hasOwnProperty.call(state, key) ? {[key]: state[key]} : {};
  }
  if (Array.isArray(key)) {
    return Object.fromEntries(key.filter((name) => Object.prototype.hasOwnProperty.call(state, name)).map((name) => [name, state[name]]));
  }
  if (key && typeof key === "object") {
    return Object.fromEntries(Object.entries(key).map(([name, fallback]) => [
      name,
      Object.prototype.hasOwnProperty.call(state, name) ? state[name] : fallback,
    ]));
  }
  return {...state};
}

function storageRemove(state, key) {
  for (const name of Array.isArray(key) ? key : [key]) {
    delete state[name];
  }
}

function installChrome(extraTabs = [], {local = {}, session = {}} = {}) {
  const localState = {...local};
  const sessionState = {...session};
  const port = {
    sent: [],
    onMessage: {
      listeners: [],
      addListener(fn) { this.listeners.push(fn); },
      removeListener(fn) { this.listeners = this.listeners.filter((item) => item !== fn); },
    },
    onDisconnect: {
      listeners: [],
      addListener(fn) { this.listeners.push(fn); },
      removeListener(fn) { this.listeners = this.listeners.filter((item) => item !== fn); },
    },
    postMessage(message) { this.sent.push(message); },
    disconnect() {},
    emit(message) { for (const fn of this.onMessage.listeners) fn(message); },
    emitDisconnect(error = "") {
      for (const fn of this.onDisconnect.listeners) fn(error);
      this.onMessage.listeners = [];
      this.onDisconnect.listeners = [];
    },
  };
  const tabs = [
    {id: 2, windowId: 1, index: 1, title: "Active", url: "https://active.example/article", active: true},
    ...extraTabs,
  ];
  const storageListeners = [];
  const scriptingCalls = [];
  const emitStorageChange = (changes, area) => {
    for (const listener of storageListeners) listener(changes, area);
  };
  globalThis.chrome = {
    runtime: {
      connectNative() { return port; },
      getURL(path) { return `chrome-extension://test/${path}`; },
      lastError: undefined,
    },
    storage: {
      local: {
        async get(key) { return storageGet(localState, key); },
        async set(values) { Object.assign(localState, values); },
        async remove(key) { storageRemove(localState, key); },
      },
      session: {
        async get(key) { return storageGet(sessionState, key); },
        async set(values) { Object.assign(sessionState, values); },
        async remove(key) { storageRemove(sessionState, key); },
      },
      onChanged: {addListener(fn) { storageListeners.push(fn); }},
    },
    tabs: {
      async query(query) {
        if (query?.active) return tabs.filter((tab) => tab.active && tab.windowId === 1);
        return tabs;
      },
      async get(tabId) {
        const tab = tabs.find((candidate) => candidate.id === tabId);
        if (!tab) throw new Error("No tab with id " + tabId);
        return tab;
      },
      async create() {},
    },
    tabGroups: {async query() { return []; }},
    windows: {
      async getAll() { return [{id: 1}]; },
      async getCurrent() { return {id: 1}; },
    },
    permissions: {async request() { return true; }},
    scripting: {
      async executeScript({target}) {
        scriptingCalls.push(target);
        const tab = tabs.find((candidate) => candidate.id === target.tabId);
        const text = tab.pageText ?? `Page ${tab.id} body`;
        const selection = tab.selectionText ?? "selected secret";
        return [{result: {
          url: tab.url,
          title: tab.title,
          text,
          selection,
          textLength: text.length,
          textBytes: text.length,
          textTruncated: false,
          selectionLength: selection.length,
          selectionBytes: selection.length,
          selectionTruncated: false,
        }}];
      },
    },
  };
  return {port, tabs, localState, sessionState, emitStorageChange, scriptingCalls};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function findByAction(root, action, index = null) {
  const stack = [...(root.children || [])];
  while (stack.length) {
    const node = stack.shift();
    if (node.dataset?.action === action && (index === null || node.dataset.index === String(index))) {
      return node;
    }
    stack.push(...(node.children || []));
  }
  return null;
}

function findByTabId(root, tabId) {
  const stack = [...(root.children || [])];
  while (stack.length) {
    const node = stack.shift();
    if (node.dataset?.tabId === String(tabId) && node.type === "checkbox") {
      return node;
    }
    stack.push(...(node.children || []));
  }
  return null;
}

function transcriptEntries(elements) {
  return elements.get("transcript").children
    .map((node) => {
      const [kind, role] = String(node.className || "").split(" ");
      if (kind === "message" && role === "system") {
        return {kind: "system", text: String(node.textContent || "")};
      }
      if (kind === "message") {
        const body = node.children[1];
        const text = role === "assistant"
          ? String(body?.innerHTML || body?.textContent || "")
          : String(body?.textContent || "");
        return {kind: role, text};
      }
      return {kind, text: String(node.textContent || "")};
    })
    .filter((entry) => entry.kind !== "empty");
}

function userMessageNodes(elements, text = null) {
  return elements.get("transcript").children.filter((node) => {
    const [kind, role] = String(node.className || "").split(" ");
    if (kind !== "message" || role !== "user") {
      return false;
    }
    return text === null || node.children[1]?.textContent === text;
  });
}

function submissionNodes(elements, text = null) {
  return userMessageNodes(elements, text).filter((node) =>
    String(node.className || "").includes("local-submission"),
  );
}

function panelHarness(query) {
  const {elements, document} = installDom();
  const {port, tabs, localState, sessionState} = installChrome([], {session: {[VIEW_START_KEY]: 0}});
  const panelURL = new URL(`../extension/panel.js?case=${query}`, import.meta.url).href;
  return {elements, document, port, tabs, localState, sessionState, panelURL};
}

async function connectPanel(harness, {latest = 0, capabilities = ["pages", "project-tools", "project-links"]} = {}) {
  await import(harness.panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  harness.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities,
    latest_seq: latest,
  });
  for (let i = 0; i < 3; i += 1) await flush();
  return harness;
}

async function sendQuestion(harness, text) {
  const prompt = harness.elements.get("prompt");
  prompt.value = text;
  prompt.emit("input");
  harness.elements.get("send").click();
  await flush();
  return harness.port.sent.findLast((message) => message.type === "prompt");
}

test("panel sends its per-window conversation id in hello and prompts", async () => {
  const {elements} = installDom();
  const {port, sessionState, localState} = installChrome([], {
    session: {
      [CONVERSATION_KEY]: "conv-window-1",
      [WORKSPACE_KEY]: "/tmp/project",
      [VIEW_START_KEY]: 5,
    },
  });
  const panelURL = new URL("../extension/panel.js?case=007-conversation", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  const hello = port.sent.find((message) => message.type === "hello");
  assert.equal(hello.conversation_id, "conv-window-1");
  assert.equal(hello.last_seq, 5);
  assert.equal(sessionState[CONVERSATION_KEY], "conv-window-1");

  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 6,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: "/tmp/project", name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(elements.get("workspace").value, "/tmp/project");
  assert.equal(sessionState[WORKSPACE_KEY], "/tmp/project");
  assert.equal(localState.workspace, undefined);
  assert.equal(localState.viewStartSeq, undefined);

  elements.get("prompt").value = "Window one question.";
  elements.get("send").click();
  await flush();
  const prompt = port.sent.findLast((message) => message.type === "prompt");
  assert.equal(prompt.conversation_id, "conv-window-1");
  assert.equal(prompt.workspace, "/tmp/project");
});

test("panel creates and persists one conversation id per window", async () => {
  installDom();
  const {port, sessionState} = installChrome([], {session: {}});
  const panelURL = new URL("../extension/panel.js?case=007-new-conversation", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  const hello = port.sent.find((message) => message.type === "hello");
  assert.match(hello.conversation_id, /^[0-9a-f-]{36}$/);
  assert.equal(sessionState[CONVERSATION_KEY], hello.conversation_id);
  assert.equal(sessionState["conversation:2"], undefined);
});

test("workspace and view cursor are scoped to the current window", async () => {
  const {elements} = installDom();
  const {port, sessionState, localState} = installChrome([], {
    session: {
      "conversation:1": "conv-one",
      "conversation:2": "conv-two",
      "workspace:1": "/tmp/window-one",
      "workspace:2": "/tmp/window-two",
      "viewStartSeq:1": 9,
      "viewStartSeq:2": 4,
    },
  });
  globalThis.chrome.windows.getCurrent = async () => ({id: 2});
  const panelURL = new URL("../extension/panel.js?case=007-window-scope", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  const hello = port.sent.find((message) => message.type === "hello");
  assert.equal(hello.conversation_id, "conv-two");
  assert.equal(hello.last_seq, 4);
  assert.equal(sessionState["workspace:1"], "/tmp/window-one");
  assert.equal(sessionState["viewStartSeq:1"], 9);

  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 10,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: "/tmp/window-two", name: "Window two"}]});
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(elements.get("workspace").value, "/tmp/window-two");
  assert.equal(sessionState["workspace:2"], "/tmp/window-two");
  assert.equal(sessionState["workspace:1"], "/tmp/window-one");
  assert.equal(localState.workspace, undefined);
  assert.equal(localState.viewStartSeq, undefined);
});

test("options page reads the current window's workspace selection", async () => {
  const {elements} = installDom();
  const {port, sessionState, emitStorageChange} = installChrome([], {
    session: {"workspace:1": "/tmp/window-one", "workspace:2": "/tmp/window-two"},
  });
  globalThis.chrome.windows.getCurrent = async () => ({id: 2});
  globalThis.chrome.runtime.getManifest = () => ({version: "0.2.0"});
  const optionsURL = new URL("../extension/options.js?case=007-options", import.meta.url).href;
  await import(optionsURL);
  for (let i = 0; i < 4; i += 1) await flush();

  assert.equal(
    elements.get("current-workspace").textContent,
    "Current selection: /tmp/window-two (not in the host allowlist).",
  );
  assert.equal(sessionState["workspace:1"], "/tmp/window-one");

  port.emit({v: 1, type: "hello", protocol_version: 1, daemon_version: "dev"});
  await flush();
  const request = port.sent.find((message) => message.type === "workspaces");
  assert.ok(request, "options page requests the workspace allowlist");
  port.emit({
    v: 1,
    type: "workspaces",
    request_id: request.request_id,
    workspaces: [
      {path: "/tmp/window-one", name: "One"},
      {path: "/tmp/window-two", name: "Two"},
    ],
  });
  await flush();
  assert.equal(elements.get("current-workspace").textContent, "Current selection: Two — /tmp/window-two");

  emitStorageChange({"workspace:2": {newValue: "/tmp/window-one"}}, "session");
  await flush();
  assert.equal(elements.get("current-workspace").textContent, "Current selection: One — /tmp/window-one");
});

test("panel shows the shared busy notice and ignores other conversations", async () => {
  const {elements} = installDom();
  const {port} = installChrome([], {
    session: {[CONVERSATION_KEY]: "conv-a", [VIEW_START_KEY]: 0},
  });
  const panelURL = new URL("../extension/panel.js?case=007-busy", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 1});
  for (let i = 0; i < 3; i += 1) await flush();
  elements.get("prompt").value = "Window A question";
  elements.get("prompt").emit("input");
  await flush();
  assert.equal(elements.get("send").disabled, false);

  port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {type: "assistant.message", turn_id: "turn-b", conversation_id: "conv-b", text: "Other window"},
  });
  await flush();
  assert.equal(transcriptEntries(elements).length, 0, "another conversation's event is ignored");

  port.emit({
    v: 1,
    type: "state",
    as_of_seq: 1,
    operation: {
      kind: "turn",
      conversation_id: "conv-b",
      turn_id: "turn-b",
      request_id: "req-b",
      workspace: "",
      mode: "page",
    },
  });
  await flush();
  assert.equal(elements.get("stop").hidden, true, "another conversation's turn is ignored");

  port.emit({
    v: 1,
    type: "state",
    as_of_seq: 1,
    operation: {kind: "idle", busy: true, busy_reason: "Cake is running in another window."},
  });
  await flush();
  assert.equal(elements.get("remote-busy").hidden, false);
  assert.equal(elements.get("send").disabled, true);
  assert.match(elements.get("send-note").textContent, /another window/i);

  port.emit({v: 1, type: "state", as_of_seq: 1, operation: {kind: "idle"}});
  await flush();
  assert.equal(elements.get("remote-busy").hidden, true);
  assert.equal(elements.get("send").disabled, false);

  port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {type: "assistant.message", turn_id: "turn-a", conversation_id: "conv-a", text: "Own window"},
  });
  await flush();
  const entries = transcriptEntries(elements);
  assert.equal(entries.length, 1, "own conversation event is rendered");
  assert.equal(entries[0].kind, "assistant");
});

test("page attachment edits are authoritative in save and send", async () => {
  const {elements} = installDom();
  const {port, sessionState} = installChrome();
  const panelURL = new URL("../extension/panel.js?case=005", import.meta.url).href;
  await import(panelURL);
  await flush();
  await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  await flush();
  await flush();

  const edit = (id, value) => {
    const field = elements.get(id);
    field.value = value;
    field.emit("input");
  };

  elements.get("attach").click();
  await flush();
  await flush();
  assert.equal(elements.get("page-dialog").open, true);
  assert.equal(elements.get("page-url").value, "https://active.example/article");
  assert.equal(elements.get("page-title").value, "Active");
  assert.equal(elements.get("page-text").value, "Page 2 body");
  assert.equal(elements.get("page-selection").value, "selected secret");

  edit("page-url", "");
  edit("page-title", "");
  edit("page-text", "Redacted body");
  edit("page-selection", "");
  assert.equal(elements.get("page-save").disabled, false);
  elements.get("page-save").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, false);
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages[0]?.text, "Redacted body");

  elements.get("prompt").value = "Summarize this page.";
  elements.get("send").click();
  await flush();
  const firstPrompt = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(firstPrompt?.page, "single-page prompt sent");
  assert.deepEqual(firstPrompt.page, {url: "", title: "", text: "Redacted body"});
  const native = JSON.stringify(firstPrompt.page);
  for (const removed of ["active.example", "Active", "selected secret", "Page 2 body"]) {
    assert.equal(native.includes(removed), false, `native payload retained ${removed}`);
  }

  port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: firstPrompt.request_id,
      workspace: "",
      mode: "page",
      prompt: firstPrompt.prompt,
    },
  });
  await flush();
  port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {
      type: "turn.completed",
      turn_id: "turn-1",
      request_id: firstPrompt.request_id,
      is_error: false,
    },
  });
  await flush();

  elements.get("attachment-preview").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, true);
  edit("page-text", "");
  edit("page-selection", "");
  assert.equal(elements.get("page-save").disabled, true);
  assert.equal(
    elements.get("page-meta").textContent,
    "Add page text or selected text, or remove the page.",
  );
  elements.get("page-save").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, true, "empty page must not be committed");

  edit("page-selection", "kept selection");
  assert.equal(elements.get("page-save").disabled, false);
  assert.equal(
    elements.get("page-meta").textContent,
    "Every field below is sent as shown. Clear a field to remove it.",
  );
  elements.get("page-save").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, false);
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages[0]?.selection, "kept selection");

  elements.get("prompt").value = "Use the selection.";
  elements.get("send").click();
  await flush();
  const secondPrompt = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(secondPrompt?.page, "selection-only page prompt sent");
  assert.deepEqual(secondPrompt.page, {url: "", title: "", text: "", selection: "kept selection"});
});

test("multi-page preview edits, modes, reorder, and exact payload", async () => {
  const {elements} = installDom();
  const {port, sessionState} = installChrome([
    {id: 3, windowId: 1, index: 2, title: "Second", url: "https://second.example/article"},
  ]);
  const panelURL = new URL("../extension/panel.js?case=029c", import.meta.url).href;
  await import(panelURL);
  await flush();
  await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  await flush();
  await flush();

  elements.get("attach-pages").click();
  await flush();
  await flush();
  assert.equal(elements.get("tabs-dialog").open, true);
  const second = findByTabId(elements.get("tabs-list"), 3);
  assert.ok(second, "second tab row is present");
  second.checked = true;
  elements.get("tabs-list").emit("change", {target: second});
  elements.get("tabs-read").click();
  await flush();
  await flush();
  await flush();
  await flush();
  assert.equal(elements.get("captured-dialog").open, true);
  assert.equal(elements.get("captured-list").children.length, 2);
  const firstInclude = findByAction(elements.get("captured-list"), "include", 0);
  firstInclude.checked = false;
  firstInclude.emit("change");
  assert.match(elements.get("captured-meta").textContent, /1 selected/);
  const reinclude = findByAction(elements.get("captured-list"), "include", 0);
  reinclude.checked = true;
  reinclude.emit("change");
  assert.match(elements.get("captured-meta").textContent, /2 selected/);

  const firstMode = findByAction(elements.get("captured-list"), "mode", 0);
  assert.ok(firstMode, "first page has a content mode");
  firstMode.value = "both";
  firstMode.emit("change");
  findByAction(elements.get("captured-list"), "edit", 0).click();
  await flush();
  assert.equal(elements.get("page-dialog").open, true);
  const edit = (id, value) => {
    const field = elements.get(id);
    field.value = value;
    field.emit("input");
  };
  edit("page-url", "");
  edit("page-title", "");
  edit("page-text", "Edited body");
  edit("page-selection", "Edited selection");
  elements.get("page-mode").value = "full";
  elements.get("page-mode").emit("change");
  assert.equal(elements.get("page-save").disabled, false);
  elements.get("page-save").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, false);
  assert.equal(elements.get("captured-dialog").open, true);
  assert.equal(findByAction(elements.get("captured-list"), "mode", 0).value, "full");

  findByAction(elements.get("captured-list"), "down", 0).click();
  await flush();
  assert.equal(findByAction(elements.get("captured-list"), "mode", 1).value, "full");
  elements.get("captured-save").click();
  await flush();
  assert.equal(elements.get("captured-dialog").open, false);
  assert.equal(elements.get("attachment-label").textContent, "Pages");
  assert.equal(elements.get("attachment-add").hidden, false);
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages.length, 2);

  elements.get("prompt").value = "Compare these pages.";
  elements.get("send").click();
  await flush();
  const prompt = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(prompt?.pages, "multi-page prompt sent");
  assert.deepEqual(prompt.pages, [
    {
      url: "https://second.example/article",
      title: "Second",
      text: "Page 3 body",
      selection: "selected secret",
    },
    {url: "", title: "", text: "Edited body"},
  ]);
});

test("picker search keeps tabs after a late close event on a reopened dialog", async () => {
  const {elements} = installDom();
  const {port} = installChrome([
    {id: 3, windowId: 1, index: 2, title: "Beta fixture", url: "https://beta.example/article"},
    {id: 4, windowId: 1, index: 3, title: "Gamma fixture", url: "https://gamma.example/article"},
  ]);
  const panelURL = new URL("../extension/panel.js?case=029c-close-race", import.meta.url).href;
  await import(panelURL);
  await flush();
  await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  await flush();
  await flush();

  elements.get("attach-pages").click();
  await flush();
  await flush();
  assert.equal(elements.get("tabs-dialog").open, true);
  elements.get("tabs-dialog").close();
  elements.get("attach-pages").click();
  await flush();
  await flush();
  assert.equal(elements.get("tabs-dialog").open, true);
  elements.get("tabs-dialog").emit("close");
  elements.get("tabs-search").value = "Beta";
  elements.get("tabs-search").emit("input");
  const list = elements.get("tabs-list");
  assert.ok(findByTabId(list, 3), "Beta row remains after the late close event");
  assert.equal(findByTabId(list, 4), null, "search filtered out the Gamma row");
});

test("multi-page preview blocks an over-budget set and trims it to the exact limit", async () => {
  const {elements} = installDom();
  const {port} = installChrome([
    {id: 3, windowId: 1, index: 2, title: "Three", url: "https://three.example/", pageText: "a".repeat(60000), selectionText: ""},
    {id: 4, windowId: 1, index: 3, title: "Four", url: "https://four.example/", pageText: "b".repeat(60000), selectionText: ""},
    {id: 5, windowId: 1, index: 4, title: "Five", url: "https://five.example/", pageText: "c".repeat(60000), selectionText: ""},
  ]);
  const panelURL = new URL("../extension/panel.js?case=029c-budget", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  for (let i = 0; i < 3; i += 1) await flush();

  elements.get("attach-pages").click();
  for (let i = 0; i < 4; i += 1) await flush();
  elements.get("tabs-select-all").click();
  elements.get("tabs-read").click();
  for (let i = 0; i < 8; i += 1) await flush();
  assert.equal(elements.get("captured-dialog").open, true);
  assert.equal(elements.get("captured-list").children.length, 4);
  assert.match(elements.get("captured-meta").textContent, /over budget/);
  assert.equal(elements.get("captured-save").disabled, true);
  assert.equal(elements.get("captured-trim").hidden, false);

  elements.get("captured-trim").click();
  await flush();
  assert.match(elements.get("captured-note").textContent, /clipped/);
  assert.equal(elements.get("captured-save").disabled, false);

  elements.get("captured-save").click();
  await flush();
  elements.get("prompt").value = "Compare the trimmed set.";
  elements.get("send").click();
  await flush();
  const prompt = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(prompt?.pages, "trimmed multi-page prompt sent");
  assert.equal(prompt.pages.length, 4);
  assert.equal(prompt.pages.reduce((total, page) => total + page.text.length, 0), 150000);
  assert.equal(prompt.pages.some((page) => page.text.length > 60000), false);
});

test("project mode attaches only the active tab URL and title without reading content", async () => {
  const {elements} = installDom();
  const project = "/tmp/project";
  const {port, sessionState, scriptingCalls} = installChrome([], {
    session: {
      [WORKSPACE_KEY]: project,
      [VIEW_START_KEY]: 0,
    },
  });
  const panelURL = new URL("../extension/panel.js?case=project-link-single", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();
  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools", "project-links"],
    latest_seq: 0,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: project, name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();

  assert.equal(elements.get("attach").textContent, "Attach link");
  elements.get("attach").click();
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(elements.get("page-dialog").open, true);
  assert.equal(scriptingCalls.length, 0, "project mode must not inject into the page");
  assert.equal(elements.get("page-mode-field").hidden, true);
  assert.equal(elements.get("page-text-field").hidden, true);
  assert.equal(elements.get("page-selection-field").hidden, true);
  assert.equal(elements.get("page-url").value, "https://active.example/article");
  assert.equal(elements.get("page-title").value, "Active");
  assert.match(elements.get("page-meta").textContent, /Only the URL and title/);
  assert.equal(elements.get("page-save").textContent, "Attach link");

  const edit = (id, value) => {
    const field = elements.get(id);
    field.value = value;
    field.emit("input");
  };
  edit("page-url", "");
  assert.equal(elements.get("page-save").disabled, true);
  assert.match(elements.get("page-meta").textContent, /Add a URL/);
  edit("page-url", "https://example.com/edited");
  edit("page-title", "Edited title");
  assert.equal(elements.get("page-save").disabled, false);
  elements.get("page-save").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, false);
  assert.equal(elements.get("attachment-label").textContent, "Link");
  assert.equal(elements.get("attachment-title").textContent, "Edited title");
  assert.equal(sessionState[ATTACHMENT_KEY]?.workspace, project);
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages[0]?.text, "");
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages[0]?.selection, "");

  elements.get("prompt").value = "Check the page.";
  elements.get("prompt").emit("input");
  elements.get("send").click();
  await flush();
  const sent = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(sent);
  assert.equal(sent.workspace, project);
  assert.deepEqual(sent.page, {
    url: "https://example.com/edited",
    title: "Edited title",
    text: "",
  });
  assert.equal(JSON.stringify(sent.page).includes("selected secret"), false);
  assert.equal(scriptingCalls.length, 0, "sending a link must not read page content");
});

test("project mode multi-page attach keeps URLs and titles without reading content", async () => {
  const {elements} = installDom();
  const project = "/tmp/project";
  const {port, sessionState, scriptingCalls} = installChrome(
    [
      {id: 3, windowId: 1, index: 2, title: "Second", url: "https://second.example/article", pageText: "Secret second body"},
    ],
    {session: {[WORKSPACE_KEY]: project, [VIEW_START_KEY]: 0}},
  );
  const panelURL = new URL("../extension/panel.js?case=project-link-multi", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();
  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools", "project-links"],
    latest_seq: 0,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: project, name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();

  assert.equal(elements.get("attach-pages").textContent, "Attach links…");
  elements.get("attach-pages").click();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.equal(elements.get("tabs-dialog").open, true);
  assert.equal(elements.get("tabs-heading").textContent, "Attach links");
  assert.match(elements.get("tabs-note").textContent, /URLs and titles/);
  const second = findByTabId(elements.get("tabs-list"), 3);
  assert.ok(second, "second tab row is present");
  second.checked = true;
  elements.get("tabs-list").emit("change", {target: second});
  assert.equal(elements.get("tabs-read").textContent, "Attach 2 links");
  elements.get("tabs-read").click();
  for (let i = 0; i < 4; i += 1) await flush();
  assert.equal(elements.get("captured-dialog").open, true);
  assert.equal(scriptingCalls.length, 0, "project capture must not inject into tabs");
  assert.equal(elements.get("captured-heading").textContent, "Attached links");
  assert.match(elements.get("captured-meta").textContent, /URLs and titles only/);
  assert.equal(elements.get("captured-list").children.length, 2);
  assert.equal(findByAction(elements.get("captured-list"), "mode", 0), null);
  assert.equal(elements.get("captured-trim").hidden, true);

  findByAction(elements.get("captured-list"), "refresh", 0).click();
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(scriptingCalls.length, 0, "refreshing a link must not inject into the tab");
  assert.match(elements.get("captured-note").textContent, /Refreshed/);

  findByAction(elements.get("captured-list"), "edit", 0).click();
  await flush();
  assert.equal(elements.get("page-dialog").open, true);
  assert.equal(elements.get("page-text-field").hidden, true);
  assert.equal(elements.get("page-url").value, "https://active.example/article");
  elements.get("page-cancel").click();
  await flush();
  assert.equal(elements.get("captured-dialog").open, true);

  elements.get("captured-save").click();
  await flush();
  assert.equal(elements.get("captured-dialog").open, false);
  assert.equal(elements.get("attachment-label").textContent, "Links");
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages.length, 2);
  assert.equal(sessionState[ATTACHMENT_KEY]?.pages.every((page) => page.text === ""), true);
  assert.equal(JSON.stringify(sessionState).includes("Secret second body"), false);

  elements.get("prompt").value = "Compare these links.";
  elements.get("prompt").emit("input");
  elements.get("send").click();
  await flush();
  const sent = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(sent?.pages, "project link pages prompt sent");
  assert.equal(sent.workspace, project);
  assert.deepEqual(sent.pages, [
    {url: "https://active.example/article", title: "Active", text: ""},
    {url: "https://second.example/article", title: "Second", text: ""},
  ]);
  assert.equal(scriptingCalls.length, 0);
});

test("project links require the project-links host capability", async () => {
  const {elements} = installDom();
  const project = "/tmp/project";
  const {port, scriptingCalls} = installChrome([], {
    session: {[WORKSPACE_KEY]: project, [VIEW_START_KEY]: 0},
  });
  const panelURL = new URL("../extension/panel.js?case=project-link-old-host", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();
  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 0,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: project, name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();

  assert.match(elements.get("attach").title, /project page links/i);
  elements.get("attach").click();
  await flush();
  assert.equal(elements.get("page-dialog").open, false);
  assert.match(elements.get("error-text").textContent, /Project page links need a newer cake-chrome-host/);
  assert.equal(elements.get("error-copy").hidden, false);
  assert.equal(scriptingCalls.length, 0);

  elements.get("workspace").value = "";
  elements.get("workspace").emit("change");
  await flush();
  elements.get("attach").click();
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(elements.get("page-dialog").open, true);
  assert.equal(scriptingCalls.length, 1, "page mode still reads content");
});

test("project attachment drafts restore and persist URL and title only", async () => {
  const {elements} = installDom();
  const project = "/tmp/project";
  const page = {
    id: "1:2",
    url: "https://active.example/article",
    title: "Old project draft",
    text: "Old body must not survive",
    selection: "Old selection",
    contentMode: "both",
    capturedAt: 1234,
  };
  const {port, sessionState, scriptingCalls} = installChrome([], {
    session: {
      [WORKSPACE_KEY]: project,
      [VIEW_START_KEY]: 0,
      [ATTACHMENT_KEY]: {version: 1, workspace: project, pages: [page]},
    },
  });
  const panelURL = new URL("../extension/panel.js?case=project-link-draft", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  assert.equal(elements.get("attachment-chip").hidden, false);
  assert.equal(elements.get("attachment-label").textContent, "Link");
  assert.equal(elements.get("attachment-title").textContent, "Old project draft");
  assert.equal(sessionState[ATTACHMENT_KEY].pages[0].text, "");
  assert.equal(sessionState[ATTACHMENT_KEY].pages[0].selection, "");
  assert.equal(JSON.stringify(sessionState).includes("Old body"), false);

  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools", "project-links"],
    latest_seq: 0,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: project, name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();
  elements.get("prompt").value = "Check this link.";
  elements.get("prompt").emit("input");
  elements.get("send").click();
  await flush();
  const sent = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(sent?.page);
  assert.equal(sent.workspace, project);
  assert.deepEqual(sent.page, {
    url: "https://active.example/article",
    title: "Old project draft",
    text: "",
  });
  assert.equal(scriptingCalls.length, 0);
});

test("session attachment clears on a workspace change but survives New session", async () => {
  const {elements} = installDom();
  const page = {
    id: "1:2",
    url: "https://active.example/article",
    title: "Restored",
    text: "Restored body",
    selection: "",
    contentMode: "full",
    capturedAt: 1234,
  };
  const {port, localState, sessionState} = installChrome([], {
    session: {
      [WORKSPACE_KEY]: "",
      [VIEW_START_KEY]: 0,
      [ATTACHMENT_KEY]: {version: 1, workspace: "", pages: [page]},
    },
  });
  const panelURL = new URL("../extension/panel.js?case=029d-lifecycle", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  assert.equal(elements.get("attachment-chip").hidden, false);
  assert.equal(elements.get("attachment-title").textContent, "Restored");
  assert.equal(JSON.stringify(localState).includes("Restored body"), false);
  assert.equal(sessionState[ATTACHMENT_KEY].pages[0].text, "Restored body");

  elements.get("new-session").click();
  await flush();
  assert.equal(elements.get("attachment-chip").hidden, false);
  assert.equal(sessionState[ATTACHMENT_KEY].pages[0].text, "Restored body");

  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  await flush();
  port.emit({
    v: 1,
    type: "workspaces",
    workspaces: [{path: "/tmp/project", name: "Project"}],
  });
  await flush();

  elements.get("workspace").value = "/tmp/project";
  elements.get("workspace").emit("change");
  for (let i = 0; i < 3; i += 1) await flush();

  assert.equal(elements.get("attachment-chip").hidden, true);
  assert.equal(elements.get("attachment-note").hidden, false);
  assert.match(elements.get("attachment-note").textContent, /cleared/i);
  assert.equal(sessionState[ATTACHMENT_KEY], undefined);
  assert.equal(JSON.stringify(localState).includes("Restored body"), false);
});

test("a session attachment from another mode is discarded on reopen", async () => {
  const {elements} = installDom();
  const {sessionState} = installChrome([], {
    session: {
      [WORKSPACE_KEY]: "/tmp/project",
      [VIEW_START_KEY]: 0,
      [ATTACHMENT_KEY]: {
        version: 1,
        workspace: "",
        pages: [{url: "https://active.example/", title: "Wrong mode", text: "Secret body"}],
      },
    },
  });
  const panelURL = new URL("../extension/panel.js?case=029d-scope", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  assert.equal(elements.get("attachment-chip").hidden, true);
  assert.equal(elements.get("attachment-note").hidden, false);
  assert.match(elements.get("attachment-note").textContent, /different workspace or mode/i);
  assert.equal(sessionState[ATTACHMENT_KEY], undefined);
});

test("turn timer starts on acceptance, survives turn.started, and clears on completion", async (t) => {
  const {elements} = installDom();
  const {port} = installChrome();
  const panelURL = new URL("../extension/panel.js?case=turn-timer", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  for (let i = 0; i < 3; i += 1) await flush();

  assert.equal(elements.get("turn-timer").hidden, true);
  const started = Date.now();
  t.mock.timers.enable({apis: ["setInterval", "Date"], now: started});

  port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {type: "turn.accepted", turn_id: "turn-1", request_id: "request-1", workspace: ""},
  });
  await flush();
  assert.equal(elements.get("turn-timer").hidden, false);
  assert.equal(elements.get("turn-timer").textContent, "0:00");

  t.mock.timers.tick(3_000);
  port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.started", turn_id: "turn-1", session_id: "session-1"},
  });
  await flush();
  assert.equal(elements.get("turn-timer").textContent, "0:03");
  assert.equal(elements.get("status").textContent, "Streaming");

  t.mock.timers.tick(3_000);
  assert.equal(elements.get("status").textContent, "Reasoning…");

  port.emit({
    v: 1,
    type: "event",
    seq: 3,
    event: {type: "assistant.delta", text: "Answer", item_id: "item-1"},
  });
  await flush();
  assert.equal(elements.get("status").textContent, "Streaming");

  t.mock.timers.tick(1_400);
  assert.equal(elements.get("turn-timer").textContent, "0:07");
  assert.equal(elements.get("status").textContent, "Streaming");

  port.emit({
    v: 1,
    type: "event",
    seq: 4,
    event: {type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false},
  });
  await flush();
  assert.equal(elements.get("turn-timer").hidden, true);
  assert.equal(elements.get("turn-timer").textContent, "");
  t.mock.timers.tick(2_000);
  assert.equal(elements.get("turn-timer").textContent, "");
  t.mock.timers.reset();
});

test("live send renders the accepted question once", async () => {
  const {elements} = installDom();
  const {port} = installChrome();
  const panelURL = new URL("../extension/panel.js?case=008-live", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  for (let i = 0; i < 3; i += 1) await flush();

  elements.get("prompt").value = "What is in the page?";
  elements.get("prompt").emit("input");
  elements.get("send").click();
  await flush();
  const sent = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(sent);
  assert.deepEqual(transcriptEntries(elements), [
    {kind: "user", text: "What is in the page?"},
  ]);

  const emit = async (seq, event) => {
    port.emit({v: 1, type: "event", seq, event});
    await flush();
  };
  await emit(1, {
    type: "turn.accepted",
    turn_id: "turn-1",
    request_id: sent.request_id,
    workspace: "",
    mode: "page",
    prompt: sent.prompt,
  });
  assert.deepEqual(transcriptEntries(elements), [
    {kind: "user", text: "What is in the page?"},
  ]);

  await emit(2, {type: "assistant.message", turn_id: "turn-1", item_id: "msg-1", text: "Page answer."});
  await emit(3, {
    type: "turn.completed",
    turn_id: "turn-1",
    subtype: "success",
    is_error: false,
    session_id: "11111111-1111-1111-1111-111111111111",
  });
  const entries = transcriptEntries(elements);
  assert.deepEqual(entries.map((entry) => entry.kind), ["user", "assistant", "session-footer"]);
  assert.equal(entries.filter((entry) => entry.kind === "user").length, 1);
});

test("panel reopen replays questions and answers in turn order without duplicates", async () => {
  const {elements} = installDom();
  const {port} = installChrome([], {session: {[VIEW_START_KEY]: 0}});
  const panelURL = new URL("../extension/panel.js?case=008-reopen", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 6});
  for (let i = 0; i < 3; i += 1) await flush();

  let seq = 0;
  const emit = async (event) => {
    seq += 1;
    port.emit({v: 1, type: "event", seq, event});
    await flush();
  };
  await emit({type: "turn.accepted", turn_id: "turn-1", request_id: "req-1", workspace: "", mode: "page", prompt: "First question?"});
  await emit({type: "tool.call", turn_id: "turn-1", call_id: "call-1", name: "Read", arguments: "{}"});
  await emit({type: "tool.output", turn_id: "turn-1", call_id: "call-1", output: "Page body"});
  await emit({type: "assistant.message", turn_id: "turn-1", item_id: "msg-1", text: "First answer."});
  await emit({type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false, session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"});
  await emit({type: "turn.accepted", turn_id: "turn-2", request_id: "req-2", workspace: "", mode: "page", prompt: "Second question?"});
  await emit({type: "assistant.message", turn_id: "turn-2", item_id: "msg-2", text: "Second answer."});
  await emit({type: "turn.completed", turn_id: "turn-2", subtype: "success", is_error: false, session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"});

  let entries = transcriptEntries(elements);
  assert.deepEqual(entries.map((entry) => entry.kind), ["user", "tool", "assistant", "session-footer", "user", "assistant", "session-footer"]);
  assert.deepEqual(entries.filter((entry) => entry.kind === "user").map((entry) => entry.text), ["First question?", "Second question?"]);

  port.emit({v: 1, type: "reset", oldest_seq: 6, latest_seq: 8, reason: "history_expired"});
  await flush();
  seq = 5;
  await emit({type: "turn.accepted", turn_id: "turn-2", request_id: "req-2", workspace: "", mode: "page", prompt: "Second question?"});
  await emit({type: "assistant.message", turn_id: "turn-2", item_id: "msg-2", text: "Second answer."});
  await emit({type: "turn.completed", turn_id: "turn-2", subtype: "success", is_error: false, session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"});

  entries = transcriptEntries(elements);
  assert.deepEqual(entries.map((entry) => entry.kind), ["system", "user", "assistant", "session-footer"]);
  assert.deepEqual(entries.filter((entry) => entry.kind === "user").map((entry) => entry.text), ["Second question?"]);
});

test("old host events without prompt keep the existing transcript", async () => {
  const {elements} = installDom();
  const {port} = installChrome([], {session: {[VIEW_START_KEY]: 0}});
  const panelURL = new URL("../extension/panel.js?case=008-old-host", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 3});
  for (let i = 0; i < 3; i += 1) await flush();

  let seq = 0;
  const emit = async (event) => {
    seq += 1;
    port.emit({v: 1, type: "event", seq, event});
    await flush();
  };
  await emit({type: "turn.accepted", turn_id: "turn-old", request_id: "req-old", workspace: "", mode: "page"});
  await emit({type: "assistant.message", turn_id: "turn-old", item_id: "msg-old", text: "Old answer."});
  await emit({type: "turn.completed", turn_id: "turn-old", subtype: "success", is_error: false});
  let entries = transcriptEntries(elements);
  assert.equal(entries.some((entry) => entry.kind === "user"), false);
  assert.deepEqual(entries.map((entry) => entry.kind), ["assistant", "system"]);

  elements.get("prompt").value = "Old host follow-up?";
  elements.get("prompt").emit("input");
  elements.get("send").click();
  await flush();
  const sent = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(sent);
  await emit({type: "turn.accepted", turn_id: "turn-new", request_id: sent.request_id, workspace: "", mode: "page"});
  await emit({type: "assistant.message", turn_id: "turn-new", item_id: "msg-new", text: "New answer."});
  await emit({type: "turn.completed", turn_id: "turn-new", subtype: "success", is_error: false});
  entries = transcriptEntries(elements);
  assert.deepEqual(entries.filter((entry) => entry.kind === "user").map((entry) => entry.text), ["Old host follow-up?"]);
});

test("project authority shows the workspace path and Cake tool policy", async () => {
  const {elements} = installDom();
  const {port} = installChrome();
  const panelURL = new URL("../extension/panel.js?case=project-authority", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 0,
  });
  const project = "/Users/example/Projects/very-long-workspace-name/project";
  port.emit({
    v: 1,
    type: "workspaces",
    workspaces: [
      {path: project, name: "project"},
      {path: "/Users/example/Projects/other/project", name: "project"},
    ],
  });
  for (let i = 0; i < 3; i += 1) await flush();

  assert.equal(elements.get("authority-mode").textContent, "No tools · no project config");
  assert.match(elements.get("authority-detail").textContent, /untrusted reference data/);
  const projectOption = elements.get("workspace").children.find((option) => option.value === project);
  assert.match(projectOption.textContent, /project — \/Users\/example\/Projects\/very-long-workspace-name\/project/);

  elements.get("workspace").value = project;
  elements.get("workspace").emit("change");
  for (let i = 0; i < 3; i += 1) await flush();

  assert.equal(elements.get("workspace-mode").textContent, "Project");
  assert.equal(elements.get("workspace-mode").dataset.mode, "project");
  assert.equal(elements.get("authority-mode").textContent, "Tools on · Cake policy");
  assert.equal(elements.get("authority-workspace").hidden, false);
  assert.equal(elements.get("authority-name").textContent, "project");
  assert.equal(elements.get("authority-path").textContent, project);
  assert.match(elements.get("authority-detail").textContent, /edit files and run commands/);
  assert.match(elements.get("authority-detail").textContent, /does not prompt for each tool/);
});

test("an old host blocks project sends but page mode still works", async () => {
  const {elements} = installDom();
  const {port} = installChrome();
  const panelURL = new URL("../extension/panel.js?case=old-host-project", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  const project = "/tmp/project";
  port.emit({v: 1, type: "workspaces", workspaces: [{path: project, name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();

  elements.get("workspace").value = project;
  elements.get("workspace").emit("change");
  elements.get("prompt").value = "Use project tools.";
  elements.get("prompt").emit("input");
  await flush();
  assert.equal(elements.get("authority-mode").textContent, "Project unavailable · update host");
  assert.match(elements.get("authority-detail").textContent, /per-tool Chrome approvals/);
  assert.equal(elements.get("send").disabled, true);
  assert.match(elements.get("send-note").textContent, /Update cake-chrome-host/);

  elements.get("workspace").value = "";
  elements.get("workspace").emit("change");
  elements.get("prompt").value = "Use the page.";
  elements.get("prompt").emit("input");
  await flush();
  assert.equal(elements.get("send").disabled, false);
  elements.get("send").click();
  await flush();
  const prompt = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(prompt);
  assert.equal(prompt.workspace, undefined);
});

test("follow-ups resume until New session, workspace switch, or mode change", async () => {
  const {elements} = installDom();
  const {port} = installChrome();
  const panelURL = new URL("../extension/panel.js?case=follow-up", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 0,
  });
  port.emit({v: 1, type: "workspaces", workspaces: [{path: "/tmp/project", name: "Project"}]});
  for (let i = 0; i < 3; i += 1) await flush();

  let seq = 0;
  let turn = 0;
  const emit = async (event) => {
    seq += 1;
    port.emit({v: 1, type: "event", seq, event});
    await flush();
  };
  const send = async (text) => {
    elements.get("prompt").value = text;
    elements.get("send").click();
    await flush();
    return port.sent.findLast((message) => message.type === "prompt");
  };
  const complete = async (sessionID, requestID) => {
    turn += 1;
    await emit({
      type: "turn.accepted",
      turn_id: `turn-${turn}`,
      request_id: requestID,
      workspace: "",
      mode: "page",
    });
    await emit({type: "turn.started", turn_id: `turn-${turn}`, session_id: sessionID});
    await emit({
      type: "turn.completed",
      turn_id: `turn-${turn}`,
      request_id: requestID,
      subtype: "success",
      is_error: false,
      session_id: sessionID,
      duration_ms: 5,
    });
  };

  const first = await send("First question.");
  assert.equal(first.session_id, undefined, "a fresh view starts without a session id");
  await complete("session-1", first.request_id);

  const followUp = await send("What did I just ask?");
  assert.equal(followUp.session_id, "session-1", "a follow-up carries the live session id");
  await complete("session-1", followUp.request_id);

  elements.get("new-session").click();
  await flush();
  const afterNew = await send("Start a new conversation.");
  assert.equal(afterNew.session_id, undefined, "New session clears the live session id");
  await complete("session-2", afterNew.request_id);

  elements.get("workspace").value = "/tmp/project";
  elements.get("workspace").emit("change");
  await flush();
  const afterWorkspace = await send("Switch to the project workspace.");
  assert.equal(afterWorkspace.session_id, undefined, "a workspace switch clears the live session id");
  assert.equal(afterWorkspace.workspace, "/tmp/project");
  await complete("session-3", afterWorkspace.request_id);

  elements.get("workspace").value = "";
  elements.get("workspace").emit("change");
  await flush();
  const afterMode = await send("Switch back to page mode.");
  assert.equal(afterMode.session_id, undefined, "a mode change clears the live session id");
  assert.equal(afterMode.workspace, undefined);
  await complete("session-4", afterMode.request_id);
});

test("state snapshot restores Stop and Send after reconnecting mid-turn", async () => {
  const {elements} = installDom();
  const {port} = installChrome([], {session: {[VIEW_START_KEY]: 3}});
  const panelURL = new URL("../extension/panel.js?case=006-state-turn", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 4,
  });
  for (let i = 0; i < 3; i += 1) await flush();
  elements.get("new-session").click();
  await flush();
  elements.get("prompt").value = "Next question";
  elements.get("prompt").emit("input");
  await flush();

  port.emit({
    v: 1,
    type: "event",
    seq: 4,
    event: {type: "assistant.delta", turn_id: "turn-1", text: "Partial answer", item_id: "msg-1"},
  });
  await flush();
  const transcriptCount = elements.get("transcript").children.length;
  assert.equal(elements.get("stop").hidden, true);
  assert.equal(elements.get("send").disabled, false);

  port.emit({
    v: 1,
    type: "state",
    as_of_seq: 3,
    operation: {
      kind: "turn",
      turn_id: "stale-turn",
      request_id: "stale-request",
      workspace: "/tmp/page",
      mode: "page",
    },
  });
  await flush();
  assert.equal(elements.get("stop").hidden, true, "stale state must not show Stop");
  assert.equal(elements.get("send").disabled, false, "stale state must not disable Send");
  assert.equal(elements.get("status").textContent, "Connected");

  port.emit({
    v: 1,
    type: "state",
    as_of_seq: 4,
    operation: {
      kind: "turn",
      turn_id: "turn-1",
      request_id: "request-1",
      workspace: "/tmp/page",
      mode: "page",
      session_id: "session-1",
    },
  });
  await flush();
  assert.equal(elements.get("stop").hidden, false);
  assert.equal(elements.get("stop").disabled, false);
  assert.equal(elements.get("send").disabled, true);
  assert.match(elements.get("send-note").textContent, /running/i);
  assert.match(elements.get("status").textContent, /Reconnecting to active turn/);
  assert.equal(elements.get("transcript").children.length, transcriptCount);

  port.emit({
    v: 1,
    type: "event",
    seq: 5,
    event: {type: "assistant.delta", turn_id: "turn-1", text: " more", item_id: "msg-1"},
  });
  await flush();
  assert.equal(elements.get("status").textContent, "Streaming");
  assert.equal(elements.get("transcript").children.length, transcriptCount);

  port.emit({v: 1, type: "state", as_of_seq: 5, operation: {kind: "idle"}});
  await flush();
  assert.equal(elements.get("stop").hidden, true);
  assert.equal(elements.get("send").disabled, false);
  assert.equal(elements.get("status").textContent, "Connected");
});

test("state replay restores the history banner without clearing messages", async () => {
  const {elements, document} = installDom();
  const {port} = installChrome([], {session: {[VIEW_START_KEY]: 2}});
  const panelURL = new URL("../extension/panel.js?case=006-state-replay", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 4; i += 1) await flush();

  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 3});
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({
    v: 1,
    type: "event",
    seq: 3,
    event: {type: "session.message", session_id: "abcd-1234", role: "user", text: "Existing message"},
  });
  await flush();
  const transcriptCount = elements.get("transcript").children.length;
  assert.ok(transcriptCount > 0);
  assert.equal(elements.get("history-banner").hidden, true);

  const command = "cd '/tmp/project' && cake --resume 'abcd-1234'";
  port.emit({
    v: 1,
    type: "state",
    as_of_seq: 2,
    operation: {
      kind: "replay",
      request_id: "replay-stale",
      session_id: "stale-session",
      workspace: "/tmp/project",
      mode: "project",
      resume_command: "stale command",
    },
  });
  await flush();
  assert.equal(elements.get("history-banner").hidden, true, "stale replay state is ignored");
  assert.equal(elements.get("status").textContent, "Connected");

  port.emit({
    v: 1,
    type: "state",
    as_of_seq: 3,
    operation: {
      kind: "replay",
      request_id: "replay-1",
      session_id: "abcd-1234",
      workspace: "/tmp/project",
      mode: "project",
      resume_command: command,
    },
  });
  await flush();
  assert.equal(elements.get("history-banner").hidden, false);
  assert.equal(elements.get("history-session").textContent, "abcd");
  assert.equal(elements.get("history-copy").disabled, false);
  assert.equal(elements.get("history-copy").dataset.resumeCommand, command);
  assert.match(elements.get("status").textContent, /Reconnecting to active replay/);
  assert.equal(elements.get("stop").hidden, true);
  assert.equal(elements.get("send").disabled, true);
  assert.equal(document.body.classList.contains("view-history"), true);
  assert.equal(elements.get("transcript").children.length, transcriptCount, "state replay must not clear messages");

  port.emit({v: 1, type: "state", as_of_seq: 3, operation: {kind: "idle"}});
  await flush();
  assert.equal(elements.get("history-banner").hidden, false);
  assert.equal(elements.get("history-session").textContent, "abcd");
  assert.equal(elements.get("history-copy").dataset.resumeCommand, command);
  assert.equal(document.body.classList.contains("view-history"), true);
  assert.equal(elements.get("transcript").children.length, transcriptCount);
  assert.equal(elements.get("status").textContent, "Connected");

  port.emit({
    v: 1,
    type: "event",
    seq: 4,
    event: {type: "session.replay.completed", session_id: "abcd-1234", resume_command: command},
  });
  await flush();
  assert.equal(elements.get("history-banner").hidden, false);
  assert.equal(elements.get("history-copy").dataset.resumeCommand, command);
  assert.equal(elements.get("transcript").children.length, transcriptCount);
});

test("multi-page preview marks a refreshed source stale when its tab moved", async () => {
  const {elements} = installDom();
  const {port, tabs} = installChrome([
    {id: 3, windowId: 1, index: 2, title: "Second", url: "https://second.example/article"},
  ]);
  const panelURL = new URL("../extension/panel.js?case=029c-stale", import.meta.url).href;
  await import(panelURL);
  for (let i = 0; i < 3; i += 1) await flush();
  port.emit({v: 1, type: "hello", protocol_version: 1, capabilities: ["pages"], latest_seq: 0});
  for (let i = 0; i < 3; i += 1) await flush();

  elements.get("attach-pages").click();
  for (let i = 0; i < 4; i += 1) await flush();
  const second = findByTabId(elements.get("tabs-list"), 3);
  second.checked = true;
  elements.get("tabs-list").emit("change", {target: second});
  elements.get("tabs-read").click();
  for (let i = 0; i < 8; i += 1) await flush();
  assert.equal(elements.get("captured-list").children.length, 2);

  const changed = tabs.find((tab) => tab.id === 3);
  changed.url = "https://second.example/elsewhere";
  findByAction(elements.get("captured-list"), "refresh", 1).click();
  await flush();
  assert.equal(elements.get("captured-list").children[1].dataset.stale, "true");
  assert.match(elements.get("captured-list").children[1].children[3].textContent, /navigated away/);

  changed.url = "https://second.example/article";
  findByAction(elements.get("captured-list"), "refresh", 1).click();
  await flush();
  assert.equal(elements.get("captured-list").children[1].dataset.stale, "false");
  findByAction(elements.get("captured-list"), "remove", 1).click();
  await flush();
  assert.equal(elements.get("captured-list").children.length, 1);
});

test("failed post keeps the composer and retries the same bubble with a new request id", async () => {
  const h = panelHarness("012-failed-post");
  await connectPanel(h);
  const nativePost = h.port.postMessage.bind(h.port);
  let failedAttempt = null;
  h.port.postMessage = (message) => {
    if (message.type === "prompt") {
      failedAttempt = message;
      throw new Error("port closed");
    }
    nativePost(message);
  };
  const text = "Will this send?";
  assert.equal(await sendQuestion(h, text), undefined);
  assert.ok(failedAttempt);
  assert.equal(h.elements.get("prompt").value, text);
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble);
  assert.equal(bubble.dataset.state, "failed");
  assert.match(bubble.children[2].textContent, /Could not send/);
  assert.equal(bubble.children[3].hidden, false);
  assert.equal(findByAction(bubble, "retry").disabled, false);
  assert.equal(findByAction(bubble, "edit").disabled, false);
  assert.equal(h.elements.get("stop").hidden, true);
  assert.equal(h.elements.get("turn-timer").hidden, true);

  h.port.postMessage = nativePost;
  findByAction(bubble, "retry").click();
  await flush();
  const prompts = h.port.sent.filter((message) => message.type === "prompt");
  assert.equal(prompts.length, 1);
  assert.notEqual(prompts[0].request_id, failedAttempt.request_id);
  assert.equal(prompts[0].prompt, text);
  assert.equal(submissionNodes(h.elements, text).length, 1);
  assert.equal(submissionNodes(h.elements, text)[0], bubble);
  assert.equal(bubble.dataset.state, "pending");
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("stop").hidden, true);
  assert.equal(h.elements.get("turn-timer").hidden, true);
  assert.equal(h.elements.get("send").disabled, true);
  assert.match(h.elements.get("send-note").textContent, /Waiting for Cake to accept/);

  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: prompts[0].request_id,
      workspace: "",
      mode: "page",
      prompt: text,
    },
  });
  await flush();
  assert.equal(h.elements.get("prompt").value, "");
  assert.equal(bubble.className, "message user");
  assert.equal(bubble.dataset.state, undefined);
  assert.equal(bubble.children.length, 2);
  assert.equal(h.elements.get("stop").hidden, false);
  assert.equal(h.elements.get("turn-timer").hidden, false);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false},
  });
  await flush();
});

test("host rejection marks only the matching pending question", async () => {
  const h = panelHarness("012-rejected");
  await connectPanel(h);
  const text = "Rejected question";
  const sent = await sendQuestion(h, text);
  assert.ok(sent);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-other",
      request_id: "other-connection",
      workspace: "",
      mode: "page",
      prompt: "Other connection question",
    },
  });
  await flush();
  assert.equal(h.elements.get("stop").hidden, false);
  assert.equal(h.elements.get("stop").disabled, false);
  assert.equal(h.elements.get("turn-timer").hidden, false);

  h.port.emit({
    v: 1,
    type: "error",
    request_id: sent.request_id,
    code: "busy",
    message: "a turn or session replay is already running",
  });
  await flush();
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble);
  assert.equal(bubble.dataset.state, "rejected");
  assert.match(bubble.children[2].textContent, /Rejected: a turn or session replay/);
  assert.equal(findByAction(bubble, "retry").disabled, true);
  assert.match(findByAction(bubble, "retry").title, /Cake is running/);
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("stop").hidden, false, "another connection's Stop stays visible");
  assert.equal(h.elements.get("stop").disabled, false);
  assert.equal(h.elements.get("turn-timer").hidden, false);
  assert.equal(h.elements.get("send").disabled, true);
  assert.match(h.elements.get("send-note").textContent, /running/);
  assert.equal(userMessageNodes(h.elements, "Other connection question").length, 1);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.completed", turn_id: "turn-other", subtype: "success", is_error: false},
  });
  await flush();
});

test("acceptance clears an unchanged composer but preserves a newer draft and rejects duplicates", async () => {
  const h = panelHarness("012-composer");
  await connectPanel(h);
  const first = await sendQuestion(h, "First question");
  assert.ok(first);
  assert.equal(h.elements.get("send").disabled, true);
  assert.match(h.elements.get("send-note").textContent, /Waiting for Cake/);
  h.elements.get("send").click();
  await flush();
  assert.equal(h.port.sent.filter((message) => message.type === "prompt").length, 1);
  assert.equal(submissionNodes(h.elements, "First question").length, 1);

  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: first.request_id,
      workspace: "",
      mode: "page",
      prompt: "First question",
    },
  });
  await flush();
  assert.equal(h.elements.get("prompt").value, "");
  assert.equal(userMessageNodes(h.elements, "First question").length, 1);
  assert.equal(submissionNodes(h.elements, "First question").length, 0);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false},
  });
  await flush();

  const second = await sendQuestion(h, "Second question");
  assert.ok(second);
  const prompt = h.elements.get("prompt");
  prompt.value = "Newer draft";
  prompt.emit("input");
  h.port.emit({
    v: 1,
    type: "event",
    seq: 3,
    event: {
      type: "turn.accepted",
      turn_id: "turn-2",
      request_id: second.request_id,
      workspace: "",
      mode: "page",
      prompt: "Second question",
    },
  });
  await flush();
  assert.equal(h.elements.get("prompt").value, "Newer draft");
  assert.equal(userMessageNodes(h.elements, "Second question").length, 1);
  assert.equal(submissionNodes(h.elements, "Second question").length, 0);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 4,
    event: {type: "turn.completed", turn_id: "turn-2", subtype: "success", is_error: false},
  });
  await flush();
});

test("disconnect marks pending unconfirmed and replay acceptance promotes it once", async () => {
  const h = panelHarness("012-reconnect-accepted");
  await connectPanel(h);
  const text = "Did Cake get this?";
  const sent = await sendQuestion(h, text);
  assert.ok(sent);
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble);

  h.port.emitDisconnect("host stopped");
  await flush();
  assert.equal(bubble.dataset.state, "unconfirmed");
  assert.match(bubble.children[2].textContent, /Disconnected before Cake accepted/);
  assert.equal(findByAction(bubble, "retry").disabled, true);
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("stop").hidden, true);
  assert.equal(h.elements.get("turn-timer").hidden, true);

  h.elements.get("menu-reconnect").click();
  await flush();
  h.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 1,
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: sent.request_id,
      workspace: "",
      mode: "page",
      prompt: text,
    },
  });
  await flush();
  assert.equal(h.port.sent.filter((message) => message.type === "prompt").length, 1);
  assert.equal(userMessageNodes(h.elements, text).length, 1);
  assert.equal(submissionNodes(h.elements, text).length, 0);
  assert.equal(bubble.className, "message user");
  assert.equal(bubble.children.length, 2);
  assert.equal(h.elements.get("prompt").value, "");
  assert.equal(h.elements.get("stop").hidden, false);
  assert.equal(h.elements.get("turn-timer").hidden, false);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false},
  });
  await flush();
});

test("reconnect without a matching acceptance allows explicit retry", async () => {
  const h = panelHarness("012-reconnect-no-event");
  await connectPanel(h);
  const text = "Maybe lost question";
  const sent = await sendQuestion(h, text);
  assert.ok(sent);
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble);
  h.port.emitDisconnect("host stopped");
  await flush();
  h.elements.get("menu-reconnect").click();
  await flush();
  h.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 2,
  });
  await flush();
  h.port.emit({v: 1, type: "state", as_of_seq: 2, operation: {kind: "idle"}});
  await flush();
  assert.equal(bubble.dataset.state, "failed");
  assert.match(bubble.children[2].textContent, /did not accept/);
  assert.equal(findByAction(bubble, "retry").disabled, false);
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("stop").hidden, true);
  assert.equal(h.elements.get("turn-timer").hidden, true);
  assert.equal(h.port.sent.filter((message) => message.type === "prompt").length, 1);

  findByAction(bubble, "retry").click();
  await flush();
  const prompts = h.port.sent.filter((message) => message.type === "prompt");
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[1].request_id, sent.request_id);
  assert.equal(prompts[1].prompt, text);
  assert.equal(submissionNodes(h.elements, text).length, 1);
  assert.equal(submissionNodes(h.elements, text)[0], bubble);
  assert.equal(bubble.dataset.state, "pending");
  h.port.emit({
    v: 1,
    type: "event",
    seq: 3,
    event: {
      type: "turn.accepted",
      turn_id: "turn-2",
      request_id: prompts[1].request_id,
      workspace: "",
      mode: "page",
      prompt: text,
    },
  });
  await flush();
  assert.equal(bubble.className, "message user");
  assert.equal(h.elements.get("prompt").value, "");
  h.port.emit({
    v: 1,
    type: "event",
    seq: 4,
    event: {type: "turn.completed", turn_id: "turn-2", subtype: "success", is_error: false},
  });
  await flush();
});

test("reset-dropped evidence stays unconfirmed until dismissed without auto-resend", async () => {
  const h = panelHarness("012-reset-evidence");
  await connectPanel(h);
  const text = "Question across reset";
  const sent = await sendQuestion(h, text);
  assert.ok(sent);
  h.port.emitDisconnect("host stopped");
  await flush();
  h.elements.get("menu-reconnect").click();
  await flush();
  h.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 5,
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "reset",
    oldest_seq: 3,
    latest_seq: 5,
    reason: "history_expired",
  });
  await flush();
  h.port.emit({v: 1, type: "state", as_of_seq: 5, operation: {kind: "idle"}});
  await flush();
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble, "unconfirmed bubble is re-rendered after reset replay");
  assert.equal(bubble.dataset.state, "unconfirmed");
  assert.match(bubble.children[2].textContent, /reset its event history/);
  assert.equal(findByAction(bubble, "retry").disabled, true);
  assert.equal(findByAction(bubble, "dismiss").hidden, false);
  assert.equal(bubble.children[3].hidden, false);
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("stop").hidden, true);
  assert.equal(h.elements.get("turn-timer").hidden, true);
  assert.equal(h.port.sent.filter((message) => message.type === "prompt").length, 1);

  findByAction(bubble, "dismiss").click();
  await flush();
  assert.equal(submissionNodes(h.elements, text).length, 0);
  assert.equal(h.port.sent.filter((message) => message.type === "prompt").length, 1);
  assert.equal(h.elements.get("send").disabled, false);
  assert.equal(h.elements.get("send-note").hidden, true);
});

test("edit restores an in-memory prompt and attachment snapshot without overwriting newer drafts", async () => {
  const h = panelHarness("012-edit-snapshot");
  await connectPanel(h);
  h.elements.get("attach").click();
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(h.elements.get("page-dialog").open, true);
  h.elements.get("page-save").click();
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(h.elements.get("attachment-chip").hidden, false);

  const text = "Question with page";
  const sent = await sendQuestion(h, text);
  assert.ok(sent?.page);
  h.port.emit({
    v: 1,
    type: "error",
    request_id: sent.request_id,
    code: "busy",
    message: "a turn or session replay is already running",
  });
  await flush();
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble);
  assert.equal(bubble.dataset.state, "rejected");
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("error").hidden, false);

  const prompt = h.elements.get("prompt");
  prompt.value = "";
  prompt.emit("input");
  h.elements.get("detach").click();
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(h.elements.get("attachment-chip").hidden, true);
  assert.equal(h.sessionState[ATTACHMENT_KEY], undefined);
  assert.equal(findByAction(bubble, "edit").disabled, false);

  findByAction(bubble, "edit").click();
  await flush();
  assert.equal(h.elements.get("prompt").value, text);
  assert.equal(h.elements.get("attachment-chip").hidden, false);
  assert.equal(h.elements.get("attachment-title").textContent, "Active");
  assert.equal(h.sessionState[ATTACHMENT_KEY], undefined, "snapshot restoration stays in memory");

  h.elements.get("detach").click();
  for (let i = 0; i < 3; i += 1) await flush();
  prompt.value = "Newer draft";
  prompt.emit("input");
  await flush();
  assert.equal(findByAction(bubble, "edit").disabled, true);
  assert.match(findByAction(bubble, "edit").title, /newer draft/);
  findByAction(bubble, "edit").click();
  await flush();
  assert.equal(h.elements.get("prompt").value, "Newer draft");
  assert.equal(bubble.children[1].textContent, text);

  findByAction(bubble, "retry").click();
  await flush();
  assert.equal(h.elements.get("error").hidden, true, "Retry must clear the prior rejection banner");
  const prompts = h.port.sent.filter((message) => message.type === "prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].prompt, text);
  assert.deepEqual(prompts[1].page, {
    url: "https://active.example/article",
    title: "Active",
    text: "Page 2 body",
    selection: "selected secret",
  });
  assert.equal(bubble.dataset.state, "pending");
  assert.equal(h.elements.get("prompt").value, "Newer draft");
  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: prompts[1].request_id,
      workspace: "",
      mode: "page",
      prompt: text,
    },
  });
  await flush();
  assert.equal(bubble.className, "message user");
  assert.equal(h.elements.get("prompt").value, "Newer draft");
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false},
  });
  await flush();
});

test("reset replay with a matching acceptance promotes the cleared bubble once", async () => {
  const h = panelHarness("012-reset-replay-accepted");
  await connectPanel(h);
  const text = "Accepted during reset replay";
  const sent = await sendQuestion(h, text);
  assert.ok(sent);
  const bubble = submissionNodes(h.elements, text)[0];
  assert.ok(bubble);
  h.port.emitDisconnect("host stopped");
  await flush();
  h.elements.get("menu-reconnect").click();
  await flush();
  h.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools"],
    latest_seq: 3,
  });
  await flush();
  h.port.emit({v: 1, type: "reset", oldest_seq: 2, latest_seq: 3, reason: "history_expired"});
  await flush();
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: sent.request_id,
      workspace: "",
      mode: "page",
      prompt: text,
    },
  });
  await flush();
  assert.equal(h.port.sent.filter((message) => message.type === "prompt").length, 1);
  assert.equal(userMessageNodes(h.elements, text).length, 1);
  assert.equal(userMessageNodes(h.elements, text)[0], bubble);
  assert.equal(submissionNodes(h.elements, text).length, 0);
  assert.equal(bubble.className, "message user");
  assert.equal(h.elements.get("prompt").value, "");
  assert.equal(h.elements.get("stop").hidden, false);
  assert.equal(h.elements.get("turn-timer").hidden, false);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 3,
    event: {type: "turn.completed", turn_id: "turn-1", subtype: "success", is_error: false},
  });
  await flush();
});

test("post-acceptance turn failures remain normal sent turns", async () => {
  const h = panelHarness("012-post-acceptance-failures");
  await connectPanel(h);
  const first = await sendQuestion(h, "First accepted");
  assert.ok(first);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-1",
      request_id: first.request_id,
      workspace: "",
      mode: "page",
      prompt: "First accepted",
    },
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {type: "turn.failed", turn_id: "turn-1", error: "Cake failed."},
  });
  await flush();
  let bubble = userMessageNodes(h.elements, "First accepted")[0];
  assert.equal(bubble.className, "message user");
  assert.equal(bubble.dataset.state, undefined);
  assert.equal(bubble.children.length, 2);
  assert.equal(findByAction(bubble, "retry"), null);
  assert.equal(h.elements.get("prompt").value, "");
  assert.equal(h.elements.get("stop").hidden, true);

  const second = await sendQuestion(h, "Second accepted");
  assert.ok(second);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 3,
    event: {
      type: "turn.accepted",
      turn_id: "turn-2",
      request_id: second.request_id,
      workspace: "",
      mode: "page",
      prompt: "Second accepted",
    },
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "event",
    seq: 4,
    event: {
      type: "turn.completed",
      turn_id: "turn-2",
      subtype: "error",
      is_error: true,
      error: "provider failed",
    },
  });
  await flush();
  bubble = userMessageNodes(h.elements, "Second accepted")[0];
  assert.equal(bubble.className, "message user");
  assert.equal(bubble.dataset.state, undefined);
  assert.equal(bubble.children.length, 2);
  assert.equal(findByAction(bubble, "retry"), null);
  assert.equal(h.elements.get("prompt").value, "");
  assert.equal(h.elements.get("stop").hidden, true);
  assert.equal(h.elements.get("turn-timer").hidden, true);
});

test("compaction events render progress, short results, and interrupted rows", async () => {
  const h = panelHarness("066-compaction");
  await connectPanel(h);
  const sent = await sendQuestion(h, "Compaction question");
  assert.ok(sent);
  const emit = async (seq, event) => {
    h.port.emit({v: 1, type: "event", seq, event});
    await flush();
  };
  await emit(1, {
    type: "turn.accepted",
    turn_id: "turn-compact",
    request_id: sent.request_id,
    workspace: "",
    mode: "page",
    prompt: "Compaction question",
  });
  await emit(2, {type: "compaction.started", turn_id: "turn-compact"});
  let entries = transcriptEntries(h.elements);
  assert.equal(entries.at(-1).kind, "compaction-progress");
  assert.equal(entries.at(-1).text, "Compacting context…");

  await emit(3, {
    type: "compaction.completed",
    turn_id: "turn-compact",
    status: "committed",
    before_tokens: 120000,
    after_tokens: 24000,
    elapsed_ms: 1600,
  });
  entries = transcriptEntries(h.elements);
  assert.equal(entries.at(-1).kind, "compaction-result");
  assert.match(entries.at(-1).text, /Context compacted: .*120,000 → 24,000 tokens \(1\.6s\)\./);

  await emit(4, {type: "compaction.started", turn_id: "turn-compact"});
  await emit(5, {
    type: "compaction.completed",
    turn_id: "turn-compact",
    status: "no_op",
    before_tokens: 90000,
    elapsed_ms: 12,
  });
  entries = transcriptEntries(h.elements);
  assert.equal(entries.at(-1).kind, "compaction-result");
  assert.equal(entries.at(-1).text, "Context compaction skipped: no change needed (12ms).");

  await emit(6, {type: "compaction.started", turn_id: "turn-compact"});
  await emit(7, {
    type: "compaction.completed",
    turn_id: "turn-compact",
    status: "no_fit",
    elapsed_ms: 70,
  });
  entries = transcriptEntries(h.elements);
  assert.equal(entries.at(-1).text, "Context compaction skipped: no room to compact (70ms).");

  await emit(8, {
    type: "turn.completed",
    turn_id: "turn-compact",
    subtype: "success",
    is_error: false,
    session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  });
  entries = transcriptEntries(h.elements);
  assert.equal(entries.filter((entry) => entry.kind === "compaction-result").length, 3);
  assert.equal(entries.some((entry) => entry.kind === "compaction-progress"), false);

  const next = await sendQuestion(h, "Second compaction");
  assert.ok(next);
  await emit(9, {
    type: "turn.accepted",
    turn_id: "turn-compact-2",
    request_id: next.request_id,
    workspace: "",
    mode: "page",
    prompt: "Second compaction",
  });
  await emit(10, {type: "compaction.started", turn_id: "turn-compact-2"});
  await emit(11, {type: "turn.failed", turn_id: "turn-compact-2", error: "Cake failed."});
  entries = transcriptEntries(h.elements);
  assert.equal(entries.some((entry) => entry.kind === "compaction-progress"), false);
  assert.ok(entries.some((entry) => entry.text === "Context compaction interrupted."));
});

test("cancelled completion is shown as stopped without a failure banner", async () => {
  const h = panelHarness("066-cancelled");
  await connectPanel(h);
  const sent = await sendQuestion(h, "Cancelled question");
  assert.ok(sent);
  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-cancel",
      request_id: sent.request_id,
      workspace: "",
      mode: "page",
      prompt: "Cancelled question",
    },
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {
      type: "turn.completed",
      turn_id: "turn-cancel",
      subtype: "cancelled",
      is_error: true,
      error: "Cake cancelled this prompt before it started.",
    },
  });
  await flush();
  assert.equal(h.elements.get("error").hidden, true);
  const entries = transcriptEntries(h.elements);
  assert.equal(entries.some((entry) => /Failed/.test(entry.text)), false);
  assert.ok(entries.some((entry) => entry.text === "Stopped."));
  assert.ok(entries.some((entry) => entry.text === "Cake cancelled this prompt before it started."));
});

test("new session and workspace changes post new_session and ignore old-host errors", async () => {
  const h = panelHarness("066-new-session");
  await connectPanel(h);
  const hello = h.port.sent.find((message) => message.type === "hello");
  assert.ok(hello?.conversation_id);
  const newSessionMessages = () => h.port.sent.filter((message) => message.type === "new_session");

  h.elements.get("new-session").click();
  await flush();
  let posted = newSessionMessages();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].conversation_id, hello.conversation_id);
  assert.match(posted[0].request_id, /^[0-9a-f-]{36}$/);

  h.port.emit({
    v: 1,
    type: "error",
    request_id: posted[0].request_id,
    code: "invalid_message",
    message: "The host rejected the request as invalid.",
  });
  await flush();
  assert.equal(h.elements.get("error").hidden, true);

  h.port.emit({
    v: 1,
    type: "workspaces",
    workspaces: [{path: "/tmp/project", name: "Project"}],
  });
  await flush();
  h.elements.get("workspace").value = "/tmp/project";
  h.elements.get("workspace").emit("change");
  await flush();
  posted = newSessionMessages();
  assert.equal(posted.length, 2);
  assert.equal(posted[1].conversation_id, hello.conversation_id);

  h.elements.get("workspace").value = "";
  h.elements.get("workspace").emit("change");
  await flush();
  posted = newSessionMessages();
  assert.equal(posted.length, 3);
  assert.equal(posted[2].conversation_id, hello.conversation_id);
});

test("idle owner state restores the live session for the matching mode", async () => {
  const h = panelHarness("066-idle-owner");
  await connectPanel(h);
  const hello = h.port.sent.find((message) => message.type === "hello");
  const conversationId = hello?.conversation_id;
  assert.ok(conversationId);

  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 0,
    operation: {
      kind: "idle",
      conversation_id: conversationId,
      workspace: "/tmp/page-workspace",
      mode: "page",
      session_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    },
  });
  await flush();
  let sent = await sendQuestion(h, "Follow the owner");
  assert.equal(sent.session_id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  h.port.emit({
    v: 1,
    type: "event",
    seq: 1,
    event: {
      type: "turn.accepted",
      turn_id: "turn-idle",
      request_id: sent.request_id,
      workspace: "",
      mode: "page",
      prompt: "Follow the owner",
    },
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "event",
    seq: 2,
    event: {
      type: "turn.completed",
      turn_id: "turn-idle",
      subtype: "success",
      is_error: false,
      session_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    },
  });
  await flush();

  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 2,
    operation: {kind: "idle", conversation_id: conversationId},
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 2,
    operation: {
      kind: "idle",
      conversation_id: conversationId,
      workspace: "/tmp/project",
      mode: "project",
      session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    },
  });
  await flush();
  sent = await sendQuestion(h, "Still the page owner");
  assert.equal(sent.session_id, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
});

function mcpNotices(elements) {
  return (elements.get("mcp-list").children || [])
    .filter((node) => node.className === "mcp-notice");
}

function mcpNotice(elements, server) {
  return mcpNotices(elements).find((node) => node.dataset.server === server) || null;
}

function mcpPart(notice, className) {
  return (notice?.children || []).find((node) => node.className === className) || null;
}

function mcpText(node) {
  if (!node) {
    return "";
  }
  if (node.textContent) {
    return String(node.textContent);
  }
  return (node.children || []).map(mcpText).filter(Boolean).join("\n");
}

async function selectProjectWorkspace(h, workspace = "/tmp/project") {
  h.port.emit({v: 1, type: "workspaces", workspaces: [{path: workspace, name: "Project"}]});
  await flush();
  h.elements.get("workspace").value = workspace;
  h.elements.get("workspace").emit("change");
  await flush();
  return workspace;
}

test("project MCP warnings restore, coalesce, and reconnect only on explicit click", async () => {
  const h = panelHarness("066-mcp-restore-reconnect");
  await connectPanel(h);
  const conversationId = h.port.sent.find((message) => message.type === "hello")?.conversation_id;
  assert.ok(conversationId);
  await selectProjectWorkspace(h);
  assert.equal(h.elements.get("mcp-status").hidden, true);

  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 0,
    operation: {kind: "idle"},
    mcp: {
      owner: "mcp-owner-1",
      reconnect: true,
      revision: 2,
      pending: "",
      servers: [
        {server: "xapi", state: "unavailable", reason: "initialize_timeout", hint: "Run xurl auth login", ignored: "field"},
        {server: "xapi", state: "unavailable", reason: "initialize_timeout", hint: "Run xurl auth login"},
        {server: "ok", state: "ready"},
      ],
    },
  });
  await flush();
  assert.equal(h.elements.get("mcp-status").hidden, false);
  let notices = mcpNotices(h.elements);
  assert.equal(notices.length, 1);
  let notice = notices[0];
  assert.equal(notice.dataset.server, "xapi");
  assert.match(mcpText(notice), /MCP server "xapi" unavailable\./);
  assert.match(mcpText(notice), /Reason: initialize_timeout\./);
  assert.match(mcpText(notice), /Hint: Run xurl auth login/);
  assert.equal(h.port.sent.filter((message) => message.type === "mcp_reconnect").length, 0);
  let button = findByAction(notice, "mcp-reconnect");
  assert.ok(button);
  assert.equal(button.disabled, false);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-owner-1",
      reconnect: true,
      revision: 2,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout", hint: "Run xurl auth login"}],
    },
  });
  h.port.emit({v: 1, type: "mcp_future_frame", mcp: {owner: "ignored"}});
  await flush();
  assert.equal(mcpNotices(h.elements).length, 1);
  assert.equal(h.elements.get("error").hidden, true);

  button = findByAction(mcpNotice(h.elements, "xapi"), "mcp-reconnect");
  button.click();
  await flush();
  let posted = h.port.sent.filter((message) => message.type === "mcp_reconnect");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].conversation_id, conversationId);
  assert.equal(posted[0].owner, "mcp-owner-1");
  assert.equal(posted[0].server, "xapi");
  assert.ok(posted[0].request_id);
  notice = mcpNotice(h.elements, "xapi");
  button = findByAction(notice, "mcp-reconnect");
  assert.equal(button.disabled, true);
  assert.match(mcpText(notice), /Reconnecting with the current Cake session settings/);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-owner-1",
      reconnect: true,
      revision: 3,
      pending: "xapi",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout", hint: "Run xurl auth login"}],
    },
  });
  await flush();
  assert.equal(findByAction(mcpNotice(h.elements, "xapi"), "mcp-reconnect").disabled, true);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-owner-1",
      reconnect: true,
      revision: 4,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout", hint: "Run xurl auth login"}],
    },
  });
  h.port.emit({
    v: 1,
    type: "mcp_reconnect_result",
    conversation_id: conversationId,
    mcp_reconnect_result: {
      request_id: posted[0].request_id,
      owner: "mcp-owner-1",
      server: "xapi",
      state: "unavailable",
      reason: "initialize_timeout",
      hint: "Run xurl auth login",
      revision: 4,
    },
  });
  await flush();
  notice = mcpNotice(h.elements, "xapi");
  assert.ok(notice, "unchanged failure must stay visible");
  assert.match(mcpPart(notice, "mcp-notice-note").textContent, /Reconnect failed\. The server is still unavailable\./);
  button = findByAction(notice, "mcp-reconnect");
  assert.equal(button.disabled, false);
  assert.equal(h.port.sent.filter((message) => message.type === "mcp_reconnect").length, 1);

  button.click();
  await flush();
  posted = h.port.sent.filter((message) => message.type === "mcp_reconnect");
  assert.equal(posted.length, 2);
  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {owner: "mcp-owner-1", reconnect: true, revision: 5, pending: "", servers: []},
  });
  h.port.emit({
    v: 1,
    type: "mcp_reconnect_result",
    conversation_id: conversationId,
    mcp_reconnect_result: {
      request_id: posted[1].request_id,
      owner: "mcp-owner-1",
      server: "xapi",
      state: "ready",
      revision: 5,
    },
  });
  await flush();
  assert.equal(mcpNotices(h.elements).length, 0);
  assert.equal(h.elements.get("mcp-status").hidden, true);
});

test("project MCP older owners, stale frames, and rejection stay safe", async () => {
  const h = panelHarness("066-mcp-older-stale");
  await connectPanel(h);
  const conversationId = h.port.sent.find((message) => message.type === "hello")?.conversation_id;
  assert.ok(conversationId);
  await selectProjectWorkspace(h);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-old",
      reconnect: false,
      revision: 1,
      pending: "",
      servers: [
        {server: "bad server", state: "unavailable", reason: "initialize_timeout"},
        {server: "xapi", state: "unavailable", reason: "raw stderr TOPSECRET", hint: "é".repeat(220)},
        {server: "lazy", state: "deferred"},
      ],
    },
  });
  await flush();
  let notices = mcpNotices(h.elements);
  assert.equal(notices.length, 1);
  let notice = notices[0];
  assert.equal(notice.dataset.server, "xapi");
  assert.equal(mcpPart(notice, "mcp-notice-reason"), null);
  const hint = mcpPart(notice, "mcp-notice-hint")?.textContent || "";
  assert.ok(hint.startsWith("Hint: "));
  assert.equal([...hint.slice("Hint: ".length)].length, 200);
  assert.equal(hint.includes("TOPSECRET"), false);
  assert.equal(findByAction(notice, "mcp-reconnect"), null);
  assert.match(mcpPart(notice, "mcp-notice-note").textContent, /Live reconnect is not available/);
  assert.match(mcpPart(notice, "mcp-notice-note").textContent, /Repair the server externally/);
  assert.match(mcpPart(notice, "mcp-notice-note").textContent, /start a new session or restart the Cake session/);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: "another-window",
    mcp: {owner: "mcp-old", reconnect: false, revision: 9, pending: "", servers: []},
  });
  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {owner: "mcp-old", reconnect: false, revision: 0, pending: "", servers: []},
  });
  h.port.emit({
    v: 1,
    type: "mcp_reconnect_result",
    conversation_id: conversationId,
    mcp_reconnect_result: {
      request_id: "stale-owner",
      owner: "mcp-other",
      server: "xapi",
      state: "ready",
      revision: 2,
    },
  });
  h.port.emit({
    v: 1,
    type: "mcp_reconnect_result",
    conversation_id: "another-window",
    mcp_reconnect_result: {
      request_id: "wrong-window",
      owner: "mcp-old",
      server: "xapi",
      state: "ready",
      revision: 1,
    },
  });
  await flush();
  assert.ok(mcpNotice(h.elements, "xapi"), "stale or mismatched frames must not clear the warning");

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-new",
      reconnect: true,
      revision: 2,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout"}],
    },
  });
  await flush();
  notice = mcpNotice(h.elements, "xapi");
  const button = findByAction(notice, "mcp-reconnect");
  assert.equal(button.disabled, false);
  button.click();
  await flush();
  const rejected = h.port.sent.filter((message) => message.type === "mcp_reconnect").at(-1);
  assert.ok(rejected);
  h.port.emit({
    v: 1,
    type: "error",
    request_id: rejected.request_id,
    code: "mcp_reconnect_rejected",
    message: "This Cake session owner rejected the MCP reconnect request.",
  });
  await flush();
  notice = mcpNotice(h.elements, "xapi");
  assert.ok(notice, "a rejected reconnect keeps the warning visible");
  assert.equal(findByAction(notice, "mcp-reconnect").disabled, false);
  assert.equal(
    mcpPart(notice, "mcp-notice-note").textContent,
    "Reconnect rejected: Cake rejected the MCP reconnect request. Repair the server externally, then start a new session.",
  );
  assert.equal(h.elements.get("error").hidden, false);
  assert.equal(
    h.elements.get("error-text").textContent,
    "Cake rejected the MCP reconnect request. Repair the server externally, then start a new session.",
  );
  assert.equal(h.port.sent.filter((message) => message.type === "mcp_reconnect").length, 1);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {owner: "", reconnect: false, revision: 3, pending: "", servers: []},
  });
  await flush();
  assert.equal(mcpNotices(h.elements).length, 0);
  assert.equal(h.elements.get("mcp-status").hidden, true);

  h.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools", "project-links"],
    latest_seq: 0,
  });
  await flush();
  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 0,
    operation: {kind: "idle"},
    mcp: {
      owner: "mcp-restart",
      reconnect: true,
      revision: 1,
      pending: "",
      servers: [{server: "y", state: "unavailable", reason: "spawn_failed"}],
    },
  });
  await flush();
  notice = mcpNotice(h.elements, "y");
  assert.ok(notice, "a restarted host with lower revisions restores its state");
  assert.equal(findByAction(notice, "mcp-reconnect").disabled, false);
});

test("page mode hides MCP warnings and disconnect clears pending controls", async () => {
  const h = panelHarness("066-mcp-page-disconnect");
  await connectPanel(h);
  const conversationId = h.port.sent.find((message) => message.type === "hello")?.conversation_id;
  assert.ok(conversationId);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-owner-1",
      reconnect: true,
      revision: 1,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout"}],
    },
  });
  await flush();
  assert.equal(h.elements.get("mcp-status").hidden, true);
  assert.equal(mcpNotices(h.elements).length, 0);

  await selectProjectWorkspace(h);
  assert.equal(h.elements.get("mcp-status").hidden, false);
  let notice = mcpNotice(h.elements, "xapi");
  assert.ok(notice);
  findByAction(notice, "mcp-reconnect").click();
  await flush();
  notice = mcpNotice(h.elements, "xapi");
  assert.equal(findByAction(notice, "mcp-reconnect").disabled, true);
  assert.equal(h.port.sent.filter((message) => message.type === "mcp_reconnect").length, 1);

  h.port.emitDisconnect("host stopped");
  await flush();
  notice = mcpNotice(h.elements, "xapi");
  assert.ok(notice, "offline warnings stay visible without an active control");
  const offlineButton = findByAction(notice, "mcp-reconnect");
  assert.ok(offlineButton);
  assert.equal(offlineButton.disabled, true);
  assert.equal(mcpPart(notice, "mcp-notice-note").textContent.includes("Reconnecting"), false);

  h.elements.get("menu-reconnect").click();
  await flush();
  h.port.emit({
    v: 1,
    type: "hello",
    protocol_version: 1,
    capabilities: ["pages", "project-tools", "project-links"],
    latest_seq: 0,
  });
  await flush();
  assert.equal(h.elements.get("mcp-status").hidden, true);
  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 0,
    operation: {kind: "idle"},
    mcp: {
      owner: "mcp-owner-2",
      reconnect: true,
      revision: 1,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout"}],
    },
  });
  await flush();
  notice = mcpNotice(h.elements, "xapi");
  assert.ok(notice);
  assert.equal(findByAction(notice, "mcp-reconnect").disabled, false);
  assert.equal(h.port.sent.filter((message) => message.type === "mcp_reconnect").length, 1);
});

test("MCP owner exit clears pending controls and ignores stale reconnect frames", async () => {
  const h = panelHarness("068-mcp-owner-exit-clear");
  await connectPanel(h);
  const conversationId = h.port.sent.find((message) => message.type === "hello")?.conversation_id;
  assert.ok(conversationId);
  await selectProjectWorkspace(h);
  h.port.emit({
    v: 1,
    type: "state",
    as_of_seq: 0,
    operation: {kind: "idle"},
    mcp: {
      owner: "mcp-old",
      reconnect: true,
      revision: 4,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout"}],
    },
  });
  await flush();
  findByAction(mcpNotice(h.elements, "xapi"), "mcp-reconnect").click();
  await flush();
  const sent = h.port.sent.filter((message) => message.type === "mcp_reconnect").at(-1);
  assert.ok(sent);
  assert.equal(findByAction(mcpNotice(h.elements, "xapi"), "mcp-reconnect").disabled, true);

  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {owner: "", reconnect: false, revision: 5, pending: "", servers: []},
  });
  await flush();
  assert.equal(mcpNotices(h.elements).length, 0);
  assert.equal(h.elements.get("mcp-status").hidden, true);

  h.port.emit({
    v: 1,
    type: "mcp_reconnect_result",
    conversation_id: conversationId,
    mcp_reconnect_result: {
      request_id: sent.request_id,
      owner: "mcp-old",
      server: "xapi",
      state: "ready",
      revision: 5,
    },
  });
  h.port.emit({
    v: 1,
    type: "mcp_status",
    conversation_id: conversationId,
    mcp: {
      owner: "mcp-old",
      reconnect: true,
      revision: 4,
      pending: "",
      servers: [{server: "xapi", state: "unavailable", reason: "initialize_timeout"}],
    },
  });
  await flush();
  assert.equal(mcpNotices(h.elements).length, 0);
  assert.equal(h.elements.get("mcp-status").hidden, true);
});
