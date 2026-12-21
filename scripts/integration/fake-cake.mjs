#!/usr/bin/env node
// Deterministic fake Cake used by scripts/integration-chrome.mjs. It records
// each invocation (argv, cwd, stdin, env) and emits fixture stream-json records
// without calling any provider or model.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {dirname} from "node:path";

const recordPath = process.env.FAKE_CAKE_RECORD || "";
const configPath = process.env.FAKE_CAKE_CONFIG || "";
const statePath = process.env.FAKE_CAKE_STATE || "";
const argv = process.argv.slice(2);
const cwd = process.cwd();
const mode = detectMode(argv);
const stdin = mode === "turn" ? readFileSync(0, "utf8") : "";

function detectMode(args) {
  if (args[0] === "--version") {
    return "version";
  }
  if (args[0] === "sessions") {
    return "sessions";
  }
  if (args[0] === "debug") {
    return "debug";
  }
  if (args.includes("replay")) {
    return "replay";
  }
  return "turn";
}

function readConfig() {
  if (!configPath || !existsSync(configPath)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return {};
  }
}

function readState() {
  if (!statePath || !existsSync(statePath)) {
    return {counter: 0, sessions: {}};
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return {
      counter: Number.isInteger(parsed?.counter) ? parsed.counter : 0,
      sessions: parsed?.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
    };
  } catch {
    return {counter: 0, sessions: {}};
  }
}

function writeState(state) {
  if (!statePath) {
    return;
  }
  mkdirSync(dirname(statePath), {recursive: true});
  const temp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, {mode: 0o600});
  renameSync(temp, statePath);
}

function recordInvocation(extra = {}) {
  if (!recordPath) {
    return;
  }
  mkdirSync(dirname(recordPath), {recursive: true});
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    env[name] = value;
  }
  const entry = {
    mode,
    argv,
    cwd,
    stdin,
    env,
    recordedAt: new Date().toISOString(),
    ...extra,
  };
  appendFileSync(recordPath, `${JSON.stringify(entry)}\n`);
}

function writeRecord(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function userRequest(text) {
  const match = String(text || "").match(/USER REQUEST\n([\s\S]*?)\nEND USER REQUEST/);
  return (match ? match[1] : String(text || "")).trim();
}

function directive(request, name) {
  const value = new RegExp(`\\[${name}(?::(\\d+))?\\]`).exec(request);
  if (!value) {
    return null;
  }
  return {raw: value[0], value: value[1] ? Number(value[1]) : null};
}

function cleanRequest(request) {
  return request
    .replace(/\[(?:slow(?::\d+)?|unicode|missing-credential|failed|tool)\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fixtureSessions(config, workspace) {
  return (Array.isArray(config?.sessions) ? config.sessions : [])
    .filter((session) => session && session.session_id && session.workspace === workspace)
    .map((session) => ({
      session_id: String(session.session_id),
      timestamp: String(session.timestamp || "2026-12-10T18:00:00Z"),
      first_prompt: String(session.first_prompt || ""),
    }));
}

function generatedSessions(state, workspace) {
  const list = state.sessions?.[workspace];
  return Array.isArray(list) ? list : [];
}

function allSessions(config, state, workspace) {
  return [...generatedSessions(state, workspace), ...fixtureSessions(config, workspace)];
}

function outputSessions() {
  const config = readConfig();
  const state = readState();
  const sessions = allSessions(config, state, cwd);
  recordInvocation({sessionCount: sessions.length});
  writeRecord({
    schema_version: 1,
    command: "sessions list",
    status: "ok",
    summary: {count: sessions.length},
    checks: [],
    data: {sessions},
  });
}

function outputReplay() {
  const config = readConfig();
  const state = readState();
  const index = argv.indexOf("replay");
  const sessionID = argv[index + 1] || "";
  recordInvocation({sessionID});
  const configured = config?.replays?.[sessionID];
  if (Array.isArray(configured)) {
    for (const record of configured) {
      writeRecord(record);
    }
    return;
  }
  if (configured && typeof configured === "object" && configured.error) {
    writeRecord({type: "replay_error", error: String(configured.error)});
    process.exitCode = 1;
    return;
  }
  const known = allSessions(config, state, cwd).find((session) => session.session_id === sessionID);
  if (known) {
    writeRecord({type: "message", role: "user", content: known.first_prompt});
    writeRecord({type: "message", role: "assistant", content: `Replayed generated session ${sessionID.slice(0, 8)}.`});
    return;
  }
  writeRecord({type: "replay_error", error: `session not found: ${sessionID}`});
  process.exitCode = 1;
}

function outputVersion() {
  recordInvocation();
  process.stdout.write("cake 0.0.0-integration\n");
}

function outputDebugConfig() {
  recordInvocation();
  const present = Boolean(process.env.INTEGRATION_PROVIDER_KEY);
  writeRecord({
    status: "ok",
    data: {
      model: {
        name: "integration-fake-model",
        source: "fake-cake",
        configured: true,
        credential: {
          name: "INTEGRATION_PROVIDER_KEY",
          present,
        },
      },
    },
  });
}

async function runTurn() {
  const config = readConfig();
  const request = userRequest(stdin);
  const clean = cleanRequest(request);
  const resumeIndex = argv.indexOf("--resume");
  const resumed = resumeIndex >= 0 ? argv[resumeIndex + 1] || "" : "";
  const state = readState();
  let sessionID = resumed;
  if (!sessionID) {
    state.counter += 1;
    sessionID = `aaaaaaaa-aaaa-4aaa-8aaa-${String(state.counter).padStart(12, "0")}`;
    const workspaceSessions = [...generatedSessions(state, cwd)];
    workspaceSessions.unshift({
      session_id: sessionID,
      timestamp: new Date().toISOString(),
      first_prompt: clean.slice(0, 500),
    });
    state.sessions[cwd] = workspaceSessions.slice(0, 100);
    writeState(state);
  }
  const invocation = recordInvocation({sessionID, resumed: Boolean(resumed), request: clean});
  const projectMode = !argv.includes("--no-tools");
  const taskID = `task-${state.counter}-${process.pid}`;
  const missing = directive(request, "missing-credential");
  const failed = directive(request, "failed");
  const slow = directive(request, "slow");
  const unicode = directive(request, "unicode");

  if (missing) {
    process.stderr.write(
      "Error: Environment variable 'MISSING_PROVIDER_KEY_27' is not set. Please set it to your API key: RAW_STDERR_SECRET_27\n",
    );
    process.exit(3);
  }

  let answer = `Fake Cake completed: ${clean || "done"}`;
  if (unicode) {
    answer = "UNICODE_ANSWER_27: 日本語 café — 🧁 ✅\n\n```sh\necho 'héllo 世界'\n```";
  } else if (projectMode) {
    answer = `Project answer 27: ${clean || "done"}\n\n\`\`\`sh\nprintf 'PROJECT_TOOL_OUTPUT_27'\n\`\`\``;
  }

  writeRecord({
    type: "task_start",
    session_id: sessionID,
    task_id: taskID,
    model: "integration-fake-model",
    model_config: "fake-cake/integration",
  });

  if (failed) {
    writeRecord({
      type: "task_complete",
      task_id: taskID,
      session_id: sessionID,
      subtype: "error",
      is_error: true,
      error: "RAW_COMPLETION_SECRET_27 provider exploded",
      duration_ms: 7,
      turn_count: 1,
      result: "",
    });
    return;
  }

  if (projectMode) {
    const callID = `call-${state.counter}-${process.pid}`;
    writeRecord({
      type: "function_call",
      id: callID,
      call_id: callID,
      name: "Bash",
      arguments: JSON.stringify({command: "printf 'PROJECT_TOOL_OUTPUT_27'"}),
    });
    writeRecord({
      type: "function_call_output",
      call_id: callID,
      output: "PROJECT_TOOL_OUTPUT_27",
    });
  }

  if (slow) {
    let interrupted = false;
    const waiters = [];
    const wake = () => {
      while (waiters.length) {
        waiters.shift()();
      }
    };
    process.on("SIGINT", () => {
      interrupted = true;
      wake();
    });
    const pause = (ms) => {
      if (interrupted || ms <= 0) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(onWake);
          if (index >= 0) {
            waiters.splice(index, 1);
          }
          resolve();
        }, ms);
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        waiters.push(onWake);
      });
    };
    const total = Math.max(500, slow.value || 4000);
    const chunks = 10;
    const interval = Math.max(50, Math.floor(total / chunks));
    const parts = [];
    const itemID = `msg-${taskID}`;
    for (let index = 0; index < chunks && !interrupted; index += 1) {
      await pause(interval);
      if (interrupted) {
        break;
      }
      const chunk = `Slow chunk ${index + 1}/${chunks} 日本語. `;
      parts.push(chunk);
      writeRecord({type: "message_delta", id: itemID, delta: chunk});
    }
    if (interrupted) {
      writeRecord({
        type: "task_complete",
        task_id: taskID,
        session_id: sessionID,
        subtype: "interrupted",
        is_error: true,
        error: "stopped by user",
        duration_ms: total,
        turn_count: 1,
        result: "",
      });
      return;
    }
    parts.push("SLOW_DONE_27");
    answer = parts.join("");
    writeRecord({type: "message", id: itemID, role: "assistant", content: answer});
  } else {
    const itemID = `msg-${taskID}`;
    const midpoint = Math.max(1, Math.floor(answer.length / 2));
    writeRecord({type: "message_delta", id: itemID, delta: answer.slice(0, midpoint)});
    writeRecord({type: "message_delta", id: itemID, delta: answer.slice(midpoint)});
    writeRecord({type: "message", id: itemID, role: "assistant", content: answer});
  }

  writeRecord({
    type: "turn_usage",
    usage: {input_tokens: 12, output_tokens: 34, total_tokens: 46},
    context_window: 100000,
    remaining_context_tokens: 99954,
    turn: 1,
    purpose: "turn",
  });
  writeRecord({
    type: "task_complete",
    task_id: taskID,
    session_id: sessionID,
    subtype: "success",
    is_error: false,
    duration_ms: 5,
    turn_count: 1,
    tool_call_count: projectMode ? 1 : 0,
    result: answer,
  });
  void invocation;
}

switch (mode) {
  case "version":
    outputVersion();
    break;
  case "sessions":
    outputSessions();
    break;
  case "debug":
    outputDebugConfig();
    break;
  case "replay":
    outputReplay();
    break;
  default:
    await runTurn();
    break;
}
