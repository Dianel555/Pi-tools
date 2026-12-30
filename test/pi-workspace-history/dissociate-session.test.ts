import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const tool = fileURLToPath(new URL(
  "../../packages/pi-workspace-history/scripts/dissociate-session.mjs", import.meta.url,
));
const pinPrefix = "refs/pi-workspace-history/snapshots/";

function git(gitDir: string, ...args: string[]): string {
  const result = spawnSync("git", ["--git-dir", gitDir, "-c", "core.longpaths=true", ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t: { after(fn: () => void): void }, useRelativeAlternate = false) {
  const root = mkdtempSync(join(tmpdir(), "pi-history dissociate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = "test-session";
  const history = process.platform === "win32" && useRelativeAlternate
    ? join(root, "nested-history".repeat(6), "workspace-key".repeat(3))
    : root;
  const session = join(history, "sessions", sessionId);
  const source = join(root, "reusable.git");
  const repo = join(session, "repo.git");
  const jsonl = join(root, "session.jsonl");
  const sidecar = join(session, "turn-snapshots.json");
  mkdirSync(session, { recursive: true });
  git(source, "init", "--bare", "--initial-branch=main");
  const work = join(root, "work");
  mkdirSync(work);
  const commit = (content: string) => {
    writeFileSync(join(work, "counter"), content);
    git(source, "--work-tree", work, "add", "counter");
    git(source, "--work-tree", work, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", content);
    return git(source, "rev-parse", "HEAD");
  };
  const a = commit("A");
  const b = commit("B");
  const c = commit("C");
  git(source, "update-ref", "refs/heads/main", a);
  const jsonOnly = commit("JSONL only");
  git(source, "update-ref", "refs/heads/main", a);
  const beforeOnly = commit("before only");
  git(source, "clone", "--bare", "--shared", source, repo);
  git(repo, "update-ref", "refs/heads/main", a);
  git(source, "update-ref", "refs/heads/main", a);
  git(repo, "update-ref", `${pinPrefix}${b}`, b);
  const alternateFile = join(repo, "objects", "info", "alternates");
  if (useRelativeAlternate) {
    writeFileSync(alternateFile, `${relative(join(repo, "objects"), join(source, "objects")).replaceAll("\\", "/")}\n`);
  }
  const alternate = readFileSync(alternateFile, "utf8");
  const sessionText = [
    { type: "session", id: sessionId, cwd: work },
    { type: "custom", customType: "workspace-history.snapshot", data: { v: 1, kind: "manual", commit: b } },
    { type: "custom", customType: "workspace-history.snapshot", data: { v: 1, kind: "manual", commit: jsonOnly } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(jsonl, sessionText);
  const turnText = JSON.stringify({ version: 1, turns: [{ beforeCommit: beforeOnly, afterCommit: c }] });
  writeFileSync(sidecar, turnText);
  const prune = (dir: string) => {
    git(dir, "reflog", "expire", "--expire=now", "--all");
    git(dir, "gc", "--prune=now");
  };
  return {
    a, b, c, jsonOnly, beforeOnly, repo, source, session, jsonl, alternate, alternateFile, prune,
    run: (env = process.env) => spawnSync(process.execPath, [tool, repo, jsonl], { encoding: "utf8", env }),
    assertOriginalUnchanged() {
      assert.equal(readFileSync(alternateFile, "utf8"), alternate);
      assert.equal(readFileSync(jsonl, "utf8"), sessionText);
      assert.equal(readFileSync(sidecar, "utf8"), turnText);
      assert.equal(git(repo, "rev-parse", "HEAD"), a);
      assert.equal(git(source, "rev-parse", "HEAD"), a);
      assert.equal(git(source, "for-each-ref", pinPrefix), "");
    },
  };
}

for (const relativeAlternate of [false, true]) {
  test(`offline migration preserves shared snapshots after lender and local GC (${relativeAlternate ? "relative" : "absolute"} alternate)`, (t) => {
    const f = fixture(t, relativeAlternate);
    const result = f.run({ ...process.env, GIT_OBJECT_DIRECTORY: join(f.source, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(f.source, "objects") });
    assert.equal(result.status, 0, result.stderr);
    const copy = resolve(result.stdout.trim());
    assert.ok(readdirSync(f.session).some((name) => copy === join(f.session, name) && name.startsWith("d-")));
    assert.throws(() => readFileSync(join(copy, "objects", "info", "alternates")), { code: "ENOENT" });
    assert.equal(git(copy, "rev-parse", "HEAD"), f.a);
    f.assertOriginalUnchanged();
    assert.equal(git(f.repo, "for-each-ref", "--format=%(objectname)", pinPrefix), f.b);

    f.prune(f.source);
    assert.notEqual(spawnSync("git", ["--git-dir", f.repo, "-c", "core.longpaths=true", "cat-file", "-e", f.b]).status, 0);
    f.prune(copy);
    assert.equal(git(copy, "show", `${pinPrefix}${f.b}:counter`), "B");
    assert.equal(git(copy, "show", `${pinPrefix}${f.c}:counter`), "C");
    assert.equal(git(copy, "show", `${pinPrefix}${f.jsonOnly}:counter`), "JSONL only");
    assert.equal(git(copy, "show", `${pinPrefix}${f.beforeOnly}:counter`), "before only");
  });
}

test("offline migration rejects a missing recorded snapshot without leaving a candidate or mutating the original", (t) => {
  const f = fixture(t);
  f.prune(f.source);
  const before = readdirSync(f.session);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`snapshot commit.*${f.b}`, "i"));
  assert.equal(result.stdout, "");
  assert.deepEqual(readdirSync(f.session), before);
  f.assertOriginalUnchanged();
});

test("offline migration rejects repository settings that can write outside the copy", (t) => {
  const f = fixture(t);
  const output = join(f.session, "external-pack-output");
  mkdirSync(output);
  git(f.repo, "config", "repack.filter", "blob:none");
  git(f.repo, "config", "repack.filterTo", join(output, "pack"));
  const before = readdirSync(f.session);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsupported repository configuration/i);
  assert.deepEqual(readdirSync(output), []);
  assert.deepEqual(readdirSync(f.session), before);
  f.assertOriginalUnchanged();
});

test("offline migration rejects the wrong Pi session file before creating a candidate", (t) => {
  const f = fixture(t);
  writeFileSync(f.jsonl, JSON.stringify({ type: "session", id: "other-session" }) + "\n");
  const before = readdirSync(f.session);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /session ID does not match/i);
  assert.deepEqual(readdirSync(f.session), before);
  assert.equal(readFileSync(f.alternateFile, "utf8"), f.alternate);
});
