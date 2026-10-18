import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import workspaceHistoryExtension from "../../packages/pi-workspace-history/.pi/extensions/workspace-history.ts";

// Load private operations without adding a public testing API to the extension.
// Only fs.cp is intercepted, to deterministically exercise both I/O failure phases.
const sourcePath = path.resolve("packages/pi-workspace-history/.pi/extensions/workspace-history.ts");
const moduleDir = await mkdtemp(path.join(tmpdir(), "pi-history-test-module-"));
let source = (await readFile(sourcePath, "utf8")).replaceAll("\r\n", "\n");
source = source.replace('"@earendil-works/pi-coding-agent"', JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent")))
  .replace("createRequire(import.meta.url)", `createRequire(${JSON.stringify(pathToFileURL(sourcePath).href)})`)
  .replace("  cp,\n", "  cp as originalCp,\n");
assert.ok(source.includes("cp as originalCp"));
source += `
let copyCount = 0, failCopy = 0, persistentCopyFailure = false;
const cp: typeof originalCp = (...args) => {
  copyCount++;
  if (failCopy > 0 && (failCopy === copyCount || persistentCopyFailure && copyCount >= failCopy)) return Promise.reject(new Error("injected copy failure"));
  return originalCp(...args);
};
export function failCopyAt(n: number, persistent = false) { copyCount = 0; failCopy = n; persistentCopyFailure = persistent; }
export { loadWorkspaceHistorySettings, evaluateWorkspaceHistoryAvailability, createSnapshotCommit,
  restoreSnapshotCommit, restoreSnapshotCommitSafely, execGit, waitForShadowRepoIndexLock };
`;
const modulePath = path.join(moduleDir, "extension.mts");
await writeFile(modulePath, source);
type State = Record<string, unknown>;
type Settings = { enabled: boolean | string; storageDir: string; excludePatterns: string[] };
const operations = await import(pathToFileURL(modulePath).href) as {
  default: typeof workspaceHistoryExtension;
  failCopyAt(n: number, persistent?: boolean): void;
  loadWorkspaceHistorySettings(ctx: ExtensionCommandContext): Promise<Settings>;
  evaluateWorkspaceHistoryAvailability(ctx: ExtensionCommandContext, state?: State): Promise<{ enabled: boolean; reason?: string }>;
  createSnapshotCommit(pi: ExtensionAPI, ctx: ExtensionCommandContext, label: string, state?: State): Promise<string>;
  restoreSnapshotCommit(pi: ExtensionAPI, ctx: ExtensionCommandContext, commit: string, state?: State): Promise<void>;
  restoreSnapshotCommitSafely(pi: ExtensionAPI, ctx: ExtensionCommandContext, commit: string, state?: State): Promise<string>;
  execGit(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string[]): Promise<string>;
  waitForShadowRepoIndexLock(ctx: ExtensionCommandContext, state?: State): Promise<boolean>;
};
after(async () => { await rm(moduleDir, { recursive: true, force: true, maxRetries: 10 }); });

type Entry = { id: string; parentId: string | null; type: string; customType?: string; data?: unknown; message?: { role: string; content: string | unknown[] } };
type Handler = (event: unknown, ctx: ExtensionCommandContext) => Promise<unknown>;
type Command = { handler(args: string, ctx: ExtensionCommandContext): Promise<void> };
async function fixture(config: Record<string, unknown> = {}, extension = workspaceHistoryExtension) {
  const root = await mkdtemp(path.join(tmpdir(), "pi-history-safety-"));
  const cwd = path.join(root, "project"), storage = path.join(root, "storage"), agent = path.join(root, "agent");
  await mkdir(path.join(cwd, ".pi"), { recursive: true });
  await mkdir(agent);
  const settings = { enabled: true, storageDir: storage, ...config };
  await writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ workspaceHistory: settings }));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  const calls: { args: string[]; timeout?: number }[] = [];
  const events = new Map<string, Handler>(), commands = new Map<string, Command>();
  const entries: Entry[] = [];
  const notices: string[] = [];
  let leaf: string | null = null, trusted = true, idle = true;
  let navigation: "success" | "cancel" | "throw" | "post-commit-throw" = "success";
  let navigationCount = 0;
  const pi = {
    on(name: string, handler: Handler) { events.set(name, handler); },
    registerCommand(name: string, command: Command) { commands.set(name, command); },
    setLabel() {},
    appendEntry(customType: string, data: unknown) { add({ id: `custom-${entries.length}`, type: "custom", customType, data }); },
    exec(command: string, args: string[], options: { cwd?: string; timeout?: number } = {}) {
      calls.push({ args, timeout: options.timeout });
      return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd: options.cwd, windowsHide: true });
        let stdout = "", stderr = "", killed = false;
        const timer = options.timeout ? setTimeout(() => { killed = true; child.kill(); }, options.timeout) : undefined;
        child.stdout.on("data", b => stdout += b);
        child.stderr.on("data", b => stderr += b);
        child.on("error", e => { clearTimeout(timer); reject(e); });
        child.on("close", code => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, killed }); });
      });
    },
  } as unknown as ExtensionAPI;
  function add(entry: Omit<Entry, "parentId">) { entries.push({ ...entry, parentId: leaf }); leaf = entry.id; }
  const ctx = {
    cwd, isProjectTrusted: () => trusted, isIdle: () => idle,
    sessionManager: {
      getSessionId: () => "session", getEntries: () => entries,
      getEntry: (id: string) => entries.find(e => e.id === id), getLeafId: () => leaf,
      getTree: () => entries,
      getBranch() { const branch: Entry[] = []; let id = leaf; while (id) { const e = entries.find(x => x.id === id); if (!e) break; branch.unshift(e); id = e.parentId; } return branch; },
    },
    waitForIdle: async () => {},
    navigateTree: async (id: string) => {
      navigationCount++;
      if (navigation === "cancel") return { cancelled: true };
      if (navigation === "throw") throw Error("navigation failed");
      const entry = entries.find(e => e.id === id);
      leaf = entry?.message?.role === "user" ? entry.parentId : id;
      if (navigation === "post-commit-throw") throw Error("post-navigation failed");
      return { cancelled: false };
    },
    ui: { notify: (message: string) => notices.push(message), setEditorText() {} },
  } as unknown as ExtensionCommandContext;
  extension(pi);
  const hash = createHash("sha256").update(path.normalize(await realpath(cwd))).digest("hex").slice(0, 24);
  const session = path.join(storage, "workspaces", hash, "sessions", "session");
  return { root, cwd, storage, agent, pi, ctx, calls, events, commands, notices, session, add,
    setTrusted(v: boolean) { trusted = v; }, setNavigation(v: typeof navigation) { navigation = v; },
    setIdle(v: boolean) { idle = v; },
    async message(id: string, role: string, content: string | unknown[] = []) {
      const message = { role, content };
      await events.get("message_start")?.({ message }, ctx);
      add({ id, type: "message", message });
    },
    navigationCount: () => navigationCount,
    async cleanup() {
      operations.failCopyAt(0);
      await events.get("session_shutdown")?.({}, ctx);
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

test("auto mode accepts every current-directory project marker but not ancestor-only markers", async () => {
  const f = await fixture({ enabled: "auto" });
  try {
    await writeFile(path.join(f.root, "package.json"), "{}");
    assert.equal((await operations.evaluateWorkspaceHistoryAvailability(f.ctx)).enabled, false);
    for (const marker of [".git", "package.json", "pnpm-workspace.yaml", "pyproject.toml", "Cargo.toml", "go.mod", "composer.json", "pom.xml", "build.gradle", "build.gradle.kts", "tsconfig.json"]) {
      await writeFile(path.join(f.cwd, marker), "");
      assert.equal((await operations.evaluateWorkspaceHistoryAvailability(f.ctx)).enabled, true, marker);
      await rm(path.join(f.cwd, marker));
    }
    await writeFile(path.join(f.cwd, ".pi", "settings.json"), JSON.stringify({ workspaceHistory: { enabled: "auto", storageDir: f.storage, requireProjectMarker: false } }));
    assert.equal((await operations.evaluateWorkspaceHistoryAvailability(f.ctx)).enabled, true);
  } finally { await f.cleanup(); }
});

async function turnFixture(persistentExclude = true, extension = workspaceHistoryExtension) {
  const f = await fixture({ excludePatterns: persistentExclude ? ["private.txt"] : [] }, extension);
  await writeFile(path.join(f.cwd, "counter.txt"), "before");
  await writeFile(path.join(f.cwd, "private.txt"), "historic private");
  f.add({ id: "user-1", type: "message", message: { role: "user", content: "change counter" } });
  await f.events.get("before_agent_start")!({ messageType: "user", prompt: "change counter" }, f.ctx);
  await f.events.get("message_start")?.({ message: { role: "assistant", content: [] } }, f.ctx);
  await writeFile(path.join(f.cwd, "counter.txt"), "after");
  await writeFile(path.join(f.cwd, ".gitignore"), "private.txt\n");
  await writeFile(path.join(f.cwd, "private.txt"), "current private");
  f.add({ id: "assistant-1", type: "message", message: { role: "assistant", content: [] } });
  await f.events.get("turn_end")!({ message: { role: "assistant" }, messageEntryId: "assistant-1", toolResultEntryIds: [] }, f.ctx);
  return f;
}

test("undo and redo restore real files and update redo only after navigation succeeds", async () => {
  const f = await turnFixture();
  try {
    await f.commands.get("undo")!.handler("", f.ctx);
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "before");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal(f.ctx.sessionManager.getLeafId(), null);
    await f.commands.get("redo")!.handler("", f.ctx);
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "after");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal(f.ctx.sessionManager.getLeafId(), "assistant-1");
    assert.deepEqual(JSON.parse(await readFile(path.join(f.session, "redo.json"), "utf8")).stack, []);
  } finally { await f.cleanup(); }
});

for (const run of ["custom", "user", "custom-edit"] as const) {
  test(`queued steering owns its snapshots after a ${run} response, including tool-result leaves`, async () => {
    const f = await turnFixture();
    try {
      const snapshotFile = path.join(f.session, "turn-snapshots.json");
      const original = await readFile(snapshotFile, "utf8");
      f.setIdle(false);
      const custom = run !== "user";
      const activePrompt = "active request";
      await f.events.get("before_agent_start")!(custom
        ? { messageType: "custom", message: { customType: "probe", content: "no user edit" } }
        : { messageType: "user", prompt: activePrompt }, f.ctx);
      await f.events.get("turn_start")!({}, f.ctx);
      await f.message("active-input", custom ? "custom" : "user", activePrompt);
      await f.events.get("input")!({ source: "interactive", text: "steering request" }, f.ctx);
      await f.message("active-assistant", "assistant");
      const activeValue = run === "custom" ? "after" : run === "user" ? "active" : "custom edit";
      await writeFile(path.join(f.cwd, "counter.txt"), activeValue);
      await f.events.get("turn_end")!({ message: { role: "assistant" }, messageEntryId: "active-assistant", toolResultEntryIds: [] }, f.ctx);
      if (custom) {
        assert.equal(await readFile(snapshotFile, "utf8"), original, "a custom response must not consume queued user input");
      } else {
        const activeTurns = JSON.parse(await readFile(snapshotFile, "utf8")).turns;
        assert.equal(activeTurns.at(-1).promptText, activePrompt, "queued input must not overwrite the active prompt");
        assert.equal(activeTurns.at(-1).userEntryId, "active-input");
      }

      // Native Pi emits turn_start BEFORE appending queued user messages.
      await f.events.get("turn_start")!({}, f.ctx);
      await f.message("steering-user", "user", [{ type: "text", text: "steering request" }]);
      await f.message("steering-tool-call", "assistant");
      await writeFile(path.join(f.cwd, "counter.txt"), "steered");
      await f.message("steering-tool-result", "toolResult");
      await f.events.get("turn_end")!({ message: { role: "assistant" }, messageEntryId: "steering-tool-call", toolResultEntryIds: ["steering-tool-result"] }, f.ctx);
      let turns = JSON.parse(await readFile(snapshotFile, "utf8")).turns;
      assert.equal(turns.at(-1).assistantEntryId, "steering-tool-call", "persisted assistant ID must win over a tool-result leaf");
      await f.events.get("turn_start")!({}, f.ctx);
      await f.message("steering-final", "assistant");
      await f.events.get("turn_end")!({ message: { role: "assistant" }, messageEntryId: "steering-final", toolResultEntryIds: [] }, f.ctx);
      await f.events.get("agent_end")!({}, f.ctx);
      f.setIdle(true);
      turns = JSON.parse(await readFile(snapshotFile, "utf8")).turns;
      const steered = turns.filter((turn: { userEntryId: string }) => turn.userEntryId === "steering-user");
      assert.equal(steered.length, 2);
      assert.ok(steered.every((turn: { promptText: string }) => turn.promptText === "steering request"));
      assert.equal(steered.at(-1).assistantEntryId, "steering-final");
      await f.commands.get("undo")!.handler("", f.ctx);
      assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), activeValue);
      if (run === "custom-edit") {
        const navigationCount = f.navigationCount();
        await f.commands.get("undo")!.handler("", f.ctx);
        assert.equal(f.navigationCount(), navigationCount, "unanchored custom edits must remain dirty-protected");
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "custom edit");
      } else {
        await f.commands.get("undo")!.handler("", f.ctx);
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), custom ? "before" : "after");
        await f.commands.get("redo")!.handler("", f.ctx);
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), activeValue);
        await f.commands.get("redo")!.handler("", f.ctx);
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "steered");
        assert.ok(!f.notices.some(message => message.includes("unsnapshotted")));
      }
    } finally { await f.cleanup(); }
  });
}

test("cancelled and failed undo/redo roll back files and leave redo unchanged", async () => {
  const f = await turnFixture();
  try {
    for (const result of ["cancel", "throw"] as const) {
      f.setNavigation(result);
      const previous = f.navigationCount();
      await f.commands.get("undo")!.handler("", f.ctx);
      assert.equal(f.navigationCount(), previous + 1);
      assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "after");
      assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
      assert.equal(f.ctx.sessionManager.getLeafId(), "assistant-1");
    }
    f.setNavigation("success");
    await f.commands.get("undo")!.handler("", f.ctx);
    const redoBefore = await readFile(path.join(f.session, "redo.json"), "utf8");
    for (const result of ["cancel", "throw"] as const) {
      f.setNavigation(result);
      const previous = f.navigationCount();
      await f.commands.get("redo")!.handler("", f.ctx);
      assert.equal(f.navigationCount(), previous + 1);
      assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "before");
      assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
      assert.equal(await readFile(path.join(f.session, "redo.json"), "utf8"), redoBefore);
    }
  } finally { await f.cleanup(); }
});

test("cancelled undo preserves excluded files even when the target removes their gitignore rule", async () => {
  const f = await turnFixture(false);
  try {
    f.setNavigation("cancel");
    await f.commands.get("undo")!.handler("", f.ctx);
    assert.equal(f.navigationCount(), 1);
    assert.equal(await readFile(path.join(f.cwd, ".gitignore"), "utf8"), "private.txt\n");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "after");
  } finally { await f.cleanup(); }
});

test("redo refuses unsnapshotted edits even when undo leaves no current tree leaf", async () => {
  const f = await turnFixture();
  try {
    await f.commands.get("undo")!.handler("", f.ctx);
    assert.equal(f.ctx.sessionManager.getLeafId(), null);
    const redoBefore = await readFile(path.join(f.session, "redo.json"), "utf8");
    await writeFile(path.join(f.cwd, "counter.txt"), "manual edit");
    await f.commands.get("redo")!.handler("", f.ctx);
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "manual edit");
    assert.equal(await readFile(path.join(f.session, "redo.json"), "utf8"), redoBefore);
    assert.ok(f.notices.some(message => message.includes("unsnapshotted")));
  } finally { await f.cleanup(); }
});

test("a post-commit navigation exception keeps restored files and still records redo", async () => {
  const f = await turnFixture();
  try {
    f.setNavigation("post-commit-throw");
    await f.commands.get("undo")!.handler("", f.ctx);
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "before");
    assert.equal(f.ctx.sessionManager.getLeafId(), null);
    f.setNavigation("success");
    await f.commands.get("redo")!.handler("", f.ctx);
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "after");
  } finally { await f.cleanup(); }
});

async function recoveryFixture() {
  const f = await fixture();
  await writeFile(path.join(f.cwd, "private.txt"), "historic private");
  await writeFile(path.join(f.cwd, "regular.txt"), "historic regular");
  const old = await operations.createSnapshotCommit(f.pi, f.ctx, "historical", {});
  await writeFile(path.join(f.cwd, ".gitignore"), "private.txt\n");
  await writeFile(path.join(f.cwd, "private.txt"), "current private");
  await writeFile(path.join(f.cwd, "regular.txt"), "current regular");
  return { ...f, old };
}

for (const editsFiles of [false, true]) {
  test(`custom run ${editsFiles ? "with edits remains dirty" : "without edits still allows undo and redo"}`, async () => {
    const f = await turnFixture();
    try {
      await f.events.get("before_agent_start")!({ messageType: "custom", message: { customType: "task", content: "background", display: false } }, f.ctx);
      await f.events.get("turn_start")!({}, f.ctx);
      if (editsFiles) await writeFile(path.join(f.cwd, "counter.txt"), "custom edit");
      f.add({ id: "custom-assistant", type: "message", message: { role: "assistant", content: [] } });
      await f.events.get("turn_end")!({ message: { role: "assistant" }, assistantEntryId: "custom-assistant", toolResultEntryIds: [] }, f.ctx);
      await f.events.get("agent_end")!({}, f.ctx);
      const redoBefore = await readFile(path.join(f.session, "redo.json"), "utf8");
      await f.commands.get("undo")!.handler("", f.ctx);
      if (editsFiles) {
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "custom edit");
        assert.equal(f.navigationCount(), 0);
        assert.equal(await readFile(path.join(f.session, "redo.json"), "utf8"), redoBefore);
      } else {
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "before");
        assert.equal(f.navigationCount(), 1);
        await f.commands.get("redo")!.handler("", f.ctx);
        assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "after");
        assert.equal(f.ctx.sessionManager.getLeafId(), "custom-assistant");
      }
    } finally { await f.cleanup(); }
  });
}

test("a failed excluded-path backup prevents every destructive restore step", async () => {
  const f = await recoveryFixture();
  try {
    operations.failCopyAt(1);
    await assert.rejects(operations.restoreSnapshotCommitSafely(f.pi, f.ctx, f.old, {}), /injected copy failure/);
    assert.equal(await readFile(path.join(f.cwd, "regular.txt"), "utf8"), "current regular");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal(f.calls.some(call => call.args.includes("reset") || call.args.includes("clean")), false);
  } finally { await f.cleanup(); }
});

test("a failed excluded-path recovery rolls tracked files back using the original retained backup", async () => {
  const f = await recoveryFixture();
  try {
    operations.failCopyAt(2);
    const error = await operations.restoreSnapshotCommitSafely(f.pi, f.ctx, f.old, {}).then(() => undefined, e => e as Error);
    assert.ok(error);
    assert.match(error.message, /backup retained/);
    const backups = (await readdir(f.session)).filter(name => name.startsWith("excluded-backup-"));
    assert.equal(backups.length, 1);
    const backup = path.join(f.session, backups[0]!);
    assert.ok(error.message.includes(backup));
    assert.equal(await readFile(path.join(backup, "private.txt"), "utf8"), "current private");
    assert.equal(await readFile(path.join(f.cwd, "regular.txt"), "utf8"), "current regular");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal(f.calls.filter(call => call.args.includes("reset")).length, 2);
  } finally { await f.cleanup(); }
});

test("persistent recovery failure retains the original backup and reports the rollback commit", async () => {
  const f = await recoveryFixture();
  try {
    operations.failCopyAt(2, true);
    const error = await operations.restoreSnapshotCommitSafely(f.pi, f.ctx, f.old, {}).then(() => undefined, e => e as Error);
    assert.ok(error);
    assert.match(error.message, /excluded-path rollback failed/);
    assert.match(error.message, /previous tracked files in shadow commit [a-f0-9]{40}/);
    assert.equal(await readFile(path.join(f.cwd, "regular.txt"), "utf8"), "current regular");
    const backups = (await readdir(f.session)).filter(name => name.startsWith("excluded-backup-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(f.session, backups[0]!, "private.txt"), "utf8"), "current private");
    assert.ok(error.message.includes(path.join(f.session, backups[0]!)));
  } finally { await f.cleanup(); }
});

test("excluded-path recovery failure cancels undo without moving the tree or redo", async () => {
  const f = await turnFixture(false, operations.default);
  try {
    const redoFile = path.join(f.session, "redo.json");
    const redoBefore = await readFile(redoFile, "utf8");
    operations.failCopyAt(2);
    await f.commands.get("undo")!.handler("", f.ctx);
    assert.equal(await readFile(path.join(f.cwd, "counter.txt"), "utf8"), "after");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal(f.navigationCount(), 0);
    assert.equal(f.ctx.sessionManager.getLeafId(), "assistant-1");
    assert.equal(await readFile(redoFile, "utf8"), redoBefore);
    assert.ok(f.notices.some(message => message.includes("backup retained")));
  } finally { await f.cleanup(); }
});

test("rollback reuses the original exclusion backup even after reset changes gitignore", async () => {
  const f = await recoveryFixture();
  try {
    let injected = false;
    const failingPi = { exec: async (...args: Parameters<ExtensionAPI["exec"]>) => {
      const result = await f.pi.exec(...args);
      if (!injected && args[1].includes("reset") && args[1].includes(f.old)) {
        injected = true;
        return { ...result, code: 1, stderr: "injected failure after reset" };
      }
      return result;
    } } as ExtensionAPI;
    await assert.rejects(operations.restoreSnapshotCommitSafely(failingPi, f.ctx, f.old, {}), /injected failure after reset/);
    assert.equal(await readFile(path.join(f.cwd, "regular.txt"), "utf8"), "current regular");
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
    assert.equal((await readdir(f.session)).filter(name => name.startsWith("excluded-backup-")).length, 0);
  } finally { await f.cleanup(); }
});

test("restore preserves excluded content and absence from the current ignore policy, not a stale scan", async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.cwd, "artifacts"));
    await writeFile(path.join(f.cwd, "artifacts", "old.txt"), "historic artifact");
    await writeFile(path.join(f.cwd, "private.txt"), "historic private");
    const state: State = {};
    const old = await operations.createSnapshotCommit(f.pi, f.ctx, "historical", state);
    await writeFile(path.join(f.cwd, ".gitignore"), "artifacts/\nprivate.txt\n");
    await rm(path.join(f.cwd, "artifacts"), { recursive: true });
    await rm(path.join(f.cwd, "private.txt"));
    await operations.restoreSnapshotCommit(f.pi, f.ctx, old, {});
    assert.equal(await access(path.join(f.cwd, "artifacts")).then(() => true, () => false), false);
    assert.equal(await access(path.join(f.cwd, "private.txt")).then(() => true, () => false), false);
    await writeFile(path.join(f.cwd, ".gitignore"), "artifacts/\nprivate.txt\n");
    await mkdir(path.join(f.cwd, "artifacts"));
    await writeFile(path.join(f.cwd, "artifacts", "current.txt"), "current only");
    await writeFile(path.join(f.cwd, "private.txt"), "current private");
    await operations.restoreSnapshotCommit(f.pi, f.ctx, old, { lastExcludedWorkspacePaths: [] });
    assert.deepEqual(await readdir(path.join(f.cwd, "artifacts")), ["current.txt"]);
    assert.equal(await readFile(path.join(f.cwd, "private.txt"), "utf8"), "current private");
  } finally { await f.cleanup(); }
});

test("neither fresh nor old index locks are deleted without owner-death evidence", async () => {
  const f = await fixture();
  try {
    const shadow = path.join(f.root, "lock-repo");
    await mkdir(shadow);
    const lock = path.join(shadow, "index.lock");
    for (const old of [false, true]) {
      await writeFile(lock, "owned by another Git process");
      if (old) await utimes(lock, new Date(0), new Date(0));
      assert.equal(await operations.waitForShadowRepoIndexLock(f.ctx, { cachedPaths: { shadowGitDir: shadow } }), false);
      assert.equal(await readFile(lock, "utf8"), "owned by another Git process");
    }
  } finally { await f.cleanup(); }
});

test("Git execution uses native timeouts and rejects killed commands even with exit code zero", async () => {
  const f = await fixture({ gitTimeoutMs: 4000 });
  try {
    await f.commands.get("checkpoint")!.handler("timeout coverage", f.ctx);
    assert.ok(f.calls.length > 5);
    assert.ok(f.calls.every(call => call.timeout === 4000));
    const killed = { exec: async () => ({ code: 0, killed: true, stdout: "partial", stderr: "" }) } as unknown as ExtensionAPI;
    await assert.rejects(operations.execGit(killed, f.ctx, ["--version"]), /timed out|terminated/);
  } finally { await f.cleanup(); }
});

test("storage cannot overlap the workspace, including nonexistent symlink descendants", async () => {
  const f = await fixture();
  try {
    const alias = path.join(f.root, "alias");
    await symlink(f.cwd, alias, process.platform === "win32" ? "junction" : "dir");
    for (const storageDir of [f.cwd, path.join(f.cwd, "history"), f.root, path.join(alias, "missing", "history")]) {
      await writeFile(path.join(f.cwd, ".pi", "settings.json"), JSON.stringify({ workspaceHistory: { enabled: true, storageDir } }));
      const available = await operations.evaluateWorkspaceHistoryAvailability(f.ctx);
      assert.equal(available.enabled, false, storageDir);
      await f.commands.get("checkpoint")!.handler("", f.ctx);
    }
    assert.equal(f.calls.length, 0);
    assert.equal(await access(path.join(f.cwd, "history")).then(() => true, () => false), false);
    for (const storageDir of [f.storage, path.join(f.root, "project-history")]) {
      await writeFile(path.join(f.cwd, ".pi", "settings.json"), JSON.stringify({ workspaceHistory: { enabled: true, storageDir } }));
      assert.equal((await operations.evaluateWorkspaceHistoryAvailability(f.ctx)).enabled, true);
    }
  } finally { await f.cleanup(); }
});

test("only trusted projects may override global history settings", async () => {
  const f = await fixture({ excludePatterns: ["!.env"], maxWorkspaces: 1 });
  try {
    const globalStore = path.join(f.root, "global-store");
    await writeFile(path.join(f.agent, "settings.json"), JSON.stringify({ workspaceHistory: { enabled: false, storageDir: globalStore } }));
    f.setTrusted(false);
    const untrusted = await operations.loadWorkspaceHistorySettings(f.ctx);
    assert.equal(untrusted.enabled, false);
    assert.equal(untrusted.storageDir, globalStore);
    assert.deepEqual(untrusted.excludePatterns, []);
    f.setTrusted(true);
    const trusted = await operations.loadWorkspaceHistorySettings(f.ctx);
    assert.equal(trusted.enabled, true);
    assert.equal(trusted.storageDir, f.storage);
    assert.deepEqual(trusted.excludePatterns, ["!.env"]);
  } finally { await f.cleanup(); }
});

test("custom-message runs neither snapshot nor mutate redo history, including turn_start", async () => {
  const f = await fixture();
  try {
    f.add({ id: "u1", type: "message", message: { role: "user", content: "previous prompt" } });
    f.add({ id: "a1", type: "message", message: { role: "assistant", content: [] } });
    await mkdir(f.session, { recursive: true });
    const redo = JSON.stringify({ sessionId: "session", stack: [{ targetId: "a1" }] });
    await writeFile(path.join(f.session, "redo.json"), redo);
    await f.events.get("before_agent_start")!({ messageType: "custom", message: { customType: "task", content: "background", display: false } }, f.ctx);
    await f.events.get("turn_start")!({}, f.ctx);
    f.add({ id: "a2", type: "message", message: { role: "assistant", content: [] } });
    await f.events.get("turn_end")!({ message: { role: "assistant" } }, f.ctx);
    await f.events.get("agent_end")!({}, f.ctx);
    assert.equal(f.calls.length, 0);
    assert.equal(await readFile(path.join(f.session, "redo.json"), "utf8"), redo);
    assert.equal(await access(path.join(f.session, "turn-snapshots.json")).then(() => true, () => false), false);
    // A following user run must not remain suppressed.
    await f.events.get("before_agent_start")!({ messageType: "user", prompt: "next prompt" }, f.ctx);
    await f.message("u2", "user", "next prompt");
    await f.message("a3", "assistant");
    await f.events.get("turn_end")!({ message: { role: "assistant" }, messageEntryId: "a3" }, f.ctx);
    const turns = JSON.parse(await readFile(path.join(f.session, "turn-snapshots.json"), "utf8")).turns;
    assert.equal(turns.length, 1);
    assert.equal(turns[0].userEntryId, "u2");
  } finally { await f.cleanup(); }
});
