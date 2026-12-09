import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

import {
  __resetRequestGuardsForTests,
  acquireAnonymousSamplePlanSlot,
  acquirePlanSlot,
  assertEmptyBody,
  assertFiammettaEnableCompatible,
  assertPlanCollectionLimits,
  assertSameOrigin,
  enforceRateLimit,
  ERROR_DEFINITIONS,
  failureResponse,
  healthHttpStatus,
  MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS,
  MAX_CONCURRENT_ANONYMOUS_SAMPLE_PLAN_ADMISSIONS,
  MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS,
  MAX_ANONYMOUS_SAMPLE_PLAN_STARTS_PER_IP,
  MAX_CONCURRENT_PLAN_ACCOUNTS_PER_IP,
  MAX_PLAN_STARTS_PER_ACCOUNT,
  MAX_PLAN_STARTS_PER_IP,
  normalizeFiammettaEnable,
  planAccountAdmissionClass,
  PLAN_ESTABLISHED_ACCOUNT_AGE_MS,
  PublicApiError,
  readJsonBody,
  successResponse,
  validateFeedbackRequest,
} from "./api-contract.ts";
import {
  enforceSklandPollRateLimit,
  MAX_SKLAND_POLLS_PER_ACCOUNT,
  MAX_SKLAND_POLLS_PER_IP,
  SKLAND_POLL_RATE_WINDOW_MS,
} from "./skland/poll-rate-limit.ts";

test("error catalog keeps the required HTTP status mapping", () => {
  assert.equal(ERROR_DEFINITIONS["AIC-REQ-1001"].status, 400);
  assert.equal(ERROR_DEFINITIONS["AIC-REQ-1002"].status, 413);
  assert.equal(ERROR_DEFINITIONS["AIC-BOX-1101"].status, 422);
  assert.equal(ERROR_DEFINITIONS["AIC-LAYOUT-1201"].status, 422);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2001"].status, 401);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2002"].status, 403);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2003"].status, 503);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2004"].status, 409);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2005"].status, 400);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2006"].status, 409);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2007"].status, 404);
  assert.equal(ERROR_DEFINITIONS["AIC-AUTH-2010"].status, 400);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3001"].status, 503);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3002"].status, 429);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3003"].status, 504);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3004"].status, 502);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3005"].status, 409);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3006"].status, 429);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3007"].status, 429);
  assert.equal(ERROR_DEFINITIONS["AIC-PLAN-3008"].status, 503);
  assert.equal(ERROR_DEFINITIONS["AIC-FEEDBACK-4001"].status, 422);
  assert.equal(ERROR_DEFINITIONS["AIC-FEEDBACK-4002"].status, 500);
  assert.equal(ERROR_DEFINITIONS["AIC-SYS-5000"].status, 500);
  assert.equal(ERROR_DEFINITIONS["AIC-RATE-6001"].status, 429);
  assert.equal(ERROR_DEFINITIONS["AIC-DATA-8001"].status, 403);
  assert.equal(ERROR_DEFINITIONS["AIC-DATA-8002"].status, 503);
  assert.equal(ERROR_DEFINITIONS["AIC-DATA-8003"].status, 422);
  assert.equal(ERROR_DEFINITIONS["AIC-DATA-8004"].status, 404);
});

test("success and failure responses include the request id", async () => {
  const success = successResponse({ plannerReady: false }, "request-1", 503);
  assert.equal(success.status, 503);
  assert.equal(success.headers.get("X-Request-Id"), "request-1");
  assert.equal(success.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await success.json(), {
    success: true,
    data: { plannerReady: false },
    requestId: "request-1",
  });

  const failure = failureResponse(
    new PublicApiError("AIC-RATE-6001", { retryAfter: 7 }),
    "request-2",
    "/test",
    performance.now()
  );
  assert.equal(failure.status, 429);
  assert.equal(failure.headers.get("X-Request-Id"), "request-2");
  assert.equal(failure.headers.get("Cache-Control"), "private, no-store");
  assert.equal(failure.headers.get("Retry-After"), "7");
  const body = await failure.json();
  assert.equal(body.error.requestId, "request-2");
  assert.equal(body.error.code, "AIC-RATE-6001");
  assert.equal(body.error.retryAfterSeconds, 7);
});

test("persistent plan admission errors expose Retry-After in both response boundaries", async () => {
  for (const [code, retryAfter] of [
    ["AIC-PLAN-3006", 45],
    ["AIC-PLAN-3007", 60],
    ["AIC-PLAN-3008", 30],
  ] as const) {
    const response = failureResponse(
      new PublicApiError(code, { retryAfter }),
      `request-${code}`,
      "/api/tasks",
      performance.now(),
    );
    assert.equal(response.headers.get("Retry-After"), String(retryAfter));
    const body = await response.json();
    assert.equal(body.error.code, code);
    assert.equal(body.error.retryAfterSeconds, retryAfter);
  }
});

test("health returns 503 while the planner is unavailable", () => {
  assert.equal(healthHttpStatus(false), 503);
  assert.equal(healthHttpStatus(true), 200);
});

test("readJsonBody rejects malformed and oversized requests", async () => {
  await assert.rejects(
    readJsonBody(new Request("http://localhost/api", { method: "POST", body: "{" }), 128),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001"
  );
  await assert.rejects(
    readJsonBody(new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-length": "129" },
      body: "{}",
    }), 128),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1002"
  );
  await assert.rejects(
    readJsonBody(new Request("http://localhost/api", {
      method: "POST",
      body: "x".repeat(129),
    }), 128),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1002"
  );
});

test("empty-body actions accept an empty stream while preserving request size limits", async () => {
  await assert.doesNotReject(
    assertEmptyBody(new Request("http://localhost/api", { method: "POST" }), 128)
  );
  await assert.rejects(
    assertEmptyBody(new Request("http://localhost/api", { method: "POST", body: "{}" }), 128),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001"
  );
  await assert.rejects(
    assertEmptyBody(new Request("http://localhost/api", { method: "POST", body: "x".repeat(129) }), 128),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1002"
  );
});

test("same-origin protection rejects a mismatched Origin", () => {
  const previousPublicOrigin = process.env.BETA_PUBLIC_ORIGIN;
  try {
    delete process.env.BETA_PUBLIC_ORIGIN;
    assert.throws(
      () => assertSameOrigin(new Request("https://product.example/api/plan", {
        method: "POST",
        headers: { Origin: "https://attacker.example" },
      })),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2002"
    );
    assert.doesNotThrow(() => assertSameOrigin(new Request("https://product.example/api/plan", {
      method: "POST",
      headers: { Origin: "https://product.example" },
    })));
  } finally {
    if (previousPublicOrigin === undefined) delete process.env.BETA_PUBLIC_ORIGIN;
    else process.env.BETA_PUBLIC_ORIGIN = previousPublicOrigin;
  }
});

test("general API origin checks do not inherit the Skland-only public origin", () => {
  const previousPublicOrigin = process.env.BETA_PUBLIC_ORIGIN;
  const previousSklandOrigin = process.env.SKLAND_PUBLIC_ORIGIN;
  try {
    delete process.env.BETA_PUBLIC_ORIGIN;
    process.env.SKLAND_PUBLIC_ORIGIN = "https://skland.example";
    assert.doesNotThrow(() => assertSameOrigin(new Request("http://127.0.0.1:5177/api/plan", {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5177" },
    })));
  } finally {
    if (previousPublicOrigin === undefined) delete process.env.BETA_PUBLIC_ORIGIN;
    else process.env.BETA_PUBLIC_ORIGIN = previousPublicOrigin;
    if (previousSklandOrigin === undefined) delete process.env.SKLAND_PUBLIC_ORIGIN;
    else process.env.SKLAND_PUBLIC_ORIGIN = previousSklandOrigin;
  }
});

test("same-origin protection uses Host instead of the wildcard listen address", () => {
  const previousPublicOrigin = process.env.BETA_PUBLIC_ORIGIN;
  try {
    delete process.env.BETA_PUBLIC_ORIGIN;
    assert.doesNotThrow(() => assertSameOrigin(new Request("http://0.0.0.0:5177/api/plan", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:5177",
        Origin: "http://127.0.0.1:5177",
      },
    })));
  } finally {
    if (previousPublicOrigin === undefined) delete process.env.BETA_PUBLIC_ORIGIN;
    else process.env.BETA_PUBLIC_ORIGIN = previousPublicOrigin;
  }
});

test("feedback validation separates issue kinds and requires a complete private reproduction snapshot", () => {
  const reproduction = {
    layout: {
      template: "243",
      drone_cap: 200,
      scenario: {},
      rooms: [
        { id: "control", kind: "control_center", level: 5 },
        { id: "power", kind: "power_plant", level: 3 },
      ],
    },
    operbox: [{
      id: "char_002_amiya",
      name: "阿米娅",
      own: true,
      level: 80,
      elite: 2,
      potential: 6,
      rarity: 5,
    }],
    rotation: "abc_12_6_6",
    fiammettaEnabled: false,
    sourceType: "maa",
  };
  const valid = {
    diagnosticId: "diag",
    room: { id: "trade_1", title: "贸易站 1", group: "trading", operators: ["能天使"] },
    note: "站位不符合预期",
    consent: true as const,
    reproduction,
  };
  assert.doesNotThrow(() => validateFeedbackRequest(valid));
  assert.doesNotThrow(() => validateFeedbackRequest({
    ...valid,
    reproduction: { ...reproduction, rotation: "generic_main_backup" },
  }));
  assert.doesNotThrow(() => validateFeedbackRequest({
    ...valid,
    reproduction: { ...reproduction, rotation: { topology: "main_backup", shift_hours: [16, 8] } },
  }));
  assert.throws(
    () => validateFeedbackRequest({
      ...valid,
      reproduction: { ...reproduction, rotation: { topology: "main_backup", shift_hours: [0.001, 23.999] } },
    }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001" && error.status === 422,
  );
  assert.doesNotThrow(() => validateFeedbackRequest({
    kind: "performance_issue",
    diagnosticId: "diag",
    note: "运行耗时明显偏长",
    consent: true,
    reproduction,
  }));
  assert.throws(
    () => validateFeedbackRequest({ ...valid, reproduction: undefined }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ ...valid, reproduction: { ...reproduction, operbox: [] } }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ ...valid, reproduction: { ...reproduction, rotation: "fiammetta_8_8_4_4", fiammettaEnabled: false } }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ ...valid, consent: false }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ ...valid, note: "x".repeat(1001) }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ ...valid, kind: "performance_issue" }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ kind: "room_issue", diagnosticId: "diag", note: "缺少房间", consent: true, reproduction }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
  assert.throws(
    () => validateFeedbackRequest({ kind: "future", diagnosticId: "diag", note: "未知类型", consent: true, reproduction }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-FEEDBACK-4001"
  );
});

test("plan collection limits enforce operators, rooms, and source length", () => {
  assert.doesNotThrow(() => assertPlanCollectionLimits(1000, 64, "x".repeat(80)));
  assert.throws(
    () => assertPlanCollectionLimits(1001, 64, "source"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-BOX-1101"
  );
  assert.throws(
    () => assertPlanCollectionLimits(1, 65, "source"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-LAYOUT-1201"
  );
  assert.throws(
    () => assertPlanCollectionLimits(1, 1, "x".repeat(81)),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-BOX-1101"
  );
});

test("fiammetta enable normalizes to true by default and rejects non-boolean values", () => {
  assert.equal(normalizeFiammettaEnable(undefined), true);
  assert.equal(normalizeFiammettaEnable(true), true);
  assert.equal(normalizeFiammettaEnable(false), false);
  assert.throws(
    () => normalizeFiammettaEnable("yes"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001"
  );
});

test("fiammetta enable conflicts with the dedicated Fiammetta rotation", () => {
  assert.doesNotThrow(() => assertFiammettaEnableCompatible(true, "fiammetta_8_8_4_4"));
  assert.doesNotThrow(() => assertFiammettaEnableCompatible(false, "abc_12_6_6"));
  assert.throws(
    () => assertFiammettaEnableCompatible(false, "fiammetta_8_8_4_4"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001"
  );
});

test("rate limiting returns retryable 429 errors", () => {
  const previous = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";
  __resetRequestGuardsForTests();
  try {
    enforceRateLimit("test", "ip", 1, 60_000);
    assert.throws(
      () => enforceRateLimit("test", "ip", 1, 60_000),
      (error: unknown) => error instanceof PublicApiError
        && error.code === "AIC-RATE-6001"
        && Boolean(error.retryAfter)
    );
  } finally {
    if (previous === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = previous;
    __resetRequestGuardsForTests();
  }
});

test("Skland polling uses account-primary limits with shared-IP headroom", () => {
  const previous = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";
  __resetRequestGuardsForTests();
  try {
    assert.equal(SKLAND_POLL_RATE_WINDOW_MS, 10 * 60_000);
    assert.equal(MAX_SKLAND_POLLS_PER_ACCOUNT, 360);
    assert.equal(MAX_SKLAND_POLLS_PER_IP, 3_600);

    for (let index = 0; index < MAX_SKLAND_POLLS_PER_ACCOUNT; index += 1) {
      enforceSklandPollRateLimit("account-a", "shared-ip");
    }
    assert.throws(
      () => enforceSklandPollRateLimit("account-a", "shared-ip"),
      (error: unknown) => error instanceof PublicApiError
        && error.code === "AIC-RATE-6001"
        && Boolean(error.retryAfter),
    );
    assert.doesNotThrow(() => enforceSklandPollRateLimit("account-b", "shared-ip"));

    __resetRequestGuardsForTests();
    for (let index = 0; index < MAX_SKLAND_POLLS_PER_IP; index += 1) {
      enforceSklandPollRateLimit(`account-${index}`, "shared-ip");
    }
    assert.throws(
      () => enforceSklandPollRateLimit("account-overflow", "shared-ip"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001",
    );
  } finally {
    if (previous === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = previous;
    __resetRequestGuardsForTests();
  }
});

test("authenticated plan admission is account-primary and IP-secondary", () => {
  __resetRequestGuardsForTests();
  try {
    assert.equal(MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS, 1_000);
    assert.equal(MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS, 600);
    assert.equal(MAX_CONCURRENT_PLAN_ACCOUNTS_PER_IP, 100);

    const releaseFirst = acquirePlanSlot({ ip: "shared-ip", accountId: "account-a", accountClass: "established" });
    assert.throws(
      () => acquirePlanSlot({ ip: "other-ip", accountId: "account-a", accountClass: "established" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3005"
    );

    const sharedIpReleases = Array.from(
      { length: MAX_CONCURRENT_PLAN_ACCOUNTS_PER_IP - 1 },
      (_, index) => acquirePlanSlot({
        ip: "shared-ip",
        accountId: `shared-account-${index}`,
        accountClass: "established",
      }),
    );
    assert.throws(
      () => acquirePlanSlot({ ip: "shared-ip", accountId: "account-c", accountClass: "established" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3007"
    );

    sharedIpReleases.forEach((release) => release());
    releaseFirst();
  } finally {
    __resetRequestGuardsForTests();
  }
});

test("established accounts can use reserved capacity without opening it to fresh registrations", () => {
  __resetRequestGuardsForTests();
  try {
    const newAccountReleases = Array.from(
      { length: MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS },
      (_, index) => acquirePlanSlot({
        ip: `new-ip-${index}`,
        accountId: `new-account-${index}`,
        accountClass: "new",
      }),
    );
    assert.throws(
      () => acquirePlanSlot({ ip: "new-ip-rejected", accountId: "new-account-rejected", accountClass: "new" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
    );

    const establishedReleases = Array.from(
      { length: MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS - MAX_CONCURRENT_NEW_ACCOUNT_PLAN_ADMISSIONS },
      (_, index) => acquirePlanSlot({
        ip: `established-ip-${index}`,
        accountId: `established-account-${index}`,
        accountClass: "established",
      }),
    );
    assert.throws(
      () => acquirePlanSlot({ ip: "established-ip-rejected", accountId: "established-account-rejected", accountClass: "established" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
    );

    establishedReleases.forEach((release) => release());
    newAccountReleases.forEach((release) => release());
  } finally {
    __resetRequestGuardsForTests();
  }
});

test("anonymous trusted samples use one bounded slot while preserving signed-in capacity", () => {
  __resetRequestGuardsForTests();
  try {
    assert.equal(MAX_CONCURRENT_ANONYMOUS_SAMPLE_PLAN_ADMISSIONS, 1);
    const releaseSample = acquireAnonymousSamplePlanSlot({ ip: "sample-ip" });
    assert.throws(
      () => acquireAnonymousSamplePlanSlot({ ip: "other-sample-ip" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
    );

    const authenticatedReleases = Array.from(
      { length: MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS - 1 },
      (_, index) => acquirePlanSlot({
        ip: `authenticated-ip-${index}`,
        accountId: `established-account-${index}`,
        accountClass: "established",
      }),
    );
    assert.throws(
      () => acquirePlanSlot({
        ip: "authenticated-ip-rejected",
        accountId: "established-account-rejected",
        accountClass: "established",
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
    );

    authenticatedReleases.forEach((release) => release());
    releaseSample();

    const priorityReleases = Array.from(
      { length: MAX_CONCURRENT_AUTHENTICATED_PLAN_ADMISSIONS - 1 },
      (_, index) => acquirePlanSlot({
        ip: `priority-ip-${index}`,
        accountId: `priority-account-${index}`,
        accountClass: "established",
      }),
    );
    assert.throws(
      () => acquireAnonymousSamplePlanSlot({ ip: "sample-priority-ip" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
    );
    const releasePriorityAccount = acquirePlanSlot({
      ip: "priority-final-ip",
      accountId: "priority-final-account",
      accountClass: "established",
    });
    releasePriorityAccount();
    priorityReleases.forEach((release) => release());
  } finally {
    __resetRequestGuardsForTests();
  }
});

test("anonymous trusted sample starts allow one retry per IP without charging rejections", () => {
  __resetRequestGuardsForTests();
  try {
    assert.equal(MAX_ANONYMOUS_SAMPLE_PLAN_STARTS_PER_IP, 2);
    const releaseFirst = acquireAnonymousSamplePlanSlot({ ip: "sample-ip" });
    assert.throws(
      () => acquireAnonymousSamplePlanSlot({ ip: "sample-ip" }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3002",
    );
    releaseFirst();
    acquireAnonymousSamplePlanSlot({ ip: "sample-ip" })();
    assert.throws(
      () => acquireAnonymousSamplePlanSlot({ ip: "sample-ip" }),
      (error: unknown) => error instanceof PublicApiError
        && error.code === "AIC-PLAN-3002"
        && Boolean(error.retryAfter),
    );
  } finally {
    __resetRequestGuardsForTests();
  }
});

test("plan account admission class requires verified email and a server-observed 24 hour age", () => {
  const now = Date.parse("2026-08-31T00:00:00.000Z");
  assert.equal(PLAN_ESTABLISHED_ACCOUNT_AGE_MS, 24 * 60 * 60_000);
  assert.equal(planAccountAdmissionClass({
    createdAt: new Date(now - PLAN_ESTABLISHED_ACCOUNT_AGE_MS),
    emailVerified: true,
  }, now), "established");
  assert.equal(planAccountAdmissionClass({
    createdAt: new Date(now - PLAN_ESTABLISHED_ACCOUNT_AGE_MS + 1),
    emailVerified: true,
  }, now), "new");
  assert.equal(planAccountAdmissionClass({
    createdAt: new Date(now - PLAN_ESTABLISHED_ACCOUNT_AGE_MS),
    emailVerified: false,
  }, now), "new");
  assert.equal(planAccountAdmissionClass({
    createdAt: new Date(Number.NaN),
    emailVerified: true,
  }, now), "new");
});

test("plan start windows limit accounts and shared IPs without charging rejected attempts", () => {
  __resetRequestGuardsForTests();
  try {
    assert.equal(MAX_PLAN_STARTS_PER_ACCOUNT, 10);
    for (let index = 0; index < MAX_PLAN_STARTS_PER_ACCOUNT; index += 1) {
      acquirePlanSlot({ ip: "account-ip", accountId: "account-a", accountClass: "established" })();
    }
    assert.throws(
      () => acquirePlanSlot({ ip: "account-ip", accountId: "account-a", accountClass: "established" }),
      (error: unknown) => error instanceof PublicApiError
        && error.code === "AIC-PLAN-3006"
        && Boolean(error.retryAfter)
    );

    __resetRequestGuardsForTests();
    assert.equal(MAX_PLAN_STARTS_PER_IP, 200);
    for (let index = 0; index < MAX_PLAN_STARTS_PER_IP; index += 1) {
      acquirePlanSlot({ ip: "shared-ip", accountId: `account-${index}`, accountClass: "established" })();
    }
    assert.throws(
      () => acquirePlanSlot({ ip: "shared-ip", accountId: "account-rejected", accountClass: "established" }),
      (error: unknown) => error instanceof PublicApiError
        && error.code === "AIC-PLAN-3007"
        && Boolean(error.retryAfter)
    );
  } finally {
    __resetRequestGuardsForTests();
  }
});

const execFileAsync = promisify(execFile);

let workerRuntimeModulesPromise: Promise<{
  tempDir: string;
  workerRuntime: typeof import("../../../scripts/plan-worker-runtime.mts");
  prevEnv: Record<string, string | undefined>;
}> | null = null;

function loadWorkerRuntime() {
  if (workerRuntimeModulesPromise) return workerRuntimeModulesPromise;
  workerRuntimeModulesPromise = (async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "arkinfra-api-contract-"));
    const prevEnv = {
      BETA_STORAGE_DIR: process.env.BETA_STORAGE_DIR,
      BETA_CLI_RUN_DIR: process.env.BETA_CLI_RUN_DIR,
    };
    process.env.BETA_STORAGE_DIR = tempDir;
    process.env.BETA_CLI_RUN_DIR = path.join(tempDir, "cli-runs");
    register("../../../scripts/ts-path-loader.mjs", import.meta.url);
    const workerRuntime = await import("../../../scripts/plan-worker-runtime.mts");
    return { tempDir, workerRuntime, prevEnv };
  })();
  return workerRuntimeModulesPromise;
}

test.after(async () => {
  const loaded = workerRuntimeModulesPromise ? await workerRuntimeModulesPromise.catch(() => null) : null;
  if (loaded) {
    process.env.BETA_STORAGE_DIR = loaded.prevEnv.BETA_STORAGE_DIR;
    process.env.BETA_CLI_RUN_DIR = loaded.prevEnv.BETA_CLI_RUN_DIR;
    await rm(loaded.tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
  const state = globalThis as typeof globalThis & { __aicPool?: { end: () => Promise<void> }; __aicDb?: unknown };
  if (state.__aicPool) {
    await state.__aicPool.end().catch(() => undefined);
    state.__aicPool = undefined;
    state.__aicDb = undefined;
  }
});

async function loadContractSample(): Promise<{ layout: BaseBlueprint; operbox: OperBoxEntry[] }> {
  const [layoutRaw, operboxRaw] = await Promise.all([
    readFile(new URL("../../arknights-domain/src/layouts/243.json", import.meta.url), "utf8"),
    readFile(new URL("../../../fixtures/operbox_full_e2.json", import.meta.url), "utf8"),
  ]);
  const layout = JSON.parse(layoutRaw) as BaseBlueprint;
  const parsed = JSON.parse(operboxRaw) as { operbox?: OperBoxEntry[] } | OperBoxEntry[];
  const operbox = Array.isArray(parsed) ? parsed : (parsed.operbox ?? []);
  return { layout, operbox };
}

function sendContractJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readContractBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function validSampleHttpResponse() {
  const shifts = [24, 24].map((duration, index) => ({
    index,
    duration_hours: duration,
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
  }));
  return {
    contract_version: 2,
    profile: {
      schema_version: 5,
      rotation_profile: "main_backup_24_24",
      layout_label: "243",
      operbox_label: "sample",
      baseline_label: "baseline",
      summary: { owned: 10, tier_up_owned: 2, trade_pool_ready: 3 },
      domains: [{ id: "trade" }],
      rotation: { daily_trade_efficiency: 2, daily_manufacture_efficiency: 4, daily_power_efficiency: 2 },
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
    },
    schedule: {
      profile_key: "main_backup_24_24",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        trade: 2,
        manufacture: 4,
        power: 2,
        production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [],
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

async function runRouteContractProbe(scriptSource: string, extraEnv: Record<string, string | undefined>) {
  const workDir = await mkdtemp(path.join(tmpdir(), "arkinfra-route-probe-"));
  const probeEntry = path.join(workDir, "entry.mts");
  const probeBundle = path.join(workDir, "probe.mjs");
  const arknightsSrcRoot = path.resolve(import.meta.dirname, "../../../apps/arknights/src");
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const env: Record<string, string | undefined> = {
    ...process.env,
    BETA_STORAGE_DIR: workDir,
    BETA_CLI_RUN_DIR: path.join(workDir, "cli-runs"),
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  try {
    await writeFile(probeEntry, scriptSource, "utf8");
    const esbuild = await import("esbuild");
    const repoPkgUrl = pathToFileURL(path.join(repoRoot, "package.json")).href;
    await esbuild.build({
      entryPoints: [probeEntry],
      outfile: probeBundle,
      bundle: true,
      format: "esm",
      platform: "node",
      absWorkingDir: repoRoot,
      external: ["node:*", "pg-native", "@node-rs/*"],
      banner: {
        js: `import { createRequire as __createContractRequire } from "node:module";\nconst require = __createContractRequire(${JSON.stringify(repoPkgUrl)});\n`,
      },
      plugins: [{
        name: "contract-probe-resolver",
        setup(build) {
          build.onResolve({ filter: /^@\// }, async (args) => {
            const base = path.join(arknightsSrcRoot, args.path.slice(2));
            for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, path.join(base, "index.ts"), base]) {
              if (await stat(candidate).then((s) => s.isFile()).catch(() => false)) {
                return { path: candidate };
              }
            }
            return undefined;
          });
        },
      }],
    });
    const { stdout } = await execFileAsync(
      process.execPath,
      [probeBundle],
      { cwd: repoRoot, env: env as NodeJS.ProcessEnv, timeout: 15_000 },
    );
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test("POST /api/plan permits anonymous trusted samples on synchronous bounded path and rejects non-sample/debug when queue is enabled", async () => {
  const { layout, operbox } = await loadContractSample();
  let solveHits = 0;

  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthz") {
      return sendContractJson(res, 200, { ok: true, http_api_version: "v1", data_fingerprint: "fp-contract", solver_executable_sha256: "f".repeat(64) });
    }
    if (req.method === "GET" && url === "/v1/capabilities") {
      return sendContractJson(res, 200, {
        http_api_version: "v1",
        contract_version: 2,
        schedule_model: "isomorphic_shifts_v1",
        solver_executable_sha256: "f".repeat(64),
        data_fingerprint: "fp-contract",
        features: ["solve"],
        lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
      });
    }
    if (req.method === "POST" && url === "/v1/solve") {
      await readContractBody(req);
      solveHits += 1;
      return sendContractJson(res, 200, validSampleHttpResponse());
    }
    return sendContractJson(res, 404, { code: "NOT_FOUND", message: "missing", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    const planRoutePath = path.resolve(import.meta.dirname, "../../../apps/arknights/src/app/api/plan/route.ts");
    const outcome = await runRouteContractProbe(
      `
      import * as planRoute from ${JSON.stringify(planRoutePath)};
      const layout = ${JSON.stringify(layout)};
      const operbox = ${JSON.stringify(operbox)};
      const req = (url, body, cookie) => new Request(url, {
        method: "POST",
        headers: {
          host: "127.0.0.1:5174",
          origin: "http://127.0.0.1:5174",
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
      const sampleRes = await planRoute.POST(req("http://127.0.0.1:5174/api/plan", { layout, boxSource: "sample", rotation: "main_backup_24_24" }));
      const debugRes = await planRoute.POST(req("http://127.0.0.1:5174/api/plan?beta=1", { layout, boxSource: "sample", rotation: "main_backup_24_24" }));
      const personalRes = await planRoute.POST(req(
        "http://127.0.0.1:5174/api/plan",
        { layout, operbox, boxSource: "maa", sourceName: "personal.json", rotation: "main_backup_24_24" },
        "aic_local_test_account=enabled",
      ));
      const personalBody = await personalRes.json();
      await globalThis.__aicPool?.end().catch(() => undefined);
      console.log(JSON.stringify({
        sampleStatus: sampleRes.status,
        debugStatus: debugRes.status,
        personalStatus: personalRes.status,
        personalCode: personalBody?.error?.code,
      }));
      setTimeout(() => process.exit(0), 25).unref();
      `,
      {
        INFRA_SOLVER_URL: `http://127.0.0.1:${addr.port}`,
        INFRA_SOLVER_MODE: "http",
        BETA_BUSINESS_DB_ENABLED: "1",
        PLAN_TASK_QUEUE_ENABLED: "1",
        PLAN_CACHE_ENABLED: "0",
        APP_DEPLOYMENT_ENV: "local",
        LOCAL_TEST_AUTO_SIGN_IN: "0",
      },
    );
    assert.equal(outcome.sampleStatus, 200);
    assert.equal(outcome.debugStatus, 401);
    assert.equal(outcome.personalStatus, 503);
    assert.equal(outcome.personalCode, "AIC-PLAN-3001");
    assert.equal(solveHits, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /api/tasks keeps anonymous sample cache-only (401 on miss) and enforces authenticated persistent admission", async () => {
  const { layout, operbox } = await loadContractSample();
  const tasksRoutePath = path.resolve(import.meta.dirname, "../../../apps/arknights/src/app/api/tasks/route.ts");
  const outcome = await runRouteContractProbe(
    `
    import * as tasksRoute from ${JSON.stringify(tasksRoutePath)};
    const layout = ${JSON.stringify(layout)};
    const operbox = ${JSON.stringify(operbox)};
    const req = (body) => new Request("http://127.0.0.1:5174/api/tasks", {
      method: "POST",
      headers: {
        host: "127.0.0.1:5174",
        origin: "http://127.0.0.1:5174",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const anonSample = await tasksRoute.POST(req({ layout, boxSource: "sample", rotation: "main_backup_24_24" }));
    const anonSampleBody = await anonSample.json();
    const anonPersonal = await tasksRoute.POST(req({
      layout,
      operbox,
      boxSource: "maa",
      sourceName: "personal.json",
      rotation: "main_backup_24_24",
    }));
    await globalThis.__aicPool?.end().catch(() => undefined);
    console.log(JSON.stringify({
      anonSampleStatus: anonSample.status,
      anonSampleCode: anonSampleBody?.error?.code,
      anonPersonalStatus: anonPersonal.status,
    }));
    setTimeout(() => process.exit(0), 25).unref();
    `,
    {
      BETA_BUSINESS_DB_ENABLED: "1",
      PLAN_TASK_QUEUE_ENABLED: "1",
      PLAN_CACHE_ENABLED: "0",
      APP_DEPLOYMENT_ENV: "local",
      LOCAL_TEST_AUTO_SIGN_IN: "0",
      BETTER_AUTH_URL: "http://127.0.0.1:5174",
      BETTER_AUTH_SECRET: "api-contract-probe-secret-not-for-production-only",
      DATABASE_URL: process.env.DATABASE_URL?.trim() || "postgres://user:pass@127.0.0.1:55439/riic_wt_integrate_test",
    },
  );
  assert.equal(outcome.anonSampleStatus, 401);
  assert.equal(outcome.anonSampleCode, "AIC-AUTH-2008");
  assert.equal(outcome.anonPersonalStatus, 401);
});

test("worker finalization passes saved-plan bindings and cache ownership atomically before promotion and discards on rejection", async () => {
  const { workerRuntime } = await loadWorkerRuntime();
  const { layout, operbox } = await loadContractSample();
  const calls: string[] = [];
  const capturedRunRecords: Array<Record<string, unknown>> = [];
  const lease = {
    kind: "lease" as const,
    keyHmac: "c".repeat(64),
    leaseOwner: "lease-contract",
    expectedSolver: {
      protocolVersion: 2,
      planSchemaVersion: 100,
      solverExecutableSha256: "f".repeat(64),
      dataFingerprint: "fp-contract",
    },
  };

  let commitAccepted = true;
  const makeTask = (id: string) => ({
    id,
    userId: "user-contract-1",
    status: "running" as const,
    result: null,
    error: null,
    attempts: 1,
    leaseOwner: "worker-contract",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    heartbeatAt: new Date(),
    createdAt: new Date(),
    startedAt: new Date(),
    solverStartedAt: null,
    solverFinishedAt: null,
    executionSource: null,
    finishedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000),
    payload: {
      layout,
      operbox: operbox.slice(0, 5),
      sourceName: "contract.json",
      sourceType: "maa" as const,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      supportCombinationsEnable: false,
      layoutTemplate: "243",
      roomCount: 1,
      operatorCount: 5,
      dataOwnerTag: null,
      calculationContext: { rotation: "abc_12_6_6" },
      operboxContentHmac: "e".repeat(64),
      operboxHmacKeyVersion: "v1",
      cacheReferenceUserId: "user-contract-1",
    },
  });

  const makeDeps = () => ({
    getCacheSolverIdentity: async () => ({
      protocol_version: 2,
      plan_schema_version: 100,
      solver_executable_sha256: "f".repeat(64),
      data_fingerprint: "fp-contract",
      observed_at: "2026-12-03T00:00:00.000Z",
    }),
    resolveCache: async () => lease,
    markExecutionStarted: async () => { calls.push("start"); return true; },
    markSolverFinished: async () => { calls.push("solver-finished"); return true; },
    toPublicPlanData: () => ({ diagnosticId: "diag-contract-1", durationMs: 12 }),
    normalizePersisted: (value: unknown) => value as never,
    resolveCalculationContext: () => ({ rotation: "abc_12_6_6" }),
    publicResultSha256: () => "d".repeat(64),
    finalizeAttempt: async (input: { runRecord?: Record<string, unknown> }) => {
      calls.push("finalize");
      if (input.runRecord) capturedRunRecords.push(input.runRecord);
      return { committed: commitAccepted, runStored: commitAccepted, referenceStored: commitAccepted };
    },
    renewLease: async () => ({ renewed: true, leaseExpiresAt: new Date(Date.now() + 60_000) }),
    cancelBackendJob: async () => undefined,
    runPlan: async (_input: unknown, options: { deferArtifacts?: boolean; runId?: string } = {}) => {
      calls.push(`runPlan:defer=${String(options.deferArtifacts)}`);
      return {
        success: true,
        runId: options.runId,
        durationMs: 12,
        solverDurationMs: 10,
        solver: {
          protocol_version: 2,
          plan_schema_version: 100,
          solver_executable_sha256: "f".repeat(64),
          data_fingerprint: "fp-contract",
          observed_at: "2026-12-03T00:00:00.000Z",
        },
        runPath: `/tmp/run/${options.runId}`,
      };
    },
    saveFailureArtifact: async () => null,
    promoteStagedArtifact: async () => { calls.push("promote"); },
    discardStagedArtifact: async () => { calls.push("discard"); },
    enqueueArtifact: () => { calls.push("enqueue"); },
    describeArtifact: async () => null,
    releaseCacheLease: async () => { calls.push("release-lease"); },
  });

  await workerRuntime.executePlanTask(makeTask(randomUUID()) as never, 0, makeDeps() as never);
  assert.deepEqual(calls, ["start", "runPlan:defer=true", "solver-finished", "finalize", "promote", "enqueue"]);
  assert.equal(capturedRunRecords[0]?.publicResultSha256, "d".repeat(64));
  assert.equal(capturedRunRecords[0]?.operboxContentHmac, "e".repeat(64));
  assert.deepEqual(capturedRunRecords[0]?.calculationContext, { rotation: "abc_12_6_6" });

  calls.length = 0;
  commitAccepted = false;
  await workerRuntime.executePlanTask(makeTask(randomUUID()) as never, 0, makeDeps() as never);
  assert.deepEqual(calls, ["start", "runPlan:defer=true", "solver-finished", "finalize", "discard", "release-lease"]);
});

test("scripts/plan-worker.mts loads .env.local before evaluating runtime storage configuration", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "arkinfra-worker-env-test-"));
  const blockerFile = path.join(workDir, "not-a-dir");
  const workerScript = path.resolve(import.meta.dirname, "../../../scripts/plan-worker.mts");
  const hooksUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../../scripts/register-hooks.mjs")).href;
  const cleanEnv = { ...process.env };
  delete cleanEnv.BETA_STORAGE_DIR;
  delete cleanEnv.BETA_CLI_RUN_DIR;
  delete cleanEnv.APP_RELEASE_SHA;
  delete cleanEnv.INFRA_SOLVER_URL;

  try {
    await writeFile(blockerFile, "file-blocker", "utf8");
    await writeFile(
      path.join(workDir, ".env.local"),
      `APP_RELEASE_SHA=${"a".repeat(40)}\nBETA_STORAGE_DIR=${blockerFile}\n`,
      "utf8",
    );

    const failure = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", "--import", hooksUrl, workerScript],
      { cwd: workDir, env: cleanEnv, timeout: 10_000 },
    ).then(
      () => null,
      (error: unknown) => error as { code?: number; stderr?: string; message?: string },
    );

    assert.ok(failure, "plan-worker.mts should fail on file BETA_STORAGE_DIR from .env.local");
    const combinedOutput = `${failure.stderr ?? ""}\n${failure.message ?? ""}`;
    assert.match(combinedOutput, /not-a-dir|EEXIST|ENOTDIR/i);
    await assert.rejects(() => stat(path.join(workDir, ".local-data")));
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
