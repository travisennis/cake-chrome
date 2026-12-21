import assert from "node:assert/strict";
import {afterEach, test} from "node:test";

import {createNativeClient, HOST, PROTOCOL_VERSION} from "../extension/native-client.js";

const originalChrome = globalThis.chrome;

afterEach(() => {
  if (originalChrome === undefined) {
    delete globalThis.chrome;
  } else {
    globalThis.chrome = originalChrome;
  }
});

test("sends hello and reassembles chunked messages", () => {
  const port = fakePort();
  globalThis.chrome = {runtime: {connectNative: (name) => {
    assert.equal(name, HOST);
    return port;
  }}};
  const messages = [];
  const client = createNativeClient({onMessage: (message) => messages.push(message)});

  client.connect(42);
  assert.deepEqual(port.sent, [{v: PROTOCOL_VERSION, type: "hello", last_seq: 42}]);

  const payload = JSON.stringify({v: PROTOCOL_VERSION, type: "event", seq: 7, event: {text: "héllo"}});
  const bytes = Buffer.from(payload, "utf8");
  const split = Math.floor(bytes.length / 2);
  port.emit({
    type: "chunk",
    chunk_id: "chunk-1",
    index: 0,
    count: 2,
    data: bytes.subarray(0, split).toString("base64"),
  });
  assert.equal(messages.length, 0);
  port.emit({
    type: "chunk",
    chunk_id: "chunk-1",
    index: 1,
    count: 2,
    data: bytes.subarray(split).toString("base64"),
  });
  assert.deepEqual(messages, [JSON.parse(payload)]);

  port.emit({v: PROTOCOL_VERSION, type: "hello", latest_seq: 7});
  assert.equal(messages.length, 2);
});

test("includes conversation_id in hello when provided", () => {
  const port = fakePort();
  globalThis.chrome = {runtime: {connectNative: () => port}};
  const client = createNativeClient({});

  client.connect(7, "conv-window-1");
  assert.deepEqual(port.sent, [
    {v: PROTOCOL_VERSION, type: "hello", last_seq: 7, conversation_id: "conv-window-1"},
  ]);
});

test("reports host disconnects and refuses sends afterward", () => {
  const port = fakePort();
  globalThis.chrome = {runtime: {connectNative: () => port}};
  const disconnects = [];
  const errors = [];
  const client = createNativeClient({
    onDisconnect: (error) => disconnects.push(error),
    onError: (error) => errors.push(error),
  });

  client.connect();
  port.emitDisconnect("host exited");
  assert.deepEqual(disconnects, ["host exited"]);
  assert.equal(client.post({type: "workspaces"}), false);
  assert.match(errors.at(-1), /not connected/);
});

test("detaches when the hello cannot be sent", () => {
  const port = fakePort();
  port.postMessage = () => {
    throw new Error("port gone");
  };
  globalThis.chrome = {runtime: {connectNative: () => port}};
  const errors = [];
  const client = createNativeClient({onError: (error) => errors.push(error)});

  assert.equal(client.connect(3), false);
  assert.equal(port.disconnected, true);
  assert.equal(port.messageListeners.size, 0);
  assert.equal(port.disconnectListeners.size, 0);
  assert.match(errors[0], /Could not send to the local host/);
});

test("disconnect removes listeners without reporting a host failure", () => {
  const port = fakePort();
  globalThis.chrome = {runtime: {connectNative: () => port}};
  const disconnects = [];
  const client = createNativeClient({onDisconnect: (error) => disconnects.push(error)});

  client.connect();
  client.disconnect();
  assert.equal(port.disconnected, true);
  assert.equal(port.messageListeners.size, 0);
  assert.equal(port.disconnectListeners.size, 0);
  assert.deepEqual(disconnects, []);
});

function fakePort() {
  const messageListeners = new Set();
  const disconnectListeners = new Set();
  return {
    sent: [],
    disconnected: false,
    messageListeners,
    disconnectListeners,
    onMessage: {
      addListener(listener) {
        messageListeners.add(listener);
      },
      removeListener(listener) {
        messageListeners.delete(listener);
      },
    },
    onDisconnect: {
      addListener(listener) {
        disconnectListeners.add(listener);
      },
      removeListener(listener) {
        disconnectListeners.delete(listener);
      },
    },
    postMessage(message) {
      this.sent.push(message);
    },
    disconnect() {
      this.disconnected = true;
    },
    emit(message) {
      for (const listener of messageListeners) {
        listener(message);
      }
    },
    emitDisconnect(error) {
      globalThis.chrome.runtime.lastError = error ? {message: error} : undefined;
      for (const listener of disconnectListeners) {
        listener();
      }
    },
  };
}
