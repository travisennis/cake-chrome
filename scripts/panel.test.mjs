import assert from "node:assert/strict";
import test from "node:test";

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
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() {},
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

function installChrome() {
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
  };
  const tabs = [
    {id: 2, windowId: 1, index: 1, title: "Active", url: "https://active.example/article", active: true},
  ];
  globalThis.chrome = {
    runtime: {
      connectNative() { return port; },
      getURL(path) { return `chrome-extension://test/${path}`; },
      lastError: undefined,
    },
    storage: {
      local: {
        async get(key) {
          if (key === "workspace") return {workspace: ""};
          return {};
        },
        async set() {},
        async remove() {},
      },
      session: {async get() { return {}; }, async remove() {}},
      onChanged: {addListener() {}},
    },
    tabs: {
      async query(query) {
        if (query?.active) return tabs.filter((tab) => tab.active && tab.windowId === 1);
        return tabs;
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
        const tab = tabs.find((candidate) => candidate.id === target.tabId);
        const text = `Page ${tab.id} body`;
        return [{result: {
          url: tab.url,
          title: tab.title,
          text,
          selection: "selected secret",
          textLength: text.length,
          textBytes: text.length,
          textTruncated: false,
          selectionLength: 15,
          selectionBytes: 15,
          selectionTruncated: false,
        }}];
      },
    },
  };
  return {port};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("page attachment edits are authoritative in save and send", async () => {
  const {elements} = installDom();
  const {port} = installChrome();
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

  elements.get("prompt").value = "Use the selection.";
  elements.get("send").click();
  await flush();
  const secondPrompt = port.sent.findLast((message) => message.type === "prompt");
  assert.ok(secondPrompt?.page, "selection-only page prompt sent");
  assert.deepEqual(secondPrompt.page, {url: "", title: "", text: "", selection: "kept selection"});
});
