import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// This hook runs with the workspace as its cwd, and on Windows a bare command
// name is resolved from the child cwd before PATH, so a workspace-planted
// bash.exe or python.exe would be executed instead of the real interpreter.
// Pinning the child cwd to this script's own directory removes the workspace
// from executable resolution; a workspace-owned hook script is already code
// execution, so it gains nothing from the cwd.
const trustedCwd = dirname(fileURLToPath(import.meta.url));

function fail(message) {
  process.stderr.write(`[syntax-check] ${String(message).trim()}\n`);
  process.exit(2);
}
function resolveValidator(command) {
  if (command === process.execPath) return command;
  const workspace = realpathSync(process.cwd());
  for (const directory of (process.env.PATH || "").split(delimiter).filter(isAbsolute)) {
    try {
      const executable = realpathSync(join(directory, command + (process.platform === "win32" ? ".exe" : "")));
      const location = relative(workspace, executable);
      if (!location || (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`))) continue;
      accessSync(executable, constants.X_OK);
      if (statSync(executable).isFile()) return executable;
    } catch { /* Try the next absolute, external PATH entry. */ }
  }
  return undefined;
}
function run(command, args, options = {}) {
  const executable = resolveValidator(command);
  if (!executable) return { status: null, error: new Error(`validator unavailable: ${command}`) };
  return spawnSync(executable, args, {
    encoding: "utf8", windowsHide: true, timeout: 8000, cwd: options.workspace ? process.cwd() : trustedCwd,
    stdio: [options.inputFd ?? (options.discardOutput ? "ignore" : "pipe"), options.discardOutput ? "ignore" : "pipe", "pipe"],
  });
}
function validate(command, args, options = {}) {
  let result;
  try {
    const fd = options.inputFile === undefined ? undefined : openSync(options.inputFile, "r");
    try {
      result = run(command, args, { ...options, inputFd: fd });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  } catch (error) {
    fail(`${options.inputFile ? `${options.inputFile}: ` : ""}${error.message}`);
  }
  if (result.error || result.status !== 0) {
    const message = result.error?.message || result.stderr || result.stdout || "validator failed";
    fail(`${options.inputFile ? `${options.inputFile}: ` : ""}${message}`);
  }
}

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try { input = JSON.parse(raw); } catch { fail("invalid JSON input"); }
if (input.tool_error) process.exit(0);
const suppliedPath = input.tool_input?.file_path ?? input.tool_input?.path;
if (typeof suppliedPath !== "string" || !suppliedPath) process.exit(0);
const file = resolve(process.cwd(), suppliedPath);
if (!existsSync(file)) process.exit(0);
const extension = extname(file).toLowerCase();
if ([".js", ".mjs", ".cjs"].includes(extension)) {
  validate(process.execPath, ["--check", file]);
} else if (extension === ".json") {
  try { JSON.parse(readFileSync(file, "utf8")); } catch (error) { fail(error.message); }
} else if (extension === ".sh") {
  // A WSL bash.exe cannot open a Windows path directly. Passing an open file
  // as stdin also avoids loading an arbitrarily large script into memory.
  if (run("bash", ["--version"]).status === 0) validate("bash", ["-n"], { inputFile: file });
} else if (extension === ".py") {
  const candidates = process.platform === "win32" ? [["py", ["-3"]], ["python", []]] : [["python3", []], ["python", []]];
  const candidate = candidates.find(([command, prefix]) => run(command, [...prefix, "--version"]).status === 0);
  if (candidate) {
    const [command, prefix] = candidate;
    // -I (isolated mode, Python >= 3.4) drops the cwd from sys.path and ignores
    // PYTHON* variables, so a workspace-owned ast.py or tokenize.py cannot shadow
    // the stdlib modules this syntax check imports.
    const probe = "import ast,sys,tokenize; ast.parse(tokenize.open(sys.argv[1]).read(),sys.argv[1])";
    validate(command, [...prefix, "-I", "-c", probe, file]);
  }
}
// A workspace's node_modules is untrusted code until Pi reports the project as
// trusted, so the host must state that explicitly rather than let a hook infer it.
if (input.project_trusted === true && [".js", ".mjs", ".cjs", ".json", ".jsonc", ".md", ".yaml", ".yml", ".css", ".html"].includes(extension)) {
  const prettier = join(process.cwd(), "node_modules", "prettier", "bin", "prettier.cjs");
  // Validate with local Prettier; discard formatted stdout instead of rewriting the edit.
  if (existsSync(prettier)) validate(process.execPath, [prettier, "--", file], { discardOutput: true, workspace: true });
}
