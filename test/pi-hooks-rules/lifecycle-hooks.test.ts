import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pi-hooks-rules-events-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
const script = join(root, "hook.mjs");
// Logs each payload as one JSON line, then allows, denies, adds context, or exits as asked.
writeFileSync(
  script,
  [
    'import { appendFileSync } from "node:fs";',
    'let input = "";',
    'process.stdin.setEncoding("utf8").on("data", (chunk) => (input += chunk)).on("end", () => {',
    "  const [log, mode, value] = process.argv.slice(2);",
    '  appendFileSync(log, input + "\\n");',
    '  if (mode === "deny") process.stdout.write(JSON.stringify({ decision: "block", reason: value }));',
    '  else if (mode === "context") process.stdout.write(JSON.stringify({ hookSpecificOutput: { additionalContext: value } }));',
    '  else if (mode === "exit") process.exit(Number(value));',
    "});",
  ].join("\n"),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(root, { recursive: true, force: true }));

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type HookSpec = { event: string; mode: "allow" | "deny" | "context" | "exit"; value?: string };
let configCount = 0;

async function setup(specs: HookSpec[], profile = agentDir) {
  const log = join(root, `payloads-${++configCount}.jsonl`);
  writeFileSync(
    join(profile, "hooks-rules.json"),
    JSON.stringify({
      version: 1,
      hooks: specs.map((spec, index) => ({
        id: `hook-${index}`,
        event: spec.event,
        command: "${node}",
        args: [script, log, spec.mode, spec.value ?? "-"],
      })),
    }),
  );
  const { default: hooksAndRulesExtension } = await import("../../packages/pi-hooks-rules/index.ts");
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  hooksAndRulesExtension({
    registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, command);
    },
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
  } as never);
  const notices: Array<{ message: string; level: string }> = [];
  const ctx = {
    cwd,
    mode: "print",
    signal: undefined,
    isProjectTrusted: () => false,
    ui: {
      setStatus() {},
      notify(message: string, level: string) {
        notices.push({ message, level });
      },
    },
  };
  const emit = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)!({ type: name, ...event }, ctx);
  const payloads = (): Array<Record<string, any>> =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  await emit("session_start", { reason: "startup" });
  const command = (args: string) => commands.get("hooks")!.handler(args, ctx);
  return { emit, command, notices, payloads };
}

const settleEvent = (entries: unknown[] = [], outcome = "completed") => ({
  outcome,
  entries,
  continue: false,
  context: {},
});

test("input hooks receive the prompt and can block it", async () => {
  const { emit, notices, payloads } = await setup([{ event: "input", mode: "deny", value: "no secrets in prompts" }]);
  assert.deepEqual(await emit("input", { text: "hello", source: "interactive" }), { action: "handled" });
  assert.match(notices.at(-1)?.message ?? "", /no secrets in prompts/);
  const [payload] = payloads();
  assert.equal(payload.hook_event_name, "input");
  assert.equal(payload.prompt, "hello");
  assert.equal(payload.source, "interactive");
  assert.equal(payload.cwd, cwd);
});

test("failing gate hooks block input", async () => {
  const { emit, notices } = await setup([{ event: "input", mode: "exit", value: "4" }]);
  assert.deepEqual(await emit("input", { text: "hello", source: "interactive" }), { action: "handled" });
  assert.match(notices.at(-1)?.message ?? "", /hook-0 failed with exit 4/);
});

test("allowing lifecycle hooks pass events through unchanged", async () => {
  const { emit, payloads } = await setup([
    { event: "input", mode: "allow" },
    { event: "user_bash", mode: "allow" },
    { event: "session_before_compact", mode: "allow" },
  ]);
  assert.equal(await emit("input", { text: "hello", source: "interactive" }), undefined);
  assert.equal(await emit("user_bash", { command: "ls", excludeFromContext: false, cwd }), undefined);
  assert.equal(
    await emit("session_before_compact", { reason: "manual", willRetry: false, signal: new AbortController().signal }),
    undefined,
  );
  assert.deepEqual(
    payloads().map((payload) => payload.hook_event_name),
    ["input", "user_bash", "session_before_compact"],
  );
});

test("user_bash hooks see a Bash tool envelope and can block the command", async () => {
  const { emit, payloads } = await setup([{ event: "user_bash", mode: "deny", value: "recursive delete" }]);
  const result = (await emit("user_bash", { command: "rm -rf data", excludeFromContext: true, cwd })) as {
    result?: { output: string; exitCode: number; cancelled: boolean; truncated: boolean };
  };
  assert.equal(result.result?.exitCode, 1);
  assert.equal(result.result?.cancelled, false);
  assert.equal(result.result?.truncated, false);
  assert.match(result.result?.output ?? "", /recursive delete/);
  const [payload] = payloads();
  assert.equal(payload.tool_name, "Bash");
  assert.deepEqual(payload.tool_input, { command: "rm -rf data" });
  assert.equal(payload.exclude_from_context, true);
});

test("session_before_compact hooks can cancel compaction", async () => {
  const { emit, notices, payloads } = await setup([
    { event: "session_before_compact", mode: "deny", value: "keep full history" },
  ]);
  const result = await emit("session_before_compact", {
    reason: "threshold",
    willRetry: true,
    signal: new AbortController().signal,
  });
  assert.deepEqual(result, { cancel: true });
  assert.match(notices.at(-1)?.message ?? "", /keep full history/);
  const [payload] = payloads();
  assert.equal(payload.reason, "threshold");
  assert.equal(payload.will_retry, true);
});

test("agent_before_settle hooks continue the run with their reason at most three times per run", async () => {
  const { emit, notices, payloads } = await setup([
    { event: "agent_before_settle", mode: "deny", value: "tests are failing" },
  ]);
  const prior = { type: "custom", customType: "other-extension" };
  const continued = {
    entries: [
      prior,
      { type: "custom_message", customType: "hooks-rules-continue", content: "tests are failing", display: true },
    ],
    continue: true,
  };
  for (let index = 0; index < 3; index += 1) {
    assert.deepEqual(await emit("agent_before_settle", settleEvent([prior])), continued);
  }
  assert.equal(await emit("agent_before_settle", settleEvent([prior])), undefined);
  assert.match(notices.at(-1)?.message ?? "", /continuation limit/);
  assert.deepEqual(
    payloads().map((payload) => payload.stop_hook_active),
    [false, true, true],
  );

  await emit("agent_settled");
  assert.deepEqual(await emit("agent_before_settle", settleEvent([prior])), continued);
  assert.equal(payloads().at(-1)?.stop_hook_active, false);
});

test("agent_before_settle ignores aborted runs and hooks without a reason", async () => {
  const { emit, notices, payloads } = await setup([{ event: "agent_before_settle", mode: "deny", value: "" }]);
  assert.equal(await emit("agent_before_settle", settleEvent([], "aborted")), undefined);
  assert.equal(payloads().length, 0);
  assert.equal(await emit("agent_before_settle", settleEvent()), undefined);
  assert.equal(payloads().length, 1);
  assert.match(notices.at(-1)?.message ?? "", /without a reason/);
});

test("agent_before_settle does not continue when the hook fails", async () => {
  const { emit, notices } = await setup([{ event: "agent_before_settle", mode: "exit", value: "2" }]);
  assert.equal(await emit("agent_before_settle", settleEvent()), undefined);
  assert.match(notices.at(-1)?.message ?? "", /hook-0 failed with exit 2/);
});

const customStartMessage = {
  role: "custom",
  customType: "task-complete",
  content: [{ type: "text", text: "Background task finished" }],
  display: false,
  details: { taskId: "task-1" },
  timestamp: 123,
};
const startCases: Array<{
  name: string;
  trigger: Record<string, unknown>;
  fields: Record<string, unknown>;
}> = [
  {
    name: "user",
    trigger: { messageType: "user", prompt: "hi" },
    fields: { message_type: "user", prompt: "hi" },
  },
  {
    name: "custom",
    trigger: { messageType: "custom", message: customStartMessage },
    fields: { message_type: "custom", message: customStartMessage },
  },
  { name: "legacy user", trigger: { prompt: "hi" }, fields: { message_type: "user", prompt: "hi" } },
];

for (const { name, trigger, fields } of startCases) {
  test(`before_agent_start forwards the ${name} trigger and injects context once per session`, async () => {
    const { emit, payloads } = await setup([
      { event: "session_start", mode: "context", value: "repo is on branch main" },
      { event: "before_agent_start", mode: "context", value: "today is Monday" },
    ]);
    const start = (nextTrigger: Record<string, unknown>) =>
      emit("before_agent_start", { ...nextTrigger, systemPrompt: "BASE", systemPromptOptions: { sections: {} } });
    assert.deepEqual(await start(trigger), {
      message: {
        customType: "hooks-rules-context",
        content: "repo is on branch main\n\ntoday is Monday",
        display: false,
      },
    });
    const [sessionStart, agentStart] = payloads();
    assert.equal(sessionStart.hook_event_name, "session_start");
    assert.equal(sessionStart.reason, "startup");
    assert.deepEqual(agentStart, { hook_event_name: "before_agent_start", cwd, ...fields });

    // The next run may be started by the other trigger type; session context stays consumed.
    for (const next of startCases) {
      assert.deepEqual(await start(next.trigger), {
        message: { customType: "hooks-rules-context", content: "today is Monday", display: false },
      });
    }
  });
}

test("/hooks test uses a user-triggered before_agent_start sample", async () => {
  const { command, payloads } = await setup([{ event: "before_agent_start", mode: "allow" }]);
  await command("test hook-0");
  assert.deepEqual(payloads(), [
    { hook_event_name: "before_agent_start", cwd, message_type: "user", prompt: "pi hook test" },
  ]);
});

test("a reused extension factory binds rules, hooks, placeholders and writes to each instance's agent directory", async () => {
  const secondDir = join(root, "second");
  for (const dir of [agentDir, secondDir]) {
    mkdirSync(join(dir, "rules"), { recursive: true });
    writeFileSync(join(dir, "rules", "profile.md"), `Rule: ${dir}`);
  }
  const start = async (instance: Awaited<ReturnType<typeof setup>>, dir: string) => {
    const sections: Record<string, string> = {};
    const result = await instance.emit("before_agent_start", { prompt: "hi", systemPromptOptions: { sections } });
    assert.ok(sections.auto_loaded_rules.endsWith(`Rule: ${dir}`), "rules must come from the instance profile");
    assert.deepEqual(result, { message: { customType: "hooks-rules-context", content: dir, display: false } });
  };
  const specs: HookSpec[] = [{ event: "before_agent_start", mode: "context", value: "${agentDir}" }];
  const first = await setup(specs);
  const firstConfig = join(agentDir, "hooks-rules.json");
  const original = readFileSync(firstConfig, "utf8");
  process.env.PI_CODING_AGENT_DIR = secondDir;
  try {
    const second = await setup(specs, secondDir);
    await start(second, secondDir);
    await first.command("reload");
    await start(first, agentDir);
    assert.equal(first.payloads().length, 1);
    assert.equal(second.payloads().length, 1);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await second.command("disable secret-guard");
    assert.equal(readFileSync(firstConfig, "utf8"), original);
    const config = JSON.parse(readFileSync(join(secondDir, "hooks-rules.json"), "utf8"));
    assert.equal(config.overrides["secret-guard"].enabled, false);
    await start(second, secondDir);
  } finally {
    process.env.PI_CODING_AGENT_DIR = agentDir;
  }
});

test("session_shutdown hooks receive the reason and report failures", async () => {
  const { emit, notices, payloads } = await setup([{ event: "session_shutdown", mode: "exit", value: "5" }]);
  assert.equal(await emit("session_shutdown", { reason: "quit" }), undefined);
  assert.match(notices.at(-1)?.message ?? "", /hook-0 failed with exit 5/);
  assert.equal(payloads()[0]?.reason, "quit");
});
