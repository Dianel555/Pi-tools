import { spawnSync } from "node:child_process";
import {
  cpSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const gitNullDevice = "/dev/null"; // Also recognized by Git for Windows.

const snapshotRefPrefix = "refs/pi-workspace-history/snapshots/";
const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Verify against the copy alone, regardless of the shell's Git environment.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
Object.assign(gitEnv, {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: gitNullDevice,
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
});

function git(repo, args, input) {
  const result = spawnSync("git", [
    "--git-dir", ".", "-c", `core.hooksPath=${gitNullDevice}`, "-c", "core.longpaths=true", ...args,
  ], {
    cwd: repo, env: gitEnv, encoding: "utf8", input, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr.trim()) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.stdout.trim() || result.signal || result.status}`);
  }
  return result.stdout;
}

function assertLegacyConfig(repo) {
  // Only accept settings written by ordinary legacy bare clones. In particular,
  // includes and repack/fsck overrides can escape the copy or mask corruption.
  const allowedKeys = new Set([
    "core.repositoryformatversion", "core.filemode", "core.bare", "core.logallrefupdates",
    "core.symlinks", "core.ignorecase", "core.precomposeunicode",
    "extensions.objectformat", "extensions.refstorage", "remote.origin.url", "remote.origin.fetch",
  ]);
  const keys = git(repo, ["config", "--file", "config", "--no-includes", "--null", "--name-only", "--list"])
    .split("\0").filter(Boolean);
  if (keys.some((key) => !allowedKeys.has(key))) {
    throw new Error("Unsupported repository configuration; expected an uncustomized legacy bare clone.");
  }
}

function readOptionalFile(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

function readSnapshotCommits(sessionFile, sessionRoot) {
  const [header, ...entries] = readFileSync(sessionFile, "utf8")
    .split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  if (header?.type !== "session" || header.id !== basename(sessionRoot)) {
    throw new Error("Pi session ID does not match the session repository directory.");
  }
  const commits = new Set();
  function add(commit) {
    if (typeof commit !== "string" || !oidPattern.test(commit)) {
      throw new Error("Invalid snapshot commit ID in session metadata.");
    }
    commits.add(commit);
  }
  for (const entry of entries) {
    if (entry?.type === "custom" && entry.customType === "workspace-history.snapshot") {
      add(entry.data?.commit);
    }
  }
  const turnFile = readOptionalFile(join(sessionRoot, "turn-snapshots.json"));
  if (turnFile !== undefined) {
    const state = JSON.parse(turnFile);
    if (state?.version !== 1 || !Array.isArray(state.turns)) {
      throw new Error("Invalid or unsupported turn-snapshots.json.");
    }
    for (const turn of state.turns) {
      add(turn?.beforeCommit);
      add(turn?.afterCommit);
    }
  }
  return [...commits];
}

function pinRecordedCommits(repo, commits) {
  if (!commits.length) return;
  const objects = git(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${commits.join("\n")}\n`)
    .trimEnd().split(/\r?\n/);
  for (const [i, commit] of commits.entries()) {
    if (objects[i] !== `${commit} commit`) {
      throw new Error(`Cannot read recorded snapshot commit ${commit}; restore its objects from a backup first.`);
    }
  }
  const existing = new Map(git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", snapshotRefPrefix])
    .trim().split(/\r?\n/).filter(Boolean).map((line) => line.split(" ")));
  const commands = commits.map((commit) => {
    const ref = `${snapshotRefPrefix}${commit}`;
    return existing.has(ref) ? `verify ${ref} ${commit}` : `create ${ref} ${commit}`;
  });
  git(repo, ["update-ref", "--no-deref", "--stdin"], `${commands.join("\n")}\n`);
}

function dissociate(repoPath, sessionFile) {
  if (basename(resolve(repoPath)) !== "repo.git" || !lstatSync(repoPath).isDirectory()) {
    throw new Error("Expected the original session repo.git directory (not a symlink).");
  }
  const repo = realpathSync(repoPath);
  const sessionRoot = dirname(repo);
  const alternates = join("objects", "info", "alternates");
  const alternate = readOptionalFile(join(repo, alternates));
  if (alternate === undefined) throw new Error("This session repo has no objects/info/alternates file; no migration is needed.");
  const lender = alternate.replace(/\r?\n$/, "");
  if (!lender || /[\r\n\0]/.test(lender) || /^[#"]/.test(lender)) {
    throw new Error("Expected a single plain alternate path from a legacy shared clone.");
  }
  // Relative paths are interpreted from the original repository's object store.
  const lenderObjects = realpathSync(resolve(repo, "objects", lender));
  const commits = readSnapshotCommits(sessionFile, sessionRoot);
  const copy = mkdtempSync(join(sessionRoot, "d-"));
  try {
    cpSync(repo, copy, {
      recursive: true,
      filter(source) {
        const entry = lstatSync(source);
        if (!entry.isDirectory() && !entry.isFile()) throw new Error(`Unsupported repository entry: ${source}`);
        const name = relative(repo, source);
        if (name.endsWith(".lock") || name.endsWith(".promisor") ||
            ["commondir", "shallow", join("info", "grafts"), join("objects", "info", "http-alternates")].includes(name)) {
          throw new Error(`Unsupported or active repository entry: ${source}`);
        }
        return true;
      },
    });
    assertLegacyConfig(copy);
    if (git(copy, ["rev-parse", "--is-bare-repository"]).trim() !== "true") {
      throw new Error("Expected a bare session repository.");
    }
    const alternatePath = process.platform === "win32" ? lenderObjects.replaceAll("\\", "/") : lenderObjects;
    writeFileSync(join(copy, alternates), `${alternatePath}\n`);
    pinRecordedCommits(copy, commits);
    // A non-local repack includes borrowed objects reachable from HEAD, refs,
    // the index and reflogs. Leave the copied repository's other objects intact.
    git(copy, ["repack", "-a", "--no-local", "-n"]);
    unlinkSync(join(copy, alternates));
    git(copy, ["fsck", "--full", "--no-dangling", "--no-progress"]);
    return copy;
  } catch (error) {
    try {
      rmSync(copy, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new Error(`${error.message}\nCould not remove incomplete copy ${copy}: ${cleanupError.message}`);
    }
    throw error;
  }
}

try {
  const [repoPath, sessionFile, extra] = process.argv.slice(2);
  if (!repoPath || !sessionFile || extra !== undefined) {
    throw new Error("Usage (with Pi and Git maintenance stopped): node dissociate-session.mjs <session/repo.git> <Pi-session.jsonl>");
  }
  console.log(dissociate(repoPath, sessionFile));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
