#!/usr/bin/env node
// Deterministic Chrome for Testing suite for the side panel. Uses a fake Cake
// that records argv/env/stdin and emits fixture stream-json records. No model or
// provider is called. Run with `just integration`.
import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {dirname, join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {
  CDP,
  closeChromeLog,
  discoverExtensionId,
  ensureChrome,
  evaluateInTarget,
  isAlive,
  killAndWait,
  launchChromeForTesting,
  oneLine,
  panelExpression,
  processesForProfile,
  runLaunchServicesScript,
  shellQuote,
  startHttpServer,
  stopDaemon,
  targetsOfType,
  unpackedExtensionId,
  waitFor,
  waitForDevTools,
  writeNativeManifest,
} from "./chrome-harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baseDir = resolve(process.env.CAKE_CHROME_INTEGRATION_DIR || join(root, ".integration"));
const runDir = join(baseDir, `run-${process.pid}`);
const browsersDir = join(baseDir, "browsers");
const profileDir = join(runDir, "profile");
const stateDir = join(runDir, "state");
const configDir = join(runDir, "config");
const projectsDir = join(runDir, "projects");
const launcherDir = join(runDir, "launcher");
const projectDirA = join(projectsDir, "alpha project");
const projectDirB = join(projectsDir, "beta project");
const projectNameA = "Alpha プロジェクト";
const projectNameB = "Beta Project";
const extensionDir = join(root, "dist", "extension");
const pickerExtensionDir = join(runDir, "extension-picker");
const pickerProfileDir = join(runDir, "picker-profile");
const pickerLauncherDir = join(runDir, "picker-launcher");
const hostBin = join(root, "dist", "cake-chrome-host");
const fakeCakeScript = join(root, "scripts", "integration", "fake-cake.mjs");
const wrapperPath = join(runDir, "cake-wrapper");
const recordPath = join(runDir, "cake-records.jsonl");
const fakeConfigPath = join(runDir, "fake-cake-config.json");
const fakeStatePath = join(runDir, "fake-cake-state.json");
const logPath = join(runDir, "chrome.log");
const pickerLogPath = join(runDir, "picker-chrome.log");
const integrationLogPath = join(baseDir, "integration.log");
const resultPath = join(baseDir, "integration-result.json");

const PAGE_TEXT_SECRET = "PAGE_TEXT_SECRET_27_日本語_🧁";
const PAGE_SELECTION_SECRET = "PAGE_SELECTION_SECRET_27_選択";
const ENV_SECRET_NAME = "INTEGRATION_PROVIDER_KEY";
const ENV_SECRET_VALUE = "env-secret-value-27-日本語";
const RETIRED_APPROVAL_NAME = "CAKE_CHROME_APPROVAL_TOKEN";
const RETIRED_APPROVAL_VALUE = "retired-approval-token-27";
const MISSING_PROVIDER_NAME = "MISSING_PROVIDER_KEY_27";
const RAW_STDERR_SECRET = "RAW_STDERR_SECRET_27";
const RAW_COMPLETION_SECRET = "RAW_COMPLETION_SECRET_27";
const SESSION_META_SECRET = "SESSION_META_SECRET_27";
const PROMPT_CONTEXT_SECRET = "PROMPT_CONTEXT_SECRET_27";
const REASONING_SECRET = "REASONING_SECRET_27";
const ALPHA_TITLE = "Alpha Café 日本語 — integration";
const BETA_TITLE = "Beta fixture";
const FIXTURE_SESSION_PROJECT = "11111111-1111-4111-8111-111111111111";
const FIXTURE_SESSION_PAGE = "22222222-2222-4222-8222-222222222222";

const output = [];
const steps = [];
let cdp = null;
let pickerCdp = null;
let mainHandle = null;
let pickerHandle = null;
let fixture = null;
let success = false;

function note(message) {
  const text = String(message);
  output.push(text);
  console.log(text);
}

function writeLogs(error = null) {
  mkdirSync(baseDir, {recursive: true});
  const lines = [...output];
  if (error) {
    lines.push(`FAIL: ${error.message}`);
    if (error.stack) {
      lines.push(error.stack);
    }
  }
  writeFileSync(integrationLogPath, `${lines.join("\n")}\n`);
}

function step(name) {
  note(`STEP ${steps.length + 1}: ${name}`);
  steps.push({name, status: "running"});
  return steps.length - 1;
}

function pass(index) {
  if (steps[index]) {
    steps[index].status = "passed";
  }
}

function fail(index, error) {
  if (steps[index]) {
    steps[index].status = "failed";
    steps[index].error = error.message;
  }
}

function shellEnv(extra = {}) {
  return {...process.env, CAKE_CHROME_STATE_DIR: stateDir, ...extra};
}

function cleanPrompt(value) {
  return String(value)
    .replace(/\[(?:slow(?::\d+)?|unicode|missing-credential|failed|tool)\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function expectedDefaultAnswer(prompt) {
  return `Fake Cake completed: ${cleanPrompt(prompt) || "done"}`;
}

function expectedProjectAnswer(prompt) {
  return `Project answer 27: ${cleanPrompt(prompt) || "done"}`;
}

function assertContains(text, markers, label) {
  for (const marker of markers) {
    assert.ok(String(text).includes(marker), `${label} is missing ${JSON.stringify(marker)}`);
  }
}

function assertAbsent(text, markers, label) {
  for (const marker of markers) {
    assert.ok(!String(text).includes(marker), `${label} leaked ${JSON.stringify(marker)}`);
  }
}

function fileMode(path) {
  return statSync(path).mode & 0o777;
}

function readJsonl(path) {
  if (!existsSync(path)) {
    return [];
  }
  const records = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // A concurrent writer may still be appending the last line.
    }
  }
  return records;
}

function fakeCakeRecords() {
  return readJsonl(recordPath);
}

function turnRecords() {
  return fakeCakeRecords().filter((record) => record.mode === "turn");
}

function historyEntries() {
  return readJsonl(join(stateDir, "history.jsonl"));
}

function historyText() {
  const path = join(stateDir, "history.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function hostLogText() {
  const path = join(stateDir, "host.log");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function daemonPid() {
  const path = join(stateDir, "host.pid");
  return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
}

function maxHistorySeq() {
  return historyEntries().reduce((max, entry) => Math.max(max, Number(entry.seq) || 0), 0);
}

function pageFixture(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

function serveFixture() {
  const largeText = (letter) => `<pre>${letter.repeat(60000)}</pre>`;
  return async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    let title = "";
    let body = "";
    switch (url.pathname) {
      case "/alpha":
        title = ALPHA_TITLE;
        body = `<main><h1>Alpha fixture</h1><p>${PAGE_TEXT_SECRET} — Café ☕️ 日本語 🧁</p><p id="selection">${PAGE_SELECTION_SECRET}</p></main>`;
        break;
      case "/beta":
        title = BETA_TITLE;
        body = `<main><h1>Beta fixture</h1><p>Beta body text 27 — 日本語</p></main>`;
        break;
      case "/gamma":
        title = "Gamma fixture";
        body = "<main><h1>Gamma fixture</h1><p>Gamma body text 27</p></main>";
        break;
      case "/large1":
        title = "Large Page One";
        body = largeText("A");
        break;
      case "/large2":
        title = "Large Page Two";
        body = largeText("B");
        break;
      case "/large3":
        title = "Large Page Three";
        body = largeText("C");
        break;
      case "/group1":
        title = "Group One";
        body = "<main><p>Group one page text 27</p></main>";
        break;
      case "/group2":
        title = "Group Two";
        body = "<main><p>Group two page text 27</p></main>";
        break;
      case "/discarded":
        title = "Discarded Page";
        body = "<main><p>Discarded page text 27</p></main>";
        break;
      case "/window-two":
      case "/window-two-picker":
        title = "Window two fixture";
        body = "<main><p>Window two body 27 日本語</p></main>";
        break;
      default:
        response.writeHead(404, {"content-type": "text/plain"});
        response.end("not found");
        return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(pageFixture(title, body));
  };
}

function host(args, options = {}) {
  return spawnSync(hostBin, args, {
    encoding: "utf8",
    env: shellEnv(options.env || {}),
    input: options.input,
  });
}

function mustHost(args, options = {}) {
  const result = host(args, options);
  if (result.status !== 0) {
    throw new Error(`cake-chrome-host ${args.join(" ")} failed (${result.status}): ${oneLine(result.stderr || result.stdout)}`);
  }
  return result.stdout;
}

function prepareFakeCake() {
  mkdirSync(runDir, {recursive: true});
  writeFileSync(
    wrapperPath,
    `#!/bin/sh
set -eu
export FAKE_CAKE_RECORD=${shellQuote(recordPath)}
export FAKE_CAKE_CONFIG=${shellQuote(fakeConfigPath)}
export FAKE_CAKE_STATE=${shellQuote(fakeStatePath)}
exec ${shellQuote(process.execPath)} ${shellQuote(fakeCakeScript)} "$@"
`,
    {mode: 0o700},
  );
  chmodSync(wrapperPath, 0o700);
  const pageWorkspace = join(stateDir, "page-workspace");
  const fixtureConfig = {
    sessions: [
      {
        workspace: projectDirA,
        session_id: FIXTURE_SESSION_PROJECT,
        timestamp: "2026-12-10T18:00:00Z",
        first_prompt: "Stored project question — 日本語",
      },
      {
        workspace: pageWorkspace,
        session_id: FIXTURE_SESSION_PAGE,
        timestamp: "2026-12-10T17:00:00Z",
        first_prompt: "Stored page question",
      },
    ],
    replays: {
      [FIXTURE_SESSION_PROJECT]: [
        {
          type: "session_meta",
          session_id: FIXTURE_SESSION_PROJECT,
          cwd: projectDirA,
          system_prompt: SESSION_META_SECRET,
        },
        {type: "prompt_context", content: PROMPT_CONTEXT_SECRET},
        {type: "reasoning", content: REASONING_SECRET},
        {type: "message", role: "user", content: "Stored project question — 日本語"},
        {
          type: "function_call",
          id: "stored-call",
          call_id: "stored-call",
          name: "Bash",
          arguments: JSON.stringify({command: "printf 'stored'"}),
        },
        {type: "function_call_output", call_id: "stored-call", output: "stored tool output"},
        {
          type: "message",
          role: "assistant",
          content: "Stored project answer — 復元 ✅\n\n```sh\necho restored\n```",
        },
      ],
      [FIXTURE_SESSION_PAGE]: [
        {type: "session_meta", session_id: FIXTURE_SESSION_PAGE, system_prompt: SESSION_META_SECRET},
        {type: "message", role: "user", content: "Stored page question"},
        {type: "message", role: "assistant", content: "Stored page answer — 日本語"},
      ],
    },
  };
  writeFileSync(fakeConfigPath, `${JSON.stringify(fixtureConfig, null, 2)}\n`, {mode: 0o600});
  return pageWorkspace;
}

async function setupHost() {
  mkdirSync(stateDir, {recursive: true});
  mkdirSync(configDir, {recursive: true});
  mkdirSync(join(configDir, "cake"), {recursive: true});
  mkdirSync(projectDirA, {recursive: true});
  mkdirSync(projectDirB, {recursive: true});
  const projectA = realpathSync(projectDirA);
  const projectB = realpathSync(projectDirB);
  mustHost(["workspace", "add", projectA, "--name", projectNameA]);
  mustHost(["workspace", "add", projectB, "--name", projectNameB]);
  mustHost(["env", "set", ENV_SECRET_NAME], {input: ENV_SECRET_VALUE});
  mustHost(["env", "set", RETIRED_APPROVAL_NAME], {input: RETIRED_APPROVAL_VALUE});
  return {projectA, projectB};
}

function chromeArgsFor(chromePath, extension, profile, state, log, launcher, extraEnv = {}) {
  return launchChromeForTesting({
    chromePath,
    profileDir: profile,
    extensionDir: extension,
    stateDir: state,
    logPath: log,
    launcherDir: launcher,
    extraEnv: {
      CAKE_BIN: wrapperPath,
      XDG_CONFIG_HOME: configDir,
      CAKE_CHROME_APPROVAL_TOKEN: RETIRED_APPROVAL_VALUE,
      ...extraEnv,
    },
    extraArgs: ["about:blank"],
    direct: process.env.CAKE_CHROME_INTEGRATION_DIRECT === "1",
    note,
    exportEnvNames: ["CAKE_BIN", "XDG_CONFIG_HOME", "CAKE_CHROME_APPROVAL_TOKEN"],
  });
}

async function connectCdp(chromePath, extension, profile, state, log, launcher, extraEnv = {}) {
  const handle = chromeArgsFor(chromePath, extension, profile, state, log, launcher, extraEnv);
  const websocketUrl = await waitForDevTools(profile, handle);
  const connection = new CDP(websocketUrl);
  await connection.connect();
  const extensionId = await discoverExtensionId(connection, extension);
  return {handle, connection, extensionId};
}

function sameUrl(target, url) {
  return target.url === url || target.url === `${url}/` || target.url === url.replace(/\/$/, "");
}

async function waitTarget(type, url, timeout = 15_000) {
  return await waitFor(`${type} target ${url}`, async () => {
    const targets = await targetsOfType(cdp, type);
    return targets.find((target) => sameUrl(target, url)) || false;
  }, timeout);
}

async function createTab(url, {newWindow = false, connection = cdp} = {}) {
  const openTabs = new Set((await targetsOfType(connection, "tab")).map((target) => target.targetId));
  const created = await connection.send("Target.createTarget", {
    url,
    ...(newWindow ? {newWindow: true} : {}),
  });
  const tab = await waitFor(`tab ${url}`, async () => {
    const tabs = await targetsOfType(connection, "tab");
    return tabs.find((target) => !openTabs.has(target.targetId) && sameUrl(target, url)) || false;
  }, 15_000);
  return {created, tab, url};
}

async function waitForPageTargetLoaded(targetId, url, connection = cdp, timeout = 15_000) {
  const attached = await waitFor(`page session for ${url}`, async () => {
    try {
      const result = await connection.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      return result.sessionId || false;
    } catch {
      return false;
    }
  }, timeout);
  const candidates = [...new Set([url, `${url}/`, url.replace(/\/$/, "")])];
  const urlMatch = candidates.map((candidate) => `location.href === ${JSON.stringify(candidate)}`).join(" || ");
  try {
    await waitFor(`tab load ${url}`, async () => {
      const result = await connection.send("Runtime.evaluate", {
        expression: `document.readyState === 'complete' && (${urlMatch})`,
        returnByValue: true,
      }, attached);
      return result.result?.value === true;
    }, timeout);
  } finally {
    await connection.send("Target.detachFromTarget", {sessionId: attached}).catch(() => {});
  }
}

async function waitForTabLoaded(tab, connection = cdp, timeout = 15_000) {
  if (!tab.url) {
    return;
  }
  const page = await waitFor(`page target for ${tab.url}`, async () => {
    const pages = await targetsOfType(connection, "page");
    return pages.find((target) => sameUrl(target, tab.url)) || false;
  }, timeout);
  await waitForPageTargetLoaded(page.targetId, tab.url, connection, timeout);
}

async function activateTab(tab, connection = cdp) {
  await connection.send("Target.activateTarget", {targetId: tab.targetId}).catch(() => {});
  await delay(200);
}

async function listPanelTargets(connection = cdp) {
  const result = await connection.send("Target.getTargets");
  return (result.targetInfos || []).filter((target) =>
    target.type === "page" && String(target.url || "").endsWith("/panel.html"),
  );
}

async function openPanelForTab(connection, extensionId, tab, existingPanelIds, name) {
  // Chromium only grants activeTab when the page has finished loading (or had
  // its first paint), so wait for load before invoking the toolbar action.
  await waitForTabLoaded(tab, connection);
  let panelTarget = null;
  for (let attempt = 1; attempt <= 3 && !panelTarget; attempt += 1) {
    if (attempt > 1) {
      await delay(300);
    }
    await activateTab(tab, connection);
    await connection.send("Extensions.triggerAction", {
      id: extensionId,
      targetId: tab.targetId,
    });
    panelTarget = await waitFor(`${name} side panel target`, async () => {
      const panels = await listPanelTargets(connection);
      return panels.find((target) => !existingPanelIds.has(target.targetId)) || false;
    }, 7_000).catch(() => null);
  }
  if (!panelTarget) {
    throw new Error(`${name} side panel did not open after three action clicks`);
  }
  const attached = await connection.send("Target.attachToTarget", {
    targetId: panelTarget.targetId,
    flatten: true,
  });
  if (!attached.sessionId) {
    throw new Error(`could not attach to ${name} panel`);
  }
  await connection.send("Emulation.setFocusEmulationEnabled", {enabled: true}, attached.sessionId).catch(() => {});
  const panel = {
    name,
    targetId: panelTarget.targetId,
    sessionId: attached.sessionId,
    connection,
    evaluate: evaluateInTarget(connection, attached.sessionId),
  };
  await waitFor(`${name} panel connection`, async () => {
    try {
      return (await panel.evaluate("document.getElementById('status')?.textContent || ''")) === "Connected";
    } catch {
      return false;
    }
  }, 30_000);
  panel.windowId = await panel.evaluate("chrome.windows.getCurrent().then((window) => window.id)");
  return panel;
}

async function snapshot(panel) {
  return await panel.evaluate(panelExpression(`
    const text = (id) => document.getElementById(id)?.textContent || "";
    const hidden = (id) => document.getElementById(id)?.hidden !== false;
    const transcript = document.getElementById('transcript');
    const footer = document.querySelector('.session-footer');
    const footerCopy = footer?.querySelector('.session-copy');
    const error = document.getElementById('error');
    const pageDialog = document.getElementById('page-dialog');
    const tabsDialog = document.getElementById('tabs-dialog');
    const capturedDialog = document.getElementById('captured-dialog');
    const historyDialog = document.getElementById('history-dialog');
    return {
      status: text('status'),
      setupHidden: hidden('setup'),
      sendDisabled: Boolean(document.getElementById('send')?.disabled),
      sendNote: text('send-note'),
      stopHidden: hidden('stop'),
      promptValue: document.getElementById('prompt')?.value || '',
      remoteBusy: !hidden('remote-busy'),
      remoteBusyText: text('remote-busy'),
      errorHidden: hidden('error'),
      errorText: text('error-text'),
      errorAction: text('error-action'),
      errorActionHidden: hidden('error-action'),
      errorCopyCommand: document.getElementById('error-copy')?.dataset.command || '',
      errorCopyHidden: hidden('error-copy'),
      errorDetailText: text('error-detail-text'),
      workspaceValue: document.getElementById('workspace')?.value || '',
      workspaceMode: text('workspace-mode'),
      workspaceDisabled: Boolean(document.getElementById('workspace')?.disabled),
      authorityMode: text('authority-mode'),
      authorityPath: text('authority-path'),
      authorityName: text('authority-name'),
      authorityDetail: text('authority-detail'),
      transcript: transcript?.innerText || "",
      userMessages: document.querySelectorAll('#transcript .message.user').length,
      assistantMessages: document.querySelectorAll('#transcript .message.assistant').length,
      systemMessages: document.querySelectorAll('#transcript .message.system').length,
      toolCount: document.querySelectorAll('#transcript .tool').length,
      toolText: Array.from(document.querySelectorAll('#transcript .tool')).map((node) => node.textContent || "").join(" | "),
      markdownBodies: document.querySelectorAll('#transcript .message.assistant .message-body.markdown').length,
      approvals: Boolean(document.getElementById('approvals')),
      attachmentChipHidden: hidden('attachment-chip'),
      attachmentLabel: text('attachment-label'),
      attachmentTitle: text('attachment-title'),
      attachmentNote: text('attachment-note'),
      footerText: footer?.innerText || "",
      footerSessionId: footer?.dataset.sessionId || "",
      footerCommand: footerCopy?.dataset.resumeCommand || "",
      historyBannerHidden: hidden('history-banner'),
      historySession: text('history-session'),
      historyCommand: document.getElementById('history-copy')?.dataset.resumeCommand || "",
      composerDisplay: getComputedStyle(document.querySelector('.compose-dock')).display,
      historyNewFocused: document.activeElement?.id === 'history-new',
      pageDialogOpen: Boolean(pageDialog?.open),
      pageHeading: text('page-heading'),
      pageMeta: text('page-meta'),
      pageUrlValue: document.getElementById('page-url')?.value || '',
      pageTitleValue: document.getElementById('page-title')?.value || '',
      pageTextValue: document.getElementById('page-text')?.value || "",
      pageSelectionValue: document.getElementById('page-selection')?.value || "",
      pageModeFieldHidden: hidden('page-mode-field'),
      pageTextFieldHidden: hidden('page-text-field'),
      pageSelectionFieldHidden: hidden('page-selection-field'),
      pageSaveText: text('page-save'),
      pageSaveDisabled: Boolean(document.getElementById('page-save')?.disabled),
      pageRemoveHidden: hidden('page-remove'),
      tabsDialogOpen: Boolean(tabsDialog?.open),
      tabsHeading: text('tabs-heading'),
      tabsNote: text('tabs-note'),
      tabsCount: text('tabs-count'),
      tabsReadText: text('tabs-read'),
      tabsReadDisabled: Boolean(document.getElementById('tabs-read')?.disabled),
      tabsScope: document.getElementById('tabs-scope')?.value || "",
      tabsProgressHidden: hidden('tabs-progress'),
      capturedDialogOpen: Boolean(capturedDialog?.open),
      capturedHeading: text('captured-heading'),
      capturedMeta: text('captured-meta'),
      capturedNote: text('captured-note'),
      capturedFailures: text('captured-failures'),
      capturedTrimHidden: hidden('captured-trim'),
      capturedTrimDisabled: Boolean(document.getElementById('captured-trim')?.disabled),
      capturedSaveText: text('captured-save'),
      capturedSaveDisabled: Boolean(document.getElementById('captured-save')?.disabled),
      capturedCardCount: document.querySelectorAll('#captured-list .captured-card').length,
      capturedModeCount: document.querySelectorAll('#captured-list .captured-mode').length,
      historyDialogOpen: Boolean(historyDialog?.open),
      sessionsNote: text('sessions-note'),
      loadSessionDisabled: Boolean(document.getElementById('load-session')?.disabled),
      sessionOptions: Array.from(document.querySelectorAll('#sessions option')).map((option) => ({
        value: option.value,
        text: option.textContent || "",
      })),
      focusId: document.activeElement?.id || "",
      localSubmissions: Array.from(document.querySelectorAll('#transcript .local-submission')).map((node) => ({
        state: node.dataset.state || "",
        text: node.innerText || "",
        actions: Array.from(node.querySelectorAll('.message-actions button')).map((button) => ({
          action: button.dataset.action || "",
          disabled: Boolean(button.disabled),
          title: button.title || "",
          text: button.textContent || "",
        })),
      })),
    };
  `));
}

async function waitConnected(panel, timeout = 30_000) {
  await waitFor(`${panel.name} connected`, async () => {
    try {
      const state = await snapshot(panel);
      return state.status === "Connected" && state.setupHidden ? state : false;
    } catch {
      return false;
    }
  }, timeout);
}

async function waitOffline(panel, timeout = 15_000) {
  await waitFor(`${panel.name} offline`, async () => {
    try {
      const state = await snapshot(panel);
      return state.status !== "Connected" || !state.setupHidden ? state : false;
    } catch {
      return false;
    }
  }, timeout);
}

async function setPrompt(panel, text) {
  await panel.evaluate(panelExpression(`
    const prompt = document.getElementById('prompt');
    prompt.value = ${JSON.stringify(text)};
    prompt.dispatchEvent(new Event('input', {bubbles: true}));
    return prompt.value;
  `));
}

async function click(panel, id) {
  await panel.evaluate(panelExpression(`
    const node = document.getElementById(${JSON.stringify(id)});
    if (!node) throw new Error('missing element ${id}');
    node.click();
    return true;
  `));
}

async function clickSelector(panel, selector) {
  await panel.evaluate(panelExpression(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) throw new Error('missing selector ${selector}');
    node.click();
    return true;
  `));
}

async function sendPrompt(panel, prompt, {waitSend = true} = {}) {
  await setPrompt(panel, prompt);
  if (waitSend) {
    await waitFor(`${panel.name} send enabled`, async () => {
      const state = await snapshot(panel);
      if (!state.errorHidden && state.errorText) {
        throw new Error(`${panel.name} error before sending: ${state.errorText}`);
      }
      return !state.sendDisabled;
    }, 5_000);
  }
  const before = await snapshot(panel);
  await click(panel, "send");
  return before;
}

async function waitForAssistant(panel, {beforeAssistant, expectText = "", allowError = false, timeout = 30_000}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await snapshot(panel).catch(() => null);
    if (last && last.status === "Connected" && last.stopHidden) {
      if (!allowError && !last.errorHidden && last.errorText) {
        throw new Error(`${panel.name} turn failed: ${last.errorText}`);
      }
      if (last.assistantMessages > beforeAssistant && (!expectText || last.transcript.includes(expectText))) {
        return last;
      }
    }
    await delay(100);
  }
  throw new Error(`${panel.name} assistant did not complete after ${Math.round(timeout / 1000)}s (last: ${oneLine(JSON.stringify(last))})`);
}

async function runTurn(panel, prompt, {expectText = "", timeout = 30_000} = {}) {
  const before = await sendPrompt(panel, prompt);
  return await waitForAssistant(panel, {
    beforeAssistant: before.assistantMessages,
    expectText: expectText || expectedDefaultAnswer(prompt),
    timeout,
  });
}

async function waitForError(panel, expectedText, {timeout = 30_000} = {}) {
  return await waitFor(`${panel.name} error`, async () => {
    const state = await snapshot(panel).catch(() => null);
    if (!state) {
      return false;
    }
    return state.status === "Connected" &&
      !state.errorHidden &&
      state.errorText.includes(expectedText)
      ? state
      : false;
  }, timeout);
}

async function setWorkspace(panel, path) {
  await panel.evaluate(panelExpression(`
    const select = document.getElementById('workspace');
    select.value = ${JSON.stringify(path)};
    select.dispatchEvent(new Event('change', {bubbles: true}));
    return select.value;
  `));
  await waitFor(`${panel.name} workspace ${path || "page"}`, async () => {
    const state = await snapshot(panel);
    if (!path) {
      return state.workspaceValue === "" && state.authorityMode.includes("No tools") ? state : false;
    }
    return state.workspaceValue === path &&
      state.authorityMode.includes("Tools on · Cake policy") &&
      state.authorityPath === path
      ? state
      : false;
  }, 10_000);
}

async function attachActivePage(panel, tab, {mode = "page"} = {}) {
  await activateTab(tab, panel.connection);
  await click(panel, "attach");
  const state = await waitFor(`${panel.name} ${mode} attachment dialog`, async () => {
    const value = await snapshot(panel);
    if (!value.pageDialogOpen) {
      return false;
    }
    if (mode === "page") {
      return value.pageTextValue.includes(PAGE_TEXT_SECRET) ? value : false;
    }
    return value.pageUrlValue && value.pageHeading === "Link attachment" ? value : false;
  }, 10_000);
  if (mode === "page") {
    assert.equal(state.pageTextValue.includes("日本語") || state.pageTextValue.includes("🧁"), true, "page text lost Unicode");
    assert.equal(state.pageTextFieldHidden, false, "page mode should show page text");
    assert.equal(state.pageModeFieldHidden, false, "page mode should show content mode");
    await panel.evaluate(panelExpression(`
      const selection = document.getElementById('page-selection');
      selection.value = ${JSON.stringify(PAGE_SELECTION_SECRET)};
      selection.dispatchEvent(new Event('input', {bubbles: true}));
      const mode = document.getElementById('page-mode');
      mode.value = 'both';
      mode.dispatchEvent(new Event('change', {bubbles: true}));
      return {mode: mode.value, selection: selection.value};
    `));
    assert.equal((await snapshot(panel)).pageSaveText, "Use page");
  } else {
    assert.equal(state.pageModeFieldHidden, true, "project link mode should hide content mode");
    assert.equal(state.pageTextFieldHidden, true, "project link mode should hide page text");
    assert.equal(state.pageSelectionFieldHidden, true, "project link mode should hide selection");
    assert.equal(state.pageTextValue, "", "project link mode must not populate page text");
    assert.equal(state.pageUrlValue, tab.url, "project link URL mismatch");
    assert.equal(state.pageTitleValue, ALPHA_TITLE, "project link title mismatch");
    assert.equal(state.pageSaveText, "Attach link");
  }
  await click(panel, "page-save");
  await waitFor(`${panel.name} attachment chip`, async () => {
    const value = await snapshot(panel);
    return !value.attachmentChipHidden && !value.pageDialogOpen ? value : false;
  }, 5_000);
  return await snapshot(panel);
}

async function copyAndVerify(panel, selector, expected) {
  await panel.evaluate(panelExpression(`
    window.focus();
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button) throw new Error('copy button missing: ${selector}');
    button.focus();
    button.click();
    return true;
  `));
  await waitFor(`${panel.name} copy action`, async () => {
    const copied = await panel.evaluate(panelExpression(`
      const button = document.querySelector(${JSON.stringify(selector)});
      return Boolean(button && (button.dataset.copied === 'true' || button.textContent === 'Copied'));
    `));
    return copied;
  }, 5_000);
  const clipboard = await panel.evaluate(
    "navigator.clipboard.readText().then((value) => ({ok: true, value}), (error) => ({ok: false, error: String(error)}))",
  );
  if (clipboard.ok) {
    assert.equal(clipboard.value, expected, `${panel.name} clipboard content mismatch`);
  } else {
    const fallback = await panel.evaluate(panelExpression(`
      const button = document.querySelector(${JSON.stringify(selector)});
      return button?.dataset.resumeCommand || button?.dataset.command || "";
    `));
    assert.equal(fallback, expected, `${panel.name} copy command mismatch (clipboard read failed: ${clipboard.error})`);
    note(`Clipboard read unavailable; asserted the copy command attribute instead (${clipboard.error})`);
  }
}

async function openHistory(panel, expectedSession = "") {
  await panel.evaluate(panelExpression(`
    const menu = document.getElementById('menu');
    menu.open = true;
    document.getElementById('menu-history').click();
    return true;
  `));
  await waitFor(`${panel.name} history drawer`, async () => {
    const state = await snapshot(panel).catch(() => null);
    if (!state?.historyDialogOpen) {
      return false;
    }
    if (!expectedSession) {
      return state;
    }
    return state.sessionOptions.some((option) => option.value === expectedSession) ? state : false;
  }, 10_000);
  return await snapshot(panel);
}

async function loadHistorySession(panel, sessionID, expectText) {
  await panel.evaluate(panelExpression(`
    const select = document.getElementById('sessions');
    select.value = ${JSON.stringify(sessionID)};
    select.dispatchEvent(new Event('change', {bubbles: true}));
    document.getElementById('load-session').click();
    return true;
  `));
  return await waitFor(`${panel.name} read-only history`, async () => {
    const state = await snapshot(panel).catch(() => null);
    if (!state) {
      return false;
    }
    if (
      !state.historyBannerHidden &&
      !state.historyDialogOpen &&
      state.status === "Connected" &&
      state.transcript.includes(expectText) &&
      state.composerDisplay === "none" &&
      state.sendDisabled &&
      state.historyNewFocused
    ) {
      return state;
    }
    if (!state.errorHidden && state.errorText) {
      throw new Error(`${panel.name} history load failed: ${state.errorText}`);
    }
    return false;
  }, 20_000);
}

async function copyButtonCheck(panel, selector, expected, label) {
  await copyAndVerify(panel, selector, expected);
  note(`${panel.name}: copied ${label}`);
}

async function assertNoErrors(panel) {
  const state = await snapshot(panel);
  assert.equal(state.errorHidden, true, `${panel.name} has an unexpected error: ${state.errorText}`);
}

async function waitPickerReady(panel, heading, timeout = 10_000) {
  return await waitFor(`${panel.name} picker rows`, async () => {
    const value = await panel.evaluate(panelExpression(`
      return {
        open: Boolean(document.getElementById('tabs-dialog')?.open),
        heading: document.getElementById('tabs-heading')?.textContent || '',
        rows: document.querySelectorAll('#tabs-list .tab-row').length,
      };
    `));
    return value.open && value.rows > 0 && (!heading || value.heading === heading) ? value : false;
  }, timeout);
}

async function waitForNoProcesses(profile, timeout = 8_000) {
  await waitFor(`Chrome ${profile} exit`, async () => processesForProfile(profile).length === 0, timeout, 100);
}

async function closeBrowser(connection, handle, profile, launcher = dirname(handle?.profileDir || profile)) {
  if (connection) {
    await connection.send("Browser.close").catch(() => {});
    connection.close();
  }
  if (!handle) {
    return;
  }
  try {
    await waitForNoProcesses(profile, 5_000);
  } catch {
    const pids = processesForProfile(profile);
    if (pids.length && process.platform === "darwin") {
      try {
        runLaunchServicesScript({
          launcherDir: launcher,
          script: `#!/bin/sh\npkill -f -- ${shellQuote(`--user-data-dir=${profile}`)} 2>/dev/null || true\n`,
          note,
        });
      } catch {
        // Fall through to the pid kill attempt.
      }
    }
    for (const pid of processesForProfile(profile)) {
      await killAndWait(pid, "Chrome for Testing", note);
    }
  }
  closeChromeLog(handle);
}

async function stopDaemonAndWait(timeout = 15_000) {
  const before = daemonPid();
  if (before && isAlive(before)) {
    const result = stopDaemon({hostBin, stateDir, launcherDir, note});
    if (!result.stopped) {
      if (result.alreadyStopped) {
        return before;
      }
      if (process.platform === "darwin") {
        const logPath = join(stateDir, "daemon-stop.log");
        runLaunchServicesScript({
          launcherDir,
          script: `#!/bin/sh\nset -eu\nexport CAKE_CHROME_STATE_DIR=${shellQuote(stateDir)}\nexport HOME=${shellQuote(process.env.HOME || "")}\nexport PATH=${shellQuote(process.env.PATH || "")}\nexport TMPDIR=${shellQuote(process.env.TMPDIR || "")}\nkill -TERM ${before} 2>/dev/null || ${shellQuote(hostBin)} daemon stop >${shellQuote(logPath)} 2>&1 || true\n`,
          note,
        });
      } else {
        await killAndWait(before, "cake-chrome daemon", note);
      }
    }
  }
  await waitFor("daemon stop", async () => {
    const pid = daemonPid();
    return !pid || !isAlive(pid);
  }, timeout);
  return before;
}

async function forceStopDaemon() {
  const pid = daemonPid();
  if (!pid || !isAlive(pid)) {
    return;
  }
  const result = stopDaemon({hostBin, stateDir, launcherDir, note});
  if (result.stopped) {
    return;
  }
  if (process.platform === "darwin") {
    try {
      runLaunchServicesScript({
        launcherDir,
        script: `#!/bin/sh\nkill -TERM ${pid} 2>/dev/null || true\n`,
        note,
      });
    } catch {
      // Best effort during cleanup.
    }
  } else {
    await killAndWait(pid, "cake-chrome daemon", note).catch(() => {});
  }
}

function parsePageBlock(stdin) {
  const single = String(stdin).match(/PAGE JSON\n([\s\S]*?)\nEND PAGE JSON/);
  if (single) {
    return {kind: "page", value: JSON.parse(single[1])};
  }
  const multiple = String(stdin).match(/PAGES JSON\n([\s\S]*?)\nEND PAGES JSON/);
  if (multiple) {
    return {kind: "pages", value: JSON.parse(multiple[1])};
  }
  return null;
}

function historyEventTypes() {
  return historyEntries()
    .filter((entry) => entry.type === "event" && entry.event)
    .map((entry) => entry.event.type);
}

function assertArgumentPolicy(records) {
  for (const record of records) {
    assert.ok(!record.argv.includes("--model"), `Cake args leaked --model: ${record.argv.join(" ")}`);
    assert.ok(!record.argv.includes("--profile"), `Cake args leaked --profile: ${record.argv.join(" ")}`);
    assert.ok(!record.argv.includes("--reasoning-effort"), `Cake args leaked --reasoning-effort: ${record.argv.join(" ")}`);
    assert.ok(!record.argv.includes("--trust-project"), `Cake args leaked --trust-project: ${record.argv.join(" ")}`);
    assert.ok(!record.argv.includes("--sandbox"), `Cake args leaked --sandbox: ${record.argv.join(" ")}`);
  }
}

async function runMainScenario(projectA, projectB, pageWorkspace) {
  const fixtureTab = await createTab(fixture.url("/alpha?window=main"));
  const panel = await openPanelForTab(cdp, unpackedId, fixtureTab.tab, new Set(), "main");
  note(`Main window ${panel.windowId}: panel connected`);
  let currentStep = step("Page turn: attachment, Unicode, redaction, terminal handoff");
  let session1 = "";
  try {
    assert.equal(panel.windowId > 0, true);
    const initial = await snapshot(panel);
    assert.equal(initial.authorityMode, "No tools · no project config");
    assert.equal(initial.transcript.includes("Page-only session"), true);
    assert.equal(initial.approvals, false);

    await attachActivePage(panel, fixtureTab.tab, {mode: "page"});
    const attached = await snapshot(panel);
    assert.equal(attached.attachmentChipHidden, false);
    assert.equal(attached.attachmentLabel, "Page");
    assert.equal(attached.attachmentTitle.includes("Alpha Café"), true);

    const prompt = "Explain the attached page — 日本語 🧁 [unicode]";
    const completed = await runTurn(panel, prompt, {expectText: "UNICODE_ANSWER_27"});
    assert.equal(completed.markdownBodies > 0, true, "assistant answer was not rendered as Markdown");
    assert.equal(completed.footerText.includes("Done"), true);
    assert.ok(completed.footerSessionId, "session footer has no session id");
    const session = completed.footerSessionId;
    session1 = session;
    const expectedCommand = `cd ${shellQuote(pageWorkspace)} && cake --resume ${shellQuote(session1)}`;
    assert.equal(completed.footerCommand, expectedCommand);
    await copyAndVerify(panel, ".session-footer .session-copy", expectedCommand);
    note("Terminal handoff: completion footer command copied");

    const pageTurn = turnRecords().find((record) => record.stdin.includes("Explain the attached page"));
    assert.ok(pageTurn, "fake Cake did not record the page turn");
    assert.equal(pageTurn.cwd, pageWorkspace);
    assert.equal(pageTurn.argv.includes("--no-tools"), true);
    assert.equal(pageTurn.argv.includes("--no-skills"), true);
    assert.equal(pageTurn.argv.includes("--no-project-config"), true);
    assert.equal(pageTurn.argv.includes("--resume"), false);
    assert.equal(pageTurn.env[ENV_SECRET_NAME], ENV_SECRET_VALUE);
    assert.equal(Object.hasOwn(pageTurn.env, RETIRED_APPROVAL_NAME), false);
    const pageBlock = parsePageBlock(pageTurn.stdin);
    assert.equal(pageBlock?.kind, "page");
    assert.equal(pageBlock.value.url, fixture.url("/alpha?window=main"));
    assert.equal(pageBlock.value.title, ALPHA_TITLE);
    assert.equal(pageBlock.value.text.includes(PAGE_TEXT_SECRET), true);
    assert.equal(pageBlock.value.selection, PAGE_SELECTION_SECRET);
    assert.equal(pageBlock.value.text.includes("日本語"), true);
    assertArgumentPolicy([pageTurn]);

    const historyAfterPage = historyText();
    const state = await snapshot(panel);
    assertAbsent(historyAfterPage, [
      PAGE_TEXT_SECRET,
      PAGE_SELECTION_SECRET,
      ALPHA_TITLE,
      fixture.url("/alpha?window=main"),
      ENV_SECRET_VALUE,
      ENV_SECRET_NAME,
      RETIRED_APPROVAL_VALUE,
      RETIRED_APPROVAL_NAME,
    ], "history.jsonl after page turn");
    assertAbsent(state.transcript, [PAGE_TEXT_SECRET, PAGE_SELECTION_SECRET, ENV_SECRET_VALUE], "transcript after page turn");
    assertContains(historyAfterPage, [prompt], "history.jsonl typed prompt");
    assertContains(historyAfterPage, ["UNICODE_ANSWER_27"], "history.jsonl Unicode answer");
    assert.equal(fileMode(join(stateDir, "history.jsonl")), 0o600);
    assert.equal(fileMode(stateDir), 0o700);
    const local = await panel.evaluate("chrome.storage.local.get(null).then((values) => JSON.stringify(values))");
    assertAbsent(local, [PAGE_TEXT_SECRET, PAGE_SELECTION_SECRET, ENV_SECRET_VALUE, ENV_SECRET_NAME], "chrome.storage.local");
    note("Redaction: secret and page data reached Cake but not events/history/local storage");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Fresh sessions and follow-up resume");
  try {
    const followUp = await runTurn(panel, "Follow-up page turn 27");
    assert.equal(followUp.footerSessionId, session1);
    const followUpRecord = turnRecords().find((record) => record.stdin.includes("Follow-up page turn 27"));
    assert.ok(followUpRecord);
    assert.equal(followUpRecord.argv.includes("--resume"), true);
    assert.equal(followUpRecord.argv[followUpRecord.argv.indexOf("--resume") + 1], session1);
    assert.equal(followUpRecord.argv.includes("--no-tools"), true);

    await click(panel, "new-session");
    await waitFor("new page session", async () => {
      const value = await snapshot(panel);
      return value.userMessages === 0 &&
        value.assistantMessages === 0 &&
        value.footerSessionId === "" &&
        value.transcript.includes("Page-only session") &&
        value.focusId === "prompt"
        ? value
        : false;
    }, 5_000);
    const afterNew = await snapshot(panel);
    assert.equal(afterNew.attachmentChipHidden, false, "New session must keep the attachment set");

    const fresh = await runTurn(panel, "Fresh page session 27");
    assert.ok(fresh.footerSessionId && fresh.footerSessionId !== session1, "New session did not start a fresh Cake session");
    const freshRecord = turnRecords().find((record) => record.stdin.includes("Fresh page session 27"));
    assert.ok(freshRecord);
    assert.equal(freshRecord.argv.includes("--resume"), false);
    assert.equal(freshRecord.argv.includes("--no-tools"), true);
    note("Fresh sessions: New session cleared the live id and kept the attachment draft");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Page/project isolation and workspace/mode changes");
  try {
    await setWorkspace(panel, projectA);
    const projectState = await snapshot(panel);
    assert.equal(projectState.authorityName, projectNameA);
    assert.equal(projectState.authorityPath, projectA);
    assert.equal(projectState.authorityMode, "Tools on · Cake policy");
    assert.equal(projectState.authorityDetail.includes("Chrome does not prompt for each tool"), true);
    assert.equal(projectState.approvals, false);
    assert.equal(projectState.attachmentChipHidden, true, "workspace change must clear attachments");
    assert.equal(
      projectState.attachmentNote.includes("Attachments cleared because the workspace or mode changed"),
      true,
    );

    const link = await attachActivePage(panel, fixtureTab.tab, {mode: "project"});
    assert.equal(link.attachmentLabel, "Link");
    assert.equal(link.attachmentTitle, ALPHA_TITLE);

    const beforeProject = (await snapshot(panel)).assistantMessages;
    await setPrompt(panel, "Project isolation [tool]");
    await waitFor("project send enabled", async () => !(await snapshot(panel)).sendDisabled, 5_000);
    await click(panel, "send");
    const projectDone = await waitForAssistant(panel, {
      beforeAssistant: beforeProject,
      expectText: "PROJECT_TOOL_OUTPUT_27",
    });
    assert.equal(projectDone.approvals, false, "project mode must not render an approval tray");
    assert.equal(projectDone.toolCount > 0, true, "project tool events did not render");
    assert.equal(projectDone.transcript.includes("Tool: Bash"), true);
    assert.equal(projectDone.footerText.includes("Done"), true);
    const sessionProject = projectDone.footerSessionId;
    assert.ok(sessionProject);
    assert.equal(projectDone.footerCommand, `cd ${shellQuote(projectA)} && cake --resume ${shellQuote(sessionProject)}`);
    await copyButtonCheck(panel, ".session-footer .session-copy", projectDone.footerCommand, "project resume command");

    const projectRecord = turnRecords().find((record) => record.stdin.includes("Project isolation"));
    assert.ok(projectRecord);
    assert.equal(projectRecord.cwd, projectA);
    assert.equal(projectRecord.argv.includes("--no-tools"), false);
    assert.equal(projectRecord.argv.includes("--no-skills"), false);
    assert.equal(projectRecord.argv.includes("--no-project-config"), false);
    assert.equal(projectRecord.argv.includes("--resume"), false);
    assert.equal(projectRecord.stdin.includes(PAGE_TEXT_SECRET), false);
    assert.equal(projectRecord.stdin.includes(PAGE_SELECTION_SECRET), false);
    const projectBlock = parsePageBlock(projectRecord.stdin);
    assert.equal(projectBlock?.kind, "page");
    assert.equal(projectBlock.value.url, fixture.url("/alpha?window=main"));
    assert.equal(projectBlock.value.title, ALPHA_TITLE);
    assert.equal(projectBlock.value.text, "");
    assert.equal(projectBlock.value.selection || "", "");
    assertArgumentPolicy([projectRecord]);
    assertAbsent(historyText(), [PAGE_TEXT_SECRET, PAGE_SELECTION_SECRET], "history.jsonl after project turn");

    await setWorkspace(panel, projectB);
    const switchedB = await snapshot(panel);
    assert.equal(switchedB.attachmentChipHidden, true, "workspace change must clear project links");
    assert.equal(switchedB.attachmentNote.includes("Attachments cleared because the workspace or mode changed"), true);
    assert.equal(switchedB.authorityPath, projectB);
    assert.equal(switchedB.authorityName, projectNameB);
    const projectBTurn = await runTurn(panel, "Project B fresh workspace 27", {
      expectText: expectedProjectAnswer("Project B fresh workspace 27"),
    });
    assert.equal(projectBTurn.footerSessionId === sessionProject, false, "workspace change must clear the live session id");
    const projectBRecord = turnRecords().find((record) => record.stdin.includes("Project B fresh workspace"));
    assert.ok(projectBRecord);
    assert.equal(projectBRecord.cwd, projectB);
    assert.equal(projectBRecord.argv.includes("--resume"), false);
    assert.equal(projectBRecord.argv.includes("--no-tools"), false);

    await setWorkspace(panel, "");
    const backToPage = await snapshot(panel);
    assert.equal(backToPage.authorityMode, "No tools · no project config");
    assert.equal(backToPage.workspaceMode, "Page only");
    assert.equal(backToPage.approvals, false);
    note("Isolation: page flags/page text and project flags/links stayed separated across workspace/mode changes");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Rejected drafts: preservation, edit, retry, and redaction");
  try {
    await attachActivePage(panel, fixtureTab.tab, {mode: "page"});
    const rejectedPrompt = "Rejected draft 日本語";
    const beforeRecords = turnRecords().length;
    const historyBefore = maxHistorySeq();
    await setPrompt(panel, rejectedPrompt);
    await waitFor("rejected send enabled", async () => !(await snapshot(panel)).sendDisabled, 5_000);
    const envPath = join(stateDir, "env");
    chmodSync(envPath, 0o644);
    await click(panel, "send");
    const rejected = await waitFor("rejected submission", async () => {
      const value = await snapshot(panel);
      return value.localSubmissions.some((entry) => entry.state === "rejected") ? value : false;
    }, 15_000);
    const rejectedEntry = rejected.localSubmissions.find((entry) => entry.state === "rejected");
    assert.equal(rejectedEntry.text.includes(rejectedPrompt), true);
    assert.equal(rejectedEntry.text.includes("Rejected:"), true);
    assert.equal(rejectedEntry.actions.some((action) => action.action === "retry"), true);
    assert.equal(rejectedEntry.actions.some((action) => action.action === "edit"), true);
    assert.equal(rejectedEntry.actions.some((action) => action.action === "dismiss"), true);
    assert.equal(rejected.errorHidden, false);
    assert.equal(rejected.errorText, "Cake's environment needs attention.");
    assert.equal(rejected.errorDetailText.includes("private environment file"), true);
    assert.equal(rejected.errorDetailText.includes("cake-chrome-host doctor"), true);
    assert.equal(rejected.errorAction, "Open Settings");
    assert.equal(rejected.errorCopyCommand, "cake-chrome-host doctor");
    assert.equal(rejected.promptValue, rejectedPrompt, "rejected draft prompt must stay in the composer");
    assert.equal(rejected.attachmentChipHidden, false, "rejected draft attachment must stay in the composer");
    assert.equal(rejected.stopHidden, true);
    assert.equal(turnRecords().length, beforeRecords, "Cake must not start for a rejected draft");
    assert.equal(maxHistorySeq(), historyBefore, "rejected drafts must not enter history");
    assertAbsent(historyText(), [rejectedPrompt], "history.jsonl after rejection");

    await setPrompt(panel, "Newer draft");
    await delay(50);
    const withNewer = await snapshot(panel);
    const editAction = withNewer.localSubmissions[0].actions.find((action) => action.action === "edit");
    assert.equal(editAction.disabled, true, "Edit must be disabled when a newer draft is present");
    assert.equal(editAction.title.includes("newer draft"), true);
    await clickSelector(panel, '#transcript .local-submission[data-state="rejected"] [data-action="edit"]');
    assert.equal((await snapshot(panel)).promptValue, "Newer draft");
    await setPrompt(panel, "");
    await clickSelector(panel, '#transcript .local-submission[data-state="rejected"] [data-action="edit"]');
    const restored = await snapshot(panel);
    assert.equal(restored.promptValue, rejectedPrompt, "Edit did not restore the rejected prompt");
    assert.equal(restored.attachmentChipHidden, false);

    chmodSync(envPath, 0o600);
    await clickSelector(panel, '#transcript .local-submission[data-state="rejected"] [data-action="retry"]');
    const retried = await waitForAssistant(panel, {
      beforeAssistant: 0,
      expectText: expectedDefaultAnswer(rejectedPrompt),
    });
    assert.equal(retried.localSubmissions.length, 0, "retried submission was not promoted");
    assert.equal(retried.errorHidden, true);
    const retriedRecord = turnRecords().find((record) => record.stdin.includes(rejectedPrompt));
    assert.ok(retriedRecord, "Retry did not reach Cake");
    assert.equal(retriedRecord.stdin.includes(PAGE_TEXT_SECRET), true, "Retry lost the attached page snapshot");
    assert.equal(retriedRecord.argv.includes("--no-tools"), true);
    assertContains(historyText(), [rejectedPrompt], "history.jsonl accepted retry");
    assertAbsent(historyText(), [PAGE_TEXT_SECRET, PAGE_SELECTION_SECRET], "history.jsonl retry page data");
    note("Rejected draft: preserved, Edit honored a newer draft, Retry resent with its attachment snapshot");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Missing credential and completion failure sanitization");
  try {
    await click(panel, "new-session");
    await waitFor("new session before credential test", async () => {
      const value = await snapshot(panel);
      return value.userMessages === 0 && value.assistantMessages === 0 && value.status === "Connected";
    }, 5_000);
    const credentialPrompt = "Credential failure check [missing-credential]";
    await sendPrompt(panel, credentialPrompt);
    const failed = await waitForError(panel, "A provider credential is missing", {timeout: 20_000});
    assert.equal(failed.transcript.includes("Cake failed"), true);
    assert.equal(failed.localSubmissions.length, 0, "accepted turn failures must not show retry controls");
    assertAbsent(failed.transcript, [MISSING_PROVIDER_NAME, RAW_STDERR_SECRET], "error transcript");
    assertAbsent(failed.errorText + failed.errorDetailText, [MISSING_PROVIDER_NAME, RAW_STDERR_SECRET], "error surface");
    const failureHistory = historyText();
    assertAbsent(failureHistory, [MISSING_PROVIDER_NAME, RAW_STDERR_SECRET, ENV_SECRET_VALUE], "history.jsonl credential failure");
    assertContains(failureHistory, ["A provider credential is missing"], "history.jsonl safe credential error");
    const rawLog = hostLogText();
    assertContains(rawLog, [MISSING_PROVIDER_NAME], "host.log raw missing credential detail");
    assertAbsent(rawLog, [ENV_SECRET_VALUE], "host.log secret value");
    await click(panel, "error-dismiss");

    const completionPrompt = "Completion failure check [failed]";
    await sendPrompt(panel, completionPrompt);
    const failedCompletion = await waitForError(panel, "Cake reported an error while running this turn", {timeout: 20_000});
    assert.equal(failedCompletion.transcript.includes("Cake finished with error"), true);
    assert.equal(failedCompletion.localSubmissions.length, 0, "accepted completion failures must not show retry controls");
    assertAbsent(failedCompletion.transcript, [RAW_COMPLETION_SECRET], "completion error transcript");
    assertAbsent(failedCompletion.errorText + failedCompletion.errorDetailText, [RAW_COMPLETION_SECRET], "completion error surface");
    const completionHistory = historyText();
    assertAbsent(completionHistory, [RAW_COMPLETION_SECRET], "history.jsonl completion failure");
    assertContains(completionHistory, ["Cake reported an error while running this turn"], "history.jsonl safe completion error");
    assertContains(hostLogText(), [RAW_COMPLETION_SECRET], "host.log raw completion error detail");
    await click(panel, "error-dismiss");
    note("Failure sanitization: missing-credential stderr and raw completion errors stay in host.log; extension and history only see safe messages");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("History restore, read-only handoff, and workspace-scoped sessions");
  try {
    await openHistory(panel, FIXTURE_SESSION_PAGE);
    const pageHistory = await snapshot(panel);
    assert.equal(pageHistory.sessionOptions.some((option) => option.value === FIXTURE_SESSION_PAGE), true);
    assert.equal(pageHistory.sessionOptions.some((option) => option.value === FIXTURE_SESSION_PROJECT), false);
    assert.equal(pageHistory.sessionsNote.includes("page-only workspace"), true);
    await click(panel, "history-close");

    await setWorkspace(panel, projectA);
    await openHistory(panel, FIXTURE_SESSION_PROJECT);
    const projectHistory = await snapshot(panel);
    assert.equal(projectHistory.sessionOptions.some((option) => option.value === FIXTURE_SESSION_PAGE), false);
    assert.equal(projectHistory.sessionsNote.includes("this project"), true);
    const loaded = await loadHistorySession(panel, FIXTURE_SESSION_PROJECT, "Stored project answer — 復元 ✅");
    assert.equal(loaded.transcript.includes("Stored project question — 日本語"), true);
    assert.equal(loaded.transcript.includes("Bash"), true);
    assert.equal(loaded.toolText.includes("stored tool output"), true);
    assertAbsent(loaded.transcript, [SESSION_META_SECRET, PROMPT_CONTEXT_SECRET, REASONING_SECRET], "history transcript");
    const expectedHistoryCommand = `cd ${shellQuote(projectA)} && cake --resume ${shellQuote(FIXTURE_SESSION_PROJECT)}`;
    assert.equal(loaded.historyCommand, expectedHistoryCommand);
    await copyAndVerify(panel, "#history-copy", expectedHistoryCommand);
    const replayRecords = fakeCakeRecords().filter((record) => record.mode === "replay");
    assert.equal(replayRecords.length, 1);
    assert.equal(replayRecords[0].cwd, projectA);
    assert.deepEqual(replayRecords[0].argv, ["--output-format", "stream-json", "replay", FIXTURE_SESSION_PROJECT]);
    const historyWithReplay = historyText();
    assertContains(historyWithReplay, [
      "session.replay.started",
      "session.message",
      "session.tool_call",
      "session.tool_output",
      "session.replay.completed",
      "Stored project answer — 復元 ✅",
    ], "history.jsonl replay");
    assertAbsent(historyWithReplay, [
      SESSION_META_SECRET,
      PROMPT_CONTEXT_SECRET,
      REASONING_SECRET,
      PAGE_TEXT_SECRET,
      PAGE_SELECTION_SECRET,
    ], "history.jsonl replay redaction");

    await cdp.send("Page.reload", {}, panel.sessionId);
    const restored = await waitFor("history restored after panel reload", async () => {
      try {
        const value = await snapshot(panel);
        if (
          value.status === "Connected" &&
          !value.historyBannerHidden &&
          value.transcript.includes("Stored project answer — 復元 ✅") &&
          value.composerDisplay === "none"
        ) {
          return value;
        }
      } catch {
        // The execution context is replaced during reload.
      }
      return false;
    }, 30_000);
    assert.equal(restored.historyNewFocused, true);
    assert.equal(fakeCakeRecords().filter((record) => record.mode === "replay").length, 1, "panel reload replayed Cake instead of host history");
    await click(panel, "history-new");
    await waitFor("composer restored after history", async () => {
      const value = await snapshot(panel);
      return value.historyBannerHidden &&
        value.composerDisplay !== "none" &&
        value.userMessages === 0 &&
        value.transcript.includes("New project session")
        ? value
        : false;
    }, 5_000);
    note("History: workspace-scoped list, read-only replay, Unicode/tool restore, reload, and New session handoff");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Reconnect during an active slow turn");
  try {
    await setWorkspace(panel, "");
    const reconnectPrompt = "[slow:5000] reconnect marker 日本語";
    const before = await sendPrompt(panel, reconnectPrompt);
    await waitFor("slow turn started", async () => {
      const value = await snapshot(panel);
      return value.status === "Streaming" && !value.stopHidden ? value : false;
    }, 15_000);
    // Markdown deltas render on requestAnimationFrame, which Chrome pauses
    // while the window is occluded (for example under Xvfb or a background
    // desktop). Wait on the host's sequenced stream instead so the reload hits
    // an active turn deterministically.
    await waitFor("slow turn streaming", async () => {
      const delta = historyEntries().find((entry) => {
        const event = entry.event || entry;
        return event.type === "assistant.delta" &&
          String(event.text || "").includes("Slow chunk 1/");
      });
      return delta || false;
    }, 10_000);
    await cdp.send("Page.reload", {}, panel.sessionId);
    const completed = await waitForAssistant(panel, {
      beforeAssistant: before.assistantMessages,
      expectText: "SLOW_DONE_27",
      timeout: 30_000,
    });
    assert.equal(completed.userMessages, 1, "reconnect duplicated the user prompt");
    assert.equal(completed.assistantMessages, 1, "reconnect duplicated the assistant answer");
    assert.equal(completed.transcript.includes(reconnectPrompt), true);
    assert.equal(completed.status, "Connected");
    const reconnectRecords = turnRecords().filter((record) => record.stdin.includes("reconnect marker"));
    assert.equal(reconnectRecords.length, 1, "reconnect retried Cake");
    assertArgumentPolicy([reconnectRecords[0]]);
    note("Reconnect: panel reload attached to the active turn, rebuilt the prompt once, and consumed the remaining stream");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Daemon restart: reconnect, replay, and sequence continuation");
  try {
    const oldPid = daemonPid();
    assert.equal(oldPid > 0, true, "daemon pid missing before restart");
    const oldMaxSeq = maxHistorySeq();
    const before = await snapshot(panel);
    const restarted = await stopDaemonAndWait();
    assert.equal(restarted, oldPid);
    await waitOffline(panel, 10_000);
    await waitConnected(panel, 30_000);
    const newPid = daemonPid();
    assert.equal(newPid > 0 && newPid !== oldPid, true, `daemon pid did not change: ${oldPid} -> ${newPid}`);
    await waitFor("daemon restart replay", async () => {
      const value = await snapshot(panel).catch(() => null);
      return value &&
        value.status === "Connected" &&
        value.assistantMessages === before.assistantMessages &&
        value.userMessages === before.userMessages &&
        value.transcript.includes("SLOW_DONE_27")
        ? value
        : false;
    }, 15_000);
    assert.equal(maxHistorySeq(), oldMaxSeq, "clean daemon restart must not append events");
    const afterRestart = await runTurn(panel, "After daemon restart 27");
    assert.equal(afterRestart.footerText.includes("Done"), true);
    assert.equal(maxHistorySeq() > oldMaxSeq, true, "sequence did not continue across daemon restart");
    const seqs = historyEntries().map((entry) => Number(entry.seq)).filter((value) => Number.isInteger(value));
    assert.equal(new Set(seqs).size, seqs.length, "history sequence numbers are not unique");
    assert.equal(historyEntries().every((entry, index) => index === 0 || entry.seq > historyEntries()[index - 1].seq), true);
    const newTurnRecord = turnRecords().find((record) => record.stdin.includes("After daemon restart 27"));
    assert.ok(newTurnRecord);
    assert.equal(newTurnRecord.cwd, pageWorkspace);
    note(`Daemon restart: pid ${oldPid} -> ${newPid}, history replayed, next seq continued past ${oldMaxSeq}`);
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Multiple windows: per-window state, remote busy, history access");
  try {
    const windowTwoTab = await createTab(fixture.url("/window-two"), {newWindow: true});
    const existing = new Set((await listPanelTargets(cdp)).map((target) => target.targetId));
    const panelTwo = await openPanelForTab(cdp, unpackedId, windowTwoTab.tab, existing, "second");
    assert.ok(panelTwo.windowId > 0 && panelTwo.windowId !== panel.windowId, "second panel reused the first window id");

    await setWorkspace(panel, "");
    await setWorkspace(panelTwo, projectB);
    const firstBefore = await snapshot(panel);
    assert.equal(firstBefore.workspaceValue, "");
    assert.equal(firstBefore.authorityMode.includes("No tools"), true);
    const secondBefore = await snapshot(panelTwo);
    assert.equal(secondBefore.workspaceValue, projectB);
    assert.equal(secondBefore.authorityPath, projectB);

    const sessionStoreFirst = await panel.evaluate("chrome.storage.session.get(null)");
    const sessionStoreSecond = await panelTwo.evaluate("chrome.storage.session.get(null)");
    const conversationKeyFirst = `conversation:${panel.windowId}`;
    const conversationKeySecond = `conversation:${panelTwo.windowId}`;
    assert.ok(sessionStoreFirst[conversationKeyFirst], "first window conversation id missing");
    assert.ok(sessionStoreSecond[conversationKeySecond], "second window conversation id missing");
    assert.notEqual(sessionStoreFirst[conversationKeyFirst], sessionStoreSecond[conversationKeySecond]);
    assert.equal(sessionStoreFirst[`workspace:${panel.windowId}`], "");
    assert.equal(sessionStoreSecond[`workspace:${panelTwo.windowId}`], projectB);

    const busyPrompt = "[slow:4000] multiwindow busy 日本語";
    const busyBefore = await snapshot(panelTwo);
    await sendPrompt(panelTwo, busyPrompt);
    await waitFor("second window streaming", async () => {
      const value = await snapshot(panelTwo);
      return value.status === "Streaming" && !value.stopHidden ? value : false;
    }, 15_000);
    const firstBusy = await waitFor("first window remote busy", async () => {
      const value = await snapshot(panel);
      return value.remoteBusy ? value : false;
    }, 10_000);
    assert.equal(firstBusy.remoteBusyText.includes("Cake is running in another window."), true);
    assert.equal(firstBusy.sendDisabled, true);
    assert.equal(firstBusy.sendNote.includes("Cake is running in another window."), true);
    assert.equal(firstBusy.stopHidden, true, "a different window must not expose Stop");
    assert.equal(firstBusy.workspaceDisabled, false, "workspace controls stay usable while another window runs");
    assert.equal(firstBusy.transcript.includes("multiwindow busy"), false);

    const firstHistory = await openHistory(panel, FIXTURE_SESSION_PAGE);
    assert.equal(firstHistory.sessionOptions.some((option) => option.value === FIXTURE_SESSION_PROJECT), false);
    assert.equal(firstHistory.sessionsNote.includes("Cake is running in another window"), true);
    assert.equal(firstHistory.loadSessionDisabled, true);
    await click(panel, "history-close");

    const secondDone = await waitForAssistant(panelTwo, {
      beforeAssistant: busyBefore.assistantMessages,
      expectText: "SLOW_DONE_27",
      timeout: 20_000,
    });
    assert.equal(secondDone.transcript.includes(busyPrompt), true);
    const cleared = await waitFor("first window remote busy cleared", async () => {
      const value = await snapshot(panel);
      return !value.remoteBusy && !value.sendNote.includes("Cake is running in another window.") ? value : false;
    }, 10_000);
    assert.equal(cleared.transcript.includes("SLOW_DONE_27"), false, "events leaked between windows");
    const busyRecord = turnRecords().find((record) => record.stdin.includes("multiwindow busy"));
    assert.ok(busyRecord);
    assert.equal(busyRecord.cwd, projectB);
    note("Multiple windows: independent workspace/conversation state, remote busy, and page-mode history remained scoped");
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);

  currentStep = step("Final redaction sweep across history, logs, and fake Cake records");
  try {
    const history = historyText();
    const log = hostLogText();
    const secretMarkers = [
      PAGE_TEXT_SECRET,
      PAGE_SELECTION_SECRET,
      ENV_SECRET_VALUE,
      ENV_SECRET_NAME,
      RETIRED_APPROVAL_VALUE,
      RETIRED_APPROVAL_NAME,
      SESSION_META_SECRET,
      PROMPT_CONTEXT_SECRET,
      REASONING_SECRET,
      MISSING_PROVIDER_NAME,
      RAW_STDERR_SECRET,
      RAW_COMPLETION_SECRET,
    ];
    assertAbsent(history, secretMarkers, "history.jsonl final redaction");
    assertAbsent(log, [
      PAGE_TEXT_SECRET,
      PAGE_SELECTION_SECRET,
      ENV_SECRET_VALUE,
      RETIRED_APPROVAL_VALUE,
      SESSION_META_SECRET,
      PROMPT_CONTEXT_SECRET,
      REASONING_SECRET,
    ], "host.log final redaction");
    assertAbsent(log, [fixture.url("/alpha?window=main"), ALPHA_TITLE], "host.log page data");
    const local = await panel.evaluate("chrome.storage.local.get(null).then((values) => JSON.stringify(values))");
    assertAbsent(local, secretMarkers, "chrome.storage.local final redaction");
    const records = fakeCakeRecords();
    const turns = records.filter((record) => record.mode === "turn");
    assert.ok(turns.length >= 5, "fake Cake did not record enough turns");
    for (const record of turns) {
      assert.equal(record.env[ENV_SECRET_NAME], ENV_SECRET_VALUE, "fake Cake did not receive the private env value");
      assert.equal(Object.hasOwn(record.env, RETIRED_APPROVAL_NAME), false, "retired approval variable reached Cake");
    }
    for (const record of records) {
      assert.equal(Object.hasOwn(record.env || {}, RETIRED_APPROVAL_NAME), false, "retired approval variable reached Cake");
    }
    assertArgumentPolicy(records);
    const eventTypes = new Set(historyEventTypes());
    for (const expectedType of [
      "turn.accepted",
      "turn.started",
      "assistant.delta",
      "assistant.message",
      "tool.call",
      "tool.output",
      "turn.completed",
      "turn.failed",
      "session.replay.started",
      "session.message",
      "session.tool_call",
      "session.tool_output",
      "session.replay.completed",
    ]) {
      assert.equal(eventTypes.has(expectedType), true, `history is missing event type ${expectedType}`);
    }
    assert.equal(fileMode(join(stateDir, "history.jsonl")), 0o600);
    assert.equal(fileMode(stateDir), 0o700);
    assert.equal(fileMode(join(stateDir, "env")), 0o600);
    note(`Final redaction: ${turns.length} recorded fake-Cake turns, ${historyEntries().length} history records, no secret/page data leaked`);
  } catch (error) {
    fail(currentStep, error);
    throw error;
  }
  pass(currentStep);
}

async function runPickerScenario(projectA, chromePath) {
  const extensionId = unpackedExtensionId(pickerExtensionDir);
  const picker = await connectCdp(
    chromePath,
    pickerExtensionDir,
    pickerProfileDir,
    stateDir,
    pickerLogPath,
    pickerLauncherDir,
  );
  pickerHandle = picker.handle;
  pickerCdp = picker.connection;
  assert.equal(picker.extensionId, extensionId);

  const originalCdp = cdp;
  cdp = pickerCdp;
  try {
    const alphaUrl = fixture.url("/alpha?picker=1");
    const betaUrl = fixture.url("/beta?picker=1");
    const alphaTab = await createTab(alphaUrl);
    const initialTargets = await cdp.send("Target.getTargets");
    const blank = (initialTargets.targetInfos || []).find((target) => target.type === "page" && target.url === "about:blank");
    if (blank && blank.targetId !== alphaTab.created.targetId) {
      await cdp.send("Target.closeTarget", {targetId: blank.targetId}).catch(() => {});
    }
    const betaTab = await createTab(betaUrl);
    const duplicateTab = await createTab(alphaUrl);
    const large1 = await createTab(fixture.url("/large1?picker=1"));
    const large2 = await createTab(fixture.url("/large2?picker=1"));
    const large3 = await createTab(fixture.url("/large3?picker=1"));
    const group1 = await createTab(fixture.url("/group1?picker=1"));
    const group2 = await createTab(fixture.url("/group2?picker=1"));
    const discarded = await createTab(fixture.url("/discarded?picker=1"));
    const restricted = await createTab("chrome://settings/");
    const optionsTab = await createTab(`chrome-extension://${extensionId}/options.html`);
    const windowTwoTab = await createTab(fixture.url("/window-two-picker"), {newWindow: true});
    // The picker snapshots chrome.tabs.query when it opens, so wait for every
    // HTTP fixture tab to commit and finish loading before opening it.
    for (const opened of [alphaTab, betaTab, duplicateTab, large1, large2, large3, group1, group2, discarded, windowTwoTab]) {
      await waitForPageTargetLoaded(opened.created.targetId, opened.url, pickerCdp);
    }
    await activateTab(alphaTab.tab);

    const panel = await openPanelForTab(pickerCdp, extensionId, alphaTab.tab, new Set(), "picker");
    note(`Picker window ${panel.windowId}: test manifest permissions loaded`);

    let current = step("Picker: optional-permission deny and allow branches");
    try {
      await panel.evaluate(panelExpression(`
        window.__integrationOriginalPermissionRequest = chrome.permissions.request;
        window.__integrationDeny = true;
        chrome.permissions.request = () => Promise.resolve(false);
        return true;
      `));
      await click(panel, "attach-pages");
      const denied = await waitFor("permission denial error", async () => {
        const value = await snapshot(panel);
        return !value.errorHidden && value.errorText.includes("Chrome did not grant access to tab titles and groups")
          ? value
          : false;
      }, 5_000);
      assert.equal(denied.tabsDialogOpen, false);
      await click(panel, "error-dismiss");
      await panel.evaluate(panelExpression(`
        window.__integrationPermissionCalls = [];
        chrome.permissions.request = (options) => {
          window.__integrationPermissionCalls.push(options);
          return window.__integrationOriginalPermissionRequest.call(chrome.permissions, options);
        };
        return true;
      `));
      await click(panel, "attach-pages");
      await waitPickerReady(panel, "Attach pages");
      const calls = await panel.evaluate("window.__integrationPermissionCalls");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].permissions.includes("tabGroups"), true);
      assert.equal(calls[0].origins.includes("http://*/*"), true);
      assert.equal(calls[0].origins.includes("https://*/*"), true);
      note("Picker permissions: denied branch showed guidance; granted test manifest opened without a prompt");
    } catch (error) {
      fail(current, error);
      throw error;
    }
    pass(current);

    current = step("Picker matrix: windows, groups, restricted/discarded tabs, duplicates, search");
    try {
      const initial = await snapshot(panel);
      assert.equal(initial.tabsHeading, "Attach pages");
      assert.equal(initial.tabsScope, "window");
      const pickerTabs = await panel.evaluate("chrome.tabs.query({}).then((tabs) => tabs.map((tab) => ({id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || ''})))");
      const windowIds = [...new Set(pickerTabs.map((tab) => tab.windowId))];
      assert.equal(windowIds.includes(panel.windowId), true);
      const secondWindowId = windowIds.find((id) => id !== panel.windowId);
      assert.ok(Number.isInteger(secondWindowId), "second picker window was not created");

      // Group two tabs and name the group.
      const ids = (needle) => pickerTabs.find((tab) => tab.url.includes(needle) && tab.windowId === panel.windowId)?.id;
      await panel.evaluate(panelExpression(`
        const first = ${JSON.stringify(ids("/group1?picker=1"))};
        const second = ${JSON.stringify(ids("/group2?picker=1"))};
        return chrome.tabs.group({tabIds: [first, second]}).then((groupId) =>
          chrome.tabGroups.update(groupId, {title: "Research", color: "blue"}).then(() => ({groupId}))
        );
      `));
      // Discard a real background tab if the API allows it; otherwise mark it in
      // the query result for the eligibility branch.
      const discardResult = await panel.evaluate(panelExpression(`
        return chrome.tabs.query({}).then((tabs) => {
          const tab = tabs.find((item) => String(item.url || '').includes('/discarded?picker=1'));
          if (!tab) return {ok: false, reason: 'missing'};
          return chrome.tabs.discard(tab.id).then(() => ({ok: true}), (error) => ({ok: false, reason: String(error)}));
        });
      `));
      if (!discardResult.ok) {
        await panel.evaluate(panelExpression(`
          window.__integrationOriginalTabsQuery = chrome.tabs.query;
          chrome.tabs.query = (...args) => window.__integrationOriginalTabsQuery.apply(chrome.tabs, args).then((tabs) =>
            tabs.map((tab) => String(tab.url || '').includes('/discarded?picker=1')
              ? {...tab, discarded: true}
              : tab)
          );
          return true;
        `));
        note(`Real tabs.discard unavailable (${discardResult.reason}); marked the fixture tab discarded for the picker row`);
      }

      // Close and reopen the picker so it re-queries tabs, groups, and discard state.
      await panel.evaluate(panelExpression(`
        const dialog = document.getElementById('tabs-dialog');
        if (dialog.open) dialog.close();
        return true;
      `));
      await click(panel, "attach-pages");
      await waitPickerReady(panel, "Attach pages");

      const matrix = await panel.evaluate(panelExpression(`
        const rows = Array.from(document.querySelectorAll('#tabs-list .tab-row')).map((row) => {
          const checkbox = row.querySelector('input[type=checkbox]');
          return {
            tabId: checkbox?.dataset.tabId || "",
            eligible: row.dataset.eligible === "true",
            text: row.innerText || "",
            checked: Boolean(checkbox?.checked),
            disabled: Boolean(checkbox?.disabled),
            title: row.querySelector('.tab-title')?.textContent || "",
            detail: row.querySelector('.tab-url, .tab-reason')?.textContent || "",
          };
        });
        const groups = Array.from(document.querySelectorAll('#tabs-list .tab-group')).map((group) => ({
          title: group.querySelector('.tab-group-title')?.textContent || "",
          select: Boolean(group.querySelector('.tab-group-select')),
        }));
        const windows = Array.from(document.querySelectorAll('#tabs-list .tab-window-head')).map((node) => node.textContent || "");
        return {rows, groups, windows, note: document.getElementById('tabs-note')?.textContent || "", count: document.getElementById('tabs-count')?.textContent || ""};
      `));
      assert.equal(matrix.windows.length, 1);
      assert.equal(matrix.windows[0], "This window");
      assert.equal(matrix.groups.some((group) => group.title === "Research" && group.select), true);
      // Chrome withholds chrome:// URLs without the tabs permission (which the
      // extension intentionally does not request), so the restricted Settings
      // tab shows the no-access eligibility branch.
      const restrictedRow = matrix.rows.find((row) => row.detail === "No URL access");
      assert.ok(restrictedRow, `restricted chrome://settings row missing: ${JSON.stringify(matrix.rows)}`);
      assert.equal(restrictedRow.eligible, false);
      assert.equal(restrictedRow.disabled, true);
      assert.equal(restrictedRow.title, "Untitled page");
      const extensionRow = matrix.rows.find((row) => row.detail === "Extension page");
      assert.ok(extensionRow, `extension options row missing: ${JSON.stringify(matrix.rows)}`);
      assert.equal(extensionRow.eligible, false);
      const discardedRow = matrix.rows.find((row) => row.text.includes("Discarded Page"));
      assert.ok(discardedRow, "discarded row missing");
      assert.equal(discardedRow.eligible, false);
      assert.equal(discardedRow.detail, "Discarded tab");
      assert.equal(matrix.rows.filter((row) => row.title === ALPHA_TITLE).length, 1, "duplicate URL was not collapsed");
      assert.equal(matrix.rows.filter((row) => row.checked && row.eligible).length, 1, "active tab was not preselected");
      assert.equal(matrix.groups.some((group) => group.title === "Research"), true);

      await panel.evaluate(panelExpression(`
        const search = document.getElementById('tabs-search');
        search.value = 'Beta';
        search.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      `));
      const filtered = await waitFor("picker search filter", async () => {
        const rows = await panel.evaluate(panelExpression(`
          return Array.from(document.querySelectorAll('#tabs-list .tab-row')).map((row) => row.innerText || "");
        `));
        return rows.length ? rows : false;
      }, 5_000).catch(async (error) => {
        const debug = await panel.evaluate(panelExpression(`
          const search = document.getElementById('tabs-search');
          const scope = document.getElementById('tabs-scope');
          const list = document.getElementById('tabs-list');
          return chrome.tabs.query({}).then((tabs) => chrome.windows.getCurrent().then((win) => ({
            search: search ? search.value : null,
            scope: scope ? scope.value : null,
            listText: (list && list.innerText || "").slice(0, 1000),
            currentWindowId: win && Number.isInteger(win.id) ? win.id : null,
            tabs: tabs.map((tab) => ({
              id: tab.id,
              windowId: tab.windowId,
              active: Boolean(tab.active),
              discarded: Boolean(tab.discarded),
              status: tab.status || "",
              title: tab.title || "",
              url: tab.url || "",
              pendingUrl: tab.pendingUrl || "",
            })),
          })));
        `));
        error.message += ` rows=${JSON.stringify(matrix.rows.map((row) => ({tabId: row.tabId, title: row.title, detail: row.detail})))} debug=${JSON.stringify(debug)}`;
        throw error;
      });
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].includes("Beta"), true);
      await panel.evaluate(panelExpression(`
        const search = document.getElementById('tabs-search');
        search.value = '';
        search.dispatchEvent(new Event('input', {bubbles: true}));
        return true;
      `));

      await panel.evaluate(panelExpression(`
        const scope = document.getElementById('tabs-scope');
        scope.value = 'all';
        scope.dispatchEvent(new Event('change', {bubbles: true}));
        return true;
      `));
      const allWindows = await waitFor("all-windows picker", async () => {
        const value = await panel.evaluate(panelExpression(`
          return {
            windows: Array.from(document.querySelectorAll('#tabs-list .tab-window-head')).map((node) => node.textContent || ""),
            rows: Array.from(document.querySelectorAll('#tabs-list .tab-row')).map((row) => row.innerText || ""),
          };
        `));
        return value.windows.length >= 2 && value.rows.some((text) => text.includes("Window two fixture")) ? value : false;
      }, 5_000);
      assert.equal(allWindows.windows.some((label) => /^Window \d+$/.test(label)), true);
      await panel.evaluate(panelExpression(`
        const scope = document.getElementById('tabs-scope');
        scope.value = 'window';
        scope.dispatchEvent(new Event('change', {bubbles: true}));
        const clear = document.getElementById('tabs-clear');
        clear.click();
        return true;
      `));
      await panel.evaluate(panelExpression(`
        const button = document.querySelector('#tabs-list .tab-group-select');
        if (!button) throw new Error('group select button missing');
        button.click();
        return true;
      `));
      const groupSelected = await waitFor("group selection", async () => {
        const value = await snapshot(panel);
        return value.tabsCount === "2 / 10 selected" ? value : false;
      }, 5_000);
      assert.equal(groupSelected.tabsReadDisabled, false);
      await click(panel, "tabs-clear");
      note("Picker matrix: window/all-windows scope, group select, search, duplicates, and restricted/discarded rows verified");
    } catch (error) {
      fail(current, error);
      throw error;
    }
    pass(current);

    current = step("Picker budget and Trim to fit end-to-end");
    try {
      await panel.evaluate(panelExpression(`
        const rows = Array.from(document.querySelectorAll('#tabs-list .tab-row'));
        for (const title of ['Large Page One', 'Large Page Two', 'Large Page Three']) {
          const row = rows.find((item) => (item.querySelector('.tab-title')?.textContent || '') === title);
          if (!row) throw new Error('large row missing: ' + title);
          const checkbox = row.querySelector('input[type=checkbox]');
          if (!checkbox.checked) checkbox.click();
        }
        return true;
      `));
      const picked = await waitFor("three large pages selected", async () => {
        const value = await snapshot(panel);
        return value.tabsCount === "3 / 10 selected" && !value.tabsReadDisabled ? value : false;
      }, 5_000);
      assert.equal(picked.tabsReadText, "Read 3 pages");
      await click(panel, "tabs-read");
      const captured = await waitFor("large captured dialog", async () => {
        const value = await snapshot(panel);
        return value.capturedDialogOpen && value.capturedCardCount === 3 ? value : false;
      }, 15_000);
      const normalizedMeta = captured.capturedMeta.replaceAll(",", "");
      assert.equal(normalizedMeta.includes("180000 / 150000 text bytes"), true, normalizedMeta);
      assert.equal(normalizedMeta.includes("over budget"), true, normalizedMeta);
      assert.equal(captured.capturedSaveDisabled, true);
      assert.equal(captured.capturedTrimHidden, false);
      assert.equal(captured.capturedModeCount, 3);
      await click(panel, "captured-trim");
      const trimmed = await waitFor("trimmed attachment budget", async () => {
        const value = await snapshot(panel);
        return value.capturedDialogOpen &&
          value.capturedMeta.replaceAll(",", "").includes("150000 / 150000 text bytes") &&
          !value.capturedMeta.includes("over budget")
          ? value
          : false;
      }, 5_000);
      assert.equal(trimmed.capturedSaveDisabled, false);
      assert.equal(trimmed.capturedTrimHidden, true);
      await click(panel, "captured-save");
      const chip = await waitFor("three-page chip", async () => {
        const value = await snapshot(panel);
        return !value.attachmentChipHidden && !value.capturedDialogOpen && value.attachmentLabel === "Pages" ? value : false;
      }, 5_000);
      assert.equal(chip.attachmentTitle.includes("3 pages"), true);
      const budgetPrompt = "Budgeted pages 27 日本語";
      const budgetDone = await runTurn(panel, budgetPrompt);
      assert.equal(budgetDone.attachmentChipHidden, false);
      const budgetRecord = turnRecords().find((record) => record.stdin.includes("Budgeted pages 27"));
      assert.ok(budgetRecord);
      const budgetBlock = parsePageBlock(budgetRecord.stdin);
      assert.equal(budgetBlock?.kind, "pages");
      assert.equal(budgetBlock.value.length, 3);
      const lengths = budgetBlock.value.map((page) => Buffer.byteLength(page.text, "utf8"));
      assert.deepEqual(lengths, [60000, 60000, 30000]);
      assert.equal(lengths.reduce((sum, value) => sum + value, 0), 150000);
      assert.equal(budgetBlock.value.every((page) => !("tabId" in page) && !("windowId" in page) && !("groupId" in page)), true);
      await click(panel, "detach");
      await waitFor("budget attachments removed", async () => (await snapshot(panel)).attachmentChipHidden, 5_000);
      note("Picker budget: 180,000 bytes blocked, Trim to fit clipped page 3 to 30,000, Cake received exactly 150,000 bytes");
    } catch (error) {
      fail(current, error);
      throw error;
    }
    pass(current);

    current = step("Picker project-mode link capture");
    try {
      await setWorkspace(panel, projectA);
      await click(panel, "attach-pages");
      await waitPickerReady(panel, "Attach links");
      await panel.evaluate(panelExpression(`
        document.getElementById('tabs-clear').click();
        const rows = Array.from(document.querySelectorAll('#tabs-list .tab-row'));
        for (const title of [${JSON.stringify(ALPHA_TITLE)}, ${JSON.stringify(BETA_TITLE)}]) {
          const row = rows.find((item) => (item.querySelector('.tab-title')?.textContent || '') === title);
          if (!row) throw new Error('link row missing: ' + title);
          const checkbox = row.querySelector('input[type=checkbox]');
          if (!checkbox.checked) checkbox.click();
        }
        return true;
      `));
      const pickedLinks = await waitFor("two project links selected", async () => {
        const value = await snapshot(panel);
        return value.tabsCount === "2 / 10 selected" && value.tabsReadText === "Attach 2 links" ? value : false;
      }, 5_000);
      assert.equal(pickedLinks.tabsReadDisabled, false);
      await click(panel, "tabs-read");
      const linkCaptured = await waitFor("captured project links", async () => {
        const value = await snapshot(panel);
        return value.capturedDialogOpen && value.capturedHeading === "Attached links" ? value : false;
      }, 10_000);
      assert.equal(linkCaptured.capturedMeta.includes("URLs and titles only"), true);
      assert.equal(linkCaptured.capturedModeCount, 0, "project link preview must not show content modes");
      assert.equal(linkCaptured.capturedTrimHidden, true, "project link preview must not show Trim to fit");
      assert.equal(linkCaptured.capturedSaveText, "Use 2 links");
      await click(panel, "captured-save");
      const linkChip = await waitFor("project links chip", async () => {
        const value = await snapshot(panel);
        return !value.attachmentChipHidden && value.attachmentLabel === "Links" ? value : false;
      }, 5_000);
      assert.equal(linkChip.attachmentTitle.includes("2 links"), true);
      const linkPrompt = "Project picker links 27 日本語";
      const linkDone = await runTurn(panel, linkPrompt, {expectText: expectedProjectAnswer(linkPrompt)});
      assert.equal(linkDone.approvals, false);
      assert.equal(linkDone.toolCount > 0, true);
      const linkRecord = turnRecords().find((record) => record.stdin.includes("Project picker links 27"));
      assert.ok(linkRecord);
      assert.equal(linkRecord.cwd, projectA);
      assert.equal(linkRecord.argv.includes("--no-tools"), false);
      assert.equal(linkRecord.argv.includes("--resume"), false);
      assert.equal(linkRecord.stdin.includes(PAGE_TEXT_SECRET), false);
      assert.equal(linkRecord.stdin.includes(PAGE_SELECTION_SECRET), false);
      const linkBlock = parsePageBlock(linkRecord.stdin);
      assert.equal(linkBlock?.kind, "pages");
      assert.equal(linkBlock.value.length, 2);
      assert.deepEqual(linkBlock.value.map((page) => page.url), [alphaUrl, betaUrl]);
      assert.deepEqual(linkBlock.value.map((page) => page.title), [ALPHA_TITLE, BETA_TITLE]);
      assert.equal(linkBlock.value.every((page) => page.text === "" && !("selection" in page)), true);
      assert.equal(linkBlock.value.every((page) => !("tabId" in page) && !("windowId" in page) && !("groupId" in page)), true);
      note("Picker project mode: two tabs attached as URL-and-title links and sent with empty text");
    } catch (error) {
      fail(current, error);
      throw error;
    }
    pass(current);
  } finally {
    cdp = originalCdp;
  }
}

async function prepare() {
  rmSync(runDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  mkdirSync(profileDir, {recursive: true});
  mkdirSync(configDir, {recursive: true});
  mkdirSync(projectsDir, {recursive: true});
  mkdirSync(stateDir, {recursive: true});
  const pageWorkspace = prepareFakeCake();
  const {projectA, projectB} = await setupHost();
  fixture = await startHttpServer(serveFixture());
  note(`Fixture server: ${fixture.origin}`);
  return {projectA, projectB, pageWorkspace};
}

async function run() {
  const {projectA, projectB, pageWorkspace} = await prepare();
  const chromePath = await ensureChrome({browsersDir, note});
  writeNativeManifest({
    profileDir,
    hostBin,
    extensionId: unpackedExtensionId(extensionDir),
  });
  note(`Host: ${realpathSync(hostBin)}`);
  note(`Chrome for Testing: ${chromePath}`);
  const main = await connectCdp(
    chromePath,
    extensionDir,
    profileDir,
    stateDir,
    logPath,
    launcherDir,
  );
  mainHandle = main.handle;
  cdp = main.connection;
  unpackedId = main.extensionId;
  assert.equal(unpackedId, unpackedExtensionId(extensionDir));
  await cdp.send("Browser.grantPermissions", {
    origin: `chrome-extension://${unpackedId}`,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  }).catch((error) => note(`Clipboard permission grant skipped: ${oneLine(error.message)}`));

  await runMainScenario(projectA, projectB, pageWorkspace);
  await closeBrowser(cdp, mainHandle, profileDir, launcherDir);
  cdp = null;
  mainHandle = null;

  // Build a test-manifest copy for the picker matrix so Chrome can grant the
  // optional tabGroups/HTTP(S) permissions without a native prompt. The key is
  // unchanged, so the extension ID and native manifest stay the same.
  cpSync(extensionDir, pickerExtensionDir, {recursive: true});
  const manifestPath = join(pickerExtensionDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.permissions = [...new Set([...manifest.permissions, ...(manifest.optional_permissions || [])])];
  manifest.host_permissions = manifest.optional_host_permissions || [];
  delete manifest.optional_permissions;
  delete manifest.optional_host_permissions;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeNativeManifest({
    profileDir: pickerProfileDir,
    hostBin,
    extensionId: unpackedExtensionId(pickerExtensionDir),
  });
  await runPickerScenario(projectA, chromePath);
  await closeBrowser(pickerCdp, pickerHandle, pickerProfileDir, pickerLauncherDir);
  pickerCdp = null;
  pickerHandle = null;
  success = true;
}

let unpackedId = "";

async function cleanup() {
  if (cdp) {
    await closeBrowser(cdp, mainHandle, profileDir, launcherDir).catch((error) => note(`cleanup warning: ${error.message}`));
    cdp = null;
  }
  if (pickerCdp) {
    await closeBrowser(pickerCdp, pickerHandle, pickerProfileDir, pickerLauncherDir).catch((error) => note(`cleanup warning: ${error.message}`));
    pickerCdp = null;
  }
  if (process.platform === "darwin") {
    for (const [profile, launcher] of [
      [profileDir, launcherDir],
      [pickerProfileDir, pickerLauncherDir],
    ]) {
      if (processesForProfile(profile).length) {
        try {
          runLaunchServicesScript({
            launcherDir: launcher,
            script: `#!/bin/sh\npkill -f -- ${shellQuote(`--user-data-dir=${profile}`)} 2>/dev/null || true\n`,
            note,
          });
        } catch {
          // Best effort during cleanup.
        }
      }
    }
  }
  await forceStopDaemon().catch((error) => note(`cleanup warning: ${error.message}`));
  if (fixture) {
    await fixture.close().catch((error) => note(`cleanup warning: ${error.message}`));
  }
  const result = {
    suite: "cake-chrome deterministic browser integration",
    modelCalls: 0,
    passed: success,
    steps: steps.length,
    failedSteps: steps.filter((entry) => entry.status === "failed").length,
    browser: process.env.CHROME_FOR_TESTING || "Chrome for Testing",
    completedAt: new Date().toISOString(),
    results: steps,
  };
  writeLogs();
  mkdirSync(baseDir, {recursive: true});
  writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  if (success) {
    rmSync(runDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  } else {
    note(`Run directory kept for debugging: ${runDir}`);
  }
  note(`Integration log: ${integrationLogPath}`);
}

try {
  await run();
} catch (error) {
  note(`FAIL: ${error.message}`);
  if (error.stack) {
    note(error.stack);
  }
  process.exitCode = 1;
} finally {
  try {
    await cleanup();
  } catch (error) {
    note(`cleanup warning: ${error.message}`);
    process.exitCode = 1;
  }
  const failed = steps.filter((entry) => entry.status === "failed").length;
  if (success) {
    note(`PASS: ${steps.length} deterministic browser integration steps completed with no model calls`);
  } else {
    note(`FAILED: ${failed} of ${steps.length} deterministic browser integration steps failed`);
  }
  writeLogs();
}
