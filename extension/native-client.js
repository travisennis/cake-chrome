export const HOST = "com.travisennis.cake_chrome";
export const PROTOCOL_VERSION = 1;

// Own one native-messaging port, send the protocol hello, and reassemble
// chunked host messages. Page-specific state and rendering stay in the caller.
export function createNativeClient({onMessage, onDisconnect, onError} = {}) {
  let port = null;
  let messageListener = null;
  let disconnectListener = null;
  let chunkBuffers = new Map();

  function connect(lastSeq = 0, conversationId = "") {
    detach();
    chunkBuffers.clear();
    const next = chrome.runtime.connectNative(HOST);
    port = next;
    messageListener = (message) => {
      if (!message || typeof message !== "object") {
        return;
      }
      if (message.type === "chunk") {
        handleChunk(message);
        return;
      }
      onMessage?.(message);
    };
    disconnectListener = () => {
      const error = chrome.runtime.lastError?.message || "";
      port = null;
      messageListener = null;
      disconnectListener = null;
      chunkBuffers.clear();
      onDisconnect?.(error);
    };
    next.onMessage.addListener(messageListener);
    next.onDisconnect.addListener(disconnectListener);
    const hello = {
      v: PROTOCOL_VERSION,
      type: "hello",
      last_seq: Math.max(0, Number(lastSeq) || 0),
    };
    if (conversationId) {
      hello.conversation_id = String(conversationId);
    }
    const sent = post(hello);
    if (!sent) {
      detach();
      chunkBuffers.clear();
    }
    return sent;
  }

  function disconnect() {
    detach();
    chunkBuffers.clear();
  }

  function detach() {
    const current = port;
    port = null;
    if (!current) {
      return;
    }
    try {
      if (messageListener) {
        current.onMessage.removeListener(messageListener);
      }
      if (disconnectListener) {
        current.onDisconnect.removeListener(disconnectListener);
      }
      current.disconnect();
    } catch {
      // The port may already be gone.
    }
    messageListener = null;
    disconnectListener = null;
  }

  function post(message) {
    if (!port) {
      onError?.("The local host is not connected.");
      return false;
    }
    try {
      port.postMessage(message);
      return true;
    } catch (error) {
      onError?.(`Could not send to the local host: ${error.message || error}`);
      return false;
    }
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
      onMessage?.(JSON.parse(new TextDecoder().decode(combined)));
    } catch (error) {
      onError?.(`Could not read a chunked host message: ${error.message || error}`);
    }
  }

  function isConnected() {
    return port !== null;
  }

  return {connect, disconnect, post, isConnected};
}

function base64Bytes(value) {
  const raw = atob(value);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    bytes[index] = raw.charCodeAt(index);
  }
  return bytes;
}
