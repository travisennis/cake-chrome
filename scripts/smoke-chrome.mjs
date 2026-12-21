#!/usr/bin/env node
// Real Chrome for Testing smoke for the side panel. This is deliberately not
// part of `just ci`: it downloads a browser, launches a GUI Chrome, and asks a
// real model a question. On macOS it launches Chrome through LaunchServices so
// it can run inside Cake's sandbox; export the provider variables Cake needs
// first, or place them in the host private environment file.
import {execFileSync, spawn, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {createServer} from "node:http";
import {dirname, join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const smokeDir = resolve(process.env.CAKE_CHROME_SMOKE_DIR || join(root, ".smoke"));
const profileDir = join(smokeDir, "profile");
const stateDir = join(smokeDir, "state");
const configDir = join(smokeDir, "config");
const projectsDir = join(smokeDir, "projects-with-a-very-long-directory-name-for-narrow-panels");
const projectDir = join(projectsDir, "example-project");
const refreshProjectDir = join(projectsDir, "example-project-two");
const wrapperPath = join(smokeDir, "cake-wrapper");
const browsersDir = join(smokeDir, "browsers");
const launcherDir = join(smokeDir, "launcher");
const launcherScriptPath = join(launcherDir, "run.sh");
const launcherLogPath = join(launcherDir, "launcher.log");
const daemonStopLogPath = join(launcherDir, "daemon-stop.log");
const launcherAppPath = join(launcherDir, "CakeChromeSmoke.app");
const extensionDir = join(root, "dist", "extension");
const installedMode = process.env.CAKE_CHROME_SMOKE_INSTALLED === "1";
const hostBin = resolveHostBin();
const chromeLogPath = join(smokeDir, "chrome.log");
const smokeLogPath = join(smokeDir, "smoke.log");
const resultPath = join(smokeDir, "smoke-result.json");
const phrase = process.env.CAKE_CHROME_SMOKE_PHRASE || "walnut-orbit-42";
const question =
  "What is the verification phrase on this page? Answer with just the phrase.";
const longQuestion =
  "Write a detailed 1000-word explanation of how TCP congestion control works. " +
  "Do not stop after one sentence.";

const output = [];
let chrome;
let chromeLaunchMode = "direct";
let chromeLaunchStderr = "";
let cdp;
let server;
let chromeLogFd;
let success = false;

function resolveHostBin() {
  const explicit = process.env.CAKE_CHROME_SMOKE_HOST_BIN;
  if (explicit) {
    return resolve(explicit);
  }
  if (installedMode) {
    const home = process.env.HOME || "";
    if (!home) {
      throw new Error("CAKE_CHROME_SMOKE_INSTALLED needs HOME to locate ~/bin/cake-chrome-host");
    }
    return join(home, "bin", "cake-chrome-host");
  }
  return join(root, "dist", "cake-chrome-host");
}

function note(message) {
  const text = String(message);
  output.push(text);
  console.log(text);
}

function writeSmokeLog() {
  mkdirSync(smokeDir, {recursive: true});
  writeFileSync(smokeLogPath, `${output.join("\n")}\n`);
}

function tail(path, count = 30) {
  try {
    return readFileSync(path, "utf8").split("\n").slice(-count).join("\n");
  } catch {
    return "";
  }
}

function isExecutable(path) {
  try {
    const info = statSync(path);
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function findExecutable(name, candidates = []) {
  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) {
      return realpathSync(candidate);
    }
  }
  try {
    const path = execFileSync("which", [name], {encoding: "utf8"}).trim();
    return path && isExecutable(path) ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

function findChromeIn(directory) {
  if (!existsSync(directory)) {
    return null;
  }
  const found = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, {withFileTypes: true});
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() && isExecutable(path)) {
        if (entry.name === "Google Chrome for Testing" || entry.name === "chrome") {
          found.push(path);
        }
      }
    }
  };
  walk(directory);
  found.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  return found[0] || null;
}

async function ensureChrome() {
  if (process.env.CHROME_FOR_TESTING) {
    if (!isExecutable(process.env.CHROME_FOR_TESTING)) {
      throw new Error(`CHROME_FOR_TESTING is not executable: ${process.env.CHROME_FOR_TESTING}`);
    }
    return realpathSync(process.env.CHROME_FOR_TESTING);
  }
  const installed = findChromeIn(browsersDir);
  if (installed) {
    return realpathSync(installed);
  }
  if (process.env.CAKE_CHROME_SMOKE_NO_DOWNLOAD === "1") {
    throw new Error(
      `Chrome for Testing was not found under ${browsersDir}; unset CAKE_CHROME_SMOKE_NO_DOWNLOAD or set CHROME_FOR_TESTING`,
    );
  }
  note("Installing Chrome for Testing (one-time; this can take a minute)…");
  const result = spawnSync(
    "npx",
    ["--yes", "@puppeteer/browsers", "install", "chrome@stable", "--path", browsersDir],
    {stdio: "inherit"},
  );
  if (result.status !== 0) {
    throw new Error(`Chrome for Testing install failed with exit ${result.status}`);
  }
  const downloaded = findChromeIn(browsersDir);
  if (!downloaded) {
    throw new Error(`Chrome for Testing was installed but no executable was found under ${browsersDir}`);
  }
  return realpathSync(downloaded);
}

function resolveCake() {
  const home = process.env.HOME || "";
  return findExecutable("cake", [
    process.env.CAKE_BIN,
    home && join(home, "bin", "cake"),
    "/opt/homebrew/bin/cake",
    "/usr/local/bin/cake",
    "/usr/bin/cake",
  ]);
}

function unpackedExtensionId(extension) {
  const manifestPath = join(extension, "manifest.json");
  let key = "";
  try {
    key = JSON.parse(readFileSync(manifestPath, "utf8")).key || "";
  } catch {
    // Fall back to the directory-derived ID if the manifest is unavailable.
  }
  if (key) {
    const raw = Buffer.from(key, "base64");
    if (raw.length === 0) {
      throw new Error(`${manifestPath}: key is empty`);
    }
    const digest = createHash("sha256").update(raw).digest("hex").slice(0, 32);
    return [...digest].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
  }
  const absolute = realpathSync(extension);
  const digest = createHash("sha256").update(absolute).digest("hex").slice(0, 32);
  return [...digest].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
}

function commandFor(pid) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {encoding: "utf8"}).trim();
  } catch {
    // ps is unavailable under some sandboxes; pgrep exposes the same command.
  }
  try {
    const listing = execFileSync("pgrep", ["-fl", "."], {encoding: "utf8", maxBuffer: 16 << 20});
    for (const line of listing.split("\n")) {
      const match = line.match(/^\s*(\d+)\s+(.*)$/);
      if (match && Number(match[1]) === pid) {
        return match[2];
      }
    }
  } catch {
    // Neither process listing is available.
  }
  return "";
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function killAndWait(pid, label) {
  if (!isAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && isAlive(pid)) {
    await delay(100);
  }
  if (isAlive(pid)) {
    note(`${label} ${pid} did not stop; sending SIGKILL`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It exited between the check and the signal.
    }
  }
}

function stopPreviousChrome() {
  let listing = "";
  try {
    listing = execFileSync("ps", ["-axo", "pid=,command="], {encoding: "utf8", maxBuffer: 16 << 20});
  } catch {
    try {
      listing = execFileSync("pgrep", ["-fl", "."], {encoding: "utf8", maxBuffer: 16 << 20});
    } catch {
      return [];
    }
  }
  const pids = [];
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) {
      continue;
    }
    if (match[2].includes(`--user-data-dir=${profileDir}`)) {
      pids.push(Number(match[1]));
    }
  }
  return pids;
}

async function stopPreviousSmokeProcesses() {
  for (const pid of stopPreviousChrome()) {
    await killAndWait(pid, "previous Chrome for Testing");
  }
  await stopPreviousDaemon();
}

async function stopPreviousDaemon() {
  const pidPath = join(stateDir, "host.pid");
  if (!existsSync(pidPath)) {
    return;
  }
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  const command = commandFor(pid);
  if (command && !(command.includes("cake-chrome-host") && command.includes("daemon"))) {
    return;
  }
  if (command) {
    await killAndWait(pid, "previous cake-chrome daemon");
  }
  if (isAlive(pid) && (await stopDaemonWithLauncher(pid))) {
    note(`Stopped previous smoke daemon ${pid} through LaunchServices`);
  }
}

async function prepare() {
  mkdirSync(smokeDir, {recursive: true});
  rmSync(resultPath, {force: true});
  await stopPreviousSmokeProcesses();
  rmSync(profileDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  rmSync(stateDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  rmSync(configDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  rmSync(projectsDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
  mkdirSync(profileDir, {recursive: true});
  mkdirSync(stateDir, {recursive: true});
  mkdirSync(join(configDir, "cake"), {recursive: true});
  linkGlobalCakeSettings();
  rmSync(smokeLogPath, {force: true});
}

function linkGlobalCakeSettings() {
  const home = process.env.HOME || "";
  const base = process.env.XDG_CONFIG_HOME || (home && join(home, ".config"));
  if (!base) {
    note("Cake settings: HOME is unset; page mode has no global settings");
    return;
  }
  const source = join(base, "cake", "settings.toml");
  if (!existsSync(source)) {
    note(`Cake settings: ${source} was not found; page mode will fail without a model`);
    return;
  }
  const target = join(configDir, "cake", "settings.toml");
  rmSync(target, {force: true});
  symlinkSync(source, target);
  note(`Cake settings: linked ${source}`);
}

function configuredProviderEnvNames() {
  const home = process.env.HOME || "";
  const base = process.env.XDG_CONFIG_HOME || (home && join(home, ".config"));
  const names = new Set();
  if (base) {
    try {
      const text = readFileSync(join(base, "cake", "settings.toml"), "utf8");
      for (const match of text.matchAll(/^\s*api_key_env\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/gm)) {
        names.add(match[1]);
      }
    } catch {
      // The host may still use a persistent credential source.
    }
  }
  for (const name of String(process.env.CAKE_CHROME_SMOKE_ENV || "").split(",")) {
    const trimmed = name.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      names.add(trimmed);
    }
  }
  return [...names];
}

function writeProviderEnvFile(guiLaunch = false) {
  const entries = [];
  for (const name of configuredProviderEnvNames()) {
    const value = process.env[name];
    if (typeof value === "string" && value !== "") {
      entries.push(`${name}=${value}`);
    }
  }
  if (entries.length === 0) {
    note(
      guiLaunch
        ? "Provider env: no api_key_env values in the shell; LaunchServices will not inherit them"
        : "Provider env: no api_key_env values in the shell; using inherited credential state",
    );
    return;
  }
  const envPath = join(stateDir, "env");
  writeFileSync(envPath, `${entries.join("\n")}\n`, {mode: 0o600});
  chmodSync(envPath, 0o600);
  note(`Provider env: wrote ${entries.length} variable(s) to ${envPath} (0600)`);
}

function serveFixture() {
  server = createServer((request, response) => {
    if (request.url !== "/" && request.url !== "/index.html") {
      response.writeHead(404, {"content-type": "text/plain"});
      response.end("not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Cake Chrome Smoke</title></head>
  <body>
    <main>
      <h1>Cake Chrome smoke fixture</h1>
      <p>The verification phrase is <strong>${phrase}</strong>.</p>
      <p>This page is served by scripts/smoke-chrome.mjs for the side-panel test.</p>
    </main>
  </body>
</html>`);
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolvePromise(`http://127.0.0.1:${address.port}/`);
    });
  });
}

function writeNativeManifest(extensionId) {
  const manifestDir = join(profileDir, "NativeMessagingHosts");
  mkdirSync(manifestDir, {recursive: true});
  const manifest = {
    name: "com.travisennis.cake_chrome",
    description: "Cake Chrome native host",
    path: realpathSync(hostBin),
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  const manifestPath = join(manifestDir, "com.travisennis.cake_chrome.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return {path: manifestPath, host: manifest.path};
}

function ensureLauncherApp() {
  const contents = join(launcherAppPath, "Contents");
  const macos = join(contents, "MacOS");
  mkdirSync(macos, {recursive: true});
  writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>run</string>
<key>CFBundleIdentifier</key><string>com.travisennis.cake-chrome-smoke</string>
<key>CFBundleName</key><string>Cake Chrome Smoke</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
`);
  const runner = join(macos, "run");
  writeFileSync(
    runner,
    `#!/bin/sh\nexec /bin/sh ${shellQuote(launcherScriptPath)} >${shellQuote(launcherLogPath)} 2>&1\n`,
    {mode: 0o700},
  );
  chmodSync(runner, 0o700);
  try {
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", launcherAppPath], {stdio: "pipe"});
  } catch (error) {
    note(`Launcher signing warning: ${oneLine(error.stderr?.toString() || error.message)}`);
  }
  return launcherAppPath;
}

function launchChromeViaOpen(openPath, appPath, chromePath, args, env) {
  chromeLaunchMode = "open";
  const lines = ["#!/bin/sh", "set -eu"];
  for (const name of [
    "CAKE_CHROME_STATE_DIR",
    "CAKE_BIN",
    "CAKE_CHROME_HOST",
    "CAKE_CHROME_HOST_BIN",
    "XDG_CONFIG_HOME",
    "HOME",
    "PATH",
    "TMPDIR",
  ]) {
    const value = env[name];
    if (typeof value === "string" && value !== "") {
      lines.push(`export ${name}=${shellQuote(value)}`);
    }
  }
  lines.push(
    `${shellQuote(chromePath)} ${args.map((arg) => shellQuote(arg)).join(" ")} >${shellQuote(chromeLogPath)} 2>&1 &`,
  );
  lines.push("wait $!");
  writeFileSync(launcherScriptPath, `${lines.join("\n")}\n`, {mode: 0o700});
  chmodSync(launcherScriptPath, 0o700);
  note(`Chrome launch: LaunchServices helper (${appPath})`);
  chrome = spawn(openPath, ["-n", "-W", "-a", appPath], {stdio: ["ignore", "ignore", "pipe"]});
  chrome.stderr.on("data", (chunk) => {
    chromeLaunchStderr += chunk;
  });
}

function launchChrome(chromePath, cakeBin, extraEnv = {}) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${realpathSync(extensionDir)}`,
    `--disable-extensions-except=${realpathSync(extensionDir)}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    "--enable-unsafe-extension-debugging",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1100,850",
    "about:blank",
  ];
  const env = {...process.env, ...extraEnv, CAKE_CHROME_STATE_DIR: stateDir};
  if (cakeBin) {
    env.CAKE_BIN = cakeBin;
  }
  const openPath = process.platform === "darwin" && process.env.CAKE_CHROME_SMOKE_DIRECT !== "1"
    ? findExecutable("open", ["/usr/bin/open"])
    : null;
  writeProviderEnvFile(openPath !== null);
  if (openPath) {
    launchChromeViaOpen(openPath, ensureLauncherApp(), chromePath, args, env);
  } else {
    if (process.platform === "darwin" && process.env.CAKE_CHROME_SMOKE_DIRECT !== "1") {
      note("Chrome launch: open was not found; using the direct executable");
    }
    chromeLaunchMode = "direct";
    note("Chrome launch: direct executable");
    chromeLogFd = openSync(chromeLogPath, "w");
    chrome = spawn(chromePath, args, {
      env,
      stdio: ["ignore", chromeLogFd, chromeLogFd],
    });
  }
  chrome.once("exit", (code, signal) => {
    if (success) {
      return;
    }
    if (chromeLaunchStderr.trim()) {
      note(`open: ${oneLine(chromeLaunchStderr)}`);
    }
    if (chromeLaunchMode === "open" && code === 0 && signal === null) {
      return;
    }
    note(`Chrome exited (code=${code}, signal=${signal || "none"}).`);
  });
}

async function waitForDevTools() {
  const activePort = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(activePort)) {
      const lines = readFileSync(activePort, "utf8").trim().split("\n");
      if (lines.length >= 2 && lines[0] && lines[1]) {
        return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
      }
    }
    if (chromeLaunchMode === "direct" && (chrome.exitCode !== null || chrome.signalCode !== null)) {
      throw new Error(`Chrome exited before opening DevTools (direct launch).\n${tail(chromeLogPath)}`);
    }
    if (chromeLaunchMode === "open" && chrome.exitCode !== null && chrome.exitCode !== 0) {
      throw new Error(
        `LaunchServices could not open Chrome (exit ${chrome.exitCode}).\n${tail(chromeLogPath)}\n${chromeLaunchStderr}`,
      );
    }
    await delay(100);
  }
  throw new Error(
    `Chrome did not open DevTools at ${activePort} (${chromeLaunchMode} launch).\n${tail(chromeLogPath)}`,
  );
}

class CDP {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.socket = null;
  }

  connect(timeout = 10_000) {
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${this.url}`)), timeout);
      const socket = new WebSocket(this.url);
      this.socket = socket;
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      socket.addEventListener("message", (event) => this.receive(event.data));
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error connecting to ${this.url}`));
      });
      socket.addEventListener("close", () => {
        clearTimeout(timer);
        for (const {reject: rejectPending} of this.pending.values()) {
          rejectPending(new Error("CDP connection closed"));
        }
        this.pending.clear();
      });
    });
  }

  receive(data) {
    let message;
    try {
      message = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    } catch {
      return;
    }
    if (!message.id) {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(new Error(`${pending.method}: ${message.error.message}`));
    } else {
      pending.resolve(message.result || {});
    }
  }

  send(method, params = {}, sessionId = undefined) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP is not connected (${method})`));
    }
    const id = this.nextId++;
    const message = {id, method, params};
    if (sessionId) {
      message.sessionId = sessionId;
    }
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, {resolve: resolvePromise, reject, method});
      this.socket.send(JSON.stringify(message));
    });
  }

  close() {
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Already closed.
      }
      this.socket = null;
    }
  }
}

async function waitFor(label, check, timeout = 30_000, interval = 100) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) {
      return last;
    }
    await delay(interval);
  }
  throw new Error(`${label} timed out after ${Math.round(timeout / 1000)}s${last ? ` (last: ${String(last)})` : ""}`);
}

async function targetsOfType(type) {
  try {
    const result = await cdp.send("Target.getTargets", {
      filter: [{type, exclude: false}],
    });
    return result.targetInfos || [];
  } catch {
    const result = await cdp.send("Target.getTargets");
    return (result.targetInfos || []).filter((target) => target.type === type);
  }
}

function panelExpression(body) {
  return `(() => { ${body} })()`;
}

function pageUrlMatches(target, pageUrl) {
  return target.url === pageUrl || target.url === `${pageUrl}index.html`;
}

async function extensionServiceWorkerId() {
  const expected = unpackedExtensionId(extensionDir);
  const result = await cdp.send("Target.getTargets");
  const target = (result.targetInfos || []).find((candidate) =>
    candidate.type === "service_worker" &&
    candidate.url === `chrome-extension://${expected}/background.js`,
  );
  return target ? expected : null;
}

async function discoverExtensionId() {
  return await waitFor("extension service worker", extensionServiceWorkerId, 20_000);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function prepareProjectCake(realCake) {
  mkdirSync(projectDir, {recursive: true});
  const project = realpathSync(projectDir);
  const projectMessage = shellQuote(JSON.stringify({
    type: "message",
    role: "assistant",
    content: "Project policy allowed\n\n```sh\necho project-policy\n```",
  }));
  const projectCake = join(project, "cake");
  writeFileSync(
    projectCake,
    `#!/bin/sh
set -eu
if [ "$1" = "sessions" ]; then
  printf '%s\n' '{"schema_version":1,"command":"sessions list","status":"ok","summary":{"count":1},"checks":[],"data":{"sessions":[{"session_id":"55555555-5555-5555-5555-555555555555","timestamp":"2026-12-10T18:00:00Z","first_prompt":"Project policy smoke"}]}}'
  exit 0
fi
if [ "$1" = "--version" ]; then
  printf '%s\n' 'cake 0.0.0-smoke'
  exit 0
fi
if [ "$1" = "debug" ]; then
  printf '%s\n' '{"status":"ok","data":{"model":{"name":"smoke-fake","source":"smoke","configured":true,"credential":null}}}'
  exit 0
fi
case " $* " in
  *" replay "*)
    printf '%s\n' '{"type":"session_meta","session_id":"55555555-5555-5555-5555-555555555555"}'
    printf '%s\n' '{"type":"message","role":"user","content":"Project policy smoke"}'
    printf '%s\n' '{"type":"message","role":"assistant","content":"Project policy allowed"}'
    exit 0
    ;;
esac
cat >/dev/null
printf '%s\n' '{"type":"task_start","session_id":"55555555-5555-5555-5555-555555555555","task_id":"t5"}'
printf '%s\n' '{"type":"function_call","id":"call-1","call_id":"call-1","name":"Bash","arguments":"{\"command\":\"echo project-policy\"}"}'
printf '%s\n' '{"type":"function_call_output","call_id":"call-1","output":"project-policy"}'
printf '%s\n' ${projectMessage}
printf '%s\n' '{"type":"task_complete","task_id":"t5","session_id":"55555555-5555-5555-5555-555555555555","subtype":"success","is_error":false,"duration_ms":5,"turn_count":1,"result":"Project policy allowed"}'
`,
    {mode: 0o700},
  );
  writeFileSync(
    wrapperPath,
    `#!/bin/sh
set -eu
if [ "$PWD" = ${shellQuote(project)} ]; then exec ${shellQuote(projectCake)} "$@"; fi
exec ${shellQuote(realCake)} "$@"
`,
    {mode: 0o700},
  );
  return {project, wrapper: wrapperPath};
}

async function runProjectPolicySmoke(evaluate, statusText, transcriptText, panelError, project, sessionId) {
  await waitFor("workspace option", async () => {
    const error = await panelError();
    if (error) {
      throw new Error(`project workspace setup failed: ${error}`);
    }
    return await evaluate(panelExpression(`
      return Array.from(document.querySelectorAll('#workspace option')).some((option) => option.value === ${JSON.stringify(project)});
    `));
  }, 10_000);
  await evaluate(panelExpression(`
    const select = document.getElementById('workspace');
    select.value = ${JSON.stringify(project)};
    select.dispatchEvent(new Event('change', {bubbles: true}));
    return select.value;
  `));
  const authority = await waitFor("project authority", async () => {
    return await evaluate(panelExpression(`
      const mode = document.getElementById('authority-mode')?.textContent || '';
      const path = document.getElementById('authority-path')?.textContent || '';
      const detail = document.getElementById('authority-detail')?.textContent || '';
      return mode.includes('Tools on') && path === ${JSON.stringify(project)} &&
        detail.includes('edit files') && detail.includes('does not prompt')
        ? {mode, path, detail}
        : false;
    `));
  }, 10_000);
  if (await evaluate("Boolean(document.getElementById('approvals'))")) {
    throw new Error("the panel still has an approval tray");
  }
  note(`Project authority: ${oneLine(authority.mode)} at ${authority.path}`);

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 280,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);
  const narrowAuthority = await evaluate(panelExpression(`
    const root = document.documentElement;
    const strip = document.getElementById('authority');
    const path = document.getElementById('authority-path');
    const rect = strip.getBoundingClientRect();
    const style = getComputedStyle(path);
    return {
      width: innerWidth,
      overflow: root.scrollWidth > root.clientWidth + 1,
      left: rect.left,
      right: rect.right,
      path: path.textContent,
      overflowWrap: style.overflowWrap,
      whiteSpace: style.whiteSpace,
    };
  `));
  await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
  if (
    narrowAuthority.width > 280 ||
    narrowAuthority.overflow ||
    narrowAuthority.left < 0 ||
    narrowAuthority.right > narrowAuthority.width + 1 ||
    narrowAuthority.path !== project ||
    narrowAuthority.overflowWrap !== "anywhere" ||
    narrowAuthority.whiteSpace !== "normal"
  ) {
    throw new Error(`narrow project authority failed: ${JSON.stringify(narrowAuthority)}`);
  }
  note(`Authority layout: ${narrowAuthority.width}px, full path visible, wraps without horizontal overflow`);

  await waitFor("project prompt", async () => {
    return await evaluate(panelExpression(`
      const prompt = document.getElementById('prompt');
      prompt.value = 'Use the project policy smoke tool.';
      prompt.dispatchEvent(new Event('input', {bubbles: true}));
      return !document.getElementById('send').disabled;
    `));
  }, 5_000);
  await evaluate("document.getElementById('send').click()");

  await waitFor("project policy completion", async () => {
    const error = await panelError();
    if (error) {
      throw new Error(`project policy turn failed: ${error}`);
    }
    const text = await transcriptText();
    return text.includes("Project policy allowed") &&
      text.includes("Done") &&
      (await statusText()) === "Connected";
  }, 30_000);
  note("Project policy: tool events streamed without a Chrome approval card");
  const codeCopy = await waitFor("code block copy action", async () => {
    const value = await evaluate(panelExpression(`
      const block = document.querySelector('.message.assistant .md-code');
      const button = block?.querySelector('.md-copy');
      return block && button
        ? {
            code: block.querySelector('code')?.textContent || '',
            label: button.textContent,
            aria: button.getAttribute('aria-label') || '',
          }
        : null;
    `));
    return value?.code.includes("echo project-policy") && value.aria === "Copy code block" ? value : false;
  }, 10_000);
  await evaluate(panelExpression(`
    window.focus();
    const button = document.querySelector('.message.assistant .md-copy');
    button.focus();
    button.click();
    return true;
  `));
  await waitFor("copied code block", async () => {
    return await evaluate(panelExpression(`
      const button = document.querySelector('.message.assistant .md-copy');
      return button?.dataset.copied === 'true' || button?.textContent === 'Copied';
    `));
  }, 5_000);
  note(`Copy: code block (${codeCopy.code.split("\n")[0]})`);
  return oneLine(authority.detail);
}

async function runSmoke() {
  if (!isExecutable(hostBin)) {
    const hint = installedMode ? "just install" : "just build";
    throw new Error(`missing host binary: ${hostBin}; run \`${hint}\``);
  }
  if (!existsSync(join(extensionDir, "manifest.json"))) {
    throw new Error(`missing built extension: ${extensionDir}; run \`just build\``);
  }
  note(`Smoke mode: ${installedMode ? "installed host" : "dist host"}`);
  note(`Host: ${realpathSync(hostBin)}`);
  const cakeBin = resolveCake();
  if (!cakeBin) {
    throw new Error("cake was not found; set CAKE_BIN or add cake to PATH");
  }
  note(`Cake: ${cakeBin}`);
  const project = prepareProjectCake(cakeBin);
  execFileSync(hostBin, ["workspace", "add", project.project, "--name", "smoke"], {
    env: {...process.env, CAKE_CHROME_STATE_DIR: stateDir},
    stdio: "pipe",
  });
  note(`Project workspace: ${project.project} (${project.project.length} chars)`);

  const chromePath = await ensureChrome();
  note(`Chrome for Testing: ${chromePath}`);
  const pageUrl = await serveFixture();
  note(`Fixture: ${pageUrl}`);
  launchChrome(chromePath, project.wrapper, {
    CAKE_CHROME_HOST: realpathSync(hostBin),
    XDG_CONFIG_HOME: configDir,
  });
  const websocketUrl = await waitForDevTools();
  note(`DevTools: ${websocketUrl}`);

  cdp = new CDP(websocketUrl);
  await cdp.connect();

  const extensionId = await discoverExtensionId();
  note(`Extension ID: ${extensionId}`);
  await cdp.send("Browser.grantPermissions", {
    origin: `chrome-extension://${extensionId}`,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  }).catch((error) => note(`Clipboard permission grant skipped: ${oneLine(error.message)}`));
  const nativeManifest = writeNativeManifest(extensionId);
  note(`Native manifest: ${nativeManifest.path} -> ${nativeManifest.host}`);

  await cdp.send("Target.createTarget", {
    url: pageUrl,
  });
  const testPage = await waitFor("test page", async () => {
    const pages = await targetsOfType("page");
    return pages.find((target) => pageUrlMatches(target, pageUrl)) || false;
  }, 15_000);
  const attachedPageTarget = await cdp.send("Target.attachToTarget", {
    targetId: testPage.targetId,
    flatten: true,
  });
  if (attachedPageTarget.sessionId) {
    await waitFor("fixture page load", async () => {
      const result = await cdp.send("Runtime.evaluate", {
        expression: `document.readyState === "complete" && document.body?.innerText.includes(${JSON.stringify(phrase)})`,
        returnByValue: true,
      }, attachedPageTarget.sessionId);
      return result.result?.value === true;
    }, 10_000);
    await cdp.send("Target.detachFromTarget", {sessionId: attachedPageTarget.sessionId}).catch(() => {});
  }
  const testTab = await waitFor("test tab", async () => {
    const tabs = await targetsOfType("tab");
    return tabs.find((target) => pageUrlMatches(target, pageUrl)) || false;
  }, 15_000);
  note(`Test tab target: ${testTab.targetId}`);
  await waitFor("extension service worker", async () => {
    const targets = await cdp.send("Target.getTargets");
    return (targets.targetInfos || []).some((target) =>
      target.type === "service_worker" &&
      target.url === `chrome-extension://${extensionId}/background.js`,
    );
  }, 10_000);
  // Extensions.triggerAction uses the tab's window and grants activeTab; make
  // sure this tab is active before invoking the toolbar action.
  const testTabSession = await cdp.send("Target.attachToTarget", {
    targetId: testTab.targetId,
    flatten: true,
  });
  if (testTabSession.sessionId) {
    await cdp.send("Page.bringToFront", {}, testTabSession.sessionId).catch(() => {});
    await cdp.send("Target.detachFromTarget", {sessionId: testTabSession.sessionId}).catch(() => {});
  }
  await cdp.send("Target.activateTarget", {targetId: testTab.targetId}).catch(() => {});

  let panel = null;
  for (let attempt = 1; attempt <= 3 && !panel; attempt += 1) {
    if (attempt > 1) {
      note(`Side panel retry ${attempt}`);
      await cdp.send("Target.activateTarget", {targetId: testTab.targetId}).catch(() => {});
      await delay(300);
    }
    await cdp.send("Extensions.triggerAction", {
      id: extensionId,
      targetId: testTab.targetId,
    });
    panel = await waitFor("side panel target", async () => {
      const targets = await cdp.send("Target.getTargets");
      return (targets.targetInfos || []).find((target) =>
        target.url === `chrome-extension://${extensionId}/panel.html` ||
        target.url.endsWith("/panel.html"),
      ) || false;
    }, 7_000).catch(() => null);
  }
  if (!panel) {
    throw new Error("side panel target did not open after three action clicks");
  }
  note(`Side panel target: ${panel.targetId}`);

  const attached = await cdp.send("Target.attachToTarget", {
    targetId: panel.targetId,
    flatten: true,
  });
  if (!attached.sessionId) {
    throw new Error("could not attach to the side-panel target");
  }
  const sessionId = attached.sessionId;
  await cdp.send("Emulation.setFocusEmulationEnabled", {enabled: true}, sessionId).catch(() => {});

  const evaluate = async (expression) => {
    const result = await cdp.send(
      "Runtime.evaluate",
      {expression, awaitPromise: true, returnByValue: true, userGesture: true},
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "panel evaluation failed");
    }
    return result.result?.value;
  };

  const panelError = async () => String(await evaluate("document.getElementById('error-text')?.textContent || ''")).trim();
  const statusText = async () => String(await evaluate("document.getElementById('status')?.textContent || ''")).trim();
  const transcriptText = async () => String(await evaluate("document.getElementById('transcript')?.innerText || ''"));
  const assistantText = async () => String(await evaluate(
    "Array.from(document.querySelectorAll('.message.assistant')).map((node) => node.innerText).join('\\n')",
  ));

  await waitFor("panel connection", async () => {
    if ((await statusText()) === "Connected") {
      return true;
    }
    const error = await panelError();
    if (error) {
      throw new Error(`side panel error: ${error}`);
    }
    return false;
  }, 30_000);

  const shell = await evaluate(panelExpression(`
    return {
      app: Boolean(document.querySelector('.app-shell')),
      transcript: Boolean(document.getElementById('transcript')),
      diagnostics: Boolean(document.getElementById('diagnostics-list')),
      sessionsCard: Boolean(document.querySelector('.sessions-card')),
      pageCard: Boolean(document.querySelector('.page-card')),
      sessionOptions: document.querySelectorAll('#sessions option').length,
      transcriptOverflow: getComputedStyle(document.getElementById('transcript')).overflowY,
      transcriptLive: document.getElementById('transcript').hasAttribute('aria-live'),
      transcriptRole: document.getElementById('transcript').getAttribute('role'),
      announcerLive: document.getElementById('announcer').getAttribute('aria-live'),
      sendDisabled: document.getElementById('send').disabled,
      sendNote: document.getElementById('send-note').textContent,
      jumpHidden: document.getElementById('jump-latest').hidden,
      setupHidden: document.getElementById('setup').hidden,
    };
  `));
  if (
    !shell.app ||
    !shell.transcript ||
    shell.diagnostics ||
    shell.sessionsCard ||
    shell.pageCard ||
    shell.sessionOptions !== 1 ||
    shell.transcriptOverflow !== "auto" ||
    shell.transcriptLive ||
    shell.transcriptRole !== "region" ||
    shell.announcerLive !== "polite" ||
    !shell.sendDisabled ||
    !shell.sendNote.includes("Type a question") ||
    !shell.jumpHidden ||
    !shell.setupHidden
  ) {
    throw new Error(`panel shell is not simplified or requested history eagerly: ${JSON.stringify(shell)}`);
  }
  note("Panel shell: transcript app surface, disabled-Send explanation, no setup cards");

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 360,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);
  const menu = await evaluate(panelExpression(`
    const menu = document.getElementById('menu');
    menu.open = true;
    const button = document.getElementById('menu-button').getBoundingClientRect();
    const list = menu.querySelector('.menu-list');
    const listRect = list.getBoundingClientRect();
    const style = getComputedStyle(list);
    const items = ['menu-history', 'menu-environment', 'menu-workspaces', 'menu-about'].map((id) => {
      const item = document.getElementById(id);
      const rect = item.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        id,
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        viewport: innerWidth + 'x' + innerHeight,
        width: rect.width,
        height: rect.height,
        hit: hit?.id || hit?.className || hit?.tagName || '',
        hitInside: Boolean(hit && item.contains(hit)),
      };
    });
    menu.open = false;
    return {
      items,
      gap: listRect.top - button.bottom,
      background: style.backgroundColor,
      opacity: style.opacity,
      opaque: style.backgroundColor.startsWith('rgb('),
      topbarZ: getComputedStyle(document.querySelector('.topbar')).zIndex,
      menuZ: style.zIndex,
    };
  `));
  if (
    menu.items.some((item) => !item.hitInside || item.width < 120 || item.height < 32) ||
    menu.gap < 0 ||
    menu.gap > 4 ||
    !menu.opaque ||
    menu.opacity !== "1" ||
    menu.topbarZ === "auto" ||
    Number(menu.topbarZ) < 10
  ) {
    throw new Error(`menu is not opaque or fully clickable: ${JSON.stringify(menu)}`);
  }
  note("Menu: opaque popup above the transcript, full hit targets, no dead gap");

  const clickMenu = async (id) => {
    const point = await evaluate(panelExpression(`
      const menu = document.getElementById('menu');
      menu.open = true;
      const item = document.getElementById(${JSON.stringify(id)});
      const rect = item.getBoundingClientRect();
      return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    `));
    await cdp.send("Input.dispatchMouseEvent", {type: "mouseMoved", x: point.x, y: point.y}, sessionId);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    }, sessionId);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    }, sessionId);
  };
  const menuTabStub = await evaluate(panelExpression(`
    window.__cakeMenuOriginalTabsCreate = chrome.tabs.create;
    window.__cakeMenuUrls = [];
    chrome.tabs.create = (options) => {
      window.__cakeMenuUrls.push(String(options?.url || ''));
      return Promise.resolve({});
    };
    return chrome.tabs.create !== window.__cakeMenuOriginalTabsCreate;
  `));
  if (!menuTabStub) {
    throw new Error("could not stub chrome.tabs.create for menu coverage");
  }
  await clickMenu("menu-workspaces");
  await waitFor("menu workspaces target", async () => {
    return await evaluate("window.__cakeMenuUrls.some((url) => url.endsWith('/options.html#workspaces'))");
  }, 5_000);
  await clickMenu("menu-about");
  await waitFor("menu about target", async () => {
    return await evaluate("window.__cakeMenuUrls.some((url) => url.endsWith('/options.html#about'))");
  }, 5_000);
  await evaluate(panelExpression(`
    chrome.tabs.create = window.__cakeMenuOriginalTabsCreate;
    delete window.__cakeMenuOriginalTabsCreate;
    delete window.__cakeMenuUrls;
    return true;
  `));
  note("Menu: Workspaces and About pointer clicks targeted the right Settings sections");

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 320,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  }, sessionId);
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      {name: "prefers-color-scheme", value: "dark"},
      {name: "prefers-reduced-motion", value: "reduce"},
    ],
  }, sessionId);
  const layout = await evaluate(panelExpression(`
    const root = document.documentElement;
    return {
      width: innerWidth,
      height: innerHeight,
      overflow: root.scrollWidth > root.clientWidth + 1,
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      background: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
      transition: getComputedStyle(document.body).transitionDuration,
    };
  `));
  await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
  await cdp.send("Emulation.setEmulatedMedia", {features: []}, sessionId);
  if (
    layout.width > 360 ||
    layout.overflow ||
    !layout.dark ||
    !layout.reduced ||
    layout.background === "#f6f4ef" ||
    (Number.parseFloat(layout.transition) || 0) > 0.001
  ) {
    throw new Error(`narrow/dark/reduced-motion layout failed: ${JSON.stringify(layout)}`);
  }
  note(`Layout: ${layout.width}px dark, reduced motion, no horizontal overflow`);

  await evaluate(panelExpression(`
    document.getElementById('menu').open = true;
    document.getElementById('menu-environment').click();
    return true;
  `));
  const optionsTarget = await waitFor("options page target", async () => {
    const targets = await cdp.send("Target.getTargets");
    return (targets.targetInfos || []).find((target) =>
      target.type === "page" && target.url.includes("/options.html#environment"),
    ) || false;
  }, 10_000);
  const optionsAttached = await cdp.send("Target.attachToTarget", {
    targetId: optionsTarget.targetId,
    flatten: true,
  });
  if (!optionsAttached.sessionId) {
    throw new Error("could not attach to the options target");
  }
  await cdp.send("Emulation.setFocusEmulationEnabled", {enabled: true}, optionsAttached.sessionId).catch(() => {});
  const evaluateOptions = async (expression) => {
    const result = await cdp.send(
      "Runtime.evaluate",
      {expression, awaitPromise: true, returnByValue: true, userGesture: true},
      optionsAttached.sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "options evaluation failed");
    }
    return result.result?.value;
  };
  const optionsError = async () => {
    const state = await evaluateOptions(panelExpression(`
      return {
        hidden: document.getElementById('error')?.hidden !== false,
        text: document.getElementById('error-text')?.textContent || '',
      };
    `));
    return state.hidden ? "" : String(state.text).trim();
  };
  const workspaceList = await waitFor("options workspaces", async () => {
    const error = await optionsError();
    if (error) {
      throw new Error(`options workspaces failed: ${error}`);
    }
    const rows = await evaluateOptions(
      "Array.from(document.querySelectorAll('#workspace-list .workspace-name')).map((node) => node.textContent)",
    );
    if (Array.isArray(rows) && rows.includes("smoke")) {
      return rows;
    }
    return false;
  }, 15_000);
  await waitFor("options connection", async () => {
    const status = String(await evaluateOptions("document.getElementById('connection-status')?.textContent || ''")).trim();
    return status === "Connected" ? status : false;
  }, 15_000);
  const optionsState = await evaluateOptions(panelExpression(`
    return {
      messages: document.querySelectorAll('.message').length,
      diagnosticsHidden: document.getElementById('diagnostics-summary')?.hidden !== false,
      offlineHidden: document.getElementById('offline-setup')?.hidden !== false,
      statusLive: document.getElementById('connection-status')?.getAttribute('aria-live') || '',
    };
  `));
  if (optionsState.messages !== 0 || !optionsState.diagnosticsHidden || !optionsState.offlineHidden || optionsState.statusLive !== "polite") {
    throw new Error(`options page rendered history or ran diagnostics early: ${JSON.stringify(optionsState)}`);
  }
  await evaluateOptions(`
    (() => {
      window.focus();
      const button = document.querySelector('#workspace-list .workspace-item .copy-button');
      button.focus();
      button.click();
      return true;
    })()
  `);
  await waitFor("copied workspace path", async () => {
    return await evaluateOptions(`
      (() => {
        const button = document.querySelector('#workspace-list .workspace-item .copy-button');
        return button?.dataset.copied === 'true' || button?.textContent === 'Copied';
      })()
    `);
  }, 5_000);
  await evaluateOptions(`
    (() => {
      window.focus();
      const button = document.querySelector('#about .copy-button');
      button.focus();
      button.click();
      return true;
    })()
  `);
  await waitFor("copied setup commands", async () => {
    return await evaluateOptions(`
      (() => {
        const button = document.querySelector('#about .copy-button');
        return button?.dataset.copied === 'true' || button?.textContent === 'Copied';
      })()
    `);
  }, 5_000);
  note("Copy: workspace path and setup commands");
  mkdirSync(refreshProjectDir, {recursive: true});
  execFileSync(hostBin, ["workspace", "add", refreshProjectDir, "--name", "smoke-two"], {
    env: {...process.env, CAKE_CHROME_STATE_DIR: stateDir},
    stdio: "pipe",
  });
  await evaluateOptions("document.getElementById('refresh-workspaces').click()");
  await waitFor("options workspace refresh", async () => {
    const rows = await evaluateOptions(
      "Array.from(document.querySelectorAll('#workspace-list .workspace-name')).map((node) => node.textContent)",
    );
    return Array.isArray(rows) && rows.includes("smoke-two") ? rows : false;
  }, 10_000);
  await waitFor("panel workspace refresh", async () => {
    return await evaluate(panelExpression(`
      return Array.from(document.querySelectorAll('#workspace option')).some((option) => option.value === ${JSON.stringify(refreshProjectDir)});
    `));
  }, 10_000);
  note("Workspaces: Settings refresh updated the open panel selector");
  await evaluateOptions("document.getElementById('diagnostics-check').click()");
  const diagnostics = await waitFor("environment diagnostics in options", async () => {
    const summary = String(await evaluateOptions("document.getElementById('diagnostics-summary')?.textContent || ''")).trim();
    const rows = await evaluateOptions(
      "Array.from(document.querySelectorAll('#diagnostics-list .diagnostic-label')).map((node) => node.textContent)",
    );
    if (summary.startsWith("Page-only environment:") && rows.includes("Credential") && rows.includes("Model")) {
      return {summary, rows};
    }
    const error = await optionsError();
    if (error) {
      throw new Error(`environment diagnostics failed: ${error}`);
    }
    return false;
  }, 20_000);
  const hostVersion = String(await evaluateOptions("document.getElementById('host-version')?.textContent || ''")).trim();
  if (!hostVersion.includes("cake-chrome-host")) {
    throw new Error(`options host version is not connected: ${hostVersion || "(empty)"}`);
  }
  note(`Options: ${diagnostics.summary} (${diagnostics.rows.join(", ")}); workspaces ${workspaceList.join(", ")}`);
  await cdp.send("Target.closeTarget", {targetId: optionsTarget.targetId}).catch(() => {});
  const testPageSession = await cdp.send("Target.attachToTarget", {
    targetId: testTab.targetId,
    flatten: true,
  });
  if (testPageSession.sessionId) {
    await cdp.send("Page.bringToFront", {}, testPageSession.sessionId).catch(() => {});
    await cdp.send("Target.detachFromTarget", {sessionId: testPageSession.sessionId}).catch(() => {});
  }
  await cdp.send("Target.activateTarget", {targetId: testTab.targetId}).catch(() => {});
  await delay(300);
  const activeTab = await evaluate(
    "chrome.tabs.query({active: true, lastFocusedWindow: true}).then(([tab]) => ({id: tab?.id, url: tab?.url, title: tab?.title}))",
  );
  note(`Active tab: ${oneLine(activeTab?.url || "(none)")}`);

  const rejectedWorkspace = join(smokeDir, "not-allowed");
  await evaluate(panelExpression(`
    const select = document.getElementById('workspace');
    const option = document.createElement('option');
    option.value = ${JSON.stringify(rejectedWorkspace)};
    option.textContent = 'Not allowed';
    select.append(option);
    select.value = option.value;
    select.dispatchEvent(new Event('change', {bubbles: true}));
    const prompt = document.getElementById('prompt');
    prompt.value = 'This workspace should be rejected.';
    prompt.dispatchEvent(new Event('input', {bubbles: true}));
    return !document.getElementById('send').disabled;
  `));
  await evaluate("document.getElementById('send').click()");
  const mappedError = await waitFor("actionable workspace error", async () => {
    const state = await evaluate(panelExpression(`
      return {
        text: document.getElementById('error-text')?.textContent || '',
        action: document.getElementById('error-action')?.textContent || '',
        actionHidden: document.getElementById('error-action')?.hidden !== false,
        actionName: document.getElementById('error-action')?.dataset.action || '',
        actionSection: document.getElementById('error-action')?.dataset.section || '',
        copyHidden: document.getElementById('error-copy')?.hidden !== false,
        copyCommand: document.getElementById('error-copy')?.dataset.command || '',
        detailHidden: document.getElementById('error-detail')?.hidden !== false,
        detail: document.getElementById('error-detail-text')?.textContent || '',
        workspace: document.getElementById('workspace')?.value || '',
        mode: document.getElementById('workspace-mode')?.textContent || '',
        sendNote: document.getElementById('send-note')?.textContent || '',
      };
    `));
    if (
      state.text.includes("allowlist") &&
      !state.actionHidden &&
      state.action === "Open Settings" &&
      state.actionName === "settings" &&
      state.actionSection === "workspaces" &&
      !state.copyHidden &&
      state.copyCommand.includes("workspace list") &&
      !state.detailHidden &&
      state.detail.includes("workspace_not_allowed") &&
      state.workspace === "" &&
      state.mode === "Page only"
    ) {
      return state;
    }
    return false;
  }, 20_000);
  await evaluate("document.getElementById('error-dismiss').click()");
  await waitFor("dismissed workspace error", async () => {
    return await evaluate(panelExpression(`
      return document.getElementById('error').hidden &&
        document.getElementById('workspace').value === '' &&
        document.getElementById('workspace-mode').textContent === 'Page only';
    `));
  }, 5_000);
  note(`Error mapping: ${mappedError.text} (${mappedError.actionSection} / ${mappedError.copyCommand})`);

  // Re-run the toolbar action on the fixture tab after the Settings tab was
  // opened and closed, so activeTab is fresh for the page read.
  await cdp.send("Target.activateTarget", {targetId: testTab.targetId}).catch(() => {});
  await cdp.send("Extensions.triggerAction", {id: extensionId, targetId: testTab.targetId});
  await delay(300);
  await evaluate("document.getElementById('attach').click()");
  await delay(500);
  const attachState = await evaluate(panelExpression(`
    return {
      open: document.getElementById('page-dialog')?.open === true,
      disabled: document.getElementById('attach')?.disabled === true,
      status: document.getElementById('status')?.textContent || '',
      errorShown: document.getElementById('error')?.hidden === false,
      error: document.getElementById('error-text')?.textContent || '',
      reading: document.getElementById('attach')?.dataset.reading || '',
      mode: document.getElementById('workspace-mode')?.textContent || '',
      meta: document.getElementById('page-meta')?.textContent || '',
      text: document.getElementById('page-text')?.value || '',
      focused: document.activeElement?.id || '',
    };
  `));
  if (!attachState.open || !attachState.text.includes(phrase) || attachState.focused !== "page-text") {
    throw new Error(`page attachment dialog did not populate: ${JSON.stringify({...attachState, text: attachState.text.slice(0, 120)})}`);
  }
  const attachedPage = await waitFor("page attachment dialog", async () => {
    const error = await panelError();
    if (error) {
      throw new Error(`page attachment failed: ${error}`);
    }
    const state = await evaluate(panelExpression(`
      return {
        open: document.getElementById('page-dialog')?.open === true,
        meta: document.getElementById('page-meta')?.textContent || '',
        text: document.getElementById('page-text')?.value || '',
        focused: document.activeElement?.id || '',
      };
    `));
    if (state.open && state.meta.includes("Full page") && state.text.includes(phrase) && state.focused === "page-text") {
      return {meta: state.meta, characters: state.text.length};
    }
    return false;
  }, 15_000);
  await evaluate("document.getElementById('page-save').click()");
  await waitFor("page attachment chip", async () => {
    const state = await evaluate(panelExpression(`
      return {
        hidden: document.getElementById('attachment-chip')?.hidden !== false,
        title: document.getElementById('attachment-title')?.textContent || '',
        dialogOpen: document.getElementById('page-dialog')?.open === true,
        focused: document.activeElement?.id || '',
      };
    `));
    return !state.hidden && state.title.includes("Cake Chrome Smoke") && !state.dialogOpen && state.focused === "attachment-preview" ? state : false;
  }, 5_000);
  note(`Attached: ${attachedPage.meta} (${attachedPage.characters} characters)`);

  await waitFor("send button", async () => {
    return await evaluate(panelExpression(`
      const prompt = document.getElementById('prompt');
      prompt.value = ${JSON.stringify(question)};
      prompt.dispatchEvent(new Event('input', {bubbles: true}));
      const send = document.getElementById('send');
      return !send.disabled;
    `));
  }, 5_000);
  await evaluate("document.getElementById('send').click()");

  const answer = await waitFor("first answer", async () => {
    const error = await panelError();
    if (error) {
      throw new Error(`page question failed: ${error}`);
    }
    const assistant = (await assistantText()).trim();
    if ((await statusText()) === "Connected" && assistant.includes(phrase) && (await transcriptText()).includes("Done")) {
      return assistant;
    }
    return false;
  }, 120_000, 250);
  note(`Page answer: ${oneLine(answer).slice(0, 240)}`);
  const markdownBodies = await evaluate(
    "document.querySelectorAll('.message.assistant .message-body.markdown').length",
  );
  if (!markdownBodies) {
    throw new Error("the assistant answer was not rendered through the Markdown view");
  }
  note("Markdown: assistant answer rendered");

  const footer = await waitFor("session footer", async () => {
    const value = await evaluate(panelExpression(`
      const footer = document.querySelector('.session-footer');
      const copy = footer?.querySelector('.session-copy');
      return footer && copy
        ? {
            text: footer.innerText,
            command: copy.dataset.resumeCommand || '',
            sessionId: footer.dataset.sessionId || '',
          }
        : null;
    `));
    if (value && value.text.includes("Done") && value.command.includes("cake --resume")) {
      return value;
    }
    const error = await panelError();
    if (error) {
      throw new Error(`session footer failed: ${error}`);
    }
    return false;
  }, 10_000);
  note(`Session footer: ${oneLine(footer.text)}`);
  await evaluate(panelExpression(`
    window.focus();
    const button = document.querySelector('.session-footer .session-copy');
    button.focus();
    button.click();
    return true;
  `));
  await waitFor("copied resume command", async () => {
    const state = await evaluate(panelExpression(`
      const button = document.querySelector('.session-footer .session-copy');
      return {
        copied: button?.dataset.copied === 'true' || button?.textContent === 'Copied',
        label: button?.textContent || '',
        error: document.getElementById('error').hidden ? '' : document.getElementById('error-text').textContent,
      };
    `));
    if (state.error) {
      throw new Error(`resume copy failed: ${state.error}`);
    }
    return state.copied;
  }, 5_000);
  note("Copy: resume command");

  await evaluate("document.getElementById('attachment-preview').click()");
  await waitFor("page attachment preview", async () => {
    const state = await evaluate(panelExpression(`
      return {
        open: document.getElementById('page-dialog')?.open === true,
        text: document.getElementById('page-text')?.value || '',
        removeHidden: document.getElementById('page-remove')?.hidden !== false,
      };
    `));
    return state.open && state.text.includes(phrase) && !state.removeHidden ? state : false;
  }, 5_000);
  await evaluate("document.getElementById('page-remove').click()");
  await waitFor("page attachment removal", async () => {
    const state = await evaluate(panelExpression(`
      return {
        chipHidden: document.getElementById('attachment-chip')?.hidden !== false,
        dialogOpen: document.getElementById('page-dialog')?.open === true,
        attachLabel: document.getElementById('attach')?.textContent.trim() || '',
      };
    `));
    return state.chipHidden && !state.dialogOpen && state.attachLabel === "Attach page" ? state : false;
  }, 5_000);
  note("Page attachment: chip previewed and removed");

  await evaluate("document.getElementById('new-session').click()");
  await waitFor("new session", async () => {
    const state = await evaluate(panelExpression(`
      return {
        messages: document.querySelectorAll('#transcript .message').length,
        footer: Boolean(document.querySelector('.session-footer')),
        empty: document.querySelector('#transcript .empty')?.textContent || '',
        focused: document.activeElement?.id === 'prompt',
        historyHidden: document.getElementById('history-banner').hidden,
      };
    `));
    return state.messages === 0 &&
      !state.footer &&
      state.empty.includes("Page-only session") &&
      state.focused &&
      state.historyHidden
      ? state
      : false;
  }, 5_000);
  note("New session: transcript cleared and prompt focused");

  await waitFor("send button for Stop test", async () => {
    return await evaluate(panelExpression(`
      const prompt = document.getElementById('prompt');
      prompt.value = ${JSON.stringify(longQuestion)};
      prompt.dispatchEvent(new Event('input', {bubbles: true}));
      return !document.getElementById('send').disabled;
    `));
  }, 5_000);
  await evaluate("document.getElementById('send').click()");
  await waitFor("Stop button", async () => {
    const error = await panelError();
    if (error) {
      throw new Error(`Stop test failed to start: ${error}`);
    }
    return await evaluate(panelExpression(`
      const stop = document.getElementById('stop');
      return document.getElementById('status').textContent === 'Streaming' &&
        !stop.hidden &&
        !stop.disabled &&
        document.getElementById('send').disabled &&
        document.getElementById('send-note').textContent.includes('running');
    `));
  }, 30_000, 25);

  await waitFor("scrollable streaming answer", async () => {
    return await evaluate(panelExpression(`
      const transcript = document.getElementById('transcript');
      return transcript.scrollHeight > transcript.clientHeight + 120;
    `));
  }, 30_000, 100);
  await evaluate(panelExpression(`
    const transcript = document.getElementById('transcript');
    transcript.scrollTop = 0;
    transcript.dispatchEvent(new Event('scroll'));
    return true;
  `));
  await waitFor("jump to latest control", async () => {
    return await evaluate(panelExpression(`
      const transcript = document.getElementById('transcript');
      const jump = document.getElementById('jump-latest');
      return !jump.hidden && transcript.scrollTop < 40;
    `));
  }, 5_000);
  await delay(500);
  const heldScroll = await evaluate(panelExpression(`
    const transcript = document.getElementById('transcript');
    return {
      scrollTop: transcript.scrollTop,
      jumpHidden: document.getElementById('jump-latest').hidden,
    };
  `));
  if (heldScroll.scrollTop >= 40 || heldScroll.jumpHidden) {
    throw new Error(`streaming forced the transcript away from the reader: ${JSON.stringify(heldScroll)}`);
  }
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{name: "prefers-reduced-motion", value: "reduce"}],
  }, sessionId);
  await evaluate("document.getElementById('jump-latest').click()");
  await waitFor("jump to latest", async () => {
    return await evaluate(panelExpression(`
      const transcript = document.getElementById('transcript');
      const distance = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
      return distance <= 80 && document.getElementById('jump-latest').hidden;
    `));
  }, 5_000);
  await cdp.send("Emulation.setEmulatedMedia", {features: []}, sessionId);
  note("Scrolling: reader position held; Jump to latest returned to the stream");

  await evaluate("document.getElementById('stop').click()");
  await waitFor("stopped turn", async () => {
    const text = await transcriptText();
    const buttonHidden = await evaluate("document.getElementById('stop').hidden");
    return text.includes("Stopped.") && buttonHidden && (await statusText()) === "Connected";
  }, 30_000);
  note("Stop: Stopped.");

  const projectAuthority = await runProjectPolicySmoke(evaluate, statusText, transcriptText, panelError, project.project, sessionId);

  await evaluate(panelExpression(`
    document.getElementById('menu').open = true;
    document.getElementById('menu-history').click();
    return true;
  `));
  await waitFor("history drawer", async () => {
    const error = await panelError();
    if (error) {
      throw new Error(`history drawer failed: ${error}`);
    }
    return await evaluate(panelExpression(`return document.getElementById('history-dialog')?.open === true`));
  }, 5_000);
  await waitFor("project session option", async () => {
    const options = await evaluate(
      "Array.from(document.querySelectorAll('#sessions option')).map((option) => option.value).filter(Boolean)",
    );
    return Array.isArray(options) && options.length ? options : false;
  }, 10_000);
  await evaluate(panelExpression(`
    const select = document.getElementById('sessions');
    select.value = '55555555-5555-5555-5555-555555555555';
    select.dispatchEvent(new Event('change', {bubbles: true}));
    document.getElementById('load-session').click();
    return true;
  `));
  const history = await waitFor("read-only history", async () => {
    const state = await evaluate(panelExpression(`
      return {
        banner: !document.getElementById('history-banner').hidden,
        drawer: document.getElementById('history-dialog')?.open === true,
        session: document.getElementById('history-session').textContent,
        command: document.getElementById('history-copy').dataset.resumeCommand || '',
        composer: getComputedStyle(document.querySelector('.compose-dock')).display,
        sendDisabled: document.getElementById('send').disabled,
        transcript: document.getElementById('transcript').innerText,
        focused: document.activeElement?.id || '',
      };
    `));
    if (
      state.banner &&
      !state.drawer &&
      state.transcript.includes("Project policy allowed") &&
      state.composer === "none" &&
      state.sendDisabled &&
      state.focused === "history-new" &&
      state.command.includes("cake --resume")
    ) {
      return state;
    }
    const error = await panelError();
    if (error) {
      throw new Error(`history view failed: ${error}`);
    }
    return false;
  }, 20_000);
  note(`History: read-only session ${history.session}`);
  await evaluate(panelExpression(`
    window.focus();
    const button = document.getElementById('history-copy');
    button.focus();
    button.click();
    return true;
  `));
  await waitFor("copied history resume command", async () => {
    return await evaluate(panelExpression(`
      const button = document.getElementById('history-copy');
      return button.dataset.copied === 'true' || button.textContent === 'Copied';
    `));
  }, 5_000);
  note("Copy: history resume command");
  const historyCursor = await evaluate(
    "(async () => { const current = await chrome.windows.getCurrent(); const key = 'viewStartSeq:' + current.id; const stored = await chrome.storage.session.get(key); return Number.isInteger(stored?.[key]) ? stored[key] : -1; })()",
  );

  await evaluate("document.getElementById('history-new').click()");
  await waitFor("new session after history", async () => {
    const state = await evaluate(panelExpression(`
      return {
        banner: document.getElementById('history-banner').hidden,
        messages: document.querySelectorAll('#transcript .message').length,
        composer: getComputedStyle(document.querySelector('.compose-dock')).display,
        empty: document.querySelector('#transcript .empty')?.textContent || '',
        focused: document.activeElement?.id === 'prompt',
      };
    `));
    return state.banner &&
      state.messages === 0 &&
      state.composer !== "none" &&
      state.empty.includes("New project session") &&
      state.focused
      ? state
      : false;
  }, 5_000);
  note("History: new session restored the composer");
  await waitFor("new view cursor", async () => {
    const stored = await evaluate(
      "(async () => { const current = await chrome.windows.getCurrent(); const key = 'viewStartSeq:' + current.id; const stored = await chrome.storage.session.get(key); return Number.isInteger(stored?.[key]) ? stored[key] : -1; })()",
    );
    return Number.isInteger(stored) && stored > historyCursor ? stored : false;
  }, 3_000);

  await cdp.send("Page.reload", {}, sessionId);
  const reloaded = await waitFor("panel reload", async () => {
    try {
      const state = await evaluate(panelExpression(`
        return {
          status: document.getElementById('status')?.textContent || '',
          workspace: document.getElementById('workspace')?.value || '',
          mode: document.getElementById('workspace-mode')?.textContent || '',
          authorityPath: document.getElementById('authority-path')?.textContent || '',
          authorityMode: document.getElementById('authority-mode')?.textContent || '',
          messages: document.querySelectorAll('#transcript .message').length,
          empty: document.querySelector('#transcript .empty')?.textContent || '',
        };
      `));
      return state.status === "Connected" &&
        state.workspace === project.project &&
        state.authorityPath === project.project &&
        state.authorityMode.includes("Tools on")
        ? state
        : false;
    } catch {
      return false;
    }
  }, 30_000);
  if (reloaded.workspace !== project.project) {
    throw new Error(`workspace did not survive panel reload: ${reloaded.workspace || "(empty)"}`);
  }
  if (reloaded.messages !== 0) {
    throw new Error(`new-session transcript replayed after panel reload: ${reloaded.messages} messages`);
  }
  note(`Panel reload: workspace ${reloaded.mode}, empty new session retained`);

  const hostPid = Number(readFileSync(join(stateDir, "host.pid"), "utf8").trim());
  if (!Number.isInteger(hostPid) || !isAlive(hostPid)) {
    throw new Error("the smoke daemon is not running after Stop");
  }
  const expectedHost = realpathSync(hostBin);
  const hostCommand = commandFor(hostPid);
  if (!hostCommand.includes(expectedHost) && !hostCommand.includes(hostBin)) {
    throw new Error(`smoke daemon is not the expected host: ${hostCommand || `pid ${hostPid}`}`);
  }
  await waitFor("no active Cake child", async () => {
    return childPids(hostPid).length === 0;
  }, 5_000);
  note(`Daemon ${hostPid}: no active Cake child after Stop`);

  const result = {
    phrase,
    answer: oneLine(answer),
    stopped: true,
    projectAuthority,
    approvalTray: false,
    menu: "opaque, fully hit-tested, Workspaces/About clicked",
    layout: `${layout.width}px dark reduced-motion`,
    errorMapping: mappedError.text,
    optionsEnvironment: diagnostics.summary,
    workspaces: workspaceList,
    pageCharacters: attachedPage.characters,
    extensionId,
    hostMode: installedMode ? "installed" : "dist",
    hostBin: expectedHost,
    nativeManifest: nativeManifest.path,
    daemonPid: hostPid,
    completedAt: new Date().toISOString(),
  };
  writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  success = true;
  note(`PASS: ${installedMode ? "installed" : "dist"} host layout, error mapping, copy actions, page attachment, scrolling, page question, Stop, history, and project policy completed`);
}

function childPids(pid) {
  try {
    const text = execFileSync("pgrep", ["-P", String(pid)], {encoding: "utf8"}).trim();
    return text ? text.split(/\s+/).map(Number) : [];
  } catch (error) {
    if (error.status === 1) {
      return [];
    }
    throw error;
  }
}

function oneLine(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

async function cleanup() {
  try {
    if (cdp) {
      await cdp.send("Browser.close").catch(() => {});
      cdp.close();
    }
  } catch {
    // The browser may already be gone.
  }
  if (chrome) {
    const exited = chrome.exitCode !== null || chrome.signalCode !== null;
    if (!exited && chrome.pid) {
      await killAndWait(chrome.pid, "Chrome for Testing");
    }
  }
  for (const pid of stopPreviousChrome()) {
    await killAndWait(pid, "Chrome for Testing");
  }
  if (server) {
    try {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      await new Promise((resolvePromise) => server.close(resolvePromise));
    } catch {
      // The fixture server may not have started.
    }
  }
  if (chromeLogFd !== undefined) {
    try {
      closeSync(chromeLogFd);
    } catch {
      // Already closed.
    }
  }
  const daemonPid = await stopSmokeDaemon();
  rmSync(join(stateDir, "env"), {force: true});
  if (success) {
    rmSync(profileDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
    rmSync(projectsDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
    rmSync(wrapperPath, {force: true});
    if (daemonPid && isAlive(daemonPid)) {
      note(`Smoke daemon ${daemonPid} is still running; state kept at ${stateDir}`);
    } else {
      rmSync(stateDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 100});
    }
  }
}

async function stopDaemonWithLauncher(pid) {
  const openPath = findExecutable("open", ["/usr/bin/open"]);
  if (!openPath || !existsSync(launcherAppPath)) {
    return false;
  }
  const lines = [
    "#!/bin/sh",
    "set -eu",
    `export CAKE_CHROME_STATE_DIR=${shellQuote(stateDir)}`,
  ];
  for (const name of ["HOME", "PATH", "CAKE_CHROME_HOST_BIN"]) {
    const value = process.env[name];
    if (typeof value === "string" && value !== "") {
      lines.push(`export ${name}=${shellQuote(value)}`);
    }
  }
  lines.push(`${shellQuote(hostBin)} daemon stop >${shellQuote(daemonStopLogPath)} 2>&1`);
  writeFileSync(launcherScriptPath, `${lines.join("\n")}\n`, {mode: 0o700});
  chmodSync(launcherScriptPath, 0o700);
  note(`Stopping smoke daemon ${pid} through LaunchServices`);
  try {
    execFileSync(openPath, ["-n", "-W", "-a", launcherAppPath], {stdio: "pipe", timeout: 10_000});
  } catch (error) {
    note(`LaunchServices daemon stop warning: ${oneLine(error.stderr?.toString() || error.message)}`);
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && isAlive(pid)) {
    await delay(100);
  }
  return !isAlive(pid);
}

async function stopSmokeDaemon() {
  const pidPath = join(stateDir, "host.pid");
  if (!existsSync(pidPath)) {
    return null;
  }
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) {
    return null;
  }
  const command = commandFor(pid);
  if (command && !(command.includes("cake-chrome-host") && command.includes("daemon"))) {
    return null;
  }
  if (command) {
    note(`Stopping smoke daemon ${pid}`);
    await killAndWait(pid, "smoke daemon");
  }
  if (!isAlive(pid)) {
    return null;
  }
  if (await stopDaemonWithLauncher(pid)) {
    return null;
  }
  note(`Smoke daemon ${pid} is outside this sandbox; stop it with CAKE_CHROME_STATE_DIR=${stateDir} ${hostBin} daemon stop`);
  return pid;
}

async function main() {
  await prepare();
  await runSmoke();
}

try {
  await main();
} catch (error) {
  note(`FAIL: ${error.message}`);
  if (error.stack) {
    note(error.stack);
  }
  if (chromeLogPath) {
    note(`Chrome log: ${chromeLogPath}`);
  }
  process.exitCode = 1;
} finally {
  try {
    await cleanup();
  } catch (error) {
    note(`cleanup warning: ${error.message}`);
  }
  note(`Smoke log: ${smokeLogPath}`);
  if (!success) {
    note(`State kept for debugging: ${stateDir}`);
  }
  writeSmokeLog();
}
