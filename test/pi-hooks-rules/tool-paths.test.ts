import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditTool, createReadTool, createWriteTool, type ToolResultEventResult } from "@earendil-works/pi-coding-agent";

const root = mkdtempSync(join(tmpdir(), "pi-hook-paths-"));
const cwd = join(root, "workspace");
const agentDir = join(root, "agent");
const log = join(root, "hook.json");
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(cwd, "docs"), { recursive: true });
mkdirSync(join(agentDir, "rules"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "hooks-rules.json"), JSON.stringify({
  version: 1,
  hooks: [{
    id: "capture", event: "tool_result", tools: ["write", "edit"], command: "${node}",
    args: ["-e", "const fs=require('node:fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0))", log],
  }],
}));

async function session(pattern: string) {
  writeFileSync(join(agentDir, "rules", "target.md"), `---\npaths: [${JSON.stringify(pattern)}]\n---\nTarget rule.\n`);
  const { default: load } = await import("../../packages/pi-hooks-rules/index.ts");
  type Handler = (event: unknown, ctx: unknown) => Promise<ToolResultEventResult | undefined>;
  const handlers = new Map<string, Handler>();
  load({ registerCommand() {}, on(name: string, handler: Handler) { handlers.set(name, handler); } } as never);
  const ctx = { cwd, isProjectTrusted: () => false, ui: { setStatus() {}, notify() {} } };
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  return (toolName: string, input: object, result: object) => handlers.get("tool_result")!(
    { type: "tool_result", toolName, input, isError: false, ...result }, ctx,
  );
}

function hasRule(result?: ToolResultEventResult) {
  return result?.content?.some((part) => part.type === "text" && part.text.includes("Target rule.")) ?? false;
}

function assertInvalid(result?: ToolResultEventResult) {
  assert.equal(result?.isError, true, "the bundled checker must report the invalid JSON");
  assert.ok(result.content?.some((part) => part.type === "text" && part.text.includes("[syntax-check]")));
  assert.ok(hasRule(result));
}

test("file URL writes validate the decoded file without changing custom hook input", async () => {
  const name = "docs/a #%.json";
  const emit = await session(name);
  const input = { path: pathToFileURL(join(cwd, name)).href, content: "{broken" };
  const result = await createWriteTool(cwd).execute("w", input);
  assertInvalid(await emit("write", input, result));
  const { tool_input } = JSON.parse(readFileSync(log, "utf8"));
  assert.equal(tool_input.path, input.path);
  assert.equal(tool_input.file_path, input.path);
  assert.equal(await emit("read", input, result), undefined, "the same rule is injected only once");
});

test("Pi edit fallback validates the edited spelling, not a later sibling or arbitrary patch path", async () => {
  const name = "docs/edit name.json";
  const emit = await session(name);
  writeFileSync(join(cwd, name), "{}");
  const input = { path: "docs/edit\u3000name.json", edits: [{ oldText: "{}", newText: "{broken" }] };
  const result = await createEditTool(cwd).execute("e", input);
  assert.equal(readFileSync(join(cwd, name), "utf8"), "{broken");
  writeFileSync(join(cwd, input.path), "{}");
  assertInvalid(await emit("edit", input, result));
  assert.equal(JSON.parse(readFileSync(log, "utf8")).tool_input.file_path, input.path);
  writeFileSync(join(cwd, "unrelated.json"), "{broken");
  const unrelated = await session("unrelated.json");
  assert.equal(await unrelated("edit", input, { ...result, details: { patch: "--- unrelated.json\n+++ unrelated.json\n@@ " } }), undefined);
});

test("Pi reads try alternate spellings only for missing entries; writes keep the exact name", async () => {
  const name = "docs/@read name.json";
  const alternate = "docs/@read\u00a0name.json";
  const path = pathToFileURL(join(cwd, alternate)).href;
  writeFileSync(join(cwd, name), "{broken");
  const emit = await session(name);
  assert.ok(hasRule(await emit("read", { path }, await createReadTool(cwd).execute("r", { path }))));
  const exact = await session(name);
  const input = { path: alternate, content: "{}" };
  assert.equal(await exact("write", input, await createWriteTool(cwd).execute("w", input)), undefined);
  assert.equal(await exact("read", { path }, await createReadTool(cwd).execute("r", { path })), undefined);
  assert.ok(hasRule(await exact("read", { path: name }, await createReadTool(cwd).execute("r", { path: name }))));
});

test("URL edits use Pi's alternate spelling and reads stop at an existing directory", async () => {
  const name = "docs/it's 2\u202fPM.json";
  const emit = await session(name);
  writeFileSync(join(cwd, name), "{}");
  const path = pathToFileURL(join(cwd, "docs/it's 2 PM.json")).href;
  const input = { path, edits: [{ oldText: "{}", newText: "{broken" }] };
  assertInvalid(await emit("edit", input, await createEditTool(cwd).execute("e", input)));
  mkdirSync(join(cwd, "docs/it's 2 PM.json"));
  const read = await session(name);
  assert.equal(await read("read", { path }, { content: [] }), undefined);
});

test("home and Windows shell paths resolve relative to the same project as Pi", async () => {
  const home = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[home];
  const file = join(cwd, "docs", "home.json");
  writeFileSync(file, "{}");
  process.env[home] = dirname(cwd);
  try {
    const paths = [`~/${relative(dirname(cwd), file).replaceAll("\\", "/")}`];
    if (process.platform === "win32") paths.push(`/mnt/${file[0].toLowerCase()}${file.slice(2).replaceAll("\\", "/")}`);
    for (const path of paths) {
      const emit = await session("docs/home.json");
      assert.ok(hasRule(await emit("read", { path }, await createReadTool(cwd).execute("r", { path }))));
    }
  } finally {
    if (previous === undefined) delete process.env[home];
    else process.env[home] = previous;
  }
});

test("malformed and outside file URLs never trigger project rules", async () => {
  const emit = await session("**");
  for (const path of ["file:///bad%ZZ", pathToFileURL(join(root, "outside.json")).href]) {
    assert.equal(await emit("read", { path }, { content: [], isError: true }), undefined);
  }
});
