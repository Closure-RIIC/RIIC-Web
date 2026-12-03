import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { register } from "node:module";
import test from "node:test";

import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

register("../../../scripts/ts-path-loader.mjs", import.meta.url);

const { SolverHttpClient, SolverHttpError } = await import("./solver-http-client.ts");

const tempStorage = await mkdtemp(path.join(tmpdir(), "arkinfra-http-client-test-"));
const originalEnv = {
  BETA_STORAGE_DIR: process.env.BETA_STORAGE_DIR,
  BETA_CLI_RUN_DIR: process.env.BETA_CLI_RUN_DIR,
  INFRA_SOLVER_MODE: process.env.INFRA_SOLVER_MODE,
  INFRA_SOLVER_URL: process.env.INFRA_SOLVER_URL,
  INFRA_CLI_PATH: process.env.INFRA_CLI_PATH,
  ARKNIGHTS_INFRA_DATA_DIR: process.env.ARKNIGHTS_INFRA_DATA_DIR,
  EXPECTED_SOLVER_EXECUTABLE_SHA256: process.env.EXPECTED_SOLVER_EXECUTABLE_SHA256,
};
process.env.BETA_STORAGE_DIR = tempStorage;
process.env.BETA_CLI_RUN_DIR = path.join(tempStorage, "cli-runs");

const infra = await import("./infra.ts");

test.after(async () => {
  process.env.BETA_STORAGE_DIR = originalEnv.BETA_STORAGE_DIR;
  process.env.BETA_CLI_RUN_DIR = originalEnv.BETA_CLI_RUN_DIR;
  process.env.INFRA_SOLVER_MODE = originalEnv.INFRA_SOLVER_MODE;
  process.env.INFRA_SOLVER_URL = originalEnv.INFRA_SOLVER_URL;
  process.env.INFRA_CLI_PATH = originalEnv.INFRA_CLI_PATH;
  process.env.ARKNIGHTS_INFRA_DATA_DIR = originalEnv.ARKNIGHTS_INFRA_DATA_DIR;
  process.env.EXPECTED_SOLVER_EXECUTABLE_SHA256 = originalEnv.EXPECTED_SOLVER_EXECUTABLE_SHA256;
  await rm(tempStorage, { recursive: true, force: true }).catch(() => undefined);
});

async function loadNativeSample(): Promise<{ layout: BaseBlueprint; operbox: OperBoxEntry[] }> {
  const [layoutRaw, operboxRaw] = await Promise.all([
    readFile(new URL("../../arknights-domain/src/layouts/243.json", import.meta.url), "utf8"),
    readFile(new URL("../../../fixtures/operbox_full_e2.json", import.meta.url), "utf8"),
  ]);
  const layout = JSON.parse(layoutRaw) as BaseBlueprint;
  const parsedOperbox = JSON.parse(operboxRaw) as { operbox?: OperBoxEntry[] } | OperBoxEntry[];
  const operbox = Array.isArray(parsedOperbox) ? parsedOperbox : (parsedOperbox.operbox ?? []);
  return { layout, operbox };
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) as Record<string, unknown> : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function validSolveResponse(overrides: {
  rotationMode?: "timed" | "auto_rotation";
  shiftHours?: number[];
  profile?: string;
} = {}) {
  const shiftHours = overrides.shiftHours ?? [16, 8];
  const rotationMode = overrides.rotationMode ?? "auto_rotation";
  const profileName = overrides.profile ?? (rotationMode === "auto_rotation" ? "auto" : "main_backup_24_24");
  const shifts = shiftHours.map((duration, index) => ({
    index,
    duration_hours: duration,
    rooms: {},
    scores: {
      trade: 1,
      manufacture: 2,
      power: 1,
      room_lines: [],
    },
  }));
  return {
    schema_version: 4,
    rotation_mode: rotationMode,
    daily_is_estimate: rotationMode === "auto_rotation",
    maa_execution_complete: true,
    profile: {
      schema_version: 4,
      rotation_profile: profileName,
      layout_label: "243",
      operbox_label: "sample",
      baseline_label: "baseline",
      summary: { owned: 10, tier_up_owned: 2, trade_pool_ready: 3 },
      domains: [{ id: "trade" }],
      rotation: {
        daily_trade_efficiency: 2,
        daily_manufacture_efficiency: 4,
        daily_power_efficiency: 2,
      },
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
    },
    maa: {
      title: "test",
      description: "desc",
      planTimes: shifts.length,
      plans: shifts.map((shift, index) => ({
        name: `shift-${index + 1}`,
        period: [["00:00", "23:59"]],
        rooms: {
          control: [{ operators: ["阿米娅"] }],
        },
        duration_hours: shift.duration_hours,
      })),
    },
    rotation: {
      profile: profileName,
      rotation_mode: rotationMode,
      auto_rotation: rotationMode === "auto_rotation"
        ? { mode: "auto_rotation", timing: { shift_hours: shiftHours } }
        : null,
      daily_is_estimate: rotationMode === "auto_rotation",
      maa_execution_complete: true,
      warnings: rotationMode === "auto_rotation" ? ["自动轮换估算"] : [],
      shifts,
      daily: { trade: 2, manufacture: 4, power: 2 },
    },
  };
}

test("SolverHttpClient handles /healthz, /v1/capabilities, /v1/solve, /v1/jobs, cancel on abort, and manual/mood endpoints", async () => {
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
  let jobGetCount = 0;

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const body = method === "POST" ? await readJsonBody(req) : undefined;
    calls.push({ method, url, body });

    if (method === "GET" && url === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        data_fingerprint: "fp-20261201",
        solver_executable_sha256: "a".repeat(64),
        lanes: {
          fast: { busy: 0, total: 2 },
          slow: { busy: 0, total: 2 },
        },
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      return sendJson(res, 200, {
        protocol_version: 1,
        solver_executable_sha256: "a".repeat(64),
        data_fingerprint: "fp-20261201",
        supported_plan_schema_versions: [1, 2, 3, 4, 5, 6, 7, 8],
      });
    }
    if (method === "POST" && url === "/v1/solve") {
      return sendJson(res, 200, validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] }));
    }
    if (method === "POST" && url === "/v1/jobs") {
      jobGetCount = 0;
      const clientJobKey = String(body?.client_job_key ?? "");
      const isAbort = clientJobKey === "task:abort-case:attempt:1";
      return sendJson(res, 202, {
        job_id: isAbort ? "job-abort" : "job-ok",
        client_job_key: clientJobKey,
        task_id: isAbort ? "abort-case" : "ok-case",
        attempt: 1,
        status: "pending",
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-ok") {
      jobGetCount += 1;
      if (jobGetCount === 1) {
        return sendJson(res, 200, {
          job_id: "job-ok",
          client_job_key: "task:ok-case:attempt:1",
          task_id: "ok-case",
          attempt: 1,
          status: "running",
        });
      }
      return sendJson(res, 200, {
        job_id: "job-ok",
        client_job_key: "task:ok-case:attempt:1",
        task_id: "ok-case",
        attempt: 1,
        status: "succeeded",
        elapsed_ms: 42,
        result: validSolveResponse({ rotationMode: "auto_rotation", shiftHours: [16, 8] }),
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-abort") {
      return sendJson(res, 200, {
        job_id: "job-abort",
        client_job_key: "task:abort-case:attempt:1",
        task_id: "abort-case",
        attempt: 1,
        status: "running",
      });
    }
    if (method === "DELETE" && url === "/v1/jobs/job-abort") {
      return sendJson(res, 200, {
        job_id: "job-abort",
        client_job_key: "task:abort-case:attempt:1",
        task_id: "abort-case",
        attempt: 1,
        status: "cancelled",
      });
    }
    if (method === "POST" && url === "/v1/manual/evaluate") {
      return sendJson(res, 200, {
        daily: {
          trade: 2,
          manufacture: 4,
          power: 1,
          production: { lmd: 1000, pure_gold: 20, battle_records: 10, originium_shards: 0, orundum: 0 },
        },
        drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
        effective_dorm_locks: [],
        elapsed_ms: 12,
        maa_lossy_notes: [],
        maa_plan: { title: "manual", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
        mode: "efficiency",
        rooms_by_shift: [[]],
        shifts: [{
          index: 0,
          duration_hours: 12,
          manufacture_efficiency: 4,
          power_efficiency: 1,
          trade_efficiency: 2,
          weighted_manufacture: 4,
          weighted_power: 1,
          weighted_trade: 2,
        }],
        warnings: [],
      });
    }
    if (method === "POST" && url === "/v1/mood/simulate") {
      return sendJson(res, 200, {
        breakpoints: [0, 24],
        cycle_ends: [{ Amiya: 24 }],
        effective_dorm_locks: [],
        elapsed_ms: 8,
        events: [],
        idle_candidates: [],
        input_version: "1",
        names: ["Amiya"],
        points: [],
        segments: [],
        total_hours: 24,
        warnings: [],
      });
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const client = new SolverHttpClient({ baseUrl, jobPollIntervalMs: 10 });
    const health = await client.healthz();
    assert.equal(health.ok, true);
    assert.equal(health.data_fingerprint, "fp-20261201");

    const caps = await client.capabilities();
    assert.equal(caps.protocol_version, 1);
    assert.equal(caps.data_fingerprint, "fp-20261201");

    const { layout, operbox } = await loadNativeSample();
    const solved = await client.solve({
      layout: layout as never,
      operbox: operbox as never,
      options: { rotation: "main_backup_24_24" },
    });
    assert.equal(solved.response.rotation_mode, "timed");

    const jobResult = await client.runJobAndWait({
      clientJobKey: "task:ok-case:attempt:1",
      taskId: "ok-case",
      attempt: 1,
      pollIntervalMs: 10,
      request: {
        layout: layout as never,
        operbox: operbox as never,
        options: { rotation: { topology: "auto", shift_hours: [16, 8] } },
      },
    });
    assert.equal(jobResult.job.status, "succeeded");
    assert.equal(jobResult.elapsedMs, 42);
    const submitCall = calls.find((call) => call.method === "POST" && call.url === "/v1/jobs");
    assert.equal(submitCall?.body?.client_job_key, "task:ok-case:attempt:1");

    const abortController = new AbortController();
    await assert.rejects(
      () =>
        client.runJobAndWait({
          clientJobKey: "task:abort-case:attempt:1",
          taskId: "abort-case",
          attempt: 1,
          pollIntervalMs: 10,
          signal: abortController.signal,
          onSubmitted: () => {
            setTimeout(() => abortController.abort(), 15);
          },
          request: { layout: layout as never, operbox: operbox as never },
        }),
      (error: unknown) => error instanceof SolverHttpError && error.code === "ABORTED",
    );
    assert.ok(calls.some((call) => call.method === "DELETE" && call.url === "/v1/jobs/job-abort"));

    const manual = await client.evaluateManual({
      layout: layout as never,
      operbox: operbox as never,
      mode: "efficiency",
      shifts: [{ duration_hours: 12 }],
    });
    assert.equal(manual.mode, "efficiency");

    const mood = await client.simulateMood({
      input_version: "1",
      layout: layout as never,
      operbox: operbox as never,
      shifts: [{ duration_hours: 12 }],
    });
    assert.equal(mood.total_hours, 24);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("HTTP backend mode works with nonexistent local CLI/data paths, rejects 16/8->24/24 mismatch, and fails closed when unavailable", async () => {
  let forceMismatched24 = false;
  let forceDown = false;
  let lastSolveRequestBody: Record<string, unknown> | undefined;

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (forceDown) {
      return sendJson(res, 503, { code: "BACKEND_BUSY", message: "backend unavailable", retryable: true });
    }
    if (method === "GET" && url === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        data_fingerprint: "fp-http-only",
        solver_executable_sha256: "d".repeat(64),
        lanes: { fast: { busy: 0, total: 2 }, slow: { busy: 0, total: 2 } },
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      return sendJson(res, 200, {
        protocol_version: 1,
        solver_executable_sha256: "d".repeat(64),
        data_fingerprint: "fp-http-only",
        supported_plan_schema_versions: [1, 2, 3, 4, 5, 6, 7, 8],
      });
    }
    if (method === "POST" && url === "/v1/solve") {
      lastSolveRequestBody = await readJsonBody(req);
      return sendJson(
        res,
        200,
        validSolveResponse({
          rotationMode: "auto_rotation",
          shiftHours: forceMismatched24 ? [24, 24] : [16, 8],
        }),
      );
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  process.env.INFRA_SOLVER_URL = baseUrl;
  process.env.INFRA_CLI_PATH = path.join(tempStorage, "nonexistent", "infra-cli");
  process.env.ARKNIGHTS_INFRA_DATA_DIR = path.join(tempStorage, "nonexistent", "data");

  try {
    const health = await infra.getHealth();
    assert.equal(health.ok, true);
    assert.equal(health.cliReady, true);
    assert.equal(health.cliPath, null);
    assert.equal(health.dataPath, null);
    assert.equal(health.serve?.fingerprint?.solverExecutableSha256, "d".repeat(64));

    // Verify cold-start identity lookup resolves via HTTP /v1/capabilities instead of skipping cache.
    const identity = await infra.getPlanCacheSolverIdentity();
    assert.equal(identity?.data_fingerprint, "fp-http-only");
    assert.equal(identity?.solver_executable_sha256, "d".repeat(64));
    assert.equal(infra.getCachedPlanCacheSolverIdentity()?.data_fingerprint, "fp-http-only");

    const { layout, operbox } = await loadNativeSample();
    const okRun = await infra.runPlan({
      layout,
      operbox,
      sourceName: "http-only-test",
      rotation: { topology: "auto", shift_hours: [16, 8] },
      supportCombinationsEnable: true,
    });
    assert.equal(okRun.success, true);
    assert.equal(
      (lastSolveRequestBody?.options as Record<string, unknown> | undefined)?.support_combinations_enable,
      true,
    );

    // Explicit auto [16, 8] but HTTP backend returns [24, 24] -> must reject (success: false), never cache 24/24.
    forceMismatched24 = true;
    const mismatchedRun = await infra.runPlan({
      layout,
      operbox,
      sourceName: "http-mismatch-test",
      rotation: { topology: "auto", shift_hours: [16, 8] },
      supportCombinationsEnable: false,
    });
    assert.equal(mismatchedRun.success, false);
    assert.match(String(mismatchedRun.error ?? ""), /incomplete or mismatched rotation/);

    // Backend outage must fail closed without falling back to nonexistent local infra-cli.
    forceMismatched24 = false;
    forceDown = true;
    await assert.rejects(
      () =>
        infra.runPlan({
          layout,
          operbox,
          sourceName: "http-down-test",
          rotation: "abc_12_6_6",
        }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("runJobAndWait rejects POST/GET identity mismatches without issuing DELETE on colliding job_id", async () => {
  const deletes: string[] = [];
  let mode: "submit-mismatch" | "poll-mismatch" = "submit-mismatch";
  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "DELETE") {
      deletes.push(url);
      return sendJson(res, 200, { status: "cancelled" });
    }
    if (method === "POST" && url === "/v1/jobs") {
      if (mode === "submit-mismatch") {
        return sendJson(res, 202, {
          job_id: "job-foreign-1",
          client_job_key: "task:other-task:attempt:9",
          task_id: "other-task",
          attempt: 9,
          status: "pending",
        });
      }
      return sendJson(res, 202, {
        job_id: "job-collide-1",
        client_job_key: "task:my-task:attempt:2",
        task_id: "my-task",
        attempt: 2,
        status: "pending",
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-collide-1") {
      return sendJson(res, 200, {
        job_id: "job-collide-1",
        client_job_key: "task:other-task:attempt:1",
        task_id: "other-task",
        attempt: 1,
        status: "succeeded",
        elapsed_ms: 5,
        result: validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] }),
      });
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new SolverHttpClient({ baseUrl: `http://127.0.0.1:${address.port}`, jobPollIntervalMs: 5 });

  try {
    const { layout, operbox } = await loadNativeSample();
    mode = "submit-mismatch";
    await assert.rejects(
      () =>
        client.runJobAndWait({
          clientJobKey: "task:my-task:attempt:2",
          taskId: "my-task",
          attempt: 2,
          request: { layout: layout as never, operbox: operbox as never },
        }),
      (error: unknown) => error instanceof SolverHttpError && error.code === "JOB_IDENTITY_MISMATCH",
    );

    mode = "poll-mismatch";
    await assert.rejects(
      () =>
        client.runJobAndWait({
          clientJobKey: "task:my-task:attempt:2",
          taskId: "my-task",
          attempt: 2,
          request: { layout: layout as never, operbox: operbox as never },
        }),
      (error: unknown) => error instanceof SolverHttpError && error.code === "JOB_IDENTITY_MISMATCH",
    );
    assert.deepEqual(deletes, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("HTTP backend maps timeouts to AIC-PLAN-3003, preserves CANCELLED/ABORTED, checks protocol readiness, and enforces explicit mode", async () => {
  let scenario: "fast_timeout" | "http_408" | "cancelled_408" | "incompatible_caps" | "bad_manual_empty" | "bad_mood_empty" =
    "fast_timeout";
  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "GET" && url === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        data_fingerprint: "fp-edge",
        solver_executable_sha256: "e".repeat(64),
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      if (scenario === "incompatible_caps") {
        return sendJson(res, 200, {
          protocol_version: 2,
          solver_executable_sha256: "e".repeat(64),
          data_fingerprint: "fp-edge",
          supported_plan_schema_versions: [1, 2, 3, 4],
        });
      }
      return sendJson(res, 200, {
        protocol_version: 1,
        solver_executable_sha256: "e".repeat(64),
        data_fingerprint: "fp-edge",
        supported_plan_schema_versions: [1, 2, 3, 4, 5, 6, 7],
      });
    }
    if (method === "POST" && url === "/v1/solve") {
      if (scenario === "fast_timeout") {
        return sendJson(res, 504, { code: "FAST_TIMEOUT", message: "fast timed out", retryable: true });
      }
      if (scenario === "http_408") {
        return sendJson(res, 408, { code: "SOLVE_TIMEOUT", message: "solve timed out", retryable: true });
      }
      if (scenario === "cancelled_408") {
        return sendJson(res, 408, { code: "CANCELLED", message: "client cancelled", retryable: false });
      }
    }
    if (method === "POST" && url === "/v1/manual/evaluate") {
      return sendJson(res, 200, { maa_plan: { plans: [] } });
    }
    if (method === "POST" && url === "/v1/mood/simulate") {
      return sendJson(res, 200, {});
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const savedMode = process.env.INFRA_SOLVER_MODE;
  const savedUrl = process.env.INFRA_SOLVER_URL;
  const savedExpectedSha = process.env.EXPECTED_SOLVER_EXECUTABLE_SHA256;

  try {
    process.env.INFRA_SOLVER_MODE = "http";
    delete process.env.INFRA_SOLVER_URL;
    const { layout, operbox } = await loadNativeSample();
    await assert.rejects(
      () => infra.runPlan({ layout, operbox, sourceName: "missing-url", rotation: "main_backup_24_24" }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );

    process.env.INFRA_SOLVER_URL = baseUrl;
    delete process.env.EXPECTED_SOLVER_EXECUTABLE_SHA256;

    scenario = "fast_timeout";
    await assert.rejects(
      () => infra.runPlan({ layout, operbox, sourceName: "fast-timeout", rotation: "main_backup_24_24" }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3003",
    );

    scenario = "http_408";
    await assert.rejects(
      () => infra.runPlan({ layout, operbox, sourceName: "http-408", rotation: "main_backup_24_24" }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3003",
    );

    scenario = "cancelled_408";
    await assert.rejects(
      () => infra.runPlan({ layout, operbox, sourceName: "cancelled-408", rotation: "main_backup_24_24" }),
      (error: unknown) =>
        error instanceof Error
        && "code" in error
        && (error as { code?: unknown }).code !== "AIC-PLAN-3004"
        && "status" in error
        && (error as { status?: unknown }).status === 499,
    );

    scenario = "incompatible_caps";
    const health = await infra.getHealth();
    assert.equal(health.cliReady, false);
    assert.equal(await infra.getPlanCacheSolverIdentity(), null);

    scenario = "bad_manual_empty";
    await assert.rejects(
      () =>
        infra.evaluateManualScheduleWithBackend({
          layout,
          operbox,
          mode: "efficiency",
          shifts: [{ duration_hours: 12 }],
        }),
      (error: unknown) =>
        error instanceof Error
        && "status" in error
        && (error as { status?: unknown }).status === 502,
    );

    scenario = "bad_mood_empty";
    await assert.rejects(
      () =>
        infra.simulateMoodWithBackend({
          input_version: "1",
          layout,
          operbox,
          shifts: [{ duration_hours: 12 }],
        }),
      (error: unknown) =>
        error instanceof Error
        && "status" in error
        && (error as { status?: unknown }).status === 502,
    );
  } finally {
    process.env.INFRA_SOLVER_MODE = savedMode;
    process.env.INFRA_SOLVER_URL = savedUrl;
    process.env.EXPECTED_SOLVER_EXECUTABLE_SHA256 = savedExpectedSha;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /v1/jobs timeout reconciles by client_job_key and transient poll errors retry cleanly", async () => {
  let postCount = 0;
  let getCount = 0;
  const seenKeys: string[] = [];
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "POST" && url === "/v1/jobs") {
      const body = await readJsonBody(req);
      seenKeys.push(String(body.client_job_key ?? ""));
      postCount += 1;
      const delayMs = postCount === 1 ? 80 : 0;
      setTimeout(() => {
        if (!res.writableEnded) {
          sendJson(res, 202, {
            job_id: "job-reconcile-1",
            client_job_key: "task:recon:attempt:1",
            task_id: "recon",
            attempt: 1,
            status: "pending",
          });
        }
      }, delayMs);
      return;
    }
    if (method === "GET" && url === "/v1/jobs/job-reconcile-1") {
      getCount += 1;
      if (getCount === 1) {
        return sendJson(res, 502, { code: "TEMPORARY_BAD_GATEWAY", message: "retry", retryable: true });
      }
      return sendJson(res, 200, {
        job_id: "job-reconcile-1",
        client_job_key: "task:recon:attempt:1",
        task_id: "recon",
        attempt: 1,
        status: "succeeded",
        elapsed_ms: 19,
        result: validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] }),
      });
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new SolverHttpClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    jobPollIntervalMs: 5,
    defaultTimeoutMs: 25,
  });

  try {
    const { layout, operbox } = await loadNativeSample();
    const result = await client.runJobAndWait({
      clientJobKey: "task:recon:attempt:1",
      expectedTaskId: "recon",
      expectedAttempt: 1,
      timeoutMs: 2_000,
      request: { layout: layout as never, operbox: operbox as never },
    });
    assert.equal(result.job.job_id, "job-reconcile-1");
    assert.equal(result.elapsedMs, 19);
    assert.equal(postCount, 2);
    assert.deepEqual(seenKeys, ["task:recon:attempt:1", "task:recon:attempt:1"]);
    assert.equal(getCount, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
