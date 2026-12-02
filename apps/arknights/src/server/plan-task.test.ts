import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { BaseBlueprint, OperBoxEntry, PublicPlanData } from "@riic/arknights-domain/types";

register("../../../../scripts/ts-path-loader.mjs", import.meta.url);

const pgDatabaseUrl = (process.env.AUTH_INTEGRATION_DATABASE_URL ?? process.env.DATABASE_URL)?.trim();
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
  cancelPlanTask,
  recoverStaleRunningTasks,
  cleanupExpiredPlanTasks,
  recordPlanWorkerHeartbeat,
  getPlanWorkerHealth,
  currentPlanTaskEtaSeconds,
} = planTaskModule;

const { getDatabasePool } = await import("@riic/platform-server/db");
const { resolvePlanCache } = await import("@riic/platform-server/plan-cache");
const {
  resumePendingPlanArtifactFinalizations,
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
  protocol_version: 8,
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
  { skip: !pgDatabaseUrl ? "DATABASE_URL / AUTH_INTEGRATION_DATABASE_URL not set" : false },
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

      // Hold the admission advisory lock on another transaction and confirm claim does NOT block on it.
      await lockClient.query("BEGIN");
      await lockClient.query("SELECT pg_advisory_xact_lock(hashtextextended('plan-task-admission-v1', 0))");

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
  { skip: !pgDatabaseUrl ? "DATABASE_URL / AUTH_INTEGRATION_DATABASE_URL not set" : false },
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
  { skip: !pgDatabaseUrl ? "DATABASE_URL / AUTH_INTEGRATION_DATABASE_URL not set" : false },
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
  { skip: !pgDatabaseUrl ? "DATABASE_URL / AUTH_INTEGRATION_DATABASE_URL not set" : false },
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
