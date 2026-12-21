// Shared Chrome for Testing, CDP, and process helpers used by the real-model
// smoke and the deterministic browser integration suite. This module starts no
// browser or daemon by itself.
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
  writeFileSync,
} from "node:fs";
import {createServer} from "node:http";
import {dirname, join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

export function noteLine(message) {
  console.log(message);
}

export function tail(path, count = 30) {
  try {
    return readFileSync(path, "utf8").split("\n").slice(-count).join("\n");
  } catch {
    return "";
  }
}

export function oneLine(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function isExecutable(path) {
  try {
    const info = statSync(path);
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function findExecutable(name, candidates = []) {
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

export function findChromeIn(directory) {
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

export async function ensureChrome({
  browsersDir,
  env = process.env,
  noDownload = env.CAKE_CHROME_SMOKE_NO_DOWNLOAD === "1" ||
    env.CAKE_CHROME_INTEGRATION_NO_DOWNLOAD === "1",
  note = noteLine,
} = {}) {
  if (env.CHROME_FOR_TESTING) {
    if (!isExecutable(env.CHROME_FOR_TESTING)) {
      throw new Error(`CHROME_FOR_TESTING is not executable: ${env.CHROME_FOR_TESTING}`);
    }
    return realpathSync(env.CHROME_FOR_TESTING);
  }
  const installed = findChromeIn(browsersDir);
  if (installed) {
    return realpathSync(installed);
  }
  if (noDownload) {
    throw new Error(
      `Chrome for Testing was not found under ${browsersDir}; unset CAKE_CHROME_NO_DOWNLOAD or set CHROME_FOR_TESTING`,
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

export function unpackedExtensionId(extension) {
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

export function commandFor(pid) {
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

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export async function killAndWait(pid, label, note = noteLine) {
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

export function processesForProfile(profileDir) {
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

export async function waitFor(label, check, timeout = 30_000, interval = 100) {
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

export class CDP {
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

export async function targetsOfType(cdp, type) {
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

export function evaluateInTarget(cdp, sessionId) {
  return async (expression) => {
    const result = await cdp.send(
      "Runtime.evaluate",
      {expression, awaitPromise: true, returnByValue: true, userGesture: true},
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "target evaluation failed");
    }
    return result.result?.value;
  };
}

export async function extensionServiceWorkerId(cdp, extensionDir) {
  const expected = unpackedExtensionId(extensionDir);
  const result = await cdp.send("Target.getTargets");
  const target = (result.targetInfos || []).find((candidate) =>
    candidate.type === "service_worker" &&
    candidate.url === `chrome-extension://${expected}/background.js`,
  );
  return target ? expected : null;
}

export async function discoverExtensionId(cdp, extensionDir) {
  return await waitFor("extension service worker", () => extensionServiceWorkerId(cdp, extensionDir), 20_000);
}

export function panelExpression(body) {
  return `(() => { ${body} })()`;
}

export function writeNativeManifest({profileDir, hostBin, extensionId}) {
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

export async function startHttpServer(handler) {
  const server = createServer(handler);
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const {port} = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    url(path = "/") {
      return `http://127.0.0.1:${port}${path}`;
    },
    async close() {
      try {
        if (typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
        await new Promise((resolvePromise) => server.close(resolvePromise));
      } catch {
        // The fixture server may not have started.
      }
    },
  };
}

function ensureLauncherApp(launcherDir, note = noteLine) {
  const appPath = join(launcherDir, "CakeChromeLauncher.app");
  const scriptPath = join(launcherDir, "run.sh");
  const launcherLogPath = join(launcherDir, "launcher.log");
  const runner = join(appPath, "Contents", "MacOS", "run");
  if (!existsSync(runner)) {
    const contents = join(appPath, "Contents");
    const macos = join(contents, "MacOS");
    mkdirSync(macos, {recursive: true});
    writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>run</string>
<key>CFBundleIdentifier</key><string>com.travisennis.cake-chrome-launcher</string>
<key>CFBundleName</key><string>Cake Chrome Launcher</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
`);
    writeFileSync(
      runner,
      `#!/bin/sh\nexec /bin/sh ${shellQuote(scriptPath)} >${shellQuote(launcherLogPath)} 2>&1\n`,
      {mode: 0o700},
    );
    chmodSync(runner, 0o700);
    try {
      execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {stdio: "pipe"});
    } catch (error) {
      note(`Launcher signing warning: ${oneLine(error.stderr?.toString() || error.message)}`);
    }
  }
  return {appPath, scriptPath, launcherLogPath};
}

export function runLaunchServicesScript({launcherDir, script, note = noteLine, timeout = 15_000}) {
  if (process.platform !== "darwin") {
    throw new Error("LaunchServices scripts are only available on macOS");
  }
  const openPath = findExecutable("open", ["/usr/bin/open"]);
  if (!openPath) {
    throw new Error("open was not found");
  }
  mkdirSync(launcherDir, {recursive: true});
  const launcher = ensureLauncherApp(launcherDir, note);
  writeFileSync(launcher.scriptPath, script, {mode: 0o700});
  chmodSync(launcher.scriptPath, 0o700);
  execFileSync(openPath, ["-n", "-W", "-a", launcher.appPath], {stdio: "pipe", timeout});
  return {appPath: launcher.appPath, scriptPath: launcher.scriptPath, logPath: launcher.launcherLogPath};
}

export function stopDaemon({hostBin, stateDir, launcherDir, note = noteLine}) {
  const pidPath = join(stateDir, "host.pid");
  let pid = 0;
  try {
    pid = Number(readFileSync(pidPath, "utf8").trim());
  } catch {
    // Already stopped.
  }
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) {
    return {stopped: false, alreadyStopped: true, pid};
  }
  const env = {...process.env, CAKE_CHROME_STATE_DIR: stateDir};
  const direct = spawnSync(hostBin, ["daemon", "stop"], {env, encoding: "utf8"});
  if (direct.status === 0) {
    return {stopped: !isAlive(pid), alreadyStopped: false, pid, output: direct.stdout};
  }
  if (process.platform === "darwin" && launcherDir) {
    const logPath = join(stateDir, "daemon-stop.log");
    const lines = ["#!/bin/sh", "set -eu"];
    for (const name of ["CAKE_CHROME_STATE_DIR", "HOME", "PATH", "TMPDIR"]) {
      const value = name === "CAKE_CHROME_STATE_DIR" ? stateDir : env[name];
      if (typeof value === "string" && value !== "") {
        lines.push(`export ${name}=${shellQuote(value)}`);
      }
    }
    lines.push(`${shellQuote(hostBin)} daemon stop >${shellQuote(logPath)} 2>&1`);
    try {
      runLaunchServicesScript({launcherDir, script: `${lines.join("\n")}\n`, note});
      return {stopped: !isAlive(pid), alreadyStopped: false, pid, output: tail(logPath)};
    } catch (error) {
      return {
        stopped: !isAlive(pid),
        alreadyStopped: false,
        pid,
        output: direct.stderr || error.message,
      };
    }
  }
  return {
    stopped: !isAlive(pid),
    alreadyStopped: false,
    pid,
    output: direct.stderr || direct.stdout,
  };
}

function writeChromeLauncherScript({launcher, chromePath, args, env, chromeLogPath, exportNames = []}) {
  const lines = ["#!/bin/sh", "set -eu"];
  const names = new Set([
    "CAKE_CHROME_STATE_DIR",
    "CAKE_BIN",
    "CAKE_CHROME_HOST",
    "CAKE_CHROME_HOST_BIN",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "HOME",
    "PATH",
    "TMPDIR",
    ...exportNames,
  ]);
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value !== "") {
      lines.push(`export ${name}=${shellQuote(value)}`);
    }
  }
  lines.push(
    `${shellQuote(chromePath)} ${args.map((arg) => shellQuote(arg)).join(" ")} >${shellQuote(chromeLogPath)} 2>&1 &`,
  );
  lines.push("wait $!");
  writeFileSync(launcher.scriptPath, `${lines.join("\n")}\n`, {mode: 0o700});
  chmodSync(launcher.scriptPath, 0o700);
}

export function launchChromeForTesting({
  chromePath,
  profileDir,
  extensionDir,
  stateDir,
  logPath,
  launcherDir,
  extraEnv = {},
  extraArgs = [],
  direct = false,
  note = noteLine,
  exportEnvNames = [],
}) {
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
    // GitHub-hosted Ubuntu runners block unprivileged user namespaces with
    // AppArmor, so Chrome's own sandbox cannot start there. Test launches use
    // disposable profiles and local fixtures only.
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ...extraArgs,
  ];
  const env = {...process.env, ...extraEnv, CAKE_CHROME_STATE_DIR: stateDir};
  mkdirSync(profileDir, {recursive: true});
  rmSync(join(profileDir, "DevToolsActivePort"), {force: true});
  mkdirSync(dirname(logPath), {recursive: true});
  const openPath = !direct && process.platform === "darwin" ? findExecutable("open", ["/usr/bin/open"]) : null;
  const handle = {
    chrome: null,
    launchMode: openPath ? "open" : "direct",
    launchStderr: "",
    logFd: undefined,
    logPath,
    profileDir,
  };
  if (openPath) {
    if (!launcherDir) {
      throw new Error("launcherDir is required for the macOS LaunchServices launcher");
    }
    mkdirSync(launcherDir, {recursive: true});
    const launcher = ensureLauncherApp(launcherDir, note);
    writeChromeLauncherScript({
      launcher,
      chromePath,
      args,
      env,
      chromeLogPath: logPath,
      exportNames: exportEnvNames,
    });
    note(`Chrome launch: LaunchServices helper (${launcher.appPath})`);
    handle.chrome = spawn(openPath, ["-n", "-W", "-a", launcher.appPath], {stdio: ["ignore", "ignore", "pipe"]});
    handle.chrome.stderr.on("data", (chunk) => {
      handle.launchStderr += chunk;
    });
  } else {
    if (!direct && process.platform === "darwin") {
      note("Chrome launch: open was not found; using the direct executable");
    }
    note("Chrome launch: direct executable");
    handle.logFd = openSync(logPath, "w");
    handle.chrome = spawn(chromePath, args, {
      env,
      stdio: ["ignore", handle.logFd, handle.logFd],
    });
  }
  return handle;
}

export async function waitForDevTools(profileDir, handle, timeout = 30_000) {
  const activePort = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (existsSync(activePort)) {
      const lines = readFileSync(activePort, "utf8").trim().split("\n");
      if (lines.length >= 2 && lines[0] && lines[1]) {
        return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
      }
    }
    const chrome = handle.chrome;
    if (handle.launchMode === "direct" && chrome && (chrome.exitCode !== null || chrome.signalCode !== null)) {
      throw new Error(`Chrome exited before opening DevTools (direct launch).\n${tail(handle.logPath)}`);
    }
    if (
      handle.launchMode === "open" &&
      chrome &&
      chrome.exitCode !== null &&
      chrome.exitCode !== 0
    ) {
      throw new Error(
        `LaunchServices could not open Chrome (exit ${chrome.exitCode}).\n${tail(handle.logPath)}\n${handle.launchStderr}`,
      );
    }
    await delay(100);
  }
  throw new Error(
    `Chrome did not open DevTools at ${activePort} (${handle.launchMode} launch).\n${tail(handle.logPath)}`,
  );
}

export function closeChromeLog(handle) {
  if (handle?.logFd !== undefined) {
    try {
      closeSync(handle.logFd);
    } catch {
      // Already closed.
    }
    handle.logFd = undefined;
  }
}

export function childPids(pid) {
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
