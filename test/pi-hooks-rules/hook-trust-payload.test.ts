import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// The extension resolves the agent directory at import time, so isolate it before importing.
const root = mkdtempSync(join(tmpdir(), "pi-hooks-rules-trust-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const payloadFile = join(root, "envelope.json");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
// The hook echoes the envelope the host writes to stdin, so the test can assert on it.
writeFileSync(
  join(agentDir, "hooks-rules.json"),
  JSON.stringify({
    version: 1,
    hooks: [
      {
        id: "echo-envelope",
        event: "tool_result",
        tools: ["bash"],
        command: "${node}",
        args: [
          "-e",
          "let data='';process.stdin.on('data',chunk=>data+=chunk).on('end',()=>"
          + "require('node:fs').writeFileSync(process.env.PI_HOOK_ENVELOPE_FILE,data))",
        ],
      },
    ],
  }),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_HOOK_ENVELOPE_FILE = payloadFile;
after(() => rmSync(root, { recursive: true, force: true }));

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

async function envelopeForTrustedProject(trusted: boolean, marker = true) {
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const settings = join(cwd, ".pi", "settings.json");
  if (marker) writeFileSync(settings, "{}");
  else rmSync(settings, { force: true });
  const { default: hooksAndRulesExtension } = await import("../../packages/pi-hooks-rules/index.ts");
  const handlers = new Map<string, Handler>();
  hooksAndRulesExtension({
    registerCommand() {},
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
  } as never);
  const ctx = {
    cwd,
    mode: "print",
    signal: undefined,
    isProjectTrusted: () => trusted,
    ui: { setStatus() {}, notify() {} },
  };
  await handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
  await handlers.get("tool_result")!(
    {
      type: "tool_result",
      toolName: "bash",
      input: { command: "echo ok" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    },
    ctx,
  );
  return JSON.parse(readFileSync(payloadFile, "utf8")) as Record<string, unknown>;
}

test("tool_result envelopes carry the host-computed project trust state", async () => {
  const untrusted = await envelopeForTrustedProject(false);
  assert.equal(untrusted.project_trusted, false);
  const trusted = await envelopeForTrustedProject(true);
  assert.equal(trusted.project_trusted, true);
});

test("markerless projects do not admit workspace code even when host trust defaults to true", async () => {
  assert.equal((await envelopeForTrustedProject(true, false)).project_trusted, false);
});

test("the trust flag comes from the host, not from the hook environment", async () => {
  // A workspace must not be able to spoof trust by exporting the variable.
  process.env.PI_HOOK_PROJECT_TRUSTED = "1";
  try {
    assert.equal((await envelopeForTrustedProject(false)).project_trusted, false);
  } finally {
    delete process.env.PI_HOOK_PROJECT_TRUSTED;
  }
});
