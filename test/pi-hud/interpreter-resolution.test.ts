import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

// index.mjs resolves its HUD directory at import time, so isolate it before importing.
const hudDir = mkdtempSync(join(tmpdir(), "pi-hud-interpreter-"));
writeFileSync(join(hudDir, "pi-hud.lock"), String(process.pid));
process.env.PI_HUD_DIR = hudDir;
after(() => rmSync(hudDir, { recursive: true, force: true }));

const here = dirname(fileURLToPath(import.meta.url));
const extensionPath = join(here, "..", "..", "packages", "pi-hud", "index.mjs");

const module = await import(pathToFileURL(extensionPath).href) as {
  resolvePythonExecutable(): string;
};

// A directory the extension cannot control: the workspace Pi was started in.
const workspace = mkdtempSync(join(tmpdir(), "pi-hud-workspace-"));
after(() => rmSync(workspace, { recursive: true, force: true }));

test("a bare interpreter name resolves to an absolute path outside the current directory", () => {
  const previousCwd = process.cwd();
  const previousPython = process.env.PYTHON;
  // Plant a decoy that a cwd-relative resolution would pick up.
  copyFileSync(process.execPath, join(workspace, process.platform === "win32" ? "pythonw.exe" : "python3"));
  process.env.PYTHON = process.platform === "win32" ? "pythonw" : "python3";
  process.chdir(workspace);
  try {
    const resolved = module.resolvePythonExecutable();
    assert.ok(resolved.length > 0, "an interpreter must be resolved");
    assert.ok(isAbsolute(resolved), `the resolved interpreter must be absolute, got ${JSON.stringify(resolved)}`);
    assert.notEqual(resolved, "pythonw");
    assert.notEqual(resolved, "python3");
    assert.notEqual(resolved, join(workspace, "pythonw.exe"));
    assert.notEqual(resolved, join(workspace, "python3"));
  } finally {
    process.chdir(previousCwd);
    if (previousPython === undefined) delete process.env.PYTHON;
    else process.env.PYTHON = previousPython;
  }
});

test("resolution ignores relative PATH entries and absolute workspace entries and fails closed", () => {
  const oldCwd = process.cwd();
  const oldPath = process.env.PATH;
  const oldPython = process.env.PYTHON;
  process.chdir(workspace);
  process.env.PYTHON = "python3";
  process.env.PATH = [".", workspace].join(delimiter);
  try {
    copyFileSync(process.execPath, join(workspace, process.platform === "win32" ? "python3.exe" : "python3"));
    assert.throws(() => module.resolvePythonExecutable(), /No Python interpreter/);
    process.env.PYTHON = join(workspace, process.platform === "win32" ? "python3.exe" : "python3");
    assert.throws(() => module.resolvePythonExecutable(), /No Python interpreter/);
  } finally {
    process.chdir(oldCwd);
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldPython === undefined) delete process.env.PYTHON; else process.env.PYTHON = oldPython;
  }
});

test("external environment launch paths are preserved without admitting workspace aliases", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-hud-environment-"));
  const previousCwd = process.cwd(), previousPython = process.env.PYTHON, previousPath = process.env.PATH;
  try {
    const bin = join(root, "bin"), alias = join(root, "environment-bin");
    mkdirSync(bin);
    const filename = process.platform === "win32" ? "python3.exe" : "python3";
    copyFileSync(process.execPath, join(bin, filename));
    symlinkSync(bin, alias, process.platform === "win32" ? "junction" : "dir");
    process.chdir(workspace);
    process.env.PYTHON = join(alias, filename);
    assert.equal(module.resolvePythonExecutable(), join(alias, filename));
    process.env.PYTHON = "python3";
    process.env.PATH = alias;
    assert.equal(module.resolvePythonExecutable(), join(alias, filename));
    const localAlias = join(workspace, "environment-bin");
    symlinkSync(bin, localAlias, process.platform === "win32" ? "junction" : "dir");
    process.env.PYTHON = join(localAlias, filename);
    assert.throws(() => module.resolvePythonExecutable(), /No Python interpreter/);
    rmSync(localAlias);
  } finally {
    process.chdir(previousCwd);
    if (previousPython === undefined) delete process.env.PYTHON; else process.env.PYTHON = previousPython;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("external executable symlinks retain their virtual-environment launch path", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "pi-hud-venv-"));
  const previousPython = process.env.PYTHON;
  try {
    const executable = join(root, "python3");
    symlinkSync(process.execPath, executable);
    process.env.PYTHON = executable;
    assert.equal(module.resolvePythonExecutable(), executable);
  } finally {
    if (previousPython === undefined) delete process.env.PYTHON; else process.env.PYTHON = previousPython;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicitly configured absolute interpreter is kept as configured", () => {
  const previousPython = process.env.PYTHON;
  const configured = process.execPath;
  process.env.PYTHON = configured;
  try {
    assert.equal(module.resolvePythonExecutable(), configured);
  } finally {
    if (previousPython === undefined) delete process.env.PYTHON;
    else process.env.PYTHON = previousPython;
  }
});
