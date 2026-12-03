import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { URL } from "node:url";
import process from "node:process";
import test from "node:test";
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
const serverOnlyHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === "server-only" || specifier === "@tanstack/react-start/server-only"
      ? { shortCircuit: true, url: "data:text/javascript,export{}" }
      : nextResolve(specifier, context);
  },
});
const { getDatabase, getDatabasePool } = await import("./db/index.ts");
const schema = await import("./db/schema.ts");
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
      maaJson: { title: "ignored", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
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
      maaJson: { title: "ignored", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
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
      maaJson: { title: "ignored", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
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
      maaJson: { title: "ignored", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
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
  const userId = "local-test-user";
  const prevDeployEnv = process.env.APP_DEPLOYMENT_ENV;
  const prevNodeEnv = process.env.NODE_ENV;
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

  await db.delete(schema.user).where(eq(schema.user.id, userId));
  await db.insert(schema.user).values({ id: userId, name: "本地测试账号", email: `${userId}@example.test`, emailVerified: true });
  try {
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

    process.env.APP_DEPLOYMENT_ENV = "local";
    process.env.NODE_ENV = "test";
    const getRes = await workspaceRoute.GET(new globalThis.Request("http://127.0.0.1:5174/api/workspace", {
      method: "GET",
      headers: {
        host: "127.0.0.1:5174",
        cookie: "aic_local_test_account=enabled",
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
    if (prevDeployEnv === undefined) delete process.env.APP_DEPLOYMENT_ENV;
    else process.env.APP_DEPLOYMENT_ENV = prevDeployEnv;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await db.delete(schema.user).where(eq(schema.user.id, userId));
  }
});
