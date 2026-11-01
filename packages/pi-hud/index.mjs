import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = process.env.HOME || process.env.USERPROFILE || ".";
const PI_DIR = join(HOME, ".pi");
const HUD_DIR = process.env.PI_HUD_DIR || PI_DIR;
const LOCK_FILE = join(HUD_DIR, "pi-hud.lock");
const PID_DIR = join(HUD_DIR, "pi-hud-pids");

let hudProcess = null;
let registrationFile = null;
let registrationToken = null;
let registered = false;
let retryTimer = null;
let shuttingDown = false;

const AGENT_STATE_ENTRY = "pi-hud:agent-state";
const SUBAGENT_COST_ENTRY = "pi-hud:subagent-cost";

function persistAgentState(pi, active) {
  try {
    pi.appendEntry(AGENT_STATE_ENTRY, { active });
  } catch {
    // HUD status must never affect the Pi run.
  }
}

function numericCost(value) {
  if (value && typeof value === "object") {
    for (const key of ["total", "costUsd", "totalCost", "cost"]) {
      const cost = numericCost(value[key]);
      if (cost > 0) return cost;
    }
    return 0;
  }
  const cost = Number(value);
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

function persistSubagentCost(pi, event) {
  const id = event?.id ?? event?.runId;
  if (id === undefined || id === null || id === "") return;
  const cost = Math.max(
    numericCost(event?.usage?.cost),
    numericCost(event?.usage?.costUsd),
    numericCost(event?.totalCost),
    numericCost(event?.cost),
  );
  try {
    pi.appendEntry(SUBAGENT_COST_ENTRY, { id: String(id), cost });
  } catch {
    // HUD accounting must never affect the Pi run.
  }
}

const extDir = dirname(fileURLToPath(import.meta.url));
const hudScript = join(extDir, "pi_hud.py");

function registerTerminal() {
  if (registered) return;
  mkdirSync(PID_DIR, { recursive: true });
  registrationFile = join(PID_DIR, `${process.pid}.json`);
  try {
    const record = JSON.parse(readFileSync(registrationFile, "utf8"));
    if (record.pid === process.pid) {
      registrationToken = record.token;
      registered = true;
      return;
    }
  } catch {
    // Register below when the file is missing or invalid.
  }
  const token = randomUUID();
  registrationToken = token;
  writeFileSync(
    registrationFile,
    JSON.stringify({ pid: process.pid, token }),
    { encoding: "utf8", flag: "w" },
  );
  registered = true;
}

function unregisterTerminal() {
  if (!registrationFile) return;
  try {
    const record = JSON.parse(readFileSync(registrationFile, "utf8"));
    if (record.pid === process.pid && record.token === registrationToken) {
      unlinkSync(registrationFile);
    }
  } catch {
    // The file was already removed or the process is shutting down.
  }
  registrationFile = null;
  registrationToken = null;
  registered = false;
}

function hudIsAlive() {
  try {
    if (!existsSync(LOCK_FILE)) return false;
    const pid = Number.parseInt(readFileSync(LOCK_FILE, "utf8").trim(), 10);
    if (!Number.isInteger(pid)) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function resolvePython() {
  const configured = process.env.PYTHON;
  if (configured) {
    if (process.platform === "win32" && configured.toLowerCase().endsWith("python.exe")) {
      const pythonw = configured.slice(0, -"python.exe".length) + "pythonw.exe";
      try {
        accessSync(pythonw, constants.X_OK);
        return pythonw;
      } catch {
        // Keep the explicitly configured interpreter as a fallback.
      }
    }
    return configured;
  }
  if (process.platform === "win32" && process.env.VIRTUAL_ENV) {
    const pythonw = join(process.env.VIRTUAL_ENV, "Scripts", "pythonw.exe");
    try {
      accessSync(pythonw, constants.X_OK);
      return pythonw;
    } catch {
      // Fall through to a PATH-based interpreter.
    }
  }
  return process.platform === "win32" ? "pythonw" : "python3";
}

// A bare interpreter name is resolved from the child cwd on Windows before PATH,
// so a workspace-planted pythonw.exe would start instead of Python. Check both
// launch and real paths, but preserve the launch path for external virtualenvs.
function resolvePythonExecutable() {
  const candidate = resolvePython();
  const workspace = realpathSync(process.cwd());
  const inWorkspace = (target) => {
    const location = relative(workspace, target);
    return !location || (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`));
  };
  const directories = isAbsolute(candidate) ? [""] : (process.env.PATH || "").split(delimiter).filter(isAbsolute);
  const suffixes = process.platform === "win32" && !extname(candidate) ? [".exe"] : [""];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      try {
        const executable = directory ? join(directory, candidate + suffix) : candidate;
        // A venv's symlink must keep its argv[0]/pyvenv.cfg location. Checking
        // the launch path too prevents workspace links to external binaries.
        if (inWorkspace(executable) || inWorkspace(realpathSync(dirname(executable))) || inWorkspace(realpathSync(executable))) continue;
        accessSync(executable, constants.X_OK);
        if (statSync(executable).isFile()) return executable;
      } catch {
        // Try the next absolute PATH entry; never execute a lookup utility.
      }
    }
  }
  throw new Error("No Python interpreter found outside the workspace on absolute PATH entries");
}

function reportStartup(message) {
  try {
    mkdirSync(HUD_DIR, { recursive: true });
    appendFileSync(join(HUD_DIR, "pi-hud.log"), `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Diagnostics must never affect the Pi host.
  }
}

function scheduleStart() {
  if (shuttingDown || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    startHUD();
  }, 2000);
  retryTimer.unref?.();
}

function startHUD() {
  if (shuttingDown) return;
  try {
    registerTerminal();
  } catch (err) {
    reportStartup(`Failed to register terminal: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (hudIsAlive() || hudProcess) return;
  try {
    hudProcess = spawn(resolvePythonExecutable(), [hudScript, "--managed"], {
      cwd: extDir,
      env: { ...process.env, PI_HUD_DIR: HUD_DIR },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    hudProcess.once("error", (err) => {
      reportStartup(`HUD process failed: ${err.message}`);
      hudProcess = null;
      scheduleStart();
    });
    hudProcess.once("exit", () => {
      hudProcess = null;
      if (!shuttingDown && registered && !hudIsAlive()) scheduleStart();
    });
    hudProcess.unref();
    reportStartup(`HUD window started (PID: ${hudProcess.pid})`);
  } catch (err) {
    reportStartup(`Failed to start: ${err instanceof Error ? err.message : String(err)}`);
    hudProcess = null;
    scheduleStart();
  }
}

const EXIT_STATE = Symbol.for("@dianel/pi-hud/exit");

// Pi imports extensions without a module cache, so /reload re-evaluates this module.
// Keep one process-wide exit listener that calls the latest instance's cleanup.
function installExitHook() {
  const state = (globalThis[EXIT_STATE] ??= { cleanup: null, installed: false });
  state.cleanup = () => {
    shuttingDown = true;
    unregisterTerminal();
  };
  if (!state.installed) {
    state.installed = true;
    process.once("exit", () => state.cleanup?.());
  }
}

function stopHUD() {
  shuttingDown = true;
  if (retryTimer) clearTimeout(retryTimer);
  unregisterTerminal();
  hudProcess = null;
}

export default function piHUD(pi) {
  pi.events.on("subagents:completed", (event) => persistSubagentCost(pi, event));
  pi.events.on("subagents:failed", (event) => persistSubagentCost(pi, event));

  // Factories also run in invocations that never start a session, so startup,
  // timers, and process listeners belong to session_start.
  pi.on("session_start", () => {
    persistAgentState(pi, false);
    installExitHook();
    startHUD();
  });

  pi.on("before_agent_start", () => {
    startHUD();
  });

  pi.on("agent_start", () => {
    persistAgentState(pi, true);
  });

  pi.on("agent_settled", () => {
    persistAgentState(pi, false);
  });

  pi.on("session_shutdown", () => {
    persistAgentState(pi, false);
  });

  // session_shutdown is not the lifetime end of a Pi terminal. The shared HUD
  // must remain available for other terminals; the exit hook owns cleanup.
}

// Exported for tests: a bare interpreter name must never be resolved from the
// workspace cwd on Windows, so the HUD verifies it in a trusted directory first.
export { resolvePythonExecutable };
