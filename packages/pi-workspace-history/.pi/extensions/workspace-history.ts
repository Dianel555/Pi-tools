import {
  TreeSelectorComponent,
  copyToClipboard,
  type CustomEntry,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionEntry,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import {
  access,
  appendFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
  mkdir as fsMkdir,
  rm as fsRm,
  readdir,
  cp,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, createReadStream, createWriteStream, realpathSync, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { type Ignore } from "ignore";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

const ignore: typeof import("ignore").default = createRequire(import.meta.url)(
  "ignore",
);

const SNAPSHOT_TYPE = "workspace-history.snapshot";

const DEFAULT_MAX_SESSIONS_PER_WORKSPACE = 3;
const DEFAULT_MAX_WORKSPACES = 10;
const DEFAULT_MAX_SCAN_FILES = 20_000;
const DEFAULT_MAX_SCAN_DIRS = 3_000;
const DEFAULT_MAX_SCAN_MS = 5_000;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const ACTIVE_SESSION_HEARTBEAT_MS = 10_000;
const ACTIVE_SESSION_STALE_MS = 120_000;
const STORAGE_LOCK_HEARTBEAT_MS = 10_000;
const STORAGE_LOCK_STALE_MS = 120_000;
const STORAGE_LOCK_WAIT_TIMEOUT_MS = 120_000;
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1_000;
const WORKSPACE_HISTORY_LOG_ENV = "PI_WORKSPACE_HISTORY_LOG";
const PROJECT_MARKER_FILES = [
  ".git",
  "package.json",
  "pnpm-workspace.yaml",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "tsconfig.json",
];

type SnapshotKind = "baseline" | "before" | "after" | "manual";

interface WorkspaceSnapshot {
  v: 1;
  kind: SnapshotKind;
  commit: string;
  turnId?: string;
  promptText?: string;
  userEntryId?: string;
  assistantEntryId?: string;
  beforeSnapshotId?: string;
  resultLeafId?: string;
  label?: string;
  createdAt: string;
}

interface TurnSnapshotRecord {
  turnId: string;
  promptText?: string;
  userEntryId: string;
  assistantEntryId: string;
  beforeCommit: string;
  afterCommit: string;
  createdAt: string;
}

interface TurnSnapshotState {
  version: 1;
  turns: TurnSnapshotRecord[];
  inheritedAssistantIds?: string[];
}

interface RedoItem {
  targetId: string;
  createdAt: string;
}

interface RedoState {
  sessionId: string;
  stack: RedoItem[];
}

interface RuntimeState {
  pendingTurnId?: string;
  pendingBeforeCommit?: string;
  pendingUserEntryId?: string;
  pendingPromptText?: string;
  customRun?: boolean;
  cachedSettings?: WorkspaceHistorySettings;
  cachedPaths?: WorkspaceStoragePaths;
  cleanupPromise?: Promise<void>;
  reusableRepoUpdatePromise?: Promise<void>;
  activeSessionToken?: string;
  activeSessionHeartbeat?: ReturnType<typeof setInterval>;
  lastCleanupAt?: number;
  initialSnapshotCommit?: string;
  warmedBaselineCommit?: string;
  pendingBeforeSnapshotPrompt?: string;
  baselineWarmupTimer?: ReturnType<typeof setTimeout>;
  baselineWarmupPromise?: Promise<void>;
  baselineWarmupGeneration?: number;
  baselineWarmupInProgress?: boolean;
  cachedSnapshotIgnoreKey?: string;
  cachedSnapshotIgnoreMatcher?: Ignore;
  cachedExcludeSource?: string;
  snapshotWritePromise?: Promise<unknown>;
  beforeSnapshotPromise?: Promise<void>;
  turnSnapshots?: TurnSnapshotState;
  disabledNoticeReason?: string;
  initializationNoticeShown?: boolean;
}

interface WorkspaceHistorySettings {
  enabled: boolean | "auto";
  allowHomeDirectory: boolean;
  requireProjectMarker: boolean;
  storageDir: string;
  maxSessionsPerWorkspace: number;
  maxWorkspaces: number;
  maxScanFiles: number;
  maxScanDirs: number;
  maxScanMs: number;
  gitTimeoutMs: number;
  excludePatterns: string[];
}

interface WorkspaceHistoryAvailability {
  enabled: boolean;
  reason?: string;
}

interface WorkspaceStoragePaths {
  storageDir: string;
  workspaceHash: string;
  workspaceRoot: string;
  sessionsRoot: string;
  reusableGitDir: string;
  sessionRoot: string;
  shadowGitDir: string;
  activeSessionDir: string;
  redoFile: string;
  turnSnapshotsFile: string;
  workspaceMetaFile: string;
  sessionMetaFile: string;
  logFile: string;
}

interface WorkspaceMeta {
  version: 1;
  workspaceHash: string;
  cwd: string;
  realpath: string;
  createdAt: string;
  lastUsedAt: string;
}

interface SessionMeta {
  version: 1;
  sessionId: string;
  createdAt: string;
  lastUsedAt: string;
}

interface ActiveSessionMarker {
  version: 1;
  pid: number;
  processStartedAt: number;
  sessionId: string;
  token: string;
  startedAt: string;
  heartbeatAt: string;
}

interface LegacyActiveSessionMarker {
  version: 1;
  pid: number;
  sessionId: string;
  startedAt: string;
}

interface StorageLockOwner {
  version: 1;
  pid: number;
  processStartedAt: number;
  token: string;
  heartbeatAt: string;
}

// Paths that are large, regenerable, and never source. A project without a
// .gitignore has nothing else shielding them from the shadow repo, so the
// defaults have to carry their own weight rather than lean on the project's.
// Deliberately omits target/vendor/out: those are real source trees in some
// ecosystems, and over-excluding silently drops files from history.
const DEFAULT_EXCLUDES = [
  ".git",
  ".pi/workspace-history",
  "node_modules",
  "dist",
  "build",
  ".cache",
  ".next",
  ".turbo",
  "coverage",
  ".env",
  ".env.*",
  "tmp",
  "temp",
  "logs",
  "*.log",
  "__pycache__",
  "*.pyc",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".idea",
  ".DS_Store",
];

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForShadowRepoIndexLock(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<boolean> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const lockPath = path.join(paths.shadowGitDir, "index.lock");

  for (let attempts = 0; attempts < 30; attempts++) {
    if (!(await exists(lockPath))) {
      return true;
    }
    await sleep(200);
  }

  // Git's lock has no owner identity: neither its age nor a timeout proves death.
  // Leave crash leftovers for explicit recovery after the owner is checked.
  return !(await exists(lockPath));
}

function getAgentDir(): string {
  return (
    process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent")
  );
}

function expandHome(filePath: string): string {
  if (filePath === "~") {
    return homedir();
  }
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(homedir(), filePath.slice(2));
  }
  return filePath;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function deepMerge(
  base: Record<string, unknown>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, overrideValue] of Object.entries(overrides)) {
    const baseValue = result[key];
    if (
      overrideValue &&
      typeof overrideValue === "object" &&
      !Array.isArray(overrideValue) &&
      baseValue &&
      typeof baseValue === "object" &&
      !Array.isArray(baseValue)
    ) {
      result[key] = deepMerge(
        baseValue as Record<string, unknown>,
        overrideValue as Record<string, unknown>,
      );
    } else {
      result[key] = overrideValue;
    }
  }
  return result;
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

function normalizeTimeoutMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 100
    ? Math.floor(value)
    : fallback;
}

function normalizeEnabled(value: unknown): boolean | "auto" {
  return value === true || value === false ? value : "auto";
}

function normalizeExcludePatterns(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((pattern): pattern is string => typeof pattern === "string")
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasProjectMarker(cwd: string): Promise<boolean> {
  for (const marker of PROJECT_MARKER_FILES) {
    if (await pathExists(path.join(cwd, marker))) return true;
  }
  return false;
}

async function readSettingsFile(
  settingsPath: string,
): Promise<Record<string, unknown>> {
  try {
    return parseJsonObject(await readFile(settingsPath, "utf8"));
  } catch {
    return {};
  }
}

async function loadWorkspaceHistorySettings(
  ctx: ExtensionContext,
): Promise<WorkspaceHistorySettings> {
  const globalSettingsPath = path.join(getAgentDir(), "settings.json");
  const projectSettingsPath = path.join(ctx.cwd, ".pi", "settings.json");
  const merged = deepMerge(
    await readSettingsFile(globalSettingsPath),
    ctx.isProjectTrusted() ? await readSettingsFile(projectSettingsPath) : {},
  );
  const raw = merged.workspaceHistory;
  const config =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const storageDirValue =
    typeof config.storageDir === "string" && config.storageDir.trim().length > 0
      ? config.storageDir.trim()
      : path.join(getAgentDir(), "state", "workspace-history");

  const storageDir = path.resolve(expandHome(storageDirValue));

  return {
    enabled: normalizeEnabled(config.enabled),
    allowHomeDirectory: config.allowHomeDirectory === true,
    requireProjectMarker: config.requireProjectMarker !== false,
    storageDir,
    maxSessionsPerWorkspace: normalizePositiveInteger(
      config.maxSessionsPerWorkspace,
      DEFAULT_MAX_SESSIONS_PER_WORKSPACE,
    ),
    maxWorkspaces: normalizePositiveInteger(
      config.maxWorkspaces,
      DEFAULT_MAX_WORKSPACES,
    ),
    maxScanFiles: normalizePositiveInteger(
      config.maxScanFiles,
      DEFAULT_MAX_SCAN_FILES,
    ),
    maxScanDirs: normalizePositiveInteger(
      config.maxScanDirs,
      DEFAULT_MAX_SCAN_DIRS,
    ),
    maxScanMs: normalizeTimeoutMs(config.maxScanMs, DEFAULT_MAX_SCAN_MS),
    gitTimeoutMs: normalizeTimeoutMs(
      config.gitTimeoutMs,
      DEFAULT_GIT_TIMEOUT_MS,
    ),
    excludePatterns: normalizeExcludePatterns(config.excludePatterns),
  };
}

async function resolveStoragePath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(filePath);
    if (parent === filePath) throw error;
    return path.join(await resolveStoragePath(parent), path.basename(filePath));
  }
}

async function isStorageOutsideWorkspace(
  ctx: ExtensionContext,
  settings: WorkspaceHistorySettings,
): Promise<boolean> {
  try {
    const cwd = await realpath(ctx.cwd);
    const storage = await resolveStoragePath(settings.storageDir);
    const contains = (parent: string, child: string): boolean => {
      const relative = path.relative(parent, child);
      return relative === "" || (
        !path.isAbsolute(relative) && relative !== ".." &&
        !relative.startsWith(`..${path.sep}`)
      );
    };
    return !contains(cwd, storage) && !contains(storage, cwd);
  } catch {
    return false;
  }
}

async function evaluateWorkspaceHistoryAvailability(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<WorkspaceHistoryAvailability> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  let availability: WorkspaceHistoryAvailability;

  if (!(await isStorageOutsideWorkspace(ctx, settings))) {
    availability = {
      enabled: false,
      reason: "storageDir must not overlap the workspace (including symlinks)",
    };
  } else if (settings.enabled === false) {
    availability = { enabled: false, reason: "disabled by configuration" };
  } else if (settings.enabled === true) {
    availability = { enabled: true };
  } else {
    const resolvedCwd = await realpath(ctx.cwd).catch(() =>
      path.resolve(ctx.cwd),
    );
    const normalizedCwd = path.normalize(resolvedCwd);
    const home = path.normalize(homedir());
    const root = path.normalize(path.parse(normalizedCwd).root);

    if (!settings.allowHomeDirectory && normalizedCwd === home) {
      availability = {
        enabled: false,
        reason: "current directory is the user home folder",
      };
    } else if (normalizedCwd === root) {
      availability = {
        enabled: false,
        reason: "current directory is a filesystem root",
      };
    } else if (
      settings.requireProjectMarker &&
      !(await hasProjectMarker(resolvedCwd))
    ) {
      availability = { enabled: false, reason: "no project marker found" };
    } else {
      availability = { enabled: true };
    }
  }

  return availability;
}

async function getWorkspaceHistorySettings(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<WorkspaceHistorySettings> {
  if (state?.cachedSettings) {
    return state.cachedSettings;
  }
  const settings = await loadWorkspaceHistorySettings(ctx);
  if (state) {
    state.cachedSettings = settings;
  }
  return settings;
}

async function buildWorkspaceStoragePaths(
  ctx: ExtensionContext,
  settings: WorkspaceHistorySettings,
): Promise<WorkspaceStoragePaths> {
  if (!(await isStorageOutsideWorkspace(ctx, settings))) {
    throw new Error("storageDir must not overlap the workspace (including symlinks)");
  }
  const resolvedRealpath = await realpath(ctx.cwd).catch(() =>
    path.resolve(ctx.cwd),
  );
  const normalizedRealpath = path.normalize(resolvedRealpath);
  const workspaceHash = createHash("sha256")
    .update(normalizedRealpath)
    .digest("hex")
    .slice(0, 24);
  const workspaceRoot = path.join(
    settings.storageDir,
    "workspaces",
    workspaceHash,
  );
  const sessionId = ctx.sessionManager.getSessionId();
  const sessionRoot = path.join(workspaceRoot, "sessions", sessionId);

  return {
    storageDir: settings.storageDir,
    workspaceHash,
    workspaceRoot,
    sessionsRoot: path.join(workspaceRoot, "sessions"),
    reusableGitDir: path.join(workspaceRoot, "repo.git"),
    sessionRoot,
    shadowGitDir: path.join(sessionRoot, "repo.git"),
    activeSessionDir: path.join(sessionRoot, ".active"),
    redoFile: path.join(sessionRoot, "redo.json"),
    turnSnapshotsFile: path.join(sessionRoot, "turn-snapshots.json"),
    workspaceMetaFile: path.join(workspaceRoot, "meta.json"),
    sessionMetaFile: path.join(sessionRoot, "meta.json"),
    logFile: path.join(settings.storageDir, "logs", "timemachine.log"),
  };
}

async function getWorkspaceStoragePaths(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<WorkspaceStoragePaths> {
  if (state?.cachedPaths) {
    return state.cachedPaths;
  }
  const settings = await getWorkspaceHistorySettings(ctx, state);
  const paths = await buildWorkspaceStoragePaths(ctx, settings);
  if (state) {
    state.cachedPaths = paths;
  }
  return paths;
}

async function ensureStorageDirs(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<WorkspaceStoragePaths> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  await mkdir(path.dirname(paths.logFile), { recursive: true });
  await mkdir(paths.sessionRoot, { recursive: true });
  return paths;
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function isStorageLockStale(lockDir: string): Promise<boolean> {
  const owner = await readJsonFile<StorageLockOwner>(
    path.join(lockDir, "owner.json"),
  );
  if (
    owner &&
    owner.version === 1 &&
    Number.isInteger(owner.pid) &&
    owner.pid > 0 &&
    Number.isFinite(owner.processStartedAt) &&
    typeof owner.token === "string" &&
    Number.isFinite(Date.parse(owner.heartbeatAt))
  ) {
    if (
      owner.pid === process.pid &&
      owner.processStartedAt === PROCESS_STARTED_AT
    ) {
      return false;
    }
    if (Date.now() - Date.parse(owner.heartbeatAt) <= STORAGE_LOCK_STALE_MS) {
      return false;
    }
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  const lockStat = await stat(lockDir).catch(() => undefined);
  return !!lockStat && Date.now() - lockStat.mtimeMs > STORAGE_LOCK_STALE_MS;
}

async function reapStaleStorageLock(
  storageDir: string,
  lockDir: string,
): Promise<boolean> {
  const staleDir = path.join(storageDir, `.stale-lock-${randomUUID()}`);
  try {
    await rename(lockDir, staleDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EEXIST") {
      throw error;
    }
    return false;
  }

  if (!(await isStorageLockStale(staleDir))) {
    try {
      await rename(staleDir, lockDir);
    } catch {
      return false;
    }
    return false;
  }
  await fsRm(staleDir, { recursive: true, force: true }).catch(
    () => undefined,
  );
  return true;
}

async function releaseStorageLock(
  lockDir: string,
  owner: StorageLockOwner,
): Promise<void> {
  const currentOwner = await readJsonFile<StorageLockOwner>(
    path.join(lockDir, "owner.json"),
  );
  if (
    !currentOwner ||
    currentOwner.token !== owner.token ||
    currentOwner.pid !== owner.pid ||
    currentOwner.processStartedAt !== owner.processStartedAt
  ) {
    return;
  }
  await fsRm(lockDir, { recursive: true, force: true }).catch(
    () => undefined,
  );
}

async function withStorageLock<T>(
  storageDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockDir = path.join(storageDir, ".lock");
  await mkdir(storageDir, { recursive: true });
  const waitStartedAt = Date.now();

  for (;;) {
    try {
      await mkdir(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }

      if (await isStorageLockStale(lockDir)) {
        if (!(await reapStaleStorageLock(storageDir, lockDir))) {
          await sleep(50);
        }
        continue;
      }

      if (Date.now() - waitStartedAt >= STORAGE_LOCK_WAIT_TIMEOUT_MS) {
        throw new Error(`workspace history lock timed out: ${storageDir}`);
      }
      await sleep(50);
      continue;
    }

    const token = randomUUID();
    const ownerPath = path.join(lockDir, "owner.json");
    const owner: StorageLockOwner = {
      version: 1,
      pid: process.pid,
      processStartedAt: PROCESS_STARTED_AT,
      token,
      heartbeatAt: new Date().toISOString(),
    };
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      await writeJsonFile(ownerPath, owner);
      heartbeat = setInterval(() => {
        void writeJsonFile(ownerPath, {
          ...owner,
          heartbeatAt: new Date().toISOString(),
        }).catch(() => undefined);
      }, STORAGE_LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();
      return await operation();
    } finally {
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      await releaseStorageLock(lockDir, owner);
    }
  }
}

async function markSessionActive(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const previousToken = state?.activeSessionToken;
  if (state?.activeSessionHeartbeat) {
    clearInterval(state.activeSessionHeartbeat);
    state.activeSessionHeartbeat = undefined;
  }

  const token = randomUUID();
  await withStorageLock(paths.storageDir, async () => {
    const lockedPaths = await ensureStorageDirs(ctx, state);
    const markerPath = path.join(lockedPaths.activeSessionDir, `${token}.json`);
    await writeJsonFile(markerPath, {
      version: 1 as const,
      pid: process.pid,
      processStartedAt: PROCESS_STARTED_AT,
      sessionId: ctx.sessionManager.getSessionId(),
      token,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    } satisfies ActiveSessionMarker);
    if (previousToken) {
      await unlink(
        path.join(lockedPaths.activeSessionDir, `${previousToken}.json`),
      ).catch(() => undefined);
    }
  });

  if (state) {
    state.activeSessionToken = token;
    state.activeSessionHeartbeat = setInterval(() => {
      void refreshSessionActive(ctx, state);
    }, ACTIVE_SESSION_HEARTBEAT_MS);
    state.activeSessionHeartbeat.unref?.();
  }
}

async function refreshSessionActive(
  ctx: ExtensionContext,
  state: RuntimeState,
): Promise<void> {
  const token = state.activeSessionToken;
  if (!token) {
    return;
  }
  const paths = await getWorkspaceStoragePaths(ctx, state);
  await withStorageLock(paths.storageDir, async () => {
    const markerPath = path.join(paths.activeSessionDir, `${token}.json`);
    const marker = await readJsonFile<ActiveSessionMarker>(markerPath);
    if (
      !marker ||
      marker.pid !== process.pid ||
      marker.processStartedAt !== PROCESS_STARTED_AT ||
      marker.sessionId !== ctx.sessionManager.getSessionId() ||
      marker.token !== token
    ) {
      return;
    }
    await writeJsonFile(markerPath, {
      ...marker,
      heartbeatAt: new Date().toISOString(),
    });
  }).catch(() => undefined);
}

async function clearSessionActive(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  if (state?.activeSessionHeartbeat) {
    clearInterval(state.activeSessionHeartbeat);
    state.activeSessionHeartbeat = undefined;
  }
  const token = state?.activeSessionToken;
  if (!token) {
    return;
  }
  const paths = await getWorkspaceStoragePaths(ctx, state);
  await withStorageLock(paths.storageDir, async () => {
    await unlink(path.join(paths.activeSessionDir, `${token}.json`)).catch(
      () => undefined,
    );
  });
  state.activeSessionToken = undefined;
}

async function isSessionActive(
  sessionRoot: string,
  sessionId: string,
): Promise<boolean> {
  const activeDir = path.join(sessionRoot, ".active");
  const entries = await readdir(activeDir, { withFileTypes: true }).catch(
    () => [],
  );
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }

    const marker = await readJsonFile<ActiveSessionMarker>(
      path.join(activeDir, entry.name),
    );
    if (
      !marker ||
      marker.version !== 1 ||
      marker.sessionId !== sessionId ||
      marker.token !== entry.name.slice(0, -5) ||
      !Number.isInteger(marker.pid) ||
      marker.pid <= 0 ||
      !Number.isFinite(marker.processStartedAt)
    ) {
      return true;
    }

    const heartbeatAt = Date.parse(marker.heartbeatAt);
    if (!Number.isFinite(heartbeatAt)) {
      return true;
    }
    if (
      marker.pid === process.pid &&
      marker.processStartedAt === PROCESS_STARTED_AT
    ) {
      return true;
    }
    if (Date.now() - heartbeatAt <= ACTIVE_SESSION_STALE_MS) {
      return true;
    }
  }

  const legacyMarkerPath = path.join(sessionRoot, ".active.json");
  const legacyMarker = await readJsonFile<LegacyActiveSessionMarker>(
    legacyMarkerPath,
  );
  if (!legacyMarker) {
    return pathExists(legacyMarkerPath);
  }
  if (
    legacyMarker.version !== 1 ||
    legacyMarker.sessionId !== sessionId ||
    !Number.isInteger(legacyMarker.pid) ||
    legacyMarker.pid <= 0
  ) {
    return true;
  }

  const legacyStartedAt = Date.parse(legacyMarker.startedAt);
  if (
    !Number.isFinite(legacyStartedAt) ||
    Date.now() - legacyStartedAt > ACTIVE_SESSION_STALE_MS
  ) {
    return false;
  }
  try {
    process.kill(legacyMarker.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function resolveGitExecutable(cwd: string): string {
  const workspace = realpathSync(cwd);
  for (const directory of (process.env.PATH || "").split(path.delimiter).filter(path.isAbsolute)) {
    try {
      const executable = realpathSync(path.join(directory, process.platform === "win32" ? "git.exe" : "git"));
      const location = path.relative(workspace, executable);
      if (!location || (!path.isAbsolute(location) && location !== ".." && !location.startsWith(`..${path.sep}`))) continue;
      accessSync(executable, constants.X_OK);
      if (statSync(executable).isFile()) return executable;
    } catch { /* Try the next absolute, external PATH entry. */ }
  }
  throw new Error("Git unavailable outside the workspace on absolute PATH entries");
}

async function execGitCommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string[],
  state?: RuntimeState,
): Promise<Awaited<ReturnType<ExtensionAPI["exec"]>>> {
  const timeout = await getGitTimeoutMs(ctx, state);
  // Pi terminates the process tree; a Promise.race would leave Git mutating files.
  // Resolve without executing lookup tools or consulting the workspace, including
  // absolute PATH entries that point into it. Git receives explicit repository paths.
  const result = await pi.exec(resolveGitExecutable(ctx.cwd), args, { cwd: path.dirname(process.execPath), timeout });
  if (result.killed) {
    throw new Error(`git ${args[0] ?? "command"} timed out or was terminated (${timeout}ms)`);
  }
  return result;
}

async function getGitTimeoutMs(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<number> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  return settings.gitTimeoutMs;
}

async function getScanBudget(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<{ maxFiles: number; maxDirs: number; maxMs: number }> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  return {
    maxFiles: settings.maxScanFiles,
    maxDirs: settings.maxScanDirs,
    maxMs: settings.maxScanMs,
  };
}

async function touchWorkspaceAndSessionMeta(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  const now = new Date().toISOString();
  const resolvedRealpath = await realpath(ctx.cwd).catch(() =>
    path.resolve(ctx.cwd),
  );

  const workspaceMeta = (await readJsonFile<WorkspaceMeta>(
    paths.workspaceMetaFile,
  )) ?? {
    version: 1 as const,
    workspaceHash: paths.workspaceHash,
    cwd: ctx.cwd,
    realpath: resolvedRealpath,
    createdAt: now,
    lastUsedAt: now,
  };
  workspaceMeta.cwd = ctx.cwd;
  workspaceMeta.realpath = resolvedRealpath;
  workspaceMeta.lastUsedAt = now;
  await writeJsonFile(paths.workspaceMetaFile, workspaceMeta);

  const sessionMeta = (await readJsonFile<SessionMeta>(
    paths.sessionMetaFile,
  )) ?? {
    version: 1 as const,
    sessionId: ctx.sessionManager.getSessionId(),
    createdAt: now,
    lastUsedAt: now,
  };
  sessionMeta.lastUsedAt = now;
  await writeJsonFile(paths.sessionMetaFile, sessionMeta);
}

async function listSubdirectories(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith(".deleting-"),
      )
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function workspaceHasActiveSession(workspaceRoot: string): Promise<boolean> {
  const sessionsRoot = path.join(workspaceRoot, "sessions");
  for (const sessionId of await listSubdirectories(sessionsRoot)) {
    if (await isSessionActive(path.join(sessionsRoot, sessionId), sessionId)) {
      return true;
    }
  }
  return false;
}

function normalizeStoragePath(filePath: string): string {
  const normalized = path.normalize(filePath).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function hasSharedRepoDependents(
  workspaceRoot: string,
  reusableGitDir: string,
): Promise<boolean> {
  const expectedPaths = new Set([
    normalizeStoragePath(reusableGitDir),
    normalizeStoragePath(path.join(reusableGitDir, "objects")),
  ]);
  const sessionsRoot = path.join(workspaceRoot, "sessions");
  for (const sessionId of await listSubdirectories(sessionsRoot)) {
    const alternatesPath = path.join(
      sessionsRoot,
      sessionId,
      "repo.git",
      "objects",
      "info",
      "alternates",
    );
    const source = await readFile(alternatesPath, "utf8").catch(() => "");
    if (
      source
        .split(/\r?\n/)
        .some((alternate) =>
          expectedPaths.has(normalizeStoragePath(alternate.trim())),
        )
    ) {
      return true;
    }
  }
  return false;
}

async function removeInactivePath(
  targetPath: string,
  isActive: (targetPath: string) => Promise<boolean>,
): Promise<void> {
  const deletingPath = path.join(
    path.dirname(targetPath),
    `.deleting-${randomUUID()}`,
  );
  try {
    await rename(targetPath, deletingPath);
  } catch {
    return;
  }

  const reactivated = await exists(targetPath);
  if (reactivated || (await isActive(deletingPath))) {
    if (!reactivated) {
      await rename(deletingPath, targetPath).catch(() => undefined);
    }
    return;
  }

  if (await exists(targetPath)) {
    return;
  }
  await fsRm(deletingPath, { recursive: true, force: true }).catch(
    () => undefined,
  );
}

async function isBareShadowGitDir(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  gitDir: string,
  state?: RuntimeState,
): Promise<boolean> {
  const result = await execGitCommand(
    pi, ctx, ["--git-dir", gitDir, "rev-parse", "--is-bare-repository"], state,
  );
  return result.code === 0 && result.stdout.trim() === "true";
}

async function isReusableShadowGitDir(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  gitDir: string,
  state?: RuntimeState,
): Promise<boolean> {
  if (!(await isBareShadowGitDir(pi, ctx, gitDir, state))) {
    return false;
  }

  const result = await execGitCommand(
    pi, ctx,
    ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    state,
  );
  return result.code === 0;
}

async function quarantineInvalidShadowGitDir(
  ctx: ExtensionContext,
  gitDir: string,
  state?: RuntimeState,
): Promise<string> {
  const quarantineDir = `${gitDir}.invalid-${Date.now()}-${randomUUID()}`;
  try {
    await rename(gitDir, quarantineDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return gitDir;
    }
    throw error;
  }
  await logLine(
    ctx,
    `quarantine invalid repo from=${gitDir} to=${quarantineDir}`,
    state,
  );
  return quarantineDir;
}

async function findReusableShadowGitDir(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<{ gitDir: string; shared: boolean } | undefined> {
  const paths = await ensureStorageDirs(ctx, state);
  const currentSessionId = ctx.sessionManager.getSessionId();
  if (
    (await exists(paths.reusableGitDir)) &&
    !(await exists(path.join(paths.reusableGitDir, "index.lock")))
  ) {
    if (await isReusableShadowGitDir(pi, ctx, paths.reusableGitDir, state)) {
      await logLine(
        ctx,
        `reuse workspace repo candidate gitDir=${paths.reusableGitDir}`,
        state,
      );
      return { gitDir: paths.reusableGitDir, shared: true };
    }
    if (
      !(await isBareShadowGitDir(pi, ctx, paths.reusableGitDir, state)) &&
      !(await hasSharedRepoDependents(
        paths.workspaceRoot,
        paths.reusableGitDir,
      ))
    ) {
      await quarantineInvalidShadowGitDir(ctx, paths.reusableGitDir, state);
    }
  }

  const sessionIds = await listSubdirectories(paths.sessionsRoot);
  const candidates = await Promise.all(
    sessionIds
      .filter((sessionId) => sessionId !== currentSessionId)
      .map(async (sessionId) => {
        const sessionRoot = path.join(paths.sessionsRoot, sessionId);
        const gitDir = path.join(sessionRoot, "repo.git");
        const meta = await readJsonFile<SessionMeta>(
          path.join(sessionRoot, "meta.json"),
        );
        return {
          gitDir,
          lastUsedAt: meta?.lastUsedAt ?? meta?.createdAt ?? "",
        };
      }),
  );

  for (const candidate of candidates.sort((a, b) =>
    b.lastUsedAt.localeCompare(a.lastUsedAt),
  )) {
    if (
      !(await exists(candidate.gitDir)) ||
      (await exists(path.join(candidate.gitDir, "index.lock"))) ||
      !(await isReusableShadowGitDir(pi, ctx, candidate.gitDir, state))
    ) {
      continue;
    }
    await logLine(
      ctx,
      `reuse session repo candidate gitDir=${candidate.gitDir}`,
      state,
    );
    return { gitDir: candidate.gitDir, shared: false };
  }

  await logLine(
    ctx,
    `reuse repo unavailable workspaceGitDir=${paths.reusableGitDir} sessionCandidates=${candidates.length}`,
    state,
  );
  return undefined;
}

async function updateReusableShadowRepo(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  if (
    !(await exists(paths.shadowGitDir)) ||
    (await exists(path.join(paths.shadowGitDir, "index.lock")))
  ) {
    return;
  }

  if (
    (await exists(paths.reusableGitDir)) &&
    !(await isBareShadowGitDir(pi, ctx, paths.reusableGitDir, state))
  ) {
    if (
      await hasSharedRepoDependents(
        paths.workspaceRoot,
        paths.reusableGitDir,
      )
    ) {
      return;
    }
    await quarantineInvalidShadowGitDir(ctx, paths.reusableGitDir, state);
  }

  if (!(await exists(paths.reusableGitDir))) {
    await execGit(pi, ctx, [
      "clone",
      "--no-local",
      "--bare",
      paths.shadowGitDir,
      paths.reusableGitDir,
    ]);
    await logLine(
      ctx,
      `update reusable repo cloned from=${paths.shadowGitDir} to=${paths.reusableGitDir}`,
      state,
    );
    return;
  }

  await execGit(pi, ctx, [
    "--git-dir",
    paths.reusableGitDir,
    "fetch",
    "--no-tags",
    paths.shadowGitDir,
    "+refs/heads/*:refs/heads/*",
  ]);
  await logLine(
    ctx,
    `update reusable repo fetched from=${paths.shadowGitDir} to=${paths.reusableGitDir}`,
    state,
  );
}

function scheduleReusableShadowRepoUpdate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): void {
  if (!state || state.reusableRepoUpdatePromise) {
    return;
  }
  state.reusableRepoUpdatePromise = Promise.resolve()
    .then(async () => {
      await updateReusableShadowRepo(pi, ctx, state);
    })
    .catch((error) => {
      void logLine(
        ctx,
        `update reusable repo failed error=${String(error)}`,
        state,
      );
    })
    .finally(() => {
      state.reusableRepoUpdatePromise = undefined;
    });
}

async function cleanupWorkspaceHistory(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  await withStorageLock(paths.storageDir, () =>
    cleanupWorkspaceHistoryUnlocked(ctx, state),
  );
}

async function cleanupWorkspaceHistoryUnlocked(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  const paths = await ensureStorageDirs(ctx, state);
  const currentSessionId = ctx.sessionManager.getSessionId();
  await logLine(
    ctx,
    `cleanup start session=${currentSessionId}`,
    state,
  ).catch(() => undefined);

  const sessionIds = await listSubdirectories(paths.sessionsRoot);
  const sessionRecords = await Promise.all(
    sessionIds.map(async (sessionId) => {
      const sessionRoot = path.join(paths.sessionsRoot, sessionId);
      const meta = await readJsonFile<SessionMeta>(
        path.join(sessionRoot, "meta.json"),
      );
      return {
        sessionId,
        sessionRoot,
        lastUsedAt: meta?.lastUsedAt ?? meta?.createdAt ?? "",
      };
    }),
  );

  const removableSessions = sessionRecords
    .filter((record) => record.sessionId !== currentSessionId)
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));

  for (const record of removableSessions.slice(
    Math.max(0, settings.maxSessionsPerWorkspace - 1),
  )) {
    if (await isSessionActive(record.sessionRoot, record.sessionId)) {
      continue;
    }
    await removeInactivePath(record.sessionRoot, (targetPath) =>
      isSessionActive(targetPath, record.sessionId),
    );
  }

  const workspacesRoot = path.join(paths.storageDir, "workspaces");
  const workspaceIds = await listSubdirectories(workspacesRoot);
  const workspaceRecords = await Promise.all(
    workspaceIds.map(async (workspaceId) => {
      const workspaceRoot = path.join(workspacesRoot, workspaceId);
      const meta = await readJsonFile<WorkspaceMeta>(
        path.join(workspaceRoot, "meta.json"),
      );
      return {
        workspaceId,
        workspaceRoot,
        lastUsedAt: meta?.lastUsedAt ?? meta?.createdAt ?? "",
      };
    }),
  );

  const removableWorkspaces = workspaceRecords
    .filter((record) => record.workspaceId !== paths.workspaceHash)
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));

  for (const record of removableWorkspaces.slice(
    Math.max(0, settings.maxWorkspaces - 1),
  )) {
    if (await workspaceHasActiveSession(record.workspaceRoot)) {
      continue;
    }
    await removeInactivePath(record.workspaceRoot, workspaceHasActiveSession);
  }

  await logLine(
    ctx,
    `cleanup done session=${currentSessionId}`,
    state,
  ).catch(() => undefined);
}

function normalizeSnapshotPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function parseNullSeparatedPaths(output: string): string[] {
  return output.split("\0").filter((relativePath) => relativePath.length > 0);
}

export function isWindowsReservedSnapshotPath(relativePath: string): boolean {
  const normalized = normalizeSnapshotPath(relativePath);
  return normalized.split("/").some((segment) => {
    const trimmed = segment.trim().replace(/[. ]+$/g, "");
    const base = trimmed.split(".", 1)[0]?.toLowerCase() ?? "";
    return WINDOWS_RESERVED_BASENAMES.has(base);
  });
}

function getWindowsReservedIgnorePatterns(): string[] {
  const patterns: string[] = [];
  for (const base of WINDOWS_RESERVED_BASENAMES) {
    patterns.push(base, `${base}.*`);
  }
  return patterns;
}

async function getSnapshotIgnoreMatcher(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<Ignore> {
  const gitignorePath = path.join(ctx.cwd, ".gitignore");
  const gitignoreSource = await readFile(gitignorePath, "utf8").catch(() => "");
  const { excludePatterns } = await getWorkspaceHistorySettings(ctx, state);
  const cacheKey = `${excludePatterns.join("\n")}\0${gitignoreSource}`;

  if (
    state?.cachedSnapshotIgnoreMatcher &&
    state.cachedSnapshotIgnoreKey === cacheKey
  ) {
    return state.cachedSnapshotIgnoreMatcher;
  }

  const matcher = ignore();
  matcher.add(DEFAULT_EXCLUDES);
  matcher.add(getWindowsReservedIgnorePatterns());
  if (gitignoreSource.trim().length > 0) {
    matcher.add(gitignoreSource);
  }
  matcher.add(excludePatterns);

  if (state) {
    state.cachedSnapshotIgnoreKey = cacheKey;
    state.cachedSnapshotIgnoreMatcher = matcher;
  }

  return matcher;
}

async function listExcludedWorkspacePaths(
  ctx: ExtensionContext,
  state?: RuntimeState,
  originalMatcher?: Ignore,
): Promise<string[]> {
  const matcher = originalMatcher ?? await getSnapshotIgnoreMatcher(ctx, state);
  const budget = await getScanBudget(ctx, state);
  const startedAt = Date.now();
  let scannedFiles = 0;
  let scannedDirs = 0;
  const excludedPaths: string[] = [];

  function checkBudget(relativePath: string): void {
    if (Date.now() - startedAt > budget.maxMs) {
      throw new Error(
        `workspace scan exceeded ${budget.maxMs}ms while scanning ${relativePath || "."}`,
      );
    }
    if (scannedFiles > budget.maxFiles) {
      throw new Error(`workspace scan exceeded ${budget.maxFiles} files`);
    }
    if (scannedDirs > budget.maxDirs) {
      throw new Error(`workspace scan exceeded ${budget.maxDirs} directories`);
    }
  }

  async function walk(relativeDir = ""): Promise<void> {
    scannedDirs += 1;
    checkBudget(relativeDir);
    const absoluteDir =
      relativeDir.length > 0 ? path.join(ctx.cwd, relativeDir) : ctx.cwd;
    const entries = await readdir(absoluteDir, { withFileTypes: true }).catch(
      () => [],
    );

    for (const entry of entries) {
      const relativePath =
        relativeDir.length > 0
          ? path.join(relativeDir, entry.name)
          : entry.name;
      if (!entry.isDirectory()) {
        scannedFiles += 1;
      }
      checkBudget(relativePath);
      if (
        matcher.ignores(normalizeSnapshotPath(relativePath)) ||
        isWindowsReservedSnapshotPath(relativePath)
      ) {
        excludedPaths.push(relativePath);
        continue;
      }

      if (entry.isDirectory()) {
        await walk(relativePath);
      }
    }
  }

  await walk();
  return excludedPaths;
}

async function logLine(
  ctx: ExtensionContext,
  line: string,
  state?: RuntimeState,
): Promise<void> {
  if (
    !isWorkspaceHistoryLoggingEnabled() ||
    !(await isStorageOutsideWorkspace(ctx, await getWorkspaceHistorySettings(ctx, state)))
  ) {
    return;
  }

  const paths = await ensureStorageDirs(ctx, state);
  await appendFile(
    paths.logFile,
    `[${new Date().toISOString()}] ${line}\n`,
    "utf8",
  );
}

function elapsedMs(startedAt: number): number {
  return Date.now() - startedAt;
}

function isWorkspaceHistoryLoggingEnabled(): boolean {
  const value = process.env[WORKSPACE_HISTORY_LOG_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function summarizeGitArgs(args: string[]): string {
  const gitDirIndex = args.indexOf("--git-dir");
  const workTreeIndex = args.indexOf("--work-tree");
  if (gitDirIndex >= 0 && workTreeIndex >= 0) {
    return [
      ...args.slice(0, gitDirIndex),
      "--git-dir",
      "<shadowGitDir>",
      "--work-tree",
      "<workspace>",
      ...args.slice(workTreeIndex + 2),
    ].join(" ");
  }
  return args.join(" ");
}

async function syncShadowRepoExclude(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  const gitignoreSource = await readFile(
    path.join(ctx.cwd, ".gitignore"),
    "utf8",
  ).catch(() => "");
  const { excludePatterns } = await getWorkspaceHistorySettings(ctx, state);
  const excludePath = path.join(paths.shadowGitDir, "info", "exclude");
  const excludeSource = [
    ...DEFAULT_EXCLUDES.map(normalizeSnapshotPath),
    ...getWindowsReservedIgnorePatterns(),
    gitignoreSource.trim().length > 0 ? gitignoreSource.trimEnd() : "",
    ...excludePatterns.map(normalizeSnapshotPath),
  ]
    .filter((part) => part.length > 0)
    .join("\n");

  if (state?.cachedExcludeSource === excludeSource) {
    return;
  }

  await mkdir(path.dirname(excludePath), { recursive: true });
  await writeFile(excludePath, `${excludeSource}\n`, "utf8");
  if (state) {
    state.cachedExcludeSource = excludeSource;
  }
}

async function execGit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string[],
  preserveStdout = false,
): Promise<string> {
  const state = undefined;
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const usesShadowGitDir =
    args.includes("--git-dir") && args.includes(paths.shadowGitDir);
  const startedAt = Date.now();
  const runGit = () => execGitCommand(pi, ctx, args, state);
  if (usesShadowGitDir) {
    await logLine(ctx, `git start ${summarizeGitArgs(args)}`, state);
    await waitForShadowRepoIndexLock(ctx, state);
  }
  const result = await runGit();
  if (result.code !== 0) {
    const output = result.stderr || result.stdout;
    if (
      usesShadowGitDir &&
      output.includes("index.lock") &&
      (await waitForShadowRepoIndexLock(ctx, state))
    ) {
      const retry = await runGit();
      if (retry.code === 0) {
        await logLine(
          ctx,
          `git ok retry ${elapsedMs(startedAt)}ms ${summarizeGitArgs(args)}`,
          state,
        ).catch(() => undefined);
        return preserveStdout ? retry.stdout : retry.stdout.trim();
      }
      throw new Error(
        `git ${args.join(" ")} failed after waiting for index.lock: ${retry.stderr || retry.stdout}`,
      );
    }
    throw new Error(`git ${args.join(" ")} failed: ${output}`);
  }
  if (usesShadowGitDir) {
    await logLine(
      ctx,
      `git ok ${elapsedMs(startedAt)}ms ${summarizeGitArgs(args)}`,
      state,
    ).catch(() => undefined);
  }
  return preserveStdout ? result.stdout : result.stdout.trim();
}

async function gitArgs(
  ctx: ExtensionContext,
  state: RuntimeState | undefined,
  ...args: string[]
): Promise<string[]> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  return [
    "-c",
    "i18n.logOutputEncoding=utf-8",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.filemode=false",
    "-c",
    "core.quotepath=false",
    "--git-dir",
    paths.shadowGitDir,
    "--work-tree",
    ctx.cwd,
    ...args,
  ];
}

async function gitCommitArgs(
  ctx: ExtensionContext,
  state: RuntimeState | undefined,
  ...args: string[]
): Promise<string[]> {
  return [
    "-c",
    "user.name=workspace-history",
    "-c",
    "user.email=workspace-history@local",
    ...(await gitArgs(ctx, state, ...args)),
  ];
}

async function runSerializedSnapshotWrite<T>(
  state: RuntimeState | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (!state) {
    return operation();
  }

  const previous = state.snapshotWritePromise ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  state.snapshotWritePromise = next;

  try {
    return await next;
  } finally {
    if (state.snapshotWritePromise === next) {
      state.snapshotWritePromise = undefined;
    }
  }
}

async function removeExcludedPathsFromShadowIndex(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  excludedPaths: string[],
  state?: RuntimeState,
): Promise<void> {
  if (excludedPaths.length === 0) {
    return;
  }

  const paths = await getWorkspaceStoragePaths(ctx, state);
  const pathspecFile = path.join(
    paths.sessionRoot,
    `exclude-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
  );
  try {
    await writeFile(
      pathspecFile,
      Buffer.from(excludedPaths.join("\0") + "\0", "utf8"),
    );
    await execGit(pi, ctx, [
      ...(await gitArgs(
        ctx,
        state,
        "rm",
        "-r",
        "--cached",
        "--ignore-unmatch",
        "--pathspec-from-file",
        pathspecFile,
        "--pathspec-file-nul",
      )),
    ]);
  } finally {
    await unlink(pathspecFile).catch(() => undefined);
  }
}

async function pruneShadowIndexForIgnoreChanges(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const startedAt = Date.now();
  const excludedWorkspacePaths = await listExcludedWorkspacePaths(ctx, state);
  const trackedOutput = await execGit(
    pi,
    ctx,
    await gitArgs(ctx, state, "ls-files", "-z", "--cached"),
    true,
  );
  const matcher = await getSnapshotIgnoreMatcher(ctx, state);
  const excludedTrackedPaths = parseNullSeparatedPaths(trackedOutput).filter(
    (relativePath) =>
      matcher.ignores(normalizeSnapshotPath(relativePath)) ||
      isWindowsReservedSnapshotPath(relativePath),
  );
  const excludedPaths = [
    ...new Set([...excludedWorkspacePaths, ...excludedTrackedPaths]),
  ];

  await logLine(
    ctx,
    `prune ignored paths scanned ${elapsedMs(startedAt)}ms count=${excludedPaths.length}`,
    state,
  );
  await removeExcludedPathsFromShadowIndex(pi, ctx, excludedPaths, state);
  await logLine(
    ctx,
    `prune ignored paths done ${elapsedMs(startedAt)}ms count=${excludedPaths.length}`,
    state,
  );
}

async function stageSnapshotFiles(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const startedAt = Date.now();
  await logLine(ctx, "stage snapshot start", state);
  await execGit(pi, ctx, await gitArgs(ctx, state, "add", "-A", "--", "."));
  await logLine(
    ctx,
    `stage snapshot git-add done ${elapsedMs(startedAt)}ms`,
    state,
  );
  await logLine(ctx, `stage snapshot done ${elapsedMs(startedAt)}ms`, state);
}

async function hasWorkspaceChanges(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<boolean> {
  const startedAt = Date.now();
  await assertWorkspaceHistoryEnabled(ctx, state, "hasWorkspaceChanges");
  await ensureShadowRepo(pi, ctx, state);

  const statusResult = await execGitCommand(
    pi, ctx,
    await gitArgs(ctx, state, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."),
    state,
  );
  if (statusResult.code !== 0) {
    throw new Error(
      statusResult.stderr || statusResult.stdout || "git status failed",
    );
  }

  const changed = statusResult.stdout.length > 0;
  await logLine(
    ctx,
    `workspace changes check done ${elapsedMs(startedAt)}ms changed=${String(changed)}`,
    state,
  );
  return changed;
}

function isFullGitObjectId(value: string): boolean {
  return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
}

async function getHeadCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<string | undefined> {
  await assertWorkspaceHistoryEnabled(ctx, state, "getHeadCommit");
  await ensureShadowRepo(pi, ctx, state);
  const result = await execGitCommand(
    pi, ctx, await gitArgs(ctx, state, "rev-parse", "--verify", "--quiet", "HEAD"), state,
  );
  const head = result.stdout.trim();
  if (result.code === 0 && isFullGitObjectId(head) && !result.stderr.trim()) return head;
  if (result.code === 1 && !head && !result.stderr.trim()) return undefined;
  throw new Error(`Cannot read workspace history HEAD: ${result.stderr.trim() || head || `Git exit ${result.code}`}`);
}

async function isSnapshotCommitAvailable(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<boolean> {
  if (!isFullGitObjectId(commit)) {
    throw new Error("Invalid workspace history snapshot object ID");
  }
  await ensureShadowRepo(pi, ctx, state);
  const result = await execGitCommand(
    pi, ctx,
    await gitArgs(ctx, state, "rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}^{object}`),
    state,
  );
  if (result.code === 1 && !result.stdout.trim() && !result.stderr.trim()) return false;
  if (result.code !== 0 || result.stdout.trim() !== commit || result.stderr.trim()) {
    throw new Error(`Cannot verify workspace history snapshot ${commit}: ${result.stderr.trim() || `unexpected Git response (exit ${result.code})`}`);
  }
  if (await execGit(pi, ctx, await gitArgs(ctx, state, "cat-file", "-t", commit)) !== "commit") {
    throw new Error(`Workspace history snapshot ${commit} is not a commit`);
  }
  await execGit(pi, ctx, await gitArgs(ctx, state, "cat-file", "-e", `${commit}^{tree}`));
  return true;
}

async function pinSnapshotCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: RuntimeState,
  commit: string,
): Promise<void> {
  if (!isFullGitObjectId(commit)) throw new Error("Invalid workspace history snapshot object ID");
  // Reset moves HEAD; an entry in the session log is not a Git GC root.
  await execGit(pi, ctx, await gitArgs(ctx, state, "update-ref", "--no-deref", `refs/pi-workspace-history/snapshots/${commit}`, commit));
}

async function ensureShadowRepo(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const startedAt = Date.now();
  await assertWorkspaceHistoryEnabled(ctx, state, "ensureShadowRepo");
  const paths = await ensureStorageDirs(ctx, state);
  if (await exists(paths.shadowGitDir)) {
    if (await isBareShadowGitDir(pi, ctx, paths.shadowGitDir, state)) {
      await syncShadowRepoExclude(ctx, state);
      await logLine(
        ctx,
        `ensure shadow repo existing done ${elapsedMs(startedAt)}ms`,
        state,
      );
      return;
    }
    await quarantineInvalidShadowGitDir(ctx, paths.shadowGitDir, state);
  }

  if (state) state.cachedExcludeSource = undefined;
  const reusableGitDir = await findReusableShadowGitDir(pi, ctx, state);
  if (reusableGitDir) {
    await execGit(pi, ctx, [
      "clone",
      "--no-local",
      "--bare",
      reusableGitDir.gitDir,
      paths.shadowGitDir,
    ]);
    if (!(await isBareShadowGitDir(pi, ctx, paths.shadowGitDir, state))) {
      await quarantineInvalidShadowGitDir(ctx, paths.shadowGitDir, state);
      await execGit(pi, ctx, ["init", "--bare", paths.shadowGitDir]);
    } else {
      await execGit(pi, ctx, await gitArgs(ctx, state, "read-tree", "HEAD"));
    }
    if (!(await isBareShadowGitDir(pi, ctx, paths.shadowGitDir, state))) {
      throw new Error(
        `Git did not create a valid bare repository at ${paths.shadowGitDir}`,
      );
    }
    await logLine(
      ctx,
      `clone repo session=${ctx.sessionManager.getSessionId()} shared=${String(reusableGitDir.shared)} from=${reusableGitDir.gitDir} gitDir=${paths.shadowGitDir}`,
      state,
    );
  } else {
    await execGit(pi, ctx, ["init", "--bare", paths.shadowGitDir]);
    if (!(await isBareShadowGitDir(pi, ctx, paths.shadowGitDir, state))) {
      throw new Error(
        `Git did not create a valid bare repository at ${paths.shadowGitDir}`,
      );
    }
    await logLine(
      ctx,
      `init repo session=${ctx.sessionManager.getSessionId()} gitDir=${paths.shadowGitDir}`,
      state,
    );
  }
  await syncShadowRepoExclude(ctx, state);
  await logLine(
    ctx,
    `ensure shadow repo created done ${elapsedMs(startedAt)}ms`,
    state,
  );
}

async function createSnapshotCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  label: string,
  state?: RuntimeState,
  assumeDirty = false,
): Promise<string> {
  return runSerializedSnapshotWrite(state, async () => {
    const startedAt = Date.now();
    await logLine(
      ctx,
      `snapshot commit start label=${label} assumeDirty=${String(assumeDirty)}`,
      state,
    );
    await assertWorkspaceHistoryEnabled(ctx, state, "createSnapshotCommit");
    await ensureShadowRepo(pi, ctx, state);
    await pruneShadowIndexForIgnoreChanges(pi, ctx, state);
    if (!assumeDirty) {
      const currentHead = await getHeadCommit(pi, ctx, state);
      if (currentHead && !(await hasWorkspaceChanges(pi, ctx, state))) {
        await touchWorkspaceAndSessionMeta(ctx, state);
        scheduleCleanup(ctx, state);
        await logLine(
          ctx,
          `snapshot commit reused label=${label} commit=${currentHead} ${elapsedMs(startedAt)}ms`,
          state,
        );
        return currentHead;
      }
    }
    await stageSnapshotFiles(pi, ctx, state);
    await execGit(pi, ctx, [
      ...(await gitCommitArgs(
        ctx,
        state,
        "commit",
        "--allow-empty",
        "-m",
        `[workspace-history] ${label}`,
      )),
    ]);
    await touchWorkspaceAndSessionMeta(ctx, state);
    if (!label.startsWith("after ")) {
      scheduleReusableShadowRepoUpdate(pi, ctx, state);
    }
    scheduleCleanup(ctx, state);
    const commit = await execGit(
      pi,
      ctx,
      await gitArgs(ctx, state, "rev-parse", "HEAD"),
    );
    await logLine(
      ctx,
      `snapshot commit created label=${label} commit=${commit} ${elapsedMs(startedAt)}ms`,
      state,
    );
    return commit;
  });
}

// Case-insensitive on Windows/macOS: a `Dist` exclude must still match a
// `dist/out.js` tree entry, or the path silently misses its backup and
// `reset --hard` overwrites it.
const SNAPSHOT_PATHS_ARE_CASE_SENSITIVE = process.platform === "linux";

function snapshotPathKey(relativePath: string): string {
  const normalized = normalizeSnapshotPath(relativePath);
  return SNAPSHOT_PATHS_ARE_CASE_SENSITIVE ? normalized : normalized.toLowerCase();
}

export function selectPathsTrackedInCommit(
  protectedPaths: string[],
  commitTreePaths: string[],
): string[] {
  if (protectedPaths.length === 0 || commitTreePaths.length === 0) {
    return [];
  }

  // Index every tree entry plus its ancestor directories, so an excluded
  // directory is one lookup instead of a scan over the whole tree.
  const tracked = new Set<string>();
  for (const treePath of commitTreePaths) {
    const key = snapshotPathKey(treePath);
    tracked.add(key);
    for (let slash = key.indexOf("/"); slash > 0; slash = key.indexOf("/", slash + 1)) {
      tracked.add(key.slice(0, slash));
    }
  }
  return protectedPaths.filter((relativePath) =>
    tracked.has(snapshotPathKey(relativePath)),
  );
}

/**
 * Find excluded paths that cannot be restored because one of their ancestors is
 * tracked as a file/symlink in the target commit. `reset --hard`
 * turns that ancestor back into a file, so the descendant becomes physically
 * unwritable, and `selectPathsTrackedInCommit` never selects it for backup
 * because no tree entry matches it. Restoring would silently destroy it, so the
 * caller must refuse instead of guessing.
 */
export function findExcludedDescendantConflicts(
  protectedPaths: string[],
  commitTreePaths: string[],
): string[] {
  if (protectedPaths.length === 0 || commitTreePaths.length === 0) {
    return [];
  }
  // The caller supplies only file/symlink entries, not directory-like gitlinks.
  const leaves = new Set(commitTreePaths.map(snapshotPathKey));
  return protectedPaths.filter((relativePath) => {
    const key = snapshotPathKey(relativePath);
    for (let slash = key.indexOf("/"); slash > 0; slash = key.indexOf("/", slash + 1)) {
      if (leaves.has(key.slice(0, slash))) return true;
    }
    return false;
  });
}

/** Refuse linked ancestors before either Git or copy-back can cross them. */
async function assertNoLinkedAncestors(
  ctx: ExtensionContext,
  relativePaths: string[],
): Promise<void> {
  const directories = new Map<string, boolean>();
  for (const relativePath of relativePaths) {
    const segments = normalizeSnapshotPath(relativePath).split("/");
    for (let length = 1; length < segments.length; length += 1) {
      const ancestor = segments.slice(0, length).join("/");
      if (directories.get(ancestor) === false) break;
      if (directories.get(ancestor) === true) continue;
      try {
        const stats = await lstat(path.join(ctx.cwd, ancestor));
        if (stats.isSymbolicLink()) {
          throw new Error(`restore refuses linked ancestor: ${ancestor}`);
        }
        directories.set(ancestor, stats.isDirectory());
        // Git may replace a regular file with a historical directory. There
        // cannot be a linked descendant below a missing/non-directory ancestor.
        if (!stats.isDirectory()) break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        directories.set(ancestor, false);
        break;
      }
    }
  }
}

async function listCommitTreeEntries(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<{ path: string; mode: string }[]> {
  const output = await execGit(
    pi,
    ctx,
    await gitArgs(ctx, state, "ls-tree", "-r", "-z", commit),
    true,
  );
  return parseNullSeparatedPaths(output).map((record) => {
    const tab = record.indexOf("\t");
    if (tab < 0) throw new Error("invalid Git tree record");
    return { path: record.slice(tab + 1), mode: record.slice(0, 6) };
  });
}

async function listCommitTreePaths(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<string[]> {
  return (await listCommitTreeEntries(pi, ctx, commit, state)).map((entry) => entry.path);
}

async function listIndexedPaths(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<string[]> {
  const output = await execGit(
    pi,
    ctx,
    await gitArgs(ctx, state, "ls-files", "-z", "--cached"),
    true,
  );
  return parseNullSeparatedPaths(output);
}

/**
 * Collapse excluded paths into the shortest set of `clean -e` guards. Adding one
 * ignore rule can pull tens of thousands of previously-tracked files into the
 * excluded set, and `-e` lives in argv, which Windows caps at ~32k chars.
 * Dropping a guard is safe-ish (info/exclude still covers it) but silent, so the
 * caller logs the drop count.
 */
export function collapseCleanExcludeGuards(
  excludedPaths: string[],
  maxChars = 8_000,
): { guards: string[]; dropped: number } {
  const normalized = [
    ...new Set(excludedPaths.map(normalizeSnapshotPath)),
  ].sort();
  const roots: string[] = [];
  let budget = 0;
  let dropped = 0;

  for (const candidate of normalized) {
    // Sorted order puts any ancestor immediately before its descendants, so the
    // last kept root is the only one that can cover this candidate.
    const parent = roots[roots.length - 1];
    if (parent !== undefined && snapshotPathKey(candidate).startsWith(`${snapshotPathKey(parent)}/`)) {
      continue;
    }
    const cost = candidate.length + 3;
    if (budget + cost > maxChars) {
      dropped += 1;
      continue;
    }
    budget += cost;
    roots.push(candidate);
  }

  return { guards: roots, dropped };
}

async function restoreSnapshotCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
  rollbackCommit?: string,
  originalMatcher?: Ignore,
): Promise<void> {
  await assertWorkspaceHistoryEnabled(ctx, state, "restoreSnapshotCommit");
  await ensureShadowRepo(pi, ctx, state);
  const matcher = originalMatcher ?? await getSnapshotIgnoreMatcher(ctx, state);
  const [diskExcludes, targetEntries, indexPaths] = await Promise.all([
    listExcludedWorkspacePaths(ctx, state, matcher),
    listCommitTreeEntries(pi, ctx, commit, state),
    listIndexedPaths(pi, ctx, state),
  ]);
  const targetPaths = targetEntries.map((entry) => entry.path);
  // Also protect excluded paths that are currently absent: reset may recreate them.
  const atRisk = [...targetPaths, ...indexPaths];
  const excludedPaths = [...diskExcludes];
  for (const relativePath of atRisk) {
    const segments = normalizeSnapshotPath(relativePath).split("/");
    for (let length = 1; length <= segments.length; length++) {
      const candidate = segments.slice(0, length).join("/");
      if (
        matcher.ignores(candidate + (length < segments.length ? "/" : "")) ||
        isWindowsReservedSnapshotPath(candidate)
      ) {
        excludedPaths.push(candidate);
        break;
      }
    }
  }
  // Whole-directory copy preserves ignored siblings too; narrow only if large
  // historical ignored trees prove costly, without weakening absence protection.
  const protectedPaths = collapseCleanExcludeGuards(
    selectPathsTrackedInCommit(excludedPaths, atRisk), Infinity,
  ).guards;
  await assertNoLinkedAncestors(ctx, [...atRisk, ...protectedPaths]);
  const cleanGuards = collapseCleanExcludeGuards(excludedPaths);
  // Gitlinks remain directories without recursive submodule reset; their .git
  // descendants are not destroyed as they would be beneath a blob or symlink.
  const fileLeaves = targetEntries.filter((entry) => entry.mode !== "160000").map((entry) => entry.path);
  const descendantConflicts = findExcludedDescendantConflicts(excludedPaths, fileLeaves);
  if (descendantConflicts.length > 0) {
    // Fail closed before touching the workspace: the reset below would delete
    // these paths with no way to write them back afterwards.
    throw new Error(
      `restore conflicts with excluded descendant: ${descendantConflicts.map(normalizeSnapshotPath).join(", ")}`,
    );
  }
  await logLine(
    ctx,
    `restore backup scope commit=${commit} excluded=${excludedPaths.length} backed-up=${protectedPaths.length} guards=${cleanGuards.guards.length} guards-dropped=${cleanGuards.dropped}`,
    state,
  );
  const excludedBackupDir = path.join(
    (await getWorkspaceStoragePaths(ctx, state)).sessionRoot,
    `excluded-backup-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const backedUpPaths = new Set<string>();
  // The scan records a whole ignored tree as a single entry, so it always passes
  // its budget, while the copy below pays for every file in that tree. Bound the
  // copy with the same configurable budget so a huge ignored tree fails fast and
  // deterministically instead of blocking the undo for an unbounded time.
  const backupBudget = await getScanBudget(ctx, state);
  const backupEntryLimit = backupBudget.maxFiles + backupBudget.maxDirs;
  let backupEntries = 0;
  let backupBytes = 0;
  // Undo is not an archival copier. Revisit this ceiling only with a streaming
  // backup design that can safely retain and recover larger ignored trees.
  const maxBackupBytes = 256 * 1024 * 1024;
  const backupStartedAt = Date.now();
  function countBackupEntry(absolutePath: string): void {
    backupEntries += 1;
    if (backupEntries > backupEntryLimit) {
      throw new Error(
        `excluded backup exceeded ${backupEntryLimit} entries at ${path.relative(ctx.cwd, absolutePath)}`,
      );
    }
    if (Date.now() - backupStartedAt > backupBudget.maxMs) {
      throw new Error(
        `excluded backup exceeded ${backupBudget.maxMs}ms at ${path.relative(ctx.cwd, absolutePath)}`,
      );
    }
  }
  let workspaceTouched = false;
  let exclusionsRestored = false;
  let retainBackup = false;
  async function resetAndClean(targetCommit: string): Promise<void> {
    await assertNoLinkedAncestors(ctx, [
      ...await listCommitTreePaths(pi, ctx, targetCommit, state),
      ...await listIndexedPaths(pi, ctx, state),
      ...protectedPaths,
    ]);
    await execGit(pi, ctx, await gitArgs(ctx, state, "reset", "--hard", targetCommit));
    await execGit(pi, ctx, await gitArgs(
      ctx, state, "clean", "-fd",
      // Guard the full excluded set, including ignored siblings outside the backup.
      ...cleanGuards.guards.flatMap((relativePath) => ["-e", relativePath]),
      "--", ".",
    ));
  }
  try {
    for (const relativePath of protectedPaths) {
      const source = path.join(ctx.cwd, relativePath);
      try {
        await lstat(source); // Includes dangling symlinks; access() does not.
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const target = path.join(excludedBackupDir, relativePath);
      await fsMkdir(path.dirname(target), { recursive: true });
      await cp(source, target, {
        recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true,
        filter: async (entryPath, destination) => {
          countBackupEntry(entryPath);
          const stats = await lstat(entryPath);
          if (!stats.isFile()) return true;
          backupBytes += stats.size;
          if (backupBytes > maxBackupBytes) {
            throw new Error(`excluded backup exceeded ${maxBackupBytes} bytes`);
          }
          const remaining = backupBudget.maxMs - (Date.now() - backupStartedAt);
          if (remaining <= 0) throw new Error(`excluded backup exceeded ${backupBudget.maxMs}ms`);
          // Bound even a single slow/large file; cp's own copyFile is not cancellable.
          let copiedBytes = 0;
          const reader = createReadStream(entryPath);
          reader.on("data", (chunk) => {
            copiedBytes += chunk.length;
            if (copiedBytes > stats.size) reader.destroy(new Error("excluded file grew during backup"));
          });
          const controller = new AbortController();
          // AbortSignal.timeout() is unref'ed: a stalled stream with no I/O
          // handles can outlive the event loop before its deadline fires.
          const timer = setTimeout(() => controller.abort(), remaining);
          try {
            await pipeline(reader, createWriteStream(destination, { mode: stats.mode }), {
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          return false;
        },
      });
      backedUpPaths.add(relativePath);
    }

    // Only start mutating after every required backup has succeeded. Rollback
    // shares this backup and ignore policy even when reset rewrites .gitignore.
    workspaceTouched = true;
    async function recoverExclusions(): Promise<string[]> {
      const errors: string[] = [];
      for (const relativePath of protectedPaths) {
        try {
          const source = path.join(excludedBackupDir, relativePath);
          const target = path.join(ctx.cwd, relativePath);
          await assertNoLinkedAncestors(ctx, [relativePath]);
          await fsRm(target, { recursive: true, force: true });
          if (backedUpPaths.has(relativePath)) {
            await fsMkdir(path.dirname(target), { recursive: true });
            await cp(source, target, {
              recursive: true, force: true, errorOnExist: false, verbatimSymlinks: true,
            });
          }
        } catch (error) {
          errors.push(`${relativePath}: ${String(error)}`);
        }
      }
      exclusionsRestored = errors.length === 0;
      if (!exclusionsRestored) retainBackup = true;
      return errors;
    }

    let failure: unknown;
    try {
      await resetAndClean(commit);
    } catch (error) {
      failure = error;
    }
    const recoveryErrors = await recoverExclusions();
    if (recoveryErrors.length > 0) {
      failure = new Error(
        `${failure ? `${String(failure)}; ` : ""}excluded-path recovery failed: ${recoveryErrors.join("; ")}`,
      );
    }
    if (failure && rollbackCommit) {
      // Copy-back is part of the transaction too. Reuse the original backup;
      // a fresh backup here could capture partially recovered historical files.
      try {
        await resetAndClean(rollbackCommit);
      } catch (rollbackError) {
        failure = new Error(`${String(failure)}; rollback failed: ${String(rollbackError)}`);
      }
      const rollbackRecoveryErrors = await recoverExclusions();
      if (rollbackRecoveryErrors.length > 0) {
        failure = new Error(`${String(failure)}; excluded-path rollback failed: ${rollbackRecoveryErrors.join("; ")}`);
      }
    }
    if (failure) {
      throw new Error(
        `${String(failure)}${rollbackCommit ? `; previous tracked files in shadow commit ${rollbackCommit}` : ""}${retainBackup ? `; backup retained at ${excludedBackupDir}` : ""}`,
      );
    }
  } finally {
    if (!retainBackup && (!workspaceTouched || exclusionsRestored)) {
      await fsRm(excludedBackupDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function restoreSnapshotCommitSafely(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  targetCommit: string,
  state?: RuntimeState,
): Promise<string> {
  await assertWorkspaceHistoryEnabled(
    ctx,
    state,
    "restoreSnapshotCommitSafely",
  );
  const rollbackCommit = await createSnapshotCommit(
    pi,
    ctx,
    `rollback ${randomUUID()}`,
    state,
  );

  await runSerializedSnapshotWrite(state, () =>
    restoreSnapshotCommit(pi, ctx, targetCommit, state, rollbackCommit),
  );

  // Restore succeeded; the files are on disk. Metadata/cleanup are best-effort —
  // a failure here (e.g. a stale ctx after /reload) must not trigger the rollback
  // transaction, which would silently undo a completed restore.
  await touchWorkspaceAndSessionMeta(ctx, state).catch(() => undefined);
  scheduleCleanup(ctx, state);
  return rollbackCommit;
}

async function readRedoState(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<RedoState | undefined> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  return readJsonFile<RedoState>(paths.redoFile);
}

async function writeRedoState(
  ctx: ExtensionContext,
  redoState: RedoState,
  state?: RuntimeState,
): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  await writeFile(
    paths.redoFile,
    `${JSON.stringify(redoState, null, 2)}\n`,
    "utf8",
  );
}

export function rebuildTurnSnapshotsFromLegacyEntries(
  ctx: ExtensionContext,
): TurnSnapshotState {
  const turns: TurnSnapshotRecord[] = [];
  for (const entry of getSnapshotEntries(ctx)) {
    if (!hasSnapshotData(entry) || entry.data.kind !== "after") {
      continue;
    }

    const userEntryId = entry.data.userEntryId;
    const assistantEntryId =
      entry.data.assistantEntryId ?? entry.data.resultLeafId;
    const beforeCommit = getSnapshotCommit(
      findSnapshotById(ctx, entry.data.beforeSnapshotId),
    );
    if (!userEntryId || !assistantEntryId || !beforeCommit) {
      continue;
    }

    turns.push({
      turnId: entry.data.turnId ?? entry.id,
      promptText: entry.data.promptText,
      userEntryId,
      assistantEntryId,
      beforeCommit,
      afterCommit: entry.data.commit,
      createdAt: entry.data.createdAt,
    });
  }

  turns.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { version: 1, turns };
}

async function readTurnSnapshotState(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<TurnSnapshotState> {
  if (state?.turnSnapshots) {
    return state.turnSnapshots;
  }

  const paths = await getWorkspaceStoragePaths(ctx, state);
  const fromFile = await readJsonFile<TurnSnapshotState>(
    paths.turnSnapshotsFile,
  );
  let snapshots = fromFile;
  if (!snapshots) {
    snapshots = rebuildTurnSnapshotsFromLegacyEntries(ctx);
    if (
      snapshots.turns.length > 0 &&
      !(await exists(paths.turnSnapshotsFile))
    ) {
      await writeJsonFile(paths.turnSnapshotsFile, snapshots);
    }
  }
  if (state) {
    state.turnSnapshots = snapshots;
  }

  return snapshots;
}

async function writeTurnSnapshotState(
  ctx: ExtensionContext,
  snapshots: TurnSnapshotState,
  state?: RuntimeState,
): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  await writeJsonFile(paths.turnSnapshotsFile, snapshots);
  if (state) {
    state.turnSnapshots = snapshots;
  }
}

async function clearRedoStack(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const sessionId = ctx.sessionManager.getSessionId();
  await writeRedoState(
    ctx,
    {
      sessionId,
      stack: [],
    },
    state,
  );
}

async function pushRedoTarget(
  ctx: ExtensionContext,
  targetId: string,
  state?: RuntimeState,
): Promise<void> {
  const sessionId = ctx.sessionManager.getSessionId();
  const redoState = (await readRedoState(ctx, state)) ?? {
    sessionId,
    stack: [],
  };
  const next: RedoState = {
    sessionId,
    stack: [
      ...(redoState.sessionId === sessionId ? redoState.stack : []),
      { targetId, createdAt: new Date().toISOString() },
    ],
  };
  await writeRedoState(ctx, next, state);
}

async function popRedoTarget(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<RedoItem | undefined> {
  const sessionId = ctx.sessionManager.getSessionId();
  const redoState = await readRedoState(ctx, state);
  if (
    !redoState ||
    redoState.sessionId !== sessionId ||
    redoState.stack.length === 0
  ) {
    return undefined;
  }

  const stack = [...redoState.stack];
  const item = stack.pop();
  await writeRedoState(ctx, { sessionId, stack }, state);
  return item;
}

async function peekRedoTarget(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<RedoItem | undefined> {
  const sessionId = ctx.sessionManager.getSessionId();
  const redoState = await readRedoState(ctx, state);
  if (
    !redoState ||
    redoState.sessionId !== sessionId ||
    redoState.stack.length === 0
  ) {
    return undefined;
  }
  return redoState.stack[redoState.stack.length - 1];
}

function getEntries(ctx: ExtensionContext): SessionEntry[] {
  return ctx.sessionManager.getEntries();
}

function getTurnSnapshots(
  state: RuntimeState | undefined,
): TurnSnapshotRecord[] {
  return state?.turnSnapshots?.turns ?? [];
}

function isSnapshotEntry(
  entry: SessionEntry | undefined,
): entry is CustomEntry<WorkspaceSnapshot> {
  return entry?.type === "custom" && entry.customType === SNAPSHOT_TYPE;
}

function hasSnapshotData(
  entry: CustomEntry<WorkspaceSnapshot> | undefined,
): entry is CustomEntry<WorkspaceSnapshot> & { data: WorkspaceSnapshot } {
  return !!entry?.data;
}

function isUserMessageEntry(
  entry: SessionEntry | undefined,
): entry is SessionMessageEntry & { message: { role: "user" } } {
  return entry?.type === "message" && entry.message.role === "user";
}

function getSnapshotEntries(
  ctx: ExtensionContext,
): Array<CustomEntry<WorkspaceSnapshot>> {
  return getEntries(ctx).filter(isSnapshotEntry);
}

function extractUserText(entry: SessionEntry | undefined): string | undefined {
  if (!isUserMessageEntry(entry)) {
    return undefined;
  }

  return extractUserPrompt(entry.message);
}

function extractUserPrompt(
  message: SessionMessageEntry["message"],
): string | undefined {
  if (message.role !== "user") {
    return undefined;
  }

  const content = message.content;
  if (typeof content === "string") {
    return content;
  }

  return content
    .filter(
      (
        item: (typeof content)[number],
      ): item is Extract<(typeof content)[number], { type: "text" }> =>
        item.type === "text",
    )
    .map(
      (item: Extract<(typeof content)[number], { type: "text" }>) => item.text,
    )
    .join("");
}

function isAssistantTurnMessage(
  message: unknown,
): message is { role: string; content: unknown[] } {
  return (
    !!message &&
    typeof message === "object" &&
    "role" in message &&
    (message as { role?: unknown }).role === "assistant"
  );
}

function getResolvedSnapshotData(
  snapshot: WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot> | undefined,
): WorkspaceSnapshot | undefined {
  if (!snapshot) {
    return undefined;
  }
  if ("type" in snapshot) {
    return isSnapshotEntry(snapshot) && hasSnapshotData(snapshot)
      ? snapshot.data
      : undefined;
  }
  return snapshot;
}

function findLatestUserMessageOnBranch(
  ctx: ExtensionContext,
): SessionMessageEntry | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (isUserMessageEntry(entry)) {
      return entry;
    }
  }
  return undefined;
}

function findSnapshotById(
  ctx: ExtensionContext,
  snapshotId: string | undefined,
): CustomEntry<WorkspaceSnapshot> | undefined {
  if (!snapshotId) {
    return undefined;
  }

  const entry = ctx.sessionManager.getEntry(snapshotId);
  return isSnapshotEntry(entry) ? entry : undefined;
}

function getSnapshotCommit(
  entry: CustomEntry<WorkspaceSnapshot> | undefined,
): string | undefined {
  return hasSnapshotData(entry) ? entry.data.commit : undefined;
}

function isSlashCommandPrompt(promptText: string | undefined): boolean {
  return (
    typeof promptText === "string" && promptText.trimStart().startsWith("/")
  );
}

// null means an unavailable mapping blocks this branch, not that it has no turns.
function findUndoTargetAfterSnapshot(
  ctx: ExtensionContext,
  state: RuntimeState,
): WorkspaceSnapshot | null | undefined {
  let currentId = ctx.sessionManager.getLeafId();
  while (currentId) {
    const entry = ctx.sessionManager.getEntry(currentId);
    if (!entry) return null;
    if (isUserMessageEntry(entry)) {
      // A user node represents the state before that request, not its result.
      return findBeforeSnapshotForUserEntry(entry.id, state) ? undefined : null;
    }
    if (isAssistantMessageEntry(entry)) {
      const after = findAfterSnapshotForAssistant(entry.id, state);
      if (after) return after;
      if (!canInheritAssistantSnapshot(entry.id, state)) return null;
    }
    currentId = entry.parentId;
  }
  return undefined;
}

function findTurnSnapshotByAssistantEntryId(
  assistantEntryId: string,
  state?: RuntimeState,
): TurnSnapshotRecord | undefined {
  return getTurnSnapshots(state).find(
    (entry) => entry.assistantEntryId === assistantEntryId,
  );
}

function findTurnSnapshotByUserEntryId(
  userEntryId: string,
  state?: RuntimeState,
): TurnSnapshotRecord | undefined {
  return getTurnSnapshots(state).find(
    (entry) => entry.userEntryId === userEntryId,
  );
}

function isAssistantMessageEntry(
  entry: SessionEntry | undefined,
): entry is SessionMessageEntry & { message: { role: "assistant" } } {
  return entry?.type === "message" && entry.message.role === "assistant";
}

function findAfterSnapshotForAssistant(
  assistantEntryId: string,
  state: RuntimeState,
): WorkspaceSnapshot | undefined {
  const turn = findTurnSnapshotByAssistantEntryId(assistantEntryId, state);
  return turn
    ? {
        v: 1,
        kind: "after",
        commit: turn.afterCommit,
        turnId: turn.turnId,
        promptText: turn.promptText,
        userEntryId: turn.userEntryId,
        assistantEntryId: turn.assistantEntryId,
        createdAt: turn.createdAt,
      }
    : undefined;
}

function canInheritAssistantSnapshot(id: string, state: RuntimeState): boolean {
  return state.turnSnapshots?.inheritedAssistantIds?.includes(id) === true;
}

function findBeforeSnapshotForUserEntry(
  userEntryId: string,
  state?: RuntimeState,
): WorkspaceSnapshot | undefined {
  const turn = findTurnSnapshotByUserEntryId(userEntryId, state);
  return turn
    ? {
        v: 1,
        kind: "before",
        commit: turn.beforeCommit,
        turnId: turn.turnId,
        promptText: turn.promptText,
        userEntryId: turn.userEntryId,
        assistantEntryId: turn.assistantEntryId,
        createdAt: turn.createdAt,
      }
    : undefined;
}

function resolveSnapshotForTreeTarget(
  ctx: ExtensionContext,
  targetId: string | null,
  state: RuntimeState,
): WorkspaceSnapshot | undefined {
  let currentId = targetId;
  while (currentId) {
    const entry = ctx.sessionManager.getEntry(currentId);
    if (!entry) return undefined;
    if (isSnapshotEntry(entry)) return entry.data;
    if (isUserMessageEntry(entry)) {
      return findBeforeSnapshotForUserEntry(entry.id, state);
    }
    if (isAssistantMessageEntry(entry)) {
      const after = findAfterSnapshotForAssistant(entry.id, state);
      if (after) return after;
      if (!canInheritAssistantSnapshot(entry.id, state)) return undefined;
    }
    currentId = entry.parentId;
  }
  return undefined;
}

function findBaselineOnCurrentBranch(ctx: ExtensionContext): WorkspaceSnapshot | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (isSnapshotEntry(entry) && hasSnapshotData(entry) && entry.data.kind === "baseline") {
      return entry.data;
    }
  }
  return undefined;
}

async function appendBaselineSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: RuntimeState,
  commit: string,
): Promise<void> {
  await pinSnapshotCommit(pi, ctx, state, commit);
  pi.appendEntry<WorkspaceSnapshot>(SNAPSHOT_TYPE, {
    v: 1,
    kind: "baseline",
    commit,
    createdAt: new Date().toISOString(),
  });
  const snapshotId = ctx.sessionManager.getLeafId();
  await logLine(
    ctx,
    `create baseline snapshot entry=${snapshotId} commit=${commit} leaf=${snapshotId}`,
    state,
  );
}

async function isWorkspaceDirtyAgainstCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<boolean> {
  const startedAt = Date.now();
  await assertWorkspaceHistoryEnabled(
    ctx,
    state,
    "isWorkspaceDirtyAgainstCommit",
  );
  await ensureShadowRepo(pi, ctx, state);

  const headCommit = await getHeadCommit(pi, ctx, state);
  if (headCommit === commit) {
    const changed = await hasWorkspaceChanges(pi, ctx, state);
    await logLine(
      ctx,
      `dirty against commit via status ${elapsedMs(startedAt)}ms commit=${commit} changed=${String(changed)}`,
      state,
    );
    return changed;
  }

  const diffResult = await execGitCommand(
    pi, ctx, await gitArgs(ctx, state, "diff", "--quiet", commit, "--", "."), state,
  );

  if (diffResult.code === 1) {
    return true;
  }

  if (diffResult.code !== 0) {
    throw new Error(
      diffResult.stderr || diffResult.stdout || "git diff failed",
    );
  }

  const untrackedResult = await execGitCommand(
    pi, ctx,
    await gitArgs(ctx, state, "ls-files", "--others", "--exclude-standard", "-z", "--", "."),
    state,
  );

  if (untrackedResult.code !== 0) {
    throw new Error(
      untrackedResult.stderr || untrackedResult.stdout || "git ls-files failed",
    );
  }

  const changed = untrackedResult.stdout.trim().length > 0;
  await logLine(
    ctx,
    `dirty against commit via diff ${elapsedMs(startedAt)}ms commit=${commit} changed=${String(changed)}`,
    state,
  );
  return changed;
}

async function getNavigationAnchorCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  currentLeafId: string | null,
  state: RuntimeState,
): Promise<string | undefined> {
  // After the first undo, a null leaf still has the restored baseline in HEAD.
  const commit = currentLeafId === null
    ? await getHeadCommit(pi, ctx, state)
    : resolveSnapshotForTreeTarget(ctx, currentLeafId, state)?.commit;
  return commit && await isSnapshotCommitAvailable(pi, ctx, commit, state) ? commit : undefined;
}

async function restoreResolvedSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  source: string,
  targetId: string,
  snapshot: WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot>,
  state?: RuntimeState,
): Promise<string> {
  const snapshotData = getResolvedSnapshotData(snapshot);
  if (!snapshotData) {
    throw new Error("snapshot data missing");
  }

  const rollbackCommit = await restoreSnapshotCommitSafely(
    pi,
    ctx,
    snapshotData.commit,
    state,
  );
  // The files are already on disk: a logging failure here (stale ctx after a
  // /reload during the restore) must not read as "restore failed", or the caller
  // returns without the rollback commit and leaves the tree behind the files.
  await logLine(
    ctx,
    `restore source=${source} target=${targetId} kind=${snapshotData.kind} commit=${snapshotData.commit} ok`,
    state,
  ).catch(() => undefined);
  return rollbackCommit;
}

const CLEANUP_INTERVAL_MS = 60_000;
const BASELINE_WARMUP_DELAY_MS = 5_000;

function scheduleCleanup(ctx: ExtensionContext, state?: RuntimeState): void {
  if (!state) {
    return;
  }
  const now = Date.now();
  if (
    state.cleanupPromise ||
    (state.lastCleanupAt && now - state.lastCleanupAt < CLEANUP_INTERVAL_MS)
  ) {
    return;
  }
  state.lastCleanupAt = now;
  state.cleanupPromise = cleanupWorkspaceHistory(ctx, state)
    .catch(() => undefined)
    .finally(() => {
      state.cleanupPromise = undefined;
    });
}

/**
 * Notify through a ctx that may have been invalidated by a session replacement
 * or /reload while a long-running command was awaiting. Every ctx member is a
 * guarded getter, so touching `ctx.ui` on a dead ctx throws.
 */
function notifyIfLive(
  ctx: ExtensionContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  try {
    ctx.ui.notify(message, level);
  } catch {
    // ctx is stale; the TUI it belonged to is already gone.
  }
}

async function ensureNoUnsnapshottedChanges(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  source: string,
  state: RuntimeState,
): Promise<boolean> {
  const currentLeafId = ctx.sessionManager.getLeafId();
  try {
    const commit = await getNavigationAnchorCommit(pi, ctx, currentLeafId, state);
    if (!commit) {
      ctx.ui.notify("The current workspace snapshot is no longer available. Run /checkpoint before navigating.", "error");
      return false;
    }
    const dirty = await isWorkspaceDirtyAgainstCommit(pi, ctx, commit, state);
    if (dirty) {
      await logLine(
        ctx,
        `${source} blocked: unsnapshotted changes currentLeaf=${currentLeafId}`,
        state,
      );
      ctx.ui.notify(
        "The workspace has unsnapshotted changes. Run /checkpoint first, or clean them up before switching.",
        "error",
      );
      return false;
    }
  } catch (error) {
    await logLine(
      ctx,
      `${source} dirty-check failed currentLeaf=${currentLeafId} error=${String(error)}`,
      state,
    ).catch(() => undefined);
    ctx.ui.notify(
      "Workspace dirty check failed. Navigation cancelled.",
      "error",
    );
    return false;
  }

  return true;
}

async function ensureWorkspaceHistoryAvailable(
  ctx: ExtensionContext,
  state: RuntimeState,
  action: string,
): Promise<boolean> {
  const availability = await evaluateWorkspaceHistoryAvailability(ctx, state);
  if (availability.enabled) {
    state.disabledNoticeReason = undefined;
    return true;
  }

  if (state.disabledNoticeReason !== availability.reason) {
    ctx.ui.notify(
      `Workspace history is disabled for this directory: ${availability.reason ?? "unknown reason"}. Open pi inside a project directory or set workspaceHistory.enabled to true.`,
      "warning",
    );
    state.disabledNoticeReason = availability.reason;
  }
  await logLine(
    ctx,
    `${action} blocked: ${availability.reason ?? "disabled"}`,
    state,
  );
  return false;
}

async function assertWorkspaceHistoryEnabled(
  ctx: ExtensionContext,
  state: RuntimeState | undefined,
  action: string,
): Promise<void> {
  const availability = await evaluateWorkspaceHistoryAvailability(ctx, state);
  if (!availability.enabled) {
    throw new Error(
      `${action} is unavailable: ${availability.reason ?? "disabled"}`,
    );
  }
}

export default function workspaceHistoryExtension(pi: ExtensionAPI) {
  const states = new Map<string, RuntimeState>();

  function getState(ctx: ExtensionContext): RuntimeState {
    const sessionId = ctx.sessionManager.getSessionId();
    let state = states.get(sessionId);
    if (!state) {
      state = {};
      states.set(sessionId, state);
    }
    return state;
  }

  function cancelBaselineWarmup(state: RuntimeState): void {
    if (state.baselineWarmupTimer) {
      clearTimeout(state.baselineWarmupTimer);
      state.baselineWarmupTimer = undefined;
    }
    state.baselineWarmupGeneration = (state.baselineWarmupGeneration ?? 0) + 1;
  }

  function scheduleBaselineWarmup(
    ctx: ExtensionContext,
    state: RuntimeState,
  ): void {
    if (
      state.baselineWarmupTimer ||
      state.baselineWarmupPromise ||
      state.warmedBaselineCommit ||
      getSnapshotEntries(ctx).some(
        (entry) => hasSnapshotData(entry) && entry.data.kind === "baseline",
      )
    ) {
      return;
    }

    const generation = (state.baselineWarmupGeneration ?? 0) + 1;
    state.baselineWarmupGeneration = generation;
    state.baselineWarmupTimer = setTimeout(() => {
      state.baselineWarmupTimer = undefined;
      state.baselineWarmupPromise = (async () => {
        const startedAt = Date.now();
        state.baselineWarmupInProgress = true;
        await logLine(
          ctx,
          `warm baseline start generation=${generation}`,
          state,
        );
        try {
          if (
            state.baselineWarmupGeneration !== generation ||
            state.pendingTurnId ||
            state.pendingPromptText ||
            getSnapshotEntries(ctx).some(
              (entry) =>
                hasSnapshotData(entry) && entry.data.kind === "baseline",
            )
          ) {
            return;
          }

          const commit = await createSnapshotCommit(
            pi,
            ctx,
            "baseline warmup",
            state,
          );
          if (
            state.baselineWarmupGeneration !== generation ||
            state.pendingTurnId ||
            state.pendingPromptText ||
            getSnapshotEntries(ctx).some(
              (entry) =>
                hasSnapshotData(entry) && entry.data.kind === "baseline",
            )
          ) {
            return;
          }

          state.warmedBaselineCommit = commit;
          await logLine(ctx, `warm baseline commit=${commit}`, state);
        } catch (error) {
          await logLine(
            ctx,
            `warm baseline failed error=${String(error)}`,
            state,
          ).catch(() => undefined);
        } finally {
          state.baselineWarmupInProgress = false;
          await logLine(
            ctx,
            `warm baseline end generation=${generation} ${elapsedMs(startedAt)}ms`,
            state,
          ).catch(() => undefined);
          if (state.baselineWarmupPromise) {
            state.baselineWarmupPromise = undefined;
          }
        }
      })();
    }, BASELINE_WARMUP_DELAY_MS);
  }

  async function ensureBeforeSnapshotForTurn(
    ctx: ExtensionContext,
    state: RuntimeState,
    promptText?: string,
  ): Promise<void> {
    if (isSlashCommandPrompt(promptText)) {
      return;
    }

    if (state.pendingTurnId || state.pendingBeforeCommit) {
      return;
    }

    if (
      state.beforeSnapshotPromise &&
      state.pendingBeforeSnapshotPrompt === promptText
    ) {
      await state.beforeSnapshotPromise;
      return;
    }

    const beforeSnapshotPromise = (async () => {
      const startedAt = Date.now();
      cancelBaselineWarmup(state);
      await clearRedoStack(ctx, state);

      const turnId = randomUUID();
      const baseline = findBaselineOnCurrentBranch(ctx);
      const needsBaseline = !baseline || !(await isSnapshotCommitAvailable(pi, ctx, baseline.commit, state));
      let commit: string;

      if (needsBaseline) {
        await logLine(
          ctx,
          `before snapshot start turn=${turnId} first=true prompt=${String(promptText ?? "")}`,
          state,
        );
        if (!state.warmedBaselineCommit && !state.initializationNoticeShown) {
          ctx.ui.notify(
            "Initializing workspace history for this project. The first prompt may take a moment.",
            "info",
          );
          state.initializationNoticeShown = true;
        }
        if (state.baselineWarmupPromise) {
          ctx.ui.notify(
            "Workspace history is finishing its initial snapshot. Your prompt will continue shortly.",
            "info",
          );
          await state.baselineWarmupPromise;
        }
        const warmedCommit = state.warmedBaselineCommit;
        if (
          warmedCommit &&
          await isSnapshotCommitAvailable(pi, ctx, warmedCommit, state) &&
          !(await isWorkspaceDirtyAgainstCommit(pi, ctx, warmedCommit, state))
        ) {
          commit = warmedCommit;
        } else {
          if (warmedCommit) {
            await logLine(
              ctx,
              `discard warm baseline commit=${warmedCommit} reason=missing-or-workspace-changed`,
              state,
            );
          }
          commit = await createSnapshotCommit(
            pi,
            ctx,
            `before ${turnId}`,
            state,
          );
        }
        state.initialSnapshotCommit = commit;
        state.warmedBaselineCommit = undefined;
        state.baselineWarmupGeneration = undefined;
        await appendBaselineSnapshot(pi, ctx, state, commit);
      } else {
        await logLine(
          ctx,
          `before snapshot start turn=${turnId} first=false prompt=${String(promptText ?? "")}`,
          state,
        );
        const previousAfter = findUndoTargetAfterSnapshot(ctx, state);
        if (previousAfter && await isSnapshotCommitAvailable(pi, ctx, previousAfter.commit, state)) {
          const changedSincePreviousAfter = await isWorkspaceDirtyAgainstCommit(
            pi,
            ctx,
            previousAfter.commit,
            state,
          );
          if (changedSincePreviousAfter) {
            commit = await createSnapshotCommit(
              pi,
              ctx,
              `before ${turnId}`,
              state,
              true,
            );
          } else {
            commit = previousAfter.commit;
            await logLine(
              ctx,
              `reuse previous after commit for before snapshot turn=${turnId} commit=${commit}`,
              state,
            );
          }
        } else {
          commit = await createSnapshotCommit(
            pi,
            ctx,
            `before ${turnId}`,
            state,
          );
        }
      }

      state.pendingTurnId = turnId;
      state.pendingBeforeCommit = commit;

      await logLine(
        ctx,
        `create before snapshot turn=${turnId} commit=${commit} leaf=${ctx.sessionManager.getLeafId()} ${elapsedMs(startedAt)}ms`,
        state,
      );
    })();

    state.beforeSnapshotPromise = beforeSnapshotPromise;
    state.pendingBeforeSnapshotPrompt = promptText;

    try {
      await beforeSnapshotPromise;
    } finally {
      if (state.beforeSnapshotPromise === beforeSnapshotPromise) {
        state.beforeSnapshotPromise = undefined;
        state.pendingBeforeSnapshotPrompt = undefined;
      }
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    const startedAt = Date.now();
    const state = getState(ctx);
    await logLine(
      ctx,
      `session_start begin session=${ctx.sessionManager.getSessionId()}`,
      state,
    ).catch(() => undefined);
    state.pendingTurnId = undefined;
    state.pendingBeforeCommit = undefined;
    state.pendingUserEntryId = undefined;
    state.pendingPromptText = undefined;
    state.pendingBeforeSnapshotPrompt = undefined;
    state.customRun = false;
    state.initialSnapshotCommit = undefined;
    state.warmedBaselineCommit = undefined;
    state.baselineWarmupTimer = undefined;
    state.baselineWarmupPromise = undefined;
    state.baselineWarmupGeneration = undefined;
    state.baselineWarmupInProgress = false;
    if (state.activeSessionHeartbeat) {
      clearInterval(state.activeSessionHeartbeat);
      state.activeSessionHeartbeat = undefined;
    }
    state.snapshotWritePromise = undefined;
    state.beforeSnapshotPromise = undefined;
    state.reusableRepoUpdatePromise = undefined;
    state.disabledNoticeReason = undefined;
    state.initializationNoticeShown = false;

    if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "session_start"))) {
      await clearSessionActive(ctx, state);
      return;
    }

    await markSessionActive(ctx, state);
    await getWorkspaceHistorySettings(ctx, state);
    await getWorkspaceStoragePaths(ctx, state);
    await touchWorkspaceAndSessionMeta(ctx, state);
    await readTurnSnapshotState(ctx, state);
    scheduleCleanup(ctx, state);
    scheduleBaselineWarmup(ctx, state);
    await logLine(
      ctx,
      `session_start done ${elapsedMs(startedAt)}ms session=${ctx.sessionManager.getSessionId()}`,
      state,
    );
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const state = getState(ctx);
    await state.reusableRepoUpdatePromise?.catch(() => undefined);
    await clearSessionActive(ctx, state);
  });

  pi.on("input", async (event, ctx) => {
    const state = getState(ctx);
    // Queued input does not belong to the currently executing assistant turn.
    // Capture it when Pi actually delivers its user message, not at enqueue time.
    if (
      event.source === "extension" ||
      isSlashCommandPrompt(event.text) ||
      !ctx.isIdle()
    ) {
      return { action: "continue" };
    }
    if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "input"))) {
      return { action: "continue" };
    }
    state.pendingPromptText = event.text;
    void ensureBeforeSnapshotForTurn(ctx, state, event.text).catch((error) => {
      void logLine(
        ctx,
        `input before snapshot failed error=${String(error)}`,
        state,
      );
    });
    await logLine(ctx, "input before snapshot scheduled", state);
    return { action: "continue" };
  });

  pi.on("message_start", async (event, ctx) => {
    if (event.message.role !== "user" && event.message.role !== "assistant") {
      return;
    }
    const state = getState(ctx);
    if (event.message.role === "assistant" && state.customRun) {
      return;
    }
    if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "message_start"))) {
      return;
    }
    if (event.message.role === "user") {
      state.customRun = false;
      state.pendingPromptText = extractUserPrompt(event.message);
      await ensureBeforeSnapshotForTurn(ctx, state, state.pendingPromptText);
      return;
    }

    // User messages are persisted after their message_end hooks. By the first
    // assistant token their real entry ID is available, including queued input.
    const userEntry = findLatestUserMessageOnBranch(ctx);
    if (!userEntry) {
      return;
    }
    state.pendingPromptText = extractUserText(userEntry);
    await ensureBeforeSnapshotForTurn(ctx, state, state.pendingPromptText);
    state.pendingUserEntryId = userEntry.id;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const startedAt = Date.now();
    const state = getState(ctx);
    state.customRun = false;
    if (!("prompt" in event)) {
      // Custom-message runs have no user entry to anchor undo/redo snapshots to.
      // Their edits remain protected by the dirty guard until the next checkpoint.
      state.customRun = true;
      state.pendingTurnId = undefined;
      state.pendingBeforeCommit = undefined;
      state.pendingUserEntryId = undefined;
      state.pendingPromptText = undefined;
      return;
    }
    await logLine(ctx, "before_agent_start begin", state).catch(
      () => undefined,
    );
    if (
      !(await ensureWorkspaceHistoryAvailable(ctx, state, "before_agent_start"))
    ) {
      return;
    }
    state.pendingPromptText = event.prompt;
    await ensureBeforeSnapshotForTurn(ctx, state, event.prompt);
    await logLine(
      ctx,
      `before_agent_start done ${elapsedMs(startedAt)}ms`,
      state,
    );
  });

  pi.on("turn_start", async (_event, ctx) => {
    const startedAt = Date.now();
    const state = getState(ctx);
    await logLine(ctx, "turn_start begin", state).catch(() => undefined);
    if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "turn_start"))) {
      return;
    }
    if (state.customRun || isSlashCommandPrompt(state.pendingPromptText)) {
      return;
    }
    await ensureBeforeSnapshotForTurn(ctx, state, state.pendingPromptText);
    await logLine(ctx, `turn_start done ${elapsedMs(startedAt)}ms`, state);
  });

  pi.on("turn_end", async (event, ctx) => {
    const state = getState(ctx);
    try {
      if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "turn_end"))) {
        state.pendingTurnId = undefined;
        state.pendingBeforeCommit = undefined;
        state.pendingUserEntryId = undefined;
        state.pendingPromptText = undefined;
        return;
      }
      if (state.customRun) {
        const id = event.messageEntryId ?? ctx.sessionManager.getLeafId();
        const assistant = id ? ctx.sessionManager.getEntry(id) : undefined;
        if (!isAssistantTurnMessage(event.message) || !isAssistantMessageEntry(assistant)) return;

        // A custom_message entry alone does not prove which run owns an assistant.
        // Record inheritance only when the actual custom run left the files unchanged.
        const anchor = resolveSnapshotForTreeTarget(ctx, assistant.parentId, state);
        if (!anchor || !(await isSnapshotCommitAvailable(pi, ctx, anchor.commit, state)) ||
            await isWorkspaceDirtyAgainstCommit(pi, ctx, anchor.commit, state)) return;

        const snapshots = await readTurnSnapshotState(ctx, state);
        if (!canInheritAssistantSnapshot(assistant.id, state)) {
          await writeTurnSnapshotState(ctx, {
            ...snapshots,
            inheritedAssistantIds: [...(snapshots.inheritedAssistantIds ?? []), assistant.id],
          }, state);
        }
        return;
      }
      if (
        !state.pendingTurnId ||
        !state.pendingBeforeCommit ||
        !state.pendingUserEntryId
      ) {
        return;
      }

      if (!isAssistantTurnMessage(event.message)) {
        await logLine(
          ctx,
          `skip after snapshot: turn_end message role=${String((event.message as { role?: unknown })?.role ?? "unknown")}`,
          state,
        );
        return;
      }

      const assistantEntryId = event.messageEntryId ?? ctx.sessionManager.getLeafId();
      const assistantEntry = assistantEntryId
        ? ctx.sessionManager.getEntry(assistantEntryId)
        : undefined;
      if (!isAssistantMessageEntry(assistantEntry)) {
        await logLine(
          ctx,
          `skip after snapshot: leaf is not assistant message turn=${state.pendingTurnId}`,
          state,
        );
        return;
      }

      const userEntry = findLatestUserMessageOnBranch(ctx);
      if (!userEntry || userEntry.id !== state.pendingUserEntryId) {
        await logLine(
          ctx,
          `skip after snapshot: user entry does not own turn=${state.pendingTurnId}`,
          state,
        );
        return;
      }

      let commit = state.pendingBeforeCommit;
      const needsAfterSnapshot =
        !commit ||
        (await isWorkspaceDirtyAgainstCommit(pi, ctx, commit, state));
      if (needsAfterSnapshot) {
        commit = await createSnapshotCommit(
          pi,
          ctx,
          `after ${state.pendingTurnId}`,
          state,
          true,
        );
      } else {
        await logLine(
          ctx,
          `reuse before commit for after snapshot turn=${state.pendingTurnId} commit=${commit}`,
          state,
        );
      }

      await pinSnapshotCommit(pi, ctx, state, state.pendingBeforeCommit);
      if (commit !== state.pendingBeforeCommit) {
        await pinSnapshotCommit(pi, ctx, state, commit);
      }
      const snapshots = await readTurnSnapshotState(ctx, state);
      const createdAt = new Date().toISOString();
      snapshots.turns = snapshots.turns.filter(
        (entry) => entry.turnId !== state.pendingTurnId,
      );
      snapshots.turns.push({
        turnId: state.pendingTurnId,
        promptText: state.pendingPromptText,
        userEntryId: userEntry.id,
        assistantEntryId: assistantEntry.id,
        beforeCommit: state.pendingBeforeCommit,
        afterCommit: commit,
        createdAt,
      });
      await writeTurnSnapshotState(ctx, snapshots, state);

      await logLine(
        ctx,
        `create after snapshot turn=${state.pendingTurnId} userEntry=${userEntry.id} assistantEntry=${assistantEntry.id} beforeCommit=${state.pendingBeforeCommit} afterCommit=${commit}`,
        state,
      );

      state.pendingTurnId = undefined;
      state.pendingBeforeCommit = undefined;
      state.pendingUserEntryId = undefined;
      state.pendingPromptText = undefined;
    } catch (error) {
      await logLine(ctx, `after snapshot failed error=${String(error)}`, state);
      throw error;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    const state = getState(ctx);
    state.customRun = false;
    if (
      !state.pendingTurnId &&
      !state.pendingBeforeCommit &&
      !state.pendingPromptText
    ) {
      return;
    }

    await logLine(
      ctx,
      `clear pending turn without after snapshot turn=${state.pendingTurnId} beforeCommit=${state.pendingBeforeCommit}`,
      state,
    );
    state.pendingTurnId = undefined;
    state.pendingBeforeCommit = undefined;
    state.pendingUserEntryId = undefined;
    state.pendingPromptText = undefined;
  });

  pi.registerCommand("undo", {
    description: "Undo last agent turn and restore workspace",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();
      const state = getState(ctx);
      if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "undo"))) {
        return;
      }
      const currentLeafId = ctx.sessionManager.getLeafId();
      const after = findUndoTargetAfterSnapshot(ctx, state);
      if (!after?.userEntryId) {
        await logLine(ctx, "undo no-op: no after snapshot", state);
        if (after === null) {
          ctx.ui.notify("The current turn's workspace snapshot mapping is unavailable. Undo cancelled.", "error");
        } else {
          ctx.ui.notify("Nothing to undo.", "info");
        }
        return;
      }

      await logLine(
        ctx,
        `undo start currentLeaf=${ctx.sessionManager.getLeafId()} userEntry=${after.userEntryId} beforeCommit=${findBeforeSnapshotForUserEntry(after.userEntryId, state)?.commit}`,
        state,
      );

      const snapshotData = resolveSnapshotForTreeTarget(ctx, after.userEntryId, state);
      if (!snapshotData) {
        ctx.ui.notify("The target workspace snapshot mapping is unavailable. Undo cancelled.", "error");
        return;
      }
      if (!(await doRewind(pi, ctx, state, after.userEntryId, snapshotData, "undo"))) {
        return;
      }
      if (currentLeafId) {
        await pushRedoTarget(ctx, currentLeafId, state);
      }
      const userText = extractUserText(ctx.sessionManager.getEntry(after.userEntryId));
      if (userText) ctx.ui.setEditorText(userText);
      notifyIfLive(ctx, "Undo complete. Workspace restored to before that turn.", "info");
    },
  });

  pi.registerCommand("redo", {
    description: "Redo previously undone agent turn and restore workspace",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();
      const state = getState(ctx);
      if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "redo"))) {
        return;
      }
      const redo = await peekRedoTarget(ctx, state);
      if (!redo) {
        await logLine(ctx, "redo no-op: empty stack", state);
        ctx.ui.notify("Nothing to redo.", "info");
        return;
      }

      await logLine(
        ctx,
        `redo start currentLeaf=${ctx.sessionManager.getLeafId()} target=${redo.targetId}`,
        state,
      );

      const snapshotData = resolveSnapshotForTreeTarget(ctx, redo.targetId, state);
      if (!snapshotData) {
        ctx.ui.notify("The target workspace snapshot mapping is unavailable. Redo cancelled.", "error");
        return;
      }
      if (!(await doRewind(pi, ctx, state, redo.targetId, snapshotData, "redo"))) {
        return;
      }
      await popRedoTarget(ctx, state);
      notifyIfLive(ctx, "Redo complete. Workspace restored.", "info");
    },
  });

  pi.registerCommand("checkpoint", {
    description:
      "Save current workspace state as a manual time-machine checkpoint",
    handler: async (args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();

      const state = getState(ctx);
      if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "checkpoint"))) {
        return;
      }
      await ensureShadowRepo(pi, ctx, state);
      const label = args.trim() || "manual checkpoint";
      const commit = await createSnapshotCommit(pi, ctx, label, state);

      await pinSnapshotCommit(pi, ctx, state, commit);
      pi.appendEntry<WorkspaceSnapshot>(SNAPSHOT_TYPE, {
        v: 1,
        kind: "manual",
        commit,
        label,
        createdAt: new Date().toISOString(),
      });

      await clearRedoStack(ctx, state);
      await logLine(
        ctx,
        `create manual snapshot entry=${ctx.sessionManager.getLeafId()} label=${label} commit=${commit}`,
        state,
      );
      ctx.ui.notify(`Checkpoint saved: ${label}`, "info");
    },
  });
  pi.registerCommand("rewind", {
    description: "Browse history like /tree, then restore files",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const state = getState(ctx);
      if (!(await ensureWorkspaceHistoryAvailable(ctx, state, "rewind"))) {
        return;
      }

      // Direct entry-id: skip picker
      const directId = args?.trim();
      if (directId) {
        await ctx.waitForIdle();
        const targetId = directId;
        const snapshotData = resolveSnapshotForTreeTarget(ctx, targetId, state);
        if (!snapshotData) {
          ctx.ui.notify("The target workspace snapshot mapping is unavailable.", "error");
          return;
        }
        await doRewind(pi, ctx, state, targetId, snapshotData);
        return;
      }

      const tree = ctx.sessionManager.getTree();
      const leafId = ctx.sessionManager.getLeafId();
      if (tree.length === 0) {
        ctx.ui.notify("No entries in session.", "info");
        return;
      }

      const pickerResult = await ctx.ui.custom<{ targetId: string } | undefined>(
        (tui, _theme, _keybindings, done) => {
          const terminalHeight =
            (tui as { terminal?: { rows?: number } }).terminal?.rows ??
            process.stdout.rows ??
            40;
          const selector = new TreeSelectorComponent(
            tree,
            leafId,
            terminalHeight,
            (targetId) => done({ targetId }),
            () => done(undefined),
            (entryId, label) => {
              pi.setLabel(entryId, label);
              tui.requestRender();
            },
          );

          selector.onCopy = async (text) => {
            if (!text) {
              ctx.ui.notify("Selected entry has no text to copy.", "error");
              return;
            }

            try {
              await copyToClipboard(text);
              ctx.ui.notify("Copied selected entry.", "info");
            } catch (error) {
              ctx.ui.notify(
                error instanceof Error ? error.message : String(error),
                "error",
              );
            }
          };

          return selector;
        },
      );
      if (!pickerResult) return;
      const targetId = pickerResult.targetId;
      if (!targetId) return;

      await ctx.waitForIdle();

      const snapshotData = resolveSnapshotForTreeTarget(ctx, targetId, state);
      if (!snapshotData) {
        ctx.ui.notify("The target workspace snapshot mapping is unavailable.", "error");
        return;
      }

      await doRewind(pi, ctx, state, targetId, snapshotData);
    },
  });

  // Helper: common rewind logic (restore + navigate)
  async function doRewind(
    pi: ExtensionAPI,
    ctx: ExtensionCommandContext,
    state: RuntimeState,
    targetId: string,
    snapshotData: WorkspaceSnapshot,
    operation: "undo" | "redo" | "rewind" = "rewind",
  ): Promise<boolean> {
    const label = operation[0]!.toUpperCase() + operation.slice(1);
    try {
      if (!(await isSnapshotCommitAvailable(pi, ctx, snapshotData.commit, state))) {
        ctx.ui.notify("The target snapshot is no longer available in this session's workspace history.", "error");
        return false;
      }
    } catch (error) {
      await logLine(ctx, `${operation} snapshot verification failed target=${targetId} error=${String(error)}`, state)
        .catch(() => undefined);
      ctx.ui.notify("Unable to verify the target workspace snapshot. Navigation cancelled.", "error");
      return false;
    }
    if (!(await ensureNoUnsnapshottedChanges(pi, ctx, operation, state))) return false;

    const originalMatcher = await getSnapshotIgnoreMatcher(ctx, state);
    const currentLeafId = ctx.sessionManager.getLeafId();

    // Restore workspace files
    let rollbackCommit: string;
    try {
      rollbackCommit = await restoreResolvedSnapshot(
        pi,
        ctx,
        operation,
        targetId,
        snapshotData,
        state,
      );
    } catch (error) {
      notifyIfLive(ctx, `Workspace restore failed: ${String(error)}`, "error");
      return false;
    }

    // Navigate. Files are already restored, so a failure here would leave the
    // workspace and the session tree out of sync: roll the files back instead.
    await logLine(ctx, `rewind navigate start target=${targetId}`, state).catch(
      () => undefined,
    );
    try {
      const result = await ctx.navigateTree(targetId, { summarize: false });
      if (result.cancelled) {
        await undoRestoredFiles(pi, ctx, state, rollbackCommit, "cancelled", originalMatcher);
        return false;
      }
    } catch (error) {
      // navigateTree throws on both sides of its commit. The leaf move
      // (sessionManager.branch) lands before buildSessionContext / the
      // session_tree emit / the UI refresh, any of which can still throw
      // (e.g. a /reload swapping the runtime mid-await). A post-commit throw
      // must NOT roll the files back — that would leave files on the old
      // snapshot while the tree points at the target (reverse desync). The
      // leaf pointer is the only observable commit signal: roll back only when
      // it is unchanged, i.e. the failure was pre-commit.
      let committed = false;
      try {
        committed = ctx.sessionManager.getLeafId() !== currentLeafId;
      } catch {
        // ctx is stale; getLeafId throws. A stale ctx also fails the rollback's
        // pi.exec, so falling through to undoRestoredFiles is harmless.
      }
      if (committed) {
        await logLine(
          ctx,
          `rewind navigate committed-then-threw target=${targetId} error=${String(error)}`,
          state,
        ).catch(() => undefined);
        notifyIfLive(
          ctx,
          `${label} navigated, but a post-navigation step failed. Workspace is on the target.`,
          "warning",
        );
        return true;
      }
      await undoRestoredFiles(
        pi,
        ctx,
        state,
        rollbackCommit,
        `failed error=${String(error)}`,
        originalMatcher,
      );
      return false;
    }

    await logLine(ctx, `rewind navigate ok target=${targetId}`, state).catch(
      () => undefined,
    );
    if (operation === "rewind") notifyIfLive(ctx, "Rewind complete. Workspace restored.", "info");
    return true;
  }

  /**
   * Put the files back after the restore succeeded but navigation did not.
   * Both the git calls and the notification need a live ctx, so a ctx that died
   * mid-rewind (a /reload during the restore) leaves the files on the target
   * snapshot: say so loudly rather than failing silently.
   */
  async function undoRestoredFiles(
    pi: ExtensionAPI,
    ctx: ExtensionCommandContext,
    state: RuntimeState,
    rollbackCommit: string,
    reason: string,
    originalMatcher: Ignore,
  ): Promise<void> {
    await logLine(ctx, `rewind navigate ${reason}`, state).catch(
      () => undefined,
    );
    try {
      await runSerializedSnapshotWrite(state, () =>
        restoreSnapshotCommit(pi, ctx, rollbackCommit, state, undefined, originalMatcher),
      );
      await logLine(
        ctx,
        `rewind rolled back files to ${rollbackCommit}`,
        state,
      ).catch(() => undefined);
      notifyIfLive(ctx, "Navigation cancelled. Workspace unchanged.", "info");
    } catch (error) {
      await logLine(
        ctx,
        `rewind rollback failed commit=${rollbackCommit} error=${String(error)}`,
        state,
      ).catch(() => undefined);
      notifyIfLive(
        ctx,
        `Navigation incomplete: files are on the target but the session did not move. Your previous files are in shadow commit ${rollbackCommit}. ${String(error)}`,
        "error",
      );
    }
  }
}
