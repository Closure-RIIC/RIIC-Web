import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { register } from "node:module";
import test from "node:test";

import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import type { MoodSimulateRequest } from "@riic/contracts/solver-http";

register("../../../scripts/ts-path-loader.mjs", import.meta.url);

const { SolverHttpClient, SolverHttpError } = await import("./solver-http-client.ts");

const tempStorage = await mkdtemp(path.join(tmpdir(), "arkinfra-http-client-test-"));
const originalEnv = {
  BETA_STORAGE_DIR: process.env.BETA_STORAGE_DIR,
  BETA_CLI_RUN_DIR: process.env.BETA_CLI_RUN_DIR,
  INFRA_SOLVER_URL: process.env.INFRA_SOLVER_URL,
  INFRA_CLI_PATH: process.env.INFRA_CLI_PATH,
  ARKNIGHTS_INFRA_DATA_DIR: process.env.ARKNIGHTS_INFRA_DATA_DIR,
  INFRA_CLI_EXPECTED_SHA256: process.env.INFRA_CLI_EXPECTED_SHA256,
};
process.env.BETA_STORAGE_DIR = tempStorage;
process.env.BETA_CLI_RUN_DIR = path.join(tempStorage, "cli-runs");

const infra = await import("./infra.ts");

const moodSizeTestRequest: MoodSimulateRequest = {
  contract_version: 2,
  layout: { template: "243", drone_cap: 235, rooms: [] },
  operbox: [],
  shifts: [{ duration_hours: 24 }],
  input_version: "size-test",
};

test("simulateMood rejects an oversized declared length before reading and cancels the response", async () => {
  let cancelled = false;
  let pulls = 0;
  const body = new ReadableStream({
    pull() { pulls++; },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const client = new SolverHttpClient({
    baseUrl: "http://solver.test",
    fetchImpl: async () => new Response(body, { headers: { "Content-Length": String(128 * 1024 * 1024 + 1) } }),
  });
  await assert.rejects(client.simulateMood(moodSizeTestRequest), { status: 502, code: "INVALID_RESPONSE" });
  assert.equal(pulls, 0);
  assert.equal(cancelled, true);
});

test("counts streamed bytes despite an understated length, including split UTF-8 sequences", async () => {
  const payload = new TextEncoder().encode('{"name":"阿米娅"}');
  const chunks = [payload.subarray(0, 10), payload.subarray(10)];
  let cancelled = 0;
  const client = new SolverHttpClient({
    baseUrl: "http://solver.test",
    fetchImpl: async () => {
      let offset = 0;
      const body = new ReadableStream({
        pull(controller) {
          const chunk = chunks[offset++];
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel() { cancelled++; },
      }, { highWaterMark: 0 });
      return new Response(body, { headers: { "Content-Length": "1" } });
    },
  });
  await assert.rejects(
    client["requestJsonWithHeaders"]("GET", "/size-test", { maxBytes: payload.byteLength - 1 }),
    { status: 502, code: "INVALID_RESPONSE" },
  );
  assert.equal(cancelled, 1);
  const exact = await client["requestJsonWithHeaders"]("GET", "/size-test", { maxBytes: payload.byteLength });
  assert.deepEqual(exact.data, { name: "阿米娅" });
});

test("aborting a mood request cancels an in-progress response read", async () => {
  const controller = new AbortController();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let cancelled = false;
  const client = new SolverHttpClient({
    baseUrl: "http://solver.test",
    fetchImpl: async () => new Response(new ReadableStream({
      pull() { markStarted(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 })),
  });
  const pending = client.simulateMood(moodSizeTestRequest, { signal: controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, { status: 499, code: "ABORTED" });
  assert.equal(cancelled, true);
});

test.after(async () => {
  process.env.BETA_STORAGE_DIR = originalEnv.BETA_STORAGE_DIR;
  process.env.BETA_CLI_RUN_DIR = originalEnv.BETA_CLI_RUN_DIR;
  process.env.INFRA_SOLVER_URL = originalEnv.INFRA_SOLVER_URL;
  process.env.INFRA_CLI_PATH = originalEnv.INFRA_CLI_PATH;
  process.env.ARKNIGHTS_INFRA_DATA_DIR = originalEnv.ARKNIGHTS_INFRA_DATA_DIR;
  process.env.INFRA_CLI_EXPECTED_SHA256 = originalEnv.INFRA_CLI_EXPECTED_SHA256;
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

function makeCapabilitiesPayload(overrides: Record<string, unknown> = {}) {
  return {
    http_api_version: "v1",
    contract_version: 2,
    schedule_model: "isomorphic_shifts_v1",
    solver_executable_sha256: "a".repeat(64),
    solver_git_commit: "deadbeef",
    solver_built_at: "2026-12-01T00:00:00Z",
    data_fingerprint: "fp-20261201",
    features: ["solve", "jobs", "manual_evaluate", "mood_simulate", "schedule_import", "schedule_export"],
    lanes: {
      fast: { busy: 0, total: 2 },
      slow: { busy: 0, total: 2 },
    },
    ...overrides,
  };
}

function makeShift(index: number, durationHours: number) {
  return {
    index,
    duration_hours: durationHours,
    efficiencies: {
      manufacture_efficiency: 2,
      power_efficiency: 1,
      trade_efficiency: 1,
      weighted_manufacture: 2,
      weighted_power: 1,
      weighted_trade: 1,
    },
    events: {},
    warnings: [],
    rooms: [
      {
        room_id: "control",
        facility: "control_center",
        level: 5,
        slots: [{ operator: "阿米娅" }],
      },
    ],
  };
}

function validSolveResponse(overrides: {
  rotationMode?: "timed" | "auto_rotation";
  shiftHours?: number[];
  profile?: string;
  contractVersion?: number;
} = {}) {
  const shiftHours = overrides.shiftHours ?? [16, 8];
  const rotationMode = overrides.rotationMode ?? "auto_rotation";
  const profileName = overrides.profile ?? (rotationMode === "auto_rotation" ? "auto" : "main_backup_24_24");
  const shifts = shiftHours.map((duration, index) => makeShift(index, duration));
  return {
    contract_version: overrides.contractVersion ?? 2,
    profile: {
      schema_version: 5,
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
    schedule: {
      profile_key: profileName,
      rotation_mode: rotationMode,
      execution_complete: true,
      daily_is_estimate: rotationMode === "auto_rotation",
      daily: {
        trade: 2,
        manufacture: 4,
        power: 2,
        production: { lmd: 1000, pure_gold: 20, battle_records: 10, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: rotationMode === "auto_rotation" ? [{ code: "auto_est", message: "自动轮换估算" }] : [],
      ...(rotationMode === "auto_rotation" && shiftHours.length === 2
        ? {
            auto_metadata: {
              mode: "auto_rotation",
              complete: true,
              fiammetta: { enabled: false, exchanges: [] },
              timing: { shift_hours: [shiftHours[0], shiftHours[1]] },
              constant_dorm_support: [],
            },
          }
        : {}),
      shifts,
    },
    training_advice: {
      schema_version: 2,
      context: {},
      newbie_section_status: "complete",
      incomplete_newbie: [],
      combinations: [],
      recommendations: [],
    },
  };
}

function validManualResponse(mode = "efficiency") {
  return {
    contract_version: 2,
    mode,
    schedule: {
      profile_key: "manual",
      rotation_mode: "manual",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        trade: 2,
        manufacture: 4,
        power: 1,
        production: { lmd: 1000, pure_gold: 20, battle_records: 10, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [],
      shifts: [makeShift(0, 12)],
    },
    warnings: [],
    effective_dorm_locks: [],
    elapsed_ms: 12,
  };
}

test("SolverHttpClient handles /healthz, /v1/capabilities, /v1/solve, /v1/jobs, cancel on abort, manual/mood, and import/export endpoints", async () => {
  const calls: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body?: Record<string, unknown> }> = [];
  let jobGetCount = 0;

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const body = method === "POST" ? await readJsonBody(req) : undefined;
    calls.push({ method, url, headers: req.headers, body });

    if (method === "GET" && url === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        http_api_version: "v1",
        data_fingerprint: "fp-20261201",
        solver_executable_sha256: "a".repeat(64),
        lanes: { fast: { busy: 0, total: 2 }, slow: { busy: 0, total: 2 } },
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      return sendJson(res, 200, makeCapabilitiesPayload());
    }
    if (method === "POST" && url === "/v1/solve") {
      return sendJson(res, 200, validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] }));
    }
    if (method === "POST" && url === "/v1/jobs") {
      jobGetCount = 0;
      const clientJobKey = String(body?.client_job_key ?? "");
      const isAbort = clientJobKey === "task:abort-case:attempt:1";
      return sendJson(res, 202, {
        job_id: isAbort ? "job-000000000001-2" : "job-000000000001-1",
        client_job_key: clientJobKey,
        task_id: isAbort ? "abort-case" : "ok-case",
        attempt: 1,
        status: "pending",
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-000000000001-1") {
      jobGetCount += 1;
      if (jobGetCount === 1) {
        return sendJson(res, 200, {
          job_id: "job-000000000001-1",
          client_job_key: "task:ok-case:attempt:1",
          task_id: "ok-case",
          attempt: 1,
          status: "running",
        });
      }
      return sendJson(res, 200, {
        job_id: "job-000000000001-1",
        client_job_key: "task:ok-case:attempt:1",
        task_id: "ok-case",
        attempt: 1,
        status: "succeeded",
        elapsed_ms: 42,
        result: validSolveResponse({ rotationMode: "auto_rotation", shiftHours: [16, 8] }),
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-000000000001-2") {
      return sendJson(res, 200, {
        job_id: "job-000000000001-2",
        client_job_key: "task:abort-case:attempt:1",
        task_id: "abort-case",
        attempt: 1,
        status: "running",
      });
    }
    if (method === "DELETE" && url === "/v1/jobs/job-000000000001-2") {
      return sendJson(res, 200, {
        job_id: "job-000000000001-2",
        client_job_key: "task:abort-case:attempt:1",
        task_id: "abort-case",
        attempt: 1,
        status: "cancelled",
      });
    }
    if (method === "POST" && url === "/v1/manual/evaluate") {
      return sendJson(res, 200, validManualResponse("efficiency"));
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
    if (method === "POST" && url === "/v1/schedule/import") {
      return sendJson(res, 200, {
        detected_format: "maa",
        layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [] },
        schedule: { schedule_mode: "sequential", shifts: [{ duration_hours: 12, rooms: [] }] },
        lossy_notes: [],
      });
    }
    if (method === "POST" && url === "/v1/schedule/export") {
      return sendJson(res, 200, {
        target_format: "maa",
        maa_document: {
          title: "test",
          description: "desc",
          plans: [{ name: "B1", period: [["00:00", "23:59"]], rooms: {} }],
        },
        lossy_notes: [],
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
    assert.equal(health.http_api_version, "v1");
    assert.equal(health.data_fingerprint, "fp-20261201");

    const caps = await client.capabilities();
    assert.equal(caps.http_api_version, "v1");
    assert.equal(caps.contract_version, 2);
    assert.equal(caps.schedule_model, "isomorphic_shifts_v1");
    assert.equal(caps.data_fingerprint, "fp-20261201");

    const { layout, operbox } = await loadNativeSample();
    const solved = await client.solve({
      contract_version: 2,
      layout: layout as never,
      operbox: operbox as never,
      options: { rotation: "main_backup_24_24" },
    });
    assert.equal(solved.response.contract_version, 2);
    assert.equal(solved.response.schedule.rotation_mode, "timed");

    const jobResult = await client.runJobAndWait({
      clientJobKey: "task:ok-case:attempt:1",
      taskId: "ok-case",
      attempt: 1,
      pollIntervalMs: 10,
      request: {
        contract_version: 2,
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
          request: { contract_version: 2, layout: layout as never, operbox: operbox as never },
        }),
      (error: unknown) => error instanceof SolverHttpError && error.code === "ABORTED",
    );
    assert.ok(
      calls.some(
        (call) =>
          call.method === "DELETE"
          && call.url === "/v1/jobs/job-000000000001-2"
          && call.headers["x-expected-client-job-key"] === "task:abort-case:attempt:1",
      ),
    );

    const manual = await client.evaluateManual({
      contract_version: 2,
      layout: layout as never,
      operbox: operbox as never,
      mode: "efficiency",
      shifts: [{ duration_hours: 12, rooms: [] }],
    });
    assert.equal(manual.mode, "efficiency");
    assert.equal(manual.schedule.rotation_mode, "manual");

    const mood = await client.simulateMood({
      contract_version: 2,
      input_version: "1",
      layout: layout as never,
      operbox: operbox as never,
      shifts: [{ duration_hours: 12, rooms: [] }],
    });
    assert.equal(mood.total_hours, 24);

    const imported = await client.importSchedule({
      contract_version: 2,
      raw_text: JSON.stringify({ plans: [] }),
    });
    assert.equal(imported.detected_format, "maa");

    const exported = await client.exportSchedule({
      contract_version: 2,
      target_format: "maa",
      layout: layout as never,
      shifts: [{ duration_hours: 12, rooms: [] }],
    });
    assert.equal(exported.target_format, "maa");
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
        http_api_version: "v1",
        data_fingerprint: "fp-http-only",
        solver_executable_sha256: "d".repeat(64),
        lanes: { fast: { busy: 0, total: 2 }, slow: { busy: 0, total: 2 } },
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      return sendJson(
        res,
        200,
        makeCapabilitiesPayload({
          solver_executable_sha256: "d".repeat(64),
          data_fingerprint: "fp-http-only",
        }),
      );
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
    if (method === "POST" && url === "/v1/schedule/import") {
      return sendJson(res, 200, {
        detected_format: "maa",
        layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [] },
        schedule: { schedule_mode: "sequential", shifts: [{ duration_hours: 12, rooms: [] }] },
        lossy_notes: [],
      });
    }
    if (method === "POST" && url === "/v1/schedule/export") {
      return sendJson(res, 200, {
        target_format: "maa",
        maa_document: {
          title: "test",
          description: "desc",
          plans: [{ name: "B1", period: [["00:00", "23:59"]], rooms: {} }],
        },
        lossy_notes: [],
      });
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
    assert.equal(health.backendUrlConfigured, true);
    assert.equal(health.dataPath, null);
    assert.equal(health.solver?.httpApiVersion, "v1");
    assert.equal(health.solver?.contractVersion, 2);
    assert.equal(health.solver?.scheduleModel, "isomorphic_shifts_v1");
    assert.equal(health.solver?.solverExecutableSha256, "d".repeat(64));

    const identity = await infra.getPlanCacheSolverIdentity();
    assert.equal(identity?.protocol_version, 2);
    assert.equal(identity?.plan_schema_version, 100);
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
    assert.equal(okRun.contractVersion, 2);
    assert.equal(
      (lastSolveRequestBody?.options as Record<string, unknown> | undefined)?.support_combinations_enable,
      true,
    );

    const imported = await infra.importScheduleWithBackend({ rawText: "{\"plans\":[]}" });
    assert.equal(imported.detected_format, "maa");
    const exported = await infra.exportScheduleWithBackend({
      targetFormat: "maa",
      layout,
      shifts: [{ duration_hours: 12, rooms: [] }],
    });
    assert.equal(exported.target_format, "maa");

    forceMismatched24 = true;
    const mismatchedRun = await infra.runPlan({
      layout,
      operbox,
      sourceName: "http-mismatch-test",
      rotation: { topology: "auto", shift_hours: [16, 8] },
      supportCombinationsEnable: false,
    });
    assert.equal(mismatchedRun.success, false);
    assert.match(String(mismatchedRun.error ?? ""), /incomplete or mismatched schedule rotation/);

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
          job_id: "job-000000000002-1",
          client_job_key: "task:other-task:attempt:9",
          task_id: "other-task",
          attempt: 9,
          status: "pending",
        });
      }
      return sendJson(res, 202, {
        job_id: "job-000000000002-2",
        client_job_key: "task:my-task:attempt:2",
        task_id: "my-task",
        attempt: 2,
        status: "pending",
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-000000000002-2") {
      return sendJson(res, 200, {
        job_id: "job-000000000002-2",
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
          request: { contract_version: 2, layout: layout as never, operbox: operbox as never },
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
          request: { contract_version: 2, layout: layout as never, operbox: operbox as never },
        }),
      (error: unknown) => error instanceof SolverHttpError && error.code === "JOB_IDENTITY_MISMATCH",
    );
    assert.deepEqual(deletes, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("HTTP backend maps timeouts to AIC-PLAN-3003, preserves CANCELLED/ABORTED, checks v2 capability readiness, and enforces unconfigured URL fail-fast", async () => {
  let scenario: "fast_timeout" | "http_408" | "cancelled_408" | "incompatible_caps" | "bad_manual_empty" | "bad_mood_empty" =
    "fast_timeout";
  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "GET" && url === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        http_api_version: "v1",
        data_fingerprint: "fp-edge",
        solver_executable_sha256: "e".repeat(64),
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      if (scenario === "incompatible_caps") {
        return sendJson(res, 200, makeCapabilitiesPayload({ contract_version: 1, solver_executable_sha256: "e".repeat(64), data_fingerprint: "fp-edge" }));
      }
      return sendJson(res, 200, makeCapabilitiesPayload({ solver_executable_sha256: "e".repeat(64), data_fingerprint: "fp-edge" }));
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
      return sendJson(res, 200, { schedule: { shifts: [] } });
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

  const savedUrl = process.env.INFRA_SOLVER_URL;
  const savedExpectedSha = process.env.INFRA_CLI_EXPECTED_SHA256;

  try {
    delete process.env.INFRA_SOLVER_URL;
    const { layout, operbox } = await loadNativeSample();
    await assert.rejects(
      () => infra.runPlan({ layout, operbox, sourceName: "missing-url", rotation: "main_backup_24_24" }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );
    await assert.rejects(
      () => infra.importScheduleWithBackend({ rawText: "{}" }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );
    await assert.rejects(
      () => infra.exportScheduleWithBackend({ targetFormat: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }] }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );

    process.env.INFRA_SOLVER_URL = baseUrl;
    delete process.env.INFRA_CLI_EXPECTED_SHA256;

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
          shifts: [{ duration_hours: 12, rooms: [] }],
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
          shifts: [{ duration_hours: 12, rooms: [] }],
        }),
      (error: unknown) =>
        error instanceof Error
        && "status" in error
        && (error as { status?: unknown }).status === 502,
    );
  } finally {
    process.env.INFRA_SOLVER_URL = savedUrl;
    process.env.INFRA_CLI_EXPECTED_SHA256 = savedExpectedSha;
    server.closeAllConnections?.();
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
      const delayMs = postCount === 1 ? 350 : 0;
      setTimeout(() => {
        if (!res.writableEnded) {
          sendJson(res, 202, {
            job_id: "job-000000000003-1",
            client_job_key: "task:recon:attempt:1",
            task_id: "recon",
            attempt: 1,
            status: "pending",
          });
        }
      }, delayMs);
      return;
    }
    if (method === "GET" && url === "/v1/jobs/job-000000000003-1") {
      getCount += 1;
      if (getCount === 1) {
        return sendJson(res, 502, { code: "TEMPORARY_BAD_GATEWAY", message: "retry", retryable: true });
      }
      return sendJson(res, 200, {
        job_id: "job-000000000003-1",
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
    defaultTimeoutMs: 120,
  });

  try {
    const { layout, operbox } = await loadNativeSample();
    const result = await client.runJobAndWait({
      clientJobKey: "task:recon:attempt:1",
      expectedTaskId: "recon",
      expectedAttempt: 1,
      timeoutMs: 2_000,
      request: { contract_version: 2, layout: layout as never, operbox: operbox as never },
    });
    assert.equal(result.job.job_id, "job-000000000003-1");
    assert.equal(result.elapsedMs, 19);
    assert.equal(postCount, 2);
    assert.deepEqual(seenKeys, ["task:recon:attempt:1", "task:recon:attempt:1"]);
    assert.equal(getCount, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DELETE enforces cross-process job_id + x-expected-client-job-key, and maps 409 JOB_IDENTITY_MISMATCH", async () => {
  const seenDeleteHeaders: Array<{ url: string; expectedKey: string | string[] | undefined }> = [];
  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "GET" && url === "/v1/jobs/job-000000000009-1") {
      return sendJson(res, 200, {
        job_id: "job-000000000009-1",
        client_job_key: "task:t1:attempt:1",
        task_id: "t1",
        attempt: 1,
        status: "running",
      });
    }
    if (method === "DELETE") {
      seenDeleteHeaders.push({
        url,
        expectedKey: req.headers["x-expected-client-job-key"],
      });
      return sendJson(res, 409, {
        code: "JOB_IDENTITY_MISMATCH",
        message: "client_job_key mismatch",
        retryable: false,
      });
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new SolverHttpClient({ baseUrl: `http://127.0.0.1:${address.port}` });

  try {
    const legacyCancel = await client.cancelJob("job-1", {
      expectedIdentity: {
        clientJobKey: "task:t1:attempt:1",
        taskId: "t1",
        attempt: 1,
      },
    });
    assert.equal(legacyCancel, null);
    assert.equal(seenDeleteHeaders.length, 0);

    await assert.rejects(
      () =>
        client.cancelJob("job-000000000009-1", {
          expectedIdentity: {
            clientJobKey: "task:t1:attempt:1",
            taskId: "t1",
            attempt: 1,
          },
        }),
      (error: unknown) =>
        error instanceof SolverHttpError && error.code === "JOB_IDENTITY_MISMATCH" && error.status === 409,
    );
    assert.deepEqual(seenDeleteHeaders, [
      {
        url: "/v1/jobs/job-000000000009-1",
        expectedKey: "task:t1:attempt:1",
      },
    ]);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("HTTP execution binds solver identity from response headers, bypasses cache on empty data_fingerprint, and enforces contract_version === 2", async () => {
  let scenario: "complete_headers" | "empty_fingerprint_header" | "contract_v1" | "manual_mode_mismatch" =
    "complete_headers";
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "GET" && url === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        http_api_version: "v1",
        data_fingerprint: "fp-caps",
        solver_executable_sha256: "a".repeat(64),
      });
    }
    if (method === "GET" && url === "/v1/capabilities") {
      return sendJson(res, 200, makeCapabilitiesPayload({ data_fingerprint: "fp-caps" }));
    }
    if (method === "POST" && url === "/v1/solve") {
      await readJsonBody(req);
      const execSha = "b".repeat(64);
      const fpHeader = scenario === "empty_fingerprint_header" ? "" : "fp-exec-header";
      res.writeHead(200, {
        "content-type": "application/json",
        "x-solver-executable-sha256": execSha,
        "x-solver-data-fingerprint": fpHeader,
        "x-solver-git-commit": "deadbeef",
      });
      const payload = validSolveResponse({
        rotationMode: "timed",
        shiftHours: [24, 24],
        contractVersion: scenario === "contract_v1" ? 1 : 2,
      });
      res.end(JSON.stringify(payload));
      return;
    }
    if (method === "POST" && url === "/v1/manual/evaluate") {
      return sendJson(res, 200, validManualResponse(scenario === "manual_mode_mismatch" ? "schedule" : "efficiency"));
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const savedUrl = process.env.INFRA_SOLVER_URL;
  const savedExpectedSha = process.env.INFRA_CLI_EXPECTED_SHA256;

  try {
    process.env.INFRA_SOLVER_URL = baseUrl;
    delete process.env.INFRA_CLI_EXPECTED_SHA256;

    const { layout, operbox } = await loadNativeSample();

    scenario = "complete_headers";
    const bound = await infra.runPlan({ layout, operbox, sourceName: "exec-header-bind", rotation: "main_backup_24_24" });
    assert.equal(bound.success, true);
    assert.equal(bound.solver?.solver_executable_sha256, "b".repeat(64));
    assert.equal(bound.solver?.data_fingerprint, "fp-exec-header");
    assert.equal(bound.solver?.protocol_version, 2);
    assert.equal(bound.solver?.plan_schema_version, 100);

    scenario = "empty_fingerprint_header";
    const bypass = await infra.runPlan({ layout, operbox, sourceName: "empty-fp-bypass", rotation: "main_backup_24_24" });
    assert.equal(bypass.success, true);
    assert.equal(bypass.solver, undefined);

    process.env.INFRA_CLI_EXPECTED_SHA256 = "a".repeat(64);
    scenario = "empty_fingerprint_header";
    const serverMissingExecSha = createServer(async (req, res) => {
      const method = req.method ?? "GET";
      const url = req.url ?? "/";
      if (method === "GET" && url === "/healthz") {
        return sendJson(res, 200, { ok: true, http_api_version: "v1", data_fingerprint: "fp-caps", solver_executable_sha256: "a".repeat(64) });
      }
      if (method === "GET" && url === "/v1/capabilities") {
        return sendJson(res, 200, makeCapabilitiesPayload({ data_fingerprint: "fp-caps" }));
      }
      if (method === "POST" && url === "/v1/solve") {
        await readJsonBody(req);
        res.writeHead(200, { "content-type": "application/json", "x-solver-data-fingerprint": "fp-exec" });
        res.end(JSON.stringify(validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] })));
        return;
      }
      if (method === "POST" && url === "/v1/jobs") {
        await readJsonBody(req);
        return sendJson(res, 202, {
          job_id: "job-000000000099-1",
          client_job_key: "task:missing-sha:attempt:1",
          task_id: "missing-sha",
          attempt: 1,
          status: "pending",
        });
      }
      if (method === "GET" && url === "/v1/jobs/job-000000000099-1") {
        res.writeHead(200, { "content-type": "application/json", "x-solver-data-fingerprint": "fp-exec" });
        res.end(JSON.stringify({
          job_id: "job-000000000099-1",
          client_job_key: "task:missing-sha:attempt:1",
          task_id: "missing-sha",
          attempt: 1,
          status: "succeeded",
          elapsed_ms: 5,
          result: validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] }),
        }));
        return;
      }
      return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
    });
    await new Promise<void>((resolve) => serverMissingExecSha.listen(0, "127.0.0.1", resolve));
    const missingShaAddr = serverMissingExecSha.address();
    assert.ok(missingShaAddr && typeof missingShaAddr !== "string");
    process.env.INFRA_SOLVER_URL = `http://127.0.0.1:${missingShaAddr.port}`;
    try {
      await assert.rejects(
        () => infra.runPlan({ layout, operbox, sourceName: "missing-exec-sha-sync", rotation: "main_backup_24_24" }),
        (error: unknown) => error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
      );
      await assert.rejects(
        () =>
          infra.runPlan(
            { layout, operbox, sourceName: "missing-exec-sha-job", rotation: "main_backup_24_24" },
            { clientJobKey: "task:missing-sha:attempt:1" },
          ),
        (error: unknown) => error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
      );
    } finally {
      process.env.INFRA_SOLVER_URL = baseUrl;
      delete process.env.INFRA_CLI_EXPECTED_SHA256;
      serverMissingExecSha.closeAllConnections?.();
      await new Promise<void>((resolve) => serverMissingExecSha.close(() => resolve()));
    }

    scenario = "contract_v1";
    const contractV1Run = await infra.runPlan({ layout, operbox, sourceName: "contract-v1", rotation: "main_backup_24_24" });
    assert.equal(contractV1Run.success, false);
    assert.match(String(contractV1Run.error ?? ""), /unsupported contract_version/);

    scenario = "manual_mode_mismatch";
    await assert.rejects(
      () =>
        infra.evaluateManualScheduleWithBackend({
          layout,
          operbox,
          mode: "efficiency",
          shifts: [{ duration_hours: 12, rooms: [] }],
        }),
      (error: unknown) => error instanceof Error && "status" in error && (error as { status?: unknown }).status === 502,
    );

    delete process.env.INFRA_SOLVER_URL;
    await assert.rejects(
      () =>
        infra.evaluateManualScheduleWithBackend({
          layout,
          operbox,
          mode: "efficiency",
          shifts: [{ duration_hours: 12, rooms: [] }],
        }),
      (error: unknown) => error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );
    await assert.rejects(
      () =>
        infra.simulateMoodWithBackend({
          input_version: "1",
          layout,
          operbox,
          shifts: [{ duration_hours: 12, rooms: [] }],
        }),
      (error: unknown) => error instanceof Error && "code" in error && (error as { code?: unknown }).code === "AIC-PLAN-3001",
    );
  } finally {
    process.env.INFRA_SOLVER_URL = savedUrl;
    process.env.INFRA_CLI_EXPECTED_SHA256 = savedExpectedSha;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /v1/jobs BACKEND_UNAVAILABLE reconciles by client_job_key and abort beats 408 during body read", async () => {
  let postCount = 0;
  let deleteCalled = false;
  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    if (method === "POST" && url === "/v1/jobs") {
      postCount += 1;
      if (postCount === 1) {
        return sendJson(res, 503, { code: "BACKEND_UNAVAILABLE", message: "transient 503", retryable: true });
      }
      return sendJson(res, 202, {
        job_id: "job-000000000004-1",
        client_job_key: "task:unavail:attempt:1",
        task_id: "unavail",
        attempt: 1,
        status: "pending",
      });
    }
    if (method === "GET" && url === "/v1/jobs/job-000000000004-1") {
      return sendJson(res, 200, {
        job_id: "job-000000000004-1",
        client_job_key: "task:unavail:attempt:1",
        task_id: "unavail",
        attempt: 1,
        status: "succeeded",
        elapsed_ms: 9,
        result: validSolveResponse({ rotationMode: "timed", shiftHours: [24, 24] }),
      });
    }
    if (method === "DELETE") {
      deleteCalled = true;
      return sendJson(res, 200, { status: "cancelled" });
    }
    if (method === "POST" && url === "/v1/solve") {
      res.writeHead(408, { "content-type": "application/json" });
      res.write('{"code":"SOLVE_TIMEOUT"');
      setTimeout(() => {
        if (!res.writableEnded) {
          res.end(',"message":"slow 408","retryable":true}');
        }
      }, 200);
      return;
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "not found", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = new SolverHttpClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    jobPollIntervalMs: 5,
    defaultTimeoutMs: 500,
  });

  try {
    const { layout, operbox } = await loadNativeSample();
    const result = await client.runJobAndWait({
      clientJobKey: "task:unavail:attempt:1",
      expectedTaskId: "unavail",
      expectedAttempt: 1,
      timeoutMs: 2_000,
      request: { contract_version: 2, layout: layout as never, operbox: operbox as never },
    });
    assert.equal(result.job.job_id, "job-000000000004-1");
    assert.equal(postCount, 2);
    assert.equal(deleteCalled, false);

    const abortController = new AbortController();
    setTimeout(() => abortController.abort(), 30);
    await assert.rejects(
      () =>
        client.solve(
          { contract_version: 2, layout: layout as never, operbox: operbox as never },
          { signal: abortController.signal, timeoutMs: 2_000 },
        ),
      (error: unknown) => error instanceof SolverHttpError && error.code === "ABORTED",
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
