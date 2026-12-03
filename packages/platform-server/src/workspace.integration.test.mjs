import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { URL } from "node:url";
import process from "node:process";
import test from "node:test";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";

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

test("first cloud save accepts legacy completed task sanitized on upgrade and fresh 80-char layout while rejecting tampered client results", async () => {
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

  await db.insert(schema.user).values({ id: userId, name: "Legacy Save Test", email: `${userId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const { activeVersion, keys } = workspaceMasterKeys();
    const activeKey = keys.get(activeVersion);
    assert.ok(activeKey);
    const operboxContentHmac = planOperboxContentHmac({ userId, operbox, masterKey: activeKey });

    // 1. Pre-3d82e061 legacy task whose stored result contains legacy extra fields and a 91-char title
    //    (plan_run.publicResultSha256 was hashed from that legacy shape).
    const legacyDiagId = randomUUID();
    const legacyTaskId = randomUUID();
    const legacyResult = {
      diagnosticId: legacyDiagId,
      durationMs: 12,
      profile: {
        schema_version: 4,
        rotation_profile: "abc_12_6_6",
        layout_label: longLayoutTemplate,
        operbox_label: "测试 Box",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "legacy-summary-extra" },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
        nestedInternal: { cliPath: "C:\\legacy\\cli" },
      },
      maa: {
        title: `可露希尔基建终端 · ${longLayoutTemplate}`,
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"], backend_note: "legacy-room" }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B3", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
        nestedInternal: { solver: { legacy: true } },
      },
      rotation: {
        profile: "abc_12_6_6",
        backend_note: "legacy-rotation",
        shifts: [
          { index: 0, duration_hours: 12, active_teams: ["alpha"], resting_team: "beta", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 6, active_teams: ["beta"], resting_team: "gamma", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 2, duration_hours: 6, active_teams: ["gamma"], resting_team: "alpha", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 1, manufacture: 2, power: 1 },
      },
    };
    const legacyPersisted = normalizePersistedPlanData(legacyResult, "abc_12_6_6");
    assert.ok(legacyPersisted);
    const legacySha256 = publicPlanSha256(legacyPersisted);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    await db.insert(schema.planRun).values({
      diagnosticId: legacyDiagId,
      userId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: longLayoutTemplate,
      roomCount: 2,
      operatorCount: 1,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      calculationContext,
      publicResultSha256: legacySha256,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.planTask).values({
      id: legacyTaskId,
      userId,
      accountClass: "established",
      requestIpHmac: "a".repeat(64),
      status: "done",
      result: legacyResult,
      attempts: 1,
      createdAt: now,
      finishedAt: now,
      expiresAt,
    });

    const sanitizedForClient = sanitizePublicPlanOutput(legacyResult);
    assert.ok(sanitizedForClient);
    assert.equal(sanitizedForClient.maa.title.length, 80);
    const sanitizedPersisted = normalizePersistedPlanData(sanitizedForClient, "abc_12_6_6");
    assert.ok(sanitizedPersisted);
    assert.notEqual(publicPlanSha256(sanitizedPersisted), legacySha256);

    // Tampered client output with the same diagnosticId must still be rejected.
    const tamperedResult = { ...sanitizedForClient, durationMs: 9999 };
    await assert.rejects(
      putWorkspace(userId, { baseRevision: 0, state, operbox, result: tamperedResult }),
      { code: "AIC-DATA-8003" },
    );

    const savedLegacy = await putWorkspace(userId, { baseRevision: 0, state, operbox, result: sanitizedForClient });
    assert.equal(savedLegacy.revision, 1);
    assert.equal(savedLegacy.result?.diagnosticId, legacyDiagId);

    // 1b. Exact 3d82e061 write order:
    //     - Worker toPublicPlanData produced a sanitized result EXCEPT maa.title was untruncated (91 chars),
    //       and plan_run.publicResultSha256 was hashed from that 91-char version;
    //     - plan-task.ts finalizePlanTaskAttempt re-projected via sanitizePublicPlanOutput (truncating maa.title
    //       to 80 chars) before writing plan_task.result.
    const splitTitleDiagId = randomUUID();
    const splitTitleTaskId = randomUUID();
    const splitWorkerProjected = toPublicPlanData({
      success: true,
      durationMs: 14,
      runId: splitTitleDiagId,
      profileJson: legacyResult.profile,
      maaJson: { title: "ignored", plans: legacyResult.maa.plans },
      rotationJson: legacyResult.rotation,
    }, { layoutLabel: longLayoutTemplate, sourceName: "测试 Box", layout, rotationKey: "abc_12_6_6" }, splitTitleDiagId);
    const splitLongTitleVersion = {
      ...splitWorkerProjected,
      maa: { ...splitWorkerProjected.maa, title: `可露希尔基建终端 · ${longLayoutTemplate}` },
    };
    const splitLongPersisted = normalizePersistedPlanData(splitLongTitleVersion, "abc_12_6_6");
    assert.ok(splitLongPersisted);
    assert.equal(splitLongPersisted.maa.title.length, 91);
    const splitLongSha256 = publicPlanSha256(splitLongPersisted);
    const splitTaskStoredResult = sanitizePublicPlanOutput(splitLongTitleVersion);
    assert.ok(splitTaskStoredResult);
    assert.equal(splitTaskStoredResult.maa.title.length, 80);
    assert.notEqual(publicPlanSha256(normalizePersistedPlanData(splitTaskStoredResult, "abc_12_6_6")), splitLongSha256);

    await db.insert(schema.planRun).values({
      diagnosticId: splitTitleDiagId,
      userId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: longLayoutTemplate,
      roomCount: 2,
      operatorCount: 1,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      calculationContext,
      publicResultSha256: splitLongSha256,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.planTask).values({
      id: splitTitleTaskId,
      userId,
      accountClass: "established",
      requestIpHmac: "c".repeat(64),
      status: "done",
      result: splitTaskStoredResult,
      attempts: 1,
      createdAt: now,
      finishedAt: now,
      expiresAt,
    });

    const splitClientResult = sanitizePublicPlanOutput(splitTaskStoredResult);
    assert.ok(splitClientResult);
    assert.equal(splitClientResult.maa.title.length, 80);
    await assert.rejects(
      putWorkspace(userId, { baseRevision: 1, state, operbox, result: { ...splitClientResult, durationMs: 8888 } }),
      { code: "AIC-DATA-8003" },
    );
    const savedSplitLegacy = await putWorkspace(userId, { baseRevision: 1, state, operbox, result: splitClientResult });
    assert.equal(savedSplitLegacy.revision, 2);
    assert.equal(savedSplitLegacy.result?.diagnosticId, splitTitleDiagId);

    // 1c. Exact 3d82e061 task whose 80th title char was a space ("A".repeat(68) + " B"):
    //     plan_run hashed 81 chars, old plan_task stored 80 chars with trailing space,
    //     and new GET /api/tasks/[id] trims the cut trailing space to 79 chars.
    const spaceBoundaryTemplate = `${"A".repeat(68)} B`;
    const spaceDiagId = randomUUID();
    const spaceTaskId = randomUUID();
    const spaceLayout = { ...layout, template: spaceBoundaryTemplate };
    const spaceState = { ...state, presetLabel: spaceBoundaryTemplate, layout: spaceLayout };
    const spaceContext = { ...calculationContext, presetLabel: spaceBoundaryTemplate, layout: spaceLayout };
    const spaceWorkerProjected = toPublicPlanData({
      success: true,
      durationMs: 16,
      runId: spaceDiagId,
      profileJson: { ...legacyResult.profile, layout_label: spaceBoundaryTemplate },
      maaJson: { title: "ignored", plans: legacyResult.maa.plans },
      rotationJson: legacyResult.rotation,
    }, { layoutLabel: spaceBoundaryTemplate, sourceName: "测试 Box", layout: spaceLayout, rotationKey: "abc_12_6_6" }, spaceDiagId);
    const spaceLongRaw = {
      ...spaceWorkerProjected,
      maa: { ...spaceWorkerProjected.maa, title: `可露希尔基建终端 · ${spaceBoundaryTemplate}` },
    };
    const spaceLongPersisted = normalizePersistedPlanData(spaceLongRaw, "abc_12_6_6");
    assert.ok(spaceLongPersisted);
    assert.equal(spaceLongPersisted.maa.title.length, 81);
    const spaceOldSanitized = sanitizePublicPlanOutput(spaceLongRaw);
    assert.ok(spaceOldSanitized);
    const spaceOldTaskStored = {
      ...spaceOldSanitized,
      // Simulate 3d82e061's trim().slice(0, 80) leaving a trailing space at char 80.
      maa: { ...spaceOldSanitized.maa, title: `可露希尔基建终端 · ${spaceBoundaryTemplate}`.slice(0, 80) },
    };
    assert.equal(spaceOldTaskStored.maa.title.length, 80);
    assert.equal(spaceOldTaskStored.maa.title.endsWith(" "), true);
    await db.insert(schema.planRun).values({
      diagnosticId: spaceDiagId,
      userId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: spaceBoundaryTemplate,
      roomCount: 2,
      operatorCount: 1,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      calculationContext: spaceContext,
      publicResultSha256: publicPlanSha256(spaceLongPersisted),
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.planTask).values({
      id: spaceTaskId,
      userId,
      accountClass: "established",
      requestIpHmac: "b".repeat(64),
      status: "done",
      result: spaceOldTaskStored,
      attempts: 1,
      createdAt: now,
      finishedAt: now,
      expiresAt,
    });
    const spaceClientResult = sanitizePublicPlanOutput(spaceOldTaskStored);
    assert.ok(spaceClientResult);
    assert.equal(spaceClientResult.maa.title.length, 79);
    const savedSpaceLegacy = await putWorkspace(userId, {
      baseRevision: 2,
      state: spaceState,
      operbox,
      result: spaceClientResult,
    });
    assert.equal(savedSpaceLegacy.revision, 3);
    assert.equal(savedSpaceLegacy.result?.diagnosticId, spaceDiagId);

    // 1d. Exact 3d82e061 task whose layout name itself had a space at char 80 ("A".repeat(79) + " B"):
    //     - Worker toPublicPlanData produced profile.layout_label = 79*"A" + " " (80 chars) and
    //       maa.title = "可露希尔基建终端 · " + 79*"A" + " " (91 chars), and hashed that into plan_run.publicResultSha256;
    //     - Old finalizePlanTaskAttempt re-projected via sanitizePublicPlanOutput (trimming profile.layout_label
    //       to 79*"A" and truncating maa.title to 80 chars) before writing plan_task.result.
    const labelSpaceTemplate = `${"A".repeat(79)} B`;
    const labelSpaceDiagId = randomUUID();
    const labelSpaceTaskId = randomUUID();
    const labelSpaceLayout = { ...layout, template: labelSpaceTemplate };
    const labelSpaceState = { ...state, presetLabel: labelSpaceTemplate, layout: labelSpaceLayout };
    const labelSpaceContext = { ...calculationContext, presetLabel: labelSpaceTemplate, layout: labelSpaceLayout };
    const labelSpaceWorkerProjected = toPublicPlanData({
      success: true,
      durationMs: 17,
      runId: labelSpaceDiagId,
      profileJson: { ...legacyResult.profile, layout_label: labelSpaceTemplate },
      maaJson: { title: "ignored", plans: legacyResult.maa.plans },
      rotationJson: legacyResult.rotation,
    }, { layoutLabel: labelSpaceTemplate, sourceName: "测试 Box", layout: labelSpaceLayout, rotationKey: "abc_12_6_6" }, labelSpaceDiagId);
    const labelSpaceLegacyRaw = {
      ...labelSpaceWorkerProjected,
      profile: {
        ...labelSpaceWorkerProjected.profile,
        layout_label: `${"A".repeat(79)} `,
      },
      maa: {
        ...labelSpaceWorkerProjected.maa,
        title: `可露希尔基建终端 · ${"A".repeat(79)} `,
      },
    };
    const labelSpaceLegacyPersisted = normalizePersistedPlanData(labelSpaceLegacyRaw, "abc_12_6_6");
    assert.ok(labelSpaceLegacyPersisted);
    assert.equal(labelSpaceLegacyPersisted.profile.layout_label.length, 80);
    assert.equal(labelSpaceLegacyPersisted.profile.layout_label.endsWith(" "), true);
    assert.equal(labelSpaceLegacyPersisted.maa.title.length, 91);
    const labelSpaceTaskStored = sanitizePublicPlanOutput(labelSpaceLegacyRaw);
    assert.ok(labelSpaceTaskStored);
    assert.equal(labelSpaceTaskStored.profile.layout_label, "A".repeat(79));
    assert.equal(labelSpaceTaskStored.maa.title.length, 80);
    assert.notEqual(
      publicPlanSha256(normalizePersistedPlanData(labelSpaceTaskStored, "abc_12_6_6")),
      publicPlanSha256(labelSpaceLegacyPersisted),
    );
    await db.insert(schema.planRun).values({
      diagnosticId: labelSpaceDiagId,
      userId,
      sourceType: "maa",
      status: "success",
      layoutTemplate: labelSpaceTemplate,
      roomCount: 2,
      operatorCount: 1,
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      calculationContext: labelSpaceContext,
      publicResultSha256: publicPlanSha256(labelSpaceLegacyPersisted),
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.planTask).values({
      id: labelSpaceTaskId,
      userId,
      accountClass: "established",
      requestIpHmac: "d".repeat(64),
      status: "done",
      result: labelSpaceTaskStored,
      attempts: 1,
      createdAt: now,
      finishedAt: now,
      expiresAt,
    });
    const labelSpaceClientResult = sanitizePublicPlanOutput(labelSpaceTaskStored);
    assert.ok(labelSpaceClientResult);
    await assert.rejects(
      putWorkspace(userId, {
        baseRevision: 3,
        state: labelSpaceState,
        operbox,
        result: { ...labelSpaceClientResult, durationMs: 7777 },
      }),
      { code: "AIC-DATA-8003" },
    );
    const savedLabelSpaceLegacy = await putWorkspace(userId, {
      baseRevision: 3,
      state: labelSpaceState,
      operbox,
      result: labelSpaceClientResult,
    });
    assert.equal(savedLabelSpaceLegacy.revision, 4);
    assert.equal(savedLabelSpaceLegacy.result?.diagnosticId, labelSpaceDiagId);

    // 2. Fresh 80-char layout from toPublicPlanData -> sanitizePublicPlanOutput roundtrips via direct SHA match.
    const freshDiagId = randomUUID();
    const freshRaw = toPublicPlanData({
      success: true,
      durationMs: 20,
      runId: freshDiagId,
      profileJson: legacyResult.profile,
      maaJson: { title: "ignored", plans: legacyResult.maa.plans },
      rotationJson: legacyResult.rotation,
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
    const savedFresh = await putWorkspace(userId, { baseRevision: 4, state, operbox, result: freshFinal });
    assert.equal(savedFresh.revision, 5);
    assert.equal(savedFresh.result?.diagnosticId, freshDiagId);
    assert.equal(savedFresh.result?.maa.title.length, 80);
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
    const loginRes = await getAuth().handler(new globalThis.Request("http://127.0.0.1:5174/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:5174",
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
    const legacySavedPublicResult = {
      diagnosticId: diagId,
      durationMs: 25,
      profile: {
        schema_version: 4,
        rotation_profile: "auto",
        layout_label: "243",
        operbox_label: "测试 Box",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "legacy-summary-secret" },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: {
        profile: "auto",
        rotation_mode: "auto_rotation",
        auto_rotation: {
          mode: "auto_rotation",
          complete: true,
          maa_execution_complete: true,
          fiammetta: null,
          constant_dorm_support: [],
          rooms: [],
          timing: { shift_hours: [24, 24] },
          assignment_plans: [{
            mode: "peak",
            activated: [{
              system_id: "control_pick",
              priority: 100,
              tier: "core",
              slots: [{ kind: "pick_one", candidates: ["迷迭香", "清流"], elite: 2, facility: "control_center", room_id: "control" }],
            }],
            control_candidate_requirements: [
              { candidates: ["令", "夕"], min_count: 1, backend_note: "private-saved-note" },
            ],
          }],
        },
        shifts: [
          { index: 0, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    await db.insert(schema.savedPlan).values({
      id: savedPlanId,
      userId,
      diagnosticId: diagId,
      title: "243 · 测试 Box",
      publicResult: legacySavedPublicResult,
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

    const getRes = await workspaceRoute.GET(new globalThis.Request("http://127.0.0.1:5174/api/workspace", {
      method: "GET",
      headers: {
        host: "127.0.0.1:5174",
        cookie: sessionCookie,
      },
    }));
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.success, true);
    const wsResult = getBody.data.result;
    assert.ok(wsResult);
    assert.doesNotMatch(JSON.stringify(wsResult), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(
      wsResult.rotation.auto_rotation.assignment_plans[0].control_candidate_requirements,
      [{ candidates: ["令", "夕"], min_count: 1 }],
    );

    const listed = await listSavedPlans(userId);
    assert.equal(listed.plans.length, 1);
    assert.doesNotMatch(JSON.stringify(listed.plans[0].result), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(
      listed.plans[0].result.rotation.auto_rotation?.assignment_plans?.[0]?.control_candidate_requirements,
      [{ candidates: ["令", "夕"], min_count: 1 }],
    );

    const pinned = await updateSavedPlan(userId, savedPlanId, { pinned: true });
    assert.doesNotMatch(JSON.stringify(pinned.result), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(
      pinned.result.rotation.auto_rotation?.assignment_plans?.[0]?.control_candidate_requirements,
      [{ candidates: ["令", "夕"], min_count: 1 }],
    );

    // 1. 恢复包含旧 saved_plan 的历史版本不破坏 SHA 核对，且返回 DTO 不泄漏 backend_note
    const restored = await putWorkspace(userId, { baseRevision: 2, restoreRevisionId: rev1Id });
    assert.equal(restored.revision, 3);
    assert.doesNotMatch(JSON.stringify(restored.result), /backend_note|private-saved-note|legacy-summary-secret/);
    assert.deepEqual(
      restored.result?.rotation.auto_rotation?.assignment_plans?.[0]?.control_candidate_requirements,
      [{ candidates: ["令", "夕"], min_count: 1 }],
    );

    // 2. 客户端拿回脱敏后的 wsResult 再次同步 PUT 工作区正常通过；篡改字段仍被 AIC-DATA-8003 拒绝
    const resynced = await putWorkspace(userId, {
      baseRevision: 3,
      state: { ...state, sourceName: "已重同步" },
      operbox,
      result: wsResult,
    });
    assert.equal(resynced.revision, 4);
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

test("legacy cloud saves with rooms:{} or missing duration_hours + backend_note stay consistent across GET/list/PUT and preserve currentSavedPlanId", async () => {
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

  // A. 合法 rooms:{} 历史云存档经 GET -> list -> PUT 完整保留，currentSavedPlanId 不丢失
  const emptyRoomsUserId = `ws-empty-rooms-${randomUUID()}`;
  await db.insert(schema.user).values({ id: emptyRoomsUserId, name: "Empty Rooms Legacy", email: `${emptyRoomsUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(emptyRoomsUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: emptyRoomsUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: emptyRoomsUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: emptyRoomsUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "旧存档",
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
    const emptyRoomsSavedId = randomUUID();
    const emptyRoomsDiagId = randomUUID();
    const emptyRoomsResult = {
      diagnosticId: emptyRoomsDiagId,
      durationMs: 19,
      profile: {
        schema_version: 4,
        rotation_profile: "abc_12_6_6",
        layout_label: "243",
        operbox_label: "旧存档",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "strip-empty-rooms-note" },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "班次 1", rooms: {} },
          { name: "班次 2", rooms: {} },
          { name: "班次 3", rooms: {} },
        ],
      },
      rotation: {
        profile: "abc_12_6_6",
        shifts: [
          { index: 0, duration_hours: 12, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 2, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    await db.insert(schema.savedPlan).values({
      id: emptyRoomsSavedId,
      userId: emptyRoomsUserId,
      diagnosticId: emptyRoomsDiagId,
      title: "243 · 旧存档",
      publicResult: emptyRoomsResult,
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: emptyRoomsUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: emptyRoomsSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const ws = await getWorkspace(emptyRoomsUserId);
    assert.ok(ws.result);
    assert.deepEqual(ws.result.maa.plans[0]?.rooms, {});
    assert.doesNotMatch(JSON.stringify(ws.result), /backend_note|strip-empty-rooms-note/);

    const listed = await listSavedPlans(emptyRoomsUserId);
    assert.equal(listed.plans.length, 1);
    assert.deepEqual(listed.plans[0].result, ws.result);

    const putBack = await putWorkspace(emptyRoomsUserId, {
      baseRevision: 1,
      state: { ...state, sourceName: "已同步空房" },
      operbox,
      result: ws.result,
    });
    assert.equal(putBack.revision, 2);
    assert.deepEqual(putBack.result, ws.result);
    const [wsRow] = await db.select({ currentSavedPlanId: schema.userWorkspace.currentSavedPlanId })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, emptyRoomsUserId));
    assert.equal(wsRow?.currentSavedPlanId, emptyRoomsSavedId);
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, emptyRoomsUserId));
  }

  // B. 缺 duration_hours + 含 backend_note（并带 auto_rotation.assignment_plans candidates/min_count 或标准预设）
  //    GET 与 list 返回完全一致的投影 DTO，且客户端原样 PUT 后不剥掉 currentSavedPlanId；篡改仍拒收
  const missingDurationUserId = `ws-missing-duration-${randomUUID()}`;
  await db.insert(schema.user).values({ id: missingDurationUserId, name: "Missing Duration Legacy", email: `${missingDurationUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(missingDurationUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: missingDurationUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: missingDurationUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: missingDurationUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "缺时长旧档",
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
    const missingDurSavedId = randomUUID();
    const missingDurDiagId = randomUUID();
    const missingDurResult = {
      diagnosticId: missingDurDiagId,
      durationMs: 30,
      profile: {
        schema_version: 4,
        rotation_profile: "abc_12_6_6",
        layout_label: "243",
        operbox_label: "缺时长旧档",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "secret-summary-note" },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"], candidates: ["阿米娅", "杜林"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B3", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: {
        profile: "abc_12_6_6",
        shifts: [
          // 故意省略第 1 班 duration_hours，验证 GET / list / PUT 统一先补齐预设时长 [12,6,6] 再脱敏
          { index: 0, active_teams: ["alpha"], resting_team: "beta", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 6, active_teams: ["beta"], resting_team: "gamma", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 2, duration_hours: 6, active_teams: ["gamma"], resting_team: "alpha", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    await db.insert(schema.savedPlan).values({
      id: missingDurSavedId,
      userId: missingDurationUserId,
      diagnosticId: missingDurDiagId,
      title: "243 · 缺时长旧档",
      publicResult: missingDurResult,
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: missingDurationUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: missingDurSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const ws = await getWorkspace(missingDurationUserId);
    assert.ok(ws.result);
    assert.equal(ws.result.rotation.shifts[0]?.duration_hours, 12);
    assert.deepEqual(ws.result.maa.plans[0]?.rooms.control?.[0]?.candidates, ["阿米娅", "杜林"]);
    assert.doesNotMatch(JSON.stringify(ws.result), /backend_note|secret-summary-note/);

    const listed = await listSavedPlans(missingDurationUserId);
    assert.equal(listed.plans.length, 1);
    assert.deepEqual(listed.plans[0].result, ws.result);

    const putBack = await putWorkspace(missingDurationUserId, {
      baseRevision: 1,
      state: { ...state, sourceName: "缺时长已同步" },
      operbox,
      result: ws.result,
    });
    assert.equal(putBack.revision, 2);
    assert.deepEqual(putBack.result, ws.result);
    const [wsRow] = await db.select({ currentSavedPlanId: schema.userWorkspace.currentSavedPlanId })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, missingDurationUserId));
    assert.equal(wsRow?.currentSavedPlanId, missingDurSavedId);

    await assert.rejects(
      putWorkspace(missingDurationUserId, {
        baseRevision: 2,
        state,
        operbox,
        result: { ...ws.result, durationMs: 9999 },
      }),
      { code: "AIC-DATA-8003" },
    );
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, missingDurationUserId));
  }

  // C. 投影受限的匹配旧附件不得伪装为 result: null 诱发客户端覆写解除 currentSavedPlanId
  const restrictedUserId = `ws-restricted-attach-${randomUUID()}`;
  await db.insert(schema.user).values({ id: restrictedUserId, name: "Restricted Attachment", email: `${restrictedUserId}@example.test`, emailVerified: true });
  try {
    await acceptAccountDataConsent(restrictedUserId, { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    const operboxContentHmac = planOperboxContentHmac({ userId: restrictedUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: restrictedUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: restrictedUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const state = {
      presetLabel: "243",
      layout,
      sourceName: "受限旧档",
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
    const restrictedSavedId = randomUUID();
    await db.insert(schema.savedPlan).values({
      id: restrictedSavedId,
      userId: restrictedUserId,
      diagnosticId: randomUUID(),
      title: "243 · 受限旧档",
      publicResult: { diagnosticId: "restricted", maa: { title: "x", plans: [] }, rotation: { profile: "abc_12_6_6", shifts: [] } },
      calculationContext,
      operboxContentHmac,
      operboxHmacKeyVersion: activeVersion,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: restrictedUserId,
      currentRevision: 1,
      state,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: restrictedSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    await assert.rejects(getWorkspace(restrictedUserId), { code: "AIC-SYS-5000" });
    await assert.rejects(
      putWorkspace(restrictedUserId, {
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
      .where(eq(schema.userWorkspace.userId, restrictedUserId));
    assert.equal(wsRow?.currentRevision, 1);
    assert.equal(wsRow?.currentSavedPlanId, restrictedSavedId);
    assert.equal(wsRow?.state?.sourceName, "受限旧档");
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, restrictedUserId));
  }

  // D. auto_16_8 上下文配 [24, 24] 存档在 GET / list / restoreRevisionId / PUT 均拒收且不破坏原存档；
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
    const conflicting2424Result = {
      diagnosticId: conflictingDiagId,
      durationMs: 22,
      profile: {
        schema_version: 4,
        rotation_profile: "auto",
        layout_label: "243",
        operbox_label: "16/8 上下文",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: {
        profile: "auto",
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
        shifts: [
          { index: 0, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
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
    const newConflict2424 = { ...JSON.parse(JSON.stringify(conflicting2424Result)), diagnosticId: newConflictDiagId };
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

  // E. calculationContext === null 的合法旧行：可列出与取消固定（unpin），且 Box 匹配时受限保护不伪装成 result: null 并解除绑定
  const nullCtxUserId = `ws-null-ctx-${randomUUID()}`;
  await db.insert(schema.user).values({ id: nullCtxUserId, name: "Null Context Legacy", email: `${nullCtxUserId}@example.test`, emailVerified: true });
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
    const legacyNullCtxPlanId = randomUUID();
    const legacyNullCtxDiagId = randomUUID();
    const legacyNullCtxResult = {
      diagnosticId: legacyNullCtxDiagId,
      durationMs: 15,
      profile: {
        schema_version: 4,
        rotation_profile: "abc_12_6_6",
        layout_label: "243",
        operbox_label: "空上下文旧档",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "strip-null-ctx-note" },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: {} },
          { name: "B2", rooms: {} },
          { name: "B3", rooms: {} },
        ],
      },
      rotation: {
        profile: "abc_12_6_6",
        shifts: [
          { index: 0, duration_hours: 12, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 2, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    await db.insert(schema.savedPlan).values({
      id: legacyNullCtxPlanId,
      userId: nullCtxUserId,
      diagnosticId: legacyNullCtxDiagId,
      title: "243 · 旧固定无上下文",
      publicResult: legacyNullCtxResult,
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
      savedPlanId: legacyNullCtxPlanId,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: nullCtxUserId,
      currentRevision: 2,
      state: stateNullCtx,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: legacyNullCtxPlanId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const listedNullCtx = await listSavedPlans(nullCtxUserId);
    assert.equal(listedNullCtx.plans.length, 1);
    assert.equal(listedNullCtx.plans[0]?.id, legacyNullCtxPlanId);
    assert.equal(listedNullCtx.plans[0]?.calculationContext, null);
    assert.equal(listedNullCtx.plans[0]?.boxMatchesWorkspace, true);
    assert.equal(listedNullCtx.plans[0]?.pinned, true);
    assert.doesNotMatch(JSON.stringify(listedNullCtx.plans[0]?.result), /backend_note|strip-null-ctx-note/);

    const unpinned = await updateSavedPlan(nullCtxUserId, legacyNullCtxPlanId, { pinned: false });
    assert.equal(unpinned.pinned, false);
    assert.equal(unpinned.calculationContext, null);
    assert.notEqual(unpinned.expiresAt, null);

    const repinned = await updateSavedPlan(nullCtxUserId, legacyNullCtxPlanId, { pinned: true });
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
    assert.equal(nullCtxWsRow?.currentSavedPlanId, legacyNullCtxPlanId);
    assert.equal(nullCtxWsRow?.state?.sourceName, "空上下文旧档");
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, nullCtxUserId));
  }
});

test("workspace PUT rejects explicit invalid shift durations without advancing revision and legacy auto_16_8 missing shift duration supports GET -> PUT -> restore", async () => {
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

  // 1. 合法 abc_12_6_6 结果绑定后，将首班 duration_hours 篡改为 0 / null / "12"，PUT 均被拒收且 revision 不变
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
    const validAbcResult = {
      diagnosticId: validDiagId,
      durationMs: 25,
      profile: {
        schema_version: 4,
        rotation_profile: "abc_12_6_6",
        layout_label: "243",
        operbox_label: "非法时长校验",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B3", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: {
        profile: "abc_12_6_6",
        shifts: [
          { index: 0, duration_hours: 12, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 2, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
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
      tampered.rotation.shifts[0].duration_hours = badDuration;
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

  // 2. 历史 auto_16_8（上下文与 auto_rotation.timing 为 [16, 8]，仅首班 rotation.shifts[0].duration_hours 缺失）：
  //    支持 GET -> list -> PUT -> restoreRevisionId -> GET 闭环，且篡改字段仍被 AIC-DATA-8003 拒收
  const autoMissingDurUserId = `ws-auto-missing-dur-${randomUUID()}`;
  await db.insert(schema.user).values({
    id: autoMissingDurUserId,
    name: "Auto Missing Duration",
    email: `${autoMissingDurUserId}@example.test`,
    emailVerified: true,
  });
  try {
    await acceptAccountDataConsent(autoMissingDurUserId, {
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
    });
    const operboxContentHmac = planOperboxContentHmac({ userId: autoMissingDurUserId, operbox, masterKey: activeKey });
    const snapshotId = randomUUID();
    await db.insert(schema.operboxSnapshot).values({
      id: snapshotId,
      userId: autoMissingDurUserId,
      sourceType: "maa",
      ...encryptOperboxSnapshot({ userId: autoMissingDurUserId, snapshotId, plaintext: JSON.stringify(operbox), activeVersion, masterKey: activeKey }),
      createdAt: now,
      expiresAt,
    });
    const autoState = {
      presetLabel: "243",
      layout,
      sourceName: "历史自动轮换缺时长",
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
    const legacyAutoMissingDurResult = {
      diagnosticId: autoDiagId,
      durationMs: 28,
      profile: {
        schema_version: 4,
        rotation_profile: "auto",
        layout_label: "243",
        operbox_label: "历史自动轮换缺时长",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "auto-missing-dur-secret" },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: {
        profile: "auto",
        rotation_mode: "auto_rotation",
        auto_rotation: {
          mode: "auto_rotation",
          timing: { shift_hours: [16, 8] },
          rooms: [],
        },
        shifts: [
          { index: 0, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    await db.insert(schema.savedPlan).values({
      id: autoSavedId,
      userId: autoMissingDurUserId,
      diagnosticId: autoDiagId,
      title: "243 · 历史自动轮换缺时长",
      publicResult: legacyAutoMissingDurResult,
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
      userId: autoMissingDurUserId,
      revision: 1,
      state: autoState,
      operboxSnapshotId: snapshotId,
      savedPlanId: autoSavedId,
      createdAt: now,
      expiresAt,
    });
    await db.insert(schema.userWorkspace).values({
      userId: autoMissingDurUserId,
      currentRevision: 2,
      state: autoState,
      operboxSnapshotId: snapshotId,
      currentSavedPlanId: autoSavedId,
      createdAt: now,
      updatedAt: now,
      syncedAt: now,
    });

    const ws = await getWorkspace(autoMissingDurUserId);
    assert.ok(ws.result);
    assert.equal(ws.result.rotation.profile, "auto");
    assert.equal(ws.result.rotation.rotation_mode, "auto_rotation");
    assert.deepEqual(ws.result.rotation.shifts.map((shift) => shift.duration_hours), [16, 8]);
    assert.doesNotMatch(JSON.stringify(ws.result), /backend_note|auto-missing-dur-secret/);

    const listed = await listSavedPlans(autoMissingDurUserId);
    assert.equal(listed.plans.length, 1);
    assert.deepEqual(listed.plans[0]?.result, ws.result);

    const putBack = await putWorkspace(autoMissingDurUserId, {
      baseRevision: 2,
      state: { ...autoState, sourceName: "自动轮换已回写" },
      operbox,
      result: ws.result,
    });
    assert.equal(putBack.revision, 3);
    assert.deepEqual(putBack.result, ws.result);

    const restored = await putWorkspace(autoMissingDurUserId, {
      baseRevision: 3,
      restoreRevisionId: autoRev1Id,
    });
    assert.equal(restored.revision, 4);
    assert.deepEqual(restored.result, ws.result);
    assert.equal(restored.state?.sourceName, "历史自动轮换缺时长");

    const afterRestore = await getWorkspace(autoMissingDurUserId);
    assert.equal(afterRestore.revision, 4);
    assert.deepEqual(afterRestore.result, ws.result);

    const [wsRow] = await db.select({ currentSavedPlanId: schema.userWorkspace.currentSavedPlanId })
      .from(schema.userWorkspace)
      .where(eq(schema.userWorkspace.userId, autoMissingDurUserId));
    assert.equal(wsRow?.currentSavedPlanId, autoSavedId);

    await assert.rejects(
      putWorkspace(autoMissingDurUserId, {
        baseRevision: 4,
        state: autoState,
        operbox,
        result: { ...ws.result, durationMs: 9999 },
      }),
      { code: "AIC-DATA-8003" },
    );
  } finally {
    await db.delete(schema.user).where(eq(schema.user.id, autoMissingDurUserId));
  }

  // 3. 历史旧附件自身无法通过严格投影（如仅 rotation.profile 为未知字符串而 profile.rotation_profile 合法为 abc_12_6_6）：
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
    const legacyUnknownRotationProfileResult = {
      diagnosticId: invalidProfileDiagId,
      durationMs: 25,
      profile: {
        schema_version: 4,
        rotation_profile: "abc_12_6_6",
        layout_label: "243",
        operbox_label: "未知存档profile",
        baseline_label: "产品推荐基准",
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
        domains: [],
        rotation: {},
        baseline_rotation: {},
        actions: [],
        flags: [],
        narration_hints: [],
      },
      maa: {
        title: "可露希尔基建终端 · 243",
        plans: [
          { name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
          { name: "B3", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: {
        profile: "unknown_profile",
        shifts: [
          { index: 0, duration_hours: 12, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 2, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    await db.insert(schema.savedPlan).values({
      id: invalidProfileSavedId,
      userId: invalidStoredProfileUserId,
      diagnosticId: invalidProfileDiagId,
      title: "243 · 未知存档profile",
      publicResult: legacyUnknownRotationProfileResult,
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

    const validNormalizedCopy = normalizePersistedPlanData(legacyUnknownRotationProfileResult, "abc_12_6_6");
    assert.ok(validNormalizedCopy);
    assert.equal(validNormalizedCopy.rotation.profile, "abc_12_6_6");

    await assert.rejects(
      putWorkspace(invalidStoredProfileUserId, {
        baseRevision: 1,
        state: { ...state, sourceName: "尝试用归一化副本覆盖" },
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
