import assert from "node:assert/strict";
import console from "node:console";
import { register } from "node:module";
import test from "node:test";
import { setTimeout as schedule } from "node:timers";

register("./ts-path-loader.mjs", import.meta.url);

const {
  createPlanWorkerWakeSignal,
  executePlanTask,
  runPlanWorkerDispatcher,
  waitForPlanExecutionUpdates,
} = await import("./plan-worker-runtime.mts");
const { toPublicPlanData, sanitizePublicPlanOutput } = await import("@riic/platform-server/public-plan");
const { normalizePersistedPlanData } = await import("@riic/arknights-domain/persistence");
const { publicPlanSha256 } = await import("@riic/platform-server/plan-result-binding");

function claimedTask(id = "11111111-1111-4111-8111-111111111111") {
  const now = new Date("2026-09-02T00:00:00.000Z");
  return {
    id,
    userId: "user-1",
    status: "running",
    result: null,
    error: null,
    attempts: 1,
    leaseOwner: "worker-1:pid-1:boot",
    leaseExpiresAt: new Date("2026-09-02T00:01:30.000Z"),
    heartbeatAt: now,
    createdAt: now,
    startedAt: now,
    solverStartedAt: null,
    solverFinishedAt: null,
    executionSource: null,
    finishedAt: null,
    expiresAt: new Date("2026-09-03T00:00:00.000Z"),
    payload: {
      layout: { template: "243", rooms: [] },
      operbox: [],
      sourceName: "fixture",
      sourceType: "maa",
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      supportCombinationsEnable: false,
      layoutTemplate: "243",
      roomCount: 1,
      operatorCount: 1,
      dataOwnerTag: null,
      calculationContext: {},
      operboxContentHmac: null,
      operboxHmacKeyVersion: null,
      cacheReferenceUserId: "user-1",
    },
  };
}

function executionHarness(overrides = {}) {
  const calls = [];
  const result = { diagnosticId: "public-result", durationMs: 25 };
  const recordedRuns = [];
  const finalizations = [];
  const dependencies = {
    getCacheSolverIdentity: async () => null,
    resolveCache: async () => ({ kind: "bypass" }),
    markExecutionStarted: async (_id, source) => {
      calls.push(`start:${source}`);
      return true;
    },
    normalizePersisted: (value) => value,
    resolveCalculationContext: () => ({}),
    publicResultSha256: () => "a".repeat(64),
    finalizeAttempt: async (input) => {
      finalizations.push(input);
      if (input.runRecord) {
        recordedRuns.push(input.runRecord);
        calls.push(`record:${input.runRecord.status}`);
      }
      if (input.cacheAction?.kind === "hit") {
        calls.push("cache-reference");
      } else if (input.cacheAction?.kind === "lease") {
        if (input.cacheAction.fallbackUsed) {
          calls.push("lease-release");
        } else {
          calls.push("cache-reference");
          calls.push("cache-complete");
        }
      }
      calls.push(`task:${input.outcome.status}`);
      return { committed: true, runStored: true, referenceStored: true };
    },
    renewLease: async () => ({ renewed: true, leaseExpiresAt: new Date("2026-09-02T00:02:00.000Z") }),
    cancelBackendJob: async (jobId) => { calls.push(`cancel-job:${jobId}`); },
    runPlan: async () => ({
      success: true,
      runId: "22222222-2222-4222-8222-222222222222",
      durationMs: 30,
      solverDurationMs: 25,
      solverStartedAt: "2026-09-02T00:00:00.000Z",
      solverFinishedAt: "2026-09-02T00:00:00.025Z",
      artifactEnvelopePath: "private/run-envelope.json",
      solver: {
        protocol_version: 2,
        plan_schema_version: 100,
        solver_executable_sha256: "c".repeat(64),
        data_fingerprint: "d".repeat(64),
        observed_at: "2026-09-02T00:00:00.000Z",
      },
    }),
    markSolverFinished: async () => { calls.push("solver-finished"); return true; },
    toPublicPlanData: () => result,
    sanitizePublicPlanOutput: (value) => value,
    describeArtifact: async () => ({ key: "artifact", bytes: 1, sha256: "b".repeat(64) }),
    promoteStagedArtifact: async () => { calls.push("artifact-promote"); },
    discardStagedArtifact: async () => { calls.push("artifact-discard"); },
    saveFailureArtifact: async () => { calls.push("failure-artifact"); return null; },
    releaseCacheLease: async () => { calls.push("lease-release"); },
    enqueueArtifact: () => { calls.push("artifact-enqueue"); return true; },
    leaseRenewIntervalMs: 10_000,
    ...overrides,
  };
  return { calls, dependencies, result, recordedRuns, finalizations };
}

test("the worker wake signal latches notifications that arrive before wait", async () => {
  const wake = createPlanWorkerWakeSignal();
  wake.notify();

  let completed = false;
  await wake.wait(10_000).then(() => { completed = true; });

  assert.equal(completed, true);
});

for (const sourceType of ["maa", "skland"]) test(`${sourceType}: a cache hit records current ownership without running the solver`, async () => {
  const task = claimedTask();
  task.payload.sourceType = sourceType;
  task.payload.dataOwnerTag = sourceType === "skland" ? "current-skland-owner" : null;
  const cacheResult = { diagnosticId: "cache-result", durationMs: 3 };
  const { calls, dependencies, recordedRuns } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "c".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async (input) => {
      assert.equal(input.sourceType, sourceType);
      return { kind: "hit", keyHmac: "cache-key", result: cacheResult, lookupDurationMs: 1 };
    },
    runPlan: async () => assert.fail("A cache hit must not invoke the solver"),
  });

  assert.equal(await executePlanTask(task, 0, dependencies), null);
  assert.equal(await waitForPlanExecutionUpdates(1_000), true);
  assert.equal(recordedRuns[0].userId, task.userId);
  assert.equal(recordedRuns[0].dataOwnerTag, task.payload.dataOwnerTag);
  assert.equal(recordedRuns[0].diagnosticId, cacheResult.diagnosticId);
  assert.deepEqual(calls, [
    "start:cache",
    "record:success",
    "cache-reference",
    "task:done",
  ]);
});

test("a solver lease is cached and the artifact is promoted/queued only after atomic task publication", async () => {
  const lease = {
    kind: "lease",
    keyHmac: "cache-key",
    leaseOwner: "lease-owner",
    expectedSolver: {
      protocolVersion: 2,
      planSchemaVersion: 100,
      solverExecutableSha256: "c".repeat(64),
      dataFingerprint: "d".repeat(64),
    },
  };
  const { calls, dependencies } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 2,
      plan_schema_version: 100,
      solver_executable_sha256: "c".repeat(64),
      data_fingerprint: "d".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => lease,
  });

  assert.equal(await executePlanTask(claimedTask(), 2, dependencies), 25);
  assert.equal(await waitForPlanExecutionUpdates(1_000), true);
  assert.deepEqual(calls, [
    "start:solver",
    "solver-finished",
    "record:success",
    "cache-reference",
    "cache-complete",
    "task:done",
    "artifact-promote",
    "artifact-enqueue",
  ]);
});

test("a recovered fallback releases the primary cache lease without publishing into it", async () => {
  const lease = {
    kind: "lease",
    keyHmac: "cache-key",
    leaseOwner: "lease-owner",
    expectedSolver: {
      protocolVersion: 2,
      planSchemaVersion: 100,
      solverExecutableSha256: "c".repeat(64),
      dataFingerprint: "d".repeat(64),
    },
  };
  const { calls, dependencies } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 2,
      plan_schema_version: 100,
      solver_executable_sha256: "c".repeat(64),
      data_fingerprint: "d".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => lease,
  });
  const primaryRun=dependencies.runPlan;
  dependencies.runPlan=async (...args)=>({...await primaryRun(...args),fallbackUsed:true});
  assert.equal(await executePlanTask(claimedTask(),2,dependencies),25);
  await waitForPlanExecutionUpdates(1_000);
  assert.ok(calls.includes("record:success"));assert.ok(calls.includes("task:done"));
  assert.ok(calls.includes("lease-release"));assert.ok(!calls.includes("cache-complete"));
  assert.ok(!calls.includes("cache-reference"));
});

test("a failed solver releases its cache lease before recording the terminal task", async () => {
  const lease = { kind: "lease", keyHmac: "cache-key", leaseOwner: "lease-owner" };
  const task = claimedTask();
  task.payload.operbox = [
    { id: "owned", name: "Owned", own: true, level: 80, elite: 2, potential: 6, rarity: 6 },
    { id: "unowned", name: "Unowned", own: false, level: 1, elite: 0, potential: 1, rarity: 5 },
  ];
  const expectedFailureOperbox = task.payload.operbox.map((operator) => ({ ...operator }));
  const failureArtifacts = [];
  const { calls, dependencies, recordedRuns } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "c".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => lease,
    runPlan: async (input) => {
      input.operbox.splice(0, input.operbox.length, input.operbox[0]);
      throw new Error("solver unavailable");
    },
    saveFailureArtifact: async (input) => {
      calls.push("failure-artifact");
      failureArtifacts.push(input);
      return { key: input.diagnosticId, bytes: 1, sha256: "d".repeat(64) };
    },
  });

  assert.equal(await executePlanTask(task, 1, dependencies), null);
  assert.equal(await waitForPlanExecutionUpdates(1_000), true);
  assert.equal(failureArtifacts.length, 1);
  assert.notEqual(failureArtifacts[0].diagnosticId, task.id);
  assert.match(failureArtifacts[0].diagnosticId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(failureArtifacts, [{
    diagnosticId: failureArtifacts[0].diagnosticId,
    layout: task.payload.layout,
    operbox: expectedFailureOperbox,
    sourceName: task.payload.sourceName,
    rotation: task.payload.rotation,
    fiammettaEnable: task.payload.fiammettaEnable,
    supportCombinationsEnable: false,
    dataOwnerTag: task.payload.dataOwnerTag,
    errorCode: "AIC-SYS-5000",
    diagnosticReason: "solver unavailable",
  }]);
  assert.deepEqual(task.payload.operbox, expectedFailureOperbox);
  assert.equal(recordedRuns[0].diagnosticId, failureArtifacts[0].diagnosticId);
  assert.equal(recordedRuns[0].artifact.key, failureArtifacts[0].diagnosticId);
  assert.equal(recordedRuns[0].artifactStatus, "complete");
  assert.deepEqual(calls, [
    "start:solver",
    "lease-release",
    "failure-artifact",
    "record:failed",
    "task:failed",
  ]);
});

test("an unsuccessful solver response preserves its public error and queues the failure artifact", async () => {
  const unsuccessfulResult = {
    success: false,
    contractVersion: 2,
    runId: "33333333-3333-4333-8333-333333333333",
    durationMs: 30,
    solverDurationMs: 25,
    artifactEnvelopePath: "private/failed-run-envelope.json",
    error: "assignment room trade_1 exceeds capacity 2",
    solver: { solver_executable_sha256: "c".repeat(64) },
    profileJson: {
      schema_version: 5,
      rotation_profile: "abc_12_6_6",
      layout_label: "243",
      operbox_label: "fixture",
      baseline_label: "baseline",
      summary: { owned: 0, tier_up_owned: 0, trade_pool_ready: 0 },
      domains: [],
      rotation: {},
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
    },
    scheduleJson: {
      profile_key: "abc_12_6_6",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        trade: 0,
        manufacture: 0,
        power: 0,
        production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [],
      shifts: [12, 6, 6].map((duration_hours, index) => ({
        index,
        duration_hours,
        efficiencies: {
          manufacture_efficiency: 0,
          power_efficiency: 0,
          trade_efficiency: 0,
          weighted_manufacture: 0,
          weighted_power: 0,
          weighted_trade: 0,
        },
        events: {},
        warnings: [],
        rooms: [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] }],
      })),
    },
  };
  assert.doesNotThrow(() => toPublicPlanData(
    { ...unsuccessfulResult, success: true },
    { layoutLabel: "243", sourceName: "fixture" },
    "task-id",
  ));
  const { calls, dependencies, recordedRuns } = executionHarness({
    runPlan: async () => unsuccessfulResult,
    toPublicPlanData,
  });

  assert.equal(await executePlanTask(claimedTask(), 1, dependencies), 25);
  assert.equal(await waitForPlanExecutionUpdates(1_000), true);
  assert.equal(recordedRuns[0].status, "failed");
  assert.equal(recordedRuns[0].errorCode, "AIC-PLAN-3004");
  assert.equal(recordedRuns[0].artifactStatus, "pending");
  assert.equal(recordedRuns[0].durationMs, 30);
  assert.deepEqual(recordedRuns[0].solver, unsuccessfulResult.solver);
  assert.deepEqual(calls, [
    "start:solver",
    "solver-finished",
    "failure-artifact",
    "record:failed",
    "task:failed",
    "artifact-promote",
    "artifact-enqueue",
  ]);
});

test("failed artifact writes still publish terminal tasks and log redacted diagnostic reasons", async (context) => {
  const logs = [];
  context.mock.method(console, "error", (value) => logs.push(JSON.parse(value)));
  const { calls, dependencies } = executionHarness({
    runPlan: async () => { throw new Error("solver failed token=private-test-value", { cause: new Error("upstream password=private-test-password") }); },
    saveFailureArtifact: async () => { throw new Error("EACCES: mkdir /private/server/storage"); },
  });
  await executePlanTask(claimedTask(), 0, dependencies);
  await waitForPlanExecutionUpdates(1000);
  assert.ok(calls.includes("task:failed"));
  assert.equal(logs[0].event, "plan_failure_artifact_write_failed");
  assert.equal(logs[1].event, "plan_task_failed");
  assert.equal(logs[1].code, "AIC-SYS-5000");
  assert.equal(logs[1].status, 500);
  assert.match(logs[1].message, /solver failed/);
  assert.match(logs[1].cause, /upstream/);
  assert.doesNotMatch(JSON.stringify(logs), /private-test-value|private-test-password|\/private\/server/);
});

test("rejected finalizeAttempt drops staged artifacts without promoting or caching", async () => {
  const lease = {
    kind: "lease",
    keyHmac: "cache-key",
    leaseOwner: "lease-owner",
    expectedSolver: {
      protocolVersion: 2,
      planSchemaVersion: 100,
      solverExecutableSha256: "c".repeat(64),
      dataFingerprint: "d".repeat(64),
    },
  };
  const { calls, dependencies } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 2,
      plan_schema_version: 100,
      solver_executable_sha256: "c".repeat(64),
      data_fingerprint: "d".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => lease,
    finalizeAttempt: async () => {
      calls.push("finalize:rejected");
      return { committed: false, runStored: false, referenceStored: false };
    },
  });

  assert.equal(await executePlanTask(claimedTask(), 3, dependencies), null);
  assert.deepEqual(calls, [
    "start:solver",
    "solver-finished",
    "finalize:rejected",
    "artifact-discard",
    "lease-release",
  ]);
  assert.ok(!calls.includes("artifact-promote"));
  assert.ok(!calls.includes("artifact-enqueue"));
});

test("lease loss during execution cancels backend job and never writes run or cache", async () => {
  const lease = { kind: "lease", keyHmac: "cache-key", leaseOwner: "lease-owner" };
  const { calls, dependencies } = executionHarness({
    leaseRenewIntervalMs: 10,
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "c".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => lease,
    renewLease: async () => ({ renewed: false, leaseExpiresAt: null }),
    runPlan: async (_input, options) => {
      options.onJobSubmitted?.("backend-job-42");
      await new Promise((resolve) => {
        if (options.signal?.aborted) {
          resolve();
          return;
        }
        options.signal?.addEventListener("abort", resolve, { once: true });
      });
      return {
        success: true,
        runId: "22222222-2222-4222-8222-222222222222",
        durationMs: 30,
        solverDurationMs: 25,
      };
    },
  });

  assert.equal(await executePlanTask(claimedTask(), 0, dependencies), null);
  assert.ok(calls.includes("cancel-job:backend-job-42"));
  assert.ok(calls.includes("artifact-discard"));
  assert.ok(calls.includes("lease-release"));
  assert.ok(!calls.some((call) => call.startsWith("record:") || call.startsWith("task:") || call === "artifact-promote"));
});

test("supportCombinationsEnable and explicit invalid rotation reject silently falling back to abc_12_6_6", async () => {
  const task = claimedTask();
  task.payload.supportCombinationsEnable = true;
  let receivedSupport = null;
  let cacheSupport = null;
  const validDeps = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "c".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async (input) => {
      cacheSupport = input.supportCombinationsEnable;
      return { kind: "bypass" };
    },
    runPlan: async (input) => {
      receivedSupport = input.supportCombinationsEnable;
      return { success: true, runId: "r-1", durationMs: 10, solverDurationMs: 8 };
    },
  });
  await executePlanTask(task, 0, validDeps.dependencies);
  assert.equal(cacheSupport, true);
  assert.equal(receivedSupport, true);

  const invalidTask = claimedTask("99999999-9999-4999-8999-999999999999");
  invalidTask.payload.rotation = "invalid_rotation_key";
  let ranSolver = false;
  const invalidDeps = executionHarness({
    runPlan: async () => { ranSolver = true; throw new Error("should not run"); },
  });
  await executePlanTask(invalidTask, 0, invalidDeps.dependencies);
  assert.equal(ranSolver, false);
  assert.equal(invalidDeps.recordedRuns[0].errorCode, "AIC-PLAN-3001");
  assert.ok(invalidDeps.calls.includes("task:failed"));
});

test("dispatcher passes claimed task to execution cleanly", async () => {
  const { dependencies } = executionHarness({
    runPlan: async () => ({ success: true, runId: "2222", durationMs: 30, solverDurationMs: 25 }),
  });

  assert.equal(await executePlanTask(claimedTask(), 0, dependencies), 25);
});

test("the dispatcher fills two bounded slots on each of four least-loaded lanes", async () => {
  const wake = createPlanWorkerWakeSignal();
  const assignments = [];
  const releases = [];
  let claimCount = 0;
  let shuttingDown = false;
  let active = 0;
  let maximumActive = 0;
  const activeByLane = [0, 0, 0, 0];
  const maximumByLane = [0, 0, 0, 0];
  const state = { inFlight: 0, serviceTimeEwmaMs: null };

  await runPlanWorkerDispatcher({
    isShuttingDown: () => shuttingDown,
    state,
    wake,
  }, {
    idlePollMs: 1,
    claim: async () => {
      if (claimCount >= 8) return null;
      claimCount += 1;
      if (claimCount === 8) {
        shuttingDown = true;
        schedule(() => releases.splice(0).forEach((release) => release()), 0);
      }
      return { id: `task-${claimCount}`, attempts: 1 };
    },
    execute: async (_task, serveLane) => {
      assignments.push(serveLane);
      active += 1;
      activeByLane[serveLane] += 1;
      maximumActive = Math.max(maximumActive, active);
      maximumByLane[serveLane] = Math.max(maximumByLane[serveLane], activeByLane[serveLane]);
      await new Promise((resolve) => releases.push(resolve));
      active -= 1;
      activeByLane[serveLane] -= 1;
      return 1_000;
    },
  });

  assert.deepEqual(assignments, [0, 1, 2, 3, 0, 1, 2, 3]);
  assert.equal(maximumActive, 8);
  assert.deepEqual(maximumByLane, [2, 2, 2, 2]);
  assert.equal(state.inFlight, 0);
  assert.equal(state.serviceTimeEwmaMs, 1_000);
});

test("the dispatcher drains cleanly after a claim failure", async () => {
  const wake = createPlanWorkerWakeSignal();
  let shuttingDown = false;
  let executeCount = 0;
  wake.notify();

  await runPlanWorkerDispatcher({
    isShuttingDown: () => shuttingDown,
    state: { inFlight: 0, serviceTimeEwmaMs: null },
    wake,
  }, {
    idlePollMs: 10_000,
    claim: async () => {
      shuttingDown = true;
      throw new Error("database unavailable");
    },
    execute: async () => {
      executeCount += 1;
      return 1;
    },
  });

  assert.equal(executeCount, 0);
});

test("the dispatcher retries a transient claim failure after its safety poll", async () => {
  const wake = createPlanWorkerWakeSignal();
  let claimCount = 0;
  let executeCount = 0;
  let shuttingDown = false;

  await runPlanWorkerDispatcher({
    isShuttingDown: () => shuttingDown,
    state: { inFlight: 0, serviceTimeEwmaMs: null },
    wake,
  }, {
    idlePollMs: 0,
    claim: async () => {
      claimCount += 1;
      if (claimCount === 1) throw new Error("temporary database error");
      shuttingDown = true;
      return { id: "recovered-task", attempts: 1 };
    },
    execute: async () => {
      executeCount += 1;
      return 1_000;
    },
  });

  assert.equal(claimCount, 2);
  assert.equal(executeCount, 1);
});

test("the dispatcher refills a ninth task as soon as one pipeline slot completes", async () => {
  const wake = createPlanWorkerWakeSignal();
  const releases = new Map();
  const assignments = [];
  let claimCount = 0;
  let shuttingDown = false;

  await runPlanWorkerDispatcher({
    isShuttingDown: () => shuttingDown,
    state: { inFlight: 0, serviceTimeEwmaMs: null },
    wake,
  }, {
    idlePollMs: 10_000,
    claim: async () => {
      if (claimCount >= 9) return null;
      claimCount += 1;
      if (claimCount === 8) schedule(() => releases.get("task-1")?.(), 0);
      if (claimCount === 9) {
        shuttingDown = true;
        schedule(() => releases.forEach((release) => release()), 0);
      }
      return { id: `task-${claimCount}`, attempts: 1 };
    },
    execute: async (task, serveLane) => {
      assignments.push([task.id, serveLane]);
      await new Promise((resolve) => releases.set(task.id, resolve));
      return 1_000;
    },
  });

  assert.equal(claimCount, 9);
  assert.equal(assignments.length, 9);
  assert.deepEqual(assignments[8], ["task-9", 0]);
});

test("the dispatcher excludes cache hits and missing solver timings from the service EWMA", async () => {
  const wake = createPlanWorkerWakeSignal();
  const samples = [1_000, null, 2_000, null];
  let claimCount = 0;
  let shuttingDown = false;
  const state = { inFlight: 0, serviceTimeEwmaMs: null };

  await runPlanWorkerDispatcher({
    isShuttingDown: () => shuttingDown,
    state,
    wake,
  }, {
    idlePollMs: 1,
    claim: async () => {
      if (claimCount >= samples.length) return null;
      const index = claimCount;
      claimCount += 1;
      if (claimCount === samples.length) shuttingDown = true;
      return { id: `sample-${index}`, attempts: 1, sample: samples[index] };
    },
    execute: async (task) => task.sample,
  });

  assert.equal(state.serviceTimeEwmaMs, 1_200);
});

test("lease renewal runs throughout resolveCache and finalizeAttempt, and lease loss aborts resolveCache wait", async () => {
  const renewTimes = [];
  let finalizeStarted = false;
  let finalizeResolved = false;
  let renewsDuringFinalize = 0;

  const { dependencies, finalizations } = executionHarness({
    leaseRenewIntervalMs: 10,
    renewLease: async () => {
      renewTimes.push(Date.now());
      if (finalizeStarted && !finalizeResolved) renewsDuringFinalize += 1;
      return { renewed: true, leaseExpiresAt: new Date(Date.now() + 60_000) };
    },
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "c".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => {
      await new Promise((resolve) => schedule(resolve, 35));
      return { kind: "bypass" };
    },
    finalizeAttempt: async (input) => {
      finalizeStarted = true;
      await new Promise((resolve) => schedule(resolve, 35));
      finalizeResolved = true;
      finalizations.push(input);
      return { committed: true, runStored: true, referenceStored: false };
    },
  });

  await executePlanTask(claimedTask(), 0, dependencies);
  assert.ok(renewTimes.length >= 3);
  assert.ok(renewsDuringFinalize >= 1);

  let abortedResolveCache = false;
  const { calls: abortCalls, dependencies: abortDeps } = executionHarness({
    leaseRenewIntervalMs: 10,
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "c".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    renewLease: async () => ({ renewed: false, leaseExpiresAt: null }),
    resolveCache: async (input) => {
      await new Promise((resolve) => {
        if (input.signal?.aborted) {
          abortedResolveCache = true;
          resolve();
          return;
        }
        input.signal?.addEventListener("abort", () => {
          abortedResolveCache = true;
          resolve();
        }, { once: true });
      });
      return { kind: "bypass" };
    },
  });

  assert.equal(await executePlanTask(claimedTask(), 0, abortDeps), null);
  assert.equal(abortedResolveCache, true);
  assert.ok(!abortCalls.includes("start:solver"));
});

test("attempt-scoped runId isolates failure/discard cleanup, skips switched solver cache publish, and still enqueues after promote error", async (context) => {
  const logs = [];
  context.mock.method(console, "error", (value) => logs.push(JSON.parse(value)));
  const discarded = [];
  const runIds = [];
  const releasedLeases = [];
  const task = claimedTask("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  task.attempts = 2;

  const { finalizations, dependencies } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 3,
      solver_executable_sha256: "x".repeat(64),
      data_fingerprint: "fp-x",
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => ({
      kind: "lease",
      keyHmac: "cache-x",
      leaseOwner: "lease-x",
      expectedSolver: {
        protocolVersion: 1,
        planSchemaVersion: 3,
        solverExecutableSha256: "x".repeat(64),
        dataFingerprint: "fp-x",
      },
    }),
    runPlan: async (_input, options) => {
      runIds.push(options.runId);
      return {
        success: true,
        runId: options.runId,
        durationMs: 20,
        solverDurationMs: 15,
        solver: {
          protocol_version: 1,
          plan_schema_version: 3,
          solver_executable_sha256: "y".repeat(64),
          data_fingerprint: "fp-y",
          observed_at: "2026-09-02T00:00:01.000Z",
        },
        runPath: `/tmp/staged/${options.runId}`,
      };
    },
    releaseCacheLease: async (lease) => {
      releasedLeases.push(lease.keyHmac);
    },
    discardStagedArtifact: async (input) => {
      discarded.push(input);
    },
    finalizeAttempt: async (input) => {
      finalizations.push(input);
      return { committed: false, runStored: false, referenceStored: false };
    },
  });

  assert.equal(await executePlanTask(task, 0, dependencies), null);
  assert.notEqual(runIds[0], task.id);
  assert.equal(discarded[0]?.diagnosticId, runIds[0]);
  assert.equal(finalizations[0]?.cacheAction, null);
  assert.deepEqual(releasedLeases, ["cache-x"]);

  const enqueueCalls = [];
  const { dependencies: promoteErrDeps } = executionHarness({
    promoteStagedArtifact: async () => {
      throw new Error("ENOSPC");
    },
    enqueueArtifact: (result) => {
      enqueueCalls.push(result.runId);
    },
  });
  await executePlanTask(claimedTask(), 0, promoteErrDeps);
  assert.equal(enqueueCalls.length, 1);
  assert.ok(logs.some((entry) => entry.event === "plan_artifact_promote_failed"));
});

test("lease renewal errors log and conservatively abort solver past safety deadline", async () => {
  const logged = [];
  let aborted = false;
  const origConsoleError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const { dependencies } = executionHarness({
      leaseTtlMs: 90,
      leaseRenewIntervalMs: 15,
      leaseRenewSafetyMarginMs: 30,
      renewLease: async () => {
        throw new Error("pg connection lost");
      },
      runPlan: async (_input, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("aborted on lease renew failure"));
            },
            { once: true },
          );
        }),
    });

    await assert.doesNotReject(() => executePlanTask(claimedTask(), 0, dependencies));
    assert.equal(aborted, true);
    assert.ok(logged.some((entry) => entry.includes("plan_task_lease_renew_failed")));
  } finally {
    console.error = origConsoleError;
  }
});

test("finalizeAttempt errors reconcile PG outcome: committed_done promotes staged, unknown preserves staged", async () => {
  const promoted = [];
  const enqueued = [];
  const discarded = [];
  const recordedFailures = [];

  const { dependencies: committedDeps } = executionHarness({
    runPlan: async (_input, options) => ({
      success: true,
      runId: options.runId,
      durationMs: 12,
      solverDurationMs: 10,
      runPath: `/tmp/staged/${options.runId}`,
      solver: {
        protocol_version: 2,
        plan_schema_version: 100,
        solver_executable_sha256: "c".repeat(64),
        data_fingerprint: "d".repeat(64),
        observed_at: "2026-09-02T00:00:00.000Z",
      },
    }),
    finalizeAttempt: async () => {
      throw new Error("connection terminated unexpectedly during COMMIT");
    },
    reconcileAttemptOutcome: async () => "committed_done",
    promoteStagedArtifact: async (input) => {
      promoted.push(input.diagnosticId);
    },
    enqueueArtifact: (result) => {
      enqueued.push(result.runId);
    },
    discardStagedArtifact: async (input) => {
      discarded.push(input.diagnosticId);
    },
    recordRun: async (input) => {
      if (input.status !== "success") recordedFailures.push(input.diagnosticId);
    },
  });

  const duration = await executePlanTask(claimedTask("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), 0, committedDeps);
  assert.equal(duration, 10);
  assert.equal(promoted.length, 1);
  assert.equal(enqueued.length, 1);
  assert.equal(discarded.length, 0);
  assert.equal(recordedFailures.length, 0);

  const unknownPromoted = [];
  const unknownDiscarded = [];
  const unknownFailures = [];
  const { dependencies: unknownDeps } = executionHarness({
    runPlan: async (_input, options) => ({
      success: true,
      runId: options.runId,
      durationMs: 12,
      solverDurationMs: 10,
      runPath: `/tmp/staged/${options.runId}`,
      solver: {
        protocol_version: 2,
        plan_schema_version: 100,
        solver_executable_sha256: "c".repeat(64),
        data_fingerprint: "d".repeat(64),
        observed_at: "2026-09-02T00:00:00.000Z",
      },
    }),
    finalizeAttempt: async () => {
      throw new Error("socket closed");
    },
    reconcileAttemptOutcome: async () => "unknown",
    promoteStagedArtifact: async (input) => {
      unknownPromoted.push(input.diagnosticId);
    },
    discardStagedArtifact: async (input) => {
      unknownDiscarded.push(input.diagnosticId);
    },
    recordRun: async (input) => {
      if (input.status !== "success") unknownFailures.push(input.diagnosticId);
    },
  });

  assert.equal(await executePlanTask(claimedTask("cccccccc-cccc-4ccc-8ccc-cccccccccccc"), 0, unknownDeps), null);
  assert.equal(unknownPromoted.length, 0);
  assert.equal(unknownDiscarded.length, 0);
  assert.equal(unknownFailures.length, 0);
});

test("stale cache hit detected at finalizeAttempt falls through to fresh resolve/solve", async () => {
  let resolveCount = 0;
  let runPlanCalled = 0;
  const { calls, dependencies } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 7,
      solver_executable_sha256: "c".repeat(64),
      data_fingerprint: "d".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => {
      resolveCount += 1;
      if (resolveCount === 1) {
        return {
          kind: "hit",
          keyHmac: "stale-hit",
          result: { maa: { plans: [] }, stats: {} },
          solver: {
            protocol_version: 1,
            plan_schema_version: 7,
            solver_executable_sha256: "c".repeat(64),
            data_fingerprint: "d".repeat(64),
            observed_at: "2026-09-02T00:00:00.000Z",
          },
          cacheReferenceUserId: "user-1",
        };
      }
      return { kind: "bypass" };
    },
    finalizeAttempt: async (input) => {
      if (input.cacheAction?.kind === "hit") {
        return { committed: false, runStored: false, referenceStored: false, cacheInvalidated: true };
      }
      return { committed: true, runStored: true, referenceStored: false };
    },
    runPlan: async (_input, options) => {
      runPlanCalled += 1;
      return {
        success: true,
        runId: options.runId,
        durationMs: 18,
        solverDurationMs: 14,
        runPath: `/tmp/staged/${options.runId}`,
        solver: {
          protocol_version: 1,
          plan_schema_version: 7,
          solver_executable_sha256: "c".repeat(64),
          data_fingerprint: "d".repeat(64),
          observed_at: "2026-09-02T00:00:00.000Z",
        },
      };
    },
  });

  const duration = await executePlanTask(claimedTask("dddddddd-dddd-4ddd-8ddd-dddddddddddd"), 0, dependencies);
  assert.equal(duration, 14);
  assert.equal(resolveCount, 2);
  assert.equal(runPlanCalled, 1);
  assert.ok(calls.includes("solver-finished"));
});

test("failure finalizeAttempt error reconciling as committed_failed preserves and promotes staged artifacts", async () => {
  const promoted = [];
  const enqueued = [];
  const discarded = [];
  const { dependencies } = executionHarness({
    runPlan: async (_input, options) => ({
      success: false,
      runId: options.runId,
      durationMs: 12,
      solverDurationMs: 10,
      error: "solver failed",
      runPath: `/tmp/staged/${options.runId}`,
      artifactEnvelopePath: `/tmp/staged/${options.runId}/run-envelope.json`,
      solver: {
        protocol_version: 2,
        plan_schema_version: 100,
        solver_executable_sha256: "c".repeat(64),
        data_fingerprint: "d".repeat(64),
        observed_at: "2026-09-02T00:00:00.000Z",
      },
    }),
    finalizeAttempt: async () => {
      throw new Error("connection lost after COMMIT");
    },
    reconcileAttemptOutcome: async () => "committed_failed",
    promoteStagedArtifact: async (input) => {
      promoted.push(input.runId);
    },
    enqueueArtifact: (result) => {
      enqueued.push(result.runId);
    },
    discardStagedArtifact: async (input) => {
      discarded.push(input.diagnosticId);
    },
  });

  assert.equal(await executePlanTask(claimedTask("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"), 0, dependencies), null);
  assert.equal(discarded.length, 0);
  assert.equal(promoted.length, 1);
  assert.equal(enqueued.length, 1);
});

test("lease renewal timeout uses monotonic clock and aborts even if Date.now moves backwards", async (context) => {
  let fakeWallClock = 1_000_000;
  context.mock.method(Date, "now", () => {
    fakeWallClock -= 10_000;
    return fakeWallClock;
  });
  let aborted = false;
  const { dependencies } = executionHarness({
    leaseTtlMs: 90,
    leaseRenewIntervalMs: 15,
    leaseRenewSafetyMarginMs: 30,
    renewLease: async () => {
      throw new Error("transient pg timeout");
    },
    runPlan: async (_input, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted via monotonic clock"));
          },
          { once: true },
        );
      }),
  });

  await assert.doesNotReject(() => executePlanTask(claimedTask("ffffffff-ffff-4fff-8fff-ffffffffffff"), 0, dependencies));
  assert.equal(aborted, true);
});

test("executePlanTask rejects sub-minute rotation keys (<1 min rounded) and sanitizes cached outputs", async () => {
  const subMinuteTask = claimedTask("12121212-1212-4121-8121-121212121212");
  subMinuteTask.payload.rotation = "auto_0.000001_24";
  let ranSolver = false;
  const subMinuteDeps = executionHarness({
    runPlan: async () => { ranSolver = true; throw new Error("should not run"); },
  });
  await executePlanTask(subMinuteTask, 0, subMinuteDeps.dependencies);
  assert.equal(ranSolver, false);
  assert.equal(subMinuteDeps.recordedRuns[0]?.errorCode, "AIC-PLAN-3001");
  assert.ok(subMinuteDeps.calls.includes("task:failed"));

  const dirtyCacheResult = {
    contractVersion: 2,
    diagnosticId: "dirty-cache-diag",
    durationMs: 7,
    profile: {
      schema_version: 5,
      rotation_profile: "abc_12_6_6",
      layout_label: "243",
      operbox_label: "cached",
      baseline_label: "产品推荐基准",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "leak-summary" },
      domains: [],
      rotation: {},
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
      backend_note: "leak-profile",
      nestedInternal: { cliPath: "/secret/cli" },
    },
    schedule: {
      profile_key: "abc_12_6_6",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        trade: 1,
        manufacture: 0,
        power: 0,
        production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [],
      shifts: [12, 6, 6].map((duration_hours, index) => ({
        index,
        duration_hours,
        efficiencies: {
          manufacture_efficiency: 0,
          power_efficiency: 0,
          trade_efficiency: index === 0 ? 1 : 0,
          weighted_manufacture: 0,
          weighted_power: 0,
          weighted_trade: index === 0 ? 0.5 : 0,
        },
        events: {},
        warnings: [],
        rooms: [{
          room_id: "control",
          facility: "control_center",
          level: 5,
          slots: [{ operator: "阿米娅" }],
          backend_note: "leak-room",
        }],
      })),
      backend_note: "leak-schedule",
      nestedInternal: { solver: { secret: true } },
    },
  };
  const cacheHitHarness = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 2,
      plan_schema_version: 100,
      solver_executable_sha256: "c".repeat(64),
      data_fingerprint: "d".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => ({
      kind: "hit",
      keyHmac: "dirty-cache-key",
      cacheVersion: "v1",
      result: dirtyCacheResult,
      lookupDurationMs: 1,
    }),
    sanitizePublicPlanOutput,
    runPlan: async () => assert.fail("cache hit must not invoke solver"),
  });
  await executePlanTask(claimedTask("34343434-3434-4343-8343-343434343434"), 0, cacheHitHarness.dependencies);
  const committedResult = cacheHitHarness.finalizations[0]?.outcome?.result;
  assert.ok(committedResult);
  const serialized = JSON.stringify(committedResult);
  assert.doesNotMatch(serialized, /nestedInternal|backend_note|cliPath/);
});

test("executePlanTask fails closed when sanitizePublicPlanOutput returns null instead of falling back to raw output", async () => {
  const { calls, dependencies, finalizations, recordedRuns } = executionHarness({
    sanitizePublicPlanOutput: () => null,
  });
  await executePlanTask(claimedTask("78787878-7878-4787-8787-787878787878"), 0, dependencies);
  assert.equal(calls.includes("task:done"), false);
  assert.ok(calls.includes("task:failed"));
  assert.equal(finalizations[0]?.outcome?.status, "failed");
  assert.equal(recordedRuns[0]?.errorCode, "AIC-PLAN-3004");
});

test("executePlanTask validates rotation key BEFORE cache lookup so invalid legacy task with cache hit fails instead of done", async () => {
  const invalidLegacyTask = claimedTask("45454545-4545-4454-8454-454545454545");
  invalidLegacyTask.payload.rotation = "auto_0.000001_24";
  let cacheLookupCalled = 0;
  let solverCalled = 0;
  const { calls, dependencies, recordedRuns, finalizations } = executionHarness({
    getCacheSolverIdentity: async () => ({
      protocol_version: 1,
      plan_schema_version: 7,
      solver_executable_sha256: "c".repeat(64),
      data_fingerprint: "d".repeat(64),
      observed_at: "2026-09-02T00:00:00.000Z",
    }),
    resolveCache: async () => {
      cacheLookupCalled += 1;
      return {
        kind: "hit",
        keyHmac: "would-hit-key",
        cacheVersion: "v1",
        result: { diagnosticId: "should-not-hit", durationMs: 1 },
        lookupDurationMs: 1,
      };
    },
    runPlan: async () => {
      solverCalled += 1;
      throw new Error("should not run solver");
    },
  });

  assert.equal(await executePlanTask(invalidLegacyTask, 0, dependencies), null);
  assert.equal(cacheLookupCalled, 0);
  assert.equal(solverCalled, 0);
  assert.equal(calls.includes("start:cache"), false);
  assert.equal(calls.includes("task:done"), false);
  assert.ok(calls.includes("task:failed"));
  assert.equal(finalizations[0]?.outcome?.status, "failed");
  assert.equal(recordedRuns[0]?.errorCode, "AIC-PLAN-3001");
});

test("executePlanTask hashes the exact final DTO for an 80-char layoutTemplate", async () => {
  const longLayoutTask = claimedTask("56565656-5656-4565-8565-565656565656");
  longLayoutTask.payload.layoutTemplate = "L".repeat(80);
  longLayoutTask.payload.operboxContentHmac = "e".repeat(64);
  longLayoutTask.payload.operboxHmacKeyVersion = "v1";
  const { dependencies, finalizations, recordedRuns } = executionHarness({
    normalizePersisted: normalizePersistedPlanData,
    publicResultSha256: publicPlanSha256,
    toPublicPlanData,
    sanitizePublicPlanOutput,
    runPlan: async (_input, options) => ({
      success: true,
      contractVersion: 2,
      runId: options.runId,
      durationMs: 15,
      solverDurationMs: 10,
      profileJson: {
        schema_version: 5,
        rotation_profile: "abc_12_6_6",
        layout_label: "L".repeat(80),
        operbox_label: "fixture",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      scheduleJson: {
        profile_key: "abc_12_6_6",
        rotation_mode: "timed",
        execution_complete: true,
        daily_is_estimate: false,
        daily: {
          trade: 1,
          manufacture: 0,
          power: 0,
          production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
        },
        drone_accounting: {
          per_shift: [],
          total_battle_records_per_day: 0,
          total_lmd_per_day: 0,
          total_pure_gold_per_day: 0,
        },
        warnings: [],
        shifts: [12, 6, 6].map((duration_hours, index) => ({
          index,
          duration_hours,
          efficiencies: {
            manufacture_efficiency: 0,
            power_efficiency: 0,
            trade_efficiency: index === 0 ? 1 : 0,
            weighted_manufacture: 0,
            weighted_power: 0,
            weighted_trade: index === 0 ? 0.5 : 0,
          },
          events: {},
          warnings: [],
          rooms: [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] }],
        })),
      },
      solver: {
        protocol_version: 2,
        plan_schema_version: 100,
        solver_executable_sha256: "c".repeat(64),
        data_fingerprint: "d".repeat(64),
        observed_at: "2026-09-02T00:00:00.000Z",
      },
    }),
  });

  await executePlanTask(longLayoutTask, 0, dependencies);
  const storedOutcomeResult = finalizations[0]?.outcome?.result;
  assert.ok(storedOutcomeResult);
  assert.equal(storedOutcomeResult.profile.layout_label.length, 80);
  const persisted = normalizePersistedPlanData(storedOutcomeResult, longLayoutTask.payload.rotation);
  assert.ok(persisted);
  assert.equal(recordedRuns[0]?.publicResultSha256, publicPlanSha256(persisted));
});
