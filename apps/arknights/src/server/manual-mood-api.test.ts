import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { register } from "node:module";
import process from "node:process";
import test from "node:test";

import type { MoodSimulateV2Response } from "@riic/arknights-domain/mood-v2-contract";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

register("../../../../scripts/ts-path-loader.mjs", import.meta.url);

const manualRoute = await import("../app/api/manual/evaluate/route.ts");
const moodRoute = await import("../app/api/mood/simulate/route.ts");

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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function loadSamplePayload(): Promise<{ layout: BaseBlueprint; operbox: OperBoxEntry[] }> {
  const [layoutRaw, operboxRaw] = await Promise.all([
    readFile(new URL("../../../../packages/arknights-domain/src/layouts/243.json", import.meta.url), "utf8"),
    readFile(new URL("../../../../fixtures/operbox_full_e2.json", import.meta.url), "utf8"),
  ]);
  const layout = JSON.parse(layoutRaw) as BaseBlueprint;
  const parsedOperbox = JSON.parse(operboxRaw) as { operbox?: OperBoxEntry[] } | OperBoxEntry[];
  const operbox = Array.isArray(parsedOperbox) ? parsedOperbox : (parsedOperbox.operbox ?? []);
  return { layout, operbox };
}

function authedRequest(url: string, body: unknown, cookie?: string) {
  return new Request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:5174",
      origin: "http://127.0.0.1:5174",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("/api/manual/evaluate and /api/mood/simulate reject anonymous callers with 401 AIC-AUTH-2008 without calling backend", async () => {
  let backendHits = 0;
  const server = createServer((_req, res) => {
    backendHits += 1;
    sendJson(res, 200, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const previousSolverUrl = process.env.INFRA_SOLVER_URL;
  const previousDeployEnv = process.env.APP_DEPLOYMENT_ENV;
  const previousAutoSignIn = process.env.LOCAL_TEST_AUTO_SIGN_IN;
  const previousBetterAuthUrl = process.env.BETTER_AUTH_URL;
  const previousBetterAuthSecret = process.env.BETTER_AUTH_SECRET;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.INFRA_SOLVER_URL = `http://127.0.0.1:${address.port}`;
  process.env.APP_DEPLOYMENT_ENV = "local";
  process.env.LOCAL_TEST_AUTO_SIGN_IN = "0";
  process.env.BETTER_AUTH_URL = "http://127.0.0.1:5174";
  process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-at-least-32-bytes";
  process.env.DATABASE_URL ??= "postgres://invalid:invalid@127.0.0.1:1/nonexistent";

  try {
    const sample = await loadSamplePayload();

    const manualRes = await manualRoute.POST(authedRequest("http://127.0.0.1:5174/api/manual/evaluate", {
      layout: sample.layout,
      operbox: sample.operbox,
      mode: "efficiency",
      shifts: [{ duration_hours: 12 }],
    }));
    assert.equal(manualRes.status, 401);
    const manualBody = await manualRes.json() as { success: boolean; error: { code: string } };
    assert.equal(manualBody.success, false);
    assert.equal(manualBody.error.code, "AIC-AUTH-2008");

    const moodRes = await moodRoute.POST(authedRequest("http://127.0.0.1:5174/api/mood/simulate", {
      input_version: "1",
      layout: sample.layout,
      operbox: sample.operbox,
      shifts: [{ duration_hours: 12 }],
    }));
    assert.equal(moodRes.status, 401);
    const moodBody = await moodRes.json() as { success: boolean; error: { code: string } };
    assert.equal(moodBody.success, false);
    assert.equal(moodBody.error.code, "AIC-AUTH-2008");

    assert.equal(backendHits, 0);
  } finally {
    process.env.INFRA_SOLVER_URL = previousSolverUrl;
    process.env.APP_DEPLOYMENT_ENV = previousDeployEnv;
    process.env.LOCAL_TEST_AUTO_SIGN_IN = previousAutoSignIn;
    process.env.BETTER_AUTH_URL = previousBetterAuthUrl;
    process.env.BETTER_AUTH_SECRET = previousBetterAuthSecret;
    process.env.DATABASE_URL = previousDatabaseUrl;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("/api/manual/evaluate and /api/mood/simulate validate payloads, forward authenticated calls, and sanitize DTOs", async () => {
  const received: Array<{ url: string; body: Record<string, unknown> }> = [];
  let scenario: "ok" | "bad_manual_empty" | "bad_mood_empty" | "held_mood" | "upstream_422" = "ok";
  const moodStarted = deferred();
  const releaseMood = deferred();
  const server = createServer(async (req, res) => {
    const body = await readJsonBody(req);
    received.push({ url: req.url ?? "/", body });
    if (scenario === "upstream_422") {
      return sendJson(res, 422, {
        code: "INVALID_MANUAL_INPUT",
        message: "bad shift input at /opt/solver/internal/work/dir from http://127.0.0.1:9999/secret",
        retryable: false,
      });
    }
    if (req.url === "/v1/manual/evaluate") {
      if (scenario === "bad_manual_empty") {
        return sendJson(res, 200, { contract_version: 2, schedule: { shifts: [] } });
      }
      return sendJson(res, 200, {
        contract_version: 2,
        elapsed_ms: 9.4,
        mode: "schedule",
        schedule: {
          profile_key: "single_24",
          rotation_mode: "manual",
          schedule_mode: "sequential",
          execution_complete: true,
          daily_is_estimate: false,
          dorm_locks: [],
          daily: {
            trade: 2.1,
            manufacture: 4.2,
            power: 1.5,
            production: { lmd: 1200, pure_gold: 25, battle_records: 14, originium_shards: 0, orundum: 0 },
          },
          drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
          shifts: [{
            index: 0,
            duration_hours: 12,
            efficiencies: {
              manufacture_efficiency: 4.2,
              power_efficiency: 1.5,
              trade_efficiency: 2.1,
              weighted_manufacture: 4.2,
              weighted_power: 1.5,
              weighted_trade: 2.1,
            },
            events: {},
            rooms: [{
              room_id: "control",
              facility: "control_center",
              level: 5,
              slots: [{ operator: "阿米娅" }],
            }],
          }],
          warnings: [{ code: "WARN_SAMPLE", message: "ok", secret_hint: "hidden" }],
        },
        warnings: [{ code: "WARN_SAMPLE", message: "ok", secret_hint: "hidden" }],
        stdout: "/private/local/secret/path",
        cliPath: "/home/secret/infra-cli",
      });
    }
    if (req.url === "/v1/mood/simulate") {
      if (scenario === "held_mood") {
        moodStarted.resolve();
        await releaseMood.promise;
      }
      if (scenario === "bad_mood_empty") {
        return sendJson(res, 200, {});
      }
      return sendJson(res, 200, {
        breakpoints: [0, 12],
        cycle_ends: [{ 阿米娅: 24 }],
        effective_dorm_locks: [],
        elapsed_ms: 5.2,
        events: [{
          cycle: 0,
          shift: 0,
          seq: 1,
          kind: "shift_change",
          operator: "阿米娅",
          time: 6,
          moods_before: { 阿米娅: 24 },
          moods_after: { 阿米娅: 20 },
          rooms_before: { control: ["阿米娅"] },
          rooms_after: { dorm_1: ["阿米娅"] },
          private_trace: "strip-me",
        }],
        idle_candidates: [],
        input_version: "1",
        names: ["阿米娅"],
        points: [{
          time: 0,
          moods: { 阿米娅: 24 },
          rates: { 阿米娅: { consume: 0.5, recover: 0, net: -0.5, items: [] } },
          internal_secret: "/secret/mood/point",
        }],
        segments: [],
        total_hours: 12,
        warnings: ["simulate-warning"],
        stderr: "/private/secret/stderr",
      });
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "missing", retryable: false });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const previousSolverUrl = process.env.INFRA_SOLVER_URL;
  const previousDeployEnv = process.env.APP_DEPLOYMENT_ENV;
  process.env.INFRA_SOLVER_URL = `http://127.0.0.1:${address.port}`;
  process.env.APP_DEPLOYMENT_ENV = "local";

  const authCookie = "aic_local_test_account=enabled";

  try {
    const sample = await loadSamplePayload();

    // Invalid mode -> 400 AIC-REQ-1001 without hitting backend
    const badManual = await manualRoute.POST(authedRequest("http://127.0.0.1:5174/api/manual/evaluate", {
      layout: sample.layout,
      operbox: sample.operbox,
      mode: "invalid-mode",
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    assert.equal(badManual.status, 400);
    assert.equal(received.length, 0);

    // Invalid empty shifts on mood -> 400
    const badMood = await moodRoute.POST(authedRequest("http://127.0.0.1:5174/api/mood/simulate", {
      input_version: "1",
      layout: sample.layout,
      operbox: sample.operbox,
      shifts: [],
    }, authCookie));
    assert.equal(badMood.status, 400);
    assert.equal(received.length, 0);

    // Valid authenticated manual/evaluate + strict whitelist DTO projection
    const manualRes = await manualRoute.POST(authedRequest("http://127.0.0.1:5174/api/manual/evaluate", {
      layout: sample.layout,
      operbox: sample.operbox,
      mode: "schedule",
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    assert.equal(manualRes.status, 200);
    const manualBody = await manualRes.json() as { success: boolean; data: Record<string, unknown> };
    assert.equal(manualBody.success, true);
    assert.equal(manualBody.data.mode, "schedule");
    assert.equal("stdout" in manualBody.data, false);
    assert.equal("cliPath" in manualBody.data, false);
    const manualWarnings = manualBody.data.warnings as Array<Record<string, unknown>>;
    assert.equal("secret_hint" in (manualWarnings[0] ?? {}), false);
    assert.equal(received[0]?.url, "/v1/manual/evaluate");

    // Valid authenticated mood/simulate + compact response whitelist
    const moodRes = await moodRoute.POST(authedRequest("http://127.0.0.1:5174/api/mood/simulate", {
      input_version: "1",
      layout: sample.layout,
      operbox: sample.operbox,
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    assert.equal(moodRes.status, 200);
    const moodBody = await moodRes.json() as { success: boolean; data: MoodSimulateV2Response };
    assert.equal(moodBody.success, true);
    assert.equal(moodBody.data.schema_version, 2);
    assert.deepEqual(moodBody.data.operators, ["阿米娅"]);
    assert.equal(moodBody.data.total_hours, 12);
    assert.deepEqual(moodBody.data.warnings, ["simulate-warning"]);
    assert.deepEqual(moodBody.data.tracks, [{ op: 0, pieces: [], point_rate_overrides: [[0, 1]] }]);
    assert.deepEqual(moodBody.data.events, [{ seq: 1, time: 6, cycle: 0, shift: 0, kind: "shift_change", op: 0 }]);
    assert.doesNotMatch(JSON.stringify(moodBody.data), /stderr|internal_secret|private_trace|\/secret\//);
    assert.equal(received[1]?.url, "/v1/mood/simulate");

    // Incomplete 200 responses must be rejected as 502 AIC-PLAN-3004
    scenario = "bad_manual_empty";
    const emptyManualRes = await manualRoute.POST(authedRequest("http://127.0.0.1:5174/api/manual/evaluate", {
      layout: sample.layout,
      operbox: sample.operbox,
      mode: "schedule",
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    assert.equal(emptyManualRes.status, 502);

    scenario = "bad_mood_empty";
    const emptyMoodRes = await moodRoute.POST(authedRequest("http://127.0.0.1:5174/api/mood/simulate", {
      input_version: "1",
      layout: sample.layout,
      operbox: sample.operbox,
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    assert.equal(emptyMoodRes.status, 502);

    scenario = "held_mood";
    const sendMood = () => moodRoute.POST(authedRequest("http://127.0.0.1:5174/api/mood/simulate", {
      input_version: "1",
      layout: sample.layout,
      operbox: sample.operbox,
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    const pendingMood = sendMood();
    await Promise.race([
      moodStarted.promise,
      pendingMood.then((response) => assert.fail(`First mood request completed before admission check: ${response.status}`)),
    ]);
    const beforeDuplicate = received.length;
    const duplicateMood = await sendMood();
    assert.equal(duplicateMood.status, 429);
    assert.equal(duplicateMood.headers.get("Retry-After"), "1");
    assert.equal((await duplicateMood.json()).error.code, "AIC-PLAN-3002");
    assert.equal(received.length, beforeDuplicate);
    releaseMood.resolve();
    assert.equal((await pendingMood).status, 200);
    scenario = "ok";
    assert.equal((await sendMood()).status, 200);

    // Upstream 422 message must be sanitized (no URL or filesystem path leak)
    scenario = "upstream_422";
    const upstream422Res = await manualRoute.POST(authedRequest("http://127.0.0.1:5174/api/manual/evaluate", {
      layout: sample.layout,
      operbox: sample.operbox,
      mode: "schedule",
      shifts: [{ duration_hours: 12 }],
    }, authCookie));
    assert.equal(upstream422Res.status, 400);
    const upstream422Body = await upstream422Res.json() as { error?: { message?: string } };
    assert.doesNotMatch(String(upstream422Body.error?.message ?? ""), /\/opt\/solver|127\.0\.0\.1:9999/);
  } finally {
    releaseMood.resolve();
    process.env.INFRA_SOLVER_URL = previousSolverUrl;
    process.env.APP_DEPLOYMENT_ENV = previousDeployEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const authIntegrationDbUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
if (authIntegrationDbUrl && !/(?:test|integration)/i.test(new URL(authIntegrationDbUrl).pathname)) {
  throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
}

test(
  "manual/mood routes return 401 when anonymous under valid Better Auth DB configuration",
  { skip: !authIntegrationDbUrl },
  async () => {
    const sample = await loadSamplePayload();
    const prev = {
      DATABASE_URL: process.env.DATABASE_URL,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
      ALLOW_LOCAL_TEST_ACCOUNT: process.env.ALLOW_LOCAL_TEST_ACCOUNT,
      APP_DEPLOYMENT_ENV: process.env.APP_DEPLOYMENT_ENV,
    };
    process.env.DATABASE_URL = authIntegrationDbUrl;
    process.env.BETTER_AUTH_SECRET = "test-better-auth-secret-at-least-32-bytes";
    process.env.BETTER_AUTH_URL = "https://127.0.0.1:5174";
    process.env.ALLOW_LOCAL_TEST_ACCOUNT = "false";
    process.env.APP_DEPLOYMENT_ENV = "production";

    const state = globalThis as typeof globalThis & { __aicPool?: { end: () => Promise<void> }; __aicDb?: unknown };
    const hadPool = Boolean(state.__aicPool);
    try {
      const httpsAnonReq = (url: string, body: unknown) => new Request(url, {
        method: "POST",
        headers: {
          host: "127.0.0.1:5174",
          origin: "https://127.0.0.1:5174",
          "x-forwarded-proto": "https",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const manualRes = await manualRoute.POST(
        httpsAnonReq("https://127.0.0.1:5174/api/manual/evaluate", {
          layout: sample.layout,
          operbox: sample.operbox,
          mode: "efficiency",
          shifts: [{ duration_hours: 12 }],
        }),
      );
      assert.equal(manualRes.status, 401);
      const manualBody = await manualRes.json() as { success: boolean; error?: { code?: string } };
      assert.equal(manualBody.success, false);
      assert.equal(manualBody.error?.code, "AIC-AUTH-2008");

      const moodRes = await moodRoute.POST(
        httpsAnonReq("https://127.0.0.1:5174/api/mood/simulate", {
          input_version: "1",
          layout: sample.layout,
          operbox: sample.operbox,
          shifts: [{ duration_hours: 12 }],
        }),
      );
      assert.equal(moodRes.status, 401);
    } finally {
      if (!hadPool && state.__aicPool) {
        await state.__aicPool.end().catch(() => undefined);
        state.__aicPool = undefined;
        state.__aicDb = undefined;
      }
      process.env.DATABASE_URL = prev.DATABASE_URL;
      process.env.BETTER_AUTH_SECRET = prev.BETTER_AUTH_SECRET;
      process.env.BETTER_AUTH_URL = prev.BETTER_AUTH_URL;
      process.env.ALLOW_LOCAL_TEST_ACCOUNT = prev.ALLOW_LOCAL_TEST_ACCOUNT;
      process.env.APP_DEPLOYMENT_ENV = prev.APP_DEPLOYMENT_ENV;
    }
  },
);
