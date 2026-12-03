import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { BaseBlueprint, OperBoxEntry, PublicPlanData } from "@riic/arknights-domain/types";

register("../../../../scripts/ts-path-loader.mjs", import.meta.url);

const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
if (pgDatabaseUrl && !/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
  throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
}
const pgTempStorage = pgDatabaseUrl ? await mkdtemp(path.join(tmpdir(), "arkinfra-plan-task-pg-test-")) : null;

const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  BETA_BUSINESS_DB_ENABLED: process.env.BETA_BUSINESS_DB_ENABLED,
  BETA_BUSINESS_DB_READ_ENABLED: process.env.BETA_BUSINESS_DB_READ_ENABLED,
  PLAN_CACHE_ENABLED: process.env.PLAN_CACHE_ENABLED,
  PLAN_TASK_QUEUE_ENABLED: process.env.PLAN_TASK_QUEUE_ENABLED,
  WORKSPACE_ACTIVE_KEY_VERSION: process.env.WORKSPACE_ACTIVE_KEY_VERSION,
  WORKSPACE_MASTER_KEYS: process.env.WORKSPACE_MASTER_KEYS,
  PLAN_CACHE_HMAC_KEY: process.env.PLAN_CACHE_HMAC_KEY,
  BETA_STORAGE_DIR: process.env.BETA_STORAGE_DIR,
  BETA_CLI_RUN_DIR: process.env.BETA_CLI_RUN_DIR,
  BETA_FEEDBACK_DIR: process.env.BETA_FEEDBACK_DIR,
};

if (pgDatabaseUrl && pgTempStorage) {
  process.env.DATABASE_URL = pgDatabaseUrl;
  process.env.BETA_BUSINESS_DB_ENABLED = "1";
  process.env.BETA_BUSINESS_DB_READ_ENABLED = "1";
  process.env.PLAN_CACHE_ENABLED = "1";
  process.env.PLAN_TASK_QUEUE_ENABLED = "1";
  process.env.WORKSPACE_ACTIVE_KEY_VERSION = "v1";
  process.env.WORKSPACE_MASTER_KEYS = JSON.stringify({
    v1: `base64:${Buffer.alloc(32, 21).toString("base64")}`,
  });
  process.env.PLAN_CACHE_HMAC_KEY = `base64:${Buffer.alloc(32, 22).toString("base64")}`;
  process.env.BETA_STORAGE_DIR = pgTempStorage;
  process.env.BETA_CLI_RUN_DIR = path.join(pgTempStorage, "cli-runs");
  process.env.BETA_FEEDBACK_DIR = path.join(pgTempStorage, "feedback");
}

const planTaskModule = await import("./plan-task.ts");
const {
  MAX_BUFFERED_PLAN_TASKS,
  PLAN_TASK_WORKER_CONCURRENCY,
  planTaskAdmissionStatus,
  planTaskBufferIsFull,
  planTaskEtaSeconds,
  planTaskIpHmac,
  listenForPlanTaskAvailability,
  createPlanTask,
  getPlanTask,
  claimNextPlanTask,
  renewPlanTaskLease,
  markPlanTaskExecutionStarted,
  markPlanTaskSolverFinished,
  completePlanTask,
  finalizePlanTaskAttempt,
  reconcilePlanTaskAttemptOutcome,
  cancelPlanTask,
  recoverStaleRunningTasks,
  cleanupExpiredPlanTasks,
  recordPlanWorkerHeartbeat,
  getPlanWorkerHealth,
  currentPlanTaskEtaSeconds,
} = planTaskModule;

const { getDatabasePool } = await import("@riic/platform-server/db");
const {
  commitPlanCacheHitBestEffort,
  completePlanCache,
  lookupPlanCache,
  releasePlanCacheLease,
  resolvePlanCache,
} = await import("@riic/platform-server/plan-cache");
const { executePlanTask, waitForPlanExecutionUpdates } = await import("../../../../scripts/plan-worker-runtime.mts");
const {
  promoteStagedPlanArtifact,
  resumePendingPlanArtifactFinalizations,
  savePlanFailureArtifact,
  waitForPlanArtifactFinalizers,
} = await import("@riic/platform-server/infra");

test.after(async () => {
  if (pgDatabaseUrl) {
    await getDatabasePool().end().catch(() => undefined);
  }
  if (pgTempStorage) {
    await rm(pgTempStorage, { recursive: true, force: true }).catch(() => undefined);
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function makePublicPlanResult(diagnosticId: string, marker: string): PublicPlanData {
  return {
    diagnosticId,
    durationMs: 42,
    profile: {
      schema_version: 4,
      rotation_profile: "abc_12_6_6",
      layout_label: "243",
      operbox_label: marker,
      baseline_label: "baseline",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
      domains: [],
      rotation: {},
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
    },
    maa: {
      title: `plan-${marker}`,
      description: marker,
      planTimes: 2,
      plans: [
        { name: "shift-1", rooms: { control: [{ operators: ["阿米娅"] }] } },
        { name: "shift-2", rooms: { control: [{ operators: ["阿米娅"] }] } },
      ],
    },
    rotation: {
      profile: "abc_12_6_6",
      shifts: [
        {
          index: 0,
          duration_hours: 12,
          active_teams: ["alpha"],
          resting_team: "beta",
          scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] },
          weighted_trade: 0,
          weighted_manu: 0,
          weighted_power: 0,
        },
        {
          index: 1,
          duration_hours: 12,
          active_teams: ["beta"],
          resting_team: "alpha",
          scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] },
          weighted_trade: 0,
          weighted_manu: 0,
          weighted_power: 0,
        },
      ],
      daily: { trade: 1, manufacture: 2, power: 1 },
    },
  } as unknown as PublicPlanData;
}

const sampleLayout = {
  template: "243",
  drone_cap: 0,
  scenario: {},
  rooms: [{ id: "control", kind: "control_center", level: 5 }],
} as BaseBlueprint;

const sampleOperbox = [
  { id: "char_002_amiya", name: "阿米娅", own: true, elite: 2, level: 80, potential: 6, rarity: 5 },
] as OperBoxEntry[];

const dummySolver = {
  protocol_version: 1,
  plan_schema_version: 7,
  plan_contract_sha256: null,
  solver_executable_sha256: "e".repeat(64),
  observed_at: "2026-12-01T00:00:00.000Z",
  data_fingerprint: "fp-pg-test",
};

function makeCreateTaskInput(userId: string, ipTag: string, sourceName = "pg-test") {
  return {
    userId,
    accountClass: "established" as const,
    requestIpHmac: planTaskIpHmac(ipTag, Buffer.alloc(32, 9)),
    payload: {
      layout: sampleLayout,
      operbox: sampleOperbox,
      sourceName,
      sourceType: "maa" as const,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      supportCombinationsEnable: false,
      layoutTemplate: "243",
      roomCount: 1,
      operatorCount: 1,
      dataOwnerTag: null,
      calculationContext: {
        presetLabel: "243",
        layout: sampleLayout,
        rotationProfile: "abc_12_6_6" as const,
        fiammettaEnabled: false,
      },
      operboxContentHmac: null,
      operboxHmacKeyVersion: null,
      cacheReferenceUserId: userId,
    },
  };
}

async function seedTestUsers(count: number, prefix: string): Promise<string[]> {
  const pool = getDatabasePool();
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `${prefix}-${i}-${randomUUID()}`;
    ids.push(id);
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)`,
      [id, `Test User ${i}`, `${id}@example.test`],
    );
  }
  return ids;
}

async function cleanupTestArtifacts(input: {
  userIds?: string[];
  diagnosticIds?: string[];
  cacheKeys?: string[];
  workerIds?: string[];
}) {
  const pool = getDatabasePool();
  if (input.diagnosticIds?.length) {
    await pool.query(`DELETE FROM app.plan_run WHERE diagnostic_id = ANY($1::text[])`, [input.diagnosticIds]).catch(() => undefined);
  }
  if (input.cacheKeys?.length) {
    await pool.query(`DELETE FROM app.plan_cache WHERE key_hmac = ANY($1::text[])`, [input.cacheKeys]).catch(() => undefined);
  }
  if (input.workerIds?.length) {
    await pool.query(`DELETE FROM app.plan_worker_heartbeat WHERE id = ANY($1::text[])`, [input.workerIds]).catch(() => undefined);
  }
  if (input.userIds?.length) {
    await pool.query(`DELETE FROM "user" WHERE id = ANY($1::text[])`, [input.userIds]).catch(() => undefined);
  }
}

test("plan task IP admission keys are deterministic, secret-bound and never contain the address", () => {
  const firstKey = Buffer.alloc(32, 1);
  const secondKey = Buffer.alloc(32, 2);
  const first = planTaskIpHmac("203.0.113.10", firstKey);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, planTaskIpHmac("203.0.113.10", firstKey));
  assert.notEqual(first, planTaskIpHmac("203.0.113.11", firstKey));
  assert.notEqual(first, planTaskIpHmac("203.0.113.10", secondKey));
  assert.equal(first.includes("203.0.113.10"), false);
});

test("plan task admission uses 1000 global slots, 600 new-account slots, and a bounded candidate pool", () => {
  assert.equal(MAX_BUFFERED_PLAN_TASKS, 2_000);
  assert.equal(PLAN_TASK_WORKER_CONCURRENCY, 4);
  assert.equal(planTaskAdmissionStatus({
    activeTotal: 999,
    activeNewAccounts: 600,
    accountClass: "established",
  }), "pending");
  assert.equal(planTaskAdmissionStatus({
    activeTotal: 1_000,
    activeNewAccounts: 0,
    accountClass: "established",
  }), "buffered");
  assert.equal(planTaskAdmissionStatus({
    activeTotal: 599,
    activeNewAccounts: 599,
    accountClass: "new",
  }), "pending");
  assert.equal(planTaskAdmissionStatus({
    activeTotal: 600,
    activeNewAccounts: 600,
    accountClass: "new",
  }), "buffered");
});

test("plan task ETA reflects four solver lanes", () => {
  assert.equal(planTaskEtaSeconds(1), 3);
  assert.equal(planTaskEtaSeconds(4), 3);
  assert.equal(planTaskEtaSeconds(5), 6);
  assert.equal(planTaskEtaSeconds(5, { solverLanes: 4, inFlight: 3, serviceTimeEwmaMs: 4_200 }), 10);
  assert.equal(planTaskEtaSeconds(1, { solverLanes: 4, inFlight: 0, serviceTimeEwmaMs: 4_200 }), 5);
});

test("candidate pool rejects the exact 2000-task boundary", () => {
  assert.equal(planTaskBufferIsFull(1_999), false);
  assert.equal(planTaskBufferIsFull(2_000), true);
  assert.equal(planTaskBufferIsFull(2_001), true);
});

test("task notifications reconnect after a checked-out PostgreSQL client fails", async () => {
  const connections = Array.from({ length: 2 }, () => {
    const client = new EventEmitter() as EventEmitter & {
      queries: string[];
      releasedWith: unknown[];
      query: (sql: string) => Promise<void>;
      release: (error?: unknown) => void;
    };
    client.queries = [];
    client.releasedWith = [];
    client.query = async (sql) => { client.queries.push(sql); };
    client.release = (error) => { client.releasedWith.push(error); };
    return client;
  });
  let connectCount = 0;
  let notifications = 0;
  const stop = await listenForPlanTaskAvailability(() => { notifications += 1; }, {
    connect: async () => connections[connectCount++] as never,
    reconnectDelayMs: 0,
  });

  connections[0].emit("error", new Error("socket reset"));
  await delay(20);
  connections[1].emit("notification", { channel: "plan_task_available" });
  await stop();

  assert.equal(connectCount, 2);
  assert.equal(notifications, 1);
  assert.deepEqual(connections[0].queries, ["LISTEN plan_task_available"]);
  assert.deepEqual(connections[1].queries, ["LISTEN plan_task_available", "UNLISTEN plan_task_available"]);
  assert.equal(connections[0].releasedWith[0] instanceof Error, true);
  assert.deepEqual(connections[1].releasedWith, [undefined]);
});

test("task notifications reconnect when the socket fails while LISTEN is pending", async () => {
  let finishFirstListen: (() => void) | null = null;
  const first = new EventEmitter() as EventEmitter & {
    query: (sql: string) => Promise<void>;
    release: (error?: unknown) => void;
  };
  first.query = () => new Promise<void>((resolve) => { finishFirstListen = resolve; });
  first.release = () => undefined;
  const second = new EventEmitter() as EventEmitter & {
    queries: string[];
    query: (sql: string) => Promise<void>;
    release: (error?: unknown) => void;
  };
  second.queries = [];
  second.query = async (sql) => { second.queries.push(sql); };
  second.release = () => undefined;
  let connectCount = 0;
  const listening = listenForPlanTaskAvailability(() => undefined, {
    connect: async () => (connectCount++ === 0 ? first : second) as never,
    reconnectDelayMs: 0,
  });

  await delay(0);
  first.emit("error", new Error("socket reset during LISTEN"));
  await delay(10);
  assert.equal(connectCount, 1);
  assert.ok(finishFirstListen);
  (finishFirstListen as unknown as () => void)();
  const stop = await listening;
  await delay(20);
  await stop();

  assert.equal(connectCount, 2);
  assert.deepEqual(second.queries, ["LISTEN plan_task_available", "UNLISTEN plan_task_available"]);
});

test(
  "PG behavior: lease loss by A -> B completes -> late publish by A is rejected across task, run, cache, and notify",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [userId] = await seedTestUsers(1, "lease-fence");
    const diagnosticIdA = randomUUID();
    const diagnosticIdB = randomUUID();
    const cacheSourceName = `lease-fence-${randomUUID()}`;
    let cacheKeyHmac: string | null = null;
    const lockClient = await pool.connect();

    try {
      const created = await createPlanTask(makeCreateTaskInput(userId, "198.51.100.1", cacheSourceName));
      assert.equal(created.status, "pending");

      const publicView = await getPlanTask(created.id);
      assert.ok(publicView);
      assert.equal("encryptedPayload" in publicView, false);
      assert.equal("leaseOwner" in publicView, false);
      assert.equal("requestIpHmac" in publicView, false);

      // Hold the admission advisory lock on another transaction and confirm pending claim does NOT block on it.
      await lockClient.query("BEGIN");
      await lockClient.query("SELECT pg_advisory_xact_lock(hashtext('plan-task-admission-v1'))");

      const workerA = `worker-A-${randomUUID()}`;
      const claimedA = await Promise.race([
        claimNextPlanTask(workerA),
        delay(2_000).then(() => null),
      ]);
      await lockClient.query("ROLLBACK");
      assert.ok(claimedA, "claimNextPlanTask must not block on admission advisory lock");
      assert.equal(claimedA.id, created.id);
      assert.equal(claimedA.attempts, 1);
      assert.equal(claimedA.leaseOwner, workerA);

      assert.equal(await markPlanTaskExecutionStarted(created.id, "solver", { leaseOwner: workerA, attempts: 1 }), true);

      // Simulate worker A losing its lease due to expiry + recovery.
      await pool.query(
        `UPDATE app.plan_task SET lease_expires_at = now() - interval '10 seconds' WHERE id = $1`,
        [created.id],
      );
      const recovery = await recoverStaleRunningTasks();
      assert.equal(recovery.recovered >= 1, true);

      // Worker A cannot revive an expired/recovered lease.
      const renewAfterLoss = await renewPlanTaskLease({ id: created.id, leaseOwner: workerA, attempts: 1 });
      assert.equal(renewAfterLoss.renewed, false);

      // Worker B claims attempt 2 and acquires cache lease + commits atomically.
      const workerB = `worker-B-${randomUUID()}`;
      const claimedB = await claimNextPlanTask(workerB);
      assert.ok(claimedB);
      assert.equal(claimedB.id, created.id);
      assert.equal(claimedB.attempts, 2);
      assert.equal(claimedB.leaseOwner, workerB);
      assert.equal(await markPlanTaskExecutionStarted(created.id, "solver", { leaseOwner: workerB, attempts: 2 }), true);

      const cacheLease = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName: cacheSourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(cacheLease.kind, "lease");
      cacheKeyHmac = cacheLease.keyHmac;

      const notifyPayloads: string[] = [];
      const listenerClient = await pool.connect();
      listenerClient.on("notification", (msg) => {
        if (msg.channel === "plan_task_available" && msg.payload) notifyPayloads.push(msg.payload);
      });
      await listenerClient.query("LISTEN plan_task_available");
      try {
        const resultB = makePublicPlanResult(diagnosticIdB, "winner-B");
        const commitB = await finalizePlanTaskAttempt({
        taskId: created.id,
        leaseOwner: workerB,
        attempts: 2,
        outcome: { status: "done", result: resultB },
        runRecord: {
          diagnosticId: diagnosticIdB,
          userId,
          dataOwnerTag: null,
          sourceType: "maa",
          status: "success",
          layoutTemplate: "243",
          roomCount: 1,
          operatorCount: 1,
          rotation: "abc_12_6_6",
          fiammettaEnable: false,
          durationMs: 40,
          solverDurationMs: 25,
          workerDurationMs: 42,
          executionSource: "solver",
          errorCode: null,
          solver: dummySolver,
          artifact: null,
          artifactStatus: "none",
          calculationContext: null,
          publicResultSha256: null,
          operboxContentHmac: null,
          operboxHmacKeyVersion: null,
          createdAt: new Date(),
        },
        cacheAction: {
          kind: "lease",
          lease: cacheLease,
          diagnosticId: diagnosticIdB,
          cacheReferenceUserId: userId,
          result: resultB,
          fallbackUsed: false,
        },
      });
      assert.deepEqual(commitB, { committed: true, runStored: true, referenceStored: true });

      // Stale Worker A now returns late and attempts every mutation/publication call: ALL must be rejected!
      const staleFinished = await markPlanTaskSolverFinished(
        created.id,
        { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
        { leaseOwner: workerA, attempts: 1 },
      );
      assert.equal(staleFinished, false);

      const staleComplete = await completePlanTask(created.id, {
        status: "done",
        result: makePublicPlanResult(diagnosticIdA, "stale-A"),
        leaseOwner: workerA,
        attempts: 1,
      });
      assert.equal(staleComplete, false);

      const resultA = makePublicPlanResult(diagnosticIdA, "stale-A");
      const commitA = await finalizePlanTaskAttempt({
        taskId: created.id,
        leaseOwner: workerA,
        attempts: 1,
        outcome: { status: "done", result: resultA },
        runRecord: {
          diagnosticId: diagnosticIdA,
          userId,
          dataOwnerTag: null,
          sourceType: "maa",
          status: "success",
          layoutTemplate: "243",
          roomCount: 1,
          operatorCount: 1,
          rotation: "abc_12_6_6",
          fiammettaEnable: false,
          durationMs: 99,
          solverDurationMs: 80,
          workerDurationMs: 100,
          executionSource: "solver",
          errorCode: null,
          solver: dummySolver,
          artifact: null,
          artifactStatus: "none",
          calculationContext: null,
          publicResultSha256: null,
          operboxContentHmac: null,
          operboxHmacKeyVersion: null,
          createdAt: new Date(),
        },
        cacheAction: {
          kind: "lease",
          lease: { kind: "lease", keyHmac: cacheKeyHmac, leaseOwner: "stale-owner", rotation: "abc_12_6_6" },
          diagnosticId: diagnosticIdA,
          cacheReferenceUserId: userId,
          result: resultA,
          fallbackUsed: false,
        },
      });
      assert.deepEqual(commitA, { committed: false, runStored: false, referenceStored: false });

      // Full-chain DB verification: ONLY B's result/run/cache exist.
      const finalTask = await getPlanTask(created.id);
      assert.equal(finalTask?.status, "done");
      assert.equal(finalTask?.attempts, 2);
      assert.equal((finalTask?.result as PublicPlanData | null)?.diagnosticId, diagnosticIdB);

      const runs = await pool.query<{ diagnostic_id: string }>(
        `SELECT diagnostic_id FROM app.plan_run WHERE diagnostic_id = ANY($1::text[])`,
        [[diagnosticIdA, diagnosticIdB]],
      );
      assert.deepEqual(runs.rows.map((r) => r.diagnostic_id), [diagnosticIdB]);

      const caches = await pool.query<{ public_result: PublicPlanData }>(
        `SELECT public_result FROM app.plan_cache WHERE key_hmac = $1`,
        [cacheKeyHmac],
      );
      assert.equal(caches.rows[0]?.public_result?.diagnosticId, "cache-template");
      assert.equal(caches.rows[0]?.public_result?.profile?.operbox_label, "winner-B");

      const refs = await pool.query<{ diagnostic_id: string }>(
        `SELECT diagnostic_id FROM app.plan_cache_reference WHERE cache_key_hmac = $1`,
        [cacheKeyHmac],
      );
      assert.deepEqual(refs.rows.map((r) => r.diagnostic_id), [diagnosticIdB]);

      await delay(50);
      assert.equal(notifyPayloads.filter((payload) => payload === created.id).length, 1);
      } finally {
        await listenerClient.query("UNLISTEN plan_task_available").catch(() => undefined);
        listenerClient.release();
      }
    } finally {
      await lockClient.query("ROLLBACK").catch(() => undefined);
      lockClient.release();
      await cleanupTestArtifacts({
        userIds: [userId],
        diagnosticIds: [diagnosticIdA, diagnosticIdB],
        cacheKeys: cacheKeyHmac ? [cacheKeyHmac] : [],
      });
    }
  },
);

test(
  "PG behavior: winner post-commit staged artifact recovers via resumePendingPlanArtifactFinalizations while uncommitted orphan is discarded",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const winnerId = randomUUID();
    const orphanId = randomUUID();
    const runsRoot = process.env.BETA_CLI_RUN_DIR!;
    const winnerDir = path.join(runsRoot, `2026-12-02T00-00-00-000Z_${winnerId}`);
    const orphanDir = path.join(runsRoot, `2026-12-02T00-00-00-000Z_${orphanId}`);

    try {
      await pool.query(
        `INSERT INTO app.plan_run
          (diagnostic_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
         VALUES ($1, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 day')`,
        [winnerId],
      );

      await mkdir(winnerDir, { recursive: true });
      await mkdir(orphanDir, { recursive: true });

      const winnerPayload = {
        success: true,
        runId: winnerId,
        startedAt: new Date().toISOString(),
        durationMs: 12,
        solverDurationMs: 10,
      };
      await writeFile(
        path.join(winnerDir, "run-envelope.staged.json"),
        JSON.stringify({
          version: "plan-run-envelope-v1",
          diagnosticId: winnerId,
          dataOwnerTag: null,
          result: winnerPayload,
        }),
      );
      await writeFile(
        path.join(orphanDir, "run-envelope.staged.json"),
        JSON.stringify({
          version: "plan-run-envelope-v1",
          diagnosticId: orphanId,
          dataOwnerTag: null,
          result: { ...winnerPayload, runId: orphanId },
        }),
      );

      const resumedCount = await resumePendingPlanArtifactFinalizations({ stagedOrphanGraceMs: 0 });
      assert.equal(resumedCount >= 1, true);
      assert.equal(await waitForPlanArtifactFinalizers(5_000), true);

      // Winner staged envelope was promoted & finalized into DB + result.json
      const resultJson = JSON.parse(await readFile(path.join(winnerDir, "result.json"), "utf8")) as { runId: string };
      assert.equal(resultJson.runId, winnerId);
      const runRow = await pool.query<{ artifact_status: string }>(
        `SELECT artifact_status FROM app.plan_run WHERE diagnostic_id = $1`,
        [winnerId],
      );
      assert.equal(runRow.rows[0]?.artifact_status, "complete");

      // Orphan staged envelope without committed plan_run was removed cleanly
      await assert.rejects(() => stat(orphanDir));
    } finally {
      await rm(winnerDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(orphanDir, { recursive: true, force: true }).catch(() => undefined);
      await cleanupTestArtifacts({ diagnosticIds: [winnerId, orphanId] });
    }
  },
);

test(
  "PG behavior: cleanupExpiredPlanTasks never deletes or fails an active-lease running task even after TTL expires",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [activeUserId, expiredPendingUserId] = await seedTestUsers(2, "ttl-lease");

    try {
      const runningTask = await createPlanTask(makeCreateTaskInput(activeUserId, "198.51.100.2", "ttl-running"));
      const workerId = `worker-ttl-${randomUUID()}`;
      const claimed = await claimNextPlanTask(workerId);
      assert.equal(claimed?.id, runningTask.id);

      // Expire task TTL (`expires_at <= now()`) while `lease_expires_at > now()` remains valid!
      await pool.query(
        `UPDATE app.plan_task
         SET expires_at = now() - interval '1 minute',
             lease_expires_at = now() + interval '60 seconds'
         WHERE id = $1`,
        [runningTask.id],
      );

      const expiredPending = await createPlanTask(makeCreateTaskInput(expiredPendingUserId, "198.51.100.3", "ttl-pending"));
      await pool.query(
        `UPDATE app.plan_task SET expires_at = now() - interval '1 minute' WHERE id = $1`,
        [expiredPending.id],
      );

      // Neither recoverStaleRunningTasks nor cleanupExpiredPlanTasks may touch the active-lease running row.
      await recoverStaleRunningTasks();
      await cleanupExpiredPlanTasks();

      const activeRow = await pool.query<{ status: string; lease_owner: string | null }>(
        `SELECT status, lease_owner FROM app.plan_task WHERE id = $1`,
        [runningTask.id],
      );
      assert.equal(activeRow.rows[0]?.status, "running");
      assert.equal(activeRow.rows[0]?.lease_owner, workerId);

      // Expired pending task WAS cleaned up (deleted) while active-lease running task stayed intact.
      const pendingRow = await pool.query<{ status: string }>(
        `SELECT status FROM app.plan_task WHERE id = $1`,
        [expiredPending.id],
      );
      assert.equal(pendingRow.rows.length, 0);

      // Once the lease ALSO expires, recovery transitions it and cleanup removes the expired row.
      await pool.query(
        `UPDATE app.plan_task SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [runningTask.id],
      );
      await recoverStaleRunningTasks();
      await cleanupExpiredPlanTasks();

      const expiredRow = await pool.query<{ status: string }>(
        `SELECT status FROM app.plan_task WHERE id = $1`,
        [runningTask.id],
      );
      assert.equal(expiredRow.rows.length, 0);
    } finally {
      await cleanupTestArtifacts({ userIds: [activeUserId, expiredPendingUserId] });
    }
  },
);

test(
  "PG behavior: >=50 concurrent submissions burst, unique active per user enforcement, multi-worker heartbeat aggregation, and cancel semantics",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const burstCount = 55;
    const userIds = await seedTestUsers(burstCount, "burst");
    const worker1 = `worker-hb-1-${randomUUID()}`;
    const worker2 = `worker-hb-2-${randomUUID()}`;
    const releaseSha = "a".repeat(40);

    try {
      const createdTasks = await Promise.all(
        userIds.map((userId, index) =>
          createPlanTask(makeCreateTaskInput(userId, `203.0.113.${index + 1}`, `burst-${index}`)),
        ),
      );
      assert.equal(createdTasks.length, burstCount);
      assert.equal(new Set(createdTasks.map((t) => t.id)).size, burstCount);

      // Duplicate submission for the same active user fails with AIC-PLAN-3005 and unique index enforces 23505 at DB level
      await assert.rejects(
        () => createPlanTask(makeCreateTaskInput(userIds[0], "203.0.113.1", "duplicate")),
        (error: unknown) =>
          error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3005",
      );
      const pool = getDatabasePool();
      await assert.rejects(
        () => pool.query(
          `INSERT INTO app.plan_task
            (id, user_id, account_class, request_ip_hmac, status, encrypted_payload, payload_iv, wrapped_data_key, wrapped_key_iv, key_version, schema_version, expires_at)
           VALUES ($1, $2, 'established', $3, 'pending', 'p', 'iv', 'k', 'kiv', 'v1', 1, now() + interval '1 hour')`,
          [randomUUID(), userIds[0], "h".repeat(64)],
        ),
        (error: unknown) =>
          error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "23505",
      );

      // Cancel a pending task -> "cancelled"; claim another and cancel -> "running" (never prematurely deleted)
      assert.equal(await cancelPlanTask(createdTasks[0].id), "cancelled");
      const claimed = await claimNextPlanTask(worker1);
      assert.ok(claimed);
      assert.equal(await cancelPlanTask(claimed.id), "running");

      // Multi-instance worker heartbeat aggregation
      await recordPlanWorkerHeartbeat({
        workerId: worker1,
        startedAt: new Date(Date.now() - 10_000),
        releaseSha,
        inFlight: 3,
        serviceTimeEwmaMs: 4_000,
      });
      await recordPlanWorkerHeartbeat({
        workerId: worker2,
        startedAt: new Date(Date.now() - 8_000),
        releaseSha,
        inFlight: 1,
        serviceTimeEwmaMs: 8_000,
      });

      const health = await getPlanWorkerHealth({ expectedReleaseSha: releaseSha });
      assert.equal(health.ready, true);
      assert.equal(health.releaseSha, releaseSha);
      const eta = await currentPlanTaskEtaSeconds(10);
      assert.ok(eta !== null && eta > 0);
    } finally {
      await cleanupTestArtifacts({ userIds, workerIds: [worker1, worker2] });
    }
  },
);

test(
  "PG behavior: buffered task promotion uses non-blocking admission lock so pending tasks proceed immediately",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [pendingUserId, bufferedUserId] = await seedTestUsers(2, "buffer-promo");
    const lockClient = await pool.connect();

    try {
      const pendingTask = await createPlanTask(makeCreateTaskInput(pendingUserId, "198.51.100.43", "buffer-pending"));
      const bufferedTask = await createPlanTask(makeCreateTaskInput(bufferedUserId, "198.51.100.44", "buffer-queued"));
      await pool.query(`UPDATE app.plan_task SET status = 'buffered' WHERE id = $1`, [bufferedTask.id]);

      await lockClient.query("BEGIN");
      await lockClient.query("SELECT pg_advisory_xact_lock(hashtext('plan-task-admission-v1'))");

      // While admission lock is held, claimNextPlanTask skips buffered promotion without blocking and claims pendingTask.
      const claimed = await claimNextPlanTask(`worker-promo-${randomUUID()}`);
      assert.equal(claimed?.id, pendingTask.id);

      const stillBuffered = await pool.query<{ status: string }>(
        `SELECT status FROM app.plan_task WHERE id = $1`,
        [bufferedTask.id],
      );
      assert.equal(stillBuffered.rows[0]?.status, "buffered");

      await lockClient.query("ROLLBACK");
      const promotedAndClaimed = await claimNextPlanTask(`worker-promo-2-${randomUUID()}`);
      assert.equal(promotedAndClaimed?.id, bufferedTask.id);
      assert.equal(promotedAndClaimed?.status, "running");
    } finally {
      await lockClient.query("ROLLBACK").catch(() => undefined);
      lockClient.release();
      await cleanupTestArtifacts({ userIds: [pendingUserId, bufferedUserId] });
    }
  },
);

test(
  "PG behavior: FOR UPDATE + clock_timestamp() barrier blocks renewPlanTaskLease and finalizePlanTaskAttempt when lease expires mid-wait",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [userId] = await seedTestUsers(1, "clock-barrier");
    const lockClient = await pool.connect();
    const diagnosticId = randomUUID();

    try {
      const created = await createPlanTask(makeCreateTaskInput(userId, "198.51.100.51", "clock-barrier"));
      const workerId = `worker-clock-${randomUUID()}`;
      const claimed = await claimNextPlanTask(workerId, { leaseTtlMs: 1_000 });
      assert.equal(claimed?.id, created.id);

      await pool.query(
        `UPDATE app.plan_task SET lease_expires_at = clock_timestamp() + interval '400 milliseconds' WHERE id = $1`,
        [created.id],
      );

      // Hold row lock across the exact expiry instant while renew + finalize block on PG Lock.
      const lockPidRow = await lockClient.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
      const lockPid = lockPidRow.rows[0].pid;
      await lockClient.query("BEGIN");
      await lockClient.query(`SELECT id FROM app.plan_task WHERE id = $1 FOR UPDATE`, [created.id]);

      const renewPromise = renewPlanTaskLease({ id: created.id, leaseOwner: workerId, attempts: 1, leaseTtlMs: 5_000 });
      const finalizePromise = finalizePlanTaskAttempt({
        taskId: created.id,
        leaseOwner: workerId,
        attempts: 1,
        outcome: { status: "done", result: makePublicPlanResult(diagnosticId, "clock-barrier") },
      });

      // Confirm both concurrent operations are actively blocked (directly or via tuple lock queue) by lockPid.
      let lockWaiters = 0;
      for (let i = 0; i < 60; i += 1) {
        const waiters = await pool.query<{ cnt: string }>(
          `WITH RECURSIVE blocked AS (
             SELECT pid
             FROM pg_stat_activity
             WHERE datname = current_database()
               AND pid <> $1
               AND wait_event_type = 'Lock'
               AND state = 'active'
               AND $1 = ANY(pg_blocking_pids(pid))
             UNION
             SELECT a.pid
             FROM pg_stat_activity a
             JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
             WHERE a.datname = current_database()
               AND a.wait_event_type = 'Lock'
               AND a.state = 'active'
           )
           SELECT count(*)::text AS cnt FROM blocked`,
          [lockPid],
        );
        lockWaiters = Number(waiters.rows[0]?.cnt ?? 0);
        if (lockWaiters >= 2) break;
        await delay(10);
      }
      assert.ok(lockWaiters >= 2, `expected at least 2 PG Lock waiters blocked by pid ${lockPid}, got ${lockWaiters}`);

      // Wait until PG clock_timestamp() passes lease_expires_at before releasing lockClient.
      while (true) {
        const expired = await pool.query<{ past: boolean }>(
          `SELECT clock_timestamp() > lease_expires_at AS past FROM app.plan_task WHERE id = $1`,
          [created.id],
        );
        if (expired.rows[0]?.past) break;
        await delay(20);
      }
      await lockClient.query("ROLLBACK");

      const [renewResult, finalizeResult] = await Promise.all([renewPromise, finalizePromise]);
      assert.equal(renewResult.renewed, false);
      assert.equal(finalizeResult.committed, false);
    } finally {
      await lockClient.query("ROLLBACK").catch(() => undefined);
      lockClient.release();
      await cleanupTestArtifacts({ userIds: [userId], diagnosticIds: [diagnosticId] });
    }
  },
);

test(
  "PG behavior: slow resolvePlanCache (>1 lease TTL) stays renewed with attempts===1, and lease-loss aborts cache wait",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [userId, abortUserId] = await seedTestUsers(2, "cache-wait-renew");
    const sourceName = `cache-wait-${randomUUID()}`;
    let cacheKeyHmac: string | null = null;
    const holderStartedAt = Date.now();

    try {
      const savedContext = {
        presetLabel: "243",
        layout: sampleLayout,
        rotationProfile: "abc_12_6_6" as const,
        fiammettaEnabled: false,
      };
      const holderLease = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(holderLease.kind, "lease");
      cacheKeyHmac = holderLease.keyHmac;

      const task = await createPlanTask(makeCreateTaskInput(userId, "198.51.100.61", sourceName));
      const workerId = `worker-wait-${randomUUID()}`;
      const claimed = await claimNextPlanTask(workerId, { leaseTtlMs: 1_000 });
      assert.ok(claimed);
      assert.equal(claimed.attempts, 1);

      // Release holder lease after 1.3s (> 1 full 1.0s task lease TTL). Worker must stay renewed and succeed on attempt 1!
      const releaseTimer = delay(1_300).then(async () => {
        await releasePlanCacheLease(holderLease);
      });

      const runId = randomUUID();
      await executePlanTask(claimed, 0, {
        leaseRenewIntervalMs: 200,
        getCacheSolverIdentity: async () => dummySolver,
        resolveCache: async (input) => resolvePlanCache(input),
        markExecutionStarted: async (id, source, lease) => markPlanTaskExecutionStarted(id, source, lease),
        markSolverFinished: async (id, timing, lease) => markPlanTaskSolverFinished(id, timing, lease),
        toPublicPlanData: () => makePublicPlanResult(runId, "cache-wait-ok"),
        normalizePersisted: (value) => value as PublicPlanData,
        resolveCalculationContext: () => savedContext,
        publicResultSha256: () => "b".repeat(64),
        finalizeAttempt: async (input) => finalizePlanTaskAttempt(input),
        renewLease: async (input) => renewPlanTaskLease({ ...input, leaseTtlMs: 1_000 }),
        cancelBackendJob: async () => undefined,
        runPlan: async () => ({
          success: true,
          runId,
          durationMs: 25,
          solverDurationMs: 20,
          result: makePublicPlanResult(runId, "cache-wait-ok"),
          solver: dummySolver,
        }),
        saveFailureArtifact: async (input) => savePlanFailureArtifact(input),
        promoteStagedArtifact: async (r) => promoteStagedPlanArtifact(r),
        discardStagedArtifact: async () => undefined,
        enqueueArtifact: () => true,
        describeArtifact: async () => null,
        releaseCacheLease: async (lease) => releasePlanCacheLease(lease),
      });
      await releaseTimer;
      await waitForPlanExecutionUpdates(1_000);
      assert.ok(Date.now() - holderStartedAt >= 1_200);

      const doneRow = await pool.query<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM app.plan_task WHERE id = $1`,
        [task.id],
      );
      assert.equal(doneRow.rows[0]?.status, "done");
      assert.equal(doneRow.rows[0]?.attempts, 1);

      // Now verify lease-loss aborts resolvePlanCache wait cleanly without throwing unhandled errors or running solver.
      const holder2 = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName: `${sourceName}-abort`,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(holder2.kind, "lease");
      const taskAbort = await createPlanTask(makeCreateTaskInput(abortUserId, "198.51.100.62", `${sourceName}-abort`));
      const claimedAbort = await claimNextPlanTask(`worker-abort-${randomUUID()}`, { leaseTtlMs: 1_000 });
      assert.ok(claimedAbort);
      let solverInvoked = false;
      const execPromise = executePlanTask(claimedAbort, 0, {
        leaseRenewIntervalMs: 50,
        getCacheSolverIdentity: async () => dummySolver,
        resolveCache: async (input) => resolvePlanCache(input),
        markExecutionStarted: async (id, source, lease) => markPlanTaskExecutionStarted(id, source, lease),
        markSolverFinished: async (id, timing, lease) => markPlanTaskSolverFinished(id, timing, lease),
        toPublicPlanData: () => makePublicPlanResult(runId, "cache-wait-ok"),
        normalizePersisted: (value) => value as PublicPlanData,
        resolveCalculationContext: () => savedContext,
        publicResultSha256: () => "c".repeat(64),
        finalizeAttempt: async (input) => finalizePlanTaskAttempt(input),
        renewLease: async () => ({ renewed: false, leaseExpiresAt: null }),
        cancelBackendJob: async () => undefined,
        runPlan: async () => {
          solverInvoked = true;
          throw new Error("should not run");
        },
        saveFailureArtifact: async (input) => savePlanFailureArtifact(input),
        promoteStagedArtifact: async () => true,
        discardStagedArtifact: async () => undefined,
        enqueueArtifact: () => true,
        describeArtifact: async () => null,
        releaseCacheLease: async (lease) => releasePlanCacheLease(lease),
      });
      assert.equal(await execPromise, null);
      assert.equal(solverInvoked, false);
      const stillRunning = await pool.query<{ attempts: number }>(
        `SELECT attempts FROM app.plan_task WHERE id = $1`,
        [taskAbort.id],
      );
      assert.equal(stillRunning.rows[0]?.attempts, 1);
      await releasePlanCacheLease(holder2);
      await cleanupTestArtifacts({ diagnosticIds: [runId], cacheKeys: [holder2.keyHmac] });
    } finally {
      await cleanupTestArtifacts({
        userIds: [userId, abortUserId],
        cacheKeys: cacheKeyHmac ? [cacheKeyHmac] : [],
      });
    }
  },
);

test(
  "PG behavior: concurrent plan_cache eviction during finalizePlanTaskAttempt still commits done, plan_run, and pg_notify",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [userId] = await seedTestUsers(1, "cache-fk-evict");
    const sourceName = `cache-evict-${randomUUID()}`;
    const diagnosticId = randomUUID();
    const listenerClient = await pool.connect();
    const notifyPayloads: string[] = [];
    listenerClient.on("notification", (msg) => {
      if (msg.channel === "plan_task_available" && msg.payload) notifyPayloads.push(msg.payload);
    });

    try {
      await listenerClient.query("LISTEN plan_task_available");
      const created = await createPlanTask(makeCreateTaskInput(userId, "198.51.100.71", sourceName));
      // Drain creation notification deterministically before asserting terminal notification.
      for (let i = 0; i < 50 && !notifyPayloads.includes(created.id); i += 1) {
        await delay(10);
      }
      notifyPayloads.length = 0;

      const workerId = `worker-evict-${randomUUID()}`;
      const claimed = await claimNextPlanTask(workerId);
      assert.ok(claimed);

      const lease = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(lease.kind, "lease");

      // Overlap an uncommitted DELETE on app.plan_cache (different lock session) with finalizePlanTaskAttempt.
      const evictClient = await pool.connect();
      let commit;
      try {
        const evictPidRow = await evictClient.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        const evictPid = evictPidRow.rows[0].pid;
        await evictClient.query("BEGIN");
        await evictClient.query(`DELETE FROM app.plan_cache WHERE key_hmac = $1`, [lease.keyHmac]);

        const result = makePublicPlanResult(diagnosticId, "fk-safe");
        const commitPromise = finalizePlanTaskAttempt({
          taskId: created.id,
          leaseOwner: workerId,
          attempts: 1,
          outcome: { status: "done", result },
          runRecord: {
            diagnosticId,
            userId,
            dataOwnerTag: null,
            sourceType: "maa",
            status: "success",
            layoutTemplate: "243",
            roomCount: 1,
            operatorCount: 1,
            rotation: "abc_12_6_6",
            fiammettaEnable: false,
            durationMs: 25,
            executionSource: "solver",
            solverDurationMs: 20,
            workerDurationMs: 25,
            errorCode: null,
            solver: dummySolver,
            artifact: null,
            artifactStatus: "none",
            calculationContext: {
              presetLabel: "243",
              layout: sampleLayout,
              rotationProfile: "abc_12_6_6",
              fiammettaEnabled: false,
            },
            publicResultSha256: "d".repeat(64),
            operboxContentHmac: "e".repeat(64),
            operboxHmacKeyVersion: "v1",
          },
          cacheAction: {
            kind: "lease",
            lease,
            diagnosticId,
            cacheReferenceUserId: userId,
            result,
            fallbackUsed: false,
          },
        });

        let blockedByEvict = 0;
        for (let i = 0; i < 60; i += 1) {
          const blocked = await pool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM pg_stat_activity
             WHERE datname = current_database()
               AND pid <> $1
               AND wait_event_type = 'Lock'
               AND state = 'active'
               AND $1 = ANY(pg_blocking_pids(pid))`,
            [evictPid],
          );
          blockedByEvict = Number(blocked.rows[0]?.cnt ?? 0);
          if (blockedByEvict >= 1) break;
          await delay(10);
        }
        assert.ok(blockedByEvict >= 1, `expected finalizePlanTaskAttempt to block on evictClient pid ${evictPid}`);
        await evictClient.query("COMMIT");
        commit = await commitPromise;
      } finally {
        await evictClient.query("ROLLBACK").catch(() => undefined);
        evictClient.release();
      }
      assert.deepEqual(commit, { committed: true, runStored: true, referenceStored: false });

      const taskRow = await pool.query<{ status: string }>(`SELECT status FROM app.plan_task WHERE id = $1`, [created.id]);
      const runRow = await pool.query<{ status: string }>(`SELECT status FROM app.plan_run WHERE diagnostic_id = $1`, [diagnosticId]);
      assert.equal(taskRow.rows[0]?.status, "done");
      assert.equal(runRow.rows[0]?.status, "success");
      for (let i = 0; i < 50 && !notifyPayloads.includes(created.id); i += 1) {
        await delay(10);
      }
      assert.ok(notifyPayloads.includes(created.id), "expected terminal pg_notify payload after creation notify was drained");
    } finally {
      await listenerClient.query("UNLISTEN plan_task_available").catch(() => undefined);
      listenerClient.release();
      await cleanupTestArtifacts({ userIds: [userId], diagnosticIds: [diagnosticId] });
    }
  },
);

test(
  "PG behavior: default-grace preserves fresh uncommitted staged runs, removes stale orphans, and handles concurrent ENOENT promotion",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const winner1 = randomUUID();
    const winner2 = randomUUID();
    const freshOrphan = randomUUID();
    const staleOrphan = randomUUID();
    const runsRoot = process.env.BETA_CLI_RUN_DIR!;
    const dirs = {
      winner1: path.join(runsRoot, `2026-12-03T00-00-00-000Z_${winner1}`),
      winner2: path.join(runsRoot, `2026-12-03T00-00-00-000Z_${winner2}`),
      freshOrphan: path.join(runsRoot, `2026-12-03T00-00-00-000Z_${freshOrphan}`),
      staleOrphan: path.join(runsRoot, `2026-12-03T00-00-00-000Z_${staleOrphan}`),
    };

    try {
      for (const id of [winner1, winner2]) {
        await pool.query(
          `INSERT INTO app.plan_run
            (diagnostic_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
           VALUES ($1, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 day')`,
          [id],
        );
      }

      for (const [key, dir] of Object.entries(dirs)) {
        await mkdir(dir, { recursive: true });
        const id = key === "winner1" ? winner1 : key === "winner2" ? winner2 : key === "freshOrphan" ? freshOrphan : staleOrphan;
        const stagedPath = path.join(dir, "run-envelope.staged.json");
        await writeFile(stagedPath, JSON.stringify({
          version: "plan-run-envelope-v1",
          diagnosticId: id,
          dataOwnerTag: null,
          result: { success: true, runId: id, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
        }));
      }
      const oneHourAgo = new Date(Date.now() - 3_600_000);
      await utimes(path.join(dirs.staleOrphan, "run-envelope.staged.json"), oneHourAgo, oneHourAgo);

      // Run two default-grace recoveries concurrently to exercise ENOENT tolerance during parallel promote/prune.
      await Promise.all([
        resumePendingPlanArtifactFinalizations(),
        resumePendingPlanArtifactFinalizations(),
      ]);
      assert.equal(await waitForPlanArtifactFinalizers(5_000), true);

      const rows = await pool.query<{ diagnostic_id: string; artifact_status: string }>(
        `SELECT diagnostic_id, artifact_status FROM app.plan_run WHERE diagnostic_id IN ($1, $2)`,
        [winner1, winner2],
      );
      assert.equal(rows.rows.length, 2);
      assert.ok(rows.rows.every((r) => r.artifact_status === "complete"));

      // Fresh uncommitted staged run stays intact within default grace; stale >grace orphan is pruned.
      await assert.doesNotReject(() => stat(dirs.freshOrphan));
      await assert.rejects(() => stat(dirs.staleOrphan));
    } finally {
      for (const dir of Object.values(dirs)) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
      await cleanupTestArtifacts({ diagnosticIds: [winner1, winner2, freshOrphan, staleOrphan] });
    }
  },
);

test(
  "PG behavior: staged recovery preserves aged running (taskId,attempt), detects stale hit invalidation, and reconciles commit outcome",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [userId, failedUserId] = await seedTestUsers(2, "staged-guard-reconcile");
    const sourceName = `staged-guard-${randomUUID()}`;
    const runningRunId = randomUUID();
    const failedRunId = randomUUID();
    const hitRunId = randomUUID();
    const runsRoot = process.env.BETA_CLI_RUN_DIR!;
    const runningDir = path.join(runsRoot, `2026-12-03T00-00-00-000Z_${runningRunId}`);
    const failedDir = path.join(runsRoot, `2026-12-03T00-00-00-000Z_${failedRunId}`);
    const cacheKeys: string[] = [];

    try {
      const runningTask = await createPlanTask(makeCreateTaskInput(userId, "198.51.100.81", `${sourceName}-running`));
      const workerId = `worker-guard-${randomUUID()}`;
      const claimedRunning = await claimNextPlanTask(workerId);
      assert.equal(claimedRunning?.id, runningTask.id);

      const failedTask = await createPlanTask(makeCreateTaskInput(failedUserId, "198.51.100.82", `${sourceName}-failed`));
      const claimedFailed = await claimNextPlanTask(workerId);
      assert.equal(claimedFailed?.id, failedTask.id);
      assert.equal(await reconcilePlanTaskAttemptOutcome({ taskId: failedTask.id, attempt: 1, diagnosticId: failedRunId }), "not_committed");
      const failedDone = await finalizePlanTaskAttempt({
        taskId: failedTask.id,
        leaseOwner: workerId,
        attempts: 1,
        outcome: { status: "failed", error: "boom" },
      });
      assert.equal(failedDone.committed, true);

      // Create aged (> 1h) staged envelopes tied to (taskId, attempt).
      const oneHourAgo = new Date(Date.now() - 3_600_000);
      for (const entry of [
        { dir: runningDir, id: runningRunId, taskId: runningTask.id, attempt: 1 },
        { dir: failedDir, id: failedRunId, taskId: failedTask.id, attempt: 1 },
      ]) {
        await mkdir(entry.dir, { recursive: true });
        const stagedPath = path.join(entry.dir, "run-envelope.staged.json");
        await writeFile(stagedPath, JSON.stringify({
          version: "plan-run-envelope-v1",
          diagnosticId: entry.id,
          taskId: entry.taskId,
          attempt: entry.attempt,
          dataOwnerTag: null,
          result: { success: true, runId: entry.id, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
        }));
        await utimes(stagedPath, oneHourAgo, oneHourAgo);
      }

      await resumePendingPlanArtifactFinalizations();
      assert.equal(await waitForPlanArtifactFinalizers(5_000), true);

      // Active running (taskId, attempt) must NOT be deleted despite mtime > 1h; failed (taskId, attempt) IS pruned.
      await assert.doesNotReject(() => stat(runningDir));
      await assert.rejects(() => stat(failedDir));

      // Cache hit whose parent row disappears before commit returns cacheInvalidated: true without committing done.
      const lease = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(lease.kind, "lease");
      cacheKeys.push(lease.keyHmac);
      const cachedResult = makePublicPlanResult(hitRunId, "hit-evict");
      await completePlanCache(lease, cachedResult, dummySolver);
      await pool.query(`DELETE FROM app.plan_cache WHERE key_hmac = $1`, [lease.keyHmac]);

      const staleHitCommit = await finalizePlanTaskAttempt({
        taskId: runningTask.id,
        leaseOwner: workerId,
        attempts: 1,
        outcome: { status: "done", result: cachedResult },
        cacheAction: {
          kind: "hit",
          cacheKeyHmac: lease.keyHmac,
          diagnosticId: hitRunId,
          cacheReferenceUserId: userId,
        },
      });
      assert.equal(staleHitCommit.committed, false);
      assert.equal(staleHitCommit.cacheInvalidated, true);

      // Reconcile distinguishes uncommitted vs committed_done.
      assert.equal(
        await reconcilePlanTaskAttemptOutcome({ taskId: runningTask.id, attempt: 1, diagnosticId: runningRunId }),
        "not_committed",
      );
      const finalCommit = await finalizePlanTaskAttempt({
        taskId: runningTask.id,
        leaseOwner: workerId,
        attempts: 1,
        outcome: { status: "done", result: makePublicPlanResult(runningRunId, "reconciled") },
        runRecord: {
          diagnosticId: runningRunId,
          userId,
          dataOwnerTag: null,
          sourceType: "maa",
          status: "success",
          layoutTemplate: "243",
          roomCount: 1,
          operatorCount: 1,
          rotation: "abc_12_6_6",
          fiammettaEnable: false,
          durationMs: 15,
          executionSource: "solver",
          solverDurationMs: 12,
          workerDurationMs: 15,
          errorCode: null,
          solver: dummySolver,
          artifact: null,
          artifactStatus: "none",
          calculationContext: {
            presetLabel: "243",
            layout: sampleLayout,
            rotationProfile: "abc_12_6_6",
            fiammettaEnabled: false,
          },
          publicResultSha256: "f".repeat(64),
          operboxContentHmac: "e".repeat(64),
          operboxHmacKeyVersion: "v1",
        },
      });
      assert.equal(finalCommit.committed, true);
      assert.equal(
        await reconcilePlanTaskAttemptOutcome({ taskId: runningTask.id, attempt: 1, diagnosticId: runningRunId }),
        "committed_done",
      );
    } finally {
      await rm(runningDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(failedDir, { recursive: true, force: true }).catch(() => undefined);
      await cleanupTestArtifacts({
        userIds: [userId, failedUserId],
        diagnosticIds: [runningRunId, failedRunId, hitRunId],
        cacheKeys,
      });
    }
  },
);

test(
  "PG behavior: committed_failed reconciliation waits on task row lock, lost COMMIT ack preserves artifacts, dual-session lock blocks staged prune, and same-HMAC refill B is intercepted",
  { skip: !pgDatabaseUrl ? "AUTH_INTEGRATION_DATABASE_URL not set" : false },
  async () => {
    const pool = getDatabasePool();
    const [failedUserId, lockUserId, cacheUserId] = await seedTestUsers(3, "r3-pg-guards");
    const runsRoot = process.env.BETA_CLI_RUN_DIR!;
    const lostAckRunId = randomUUID();
    const lockedRunId = randomUUID();
    const refilledHitRunId = randomUUID();
    const refilledCommitHitRunId = randomUUID();
    const lostAckDir = path.join(runsRoot, `2026-12-03T00-00-00-000Z_${lostAckRunId}`);
    const lockedDir = path.join(runsRoot, `2026-12-03T00-00-00-000Z_${lockedRunId}`);
    const cacheKeys: string[] = [];
    const lockClient = await pool.connect();

    try {
      // 1. committed_failed reconciliation: waits for FOR UPDATE lock on plan_task & preserves staged/failure artifacts on lost COMMIT ack
      const failedTask = await createPlanTask(makeCreateTaskInput(failedUserId, "198.51.100.91", "lost-commit-failed"));
      const worker1 = `worker-r3-fail-${randomUUID()}`;
      const claimedFailed = await claimNextPlanTask(worker1);
      assert.equal(claimedFailed?.id, failedTask.id);

      await mkdir(lostAckDir, { recursive: true });
      const lostAckStagedPath = path.join(lostAckDir, "run-envelope.staged.json");
      await writeFile(lostAckStagedPath, JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: lostAckRunId,
        taskId: failedTask.id,
        attempt: 1,
        dataOwnerTag: null,
        result: { success: false, runId: lostAckRunId, startedAt: new Date().toISOString(), durationMs: 12, solverDurationMs: 10, error: "boom" },
      }));

      // Lock plan_task in lockClient, start reconcilePlanTaskAttemptOutcome, verify it waits on lockPid, then commit failed state.
      const lockPid = (await lockClient.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
      await lockClient.query("BEGIN");
      await lockClient.query(`SELECT id FROM app.plan_task WHERE id = $1 FOR UPDATE`, [failedTask.id]);
      const reconcilePromise = reconcilePlanTaskAttemptOutcome({
        taskId: failedTask.id,
        attempt: 1,
        diagnosticId: lostAckRunId,
      });
      let blockedReconcile = 0;
      for (let i = 0; i < 60; i += 1) {
        const waiters = await pool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> $1 AND wait_event_type = 'Lock' AND state = 'active' AND $1 = ANY(pg_blocking_pids(pid))`,
          [lockPid],
        );
        blockedReconcile = Number(waiters.rows[0]?.cnt ?? 0);
        if (blockedReconcile >= 1) break;
        await delay(10);
      }
      assert.ok(blockedReconcile >= 1, "reconcilePlanTaskAttemptOutcome must wait for finalizing task row lock");
      await lockClient.query(
        `UPDATE app.plan_task SET status = 'failed', error = 'boom', finished_at = clock_timestamp(),
         lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
         encrypted_payload = NULL, payload_iv = NULL, wrapped_data_key = NULL, wrapped_key_iv = NULL, key_version = NULL, schema_version = NULL
         WHERE id = $1`,
        [failedTask.id],
      );
      await lockClient.query(
        `INSERT INTO app.plan_run (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, error_code, artifact_status, created_at, expires_at)
         VALUES ($1, $2, 'maa', 'failed', '243', 1, 1, 'abc_12_6_6', false, 'AIC-PLAN-3004', 'pending', now(), now() + interval '1 day')`,
        [lostAckRunId, failedUserId],
      );
      await lockClient.query("COMMIT");
      assert.equal(await reconcilePromise, "committed_failed");

      // Simulate worker executePlanTask hitting lost COMMIT ack on failed attempt.
      const failedTask2 = await createPlanTask(makeCreateTaskInput(failedUserId, "198.51.100.92", "lost-commit-exec"));
      const claimedFailed2 = await claimNextPlanTask(worker1);
      assert.equal(claimedFailed2?.id, failedTask2.id);
      const lostAckRunId2 = randomUUID();
      const execDir = path.join(runsRoot, `2026-12-03T00-00-00-000Z_${lostAckRunId2}`);
      await mkdir(execDir, { recursive: true });
      const execStagedPath = path.join(execDir, "run-envelope.staged.json");
      const execEnvelopePath = path.join(execDir, "run-envelope.json");
      await writeFile(execStagedPath, JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: lostAckRunId2,
        taskId: failedTask2.id,
        attempt: 1,
        dataOwnerTag: null,
        result: { success: false, runId: lostAckRunId2, startedAt: new Date().toISOString(), durationMs: 12, solverDurationMs: 10, error: "boom" },
      }));
      let discardedExec = false;
      await executePlanTask(claimedFailed2!, 0, {
        leaseRenewIntervalMs: 10_000,
        getCacheSolverIdentity: async () => null,
        resolveCache: async () => ({ kind: "bypass" }),
        markExecutionStarted: async (id, source, lease) => markPlanTaskExecutionStarted(id, source, lease),
        markSolverFinished: async (id, timing, lease) => markPlanTaskSolverFinished(id, timing, lease),
        toPublicPlanData: () => makePublicPlanResult(lostAckRunId2, "unused"),
        normalizePersisted: (value) => value as PublicPlanData,
        resolveCalculationContext: () => ({ presetLabel: "243", layout: sampleLayout, rotationProfile: "abc_12_6_6", fiammettaEnabled: false }),
        publicResultSha256: () => "a".repeat(64),
        runPlan: async () => ({
          success: false,
          runId: lostAckRunId2,
          runPath: execDir,
          artifactEnvelopePath: execEnvelopePath,
          durationMs: 12,
          solverDurationMs: 10,
          error: "solver failed",
          solver: dummySolver,
        }),
        describeArtifact: async () => ({ key: lostAckRunId2, bytes: 1, sha256: "b".repeat(64) }),
        saveFailureArtifact: async () => ({ key: lostAckRunId2, bytes: 1, sha256: "b".repeat(64) }),
        finalizeAttempt: async (input) => {
          await finalizePlanTaskAttempt(input);
          throw new Error("connection lost after COMMIT");
        },
        reconcileAttemptOutcome: reconcilePlanTaskAttemptOutcome,
        renewLease: renewPlanTaskLease,
        cancelBackendJob: async () => undefined,
        promoteStagedArtifact: promoteStagedPlanArtifact,
        discardStagedArtifact: async () => {
          discardedExec = true;
        },
        releaseCacheLease: releasePlanCacheLease,
        enqueueArtifact: () => true,
      });
      assert.equal(discardedExec, false, "committed_failed must not discard diagnostic directory");
      await assert.doesNotReject(() => stat(execEnvelopePath), "committed_failed must promote staged envelope");
      await rm(execDir, { recursive: true, force: true }).catch(() => undefined);
      await cleanupTestArtifacts({ diagnosticIds: [lostAckRunId2] });

      // 2. Dual-session lock contention on staged cleanup: aged staged file is NOT deleted while task row is locked,
      // and once committed as failed with plan_run, it is promoted instead of deleted.
      const lockTask = await createPlanTask(makeCreateTaskInput(lockUserId, "198.51.100.93", "dual-lock-staged"));
      const claimedLockTask = await claimNextPlanTask(`worker-lock-${randomUUID()}`);
      assert.equal(claimedLockTask?.id, lockTask.id);
      await pool.query(`UPDATE app.plan_task SET lease_expires_at = clock_timestamp() - interval '10 seconds' WHERE id = $1`, [lockTask.id]);
      await mkdir(lockedDir, { recursive: true });
      const lockedStagedPath = path.join(lockedDir, "run-envelope.staged.json");
      const lockedEnvelopePath = path.join(lockedDir, "run-envelope.json");
      await writeFile(lockedStagedPath, JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: lockedRunId,
        taskId: lockTask.id,
        attempt: 1,
        dataOwnerTag: null,
        result: { success: false, runId: lockedRunId, startedAt: new Date().toISOString(), durationMs: 12, solverDurationMs: 10, error: "failed-run" },
      }));
      const oneHourAgo = new Date(Date.now() - 3_600_000);
      await utimes(lockedStagedPath, oneHourAgo, oneHourAgo);

      await lockClient.query("BEGIN");
      await lockClient.query(`SELECT id FROM app.plan_task WHERE id = $1 FOR UPDATE`, [lockTask.id]);
      await resumePendingPlanArtifactFinalizations();
      await assert.doesNotReject(() => stat(lockedStagedPath), "staged dir must not be deleted while task row lock is held");

      await lockClient.query(
        `UPDATE app.plan_task SET status = 'failed', error = 'failed-run', finished_at = clock_timestamp(),
         lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
         encrypted_payload = NULL, payload_iv = NULL, wrapped_data_key = NULL, wrapped_key_iv = NULL, key_version = NULL, schema_version = NULL
         WHERE id = $1`,
        [lockTask.id],
      );
      await lockClient.query(
        `INSERT INTO app.plan_run (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, error_code, artifact_status, created_at, expires_at)
         VALUES ($1, $2, 'maa', 'failed', '243', 1, 1, 'abc_12_6_6', false, 'AIC-PLAN-3004', 'pending', now(), now() + interval '1 day')`,
        [lockedRunId, lockUserId],
      );
      await lockClient.query("COMMIT");

      await resumePendingPlanArtifactFinalizations();
      assert.equal(await waitForPlanArtifactFinalizers(5_000), true);
      await assert.doesNotReject(() => stat(lockedEnvelopePath), "committed failed plan_run must promote staged artifact");
      const promotedRun = await pool.query<{ artifact_status: string }>(
        `SELECT artifact_status FROM app.plan_run WHERE diagnostic_id = $1`,
        [lockedRunId],
      );
      assert.equal(promotedRun.rows[0]?.artifact_status, "complete");

      // 3. Same-HMAC eviction + refill B interception + unavailable fail-closed
      const sourceName = `refill-b-${randomUUID()}`;
      const cacheTask = await createPlanTask(makeCreateTaskInput(cacheUserId, "198.51.100.94", sourceName));
      const cacheWorker = `worker-cache-${randomUUID()}`;
      const claimedCacheTask = await claimNextPlanTask(cacheWorker);
      assert.equal(claimedCacheTask?.id, cacheTask.id);

      const leaseA = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(leaseA.kind, "lease");
      cacheKeys.push(leaseA.keyHmac);
      const resultA = makePublicPlanResult(randomUUID(), "version-A");
      assert.equal(await completePlanCache(leaseA, resultA, dummySolver), true);

      const hitA = await lookupPlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(hitA.kind, "hit");

      // Evict A and refill B under the exact same key_hmac.
      await pool.query(`DELETE FROM app.plan_cache WHERE key_hmac = $1`, [leaseA.keyHmac]);
      const leaseB = await resolvePlanCache({
        layout: sampleLayout,
        operbox: sampleOperbox,
        sourceType: "maa",
        sourceName,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        supportCombinationsEnable: false,
        solver: dummySolver,
      });
      assert.equal(leaseB.kind, "lease");
      const resultB = makePublicPlanResult(randomUUID(), "version-B");
      assert.equal(await completePlanCache(leaseB, resultB, dummySolver), true);

      const staleTaskCommit = await finalizePlanTaskAttempt({
        taskId: cacheTask.id,
        leaseOwner: cacheWorker,
        attempts: 1,
        outcome: { status: "done", result: hitA.result },
        runRecord: {
          diagnosticId: refilledHitRunId,
          userId: cacheUserId,
          sourceType: "maa",
          status: "success",
          layoutTemplate: "243",
          roomCount: 1,
          operatorCount: 1,
          rotation: "abc_12_6_6",
          fiammettaEnable: false,
          executionSource: "cache",
          solver: dummySolver,
        },
        cacheAction: {
          kind: "hit",
          cacheKeyHmac: hitA.keyHmac,
          expectedCacheVersion: hitA.cacheVersion,
          diagnosticId: refilledHitRunId,
          cacheReferenceUserId: cacheUserId,
        },
      });
      assert.equal(staleTaskCommit.committed, false);
      assert.equal(staleTaskCommit.cacheInvalidated, true);

      const staleApiCommit = await commitPlanCacheHitBestEffort({
        cacheKeyHmac: hitA.keyHmac,
        expectedCacheVersion: hitA.cacheVersion,
        diagnosticId: refilledCommitHitRunId,
        cacheReferenceUserId: cacheUserId,
        runRecord: {
          diagnosticId: refilledCommitHitRunId,
          userId: cacheUserId,
          sourceType: "maa",
          status: "success",
          layoutTemplate: "243",
          roomCount: 1,
          operatorCount: 1,
          rotation: "abc_12_6_6",
          fiammettaEnable: false,
          executionSource: "cache",
          solver: dummySolver,
        },
      });
      assert.equal(staleApiCommit, "cache_invalidated");

      const leakedRefs = await pool.query(
        `SELECT diagnostic_id FROM app.plan_cache_reference WHERE diagnostic_id IN ($1, $2)`,
        [refilledHitRunId, refilledCommitHitRunId],
      );
      assert.equal(leakedRefs.rowCount, 0);

      // commitPlanCacheHitBestEffort returns "unavailable" (not "committed") when DB is disabled/unavailable.
      const prevDbEnabled = process.env.BETA_BUSINESS_DB_ENABLED;
      process.env.BETA_BUSINESS_DB_ENABLED = "0";
      try {
        assert.equal(
          await commitPlanCacheHitBestEffort({
            cacheKeyHmac: hitA.keyHmac,
            expectedCacheVersion: hitA.cacheVersion,
            diagnosticId: randomUUID(),
            cacheReferenceUserId: cacheUserId,
            runRecord: {
              diagnosticId: randomUUID(),
              userId: cacheUserId,
              sourceType: "maa",
              status: "success",
              layoutTemplate: "243",
              roomCount: 1,
              operatorCount: 1,
              rotation: "abc_12_6_6",
              fiammettaEnable: false,
              executionSource: "cache",
              solver: dummySolver,
            },
          }),
          "unavailable",
        );
      } finally {
        process.env.BETA_BUSINESS_DB_ENABLED = prevDbEnabled;
      }
    } finally {
      await lockClient.query("ROLLBACK").catch(() => undefined);
      lockClient.release();
      await rm(lostAckDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(lockedDir, { recursive: true, force: true }).catch(() => undefined);
      await cleanupTestArtifacts({
        userIds: [failedUserId, lockUserId, cacheUserId],
        diagnosticIds: [lostAckRunId, lockedRunId, refilledHitRunId, refilledCommitHitRunId],
        cacheKeys,
      });
    }
  },
);
