import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { URL } from "node:url";
import process from "node:process";
import test from "node:test";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { normalizeRecycleRoomInLayout } from "@riic/arknights-domain/blueprint";

const databaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
if (!databaseUrl || !/(?:test|integration)/i.test(new URL(databaseUrl).pathname)) {
  throw new Error("An explicitly isolated AUTH_INTEGRATION_DATABASE_URL with a test database name is required.");
}
process.env.DATABASE_URL = databaseUrl;
process.env.BETA_BUSINESS_DB_ENABLED = "1";
process.env.ACCOUNT_CLOUD_SYNC_ENABLED = "1";
process.env.WORKSPACE_ACTIVE_KEY_VERSION = process.env.WORKSPACE_ACTIVE_KEY_VERSION || "v1";
process.env.WORKSPACE_MASTER_KEYS = process.env.WORKSPACE_MASTER_KEYS || JSON.stringify({
  v1: `base64:${Buffer.alloc(32, 17).toString("base64")}`,
});
process.env.BETTER_AUTH_URL = process.env.BETTER_AUTH_URL || "http://127.0.0.1:5174";
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || "workspace-integration-secret-not-for-production-only";
const serverOnlyHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "server-only" || specifier === "@tanstack/react-start/server-only"
      ? { shortCircuit: true, url: "data:text/javascript,export{}" }
      : nextResolve(specifier, context);
  },
});
const { getDatabase, getDatabasePool } = await import("./db/index.ts");
const schema = await import("./db/schema.ts");
const { getAuth } = await import("./auth/index.ts");
const { acceptAccountDataConsent } = await import("./data-consent.ts");
const { PRIVACY_VERSION, TERMS_VERSION } = await import("@riic/platform/legal-policy");
const { getWorkspace, listSavedPlans, putWorkspace, updateSavedPlan } = await import("./workspace.ts");
const workspaceRoute = await import("./http/workspace/route.ts");
const { workspaceMasterKeys } = await import("./business-config.ts");
const { encryptOperboxSnapshot, planOperboxContentHmac } = await import("./workspace-crypto.ts");
const { publicPlanSha256 } = await import("./plan-result-binding.ts");
const { sanitizePublicPlanOutput, toPublicPlanData } = await import("./public-plan.ts");
const { normalizePersistedPlanData } = await import("@riic/arknights-domain/persistence");
test.after(async () => {
  await getDatabasePool().end();
  serverOnlyHook.deregister();
});

test("concurrent workspace writes have one winner and stale requests leave data and attachments unchanged", async () => {
  const db = getDatabase();
  const userId = randomUUID();
  await db.insert(schema.user).values({ id: userId, name: "Workspace test", email: `${userId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const input = {
      state: {
        presetLabel: "243",
        layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [
          { id: "control", kind: "control_center", level: 5 },
          { id: "power", kind: "power_plant", level: 3 },
        ] },
        sourceName: null, boxSource: "sample", layoutDirty: false, layoutSource: "local",
        localLayoutBackup: null, rotationProfile: "abc_12_6_6", fiammettaEnabled: false, activeShift: 0,
      },
      operbox: null, result: null,
    };
    const first = await putWorkspace(userId, { ...input, baseRevision: 0 });
    assert.equal(first.revision, 1);
    const contenders = ["device-a", "device-b"].map((sourceName) => ({ ...input, baseRevision: 1, state: { ...input.state, sourceName } }));
    const results = await Promise.allSettled(contenders.map((value) => putWorkspace(userId, value)));
    const winners = results.filter((entry) => entry.status === "fulfilled");
    const losers = results.filter((entry) => entry.status === "rejected");
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason.code, "AIC-DATA-8005");
    assert.equal(losers[0].reason.status, 409);
    const winner = winners[0].value;
    assert.equal(winner.revision, 2);
    assert.equal(winner.state.sourceName, contenders[results.findIndex((entry) => entry.status === "fulfilled")].state.sourceName);

    // The stale MAA upload must be rejected before storing its encrypted BOX.
    await assert.rejects(putWorkspace(userId, {
      ...input, baseRevision: 1, state: { ...input.state, boxSource: "maa" },
      operbox: [{ id: "char_1", name: "测试干员", elite: 2, level: 80, own: true, potential: 1, rarity: 6 }],
    }), { code: "AIC-DATA-8005" });
    await assert.rejects(putWorkspace(userId, input), { code: "AIC-DATA-8005" });
    const current = await getWorkspace(userId);
    assert.equal(current.revision, 2);
    assert.deepEqual(current.state, winner.state);
    assert.equal((await db.select().from(schema.operboxSnapshot).where(eq(schema.operboxSnapshot.userId, userId))).length, 0);
    assert.equal(current.revisions.length, 1);
    await assert.rejects(putWorkspace(userId, { restoreRevisionId: current.revisions[0].id, baseRevision: 1 }), { code: "AIC-DATA-8005" });
    const restored = await putWorkspace(userId, { restoreRevisionId: current.revisions[0].id, baseRevision: 2 });
    assert.equal(restored.revision, 3);
    assert.deepEqual(restored.state, first.state);
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, userId));
  }
});

function makeContractShift(index, durationHours, rooms = [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] }], extra = {}) {
  return {
    index,
    duration_hours: durationHours,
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
    rooms,
    ...extra,
  };
}

function makeContractV2Result(options = {}) {
  const diagnosticId = options.diagnosticId ?? randomUUID();
  const durationMs = options.durationMs ?? 12;
  const layoutLabel = options.layoutLabel ?? "243";
  const operboxLabel = options.operboxLabel ?? "测试 Box";
  const profileKey = options.profileKey ?? "abc_12_6_6";
  const isAuto = profileKey === "auto";
  const shiftHours = options.shiftHours ?? (isAuto ? [16, 8] : [12, 6, 6]);
  const shifts = options.shifts ?? shiftHours.map((hours, index) => makeContractShift(index, hours));
  return {
    contractVersion: 2,
    diagnosticId,
    durationMs,
    profile: {
      schema_version: 5,
      rotation_profile: isAuto ? "main_backup_24_24" : profileKey,
      layout_label: layoutLabel,
      operbox_label: operboxLabel,
      baseline_label: "产品推荐基准",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, ...(options.summaryExtra ?? {}) },
      domains: [],
      rotation: {},
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
      ...(options.profileExtra ?? {}),
    },
    schedule: {
      profile_key: profileKey,
      rotation_mode: isAuto ? "auto_rotation" : "timed",
      execution_complete: true,
      daily_is_estimate: isAuto,
      daily: {
        trade: 1,
        manufacture: 2,
        power: 1,
        production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [],
      ...(isAuto
        ? {
            auto_metadata: options.autoMetadata ?? {
              mode: "auto_rotation",
              complete: true,
              fiammetta: {
                available: false,
                enabled: false,
                exchanges: [],
                priority: [],
                recovery_per_hour: 0,
                service_period_hours: 24,
                targets: [],
              },
              constant_dorm_support: [],
              timing: { shift_hours: shiftHours },
            },
          }
        : {}),
      shifts,
      ...(options.scheduleExtra ?? {}),
    },
    ...(options.rootExtra ?? {}),
  };
}

test("first cloud save accepts contractVersion 2 tasks with sanitized labels (80-char, trailing-space, surrogate boundary) while rejecting tampered client results", async () => {
  const db = getDatabase();
  const userId = randomUUID();
  const longLayoutTemplate = "L".repeat(80);
  const layout = {
    template: longLayoutTemplate,
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
    ],
  };
  const operbox = [{ id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 }];
  const state = {
    presetLabel: longLayoutTemplate,
    layout,
    sourceName: "测试 Box",
    boxSource: "maa",
    layoutDirty: false,
    layoutSource: "local",
    localLayoutBackup: null,
    rotationProfile: "abc_12_6_6",
    fiammettaEnabled: false,
    activeShift: 0,
  };
  const calculationContext = {
    presetLabel: longLayoutTemplate,
    layout,
    rotationProfile: "abc_12_6_6",
    fiammettaEnabled: false,
  };

  await db.insert(schema.user).values({ id: userId, name: "V2 Save Test", email: `${userId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const { activeVersion, keys } = workspaceMasterKeys();
    const activeKey = keys.get(activeVersion);
    assert.ok(activeKey);
    const operboxContentHmac = planOperboxContentHmac({ userId, operbox, masterKey: activeKey });
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

    // 1a. Pre-sanitization result with extra internal fields + overlong label binds after sanitizePublicPlanOutput.
    const dirtyDiagId = randomUUID();
    const dirtyTaskId = randomUUID();
    const dirtyRawResult = makeContractV2Result({
      diagnosticId: dirtyDiagId,
      durationMs: 12,
      layoutLabel: `${longLayoutTemplate}EXTRA`,
      operboxLabel: "测试 Box",
      summaryExtra: { backend_note: "internal-summary-extra" },
      profileExtra: { nestedInternal: { cliPath: "C:\\legacy\\cli" } },
      scheduleExtra: { backend_note: "internal-schedule" },
      rootExtra: { nestedInternal: { solver: { legacy: true } } },
    });
    const sanitizedForClient = sanitizePublicPlanOutput(dirtyRawResult);
    assert.ok(sanitizedForClient);
    assert.equal(sanitizedForClient.profile.layout_label, longLayoutTemplate);
    assert.doesNotMatch(JSON.stringify(sanitizedForClient), /backend_note|nestedInternal/);
    const sanitizedPersisted = normalizePersistedPlanData(sanitizedForClient, "abc_12_6_6");
    assert.ok(sanitizedPersisted);

    await db.insert(schema.planRun).values({
      diagnosticId: dirtyDiagId,
      userId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: longLayoutTemplate,
      roomCount: 2,
      operatorCount: 1,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      calculationContext,
      publicResultSha256: publicPlanSha256(sanitizedPersisted),
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.planTask).values({
      id: dirtyTaskId,
      userId,
      accountClass: "established",
      requestIpHmac: "a".repeat(64),
      status: "done",
      result: sanitizedForClient,
      attempts: 1,
      createdAt: now,
      finishedAt: now,
      expiresAt,
    });

    await assert.rejects(
      putWorkspace(userId, { baseRevision: 0, state, operbox, result: { ...sanitizedForClient, durationMs: 9999 } }),
      { code: "AIC-DATA-8003" },
    );

    const savedFirst = await putWorkspace(userId, { baseRevision: 0, state, operbox, result: sanitizedForClient });
    assert.equal(savedFirst.revision, 1);
    assert.equal(savedFirst.result?.diagnosticId, dirtyDiagId);

    // 1b. Space at char 80 ("A".repeat(79) + " B") and surrogate-pair boundary at char 80 ("A".repeat(79) + "😀")
    for (const [idx, boundaryTemplate] of [`${"A".repeat(79)} B`, `${"A".repeat(79)}😀`].entries()) {
      const boundaryDiagId = randomUUID();
      const boundaryLayout = { ...layout, template: boundaryTemplate };
      const boundaryState = { ...state, presetLabel: boundaryTemplate, layout: boundaryLayout };
      const boundaryContext = { ...calculationContext, presetLabel: boundaryTemplate, layout: boundaryLayout };
      const rawBoundary = makeContractV2Result({
        diagnosticId: boundaryDiagId,
        durationMs: 16 + idx,
        layoutLabel: boundaryTemplate,
      });
      const projected = toPublicPlanData({
        success: true,
        durationMs: 16 + idx,
        runId: boundaryDiagId,
        profileJson: rawBoundary.profile,
        scheduleJson: rawBoundary.schedule,
      }, { layoutLabel: boundaryTemplate, sourceName: "测试 Box", layout: boundaryLayout, rotationKey: "abc_12_6_6" }, boundaryDiagId);
      const clientFinal = sanitizePublicPlanOutput(projected);
      assert.ok(clientFinal);
      assert.equal(clientFinal.profile.layout_label, "A".repeat(79));
      assert.equal(clientFinal.profile.layout_label.length, 79);
      const persisted = normalizePersistedPlanData(clientFinal, "abc_12_6_6");
      assert.ok(persisted);
      await db.insert(schema.planRun).values({
        diagnosticId: boundaryDiagId,
        userId,
        sourceType: "maa",
        status: "success",
        layoutTemplate: boundaryTemplate,
        roomCount: 2,
        operatorCount: 1,
        rotation: "abc_12_6_6",
        fiammettaEnable: false,
        calculationContext: boundaryContext,
        publicResultSha256: publicPlanSha256(persisted),
        operboxContentHmac,
        operboxHmacKeyVersion: activeVersion,
        createdAt: now,
        expiresAt,
      });
      await assert.rejects(
        putWorkspace(userId, {
          baseRevision: 1 + idx,
          state: boundaryState,
          operbox,
          result: { ...clientFinal, durationMs: 7777 },
        }),
        { code: "AIC-DATA-8003" },
      );
      const savedBoundary = await putWorkspace(userId, {
        baseRevision: 1 + idx,
        state: boundaryState,
        operbox,
        result: clientFinal,
      });
      assert.equal(savedBoundary.revision, 2 + idx);
      assert.equal(savedBoundary.result?.diagnosticId, boundaryDiagId);
    }

    // 2. Fresh 80-char layout from toPublicPlanData -> sanitizePublicPlanOutput roundtrips via direct SHA match.
    const freshDiagId = randomUUID();
    const freshSeed = makeContractV2Result({ diagnosticId: freshDiagId, durationMs: 20, layoutLabel: longLayoutTemplate });
    const freshRaw = toPublicPlanData({
      success: true,
      durationMs: 20,
      runId: freshDiagId,
      profileJson: freshSeed.profile,
      scheduleJson: freshSeed.schedule,
    }, { layoutLabel: longLayoutTemplate, sourceName: "测试 Box", layout, rotationKey: "abc_12_6_6" }, freshDiagId);
    const freshFinal = sanitizePublicPlanOutput(freshRaw);
    assert.ok(freshFinal);
    const freshPersisted = normalizePersistedPlanData(freshFinal, "abc_12_6_6");
    assert.ok(freshPersisted);
    await db.insert(schema.planRun).values({
      diagnosticId: freshDiagId,
      userId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: longLayoutTemplate,
      roomCount: 2,
      operatorCount: 1,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      calculationContext,
      publicResultSha256: publicPlanSha256(freshPersisted),
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    const savedFresh = await putWorkspace(userId, { baseRevision: 3, state, operbox, result: freshFinal });
    assert.equal(savedFresh.revision, 4);
    assert.equal(savedFresh.result?.diagnosticId, freshDiagId);
    assert.equal(savedFresh.result?.profile.layout_label.length, 80);
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, userId));
  }
});

test("workspace GET, saved-plans reads, and revision restore strip legacy backend_note while preserving candidates/min_count and SHA bindings", async () => {
  const db = getDatabase();
  const userId = `ws-legacy-read-${randomUUID()}`;
  const password = "Workspace-Integration-2026!";
  const layout = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
    ],
  };
  const operbox = [{ id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 }];
  const state = {
    presetLabel: "243",
    layout,
    sourceName: "测试 Box",
    boxSource: "maa",
    layoutDirty: false,
    layoutSource: "local",
    localLayoutBackup: null,
    rotationProfile: "auto",
    fiammettaEnabled: false,
    activeShift: 0,
  };
  const calculationContext = {
    presetLabel: "243",
    layout,
    rotationProfile: "auto",
    fiammettaEnabled: false,
  };

  const passwordHash = await hashPassword(password);
  await db.insert(schema.user).values({ id: userId, name: "Workspace Legacy Read", email: `${userId}@example.test`, emailVerified: true });
  await db.insert(schema.account).values({
    id: randomUUID(),
    accountId: userId,
    providerId: "credential",
    userId,
    password: passwordHash,
  });
  try {
    const authUrl = new URL(process.env.BETTER_AUTH_URL);
    const loginRes = await getAuth().handler(new globalThis.Request(`${authUrl.origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        origin: authUrl.origin,
        "content-type": "application/json",
        "x-real-ip": "203.0.113.71",
      },
      body: JSON.stringify({ email: `${userId}@example.test`, password }),
    }));
    assert.equal(loginRes.status, 200, await loginRes.clone().text());
    const sessionCookie = loginRes.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");

    await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const { activeVersion, keys } = workspaceMasterKeys();
    const activeKey = keys.get(activeVersion);
    assert.ok(activeKey);
    const operboxContentHmac = planOperboxContentHmac({ userId, operbox, masterKey: activeKey });

    const snapshotId = randomUUID();
    const snapshotEnv = encryptOperboxSnapshot({
      userId,
      snapshotId,
      plaintext: JSON.stringify(operbox),
      activeVersion,
      masterKey: activeKey,
    });
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId,
      sourceType: "maa",
      ...snapshotEnv,
      createdAt: now,
      expiresAt,
    });

    const diagId = randomUUID();
    const savedPlanId = randomUUID();
    const savedV2Result = makeContractV2Result({
      diagnosticId: diagId,
      durationMs: 25,
      profileKey: "auto",
      operboxLabel: "测试 Box",
      shiftHours: [24, 24],
      summaryExtra: { backend_note: "legacy-summary-secret" },
      autoMetadata: {
        mode: "auto_rotation",
        complete: true,
        backend_note: "private-meta-note",
        fiammetta: {
          available: true,
          enabled: true,
          exchanges: [],
          priority: ["但书"],
          recovery_per_hour: 2,
          service_period_hours: 24,
          targets: [{ room_id: "trade_1", state: "ready", target: "但书", backend_note: "private-saved-note" }],
        },
        constant_dorm_support: [{ room_id: "dorm_1", operators: ["清流"], backend_note: "private-dorm-note" }],
        timing: { shift_hours: [24, 24] },
      },
      shifts: [
        makeContractShift(0, 24, [{ room_id: "control", facility: "control_center", level: 5, autofill: null, candidates: ["B"], slots: [{ operator: "阿米娅", is_autofill: true, backend_note: "private-slot-note" }] }]),
        makeContractShift(1, 24),
      ],
    });
    await db.insert(schema.savedPlan).values({
      id: savedPlanId,
      userId,
      diagnosticId: diagId,
      title: "243 · 测试 Box",
      publicResult: savedV2Result,
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    const rev1Id = randomUUID();
    await db.insert(schema.workspaceRevision).values({
      id: rev1Id,
      userId,
      revision: 1,
      state,
      operboxSnapshotId: snapshotId,
      savedPlanId,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId,
      currentRevision: 2,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: savedPlanId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const getRes = await workspaceRoute.GET(new globalThis.Request(`${authUrl.origin}/api/workspace`, {
      method: "GET",
      headers: {
        host: authUrl.host,
        cookie: sessionCookie,
      },
    }));
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.success, true);
    assert.equal(getBody.data.resultStatus, "ready");
    const wsResult = getBody.data.result;
    assert.ok(wsResult);
    assert.equal(wsResult.contractVersion, 2);
    assert.doesNotMatch(JSON.stringify(wsResult), /backend_note|private-saved-note|legacy-summary-secret|private-meta-note|private-dorm-note|private-slot-note/);
    assert.deepEqual(wsResult.schedule.auto_metadata?.constant_dorm_support, [{ room_id: "dorm_1", operators: ["清流"] }]);
    assert.deepEqual(wsResult.schedule.auto_metadata?.fiammetta.targets, [{ room_id: "trade_1", state: "ready", target: "但书" }]);
    assert.equal(wsResult.schedule.shifts[0]?.rooms[0]?.autofill, null);
    assert.deepEqual(wsResult.schedule.shifts[0]?.rooms[0]?.candidates, ["B"]);
    assert.equal(wsResult.schedule.shifts[0]?.rooms[0]?.slots[0]?.is_autofill, true);

    const listed = await listSavedPlans(userId);
    assert.equal(listed.plans.length, 1);
    assert.equal(listed.plans[0]?.resultStatus, "ready");
    assert.doesNotMatch(JSON.stringify(listed.plans[0]?.result), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(listed.plans[0]?.result?.schedule.auto_metadata?.constant_dorm_support, [{ room_id: "dorm_1", operators: ["清流"] }]);
    assert.deepEqual(listed.plans[0]?.result?.schedule.shifts[0]?.rooms[0]?.candidates, ["B"]);

    const pinned = await updateSavedPlan(userId, savedPlanId, { pinned: true });
    assert.doesNotMatch(JSON.stringify(pinned.result), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(pinned.result?.schedule.auto_metadata?.fiammetta.targets, [{ room_id: "trade_1", state: "ready", target: "但书" }]);

    // 1. 恢复包含 saved_plan 的历史版本不破坏 SHA 核对，且返回 DTO 不泄漏 backend_note 且保留 candidates
    const restored = await putWorkspace(userId, { baseRevision: 2, restoreRevisionId: rev1Id });
    assert.equal(restored.revision, 3);
    assert.equal(restored.resultStatus, "ready");
    assert.doesNotMatch(JSON.stringify(restored.result), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(restored.result?.schedule.auto_metadata?.constant_dorm_support, [{ room_id: "dorm_1", operators: ["清流"] }]);
    assert.deepEqual(restored.result?.schedule.shifts[0]?.rooms[0]?.candidates, ["B"]);

    // 2. 客户端拿回脱敏后的 wsResult 再次同步 PUT 工作区正常通过；篡改字段仍被 AIC-DATA-8003 拒绝
    const resynced = await putWorkspace(userId, {
      baseRevision: 3,
      state: { ...state, sourceName: "已重同步" },
      operbox,
      result: wsResult,
    });
    assert.equal(resynced.revision, 4);
    assert.deepEqual(resynced.result?.schedule.shifts[0]?.rooms[0]?.candidates, ["B"]);
    await assert.rejects(
      putWorkspace(userId, {
        baseRevision: 4,
        state,
        operbox,
        result: { ...wsResult, durationMs: 9999 },
      }),
      { code: "AIC-DATA-8003" },
    );
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, userId));
  }
});

test("cloud saves with empty slots + backend_note stay consistent across GET/list/PUT while corrupted or context-conflicting attachments remain protected", async () => {
  const db = getDatabase();
  const layout = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
    ],
  };
  const operbox = [{ id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 }];
  const { activeVersion, keys } = workspaceMasterKeys();
  const activeKey = keys.get(activeVersion);
  assert.ok(activeKey);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

  // A. 合法 empty-slots 云存档经 GET -> list -> PUT 完整保留，currentSavedPlanId 不丢失，backend_note 剥离
  const emptySlotsUserId = `ws-empty-slots-${randomUUID()}`;
  await db.insert(schema.user).values({ id: emptySlotsUserId, name: "Empty Slots V2", email: `${emptySlotsUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(emptySlotsUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: emptySlotsUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: emptySlotsUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: emptySlotsUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "空槽存档",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const calculationContext = {
      presetLabel: "243",
      layout,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
    };
    const emptySlotsSavedId = randomUUID();
    const emptySlotsDiagId = randomUUID();
    const emptySlotsResult = makeContractV2Result({
      diagnosticId: emptySlotsDiagId,
      durationMs: 19,
      operboxLabel: "空槽存档",
      summaryExtra: { backend_note: "strip-empty-slots-note" },
      shifts: [
        makeContractShift(0, 12, [{ room_id: "control", facility: "control_center", level: 5, slots: [] }]),
        makeContractShift(1, 6, [{ room_id: "control", facility: "control_center", level: 5, slots: [] }]),
        makeContractShift(2, 6, [{ room_id: "control", facility: "control_center", level: 5, slots: [] }]),
      ],
    });
    await db.insert(schema.savedPlan).values({
      id: emptySlotsSavedId,
      userId: emptySlotsUserId,
      diagnosticId: emptySlotsDiagId,
      title: "243 · 空槽存档",
      publicResult: emptySlotsResult,
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: emptySlotsUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: emptySlotsSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const ws = await getWorkspace(emptySlotsUserId);
    assert.ok(ws.result);
    assert.equal(ws.resultStatus, "ready");
    assert.deepEqual(ws.result.schedule.shifts[0]?.rooms[0]?.slots, []);
    assert.doesNotMatch(JSON.stringify(ws.result), /backend_note|strip-empty-slots-note/);

    const listed = await listSavedPlans(emptySlotsUserId);
    assert.equal(listed.plans.length, 1);
    assert.deepEqual(listed.plans[0]?.result, ws.result);

    const putBack = await putWorkspace(emptySlotsUserId, {
      baseRevision: 1,
      state: { ...state, sourceName: "已同步空槽" },
      operbox,
      result: ws.result,
    });
    assert.equal(putBack.revision, 2);
    assert.deepEqual(putBack.result, ws.result);
    const [wsRow] = await db.select({ currentSavedPlanId: schema.userWorkspace.currentSavedPlanId })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, emptySlotsUserId));
    assert.equal(wsRow?.currentSavedPlanId, emptySlotsSavedId);

    await assert.rejects(
      putWorkspace(emptySlotsUserId, {
        baseRevision: 2,
        state,
        operbox,
        result: { ...ws.result, durationMs: 9999 },
      }),
      { code: "AIC-DATA-8003" },
    );
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, emptySlotsUserId));
  }

  // B. 损坏且非退役双轨格式的附件不得伪装为 result: null 诱发客户端覆写解除 currentSavedPlanId
  const corruptedUserId = `ws-corrupted-attach-${randomUUID()}`;
  await db.insert(schema.user).values({ id: corruptedUserId, name: "Corrupted Attachment", email: `${corruptedUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(corruptedUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: corruptedUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: corruptedUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: corruptedUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "损坏旧档",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const calculationContext = {
      presetLabel: "243",
      layout,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
    };
    const corruptedSavedId = randomUUID();
    await db.insert(schema.savedPlan).values({
      id: corruptedSavedId,
      userId: corruptedUserId,
      diagnosticId: randomUUID(),
      title: "243 · 损坏旧档",
      publicResult: { diagnosticId: "corrupted", schedule: { profile_key: "abc_12_6_6", shifts: [] } },
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: corruptedUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: corruptedSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    await assert.rejects(getWorkspace(corruptedUserId), { code: "AIC-SYS-5000" });
    await assert.rejects(
      putWorkspace(corruptedUserId, {
        baseRevision: 1,
        state: { ...state, sourceName: "仅改名" },
        operbox,
        result: null,
      }),
      { code: "AIC-SYS-5000" },
    );
    const [wsRow] = await db.select({
      currentRevision: schema.userWorkspace.currentRevision,
      currentSavedPlanId: schema.userWorkspace.currentSavedPlanId,
      state: schema.userWorkspace.state,
    })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, corruptedUserId));
    assert.equal(wsRow?.currentRevision, 1);
    assert.equal(wsRow?.currentSavedPlanId, corruptedSavedId);
    assert.equal(wsRow?.state?.sourceName, "损坏旧档");
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, corruptedUserId));
  }

  // C. auto_16_8 上下文配 [24, 24] 存档在 GET / list / restoreRevisionId / PUT 均拒收且不破坏原存档；
  //    客户端携带不兼容非空 result 提交 PUT 时在写入 saved_plan 前显式拒收（不返 200 + result: null）。
  const conflictUserId = `ws-ctx-conflict-${randomUUID()}`;
  await db.insert(schema.user).values({ id: conflictUserId, name: "Context Conflict", email: `${conflictUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(conflictUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: conflictUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: conflictUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: conflictUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state168 = {
      presetLabel: "243",
      layout,
      sourceName: "16/8 上下文",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "auto_16_8",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const context168 = {
      presetLabel: "243",
      layout,
      rotationProfile: "auto_16_8",
      fiammettaEnabled: false,
    };
    const conflictingSavedId = randomUUID();
    const conflictingDiagId = randomUUID();
    const conflicting2424Result = makeContractV2Result({
      diagnosticId: conflictingDiagId,
      durationMs: 22,
      profileKey: "auto",
      operboxLabel: "16/8 上下文",
      shiftHours: [24, 24],
    });
    await db.insert(schema.savedPlan).values({
      id: conflictingSavedId,
      userId: conflictUserId,
      diagnosticId: conflictingDiagId,
      title: "243 · 冲突存档",
      publicResult: conflicting2424Result,
      calculationContext: context168,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    const conflictRevId = randomUUID();
    await db.insert(schema.workspaceRevision).values({
      id: conflictRevId,
      userId: conflictUserId,
      revision: 1,
      state: state168,
      operboxSnapshotId: snapshotId,
      savedPlanId: conflictingSavedId,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: conflictUserId,
      currentRevision: 2,
      state: state168,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: conflictingSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    await assert.rejects(getWorkspace(conflictUserId), { code: "AIC-SYS-5000" });
    const listedConflict = await listSavedPlans(conflictUserId);
    assert.equal(listedConflict.plans.length, 0);
    await assert.rejects(
      putWorkspace(conflictUserId, { baseRevision: 2, restoreRevisionId: conflictRevId }),
      { code: "AIC-SYS-5000" },
    );
    await assert.rejects(
      putWorkspace(conflictUserId, { baseRevision: 2, state: { ...state168, sourceName: "冲突改名" }, operbox, result: null }),
      { code: "AIC-SYS-5000" },
    );

    const newConflictDiagId = randomUUID();
    const newConflict2424 = makeContractV2Result({
      diagnosticId: newConflictDiagId,
      durationMs: 22,
      profileKey: "auto",
      operboxLabel: "16/8 上下文",
      shiftHours: [24, 24],
    });
    const newConflictPersisted = normalizePersistedPlanData(newConflict2424, "auto_16_8");
    assert.ok(newConflictPersisted);
    await db.insert(schema.planRun).values({
      diagnosticId: newConflictDiagId,
      userId: conflictUserId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: "243",
      roomCount: 2,
      operatorCount: 1,
      rotation: "auto_16_8",
      fiammettaEnable: false,
      calculationContext: context168,
      publicResultSha256: publicPlanSha256(newConflictPersisted),
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    await assert.rejects(
      putWorkspace(conflictUserId, { baseRevision: 2, state: state168, operbox, result: newConflict2424 }),
      { code: "AIC-DATA-8003" },
    );

    const [conflictWsRow] = await db.select({
      currentRevision: schema.userWorkspace.currentRevision,
      currentSavedPlanId: schema.userWorkspace.currentSavedPlanId,
    })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, conflictUserId));
    assert.equal(conflictWsRow?.currentRevision, 2);
    assert.equal(conflictWsRow?.currentSavedPlanId, conflictingSavedId);
    const remainingPlans = await db.select({ id: schema.savedPlan.id })
      .from(schema.savedPlan)
      .where(eq(schema.savedPlan.userId, conflictUserId));
    assert.deepEqual(remainingPlans.map((item) => item.id), [conflictingSavedId]);
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, conflictUserId));
  }

  // D. calculationContext === null 的合法 v2 固定行：可列出与取消固定（unpin），且 Box 匹配时受限保护不伪装成 result: null 并解除绑定
  const nullCtxUserId = `ws-null-ctx-${randomUUID()}`;
  await db.insert(schema.user).values({ id: nullCtxUserId, name: "Null Context V2", email: `${nullCtxUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(nullCtxUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: nullCtxUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: nullCtxUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: nullCtxUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const stateNullCtx = {
      presetLabel: "243",
      layout,
      sourceName: "空上下文旧档",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const nullCtxPlanId = randomUUID();
    const nullCtxDiagId = randomUUID();
    const nullCtxResult = makeContractV2Result({
      diagnosticId: nullCtxDiagId,
      durationMs: 15,
      operboxLabel: "空上下文旧档",
      summaryExtra: { backend_note: "strip-null-ctx-note" },
    });
    await db.insert(schema.savedPlan).values({
      id: nullCtxPlanId,
      userId: nullCtxUserId,
      diagnosticId: nullCtxDiagId,
      title: "243 · 旧固定无上下文",
      publicResult: nullCtxResult,
      calculationContext: null,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: true,
      createdAt: now,
      updatedAt: now,
      expiresAt: null,
    });
    const nullCtxRevId = randomUUID();
    await db.insert(schema.workspaceRevision).values({
      id: nullCtxRevId,
      userId: nullCtxUserId,
      revision: 1,
      state: stateNullCtx,
      operboxSnapshotId: snapshotId,
      savedPlanId: nullCtxPlanId,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: nullCtxUserId,
      currentRevision: 2,
      state: stateNullCtx,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: nullCtxPlanId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const listedNullCtx = await listSavedPlans(nullCtxUserId);
    assert.equal(listedNullCtx.plans.length, 1);
    assert.equal(listedNullCtx.plans[0]?.id, nullCtxPlanId);
    assert.equal(listedNullCtx.plans[0]?.calculationContext, null);
    assert.equal(listedNullCtx.plans[0]?.boxMatchesWorkspace, true);
    assert.equal(listedNullCtx.plans[0]?.pinned, true);
    assert.equal(listedNullCtx.plans[0]?.resultStatus, "ready");
    assert.doesNotMatch(JSON.stringify(listedNullCtx.plans[0]?.result), /backend_note|strip-null-ctx-note/);

    const unpinned = await updateSavedPlan(nullCtxUserId, nullCtxPlanId, { pinned: false });
    assert.equal(unpinned.pinned, false);
    assert.equal(unpinned.calculationContext, null);
    assert.notEqual(unpinned.expiresAt, null);

    const repinned = await updateSavedPlan(nullCtxUserId, nullCtxPlanId, { pinned: true });
    assert.equal(repinned.pinned, true);
    assert.equal(repinned.expiresAt, null);

    await assert.rejects(getWorkspace(nullCtxUserId), { code: "AIC-SYS-5000" });
    await assert.rejects(
      putWorkspace(nullCtxUserId, { baseRevision: 2, restoreRevisionId: nullCtxRevId }),
      { code: "AIC-SYS-5000" },
    );
    await assert.rejects(
      putWorkspace(nullCtxUserId, {
        baseRevision: 2,
        state: { ...stateNullCtx, sourceName: "空上下文改名" },
        operbox,
        result: null,
      }),
      { code: "AIC-SYS-5000" },
    );
    const [nullCtxWsRow] = await db.select({
      currentRevision: schema.userWorkspace.currentRevision,
      currentSavedPlanId: schema.userWorkspace.currentSavedPlanId,
      state: schema.userWorkspace.state,
    })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, nullCtxUserId));
    assert.equal(nullCtxWsRow?.currentRevision, 2);
    assert.equal(nullCtxWsRow?.currentSavedPlanId, nullCtxPlanId);
    assert.equal(nullCtxWsRow?.state?.sourceName, "空上下文旧档");
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, nullCtxUserId));
  }
});

test("workspace PUT rejects explicit invalid shift durations without advancing revision and contractVersion 2 auto_16_8 supports GET -> PUT -> restore", async () => {
  const db = getDatabase();
  const layout = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
    ],
  };
  const operbox = [{ id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 }];
  const { activeVersion, keys } = workspaceMasterKeys();
  const activeKey = keys.get(activeVersion);
  assert.ok(activeKey);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

  // 1. 合法 abc_12_6_6 结果绑定后，将首班 schedule.shifts[0].duration_hours 篡改为 0 / null / "12"，PUT 均被拒收且 revision 不变
  const invalidDurUserId = `ws-invalid-dur-${randomUUID()}`;
  await db.insert(schema.user).values({
    id: invalidDurUserId,
    name: "Invalid Duration User",
    email: `${invalidDurUserId}@example.test`,
    emailVerified: true,
  });
  try {
    await acceptAccountDataConsent(invalidDurUserId, {
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
    });
    const operboxContentHmac = planOperboxContentHmac({ userId: invalidDurUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: invalidDurUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: invalidDurUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "非法时长校验",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const calculationContext = {
      presetLabel: "243",
      layout,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
    };
    const validDiagId = randomUUID();
    const validSavedId = randomUUID();
    const validAbcResult = makeContractV2Result({
      diagnosticId: validDiagId,
      durationMs: 25,
      operboxLabel: "非法时长校验",
    });
    await db.insert(schema.savedPlan).values({
      id: validSavedId,
      userId: invalidDurUserId,
      diagnosticId: validDiagId,
      title: "243 · 非法时长校验",
      publicResult: validAbcResult,
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: invalidDurUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: validSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    for (const badDuration of [0, null, "12"]) {
      const tampered = globalThis.structuredClone(validAbcResult);
      tampered.schedule.shifts[0].duration_hours = badDuration;
      await assert.rejects(
        putWorkspace(invalidDurUserId, {
          baseRevision: 1,
          state,
          operbox,
          result: tampered,
        }),
        { code: "AIC-DATA-8003" },
      );
      const [wsRow] = await db.select({ currentRevision: schema.userWorkspace.currentRevision })
        .from(schema.userWorkspace)
        .where(eq(schema.userWorkspace.userId, invalidDurUserId));
      assert.equal(wsRow?.currentRevision, 1);
    }
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, invalidDurUserId));
  }

  // 2. contractVersion 2 auto_16_8 支持 GET -> list -> PUT -> restoreRevisionId -> GET 闭环，且篡改字段仍被 AIC-DATA-8003 拒收
  const auto168UserId = `ws-auto-168-${randomUUID()}`;
  await db.insert(schema.user).values({
    id: auto168UserId,
    name: "Auto 16/8 V2",
    email: `${auto168UserId}@example.test`,
    emailVerified: true,
  });
  try {
    await acceptAccountDataConsent(auto168UserId, {
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
    });
    const operboxContentHmac = planOperboxContentHmac({ userId: auto168UserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: auto168UserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: auto168UserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const autoState = {
      presetLabel: "243",
      layout,
      sourceName: "自动轮换16/8",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "auto_16_8",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const autoContext = {
      presetLabel: "243",
      layout,
      rotationProfile: "auto_16_8",
      fiammettaEnabled: false,
    };
    const autoSavedId = randomUUID();
    const autoDiagId = randomUUID();
    const auto168Result = makeContractV2Result({
      diagnosticId: autoDiagId,
      durationMs: 28,
      profileKey: "auto",
      operboxLabel: "自动轮换16/8",
      shiftHours: [16, 8],
      summaryExtra: { backend_note: "auto-168-secret" },
    });
    await db.insert(schema.savedPlan).values({
      id: autoSavedId,
      userId: auto168UserId,
      diagnosticId: autoDiagId,
      title: "243 · 自动轮换16/8",
      publicResult: auto168Result,
      calculationContext: autoContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    const autoRev1Id = randomUUID();
    await db.insert(schema.workspaceRevision).values({
      id: autoRev1Id,
      userId: auto168UserId,
      revision: 1,
      state: autoState,
      operboxSnapshotId: snapshotId,
      savedPlanId: autoSavedId,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: auto168UserId,
      currentRevision: 2,
      state: autoState,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: autoSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const ws = await getWorkspace(auto168UserId);
    assert.ok(ws.result);
    assert.equal(ws.resultStatus, "ready");
    assert.equal(ws.result.schedule.profile_key, "auto");
    assert.equal(ws.result.schedule.rotation_mode, "auto_rotation");
    assert.deepEqual(ws.result.schedule.shifts.map((shift) => shift.duration_hours), [16, 8]);
    assert.doesNotMatch(JSON.stringify(ws.result), /backend_note|auto-168-secret/);

    const listed = await listSavedPlans(auto168UserId);
    assert.equal(listed.plans.length, 1);
    assert.deepEqual(listed.plans[0]?.result, ws.result);

    const putBack = await putWorkspace(auto168UserId, {
      baseRevision: 2,
      state: { ...autoState, sourceName: "自动轮换已回写" },
      operbox,
      result: ws.result,
    });
    assert.equal(putBack.revision, 3);
    assert.deepEqual(putBack.result, ws.result);

    const restored = await putWorkspace(auto168UserId, {
      baseRevision: 3,
      restoreRevisionId: autoRev1Id,
    });
    assert.equal(restored.revision, 4);
    assert.deepEqual(restored.result, ws.result);
    assert.equal(restored.state?.sourceName, "自动轮换16/8");

    const afterRestore = await getWorkspace(auto168UserId);
    assert.equal(afterRestore.revision, 4);
    assert.deepEqual(afterRestore.result, ws.result);

    const [wsRow] = await db.select({ currentSavedPlanId: schema.userWorkspace.currentSavedPlanId })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, auto168UserId));
    assert.equal(wsRow?.currentSavedPlanId, autoSavedId);

    await assert.rejects(
      putWorkspace(auto168UserId, {
        baseRevision: 4,
        state: autoState,
        operbox,
        result: { ...ws.result, durationMs: 9999 },
      }),
      { code: "AIC-DATA-8003" },
    );
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, auto168UserId));
  }

  // 3. 历史附件自身无法通过严格投影（如 schedule.profile_key 为未知字符串）且非双轨退役结构：
  //    GET 报 AIC-SYS-5000，客户端回写合法归一化副本时 PUT 必须拒收且不推进 revision 或改写 currentSavedPlanId
  const invalidStoredProfileUserId = `ws-invalid-stored-profile-${randomUUID()}`;
  await db.insert(schema.user).values({
    id: invalidStoredProfileUserId,
    name: "Invalid Stored Profile",
    email: `${invalidStoredProfileUserId}@example.test`,
    emailVerified: true,
  });
  try {
    await acceptAccountDataConsent(invalidStoredProfileUserId, {
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
    });
    const operboxContentHmac = planOperboxContentHmac({ userId: invalidStoredProfileUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: invalidStoredProfileUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: invalidStoredProfileUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "未知存档profile",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const calculationContext = {
      presetLabel: "243",
      layout,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
    };
    const invalidProfileSavedId = randomUUID();
    const invalidProfileDiagId = randomUUID();
    const invalidProfileResult = makeContractV2Result({
      diagnosticId: invalidProfileDiagId,
      durationMs: 25,
      operboxLabel: "未知存档profile",
    });
    invalidProfileResult.schedule.profile_key = "unknown_profile";
    await db.insert(schema.savedPlan).values({
      id: invalidProfileSavedId,
      userId: invalidStoredProfileUserId,
      diagnosticId: invalidProfileDiagId,
      title: "243 · 未知存档profile",
      publicResult: invalidProfileResult,
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: invalidStoredProfileUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: invalidProfileSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    await assert.rejects(getWorkspace(invalidStoredProfileUserId), { code: "AIC-SYS-5000" });

    const validCopy = makeContractV2Result({
      diagnosticId: invalidProfileDiagId,
      durationMs: 25,
      operboxLabel: "未知存档profile",
    });
    const validNormalizedCopy = normalizePersistedPlanData(validCopy, "abc_12_6_6");
    assert.ok(validNormalizedCopy);

    await assert.rejects(
      putWorkspace(invalidStoredProfileUserId, {
        baseRevision: 1,
        state: { ...state, sourceName: "尝试用合法副本覆盖" },
        operbox,
        result: validNormalizedCopy,
      }),
      { code: "AIC-DATA-8003" },
    );

    const [wsRow] = await db.select({
      currentRevision: schema.userWorkspace.currentRevision,
      currentSavedPlanId: schema.userWorkspace.currentSavedPlanId,
      state: schema.userWorkspace.state,
    })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, invalidStoredProfileUserId));
    assert.equal(wsRow?.currentRevision, 1);
    assert.equal(wsRow?.currentSavedPlanId, invalidProfileSavedId);
    assert.equal(wsRow?.state?.sourceName, "未知存档profile");
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, invalidStoredProfileUserId));
  }
});

test("P0 cloud asset preservation: retired dual-track saved plans return legacy_recalculation_required without data loss, preserve/detach pointers properly, and guard tampered ciphertext", async () => {
  const db = getDatabase();
  const layout = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
    ],
  };
  const localLayoutBackup = {
    template: "153",
    drone_cap: 200,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
    ],
  };
  const operbox = [{ id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 }];
  const { activeVersion, keys } = workspaceMasterKeys();
  const activeKey = keys.get(activeVersion);
  assert.ok(activeKey);
  const now = new Date();
  const soonExpiring = new Date(now.getTime() + 5 * 60 * 1000);

  const legacyShapes = [
    {
      label: "profile-maa-rotation",
      payload: {
        diagnosticId: randomUUID(),
        durationMs: 21,
        profile: { schema_version: 4, rotation_profile: "abc_12_6_6", layout_label: "243", operbox_label: "双轨旧档", baseline_label: "推荐基准", summary: { owned: 1 } },
        maa: {
          title: "旧排班",
          plans: [
            { name: "B1", rooms: {} },
            { name: "B2", rooms: {} },
            { name: "B3", rooms: {} },
          ],
        },
        rotation: {
          profile: "abc_12_6_6",
          shifts: [
            { index: 0, active_teams: [], resting_team: "" },
            { index: 1, active_teams: [], resting_team: "" },
            { index: 2, active_teams: [], resting_team: "" },
          ],
          daily: { trade: 0, manufacture: 0, power: 0 },
        },
      },
    },
    {
      label: "profileJson-maaJson-rotationJson",
      payload: {
        diagnosticId: randomUUID(),
        durationMs: 22,
        profileJson: { schema_version: 4, rotation_profile: "abc_12_6_6" },
        maaJson: {
          title: "旧Worker结果",
          plans: [
            { name: "B1", rooms: {} },
            { name: "B2", rooms: {} },
            { name: "B3", rooms: {} },
          ],
        },
        rotationJson: {
          profile: "abc_12_6_6",
          shifts: [{ index: 0 }, { index: 1 }, { index: 2 }],
        },
      },
    },
  ];

  for (const { label, payload } of legacyShapes) {
    const userId = `ws-p0-${label}-${randomUUID()}`;
    await db.insert(schema.user).values({ id: userId, name: `P0 ${label}`, email: `${userId}@example.test`, emailVerified: true });
    try {
      await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
      const operboxContentHmac = planOperboxContentHmac({ userId, operbox, masterKey: activeKey });
      const snapshotId = randomUUID();
      await db.insert(schema.operboxSnapshot).values({
        id: snapshotId,
        userId,
        sourceType: "maa",
        ...encryptOperboxSnapshot({ userId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
        createdAt: now,
        expiresAt: soonExpiring,
      });
      const state = {
        presetLabel: "243",
        layout,
        sourceName: `旧档-${label}`,
        boxSource: "maa",
        layoutDirty: true,
        layoutSource: "local",
        localLayoutBackup,
        rotationProfile: "abc_12_6_6",
        fiammettaEnabled: false,
        activeShift: 0,
      };
      const calculationContext = {
        presetLabel: "243",
        layout,
        rotationProfile: "abc_12_6_6",
        fiammettaEnabled: false,
      };
      const legacySavedId = randomUUID();
      await db.insert(schema.savedPlan).values({
        id: legacySavedId,
        userId,
        diagnosticId: payload.diagnosticId,
        title: `243 · ${label}`,
        publicResult: payload,
        calculationContext,
        operboxContentHmac,
        operboxHmacKeyVersion: activeVersion,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        expiresAt: soonExpiring,
      });
      const legacyRevId = randomUUID();
      await db.insert(schema.workspaceRevision).values({
        id: legacyRevId,
        userId,
        revision: 1,
        state,
        operboxSnapshotId: snapshotId,
        savedPlanId: legacySavedId,
        createdAt: now,
        expiresAt: soonExpiring,
      });
      await db.insert(schema.userWorkspace).values({
        userId,
        currentRevision: 2,
        state,
        operboxSnapshotId: snapshotId,
        currentSavedPlanId: legacySavedId,
        createdAt: now,
        updatedAt: now,
        syncedAt: now,
      });

      // 1. GET /api/workspace preserves state/layout/localLayoutBackup/operbox and signals legacy_recalculation_required
      const ws = await getWorkspace(userId);
      assert.equal(ws.exists, true);
      assert.equal(ws.result, null);
      assert.equal(ws.resultStatus, "legacy_recalculation_required");
      const expectedState = {
        ...state,
        layout: normalizeRecycleRoomInLayout(layout),
        localLayoutBackup: normalizeRecycleRoomInLayout(localLayoutBackup),
      };
      assert.deepEqual(ws.state, expectedState);
      const recycle = { id: "recycle", kind: "recycle", level: 3 };
      assert.deepEqual(ws.state.layout.rooms, [...layout.rooms, recycle]);
      assert.deepEqual(ws.state.localLayoutBackup.rooms, [...localLayoutBackup.rooms, recycle]);
      assert.deepEqual(ws.operbox, operbox);

      // 2. listSavedPlans & updateSavedPlan keep legacy plan visible and operable
      const listed = await listSavedPlans(userId);
      assert.equal(listed.plans.length, 1);
      assert.equal(listed.plans[0]?.id, legacySavedId);
      assert.equal(listed.plans[0]?.result, null);
      assert.equal(listed.plans[0]?.resultStatus, "legacy_recalculation_required");
      const pinned = await updateSavedPlan(userId, legacySavedId, { pinned: true });
      assert.equal(pinned.pinned, true);
      assert.equal(pinned.result, null);
      assert.equal(pinned.resultStatus, "legacy_recalculation_required");
      const unpinned = await updateSavedPlan(userId, legacySavedId, { pinned: false });
      assert.equal(unpinned.pinned, false);

      // 3. PUT(result: null) detaches currentSavedPlanId cleanly without deleting saved_plan history
      const detached = await putWorkspace(userId, {
        baseRevision: 2,
        state: { ...state, sourceName: "重排后已解绑" },
        operbox,
        result: null,
      });
      assert.equal(detached.revision, 3);
      assert.equal(detached.result, null);
      assert.equal(detached.resultStatus, "none");
      const afterDetach = await getWorkspace(userId);
      assert.equal(afterDetach.resultStatus, "none");
      const [savedStillThere] = await db.select({ id: schema.savedPlan.id }).from(schema.savedPlan).where(eq(schema.savedPlan.id, legacySavedId));
      assert.equal(savedStillThere?.id, legacySavedId);

      // 4. PUT(restoreRevisionId) re-attaches legacy_retired savedPlanId and extends expiresAt immediately before any subsequent GET
      const shortExpiry = new Date(Date.now() + 90_000);
      await db.update(schema.savedPlan).set({ expiresAt: shortExpiry }).where(eq(schema.savedPlan.id, legacySavedId));
      const [beforeRestoreRow] = await db.select({ expiresAt: schema.savedPlan.expiresAt })
        .from(schema.savedPlan)
        .where(eq(schema.savedPlan.id, legacySavedId));
      assert.equal(beforeRestoreRow?.expiresAt?.getTime(), shortExpiry.getTime());

      const restored = await putWorkspace(userId, {
        baseRevision: 3,
        restoreRevisionId: legacyRevId,
      });
      assert.equal(restored.revision, 4);
      assert.equal(restored.result, null);
      assert.equal(restored.resultStatus, "legacy_recalculation_required");
      assert.deepEqual(restored.operbox, operbox);
      const [restoredWsRow] = await db.select({ currentSavedPlanId: schema.userWorkspace.currentSavedPlanId })
        .from(schema.userWorkspace)
        .where(eq(schema.userWorkspace.userId, userId));
      assert.equal(restoredWsRow?.currentSavedPlanId, legacySavedId);
      const [extendedSavedRow] = await db.select({ expiresAt: schema.savedPlan.expiresAt })
        .from(schema.savedPlan)
        .where(eq(schema.savedPlan.id, legacySavedId));
      assert.ok(extendedSavedRow?.expiresAt && extendedSavedRow.expiresAt.getTime() > shortExpiry.getTime() + 10_000_000);
      const afterRestoreGet = await getWorkspace(userId);
      assert.equal(afterRestoreGet.resultStatus, "legacy_recalculation_required");

      // 5. Box HMAC mismatch while currentSavedPlanId pointer is STILL attached falls back to resultStatus: "none" with assets intact
      await db.update(schema.savedPlan).set({ operboxContentHmac: "f".repeat(64) }).where(eq(schema.savedPlan.id, legacySavedId));
      const hmacMismatchGet = await getWorkspace(userId);
      assert.equal(hmacMismatchGet.result, null);
      assert.equal(hmacMismatchGet.resultStatus, "none");
      assert.deepEqual(hmacMismatchGet.state, expectedState);
      assert.deepEqual(hmacMismatchGet.operbox, operbox);

      // 6. Tampered encrypted operbox payload still fails closed with AIC-SYS-5000
      const [currentWsRow] = await db.select({ operboxSnapshotId: schema.userWorkspace.operboxSnapshotId })
        .from(schema.userWorkspace)
        .where(eq(schema.userWorkspace.userId, userId));
      assert.ok(currentWsRow?.operboxSnapshotId);
      await db.update(schema.operboxSnapshot).set({
        encryptedPayload: "tampered-invalid-base64",
      }).where(eq(schema.operboxSnapshot.id, currentWsRow.operboxSnapshotId));
      await assert.rejects(getWorkspace(userId), { code: "AIC-SYS-5000" });
    } finally {
      await db.delete(schema.user).where(eq(schema.user.id, userId));
    }
  }

  // 7. legacy_retired + matching Box HMAC + calculation_context IS NULL:
  //    GET /api/workspace, listSavedPlans, PUT(restoreRevisionId), PUT(result: null) all succeed without 500 or faking context.
  const legacyNullCtxUserId = `ws-p0-legacy-null-ctx-${randomUUID()}`;
  await db.insert(schema.user).values({ id: legacyNullCtxUserId, name: "P0 Legacy NullCtx", email: `${legacyNullCtxUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(legacyNullCtxUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: legacyNullCtxUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: legacyNullCtxUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: legacyNullCtxUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt: soonExpiring,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "旧双轨无上下文",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const legacyNullSavedId = randomUUID();
    await db.insert(schema.savedPlan).values({
      id: legacyNullSavedId,
      userId: legacyNullCtxUserId,
      diagnosticId: randomUUID(),
      title: "243 · 旧双轨无上下文",
      publicResult: legacyShapes[0].payload,
      calculationContext: null,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt: soonExpiring,
    });
    const rev1Id = randomUUID();
    await db.insert(schema.workspaceRevision).values({
      id: rev1Id,
      userId: legacyNullCtxUserId,
      revision: 1,
      state,
      operboxSnapshotId: snapshotId,
      savedPlanId: legacyNullSavedId,
      createdAt: now,
      expiresAt: soonExpiring,
    });
    await db.insert(schema.userWorkspace).values({
      userId: legacyNullCtxUserId,
      currentRevision: 2,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: legacyNullSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const got = await getWorkspace(legacyNullCtxUserId);
    assert.equal(got.result, null);
    assert.equal(got.resultStatus, "legacy_recalculation_required");
    assert.deepEqual(got.operbox, operbox);
    assert.deepEqual(got.state.localLayoutBackup, normalizeRecycleRoomInLayout(localLayoutBackup));

    const listed = await listSavedPlans(legacyNullCtxUserId);
    assert.equal(listed.plans.length, 1);
    assert.equal(listed.plans[0]?.resultStatus, "legacy_recalculation_required");
    assert.equal(listed.plans[0]?.calculationContext, null);

    const detached = await putWorkspace(legacyNullCtxUserId, {
      baseRevision: 2,
      state: { ...state, sourceName: "解绑旧无上下文" },
      operbox,
      result: null,
    });
    assert.equal(detached.revision, 3);
    assert.equal(detached.resultStatus, "none");

    const restored = await putWorkspace(legacyNullCtxUserId, {
      baseRevision: 3,
      restoreRevisionId: rev1Id,
    });
    assert.equal(restored.revision, 4);
    assert.equal(restored.result, null);
    assert.equal(restored.resultStatus, "legacy_recalculation_required");
    const [savedAfterRestore] = await db.select({ calculationContext: schema.savedPlan.calculationContext, expiresAt: schema.savedPlan.expiresAt })
      .from(schema.savedPlan)
      .where(eq(schema.savedPlan.id, legacyNullSavedId));
    assert.equal(savedAfterRestore?.calculationContext, null);
    assert.ok(savedAfterRestore?.expiresAt && savedAfterRestore.expiresAt.getTime() > soonExpiring.getTime() + 10_000_000);
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, legacyNullCtxUserId));
  }
});
