import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import {
  SOLVER_HTTP_API_VERSION,
  SOLVER_HTTP_CONTRACT_VERSION,
  SOLVER_SCHEDULE_MODEL,
  type CapabilitiesResponse,
  type ContractBaseBlueprint,
  type ContractRotationPreset,
  type ContractRotationTopologySpec,
  type ManualEvaluateRequest,
  type ManualEvaluateResponse,
  type MoodSimulateRequest,
  type ScheduleExportRequest,
  type ScheduleExportResponse,
  type ScheduleImportRequest,
  type ScheduleImportResponse,
  type SolveRequest,
  type SolveResponse,
} from "@riic/contracts/solver-http";
import type { MoodSimulateV2Response } from "@riic/arknights-domain/mood-v2-contract";
import type {
  AdminReproductionData,
  AdminReproductionUnavailableReason,
  BaseBlueprint,
  CliCandidate,
  DebugBundle,
  FeedbackData,
  FeedbackRequest,
  HealthApiResponse,
  OperBoxEntry,
  PlanApiResponse,
  RotationTiming,
  SolverHttpHealth,
  SolverObservation,
} from "@riic/arknights-domain/types";
import { legacyAdminFeedbackStatus, toAdminReproductionData } from "./admin-record-dto";
import { isSklandConfigured, sklandDisabledReason } from "./skland/session";
import { PublicApiError } from "./api-contract";
import { diagnosticText } from "./diagnostic-text.ts";
import { feedbackDirectoryGroup, toStoredFeedbackIssue } from "./feedback-record";
import { decodeRotationKey, encodeRotationKey, isSubmittableRotationTiming } from "@riic/arknights-domain/rotation-settings";
import {
  isLegacySklandRunDirectoryName,
  isPrivateStorageChild,
  isSafePrivateStorageRoot,
} from "./private-storage";
import {
  isHttpSolverBackendConfigured,
  resolveInfraCoreRoot,
  resolveSolverBackendUrl,
} from "./runtime-data";
import {
  deleteExpiredBusinessRecords,
  findPlanRunRecord,
  inspectPlanTaskAttemptForStagedCleanup,
  queryBusinessRecords,
  recordFeedbackIfEnabled,
  updatePlanRunArtifactBestEffort,
  updateFeedbackRecord,
  type PrivateArtifactDescriptor,
} from "./business-records";
import { BUSINESS_DATA_TTL_MS, isBusinessDatabaseReadEnabled, isBusinessFileFallbackEnabled } from "./business-config";
import { solverTimeoutMs } from "./solver-timeout";
import { normalizeSolverOperbox, projectSolverOperboxEntry } from "./plan-solver-input";
import { legacyPlanReproductionContext } from "./business-backfill";
import { validateAndProjectMoodSimulateToV2 } from "./mood-v2-adapter.ts";
import {
  assertCompleteSolverOutput,
  assertValidManualEvaluateResponse,
  assertValidScheduleExportResponse,
  assertValidScheduleImportResponse,
  normalizeSha256,
  solverObservationFromPlanRecord,
} from "./solver-output-contract.ts";
import { HTTP_CACHE_PLAN_SCHEMA_VERSION, HTTP_CACHE_PROTOCOL_VERSION } from "./plan-cache.ts";
import {
  createSolverHttpClient,
  parseClientJobKey,
  prepareDormSlotLocksForSolver,
  SOLVER_FEATURE_MOOD_V2,
  SolverHttpError,
  type SolverResponseIdentity,
} from "./solver-http-client.ts";

type JsonRecord = Record<string, unknown>;

export type PlanCacheSolverIdentity = SolverObservation & {
  data_fingerprint?: string | null;
};

type PlanRequestBody = {
  layout: BaseBlueprint;
  operbox: OperBoxEntry[];
  sourceName?: string | null;
  /** named profile，或 v7/v8 的 { topology, shift_hours } 自定义/自动时长。 */
  rotation: RotationTiming;
  fiammettaEnable?: boolean;
  /** 受控组合主动补挂件；缺省 false。 */
  supportCombinationsEnable?: boolean;
  dataOwnerTag?: string | null;
};

const repoRoot = path.resolve(/* turbopackIgnore: true */ process.cwd());
const bundledFixtureRoot = path.join(repoRoot, "fixtures");
const coreRoot = resolveInfraCoreRoot(repoRoot);
const storageRoot = path.resolve(/* turbopackIgnore: true */ process.env.BETA_STORAGE_DIR || path.join(repoRoot, "server", "storage"));
const feedbackRoot = path.resolve(/* turbopackIgnore: true */ process.env.BETA_FEEDBACK_DIR || path.join(storageRoot, "feedback"));
const cliRunRoot = path.resolve(/* turbopackIgnore: true */ process.env.BETA_CLI_RUN_DIR || path.join(storageRoot, "cli-runs"));
const cliReleaseRoot = path.resolve(/* turbopackIgnore: true */ process.env.BETA_CLI_RELEASE_DIR || path.join(storageRoot, "cli-releases"));
const activeCliPath = path.join(storageRoot, "active-cli.json");
const timeoutMs = solverTimeoutMs();
export const PRIVATE_RECORD_TTL_MS = BUSINESS_DATA_TTL_MS;
const PRIVATE_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
const PLAN_CACHE_HTTP_SYNC_IDENTITY_TTL_MS = 5_000;
const PLAN_CACHE_SOLVER_IDENTITY_RETRY_MS = 5_000;
const PLAN_ARTIFACT_FINALIZER_CONCURRENCY = 2;
const PLAN_ARTIFACT_FINALIZER_RETRY_MS = [1_000, 5_000, 30_000] as const;
const PLAN_ARTIFACT_FINALIZER_SLOW_RETRY_MS = 5 * 60_000;
const PLAN_ARTIFACT_MISSING_RUN_GRACE_MS = 10 * 60_000;
const legacySklandPurgeMarker = path.join(storageRoot, ".skland-legacy-purge-v1.json");
let cachedPlanCacheSolverIdentity: { scopeKey: string; value: PlanCacheSolverIdentity | null; expiresAt: number } | null = null;
let planCacheSolverIdentityTask: { scopeKey: string; promise: Promise<PlanCacheSolverIdentity | null> } | null = null;
let cachedSolverFeatures: { scopeKey: string; features: ReadonlySet<string>; expiresAt: number } | null = null;
let solverFeaturesTask: { scopeKey: string; promise: Promise<ReadonlySet<string>> } | null = null;

function rememberSolverFeatures(scopeKey: string, features: readonly string[] | undefined): ReadonlySet<string> {
  const normalized = new Set(Array.isArray(features) ? features.filter((item): item is string => typeof item === "string") : []);
  cachedSolverFeatures = {
    scopeKey,
    features: normalized,
    expiresAt: Date.now() + PLAN_CACHE_HTTP_SYNC_IDENTITY_TTL_MS,
  };
  return normalized;
}

async function resolveSolverCapabilitiesFeatures(
  httpClient: ReturnType<typeof createSolverHttpClient>,
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> {
  const scopeKey = identityScopeKey();
  if (cachedSolverFeatures && cachedSolverFeatures.scopeKey === scopeKey && cachedSolverFeatures.expiresAt > Date.now()) {
    return cachedSolverFeatures.features;
  }
  if (solverFeaturesTask?.scopeKey === scopeKey && !signal) {
    return solverFeaturesTask.promise;
  }
  const task = (async () => {
    try {
      const capabilities = await httpClient.capabilities({ timeoutMs: 5_000, signal });
      return rememberSolverFeatures(scopeKey, capabilities.features);
    } catch (error) {
      if (signal?.aborted || (error instanceof SolverHttpError && error.code === "ABORTED")) {
        throw error;
      }
      return new Set<string>();
    }
  })();
  if (!signal) {
    solverFeaturesTask = { scopeKey, promise: task };
  }
  try {
    return await task;
  } finally {
    if (solverFeaturesTask?.promise === task) solverFeaturesTask = null;
  }
}

type PlanArtifactFinalizerState = {
  queue: Array<{
    envelopePath: string;
    attempt: number;
    dependencies: PlanArtifactFinalizerDependencies;
  }>;
  queued: Set<string>;
  retryTimers: Map<string, ReturnType<typeof setTimeout>>;
  running: number;
  idleWaiters: Set<() => void>;
};

const artifactFinalizerState: PlanArtifactFinalizerState = {
  queue: [],
  queued: new Set(),
  retryTimers: new Map(),
  running: 0,
  idleWaiters: new Set(),
};

type PlanArtifactFinalizerDependencies = {
  updateArtifact: typeof updatePlanRunArtifactBestEffort;
  retryMs: readonly number[];
  slowRetryMs: number;
  missingRunGraceMs: number;
  retentionMs: number;
  now: () => number;
};

const defaultPlanArtifactFinalizerDependencies: PlanArtifactFinalizerDependencies = {
  updateArtifact: updatePlanRunArtifactBestEffort,
  retryMs: PLAN_ARTIFACT_FINALIZER_RETRY_MS,
  slowRetryMs: PLAN_ARTIFACT_FINALIZER_SLOW_RETRY_MS,
  missingRunGraceMs: PLAN_ARTIFACT_MISSING_RUN_GRACE_MS,
  retentionMs: PRIVATE_RECORD_TTL_MS,
  now: Date.now,
};

class PlanArtifactPersistenceError extends Error {
  readonly reason: "missing" | "unavailable";

  constructor(reason: "missing" | "unavailable") {
    super(reason === "missing"
      ? "Plan run record does not exist yet."
      : "Plan run artifact status could not be persisted.");
    this.reason = reason;
  }
}

function readActiveCliPath() {
  try {
    const value = JSON.parse(readFileSync(activeCliPath, "utf-8")) as { path?: unknown };
    return typeof value.path === "string" ? value.path : undefined;
  } catch {
    return undefined;
  }
}

function fileMagic(filePath: string) {
  try {
    return readFileSync(filePath).subarray(0, 4);
  } catch {
    return Buffer.alloc(0);
  }
}

function describeCliCandidate(candidate: string): CliCandidate {
  const exists = existsSync(candidate);
  if (!exists) {
    return {
      path: candidate,
      exists,
      compatible: false,
      reason: "文件不存在",
    };
  }

  let isRegularFile = false;
  try {
    isRegularFile = statSync(candidate).isFile();
  } catch {
    isRegularFile = false;
  }
  if (!isRegularFile) {
    return {
      path: candidate,
      exists,
      compatible: false,
      reason: "路径不是可执行文件",
    };
  }

  const magic = fileMagic(candidate);
  const isWindowsExe = magic[0] === 0x4d && magic[1] === 0x5a;
  const isElf = magic[0] === 0x7f && magic[1] === 0x45 && magic[2] === 0x4c && magic[3] === 0x46;

  if (process.platform === "win32" && isElf) {
    return {
      path: candidate,
      exists,
      compatible: false,
      reason: "Linux ELF 二进制不能在 Windows 直接运行；请设置 INFRA_CLI_PATH 指向 Windows 版 infra-cli.exe。",
    };
  }

  if (process.platform !== "win32" && isWindowsExe) {
    return {
      path: candidate,
      exists,
      compatible: false,
      reason: "Windows PE 二进制不能在当前平台直接运行。",
    };
  }

  return {
    path: candidate,
    exists,
    compatible: true,
    reason: null,
  };
}

function resolveSampleOperboxPath() {
  const candidates = [
    path.join(bundledFixtureRoot, "operbox_full_e2.json"),
    path.join(bundledFixtureRoot, "243", "operbox_full_e2.json"),
    path.join(coreRoot, "data", "fixtures", "243", "operbox_full_e2.json"),
  ].map((candidate) => path.resolve(/* turbopackIgnore: true */ candidate));

  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`没有找到样例 operbox，已检查：${candidates.join(", ")}`);
  }
  return found;
}

function isObject(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertPlanBody(body: unknown): asserts body is PlanRequestBody {
  if (!isObject(body) || !isObject(body.layout)) {
    throw new Error("请求缺少 layout 对象。");
  }
  if (!Array.isArray(body.operbox) || body.operbox.length === 0) {
    throw new Error("请求缺少非空 operbox 数组。");
  }
  // named profile，或 v7/v8 的 { topology, shift_hours } 自定义/自动时长（须满足 Rust 1 分钟下界）。
  if (!isSubmittableRotationTiming(body.rotation)) {
    throw new Error("请求缺少受支持的 rotation 参数。");
  }
  if (body.fiammettaEnable != null && typeof body.fiammettaEnable !== "boolean") {
    throw new Error("请求的 fiammetta_enable 参数无效。");
  }
  if (body.supportCombinationsEnable != null && typeof body.supportCombinationsEnable !== "boolean") {
    throw new Error("请求的 support_combinations_enable 参数无效。");
  }
  if (body.dataOwnerTag != null && (typeof body.dataOwnerTag !== "string" || !/^[a-f0-9]{64}$/.test(body.dataOwnerTag))) {
    throw new Error("内部数据归属标识无效。");
  }
}

function safePathSegment(value: unknown) {
  const invalidPathChars = new Set(['<', '>', ':', '"', '/', "\\", "|", "?", "*"]);
  return String(value ?? "")
    .trim()
    .split("")
    .map((char) => (char.charCodeAt(0) < 32 || invalidPathChars.has(char) ? "_" : char))
    .join("")
    .replace(/\s+/g, "_")
    .slice(0, 48);
}

function makeStampedDirName(stamp: string, sourceName: unknown, id: string) {
  return [stamp.replace(/[:.]/g, "-"), safePathSegment(sourceName), id].filter(Boolean).join("_");
}

async function writeJson(filePath: string, value: unknown) {
  await writeFile(filePath, JSON.stringify(value, null, 2), "utf-8");
}

async function writeJsonAtomic(filePath: string, value: unknown, compact = false) {
  const temporaryPath = `${filePath}.tmp-${randomUUID()}`;
  try {
    await writeFile(temporaryPath, JSON.stringify(value, null, compact ? undefined : 2), { encoding: "utf-8", flag: "wx" });
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function writeTextAtomic(filePath: string, value: string) {
  const temporaryPath = `${filePath}.tmp-${randomUUID()}`;
  try {
    await writeFile(temporaryPath, value, { encoding: "utf-8", flag: "wx" });
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function readJsonIfExists(filePath: string) {
  try {
    return JSON.parse(await readFile(filePath, "utf-8")) as unknown;
  } catch {
    return undefined;
  }
}

async function readTextTail(filePath: string, maxBytes = 16 * 1024): Promise<string | null> {
  const details = await stat(filePath).catch(() => null);
  if (!details?.isFile() || details.size <= 0) return null;
  const bytesToRead = Math.min(details.size, maxBytes);
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, details.size - bytesToRead);
    return buffer.subarray(0, bytesRead).toString("utf-8").trim() || null;
  } finally {
    await handle.close();
  }
}

async function artifactDescriptor(
  key: string,
  filePaths: string[],
): Promise<PrivateArtifactDescriptor | null> {
  try {
    const values = await Promise.all(filePaths.map((filePath) => readFile(filePath)));
    const hash = createHash("sha256");
    let bytes = 0;
    for (const value of values) {
      bytes += value.byteLength;
      hash.update(value);
    }
    return { key, bytes, sha256: hash.digest("hex") };
  } catch {
    return null;
  }
}

function isSafePrivateStorageContainer(root: string): boolean {
  const home = path.resolve(homedir());
  // A service may use persistent storage as HOME. The container is never
  // removed: record roots and deletion targets must remain strict children.
  const disallowedRoots = path.resolve(root) === home ? [repoRoot] : [repoRoot, home];
  return isSafePrivateStorageRoot(root, disallowedRoots);
}

async function ensurePrivateStorageBoundaries(): Promise<void> {
  const lexicalStorageRoot = path.resolve(/* turbopackIgnore: true */ storageRoot);
  const lexicalRoots = [
    path.resolve(/* turbopackIgnore: true */ cliRunRoot),
    path.resolve(/* turbopackIgnore: true */ feedbackRoot),
  ];
  if (!isSafePrivateStorageContainer(lexicalStorageRoot)) {
    throw new Error("整体存储目录配置过于宽泛。");
  }
  if (lexicalRoots.some((root) => !isPrivateStorageChild(lexicalStorageRoot, root))) {
    throw new Error("运行记录与反馈目录必须位于整体存储根目录内。");
  }
  await Promise.all([
    mkdir(lexicalStorageRoot, { recursive: true }),
    ...lexicalRoots.map((root) => mkdir(root, { recursive: true })),
  ]);
  const [resolvedStorageRoot, ...resolvedRoots] = await Promise.all([
    realpath(/* turbopackIgnore: true */ lexicalStorageRoot),
    ...lexicalRoots.map((root) => realpath(/* turbopackIgnore: true */ root)),
  ]);
  if (
    !isSafePrivateStorageContainer(resolvedStorageRoot)
    || resolvedRoots.some((root) => !isPrivateStorageChild(resolvedStorageRoot, root))
  ) {
    throw new Error("存储目录的真实路径越过了整体存储边界。");
  }
}

export async function assertPlanArtifactStorageReady(): Promise<void> {
  if (!process.env.BETA_STORAGE_DIR?.trim() || !path.isAbsolute(process.env.BETA_STORAGE_DIR)) {
    throw new Error("Worker requires an absolute BETA_STORAGE_DIR shared with the website.");
  }
  await ensurePrivateStorageBoundaries();
  // Probe the actual run directory inside the service sandbox before claiming tasks.
  const probe = path.join(cliRunRoot, `.worker-storage-probe-${randomUUID()}`);
  const handle = await open(probe, "wx", 0o600);
  try {
    await handle.writeFile("ready");
    await handle.sync();
  } finally {
    await handle.close();
    await rm(probe, { force: true });
  }
}

async function removePrivateDirectory(root: string, target: string): Promise<boolean> {
  let resolvedStorageRoot: string;
  let resolvedRoot: string;
  let resolvedTarget: string;
  try {
    [resolvedStorageRoot, resolvedRoot, resolvedTarget] = await Promise.all([
      realpath(/* turbopackIgnore: true */ storageRoot),
      realpath(/* turbopackIgnore: true */ root),
      realpath(/* turbopackIgnore: true */ target),
    ]);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return false;
    throw error;
  }
  if (!isSafePrivateStorageContainer(resolvedStorageRoot)) {
    throw new Error("拒绝使用过于宽泛的整体存储根目录删除数据。");
  }
  if (!isPrivateStorageChild(resolvedStorageRoot, resolvedRoot)) {
    throw new Error("运行记录与反馈目录必须位于整体存储根目录内。");
  }
  if (!isSafePrivateStorageRoot(resolvedRoot)) {
    throw new Error("拒绝从过于宽泛的存储根目录删除数据。");
  }
  if (!isPrivateStorageChild(resolvedRoot, resolvedTarget)) throw new Error("拒绝删除存储根目录之外的数据。");
  await rm(resolvedTarget, { recursive: true, force: true });
  return true;
}

async function privateDirectories(root: string) {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return [];
    throw error;
  }
}

async function runDirectories() {
  return privateDirectories(cliRunRoot);
}

async function feedbackDirectories() {
  return privateDirectories(feedbackRoot);
}

export async function deleteFeedbackArtifacts(feedbackIds: string[]): Promise<number> {
  const wanted = new Set(feedbackIds);
  if (!wanted.size) return 0;
  await ensurePrivateStorageBoundaries();
  let deleted = 0;
  for (const directory of await feedbackDirectories()) {
    const meta = await readJsonIfExists(path.join(directory, "meta.json"));
    const directoryId = path.basename(directory).match(/(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i)?.[1];
    const feedbackId = isObject(meta) && typeof meta.feedbackId === "string"
      ? meta.feedbackId
      : directoryId;
    if (!feedbackId || !wanted.has(feedbackId)) continue;
    await removePrivateDirectory(feedbackRoot, directory);
    deleted += 1;
  }
  return deleted;
}

export async function deletePlanRunArtifacts(diagnosticIds: string[]): Promise<number> {
  const wanted = new Set(diagnosticIds.filter((value) => /^[a-f0-9-]{36}$/i.test(value)));
  if (!wanted.size) return 0;
  await ensurePrivateStorageBoundaries();
  let deleted = 0;
  for (const directory of await runDirectories()) {
    const directoryId = path.basename(directory).match(/(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i)?.[1];
    const metadata = directoryId && wanted.has(directoryId) ? null : await ownerMetadata(directory);
    const diagnosticId = directoryId ?? (typeof metadata?.diagnosticId === "string" ? metadata.diagnosticId : null);
    if (!diagnosticId || !wanted.has(diagnosticId)) continue;
    await removePrivateDirectory(cliRunRoot, directory);
    deleted += 1;
  }
  return deleted;
}

type PrivateRunMetadata = {
  ownerTag?: unknown;
  diagnosticId?: unknown;
  sourceName?: unknown;
  createdAt?: unknown;
};

function timestampMs(value: unknown): number | null {
  const parsed = value instanceof Date
    ? value.getTime()
    : typeof value === "string" || typeof value === "number" ? new Date(value).getTime() : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function filesystemCreatedAtMs(details: { birthtimeMs: number; mtimeMs: number }): number {
  return details.birthtimeMs > 0 ? Math.min(details.birthtimeMs, details.mtimeMs) : details.mtimeMs;
}

async function ownerMetadata(directory: string): Promise<PrivateRunMetadata | null> {
  const value = await readJsonIfExists(path.join(directory, "owner.json"));
  if (isObject(value)) return value;
  const envelope = await readJsonIfExists(path.join(directory, "run-envelope.json"));
  if (!isObject(envelope)) return null;
  const result = isObject(envelope.result) ? envelope.result : null;
  const debug = result && isObject(result.debugBundle) ? result.debugBundle : null;
  const inputSummary = debug && isObject(debug.inputSummary) ? debug.inputSummary : null;
  return {
    ownerTag: envelope.dataOwnerTag,
    diagnosticId: envelope.diagnosticId,
    sourceName: inputSummary?.sourceName,
    createdAt: result?.startedAt,
  };
}

async function privateRunCreatedAtMs(
  directory: string,
  metadata: PrivateRunMetadata | null,
  details: { birthtimeMs: number; mtimeMs: number },
): Promise<number> {
  const metadataCreatedAt = timestampMs(metadata?.createdAt);
  if (metadataCreatedAt !== null) return metadataCreatedAt;
  const result = await readJsonIfExists(path.join(directory, "result.json"));
  const resultCreatedAt = isObject(result) ? timestampMs(result.startedAt) : null;
  return resultCreatedAt ?? filesystemCreatedAtMs(details);
}

export async function maintainPrivateRecords(now = Date.now()): Promise<void> {
  await ensurePrivateStorageBoundaries();
  const legacyPurgeCompleted = existsSync(legacySklandPurgeMarker);
  const legacyDiagnosticIds = new Set<string>();
  for (const directory of await runDirectories()) {
    const metadata = await ownerMetadata(directory);
    const details = await stat(directory).catch(() => null);
    const createdAt = details ? await privateRunCreatedAtMs(directory, metadata, details) : null;
    const expired = createdAt !== null && now - createdAt >= PRIVATE_RECORD_TTL_MS;
    const legacySkland = !legacyPurgeCompleted
      && !metadata?.ownerTag
      && isLegacySklandRunDirectoryName(path.basename(directory));
    if (!expired && !legacySkland) continue;
    const result = await readJsonIfExists(path.join(directory, "result.json"));
    if (legacySkland && isObject(result) && typeof result.runId === "string") legacyDiagnosticIds.add(result.runId);
    await removePrivateDirectory(cliRunRoot, directory);
  }
  if (!legacyPurgeCompleted) {
    for (const directory of await feedbackDirectories()) {
      const meta = await readJsonIfExists(path.join(directory, "meta.json"));
      if (isObject(meta) && typeof meta.diagnosticId === "string" && legacyDiagnosticIds.has(meta.diagnosticId)) {
        await removePrivateDirectory(feedbackRoot, directory);
      }
    }
    await writeJson(legacySklandPurgeMarker, { version: 1, completedAt: new Date(now).toISOString() });
  }
  await deleteExpiredBusinessRecords(undefined).catch(() => {
    console.error(JSON.stringify({ level: "error", event: "business_database_cleanup_failed" }));
  });
}

async function maintainPrivateRecordsIfDue(now = Date.now()): Promise<void> {
  const state = globalForInfra.__infraPrivateMaintenance ??= {
    lastCompletedAt: 0,
    promise: null,
  };
  if (state.promise) return state.promise;
  if (now - state.lastCompletedAt < PRIVATE_MAINTENANCE_INTERVAL_MS) return;

  const pending = maintainPrivateRecords(now).then(() => {
    state.lastCompletedAt = Date.now();
  });
  state.promise = pending;
  try {
    await pending;
  } finally {
    if (state.promise === pending) state.promise = null;
  }
}

export async function deleteSklandOwnedData(ownerTags: string[]): Promise<{ runs: number; feedback: number }> {
  const allowed = new Set(ownerTags.filter((value) => /^[a-f0-9]{64}$/.test(value)));
  if (allowed.size === 0) return { runs: 0, feedback: 0 };
  const diagnosticIds = new Set<string>();
  let runs = 0;
  for (const directory of await runDirectories()) {
    const metadata = await ownerMetadata(directory);
    if (typeof metadata?.ownerTag !== "string" || !allowed.has(metadata.ownerTag)) continue;
    if (typeof metadata.diagnosticId === "string") diagnosticIds.add(metadata.diagnosticId);
    await removePrivateDirectory(cliRunRoot, directory);
    runs += 1;
  }
  let feedback = 0;
  for (const directory of await feedbackDirectories()) {
    const meta = await readJsonIfExists(path.join(directory, "meta.json"));
    if (!isObject(meta)) continue;
    const owned = typeof meta.dataOwnerTag === "string" && allowed.has(meta.dataOwnerTag);
    const linked = typeof meta.diagnosticId === "string" && diagnosticIds.has(meta.diagnosticId);
    if (!owned && !linked) continue;
    await removePrivateDirectory(feedbackRoot, directory);
    feedback += 1;
  }
  return { runs, feedback };
}

type PrivateRunLookup =
  | { status: "missing" }
  | { status: "invalid"; directory: string }
  | { status: "found"; directory: string; result: JsonRecord };

type PrivateFeedbackLookup =
  | { status: "missing" }
  | { status: "invalid"; directory: string }
  | { status: "found"; directory: string };

type PlanReproductionFallback = {
  rotation?: unknown;
  fiammettaEnabled?: unknown;
  artifactKey?: unknown;
  artifactStatus?: unknown;
  executionSource?: unknown;
  expiresAt?: unknown;
};

async function lookupPrivateRun(diagnosticId: string): Promise<PrivateRunLookup> {
  if (!/^[a-f0-9-]{36}$/i.test(diagnosticId)) return { status: "missing" };
  const suffix = `_${diagnosticId}`;
  const directory = (await runDirectories())
    .find((candidate) => path.basename(candidate).endsWith(suffix));
  if (!directory) return { status: "missing" };
  const [storedResult, envelope, failureResult] = await Promise.all([
    readJsonIfExists(path.join(directory, "result.json")),
    readJsonIfExists(path.join(directory, "run-envelope.json")),
    readJsonIfExists(path.join(directory, "task-reproduction", "result.json")),
  ]);
  const result = [storedResult, isObject(envelope) ? envelope.result : null, failureResult]
    .find((candidate): candidate is JsonRecord => isObject(candidate) && candidate.runId === diagnosticId);
  return result
    ? { status: "found", directory, result }
    : { status: "invalid", directory };
}

async function privateRunForDiagnostic(
  diagnosticId: string
): Promise<{ directory: string; result: JsonRecord } | null> {
  const lookup = await lookupPrivateRun(diagnosticId);
  return lookup.status === "found" ? lookup : null;
}

async function lookupPrivateFeedback(feedbackId: string): Promise<PrivateFeedbackLookup> {
  if (!/^[a-f0-9-]{36}$/i.test(feedbackId)) return { status: "missing" };
  const suffix = `_${feedbackId}`;
  const directory = (await feedbackDirectories())
    .find((candidate) => path.basename(candidate).endsWith(suffix));
  if (!directory) return { status: "missing" };
  const meta = await readJsonIfExists(path.join(directory, "meta.json"));
  return isObject(meta) && meta.feedbackId === feedbackId
    ? { status: "found", directory }
    : { status: "invalid", directory };
}

function textTail(value: unknown, maxBytes = 16 * 1024): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const bytes = Buffer.from(value, "utf-8");
  return bytes.subarray(Math.max(0, bytes.byteLength - maxBytes)).toString("utf-8").trim() || null;
}

function missingReproductionReason(fallback: {
  artifactKey?: unknown;
  artifactStatus?: unknown;
  executionSource?: unknown;
  expiresAt?: unknown;
}): AdminReproductionUnavailableReason {
  const expiresAt = fallback.expiresAt instanceof Date
    ? fallback.expiresAt.getTime()
    : typeof fallback.expiresAt === "string" ? new Date(fallback.expiresAt).getTime() : Number.NaN;
  if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) return "expired";
  if (fallback.executionSource === "cache") return "cache_hit";
  if (fallback.artifactStatus === "pending") return "finalizing";
  if (fallback.artifactStatus === "failed") return "finalization_failed";
  if (fallback.artifactStatus === "none" || typeof fallback.artifactKey !== "string" || !fallback.artifactKey) {
    return "not_recorded";
  }
  return "missing";
}

function reproductionExpired(expiresAt: unknown): boolean {
  const value = expiresAt instanceof Date
    ? expiresAt.getTime()
    : typeof expiresAt === "string" ? new Date(expiresAt).getTime() : Number.NaN;
  return Number.isFinite(value) && value <= Date.now();
}

export async function readPlanReproduction(
  diagnosticId: string,
  fallback: PlanReproductionFallback = {},
): Promise<AdminReproductionData> {
  if (reproductionExpired(fallback.expiresAt)) {
    return toAdminReproductionData({
      diagnosticId,
      layout: null,
      operbox: null,
      context: null,
      result: null,
      fallbackRotation: fallback.rotation,
      fallbackFiammettaEnabled: fallback.fiammettaEnabled,
      unavailableReason: "expired",
    });
  }
  const lookup = await lookupPrivateRun(diagnosticId);
  if (lookup.status !== "found") {
    return toAdminReproductionData({
      diagnosticId,
      layout: null,
      operbox: null,
      context: null,
      result: null,
      fallbackRotation: fallback.rotation,
      fallbackFiammettaEnabled: fallback.fiammettaEnabled,
      unavailableReason: lookup.status === "invalid" ? "invalid" : missingReproductionReason(fallback),
    });
  }
  const taskSnapshotDir = path.join(lookup.directory, "task-reproduction");
  const [layout, operbox, context, stderrExcerpt, stdoutExcerpt] = await Promise.all([
    readJsonIfExists(path.join(taskSnapshotDir, "layout.json"))
      .then((value) => value ?? readJsonIfExists(path.join(lookup.directory, "layout.json"))),
    readJsonIfExists(path.join(taskSnapshotDir, "operbox.json"))
      .then((value) => value ?? readJsonIfExists(path.join(lookup.directory, "operbox.json"))),
    readJsonIfExists(path.join(taskSnapshotDir, "reproduction.json"))
      .then((value) => value ?? readJsonIfExists(path.join(lookup.directory, "reproduction.json"))),
    readTextTail(path.join(lookup.directory, "stderr.txt")),
    readTextTail(path.join(lookup.directory, "stdout.txt")),
  ]);
  let debug = isObject(lookup.result.debugBundle) ? lookup.result.debugBundle : null;
  if (!debug && (!layout || !operbox || !context || !stderrExcerpt || !stdoutExcerpt)) {
    const storedDebug = await readJsonIfExists(path.join(lookup.directory, "debug-bundle.json"));
    debug = isObject(storedDebug) ? storedDebug : null;
  }
  const legacyContext = legacyPlanReproductionContext(debug);
  const legacyBackfillWithoutExactFiammetta = !context
    && Boolean(debug)
    && fallback.executionSource == null
    && typeof legacyContext?.fiammettaEnabled !== "boolean";
  return toAdminReproductionData({
    diagnosticId,
    layout: layout ?? debug?.layout,
    operbox: operbox ?? debug?.operbox,
    context: context ?? legacyContext,
    result: lookup.result,
    stderrExcerpt: stderrExcerpt ?? textTail(debug?.stderr),
    stdoutExcerpt: stdoutExcerpt ?? textTail(debug?.stdout),
    fallbackRotation: fallback.rotation,
    fallbackFiammettaEnabled: legacyBackfillWithoutExactFiammetta ? undefined : fallback.fiammettaEnabled,
  });
}

export async function readFeedbackReproduction(
  feedbackId: string,
  diagnosticId: string,
  options: {
    expiresAt?: unknown;
    plan?: PlanReproductionFallback;
  } = {},
): Promise<AdminReproductionData> {
  if (reproductionExpired(options.expiresAt)) {
    return toAdminReproductionData({
      diagnosticId,
      layout: null,
      operbox: null,
      context: null,
      result: null,
      fallbackRotation: options.plan?.rotation,
      fallbackFiammettaEnabled: options.plan?.fiammettaEnabled,
      unavailableReason: "expired",
    });
  }

  const [lookup, linkedRun] = await Promise.all([
    lookupPrivateFeedback(feedbackId),
    readPlanReproduction(diagnosticId, options.plan),
  ]);
  if (lookup.status === "missing") return linkedRun;
  if (lookup.status === "invalid") {
    if (linkedRun.available) return linkedRun;
    return toAdminReproductionData({
      diagnosticId,
      layout: null,
      operbox: null,
      context: null,
      result: { error: linkedRun.error },
      stderrExcerpt: linkedRun.stderrExcerpt,
      stdoutExcerpt: linkedRun.stdoutExcerpt,
      fallbackRotation: options.plan?.rotation,
      fallbackFiammettaEnabled: options.plan?.fiammettaEnabled,
      unavailableReason: "invalid",
    });
  }

  const [layout, operbox, context] = await Promise.all([
    readJsonIfExists(path.join(lookup.directory, "layout.json")),
    readJsonIfExists(path.join(lookup.directory, "operbox.json")),
    readJsonIfExists(path.join(lookup.directory, "reproduction.json")),
  ]);
  const reproduction = toAdminReproductionData({
    diagnosticId,
    layout,
    operbox,
    context,
    result: { error: linkedRun.error },
    stderrExcerpt: linkedRun.stderrExcerpt,
    stdoutExcerpt: linkedRun.stdoutExcerpt,
    fallbackRotation: options.plan?.rotation,
    fallbackFiammettaEnabled: options.plan?.fiammettaEnabled,
  });
  if (reproduction.available) return reproduction;
  return linkedRun.available ? linkedRun : reproduction;
}

function countRoomsByKind(layout: BaseBlueprint, kind: string) {
  return Array.isArray(layout.rooms) ? layout.rooms.filter((room) => room.kind === kind).length : 0;
}

function serveErrorMessage(response: JsonRecord) {
  const error = response.error ?? (isObject(response.result) ? response.result.error : undefined);
  if (isObject(error) && typeof error.message === "string") return error.message;
  return "unknown error";
}

function formatPlanFailure({
  layout,
  response,
  stderr,
}: {
  layout: BaseBlueprint;
  response: JsonRecord;
  stderr: string;
}) {
  const message = serveErrorMessage(response);
  const powerAssignmentsMatch = message.match(/power: expected (\d+) assignments, got (\d+)/);
  const stderrPowerMatch = stderr.match(/发电站:\s*过滤\s*\d+\s*(?:→|->|=>|>)\s*(\d+)/);

  if (powerAssignmentsMatch) {
    const expected = Number(powerAssignmentsMatch[1]);
    const got = Number(powerAssignmentsMatch[2]);
    const layoutPowerRooms = countRoomsByKind(layout, "power_plant") || expected;
    const filteredPowerCount = stderrPowerMatch ? Number(stderrPowerMatch[1]) : got;

    return [
      `发电站候选不足：当前布局有 ${layoutPowerRooms} 个发电站，但 infra-cli 只生成了 ${got} 组发电站排班。`,
      Number.isFinite(filteredPowerCount)
        ? `CLI 日志显示当前 box 筛选后只有 ${filteredPowerCount} 名可用于发电站的候选干员。`
        : undefined,
      layoutPowerRooms > got ? "处理方式：切换到 252/342 等 2 发电站布局，或补足可用于发电站的干员后重新导出 box。" : undefined,
      `原始错误：${message}`,
      stderr?.slice(0, 1200),
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    (!response.ok || message !== "unknown error") && `infra-cli serve error: ${message}`,
    stderr?.slice(0, 1200),
  ]
    .filter(Boolean)
    .join("\n");
}

const globalForInfra = globalThis as typeof globalThis & {
  __infraPrivateMaintenance?: {
    lastCompletedAt: number;
    promise: Promise<void> | null;
  };
};

function identityScopeKey(): string {
  try {
    if (isHttpSolverBackendConfigured()) {
      return `http:${resolveSolverBackendUrl() ?? "unconfigured"}`;
    }
  } catch {
    return "http:invalid";
  }
  return "http:unconfigured";
}

function toContractBlueprint(layout: BaseBlueprint): ContractBaseBlueprint {
  const source = layout as BaseBlueprint & { scenario?: ContractBaseBlueprint["scenario"]; drone_cap?: number };
  return {
    ...(typeof source.drone_cap === "number" && Number.isFinite(source.drone_cap) ? { drone_cap: source.drone_cap } : {}),
    rooms: Array.isArray(layout.rooms)
      ? layout.rooms.map((room) => {
          const r = room as BaseBlueprint["rooms"][number] & { dorm_ambience_level?: number | null };
          return {
            ...(typeof r.dorm_ambience_level === "number" ? { dorm_ambience_level: r.dorm_ambience_level } : {}),
            ...(typeof room.dorm_beds === "number" ? { dorm_beds: room.dorm_beds } : {}),
            id: room.id,
            kind: room.kind,
            level: room.level,
            ...(room.product !== undefined ? { product: room.product } : {}),
          };
        })
      : [],
    ...(source.scenario !== undefined ? { scenario: source.scenario } : {}),
    ...(typeof layout.template === "string" ? { template: layout.template } : {}),
  };
}

function inspectHttpSolverReadiness(
  capabilities: CapabilitiesResponse,
  expectedShaRaw: string | undefined,
): { ready: boolean; reason: string | null } {
  if (capabilities.http_api_version !== SOLVER_HTTP_API_VERSION) {
    return {
      ready: false,
      reason: `http_api_version 需要 ${SOLVER_HTTP_API_VERSION}，当前为 ${capabilities.http_api_version}`,
    };
  }
  if (capabilities.contract_version !== SOLVER_HTTP_CONTRACT_VERSION) {
    return {
      ready: false,
      reason: `contract_version 需要 ${SOLVER_HTTP_CONTRACT_VERSION}，当前为 ${capabilities.contract_version}`,
    };
  }
  if (capabilities.schedule_model !== SOLVER_SCHEDULE_MODEL) {
    return {
      ready: false,
      reason: `schedule_model 需要 ${SOLVER_SCHEDULE_MODEL}，当前为 ${capabilities.schedule_model}`,
    };
  }
  const actualSha = normalizeSha256(capabilities.solver_executable_sha256);
  if (!actualSha) {
    return {
      ready: false,
      reason: "Solver HTTP 后端未返回有效的 solver_executable_sha256",
    };
  }
  if (capabilities.data_fingerprint.trim().length === 0) {
    return {
      ready: false,
      reason: "Solver HTTP 后端未返回有效的 data_fingerprint",
    };
  }
  if (expectedShaRaw !== undefined && expectedShaRaw.trim().length > 0) {
    const expected = normalizeSha256(expectedShaRaw);
    if (!expected) {
      return {
        ready: false,
        reason: "INFRA_CLI_EXPECTED_SHA256 不是有效的小写 SHA-256 指纹",
      };
    }
    if (actualSha !== expected) {
      return {
        ready: false,
        reason: "Solver HTTP 后端制品指纹与部署预期不一致",
      };
    }
  }
  return { ready: true, reason: null };
}

function httpCapabilitySummary(
  capabilities: CapabilitiesResponse,
  elapsedMs: number | null = null,
): {
  observation: PlanCacheSolverIdentity;
  solverHealth: SolverHttpHealth;
} {
  const contractMatched =
    capabilities.http_api_version === SOLVER_HTTP_API_VERSION
    && capabilities.contract_version === SOLVER_HTTP_CONTRACT_VERSION
    && capabilities.schedule_model === SOLVER_SCHEDULE_MODEL;
  const solverExecutableSha256 = normalizeSha256(capabilities.solver_executable_sha256);
  const dataFingerprint = capabilities.data_fingerprint.trim();
  const observation: PlanCacheSolverIdentity = {
    contract_version: capabilities.contract_version,
    protocol_version: contractMatched ? HTTP_CACHE_PROTOCOL_VERSION : null,
    plan_schema_version: contractMatched ? HTTP_CACHE_PLAN_SCHEMA_VERSION : null,
    plan_contract_sha256: null,
    solver_executable_sha256: solverExecutableSha256,
    data_fingerprint: dataFingerprint.length > 0 ? dataFingerprint : null,
    observed_at: new Date().toISOString(),
  };
  const solverHealth: SolverHttpHealth = {
    ok: contractMatched && Boolean(solverExecutableSha256) && dataFingerprint.length > 0,
    httpApiVersion: capabilities.http_api_version,
    contractVersion: capabilities.contract_version,
    scheduleModel: capabilities.schedule_model,
    solverExecutableSha256,
    solverGitCommit: capabilities.solver_git_commit ?? null,
    solverBuiltAt: capabilities.solver_built_at ?? null,
    dataFingerprint: dataFingerprint.length > 0 ? dataFingerprint : null,
    lanes: capabilities.lanes ?? null,
    features: Array.isArray(capabilities.features) ? [...capabilities.features] : [],
    elapsedMs,
    error: null,
  };
  return { observation, solverHealth };
}

const presetQueueMessages = new Map([
  ["MAA_PRESET_QUEUE_LIMIT", "MAA 预设队列最多支持三班。请减少班次，或在「设置 → 排班与导出」关闭按班次生成队列。"],
  ["MAA_PRESET_QUEUE_CONFLICT", "班次或周期之间的预设队列配置冲突。请检查班次对应关系、改为单周期导出，或关闭按班次生成队列。"],
  ["MAA_PRESET_QUEUE_EMPTY", "没有可写入预设队列的固定名单。请检查编组、自动补人和候补设置，或关闭按班次生成队列。"],
]);

export function mapSolverHttpErrorToPublicApiError(error: unknown): PublicApiError {
  if (error instanceof PublicApiError) return error;
  if (error instanceof SolverHttpError) {
    if (
      error.status === 499
      || error.code === "ABORTED"
      || error.code === "CANCELLED"
      || error.code === "JOB_CANCELLED"
    ) {
      return new PublicApiError("AIC-PLAN-3001", {
        status: 499,
        message: "排班请求已取消。",
        retryable: false,
        cause: error,
      });
    }
    if (
      error.status === 504
      || error.status === 408
      || error.code === "TIMEOUT"
      || error.code === "SOLVE_TIMEOUT"
      || error.code === "FAST_TIMEOUT"
      || error.code === "BODY_READ_TIMEOUT"
    ) {
      return new PublicApiError("AIC-PLAN-3003", { cause: error });
    }
    if (error.status === 429 || error.code === "QUEUE_FULL") {
      return new PublicApiError("AIC-PLAN-3002", { cause: error });
    }
    if (
      error.status === 503
      || error.code === "JOB_SPOOL_FULL"
      || error.code === "SERVICE_UNAVAILABLE"
      || error.code === "BACKEND_UNAVAILABLE"
      || error.code === "BACKEND_UNCONFIGURED"
    ) {
      return new PublicApiError("AIC-PLAN-3001", { cause: error });
    }
    if (error.status === 413 || error.code === "PAYLOAD_TOO_LARGE") {
      return new PublicApiError("AIC-REQ-1002", { cause: error });
    }
    if (error.code === "UNSUPPORTED_SOLVER_CAPABILITY") {
      return new PublicApiError("AIC-REQ-1001", {
        status: 422,
        message: "当前求解器版本不支持此功能，请升级求解器或调整配置后重试。",
        retryable: false,
        cause: error,
      });
    }
    const presetQueueMessage = presetQueueMessages.get(error.code);
    if (presetQueueMessage) {
      return new PublicApiError("AIC-REQ-1001", {
        status: 422, message: presetQueueMessage, retryable: false, cause: error,
      });
    }
    if (error.code === "SOLVE_ERROR" || error.code === "PLAN_FAILED") {
      return new PublicApiError("AIC-REQ-1001", {
        status: 422,
        message: "当前基建配置或干员数据无法完成排班计算，请检查布局、换班设置与干员数据后重试。",
        retryable: false,
        cause: error,
      });
    }
    if (
      error.code === "VALIDATION_ERROR"
      || error.code === "UNSUPPORTED"
      || error.status === 422
      || error.status === 501
    ) {
      return new PublicApiError("AIC-REQ-1001", {
        status: 422,
        message: "请求参数或配置不在当前求解器支持范围内，请检查后重试。",
        retryable: false,
        cause: error,
      });
    }
    if (error.code === "UNSUPPORTED_MEDIA_TYPE" || error.status === 415) {
      return new PublicApiError("AIC-REQ-1001", {
        status: 415,
        retryable: false,
        cause: error,
      });
    }
    if (
      error.code === "INVALID_JSON"
      || error.code === "INVALID_BODY"
      || error.code === "INVALID_QUERY"
      || error.code === "INVALID_HEADER"
      || error.status === 400
    ) {
      return new PublicApiError("AIC-REQ-1001", {
        status: 400,
        retryable: false,
        cause: error,
      });
    }
    return new PublicApiError("AIC-PLAN-3004", { cause: error });
  }
  return new PublicApiError("AIC-PLAN-3001", { cause: error });
}

export async function getHealth(): Promise<HealthApiResponse> {
  void maintainPrivateRecordsIfDue().catch(() => undefined);
  try {
    const samplePath = (() => {
      try {
        return resolveSampleOperboxPath();
      } catch {
        return null;
      }
    })();

    const configured = (() => {
      try {
        return isHttpSolverBackendConfigured();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    })();

    if (configured !== true) {
      const errorMessage = typeof configured === "string"
        ? configured
        : "未配置 INFRA_SOLVER_URL（求解器 HTTP 后端地址）。";
      return {
        ok: true,
        apiReady: true,
        cliReady: false,
        backendUrlConfigured: false,
        solver: {
          ok: false,
          httpApiVersion: null,
          contractVersion: null,
          scheduleModel: null,
          solverExecutableSha256: null,
          solverGitCommit: null,
          solverBuiltAt: null,
          dataFingerprint: null,
          lanes: null,
          features: [],
          elapsedMs: null,
          error: errorMessage,
        },
        samplePath,
        dataPath: null,
        storageRoot,
        feedbackRoot,
        cliRunRoot,
        sklandConfigured: isSklandConfigured(),
        sklandDisabledReason: sklandDisabledReason(),
      };
    }

    const httpClient = createSolverHttpClient({ defaultTimeoutMs: 5_000 });
    const startedAt = performance.now();
    let solver: SolverHttpHealth = {
      ok: false,
      httpApiVersion: null,
      contractVersion: null,
      scheduleModel: null,
      solverExecutableSha256: null,
      solverGitCommit: null,
      solverBuiltAt: null,
      dataFingerprint: null,
      lanes: null,
      features: [],
      elapsedMs: null,
      error: null,
    };
    let cliReady = false;
    try {
      const [healthz, capabilities] = await Promise.all([
        httpClient.healthz(),
        httpClient.capabilities(),
      ]);
      rememberSolverFeatures(identityScopeKey(), capabilities.features);
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      const { observation, solverHealth } = httpCapabilitySummary(capabilities, elapsedMs);
      const readiness = inspectHttpSolverReadiness(capabilities, process.env.INFRA_CLI_EXPECTED_SHA256);
      let errorReason: string | null = null;
      if (!healthz.ok) {
        errorReason = "求解器 HTTP 后端 /healthz 返回不可用。";
      } else if (healthz.data_fingerprint !== capabilities.data_fingerprint) {
        errorReason = "求解器 HTTP 后端 /healthz 与 /v1/capabilities 的 data_fingerprint 不一致。";
      } else if (!readiness.ready) {
        errorReason = readiness.reason;
      } else if (
        observation.protocol_version === HTTP_CACHE_PROTOCOL_VERSION
        && observation.plan_schema_version === HTTP_CACHE_PLAN_SCHEMA_VERSION
        && observation.solver_executable_sha256
        && observation.data_fingerprint
      ) {
        cachedPlanCacheSolverIdentity = {
          scopeKey: identityScopeKey(),
          value: observation,
          expiresAt: Date.now() + PLAN_CACHE_HTTP_SYNC_IDENTITY_TTL_MS,
        };
      }
      cliReady = errorReason === null;
      solver = {
        ...solverHealth,
        ok: cliReady,
        error: errorReason,
      };
    } catch (error) {
      solver = {
        ...solver,
        ok: false,
        elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
        error: error instanceof Error ? error.message : String(error),
      };
    }

    return {
      ok: true,
      apiReady: true,
      cliReady,
      backendUrlConfigured: true,
      solver,
      samplePath,
      dataPath: null,
      storageRoot,
      feedbackRoot,
      cliRunRoot,
      sklandConfigured: isSklandConfigured(),
      sklandDisabledReason: sklandDisabledReason(),
    };
  } catch (error) {
    return {
      ok: true,
      apiReady: true,
      cliReady: false,
      sklandConfigured: isSklandConfigured(),
      sklandDisabledReason: sklandDisabledReason(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function getPlanCacheSolverIdentity(): Promise<PlanCacheSolverIdentity | null> {
  const scopeKey = identityScopeKey();
  if (!isHttpSolverBackendConfigured()) {
    return null;
  }
  if (planCacheSolverIdentityTask?.scopeKey === scopeKey) {
    return planCacheSolverIdentityTask.promise;
  }
  const task = (async () => {
    let value: PlanCacheSolverIdentity | null = null;
    try {
      const capabilities = await createSolverHttpClient({ defaultTimeoutMs: 5_000 }).capabilities();
      rememberSolverFeatures(scopeKey, capabilities.features);
      const readiness = inspectHttpSolverReadiness(capabilities, process.env.INFRA_CLI_EXPECTED_SHA256);
      const summary = httpCapabilitySummary(capabilities);
      if (
        readiness.ready
        && summary.observation.protocol_version === HTTP_CACHE_PROTOCOL_VERSION
        && summary.observation.plan_schema_version === HTTP_CACHE_PLAN_SCHEMA_VERSION
        && summary.observation.solver_executable_sha256
        && summary.observation.data_fingerprint
      ) {
        value = summary.observation;
      }
    } catch {
      value = null;
    }
    cachedPlanCacheSolverIdentity = {
      scopeKey,
      value,
      expiresAt: Date.now() + (value ? PLAN_CACHE_HTTP_SYNC_IDENTITY_TTL_MS : PLAN_CACHE_SOLVER_IDENTITY_RETRY_MS),
    };
    return value;
  })();
  planCacheSolverIdentityTask = { scopeKey, promise: task };
  try {
    return await task;
  } finally {
    if (planCacheSolverIdentityTask?.promise === task) planCacheSolverIdentityTask = null;
  }
}

export function getCachedPlanCacheSolverIdentity(): PlanCacheSolverIdentity | null {
  const scopeKey = identityScopeKey();
  if (
    cachedPlanCacheSolverIdentity
    && cachedPlanCacheSolverIdentity.scopeKey === scopeKey
    && cachedPlanCacheSolverIdentity.expiresAt > Date.now()
  ) {
    return cachedPlanCacheSolverIdentity.value;
  }
  return null;
}

export async function getSampleOperbox() {
  const samplePath = resolveSampleOperboxPath();
  const sample = JSON.parse(await readFile(samplePath, "utf-8")) as unknown;
  return {
    success: true,
    sourceName: "243 全精二示例",
    operbox: sample,
  };
}

export async function saveFeedback(
  body: FeedbackRequest,
  options: { userId?: string | null; dataOwnerTag?: string | null } = {},
): Promise<FeedbackData> {
  const savedAt = new Date().toISOString();
  const feedbackId = randomUUID();
  const kind = body.kind ?? "room_issue";
  const dirName = makeStampedDirName(savedAt, feedbackDirectoryGroup(body), feedbackId);
  const feedbackDir = path.join(feedbackRoot, dirName);
  const metaPath = path.join(feedbackDir, "meta.json");
  const issuePath = path.join(feedbackDir, "issue.json");
  const layoutPath = path.join(feedbackDir, "layout.json");
  const operboxPath = path.join(feedbackDir, "operbox.json");
  const reproductionPath = path.join(feedbackDir, "reproduction.json");

  const reproduction = toAdminReproductionData({
    diagnosticId: body.diagnosticId,
    layout: body.reproduction.layout,
    operbox: body.reproduction.operbox,
    context: {
      ...body.reproduction,
      sourceName: body.reproduction.sourceType === "skland" ? "森空岛同步" : "MAA 导入",
    },
    result: null,
  });
  if (!reproduction.available) throw new PublicApiError("AIC-FEEDBACK-4001");
  await mkdir(feedbackDir, { recursive: true });

  const linkedRun = await privateRunForDiagnostic(body.diagnosticId);
  const owner = linkedRun ? await ownerMetadata(linkedRun.directory) : null;
  const linkedDataOwnerTag = owner?.diagnosticId === body.diagnosticId && typeof owner.ownerTag === "string"
    ? owner.ownerTag
    : null;
  const dataOwnerTag = options.dataOwnerTag ?? linkedDataOwnerTag;
  const solver = solverObservationFromPlanRecord(linkedRun?.result);
  const meta = {
    version: "feedback-record-v2",
    feedbackId,
    savedAt,
    diagnosticId: body.diagnosticId,
    kind,
    consent: body.consent,
    solver,
    ...(linkedRun ? {
      runArtifact: path.relative(storageRoot, existsSync(path.join(linkedRun.directory, "run-envelope.json"))
        ? path.join(linkedRun.directory, "run-envelope.json")
        : path.join(linkedRun.directory, "result.json")),
    } : {}),
    ...(dataOwnerTag ? { dataOwnerTag } : {}),
  };

  await Promise.all([
    writeJson(metaPath, meta),
    writeJson(issuePath, toStoredFeedbackIssue(body)),
    writeJson(layoutPath, reproduction.layout),
    writeJson(operboxPath, reproduction.operbox),
    writeJson(reproductionPath, {
      version: 1,
      diagnosticId: body.diagnosticId,
      sourceName: reproduction.sourceName,
      sourceType: body.reproduction.sourceType,
      rotation: reproduction.rotation,
      rotationCount: reproduction.rotationCount,
      fiammettaEnabled: reproduction.fiammettaEnabled,
    }),
  ]);
  await recordFeedbackIfEnabled({
    feedbackId,
    savedAt: new Date(savedAt),
    body,
    userId: options.userId ?? null,
    artifact: await artifactDescriptor(feedbackId, [metaPath, issuePath, layoutPath, operboxPath, reproductionPath]),
  });

  return {
    feedbackId,
    savedAt,
  };
}

export async function savePlanFailureArtifact(input: Omit<PlanRequestBody, "rotation"> & {
  rotation: RotationTiming | string;
  diagnosticId: string;
  errorCode: string;
  diagnosticReason?: string | null;
}): Promise<PrivateArtifactDescriptor | null> {
  const normalizedRotation = typeof input.rotation === "string"
    ? (decodeRotationKey(input.rotation) ?? input.rotation)
    : input.rotation;
  assertPlanBody({ ...input, rotation: normalizedRotation });
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.diagnosticId)) {
    throw new Error("Plan failure diagnostic ID is invalid.");
  }

  const encodedRotation = typeof normalizedRotation === "string"
    ? normalizedRotation
    : encodeRotationKey(normalizedRotation);
  await ensurePrivateStorageBoundaries();
  const startedAt = new Date().toISOString();
  const suffix = `_${input.diagnosticId}`;
  const existingDir = (await runDirectories())
    .find((candidate) => path.basename(candidate).endsWith(suffix));
  if (existingDir) {
    const envelopePath = path.join(existingDir, "run-envelope.json");
    const stagedEnvelopePath = path.join(existingDir, "run-envelope.staged.json");
    const resultPath = path.join(existingDir, "result.json");
    const existingArtifact = existsSync(envelopePath)
      ? envelopePath
      : existsSync(stagedEnvelopePath)
        ? stagedEnvelopePath
        : existsSync(resultPath) ? resultPath : null;
    const snapshotDir = path.join(existingDir, "task-reproduction");
    const snapshotPaths = [
      path.join(snapshotDir, "layout.json"),
      path.join(snapshotDir, "operbox.json"),
      path.join(snapshotDir, "reproduction.json"),
      path.join(snapshotDir, "result.json"),
    ];
    if (snapshotPaths.every((filePath) => existsSync(filePath))) {
      return artifactDescriptor(input.diagnosticId, [
        ...(existingArtifact ? [existingArtifact] : []),
        ...snapshotPaths,
      ]);
    }

    const writeSnapshot = async (target: string) => Promise.all([
      writeJsonAtomic(path.join(target, "layout.json"), input.layout),
      writeJsonAtomic(path.join(target, "operbox.json"), input.operbox),
      writeJsonAtomic(path.join(target, "reproduction.json"), {
        version: 1,
        diagnosticId: input.diagnosticId,
        sourceName: input.sourceName ?? null,
        // 复现包只存字符串形式的换班方式，自定义时长编码成 custom_zb_16_8 / auto_16_8。
        rotation: encodedRotation,
        fiammettaEnabled: input.fiammettaEnable ?? true,
        supportCombinationsEnable: input.supportCombinationsEnable === true,
      }),
      writeJsonAtomic(path.join(target, "result.json"), {
        success: false,
        startedAt,
        durationMs: 0,
        error: diagnosticText(input.diagnosticReason) ?? input.errorCode,
        runId: input.diagnosticId,
      } satisfies PlanApiResponse),
    ]);
    if (existsSync(snapshotDir)) {
      await writeSnapshot(snapshotDir);
    } else {
      const stagingSnapshotDir = `${snapshotDir}.pending-${randomUUID()}`;
      await mkdir(stagingSnapshotDir);
      try {
        await writeSnapshot(stagingSnapshotDir);
        await rename(stagingSnapshotDir, snapshotDir);
      } catch (error) {
        await rm(stagingSnapshotDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
    return artifactDescriptor(input.diagnosticId, [
      ...(existingArtifact ? [existingArtifact] : []),
      ...snapshotPaths,
    ]);
  }

  const runDir = path.join(
    cliRunRoot,
    makeStampedDirName(startedAt, input.sourceName, input.diagnosticId),
  );
  const stagingDir = `${runDir}.pending-${randomUUID()}`;
  const layoutPath = path.join(stagingDir, "layout.json");
  const operboxPath = path.join(stagingDir, "operbox.json");
  const reproductionPath = path.join(stagingDir, "reproduction.json");
  const resultPath = path.join(stagingDir, "result.json");
  const ownerPath = path.join(stagingDir, "owner.json");
  const artifactPaths = [layoutPath, operboxPath, reproductionPath, resultPath];

  await mkdir(stagingDir);
  try {
    await Promise.all([
      writeJsonAtomic(layoutPath, input.layout),
      writeJsonAtomic(operboxPath, input.operbox),
      writeJsonAtomic(reproductionPath, {
        version: 1,
        diagnosticId: input.diagnosticId,
        sourceName: input.sourceName ?? null,
        rotation: encodedRotation,
        fiammettaEnabled: input.fiammettaEnable ?? true,
        supportCombinationsEnable: input.supportCombinationsEnable === true,
      }),
      writeJsonAtomic(resultPath, {
        success: false,
        startedAt,
        durationMs: 0,
        error: diagnosticText(input.diagnosticReason) ?? input.errorCode,
        runId: input.diagnosticId,
      } satisfies PlanApiResponse),
      ...(input.dataOwnerTag ? [
        writeJsonAtomic(ownerPath, {
          version: 1,
          ownerTag: input.dataOwnerTag,
          diagnosticId: input.diagnosticId,
          sourceName: input.sourceName ?? null,
          createdAt: startedAt,
        }, true),
      ] : []),
    ]);
    if (input.dataOwnerTag) artifactPaths.push(ownerPath);
    await rename(stagingDir, runDir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return artifactDescriptor(
    input.diagnosticId,
    artifactPaths.map((filePath) => path.join(runDir, path.basename(filePath))),
  );
}

export async function describePlanArtifact(result: PlanApiResponse): Promise<PrivateArtifactDescriptor | null> {
  const artifactPath = result.artifactEnvelopePath ?? result.resultPath;
  if (!result.runId || !artifactPath) return null;
  const resolved = path.resolve(/* turbopackIgnore: true */ artifactPath);
  const root = path.resolve(/* turbopackIgnore: true */ cliRunRoot);
  if (!isPrivateStorageChild(root, resolved)) return null;
  const direct = await artifactDescriptor(result.runId, [resolved]);
  if (direct) return direct;
  if (path.basename(resolved) === "run-envelope.json") {
    const staged = path.join(path.dirname(resolved), "run-envelope.staged.json");
    if (isPrivateStorageChild(root, staged)) {
      return artifactDescriptor(result.runId, [staged]);
    }
  }
  return null;
}

export async function promoteStagedPlanArtifact(result: PlanApiResponse): Promise<boolean> {
  if (!result.artifactEnvelopePath) return false;
  const resolved = path.resolve(/* turbopackIgnore: true */ result.artifactEnvelopePath);
  const root = path.resolve(/* turbopackIgnore: true */ cliRunRoot);
  if (!isPrivateStorageChild(root, resolved)) return false;
  const staged = path.join(path.dirname(resolved), "run-envelope.staged.json");
  try {
    await rename(staged, resolved);
    return true;
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") {
      return stat(resolved).then((details) => details.isFile(), () => false);
    }
    throw error;
  }
}

export async function discardStagedPlanArtifact(input: {
  diagnosticId?: string | null;
  runPath?: string | null;
}): Promise<void> {
  const root = path.resolve(/* turbopackIgnore: true */ cliRunRoot);
  if (input.runPath) {
    const resolved = path.resolve(/* turbopackIgnore: true */ input.runPath);
    if (isPrivateStorageChild(root, resolved)) {
      await rm(resolved, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (input.diagnosticId && /^[a-f0-9-]{36}$/i.test(input.diagnosticId)) {
    const suffix = `_${input.diagnosticId}`;
    const dirs = await runDirectories().catch(() => []);
    for (const dir of dirs) {
      if (path.basename(dir).endsWith(suffix) && isPrivateStorageChild(root, dir)) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}

type PlanRunEnvelope = {
  version: "plan-run-envelope-v1";
  diagnosticId: string;
  taskId?: string | null;
  attempt?: number | null;
  dataOwnerTag: string | null;
  result: PlanApiResponse;
};

function parsePlanRunEnvelope(value: unknown): PlanRunEnvelope {
  if (!isObject(value) || value.version !== "plan-run-envelope-v1" || typeof value.diagnosticId !== "string" || !isObject(value.result)) {
    throw new Error("Plan run envelope is invalid.");
  }
  return value as unknown as PlanRunEnvelope;
}

async function promoteStagedEnvelopeFile(stagedPath: string, targetPath: string): Promise<boolean> {
  try {
    await rename(stagedPath, targetPath);
    return true;
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") {
      return stat(targetPath).then((details) => details.isFile(), () => false);
    }
    throw error;
  }
}

export async function finalizePlanArtifactEnvelope(
  envelopePath: string,
  dependencies: PlanArtifactFinalizerDependencies = defaultPlanArtifactFinalizerDependencies,
): Promise<void> {
  const resolvedEnvelope = path.resolve(/* turbopackIgnore: true */ envelopePath);
  const root = path.resolve(/* turbopackIgnore: true */ cliRunRoot);
  if (!isPrivateStorageChild(root, resolvedEnvelope)) throw new Error("Plan run envelope is outside private storage.");
  const runDir = path.dirname(resolvedEnvelope);
  const stagedPath = path.join(runDir, "run-envelope.staged.json");
  if (!existsSync(resolvedEnvelope) && existsSync(stagedPath)) {
    await promoteStagedEnvelopeFile(stagedPath, resolvedEnvelope);
  }
  const envelope = parsePlanRunEnvelope(JSON.parse(await readFile(resolvedEnvelope, "utf-8")) as unknown);
  const { result } = envelope;
  const expandedMarkerPath = path.join(runDir, "artifact-expanded.json");
  if (!existsSync(expandedMarkerPath)) {
    const debug = result.debugBundle;
    const writes: Promise<unknown>[] = [
      writeJsonAtomic(path.join(runDir, "result.json"), result),
    ];
    if (debug) {
      writes.push(
        writeJsonAtomic(path.join(runDir, "debug-bundle.json"), debug),
        writeJsonAtomic(path.join(runDir, "layout.json"), debug.layout),
        writeJsonAtomic(path.join(runDir, "operbox.json"), debug.operbox),
        writeTextAtomic(path.join(runDir, "stdout.txt"), debug.stdout),
        writeTextAtomic(path.join(runDir, "stderr.txt"), debug.stderr),
        writeTextAtomic(path.join(runDir, "command.txt"), debug.command),
      );
      if (debug.profileJson) writes.push(writeJsonAtomic(path.join(runDir, "profile.json"), debug.profileJson));
      if (debug.scheduleJson) writes.push(writeJsonAtomic(path.join(runDir, "schedule.json"), debug.scheduleJson));
      if (debug.maaJson) writes.push(writeJsonAtomic(path.join(runDir, "maa.json"), debug.maaJson));
      if (debug.serveRequest) {
        writes.push(
          writeJsonAtomic(path.join(runDir, "serve-request.json"), debug.serveRequest),
          writeTextAtomic(path.join(runDir, "serve-request.jsonl"), `${JSON.stringify(debug.serveRequest)}\n`),
        );
      }
      if (debug.serveResponse) writes.push(writeJsonAtomic(path.join(runDir, "serve-response.json"), debug.serveResponse));
    }
    if (envelope.dataOwnerTag) {
      writes.push(writeJsonAtomic(path.join(runDir, "owner.json"), {
        version: 1,
        ownerTag: envelope.dataOwnerTag,
        diagnosticId: envelope.diagnosticId,
        sourceName: debug?.inputSummary.sourceName ?? null,
        createdAt: result.startedAt ?? new Date().toISOString(),
      }));
    }
    await Promise.all(writes);
    await writeJsonAtomic(expandedMarkerPath, {
      version: 1,
      diagnosticId: envelope.diagnosticId,
      expandedAt: new Date().toISOString(),
    }, true);
  }
  const finalizedAt = new Date();
  const artifactRecorded = await dependencies.updateArtifact({
    diagnosticId: envelope.diagnosticId,
    status: "complete",
    artifact: await artifactDescriptor(envelope.diagnosticId, [resolvedEnvelope]),
    finalizedAt,
  });
  if (artifactRecorded !== "updated" && artifactRecorded !== "already_complete") {
    throw new PlanArtifactPersistenceError(artifactRecorded);
  }
  await writeJsonAtomic(path.join(runDir, "artifact-finalized.json"), {
    version: 1,
    diagnosticId: envelope.diagnosticId,
    finalizedAt: finalizedAt.toISOString(),
  }, true);
}

function settleArtifactFinalizerIdle() {
  if (
    artifactFinalizerState.running !== 0
    || artifactFinalizerState.queue.length !== 0
    || artifactFinalizerState.retryTimers.size !== 0
  ) return;
  for (const resolve of artifactFinalizerState.idleWaiters) resolve();
  artifactFinalizerState.idleWaiters.clear();
}

function schedulePlanArtifactRetry(
  envelopePath: string,
  attempt: number,
  delayMs: number,
  dependencies: PlanArtifactFinalizerDependencies,
) {
  const timer = setTimeout(() => {
    artifactFinalizerState.retryTimers.delete(envelopePath);
    artifactFinalizerState.queue.push({ envelopePath, attempt, dependencies });
    pumpArtifactFinalizers();
  }, delayMs);
  timer.unref();
  artifactFinalizerState.retryTimers.set(envelopePath, timer);
}

function pumpArtifactFinalizers() {
  while (
    artifactFinalizerState.running < PLAN_ARTIFACT_FINALIZER_CONCURRENCY
    && artifactFinalizerState.queue.length > 0
  ) {
    const item = artifactFinalizerState.queue.shift();
    if (!item) break;
    const { envelopePath, attempt, dependencies } = item;
    artifactFinalizerState.running += 1;
    let retryScheduled = false;
    void finalizePlanArtifactEnvelope(envelopePath, dependencies)
      .catch(async (error) => {
        const retryDelayMs = dependencies.retryMs[attempt];
        retryScheduled = retryDelayMs !== undefined;
        console.error(JSON.stringify({
          level: "error",
          event: "plan_artifact_finalization_failed",
          envelopePath,
          attempt: attempt + 1,
          retryDelayMs: retryDelayMs ?? null,
          message: error instanceof Error ? error.message : String(error),
        }));
        const stagedPath = path.join(path.dirname(envelopePath), "run-envelope.staged.json");
        const activeEnvelopePath = existsSync(envelopePath)
          ? envelopePath
          : existsSync(stagedPath) ? stagedPath : null;
        if (!activeEnvelopePath) {
          retryScheduled = false;
          return;
        }
        let envelope: PlanRunEnvelope;
        try {
          envelope = parsePlanRunEnvelope(await readJsonIfExists(activeEnvelopePath));
        } catch {
          retryScheduled = false;
          const quarantined = await writeJsonAtomic(path.join(path.dirname(envelopePath), "artifact-failed.json"), {
            version: 1,
            diagnosticId: null,
            failedAt: new Date().toISOString(),
            reason: "invalid-envelope",
          }, true).then(() => true, () => false);
          if (!quarantined) {
            retryScheduled = true;
            schedulePlanArtifactRetry(envelopePath, attempt, dependencies.slowRetryMs, dependencies);
          }
          return;
        }
        let envelopeAgeMs: number;
        try {
          const details = await stat(activeEnvelopePath);
          const createdAt = timestampMs(envelope.result.startedAt) ?? filesystemCreatedAtMs(details);
          envelopeAgeMs = Math.max(0, dependencies.now() - createdAt);
        } catch {
          retryScheduled = false;
          return;
        }
        const writeFailureMarker = async (reason?: "missing-run-record" | "retention-exceeded") =>
          writeJsonAtomic(path.join(path.dirname(envelopePath), "artifact-failed.json"), {
            version: 1,
            diagnosticId: envelope.diagnosticId,
            failedAt: new Date(dependencies.now()).toISOString(),
            ...(reason ? { reason } : {}),
          }, true).then(() => true, () => false);
        if (envelopeAgeMs >= dependencies.retentionMs) {
          retryScheduled = !(await writeFailureMarker("retention-exceeded"));
          if (retryScheduled) {
            schedulePlanArtifactRetry(envelopePath, attempt, dependencies.slowRetryMs, dependencies);
          }
          return;
        }
        if (error instanceof PlanArtifactPersistenceError && error.reason === "missing") {
          if (envelopeAgeMs >= dependencies.missingRunGraceMs) {
            retryScheduled = !(await writeFailureMarker("missing-run-record"));
            if (retryScheduled) {
              schedulePlanArtifactRetry(envelopePath, attempt, dependencies.slowRetryMs, dependencies);
            }
            return;
          }
          retryScheduled = true;
          schedulePlanArtifactRetry(
            envelopePath,
            retryDelayMs === undefined ? attempt : attempt + 1,
            retryDelayMs ?? dependencies.slowRetryMs,
            dependencies,
          );
          return;
        }
        if (error instanceof PlanArtifactPersistenceError && error.reason === "unavailable") {
          retryScheduled = true;
          schedulePlanArtifactRetry(
            envelopePath,
            retryDelayMs === undefined ? attempt : attempt + 1,
            retryDelayMs ?? dependencies.slowRetryMs,
            dependencies,
          );
          return;
        }
        if (retryDelayMs === undefined) {
          const failureRecorded = await dependencies.updateArtifact({
            diagnosticId: envelope.diagnosticId,
            status: "failed",
          });
          if (failureRecorded === "already_complete") {
            const markerWritten = await writeJsonAtomic(path.join(path.dirname(envelopePath), "artifact-finalized.json"), {
              version: 1,
              diagnosticId: envelope.diagnosticId,
              finalizedAt: new Date(dependencies.now()).toISOString(),
            }, true).then(() => true, () => false);
            if (markerWritten) return;
          }
          if (failureRecorded === "updated") {
            const markerWritten = await writeFailureMarker();
            if (markerWritten) return;
          }
          retryScheduled = true;
          schedulePlanArtifactRetry(envelopePath, attempt, dependencies.slowRetryMs, dependencies);
          return;
        }
        schedulePlanArtifactRetry(envelopePath, attempt + 1, retryDelayMs, dependencies);
      })
      .finally(() => {
        artifactFinalizerState.running -= 1;
        if (!retryScheduled) artifactFinalizerState.queued.delete(envelopePath);
        pumpArtifactFinalizers();
        settleArtifactFinalizerIdle();
      });
  }
  settleArtifactFinalizerIdle();
}

function enqueuePlanArtifactEnvelope(
  envelopePath: string,
  dependencies: PlanArtifactFinalizerDependencies = defaultPlanArtifactFinalizerDependencies,
) {
  const resolved = path.resolve(/* turbopackIgnore: true */ envelopePath);
  if (artifactFinalizerState.queued.has(resolved)) return;
  artifactFinalizerState.queued.add(resolved);
  artifactFinalizerState.queue.push({ envelopePath: resolved, attempt: 0, dependencies });
  pumpArtifactFinalizers();
}

export function enqueuePlanArtifactFinalization(result: PlanApiResponse): boolean {
  if (!result.artifactEnvelopePath) return false;
  enqueuePlanArtifactEnvelope(result.artifactEnvelopePath);
  return true;
}

type ResumeArtifactDependencies = Partial<PlanArtifactFinalizerDependencies> & {
  findPlanRun?: typeof findPlanRunRecord;
  inspectTaskAttempt?: typeof inspectPlanTaskAttemptForStagedCleanup;
  stagedOrphanGraceMs?: number;
  signal?: AbortSignal;
};

export async function resumePendingPlanArtifactFinalizations(
  dependencyOverrides: ResumeArtifactDependencies = {},
): Promise<number> {
  const signal = dependencyOverrides.signal;
  if (signal?.aborted) return 0;
  const dependencies = { ...defaultPlanArtifactFinalizerDependencies, ...dependencyOverrides };
  const lookupPlanRun = dependencyOverrides.findPlanRun ?? findPlanRunRecord;
  const inspectTaskAttempt = dependencyOverrides.inspectTaskAttempt ?? inspectPlanTaskAttemptForStagedCleanup;
  const stagedOrphanGraceMs = dependencyOverrides.stagedOrphanGraceMs ?? 60_000;
  await mkdir(cliRunRoot, { recursive: true });
  if (signal?.aborted) return 0;
  const entries = await readdir(cliRunRoot, { withFileTypes: true });
  let resumed = 0;
  const directories = entries.filter((entry) => entry.isDirectory());
  const batchSize = 64;
  for (let offset = 0; offset < directories.length; offset += batchSize) {
    if (signal?.aborted) break;
    const envelopePaths = await Promise.all(
      directories.slice(offset, offset + batchSize).map(async (entry) => {
        try {
          if (signal?.aborted) return null;
          const runDir = path.join(cliRunRoot, entry.name);
          const files = new Set(await readdir(runDir).catch(() => []));
          if (signal?.aborted) return null;
          if (
            files.has("artifact-finalized.json")
            || files.has("artifact-failed.json")
          ) return null;
          if (files.has("run-envelope.json")) {
            return path.join(runDir, "run-envelope.json");
          }
          if (files.has("run-envelope.staged.json")) {
            const stagedPath = path.join(runDir, "run-envelope.staged.json");
            const targetPath = path.join(runDir, "run-envelope.json");
            const stagedEnvelope = await readJsonIfExists(stagedPath);
            if (signal?.aborted) return null;
            if (!isObject(stagedEnvelope) || typeof stagedEnvelope.diagnosticId !== "string") {
              return null;
            }
            const hasTaskTag = typeof stagedEnvelope.taskId === "string" || typeof stagedEnvelope.attempt === "number";
            if (hasTaskTag) {
              const cleanupSafety = await inspectTaskAttempt({
                taskId: typeof stagedEnvelope.taskId === "string" ? stagedEnvelope.taskId : null,
                attempt: typeof stagedEnvelope.attempt === "number" ? stagedEnvelope.attempt : null,
                diagnosticId: stagedEnvelope.diagnosticId,
                signal,
              });
              if (signal?.aborted) return null;
              if (cleanupSafety === "committed_run") {
                const promoted = await promoteStagedEnvelopeFile(stagedPath, targetPath);
                return promoted ? targetPath : null;
              }
              if (cleanupSafety !== "safe_to_prune") {
                return null;
              }
              const details = await stat(stagedPath).catch(() => null);
              if (signal?.aborted) return null;
              if (details && dependencies.now() - details.mtimeMs >= stagedOrphanGraceMs) {
                await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
              }
              return null;
            }
            const committedRun = await lookupPlanRun(stagedEnvelope.diagnosticId, { signal }).catch(() => undefined);
            if (signal?.aborted) return null;
            if (committedRun) {
              const promoted = await promoteStagedEnvelopeFile(stagedPath, targetPath);
              return promoted ? targetPath : null;
            }
            // 无任务标签且暂未查到 plan_run：不凭年龄直接删除，交由后续扫描或独立 30 天留存策略处理。
            return null;
          }
          return null;
        } catch (error) {
          console.error(JSON.stringify({
            level: "error",
            event: "plan_artifact_resume_dir_failed",
            directory: entry.name,
            message: error instanceof Error ? error.message : String(error),
          }));
          return null;
        }
      }),
    );
    if (signal?.aborted) break;
    for (const envelopePath of envelopePaths) {
      if (signal?.aborted) break;
      if (!envelopePath) continue;
      enqueuePlanArtifactEnvelope(envelopePath, dependencies);
      resumed += 1;
    }
  }
  return resumed;
}

export async function waitForPlanArtifactFinalizers(timeoutMs: number): Promise<boolean> {
  if (
    artifactFinalizerState.running === 0
    && artifactFinalizerState.queue.length === 0
    && artifactFinalizerState.retryTimers.size === 0
  ) return true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let resolveIdle: (() => void) | undefined;
  const idle = new Promise<true>((resolve) => {
    resolveIdle = () => resolve(true);
    artifactFinalizerState.idleWaiters.add(resolveIdle);
  });
  const expired = new Promise<false>((resolve) => {
    timeout = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
  });
  const result = await Promise.race([idle, expired]);
  if (timeout) clearTimeout(timeout);
  if (resolveIdle) artifactFinalizerState.idleWaiters.delete(resolveIdle);
  return result;
}

export async function runPlan(
  body: unknown,
  options: {
    serveLane?: number;
    deferArtifacts?: boolean;
    stageForCommit?: boolean;
    taskId?: string;
    attempt?: number;
    runId?: string;
    verifiedSolver?: PlanCacheSolverIdentity | null;
    clientJobKey?: string;
    signal?: AbortSignal;
    onJobSubmitted?: (jobId: string) => void | Promise<void>;
    onIdentityMismatch?: (jobId: string) => void;
  } = {},
): Promise<PlanApiResponse> {
  let runDir = "";
  let ephemeralRunDir = "";
  let resultPath = "";
  let artifactEnvelopePath = "";
  let writeEnvelopePath = "";
  let runId = "";
  let runDataOwnerTag: string | null = null;
  let deferArtifacts = false;
  let solverStartedAt: string | undefined;
  let solverFinishedAt: string | undefined;
  let solver: PlanCacheSolverIdentity | undefined;
  const fallbackUsed = false;
  const solverAttempts: NonNullable<PlanApiResponse["solverAttempts"]> = [];
  const startedAt = new Date().toISOString();
  const start = performance.now();

  try {
    // Record retention is housekeeping. A corrupt legacy record must not block planning.
    void maintainPrivateRecordsIfDue().catch(() => undefined);
    assertPlanBody(body);
    runDataOwnerTag = body.dataOwnerTag ?? null;

    runId = options.runId && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(options.runId)
      ? options.runId
      : randomUUID();
    runDir = path.join(cliRunRoot, makeStampedDirName(startedAt, body.sourceName, runId));
    try {
      await mkdir(runDir, { recursive: true });
    } catch {
      ephemeralRunDir = await mkdtemp(path.join(tmpdir(), "arknights-infra-run-"));
      runDir = ephemeralRunDir;
    }
    // A temporary fallback directory is deleted before returning, so it cannot
    // provide a durable envelope for the asynchronous finalizer.
    deferArtifacts = Boolean(options.deferArtifacts && !ephemeralRunDir);
    if (body.dataOwnerTag) {
      // Keep the ownership marker compatible with the previous release so a
      // rollback can still delete a pending deferred Skland artifact.
      await writeJsonAtomic(path.join(runDir, "owner.json"), {
        version: 1,
        ownerTag: body.dataOwnerTag,
        diagnosticId: runId,
        sourceName: body.sourceName ?? null,
        createdAt: startedAt,
      }, true);
    }

    const layoutPath = path.join(runDir, "layout.json");
    const operboxPath = path.join(runDir, "operbox.json");
    const profilePath = path.join(runDir, "profile.json");
    const schedulePath = path.join(runDir, "schedule.json");
    const debugBundlePath = path.join(runDir, "debug-bundle.json");
    const stdoutPath = path.join(runDir, "stdout.txt");
    const stderrPath = path.join(runDir, "stderr.txt");
    const commandPath = path.join(runDir, "command.txt");
    const serveRequestPath = path.join(runDir, "serve-request.json");
    const serveRequestLinePath = path.join(runDir, "serve-request.jsonl");
    const serveResponsePath = path.join(runDir, "serve-response.json");
    const reproductionPath = path.join(runDir, "reproduction.json");
    resultPath = path.join(runDir, "result.json");
    artifactEnvelopePath = path.join(runDir, "run-envelope.json");
    writeEnvelopePath = options.stageForCommit ? path.join(runDir, "run-envelope.staged.json") : artifactEnvelopePath;

    // Keep the cache identity and actual solver request on the exact same effective input.
    body.operbox = normalizeSolverOperbox(body.operbox);
    if (body.operbox.length === 0) {
      throw new PublicApiError("AIC-BOX-1101", {
        fieldErrors: [{
          path: "operbox",
          code: "invalid_operbox",
          message: "干员数据中没有已拥有的干员，无法生成排班。",
        }],
      });
    }

    await writeJson(layoutPath, body.layout);
    await writeJson(operboxPath, body.operbox);
    await writeJson(reproductionPath, {
      version: 1,
      diagnosticId: runId,
      sourceName: body.sourceName ?? null,
      rotation: encodeRotationKey(body.rotation),
      fiammettaEnabled: body.fiammettaEnable ?? true,
      supportCombinationsEnable: body.supportCombinationsEnable === true,
    });

    const backendConfigured = (() => {
      try {
        return isHttpSolverBackendConfigured();
      } catch (error) {
        throw new PublicApiError("AIC-PLAN-3001", { cause: error });
      }
    })();
    if (!backendConfigured) {
      throw new PublicApiError("AIC-PLAN-3001", {
        message: "求解器 HTTP 后端未配置，请设置 INFRA_SOLVER_URL。",
      });
    }

    let solveResponse: SolveResponse;
    let httpElapsedMs = 0;
    let responseIdentity: SolverResponseIdentity;
    const solveRequest: SolveRequest = {
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      labels: {
        layout: body.layout.template ?? "当前布局",
        ...(body.sourceName ? { operbox: body.sourceName } : {}),
      },
      layout: toContractBlueprint(body.layout),
      operbox: body.operbox.map(projectSolverOperboxEntry),
      options: {
        rotation: body.rotation as ContractRotationPreset | ContractRotationTopologySpec,
        fiammetta_enable: body.fiammettaEnable ?? true,
        ...(body.supportCombinationsEnable === true ? { support_combinations_enable: true } : {}),
        top: 1,
      },
    };
    solverStartedAt = new Date().toISOString();
    try {
      const httpClient = createSolverHttpClient({ defaultTimeoutMs: timeoutMs });
      if (!options.verifiedSolver) {
        const capabilities = await httpClient.capabilities({ signal: options.signal });
        rememberSolverFeatures(identityScopeKey(), capabilities.features);
        const readiness = inspectHttpSolverReadiness(capabilities, process.env.INFRA_CLI_EXPECTED_SHA256);
        if (!readiness.ready) {
          throw new PublicApiError("AIC-PLAN-3001", {
            message: `求解器后端版本不兼容：${readiness.reason ?? "unknown"}`,
          });
        }
      }
      if (options.clientJobKey) {
        const parsedJobKey = parseClientJobKey(options.clientJobKey);
        const jobResult = await httpClient.runJobAndWait({
          clientJobKey: options.clientJobKey,
          expectedTaskId: parsedJobKey?.taskId,
          expectedAttempt: parsedJobKey?.attempt,
          request: solveRequest,
          timeoutMs,
          signal: options.signal,
          onSubmitted: (job) => options.onJobSubmitted?.(job.job_id),
          onIdentityMismatch: options.onIdentityMismatch,
        });
        solveResponse = jobResult.response;
        httpElapsedMs = jobResult.elapsedMs;
        responseIdentity = jobResult.identity;
      } else {
        const syncResult = await httpClient.solve(solveRequest, {
          timeoutMs,
          signal: options.signal,
        });
        solveResponse = syncResult.response;
        httpElapsedMs = syncResult.elapsedMs;
        responseIdentity = syncResult.identity;
      }
      const expectedShaRaw = process.env.INFRA_CLI_EXPECTED_SHA256?.trim();
      const normalizedActualSha = normalizeSha256(responseIdentity.solverExecutableSha256);
      if (expectedShaRaw) {
        const expectedSha = normalizeSha256(expectedShaRaw);
        if (!expectedSha || !normalizedActualSha || normalizedActualSha !== expectedSha) {
          throw new PublicApiError("AIC-PLAN-3001", {
            message: responseIdentity.solverExecutableSha256
              ? "求解器执行响应指纹与部署预期不一致。"
              : "求解器执行响应缺少部署指纹头。",
          });
        }
      }
      if (normalizedActualSha && responseIdentity.dataFingerprint) {
        const boundObservation: PlanCacheSolverIdentity = {
          contract_version: SOLVER_HTTP_CONTRACT_VERSION,
          protocol_version: HTTP_CACHE_PROTOCOL_VERSION,
          plan_schema_version: HTTP_CACHE_PLAN_SCHEMA_VERSION,
          plan_contract_sha256: null,
          solver_executable_sha256: normalizedActualSha,
          data_fingerprint: responseIdentity.dataFingerprint,
          observed_at: new Date().toISOString(),
        };
        solver = boundObservation;
        cachedPlanCacheSolverIdentity = {
          scopeKey: identityScopeKey(),
          value: boundObservation,
          expiresAt: Date.now() + PLAN_CACHE_HTTP_SYNC_IDENTITY_TTL_MS,
        };
      } else {
        // Response did not prove complete non-empty executor identity: return result, skip cache publish.
        solver = undefined;
      }
    } catch (error) {
      throw mapSolverHttpErrorToPublicApiError(error);
    } finally {
      solverFinishedAt = new Date().toISOString();
    }

    let profileJson: SolveResponse["profile"] | undefined;
    let scheduleJson: SolveResponse["schedule"] | undefined;
    let trainingAdviceJson: SolveResponse["training_advice"] | undefined;
    let responseValidationError: string | undefined;

    if (solveResponse.error || !solveResponse.profile || !solveResponse.schedule) {
      responseValidationError = solveResponse.error?.message ?? "求解器后端未返回完整排班结果。";
    } else {
      assertCompleteSolverOutput(solveResponse, body.rotation);
      profileJson = solveResponse.profile;
      scheduleJson = solveResponse.schedule;
      trainingAdviceJson = solveResponse.training_advice;
      if (!deferArtifacts && profileJson) await writeJson(profilePath, profileJson);
      if (!deferArtifacts && scheduleJson) await writeJson(schedulePath, scheduleJson);
    }

    const serveRequestEnvelope = {
      id: 1,
      method: options.clientJobKey ? "http.jobs" : "http.solve",
      params: solveRequest,
    };
    const serveResponseEnvelope = {
      ok: !responseValidationError,
      elapsed_ms: httpElapsedMs,
      result: solveResponse,
    };
    const solverDurationMs = Math.max(0, Math.round(httpElapsedMs));
    const durationMs = Math.round(performance.now() - start);
    const command = options.clientJobKey ? "infra-cli http-serve POST /v1/jobs" : "infra-cli http-serve POST /v1/solve";
    if (!deferArtifacts) {
      await writeFile(commandPath, command, "utf-8");
      await writeJson(serveRequestPath, serveRequestEnvelope);
      await writeFile(serveRequestLinePath, `${JSON.stringify(serveRequestEnvelope)}\n`, "utf-8");
      await writeJson(serveResponsePath, serveResponseEnvelope);
      await writeFile(stdoutPath, "", "utf-8");
      await writeFile(stderrPath, "", "utf-8");
    }

    const success = serveResponseEnvelope.ok === true && Boolean(profileJson) && Boolean(scheduleJson);
    const debugBundle: DebugBundle = {
      version: "http-v1-shifts-v1",
      startedAt,
      durationMs,
      solverDurationMs,
      solverStartedAt,
      solverFinishedAt,
      cliPath: "",
      command,
      exitCode: success ? 0 : null,
      signal: null,
      inputSummary: {
        layoutRooms: Array.isArray(body.layout.rooms) ? body.layout.rooms.length : null,
        operboxCount: body.operbox.length,
        sourceName: body.sourceName ?? null,
      },
      layout: body.layout,
      operbox: body.operbox,
      profileJson: profileJson as DebugBundle["profileJson"],
      scheduleJson: scheduleJson ?? undefined,
      solver,
      serveRequest: serveRequestEnvelope,
      serveResponse: serveResponseEnvelope,
      stdout: "",
      stderr: "",
      savedFiles: ephemeralRunDir ? undefined : {
        runDir: path.relative(repoRoot, runDir),
        layout: path.relative(repoRoot, layoutPath),
        operbox: path.relative(repoRoot, operboxPath),
        profile: profileJson ? path.relative(repoRoot, profilePath) : undefined,
        schedule: scheduleJson ? path.relative(repoRoot, schedulePath) : undefined,
        debugBundle: path.relative(repoRoot, debugBundlePath),
        stdout: path.relative(repoRoot, stdoutPath),
        stderr: path.relative(repoRoot, stderrPath),
        command: path.relative(repoRoot, commandPath),
        serveRequest: path.relative(repoRoot, serveRequestPath),
        serveRequestLine: path.relative(repoRoot, serveRequestLinePath),
        serveResponse: path.relative(repoRoot, serveResponsePath),
        result: path.relative(repoRoot, resultPath),
      },
    };
    if (!deferArtifacts) await writeJson(debugBundlePath, debugBundle);

    const resultPayload: PlanApiResponse = {
      success,
      contractVersion: SOLVER_HTTP_CONTRACT_VERSION,
      startedAt,
      durationMs,
      solverDurationMs,
      solverStartedAt,
      solverFinishedAt,
      cliPath: "",
      command,
      exitCode: success ? 0 : null,
      signal: null,
      stdout: "",
      stderr: "",
      profileJson: profileJson ?? undefined,
      scheduleJson: scheduleJson ?? undefined,
      trainingAdviceJson: trainingAdviceJson ?? undefined,
      solver,
      debugBundle,
      runId,
      runPath: runDir,
      relativeRunPath: path.relative(repoRoot, runDir),
      resultPath,
      relativeResultPath: path.relative(repoRoot, resultPath),
      artifactEnvelopePath: deferArtifacts ? artifactEnvelopePath : undefined,
      relativeArtifactEnvelopePath: deferArtifacts ? path.relative(repoRoot, artifactEnvelopePath) : undefined,
      error: success
        ? undefined
        : responseValidationError ??
          formatPlanFailure({
            layout: body.layout,
            response: serveResponseEnvelope,
            stderr: "",
          }),
    };
    if (deferArtifacts) {
      await writeJsonAtomic(writeEnvelopePath, {
        version: "plan-run-envelope-v1",
        diagnosticId: runId,
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        ...(options.attempt !== undefined ? { attempt: options.attempt } : {}),
        dataOwnerTag: body.dataOwnerTag ?? null,
        result: resultPayload,
      }, true);
    } else {
      await writeJson(resultPath, resultPayload);
    }

    return resultPayload;
  } catch (error) {
    // 显式的 API 校验错误（如空 box 或 HTTP 超时/中止）清理未提交临时目录后透传。
    if (error instanceof PublicApiError) {
      if (runDir && !ephemeralRunDir) {
        await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
    const errorPayload: PlanApiResponse = {
      success: false,
      fallbackUsed,
      solverAttempts,
      startedAt,
      durationMs: Math.max(0, Math.round(performance.now() - start)),
      solverStartedAt,
      solverFinishedAt,
      solver,
      error: error instanceof Error ? error.message : String(error),
      runId: runId || undefined,
      runPath: runDir || undefined,
      relativeRunPath: runDir ? path.relative(repoRoot, runDir) : undefined,
      resultPath: resultPath || undefined,
      relativeResultPath: resultPath ? path.relative(repoRoot, resultPath) : undefined,
    };
    if (resultPath) {
      if (deferArtifacts && writeEnvelopePath && artifactEnvelopePath) {
        const deferredErrorPayload: PlanApiResponse = {
          ...errorPayload,
          artifactEnvelopePath,
          relativeArtifactEnvelopePath: path.relative(repoRoot, artifactEnvelopePath),
        };
        const envelopeWritten = await writeJsonAtomic(writeEnvelopePath, {
          version: "plan-run-envelope-v1",
          diagnosticId: runId,
          ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
          ...(options.attempt !== undefined ? { attempt: options.attempt } : {}),
          dataOwnerTag: runDataOwnerTag,
          result: deferredErrorPayload,
        }, true).then(() => true, () => false);
        if (envelopeWritten) return deferredErrorPayload;
      } else {
        await writeJson(resultPath, errorPayload);
      }
    }
    return errorPayload;
  } finally {
    if (ephemeralRunDir) await rm(ephemeralRunDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function cancelSolverBackendJob(
  jobId: string,
  expectedIdentity?: { clientJobKey: string; taskId?: string; attempt?: number },
): Promise<void> {
  if (!isHttpSolverBackendConfigured()) return;
  await createSolverHttpClient({ defaultTimeoutMs: 5_000 })
    .cancelJob(jobId, expectedIdentity ? { expectedIdentity } : undefined)
    .catch(() => undefined);
}

export async function evaluateManualScheduleWithBackend(
  request: ManualEvaluateRequest,
  options: { signal?: AbortSignal } = {},
): Promise<ManualEvaluateResponse> {
  try {
    if (!isHttpSolverBackendConfigured()) {
      throw new PublicApiError("AIC-PLAN-3001", { message: "手动排班计算后端服务未配置，请稍后重试。" });
    }
    const httpClient = createSolverHttpClient({ defaultTimeoutMs: 30_000 });
    const baseRequest: ManualEvaluateRequest = {
      ...request,
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      layout: toContractBlueprint(request.layout as unknown as BaseBlueprint),
      operbox: Array.isArray(request.operbox)
        ? request.operbox.map((entry) => projectSolverOperboxEntry(entry as OperBoxEntry))
        : [],
    };
    const sanitizedRequest = baseRequest.dorm_slot_locks?.length
      ? prepareDormSlotLocksForSolver(
          baseRequest,
          await resolveSolverCapabilitiesFeatures(httpClient, options.signal),
          { stripScheduleModeWhenUnsupported: false },
        )
      : baseRequest;
    const response = await httpClient.evaluateManual(sanitizedRequest, { timeoutMs: 30_000, signal: options.signal });
    try {
      assertValidManualEvaluateResponse(response, request.mode);
    } catch (validationError) {
      throw new SolverHttpError({
        message: validationError instanceof Error ? validationError.message : "Manual evaluate response is invalid.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
        cause: validationError,
      });
    }
    return response;
  } catch (error) {
    throw mapSolverHttpErrorToPublicApiError(error);
  }
}

export async function simulateMoodWithBackend(
  request: MoodSimulateRequest,
  options: { signal?: AbortSignal } = {},
): Promise<MoodSimulateV2Response> {
  try {
    if (!isHttpSolverBackendConfigured()) {
      throw new PublicApiError("AIC-PLAN-3001", { message: "心情模拟后端服务未配置，请稍后重试。" });
    }
    const httpClient = createSolverHttpClient({ defaultTimeoutMs: 30_000 });
    const features = await resolveSolverCapabilitiesFeatures(httpClient, options.signal);
    const baseRequest: MoodSimulateRequest = {
      ...request,
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      layout: toContractBlueprint(request.layout as unknown as BaseBlueprint),
      operbox: Array.isArray(request.operbox)
        ? request.operbox.map((entry) => projectSolverOperboxEntry(entry as OperBoxEntry))
        : [],
    };
    const sanitizedRequest = prepareDormSlotLocksForSolver(baseRequest, features, {
      stripScheduleModeWhenUnsupported: true,
    });
    const response = await httpClient.simulateMood(sanitizedRequest, {
      timeoutMs: 30_000,
      signal: options.signal,
      preferV2: features.has(SOLVER_FEATURE_MOOD_V2),
    });
    if (options.signal?.aborted) {
      throw new SolverHttpError({
        message: "Solver backend request was aborted.",
        status: 499,
        code: "ABORTED",
        retryable: false,
      });
    }
    try {
      return validateAndProjectMoodSimulateToV2(response, request.input_version ?? undefined);
    } catch (validationError) {
      throw new SolverHttpError({
        message: validationError instanceof Error ? validationError.message : "Mood simulate response is invalid.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
        cause: validationError,
      });
    }
  } catch (error) {
    throw mapSolverHttpErrorToPublicApiError(error);
  }
}

export async function importScheduleWithBackend(
  request: ScheduleImportRequest,
  options: { signal?: AbortSignal } = {},
): Promise<ScheduleImportResponse> {
  try {
    if (!isHttpSolverBackendConfigured()) {
      throw new PublicApiError("AIC-PLAN-3001", { message: "排班导入后端服务未配置，请稍后重试。" });
    }
    const httpClient = createSolverHttpClient({ defaultTimeoutMs: 30_000 });
    const sanitizedRequest: ScheduleImportRequest = {
      ...request,
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      ...(request.current_layout ? { current_layout: toContractBlueprint(request.current_layout as unknown as BaseBlueprint) } : {}),
      ...(Array.isArray(request.operbox)
        ? { operbox: request.operbox.map((entry) => projectSolverOperboxEntry(entry as OperBoxEntry)) }
        : {}),
    };
    const response = await httpClient.importSchedule(sanitizedRequest, { timeoutMs: 30_000, signal: options.signal });
    try {
      assertValidScheduleImportResponse(response);
    } catch (validationError) {
      throw new SolverHttpError({
        message: validationError instanceof Error ? validationError.message : "Schedule import response is invalid.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
        cause: validationError,
      });
    }
    return response;
  } catch (error) {
    throw mapSolverHttpErrorToPublicApiError(error);
  }
}

export async function exportScheduleWithBackend(
  request: ScheduleExportRequest,
  options: { signal?: AbortSignal } = {},
): Promise<ScheduleExportResponse> {
  try {
    if (!isHttpSolverBackendConfigured()) {
      throw new PublicApiError("AIC-PLAN-3001", { message: "排班导出后端服务未配置，请稍后重试。" });
    }
    const httpClient = createSolverHttpClient({ defaultTimeoutMs: 30_000 });
    const baseRequest: ScheduleExportRequest = {
      ...request,
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      layout: toContractBlueprint(request.layout as unknown as BaseBlueprint),
    };
    const sanitizedRequest = baseRequest.dorm_slot_locks?.length
      ? prepareDormSlotLocksForSolver(
          baseRequest,
          await resolveSolverCapabilitiesFeatures(httpClient, options.signal),
          { stripScheduleModeWhenUnsupported: false },
        )
      : baseRequest;
    const response = await httpClient.exportSchedule(sanitizedRequest, { timeoutMs: 30_000, signal: options.signal });
    try {
      assertValidScheduleExportResponse(response, request.target_format);
    } catch (validationError) {
      throw new SolverHttpError({
        message: validationError instanceof Error ? validationError.message : "Schedule export response is invalid.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
        cause: validationError,
      });
    }
    return response;
  } catch (error) {
    throw mapSolverHttpErrorToPublicApiError(error);
  }
}

export async function listOpsRecords() {
  const databaseReads = isBusinessDatabaseReadEnabled();
  const recordsPromise = (async () => {
    if (databaseReads) {
      try {
        const [feedbackRecords, runRecords] = await Promise.all([
          queryBusinessRecords({ kind: "feedback", limit: 100 }),
          queryBusinessRecords({ kind: "runs", limit: 100 }),
        ]);
        return { feedbackRecords, runRecords };
      } catch (error) {
        if (!isBusinessFileFallbackEnabled()) throw error;
      }
    }
    const [feedbackRecords, runRecords] = await Promise.all([
      listStoredRecords(feedbackRoot, "meta.json", "issue.json"),
      listStoredRecords(cliRunRoot, "result.json", "debug-bundle.json"),
    ]);
    return { feedbackRecords, runRecords };
  })();
  const [{ feedbackRecords, runRecords }, releases, health, storage] = await Promise.all([
    recordsPromise,
    listCliReleases(),
    getHealth(),
    getOpsStorageStats(),
  ]);
  const feedback = databaseReads && "items" in feedbackRecords
    ? feedbackRecords.items.map((data) => ({ id: "id" in data ? String(data.id) : "", data, ops: { status: "status" in data ? data.status : null, note: "adminNote" in data ? data.adminNote : null } }))
    : feedbackRecords;
  const runs = databaseReads && "items" in runRecords
    ? runRecords.items.map((data) => ({ id: "diagnosticId" in data ? String(data.diagnosticId) : "", data, ops: null }))
    : runRecords;
  return { feedback, runs, releases, health, storage, activeCli: readActiveCliPath() ?? null };
}

async function listStoredRecords(root: string, primary: string, fallback: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => b.name.localeCompare(a.name))
      .slice(0, 200)
      .map(async (entry) => {
        const dir = path.join(root, entry.name);
        const data = (await readJsonIfExists(path.join(dir, primary))) ?? (await readJsonIfExists(path.join(dir, fallback)));
        const ops = await readJsonIfExists(path.join(dir, "ops.json"));
        return { id: entry.name, data, ops };
      })
  );
}

async function directorySize(root: string): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const sizes = await Promise.all(entries.map(async (entry) => {
    const filePath = path.join(root, entry.name);
    return entry.isDirectory() ? directorySize(filePath) : stat(filePath).then((item) => item.size).catch(() => 0);
  }));
  return sizes.reduce((sum, size) => sum + size, 0);
}

async function getOpsStorageStats() {
  const [feedbackBytes, runBytes, releaseBytes] = await Promise.all([
    directorySize(feedbackRoot), directorySize(cliRunRoot), directorySize(cliReleaseRoot),
  ]);
  return { feedbackBytes, runBytes, releaseBytes, totalBytes: feedbackBytes + runBytes + releaseBytes };
}

export async function updateFeedbackOps(id: string, status: string, note: string, expectedUpdatedAt?: string) {
  if (!/^[\w.-]+$/.test(id)) throw new Error("记录 ID 非法。");
  const normalizedStatus = legacyAdminFeedbackStatus(status);
  if (!normalizedStatus) throw new Error("状态非法。");
  if (isBusinessDatabaseReadEnabled()) {
    const updated = await updateFeedbackRecord({
      feedbackId: id,
      status: normalizedStatus,
      note,
      expectedUpdatedAt,
    });
    if (updated || !isBusinessFileFallbackEnabled()) {
      if (!updated) throw new Error("记录不存在。");
      return updated;
    }
  }
  const dir = path.join(feedbackRoot, id);
  await stat(dir);
  const value = { status: normalizedStatus, note: note.trim().slice(0, 2000), updatedAt: new Date().toISOString() };
  await writeJson(path.join(dir, "ops.json"), value);
  return value;
}

export async function readOpsRecord(kind: "feedback" | "runs", id: string) {
  if (!/^[\w.-]+$/.test(id)) throw new Error("记录 ID 非法。");
  const root = kind === "feedback" ? feedbackRoot : cliRunRoot;
  const dir = path.join(root, id);
  const names = kind === "feedback"
    ? ["meta.json", "issue.json", "debug-bundle.json"]
    : ["result.json", "debug-bundle.json", "stderr.txt", "stdout.txt"];
  const files = await Promise.all(names.map(async (name) => [name, await readFile(path.join(dir, name), "utf-8").catch(() => null)]));
  if (files.every(([, value]) => value === null)) throw new Error("记录不存在。");
  return Object.fromEntries(files);
}

async function listCliReleases() {
  const entries = await readdir(/* turbopackIgnore: true */ cliReleaseRoot, { withFileTypes: true }).catch(() => []);
  return Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const metadata = await readJsonIfExists(path.join(cliReleaseRoot, entry.name, "metadata.json"));
    return { id: entry.name, metadata };
  })).then((items) => items.sort((a, b) => b.id.localeCompare(a.id)));
}

export async function uploadCliRelease(file: File, label: string) {
  if (!file.size || file.size > 150 * 1024 * 1024) throw new Error("CLI 文件必须在 1B 到 150MB 之间。");
  const bytes = Buffer.from(await file.arrayBuffer());
  const isElf = bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
  const isPe = bytes[0] === 0x4d && bytes[1] === 0x5a;
  if (!isElf && !isPe) throw new Error("仅接受 ELF 或 Windows PE 可执行文件。");
  const platform = isPe ? "windows" : "linux";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const uploadedAt = new Date().toISOString();
  const id = `${uploadedAt.replace(/[:.]/g, "-")}_${sha256.slice(0, 12)}`;
  const releaseDir = path.join(cliReleaseRoot, id);
  const binaryPath = path.join(releaseDir, isPe ? "infra-cli.exe" : "infra-cli");
  await mkdir(releaseDir, { recursive: false });
  await writeFile(binaryPath, bytes, { flag: "wx" });
  if (!isPe) await chmod(binaryPath, 0o750);
  const metadata = { id, label: label.trim().slice(0, 80) || file.name, originalName: file.name, platform, size: file.size, sha256, uploadedAt, path: binaryPath };
  await writeJson(path.join(releaseDir, "metadata.json"), metadata);
  return metadata;
}

export async function publishCliRelease(file: File, label: string) {
  const metadata = await uploadCliRelease(file, label);
  const active = await activateCliRelease(metadata.id);
  return { ...metadata, active };
}

export async function activateCliRelease(id: string) {
  if (!/^[\w.-]+$/.test(id)) throw new Error("Release ID 非法。");
  const metadata = await readJsonIfExists(path.join(cliReleaseRoot, id, "metadata.json"));
  if (!isObject(metadata) || typeof metadata.path !== "string") throw new Error("Release 不存在。");
  const candidate = describeCliCandidate(metadata.path);
  if (!candidate.exists || !candidate.compatible) throw new Error(candidate.reason || "CLI 不可用。");
  await stat(metadata.path);
  await mkdir(storageRoot, { recursive: true });
  const temp = `${activeCliPath}.${randomUUID()}.tmp`;
  await writeJson(temp, { releaseId: id, path: metadata.path, activatedAt: new Date().toISOString() });
  await rename(temp, activeCliPath);
  return { releaseId: id, path: metadata.path };
}

export async function runOpsSmokeTest() {
  const sample = await getSampleOperbox();
  const layout = JSON.parse(await readFile(path.join(repoRoot, "src", "layouts", "243.json"), "utf-8")) as BaseBlueprint;
  return runPlan({
    layout,
    operbox: sample.operbox as OperBoxEntry[],
    sourceName: "ops-smoke-243-full-e2",
    rotation: "abc_12_6_6",
  });
}
