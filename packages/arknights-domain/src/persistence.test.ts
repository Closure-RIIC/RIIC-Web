import assert from "node:assert/strict";
import test from "node:test";

import type { PublicPlanData, RotationProfile } from "./types.ts";
import { DEFAULT_ROTATION_PROFILE, rotationDurations } from "./rotation-settings.ts";
import {
  applyLocalLayoutPatch,
  clearLocalProductData,
  loadPersistedSession,
  normalizePersistedPlanData,
  persistSession,
  SESSION_KEY_V2,
  SESSION_KEY_V3,
  SESSION_KEY_V4,
  SESSION_KEY_V5,
  SESSION_TTL_MS,
} from "./persistence.ts";
import { TELEMETRY_SESSION_STORAGE_KEY } from "./telemetry-contract.ts";

class MemoryStorage {
  values = new Map<string, string>();
  failWrites = false;

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const layout = {
  template: "243",
  drone_cap: 235,
  scenario: {},
  rooms: [{ id: "control", kind: "control_center" as const, level: 5 }],
};
const operbox = [{ id: "char_1", name: "测试干员", elite: 2, level: 90, own: true, potential: 1, rarity: 6 }];
const result = {
  profile: {
    schema_version: 4,
    rotation_profile: DEFAULT_ROTATION_PROFILE,
    layout_label: "243",
    operbox_label: "示例",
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
    title: "排班",
    plans: [{ name: "班次 1", rooms: { control: [{ operators: ["阿米娅"] }] } }],
  },
  rotation: { profile: DEFAULT_ROTATION_PROFILE, shifts: [], daily: { trade: null, manufacture: null, power: null } },
  trainingAdvice: {
    schema_version: 2 as const,
    context: {},
    newbie_section_status: "complete" as const,
    incomplete_newbie: [],
    combinations: [],
    recommendations: [],
  },
  trainingRoom: {
    schema_version: 1 as const,
    shifts: [{ trainee: null, trainer: null }],
  },
  durationMs: 10,
  diagnosticId: "diag",
  debug: { command: "must be removed", stdout: "secret" },
};

function resultWithShifts(count: number, rotationProfile: RotationProfile = DEFAULT_ROTATION_PROFILE): PublicPlanData {
  const presetDurations = rotationDurations(rotationProfile);
  const durations = presetDurations.length === count
    ? presetDurations
    : count === 4
      ? [8, 8, 4, 4]
      : Array.from({ length: count }, () => 12);
  return {
    ...result,
    profile: {
      ...result.profile,
      rotation_profile: rotationProfile,
    },
    maa: {
      title: "排班",
      plans: Array.from({ length: count }, (_, index) => ({
        name: `班次 ${index + 1}`,
        rooms: {},
      })),
    },
    trainingRoom: {
      schema_version: 1,
      shifts: Array.from({ length: count }, () => ({ trainee: null, trainer: null })),
    },
    rotation: {
      profile: rotationProfile,
      shifts: Array.from({ length: count }, (_, index) => ({
        index,
        duration_hours: durations[index],
        active_teams: ["alpha"],
        resting_team: "beta",
        scores: {
          trade_score: 0,
          manu_prod_sum: 0,
          power_charge_sum: 0,
          room_lines: [],
        },
        weighted_trade: 0,
        weighted_manu: 0,
        weighted_power: 0,
      })),
      daily: { trade: 1, manufacture: 2, power: 3 },
    },
  };
}

test("v5 persistence stores source, expiry metadata, and strips debug fields", () => {
  const storage = new MemoryStorage();
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    localLayoutBackup: layout,
    rotationProfile: DEFAULT_ROTATION_PROFILE,
    result,
    activeShift: 1,
  }, now);
  assert.equal(Date.parse(saved.expiresAt) - now, SESSION_TTL_MS);
  assert.equal(saved.rotationProfile, DEFAULT_ROTATION_PROFILE);
  assert.equal(saved.result?.debug, undefined);
  assert.deepEqual(saved.result?.trainingAdvice, result.trainingAdvice);
  assert.deepEqual(saved.result?.trainingRoom, result.trainingRoom);
  assert.equal(saved.layoutSource, "local");
  assert.deepEqual(saved.localLayoutBackup, layout);
  assert.deepEqual(loadPersistedSession(storage, now)?.localLayoutBackup, layout);
  assert.equal((JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}").result as Record<string, unknown>).debug, undefined);
});

test("local edits preserve a clean baseline beneath a Skland-derived layout", () => {
  const manualLayout = {
    ...layout,
    rooms: [
      ...layout.rooms,
      { id: "factory_1", kind: "factory" as const, level: 2 },
    ],
  };
  const sklandLayout = {
    ...manualLayout,
    rooms: manualLayout.rooms.map((room) => room.id === "factory_1" ? { ...room, level: 3 } : room),
  };
  const edited = applyLocalLayoutPatch({
    layout: sklandLayout,
    layoutSource: "skland",
    localLayoutBackup: manualLayout,
  }, (current) => ({
    ...current,
    rooms: current.rooms.map((room) => room.id === "control" ? { ...room, level: 4 } : room),
  }), layout);

  assert.equal(edited.layoutSource, "skland");
  assert.equal(edited.layout.rooms.find((room) => room.id === "factory_1")?.level, 3);
  assert.equal(edited.localLayoutBackup?.rooms.find((room) => room.id === "factory_1")?.level, 2);
  assert.equal(edited.localLayoutBackup?.rooms.find((room) => room.id === "control")?.level, 4);
});

test("v2 through v4 migrate once to the v5 allowlist", () => {
  for (const legacyKey of [SESSION_KEY_V2, SESSION_KEY_V3, SESSION_KEY_V4]) {
    const storage = new MemoryStorage();
    storage.setItem(legacyKey, JSON.stringify({
      preset: { label: "243" },
      layout,
      operbox,
      fileName: "C:\\private\\box.json",
      boxSource: "maa",
      result: {
        success: true,
        profileJson: result.profile,
        maaJson: result.maa,
        rotationJson: result.rotation,
        runId: "legacy-diag",
        command: "secret",
      },
      activeShift: 2,
    }));
    const migrated = loadPersistedSession(storage, Date.parse("2026-07-28T00:00:00.000Z"));
    assert.equal(migrated?.version, 5);
    assert.equal(migrated?.rotationProfile, DEFAULT_ROTATION_PROFILE);
    assert.equal(migrated?.result?.diagnosticId, "legacy-diag");
    assert.equal(migrated?.result?.debug, undefined);
    assert.equal(storage.getItem(legacyKey), null);
    assert.ok(storage.getItem(SESSION_KEY_V5));
  }
});

test("legacy Skland sessions discard UID-bearing source and plan labels during migration", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  for (const sessionKey of [SESSION_KEY_V4, SESSION_KEY_V3]) {
    const storage = new MemoryStorage();
    storage.setItem(sessionKey, JSON.stringify({
      version: sessionKey === SESSION_KEY_V4 ? 4 : 3,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "skland:123456789:1785196800",
      boxSource: "skland",
      layoutDirty: false,
      result: {
        ...result,
        profile: {
          ...result.profile,
          operbox_label: "skland:123456789:1785196800",
        },
      },
      activeShift: 0,
    }));

    const migrated = loadPersistedSession(storage, now);
    assert.equal(migrated?.sourceName, "森空岛同步");
    assert.equal(migrated?.result, null);
    assert.equal(JSON.stringify([...storage.values.values()]).includes("123456789"), false);
  }
});

test("new Skland persistence always uses a non-identifying source label", () => {
  const storage = new MemoryStorage();
  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "skland:123456789:1785196800",
    boxSource: "skland",
    layoutDirty: false,
    layoutSource: "skland",
    rotationProfile: DEFAULT_ROTATION_PROFILE,
    result: {
      ...result,
      profile: {
        ...result.profile,
        operbox_label: "skland:123456789:1785196800",
      },
    },
    activeShift: 0,
  });

  assert.equal(saved.sourceName, "森空岛同步");
  assert.equal(saved.result, null);
  assert.equal(JSON.stringify([...storage.values.values()]).includes("123456789"), false);
});

test("expired and corrupted current sessions are removed", () => {
  const storage = new MemoryStorage();
  storage.setItem(SESSION_KEY_V5, "{bad");
  assert.equal(loadPersistedSession(storage), null);
  assert.equal(storage.getItem(SESSION_KEY_V5), null);

  storage.setItem(SESSION_KEY_V5, JSON.stringify({
    version: 5,
    savedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-02T00:00:00.000Z",
    presetLabel: "243",
    layout,
    operbox,
    boxSource: "sample",
    layoutSource: "local",
  }));
  assert.equal(loadPersistedSession(storage, Date.parse("2026-07-28T00:00:00.000Z")), null);
  assert.equal(storage.getItem(SESSION_KEY_V5), null);
});

test("quota failures surface without corrupting the previous session", () => {
  const storage = new MemoryStorage();
  storage.setItem(SESSION_KEY_V5, "previous session");
  storage.failWrites = true;
  assert.throws(() => persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: DEFAULT_ROTATION_PROFILE,
    result: null,
    activeShift: 0,
  }));
  assert.equal(storage.getItem(SESSION_KEY_V5), "previous session");
});

test("failed migration preserves each legacy session for a later retry", () => {
  for (const legacyKey of [SESSION_KEY_V2, SESSION_KEY_V3, SESSION_KEY_V4]) {
    const storage = new MemoryStorage();
    const original = JSON.stringify({ layout, operbox, boxSource: "maa", result: null });
    storage.setItem(legacyKey, original);
    storage.failWrites = true;
    assert.deepEqual(loadPersistedSession(storage)?.operbox, operbox);
    assert.equal(storage.getItem(legacyKey), original);
    assert.equal(storage.getItem(SESSION_KEY_V5), null);
    storage.failWrites = false;
    assert.deepEqual(loadPersistedSession(storage)?.operbox, operbox);
    assert.equal(storage.getItem(legacyKey), null);
    assert.ok(storage.getItem(SESSION_KEY_V5));
  }
});

test("internal fields nested in persisted result data are stripped", () => {
  const storage = new MemoryStorage();
  const unsafeResult = structuredClone(result) as PublicPlanData & {
    profile: PublicPlanData["profile"] & { cliPath?: string };
    trainingAdvice: NonNullable<PublicPlanData["trainingAdvice"]> & { command?: string };
  };
  unsafeResult.profile.cliPath = "C:\\secret\\infra-cli.exe";
  unsafeResult.trainingAdvice.command = "secret";

  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: DEFAULT_ROTATION_PROFILE,
    result: unsafeResult,
    activeShift: 0,
  });

  assert.equal("cliPath" in saved.result!.profile, false);
  assert.equal("command" in saved.result!.trainingAdvice!, false);
});

test("persistence preserves MAA protocol candidates only inside rooms", () => {
  const storage = new MemoryStorage();
  const protocolResult = structuredClone(result) as PublicPlanData & {
    maa: PublicPlanData["maa"] & { candidates?: string[] };
  };
  protocolResult.maa.candidates = ["private runtime candidate"];
  protocolResult.maa.plans = [{
    name: "早班",
    description_post: "换班后说明",
    period: [["08:00", "20:00"]],
    duration: 720,
    groups: [{ name: "贸易组", operators: ["龙舌兰"] }],
    drones: { enable: true, room: "trading", index: 1, rule: "all", order: "post" },
    rooms: {
      trading: [{
        operators: ["龙舌兰"],
        candidates: ["但书", "巫恋"],
        use_operator_groups: true,
      }],
      training: [{ operators: ["不应导出的训练室干员"] }],
    },
  } as PublicPlanData["maa"]["plans"][number]];
  protocolResult.trainingRoom = {
    schema_version: 1,
    shifts: [{ trainee: "能天使", trainer: "德克萨斯" }],
  };

  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: DEFAULT_ROTATION_PROFILE,
    result: protocolResult,
    activeShift: 0,
  });
  const restored = loadPersistedSession(storage);

  assert.equal("candidates" in saved.result!.maa, false);
  assert.deepEqual(restored?.result?.maa.plans[0].rooms.trading?.[0].candidates, ["但书", "巫恋"]);
  assert.equal(restored?.result?.maa.plans[0].description_post, "换班后说明");
  assert.equal(restored?.result?.maa.plans[0].drones?.rule, "all");
  assert.equal("training" in saved.result!.maa.plans[0]!.rooms, false);
  assert.deepEqual(restored?.result?.trainingRoom, protocolResult.trainingRoom);
});

test("v5 persistence restores the fourth shift when the result has four plans", () => {
  const storage = new MemoryStorage();
  persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "fiammetta_8_8_4_4",
    result: resultWithShifts(4, "fiammetta_8_8_4_4"),
    activeShift: 3,
  });

  assert.equal(loadPersistedSession(storage)?.activeShift, 3);
});

test("v5 persistence clamps a stale shift index to the available result", () => {
  const storage = new MemoryStorage();
  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "main_backup_12_12",
    result: resultWithShifts(2, "main_backup_12_12"),
    activeShift: 3,
  });

  assert.equal(saved.activeShift, 1);
  assert.equal(loadPersistedSession(storage)?.activeShift, 1);
});

test("old v4 results migrate a missing rotation profile from the saved setting", () => {
  const storage = new MemoryStorage();
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const legacyResult = JSON.parse(JSON.stringify(resultWithShifts(4))) as Record<string, Record<string, unknown>>;
  delete legacyResult.profile.rotation_profile;
  delete legacyResult.rotation.profile;
  const legacyDaily = legacyResult.rotation.daily as Record<string, unknown>;
  legacyDaily.manu = legacyDaily.manufacture;
  delete legacyDaily.manufacture;
  storage.setItem(SESSION_KEY_V4, JSON.stringify({
    version: 4,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    rotationProfile: "fiammetta_8_8_4_4",
    result: legacyResult,
    activeShift: 3,
  }));

  const migrated = loadPersistedSession(storage, now);
  assert.equal(migrated?.result?.rotation.profile, "fiammetta_8_8_4_4");
  assert.equal(migrated?.result?.rotation.daily.manufacture, 2);
  assert.equal("manu" in (migrated?.result?.rotation.daily ?? {}), false);
  assert.equal(migrated?.activeShift, 3);
});

test("clear removes all session generations and product preferences", () => {
  const storage = new MemoryStorage();
  [SESSION_KEY_V2, SESSION_KEY_V3, SESSION_KEY_V4, SESSION_KEY_V5, TELEMETRY_SESSION_STORAGE_KEY, "onboarding"].forEach((key) => storage.setItem(key, "1"));
  clearLocalProductData(storage, ["onboarding"]);
  assert.equal(storage.values.size, 0);
});

test("unknown rotation keys never silently fall back to abc_12_6_6 while custom_zb_* and auto_* are preserved", () => {
  const basePayload = resultWithShifts(2);
  delete (basePayload.profile as Record<string, unknown>).rotation_profile;
  delete (basePayload.rotation as Record<string, unknown>).profile;

  const customResult = normalizePersistedPlanData(structuredClone(basePayload), "custom_zb_16_8");
  assert.equal(customResult?.rotation.profile, "generic_main_backup");
  assert.notEqual(customResult?.rotation.profile, "abc_12_6_6");

  const autoPayload = structuredClone(basePayload) as unknown as Record<string, unknown>;
  (autoPayload.rotation as Record<string, unknown>).rotation_mode = "auto_rotation";
  (autoPayload.rotation as Record<string, unknown>).auto_rotation = {
    mode: "auto_rotation",
    timing: { shift_hours: [16, 8] },
    rooms: [],
  };
  ((autoPayload.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 16;
  ((autoPayload.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 8;
  const autoResult = normalizePersistedPlanData(autoPayload, "auto_16_8");
  assert.equal(autoResult?.rotation.profile, "auto");
  assert.notEqual(autoResult?.rotation.profile, "abc_12_6_6");
  assert.deepEqual(autoResult?.rotation.auto_rotation?.timing.shift_hours, [16, 8]);

  // Missing or null auto_rotation under auto / auto_* key MUST be rejected.
  assert.equal(normalizePersistedPlanData(structuredClone(basePayload), "auto_16_8"), null);
  assert.equal(normalizePersistedPlanData(structuredClone(basePayload), "auto"), null);

  const invalidResult = normalizePersistedPlanData(structuredClone(basePayload), "not_a_real_profile");
  assert.equal(invalidResult, null);

  for (const badAuto of [
    null,
    { mode: "timed", timing: { shift_hours: [24, 24] }, complete: true, rooms: [] },
    { mode: "auto_rotation", timing: {}, complete: true, rooms: [] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: "false", rooms: [] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: [{ room_id: "trade_1", facility: ["factory"] }] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: [{ room_id: "trade_1", facility: "bad_facility" }] },
  ]) {
    const corruptAutoPayload = structuredClone(basePayload) as unknown as Record<string, unknown>;
    (corruptAutoPayload.rotation as Record<string, unknown>).rotation_mode = "auto_rotation";
    (corruptAutoPayload.rotation as Record<string, unknown>).auto_rotation = badAuto;
    assert.equal(normalizePersistedPlanData(corruptAutoPayload, "auto"), null);
  }

  for (const badMaaPlans of [
    [],
    [{ name: "B1" }],
    [{ name: "B1", rooms: { control: [{ operators: "阿米娅" }] } }],
    [{ name: "B1", rooms: { recycle: [{ operators: "阿米娅" }] } }],
    [{ name: "B1", rooms: { training: [{ operatorsA: "阿米娅" }] } }],
  ]) {
    const malformedMaaPayload = structuredClone(basePayload) as unknown as Record<string, unknown>;
    (malformedMaaPayload.maa as Record<string, unknown>).plans = badMaaPlans;
    assert.equal(normalizePersistedPlanData(malformedMaaPayload, "abc_12_6_6"), null);
  }
});

test("session persistence and restoration preserve rotationSelection (auto_16_8) and reject legacy auto aliases missing auto_rotation", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const auto168Result = structuredClone(resultWithShifts(2)) as unknown as Record<string, unknown>;
  (auto168Result.profile as Record<string, unknown>).rotation_profile = "auto";
  auto168Result.rotation = {
    profile: "auto",
    rotation_mode: "auto_rotation",
    auto_rotation: {
      mode: "auto_rotation",
      timing: { shift_hours: [16, 8] },
      rooms: [],
    },
    shifts: [
      { ...((auto168Result.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0], duration_hours: 16 },
      { ...((auto168Result.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1], duration_hours: 8 },
    ],
    daily: { trade: 1, manufacture: 2, power: 3 },
  };

  // 1. 完整会话保留 rotationSelection="auto_16_8"，即使 rotationProfile 为 abc_12_6_6 也不丢失 auto_16_8
  const storage = new MemoryStorage();
  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "abc_12_6_6",
    rotationSelection: "auto_16_8",
    result: auto168Result as unknown as PublicPlanData,
    activeShift: 0,
  }, now);
  assert.equal(saved.rotationSelection, "auto_16_8");
  assert.equal(saved.result?.rotation.profile, "auto");
  assert.deepEqual(saved.result?.rotation.auto_rotation?.timing.shift_hours, [16, 8]);
  const restored = loadPersistedSession(storage, now);
  assert.equal(restored?.rotationSelection, "auto_16_8");
  assert.equal(restored?.result?.rotation.profile, "auto");
  assert.deepEqual(restored?.result?.rotation.auto_rotation?.timing.shift_hours, [16, 8]);

  // 2. rotationSelection="auto_16_8" 时，缺少 auto_rotation 的结果（哪怕 rotationProfile="abc_12_6_6"）必须被拒收并丢弃 result
  const missingAutoStorage = new MemoryStorage();
  const badTimedInAutoSession = resultWithShifts(2, "main_backup_24_24");
  missingAutoStorage.setItem(SESSION_KEY_V5, JSON.stringify({
    version: 5,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "abc_12_6_6",
    rotationSelection: "auto_16_8",
    result: badTimedInAutoSession,
    activeShift: 0,
  }));
  const restoredBadAuto = loadPersistedSession(missingAutoStorage, now);
  assert.equal(restoredBadAuto?.rotationSelection, "auto_16_8");
  assert.equal(restoredBadAuto?.result, null);

  // 2b. rotationSelection="auto_16_8" 时，内部一致但时长为 [24, 24] 的 auto 结果必须因不匹配选择而被丢弃
  const mismatchAutoStorage = new MemoryStorage();
  const auto2424Result = structuredClone(auto168Result);
  ((auto2424Result.rotation as Record<string, unknown>).auto_rotation as Record<string, unknown>).timing = {
    shift_hours: [24, 24],
  };
  ((auto2424Result.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 24;
  ((auto2424Result.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 24;
  mismatchAutoStorage.setItem(SESSION_KEY_V5, JSON.stringify({
    version: 5,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "abc_12_6_6",
    rotationSelection: "auto_16_8",
    result: auto2424Result,
    activeShift: 0,
  }));
  const restoredMismatchAuto = loadPersistedSession(mismatchAutoStorage, now);
  assert.equal(restoredMismatchAuto?.rotationSelection, "auto_16_8");
  assert.equal(restoredMismatchAuto?.result, null);

  // 2c. 无请求键时，auto 模式携带合法 auto_rotation 但 shifts: [] 仍因内部不一致被拒收
  const emptyAutoShifts = structuredClone(auto168Result);
  (emptyAutoShifts.rotation as Record<string, unknown>).shifts = [];
  assert.equal(normalizePersistedPlanData(emptyAutoShifts, "abc_12_6_6"), null);

  // 3. 历史别名 rotation.rotation="auto" / profile.rotation_profile="auto" 缺 auto_rotation 时被拒收，有合法 auto_rotation 时幂等归一化
  for (const aliasKind of ["rotation_alias", "profile_alias"] as const) {
    const legacyBad = structuredClone(resultWithShifts(2)) as unknown as Record<string, unknown>;
    delete (legacyBad.rotation as Record<string, unknown>).profile;
    delete (legacyBad.profile as Record<string, unknown>).rotation_profile;
    if (aliasKind === "rotation_alias") {
      (legacyBad.rotation as Record<string, unknown>).rotation = "auto";
    } else {
      (legacyBad.profile as Record<string, unknown>).rotation_profile = "auto";
    }
    assert.equal(normalizePersistedPlanData(legacyBad, "abc_12_6_6"), null);

    const legacyGood = structuredClone(legacyBad);
    (legacyGood.rotation as Record<string, unknown>).auto_rotation = {
      mode: "auto_rotation",
      timing: { shift_hours: [16, 8] },
      rooms: [],
    };
    ((legacyGood.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 16;
    ((legacyGood.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 8;
    const normalizedOnce = normalizePersistedPlanData(legacyGood, "abc_12_6_6");
    assert.equal(normalizedOnce?.rotation.profile, "auto");
    assert.equal(normalizedOnce?.rotation.rotation_mode, "auto_rotation");
    assert.deepEqual(normalizePersistedPlanData(normalizedOnce, "abc_12_6_6"), normalizedOnce);
  }
});

test("legacy V4 sessions without rotationSelection migrate idempotently across two loadPersistedSession calls", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");

  // 1. V4 缺 rotationSelection，rotationProfile="auto" 或 "abc_12_6_6"，结果是合法 [16, 8] auto_rotation：
  //    首轮保留结果与诊断 ID 并重建 rotationSelection="auto_16_8"，二次读取 100% 幂等不清空 result。
  for (const legacyRotationProfile of ["auto", "abc_12_6_6"] as const) {
    const storage = new MemoryStorage();
    const auto168 = structuredClone(resultWithShifts(2)) as unknown as Record<string, unknown>;
    (auto168.profile as Record<string, unknown>).rotation_profile = "auto";
    auto168.diagnosticId = `legacy-auto-16-8-${legacyRotationProfile}`;
    auto168.rotation = {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: {
        mode: "auto_rotation",
        timing: { shift_hours: [16, 8] },
        rooms: [],
      },
      shifts: [
        { ...((auto168.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0], duration_hours: 16 },
        { ...((auto168.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1], duration_hours: 8 },
      ],
      daily: { trade: 1, manufacture: 2, power: 3 },
    };

    storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: legacyRotationProfile,
      result: auto168,
      activeShift: 1,
    }));

    const first = loadPersistedSession(storage, now);
    assert.ok(first?.result);
    assert.equal(first.rotationProfile, legacyRotationProfile);
    assert.equal(first.rotationSelection, "auto_16_8");
    assert.equal(first.result.diagnosticId, `legacy-auto-16-8-${legacyRotationProfile}`);
    assert.deepEqual(first.result.rotation.auto_rotation?.timing.shift_hours, [16, 8]);
    assert.deepEqual(first.result.rotation.shifts.map((shift) => shift.duration_hours), [16, 8]);
    assert.equal(storage.getItem(SESSION_KEY_V4), null);
    assert.ok(storage.getItem(SESSION_KEY_V5));

    const second = loadPersistedSession(storage, now);
    assert.deepEqual(second, first);
  }

  // 2. V4 缺 rotationSelection，rotationProfile="abc_12_6_6"，结果是合法 custom_zb_16_8：重建 custom_zb_16_8 且二次读取幂等
  {
    const storage = new MemoryStorage();
    const custom168 = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    custom168.diagnosticId = "legacy-custom-16-8";
    ((custom168.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 16;
    ((custom168.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 8;
    storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: custom168,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.equal(first?.rotationSelection, "custom_zb_16_8");
    assert.equal(first?.result?.diagnosticId, "legacy-custom-16-8");
    assert.deepEqual(loadPersistedSession(storage, now), first);
  }

  // 3. V4 缺 rotationSelection 且历史 abc_12_6_6 结果时长精确为 [12, 6, 6] 仅缺第 3 份 MAA：
  //    独立证明缺 MAA 分支时首轮兼容保留结果且不伪造强制 selection，二次读取幂等
  {
    const storage = new MemoryStorage();
    const partialLegacy = resultWithShifts(3, "abc_12_6_6");
    partialLegacy.diagnosticId = "legacy-partial-abc-2maa";
    partialLegacy.maa.plans = partialLegacy.maa.plans.slice(0, 2);
    assert.deepEqual(partialLegacy.rotation.shifts.map((shift) => shift.duration_hours), [12, 6, 6]);
    assert.equal(partialLegacy.maa.plans.length, 2);
    storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: partialLegacy,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.equal(first?.rotationSelection, undefined);
    assert.equal(first?.result?.diagnosticId, "legacy-partial-abc-2maa");
    assert.deepEqual(loadPersistedSession(storage, now), first);
  }

  // 3b. 无显式 rotationSelection 的旧 generic_main_backup / generic_abc 会话缺班次时长时，
  //     仅做兼容展示补值而不反推生成 custom_zb_* / custom_abc_* 持久化为显式选择
  for (const scenario of [
    {
      name: "both-missing",
      profile: "generic_main_backup" as const,
      shifts: [{ index: 0 }, { index: 1 }],
      expectedDisplayDurations: [12, 6],
    },
    {
      name: "second-missing-18",
      profile: "generic_main_backup" as const,
      shifts: [{ index: 0, duration_hours: 18 }, { index: 1 }],
      expectedDisplayDurations: [18, 6],
    },
    {
      name: "abc-middle-missing",
      profile: "generic_abc" as const,
      shifts: [{ index: 0, duration_hours: 10 }, { index: 1 }, { index: 2, duration_hours: 6 }],
      expectedDisplayDurations: [10, 6, 6],
    },
  ]) {
    const storage = new MemoryStorage();
    const baseGeneric = structuredClone(resultWithShifts(scenario.shifts.length, scenario.profile)) as unknown as Record<string, unknown>;
    baseGeneric.diagnosticId = `legacy-${scenario.name}`;
    const baseShifts = (baseGeneric.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    (baseGeneric.rotation as Record<string, unknown>).shifts = scenario.shifts.map((patch, index) => {
      const next = { ...baseShifts[index]!, ...patch };
      if (!("duration_hours" in patch)) delete next.duration_hours;
      return next;
    });
    storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: baseGeneric,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.ok(first?.result);
    assert.equal(first.rotationSelection, undefined);
    assert.equal(first.inferredShiftDurations, true);
    assert.equal("inferredShiftDurations" in first.result, false);
    assert.equal(first.result.diagnosticId, `legacy-${scenario.name}`);
    assert.deepEqual(first.result.rotation.shifts.map((shift) => shift.duration_hours), scenario.expectedDisplayDurations);
    const second = loadPersistedSession(storage, now);
    assert.equal(second?.rotationSelection, undefined);
    assert.equal(second?.inferredShiftDurations, true);
    assert.deepEqual(second, first);

    if (scenario.name === "second-missing-18") {
      // 仅传 loaded.result 引用重存（不传 inferredShiftDurations 与 shiftDurationProvenance），
      // 必须继续保留 inferredShiftDurations: true，不得误写 false 或升格为 custom_zb_18_6
      const resavedByRef = persistSession(storage, {
        presetLabel: "243",
        layout,
        operbox,
        sourceName: "示例",
        boxSource: "sample",
        layoutDirty: false,
        layoutSource: "local",
        rotationProfile: "abc_12_6_6",
        customRotation: { topology: "main_backup", hours: [12, 12] },
        fiammettaEnabled: false,
        result: first.result,
        activeShift: 1,
      }, now);
      assert.equal(resavedByRef.rotationSelection, undefined);
      assert.equal(resavedByRef.inferredShiftDurations, true);
      assert.equal(resavedByRef.shiftDurationProvenance, "inferred");
      assert.equal("inferredShiftDurations" in resavedByRef.result!, false);
      assert.equal("shiftDurationProvenance" in resavedByRef.result!, false);
      assert.equal(Object.getOwnPropertySymbols(resavedByRef.result!).length, 0);

      persistSession(storage, {
        presetLabel: "243",
        layout,
        operbox,
        sourceName: "示例",
        boxSource: "sample",
        layoutDirty: false,
        layoutSource: "local",
        rotationProfile: "abc_12_6_6",
        customRotation: { topology: "main_backup", hours: [12, 12] },
        fiammettaEnabled: false,
        result: resavedByRef.result,
        activeShift: 1,
      }, now);

      const storedAfterRef = JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
      assert.equal(storedAfterRef.inferredShiftDurations, true);
      assert.equal("rotationSelection" in storedAfterRef, false);
      assert.equal("shiftDurationProvenance" in storedAfterRef, false);
      assert.equal("inferredShiftDurations" in (storedAfterRef.result as Record<string, unknown>), false);
      assert.equal("shiftDurationProvenance" in (storedAfterRef.result as Record<string, unknown>), false);

      const reloadedAfterRef1 = loadPersistedSession(storage, now);
      const reloadedAfterRef2 = loadPersistedSession(storage, now);
      assert.equal(reloadedAfterRef1?.activeShift, 1);
      assert.equal(reloadedAfterRef1?.rotationSelection, undefined);
      assert.equal(reloadedAfterRef1?.inferredShiftDurations, true);
      assert.equal(reloadedAfterRef1?.shiftDurationProvenance, "inferred");
      assert.equal(reloadedAfterRef1?.result?.diagnosticId, "legacy-second-missing-18");
      assert.deepEqual(reloadedAfterRef1?.result?.rotation.shifts.map((shift) => shift.duration_hours), [18, 6]);
      assert.deepEqual(reloadedAfterRef2, reloadedAfterRef1);
    }
  }

  // 3b-v5. 原生 V5（无 rotationSelection、generic_main_backup、完整原始 [16, 8] + 2 份 MAA）加载后仍应重建 custom_zb_16_8；
  //        但存在显式 rotationSelection 时仍保持严格校验（不匹配时长或缺失时长仍清空 result）
  {
    const storage = new MemoryStorage();
    const nativeV5Result = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    nativeV5Result.diagnosticId = "native-v5-16-8";
    ((nativeV5Result.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 16;
    ((nativeV5Result.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 8;
    storage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      result: nativeV5Result,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.equal(first?.rotationSelection, "custom_zb_16_8");
    assert.equal(first?.inferredShiftDurations, undefined);
    assert.equal(first?.result?.diagnosticId, "native-v5-16-8");
    assert.deepEqual(first?.result?.rotation.shifts.map((shift) => shift.duration_hours), [16, 8]);
    assert.deepEqual(loadPersistedSession(storage, now), first);

    const strictMismatchStorage = new MemoryStorage();
    strictMismatchStorage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      rotationSelection: "custom_zb_18_6",
      result: nativeV5Result,
      activeShift: 0,
    }));
    const strictRestored = loadPersistedSession(strictMismatchStorage, now);
    assert.equal(strictRestored?.rotationSelection, "custom_zb_18_6");
    assert.equal(strictRestored?.result, null);
  }

  // 3b-v5-roundtrip. 新版 persistSession -> loadPersistedSession 直接往返：
  //                  无 rotationSelection 写入完整 [12, 12] / [18, 6] / [10, 6, 6] 时，
  //                  写入端显式落盘 inferredShiftDurations: false（不进 PublicPlanData），
  //                  读回后即使与旧补值形状重叠也能恢复对应选择键且连读两次幂等；
  //                  若明确标记 inferredShiftDurations: true 或原始时长缺失，则写入 true 并禁止升格
  for (const roundtripCase of [
    {
      name: "12-12-default-custom",
      profile: "generic_main_backup" as const,
      durations: [12, 12],
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
      expectedSelection: "custom_zb_12_12",
    },
    {
      name: "18-6-default-custom",
      profile: "generic_main_backup" as const,
      durations: [18, 6],
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
      expectedSelection: "custom_zb_18_6",
    },
    {
      name: "18-6-matching-custom",
      profile: "generic_main_backup" as const,
      durations: [18, 6],
      customRotation: { topology: "main_backup" as const, hours: [18, 6] },
      expectedSelection: "custom_zb_18_6",
    },
    {
      name: "abc-10-6-6",
      profile: "generic_abc" as const,
      durations: [10, 6, 6],
      customRotation: { topology: "abc" as const, hours: [10, 6, 6] },
      expectedSelection: "custom_abc_10_6_6",
    },
  ]) {
    const storage = new MemoryStorage();
    const completeResult = structuredClone(resultWithShifts(roundtripCase.durations.length, roundtripCase.profile));
    completeResult.diagnosticId = `roundtrip-${roundtripCase.name}`;
    roundtripCase.durations.forEach((hour, index) => {
      completeResult.rotation.shifts[index]!.duration_hours = hour;
    });

    const saved = persistSession(storage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      customRotation: roundtripCase.customRotation,
      fiammettaEnabled: false,
      result: completeResult,
      activeShift: 0,
    }, now);
    assert.equal(saved.rotationSelection, undefined);
    assert.equal(saved.inferredShiftDurations, false);
    assert.equal("inferredShiftDurations" in saved.result!, false);

    const first = loadPersistedSession(storage, now);
    assert.ok(first?.result);
    assert.equal(first.rotationSelection, roundtripCase.expectedSelection);
    assert.equal(first.inferredShiftDurations, undefined);
    assert.equal("inferredShiftDurations" in first.result, false);
    assert.equal(first.result.diagnosticId, `roundtrip-${roundtripCase.name}`);
    assert.deepEqual(first.result.rotation.shifts.map((shift) => shift.duration_hours), roundtripCase.durations);

    const second = loadPersistedSession(storage, now);
    assert.deepEqual(second, first);
  }

  {
    const knownInferredStorage = new MemoryStorage();
    const complete18_6 = structuredClone(resultWithShifts(2, "generic_main_backup"));
    complete18_6.diagnosticId = "roundtrip-known-inferred-18-6";
    complete18_6.rotation.shifts[0]!.duration_hours = 18;
    complete18_6.rotation.shifts[1]!.duration_hours = 6;
    const savedKnownInferred = persistSession(knownInferredStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      inferredShiftDurations: true,
      customRotation: { topology: "main_backup", hours: [18, 6] },
      fiammettaEnabled: false,
      result: complete18_6,
      activeShift: 0,
    }, now);
    assert.equal(savedKnownInferred.inferredShiftDurations, true);
    assert.equal(savedKnownInferred.rotationSelection, undefined);
    const firstKnownInferred = loadPersistedSession(knownInferredStorage, now);
    assert.equal(firstKnownInferred?.rotationSelection, undefined);
    assert.equal(firstKnownInferred?.inferredShiftDurations, true);
    assert.equal(firstKnownInferred?.result?.diagnosticId, "roundtrip-known-inferred-18-6");
    assert.deepEqual(loadPersistedSession(knownInferredStorage, now), firstKnownInferred);

    // 保留同一个输入对象 complete18_6 引用、不传任何来源字段连续重存，仍应命中 WeakMap 维持 true
    const resavedSameInputRef = persistSession(knownInferredStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [18, 6] },
      fiammettaEnabled: false,
      result: complete18_6,
      activeShift: 1,
    }, now);
    assert.equal(resavedSameInputRef.activeShift, 1);
    assert.equal(resavedSameInputRef.inferredShiftDurations, true);
    assert.equal(resavedSameInputRef.shiftDurationProvenance, "inferred");
    assert.equal(resavedSameInputRef.rotationSelection, undefined);
    const storedAfterSameInputRef = JSON.parse(knownInferredStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedAfterSameInputRef.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedAfterSameInputRef, false);
    assert.equal("shiftDurationProvenance" in storedAfterSameInputRef, false);
    assert.equal("replacementShiftDurationProvenance" in storedAfterSameInputRef, false);
    const reloadedSameInputRef1 = loadPersistedSession(knownInferredStorage, now);
    const reloadedSameInputRef2 = loadPersistedSession(knownInferredStorage, now);
    assert.equal(reloadedSameInputRef1?.activeShift, 1);
    assert.equal(reloadedSameInputRef1?.rotationSelection, undefined);
    assert.equal(reloadedSameInputRef1?.inferredShiftDurations, true);
    assert.equal(reloadedSameInputRef1?.result?.diagnosticId, "roundtrip-known-inferred-18-6");
    assert.deepEqual(reloadedSameInputRef2, reloadedSameInputRef1);

    const missingDurationStorage = new MemoryStorage();
    const missingSecond = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    missingSecond.diagnosticId = "roundtrip-missing-duration-18";
    const missingShifts = (missingSecond.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    missingShifts[0]!.duration_hours = 18;
    delete missingShifts[1]!.duration_hours;
    const savedMissing = persistSession(missingDurationStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      inferredShiftDurations: false,
      customRotation: { topology: "main_backup", hours: [18, 6] },
      fiammettaEnabled: false,
      result: missingSecond as unknown as PublicPlanData,
      activeShift: 0,
    }, now);
    assert.equal(savedMissing.inferredShiftDurations, true);
    const firstMissing = loadPersistedSession(missingDurationStorage, now);
    assert.equal(firstMissing?.rotationSelection, undefined);
    assert.equal(firstMissing?.inferredShiftDurations, true);
    assert.deepEqual(firstMissing?.result?.rotation.shifts.map((shift) => shift.duration_hours), [18, 6]);
    assert.deepEqual(loadPersistedSession(missingDurationStorage, now), firstMissing);

    const partialMaaStorage = new MemoryStorage();
    const partial18_6 = structuredClone(complete18_6);
    partial18_6.diagnosticId = "roundtrip-partial-maa-18-6";
    partial18_6.maa.plans = partial18_6.maa.plans.slice(0, 1);
    const savedPartial = persistSession(partialMaaStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      result: partial18_6,
      activeShift: 0,
    }, now);
    assert.equal(savedPartial.inferredShiftDurations, false);
    const firstPartial = loadPersistedSession(partialMaaStorage, now);
    assert.equal(firstPartial?.rotationSelection, undefined);
    assert.equal(firstPartial?.inferredShiftDurations, false);
    assert.deepEqual(loadPersistedSession(partialMaaStorage, now), firstPartial);
  }

  // 3b-v5-91eb0cba. 上一版 91eb0cba 实际落盘的无标记 V5 夹具（version: 5、无 rotationSelection、无 inferredShiftDurations、
  //                 无论 customRotation 为默认 [12, 12] 还是保留了非默认配置，班时为 [12, 6] / [18, 6] / [12, 12] / [10, 6, 6]），
  //                 因旧补值与原生班时无法无损区分，读取后必须保留展示结果、rotationSelection 保持 undefined、
  //                 inferredShiftDurations 保持 undefined（不误升格也不误标成已确认补值），且连读两次幂等
  for (const migrated91eb of [
    {
      name: "both-missing-12-6",
      profile: "generic_main_backup" as const,
      durations: [12, 6],
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    },
    {
      name: "second-missing-18-6-default-custom",
      profile: "generic_main_backup" as const,
      durations: [18, 6],
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    },
    {
      name: "second-missing-18-6-matching-custom",
      profile: "generic_main_backup" as const,
      durations: [18, 6],
      customRotation: { topology: "main_backup" as const, hours: [18, 6] },
    },
    {
      name: "ambiguous-12-12",
      profile: "generic_main_backup" as const,
      durations: [12, 12],
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    },
    {
      name: "abc-middle-missing-10-6-6",
      profile: "generic_abc" as const,
      durations: [10, 6, 6],
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    },
  ]) {
    const storage = new MemoryStorage();
    const migratedResult = structuredClone(resultWithShifts(migrated91eb.durations.length, migrated91eb.profile)) as unknown as Record<string, unknown>;
    delete migratedResult.debug;
    migratedResult.diagnosticId = `migrated-91eb0cba-${migrated91eb.name}`;
    const migratedShifts = (migratedResult.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    migrated91eb.durations.forEach((hour, index) => {
      migratedShifts[index]!.duration_hours = hour;
    });
    // 严格按 git show 91eb0cba:packages/arknights-domain/src/persistence.ts:427-428 迁移后实际落盘的 V5 JSON 形状构造（无顶层 debug）
    storage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      customRotation: migrated91eb.customRotation,
      fiammettaEnabled: false,
      result: migratedResult,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.ok(first?.result);
    assert.equal(first.rotationSelection, undefined);
    assert.equal(first.inferredShiftDurations, undefined);
    assert.equal(first.shiftDurationProvenance, "legacy_unknown");
    assert.equal("inferredShiftDurations" in first, false);
    assert.equal("inferredShiftDurations" in first.result, false);
    assert.equal("shiftDurationProvenance" in first.result, false);
    assert.equal(first.result.diagnosticId, `migrated-91eb0cba-${migrated91eb.name}`);
    assert.deepEqual(first.result.rotation.shifts.map((shift) => shift.duration_hours), migrated91eb.durations);
    const storedAfterFirst = JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal("inferredShiftDurations" in storedAfterFirst, false);
    assert.equal("rotationSelection" in storedAfterFirst, false);
    assert.equal("shiftDurationProvenance" in storedAfterFirst, false);

    const second = loadPersistedSession(storage, now);
    assert.equal(second?.rotationSelection, undefined);
    assert.equal(second?.inferredShiftDurations, undefined);
    assert.equal(second?.shiftDurationProvenance, "legacy_unknown");
    assert.deepEqual(second, first);
  }

  // 3b-v5-resave-provenance. 同班时（[18, 6] / [12, 12]）不同来源并排回归：
  //                           1) 旧 91eb0cba 无标记 V5 经 load -> 仅改 activeShift 原样重存（{ ...loaded, activeShift: 1 }
  //                              以及仅传 loaded.result 两种调用） -> 再 load，必须保持来源未知，不得写入 inferredShiftDurations: false
  //                              或 rotationSelection；
  //                           2) 相同班时的新鲜求解结果写入 -> load 仍恢复 custom_zb_18_6 / custom_zb_12_12；
  //                           3) 后续用新结果覆盖或显式选择 rotationSelection 时按新值正常更新。
  for (const pairedCase of [
    {
      name: "18-6",
      durations: [18, 6] as const,
      expectedSelection: "custom_zb_18_6",
    },
    {
      name: "12-12",
      durations: [12, 12] as const,
      expectedSelection: "custom_zb_12_12",
    },
  ]) {
    // (a) 旧 91eb0cba 夹具：load -> persist({ ...loaded, activeShift: 1 }) -> load
    const spreadStorage = new MemoryStorage();
    const legacyResult = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    delete legacyResult.debug;
    legacyResult.diagnosticId = `legacy-resave-spread-${pairedCase.name}`;
    const legacyShifts = (legacyResult.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    legacyShifts[0]!.duration_hours = pairedCase.durations[0];
    legacyShifts[1]!.duration_hours = pairedCase.durations[1];
    spreadStorage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: legacyResult,
      activeShift: 0,
    }));

    const loadedSpread = loadPersistedSession(spreadStorage, now);
    assert.ok(loadedSpread?.result);
    assert.equal(loadedSpread.rotationSelection, undefined);
    assert.equal(loadedSpread.inferredShiftDurations, undefined);
    assert.equal(loadedSpread.shiftDurationProvenance, "legacy_unknown");

    const resavedSpread = persistSession(spreadStorage, {
      ...loadedSpread,
      activeShift: 1,
    }, now);
    assert.equal(resavedSpread.activeShift, 1);
    assert.equal(resavedSpread.rotationSelection, undefined);
    assert.equal(resavedSpread.inferredShiftDurations, undefined);
    assert.equal(resavedSpread.shiftDurationProvenance, "legacy_unknown");
    assert.equal("inferredShiftDurations" in resavedSpread, false);
    assert.equal("inferredShiftDurations" in resavedSpread.result!, false);
    assert.equal("shiftDurationProvenance" in resavedSpread.result!, false);

    const storedAfterSpread = JSON.parse(spreadStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal("inferredShiftDurations" in storedAfterSpread, false);
    assert.equal("rotationSelection" in storedAfterSpread, false);
    assert.equal("shiftDurationProvenance" in storedAfterSpread, false);

    const reloadedSpread = loadPersistedSession(spreadStorage, now);
    assert.ok(reloadedSpread?.result);
    assert.equal(reloadedSpread.activeShift, 1);
    assert.equal(reloadedSpread.result.diagnosticId, `legacy-resave-spread-${pairedCase.name}`);
    assert.deepEqual(reloadedSpread.result.rotation.shifts.map((shift) => shift.duration_hours), [...pairedCase.durations]);
    assert.equal(reloadedSpread.rotationSelection, undefined);
    assert.equal(reloadedSpread.inferredShiftDurations, undefined);
    assert.equal(reloadedSpread.shiftDurationProvenance, "legacy_unknown");
    assert.deepEqual(loadPersistedSession(spreadStorage, now), reloadedSpread);

    // (b) 旧 91eb0cba 夹具：load -> 仅传 loaded.result（模拟外部调用方只传 result 引用） -> load
    const refStorage = new MemoryStorage();
    refStorage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: { ...legacyResult, diagnosticId: `legacy-resave-ref-${pairedCase.name}` },
      activeShift: 0,
    }));

    const loadedRef = loadPersistedSession(refStorage, now);
    assert.ok(loadedRef?.result);
    const resavedByRef = persistSession(refStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: loadedRef.result,
      activeShift: 1,
    }, now);
    assert.equal(resavedByRef.rotationSelection, undefined);
    assert.equal(resavedByRef.inferredShiftDurations, undefined);
    assert.equal(resavedByRef.shiftDurationProvenance, "legacy_unknown");

    // 连续第二次仅传 resavedByRef.result 也应保持未知来源
    persistSession(refStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: resavedByRef.result,
      activeShift: 1,
    }, now);

    const storedAfterRef = JSON.parse(refStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal("inferredShiftDurations" in storedAfterRef, false);
    assert.equal("rotationSelection" in storedAfterRef, false);
    assert.equal("shiftDurationProvenance" in storedAfterRef, false);

    const reloadedRef = loadPersistedSession(refStorage, now);
    assert.ok(reloadedRef?.result);
    assert.equal(reloadedRef.activeShift, 1);
    assert.equal(reloadedRef.result.diagnosticId, `legacy-resave-ref-${pairedCase.name}`);
    assert.deepEqual(reloadedRef.result.rotation.shifts.map((shift) => shift.duration_hours), [...pairedCase.durations]);
    assert.equal(reloadedRef.rotationSelection, undefined);
    assert.equal(reloadedRef.inferredShiftDurations, undefined);
    assert.equal(reloadedRef.shiftDurationProvenance, "legacy_unknown");

    // (c) 同班时新鲜求解结果写入 -> load：仍正常恢复 custom_zb_18_6 / custom_zb_12_12
    const freshStorage = new MemoryStorage();
    const freshResult = structuredClone(resultWithShifts(2, "generic_main_backup"));
    freshResult.diagnosticId = `fresh-complete-${pairedCase.name}`;
    freshResult.rotation.shifts[0]!.duration_hours = pairedCase.durations[0];
    freshResult.rotation.shifts[1]!.duration_hours = pairedCase.durations[1];

    const savedFresh = persistSession(freshStorage, {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: freshResult,
      activeShift: 1,
    }, now);
    assert.equal(savedFresh.inferredShiftDurations, false);
    assert.equal(savedFresh.shiftDurationProvenance, "original");
    const loadedFresh = loadPersistedSession(freshStorage, now);
    assert.equal(loadedFresh?.activeShift, 1);
    assert.equal(loadedFresh?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(loadedFresh?.inferredShiftDurations, undefined);

    // (d) 此前 legacy_unknown 的会话若被新结果覆盖，或显式选择 rotationSelection，应正常更新
    const overwriteResult = structuredClone(freshResult);
    overwriteResult.diagnosticId = `overwrite-fresh-${pairedCase.name}`;
    persistSession(spreadStorage, {
      ...reloadedSpread,
      result: overwriteResult,
      shiftDurationProvenance: "original",
      activeShift: 0,
    }, now);
    const loadedOverwritten = loadPersistedSession(spreadStorage, now);
    assert.equal(loadedOverwritten?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(loadedOverwritten?.result?.diagnosticId, `overwrite-fresh-${pairedCase.name}`);

    persistSession(refStorage, {
      ...reloadedRef,
      rotationSelection: pairedCase.expectedSelection,
      activeShift: 0,
    }, now);
    const loadedExplicit = loadPersistedSession(refStorage, now);
    assert.equal(loadedExplicit?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(loadedExplicit?.inferredShiftDurations, undefined);
    assert.equal(loadedExplicit?.result?.diagnosticId, `legacy-resave-ref-${pairedCase.name}`);

    // (e) 展开旧会话并直接替换 result（不额外手传 shiftDurationProvenance / inferredShiftDurations）：
    //     旧会话的 legacy_unknown 或 inferredShiftDurations: true 均不得套用到 freshResult 上，
    //     重载后必须恢复对应 custom_zb_18_6 / custom_zb_12_12
    const legacyOverwriteStorage = new MemoryStorage();
    const overwriteFromLegacy = structuredClone(freshResult);
    overwriteFromLegacy.diagnosticId = `overwrite-plain-legacy-${pairedCase.name}`;
    const savedFromLegacy = persistSession(legacyOverwriteStorage, {
      ...reloadedSpread,
      result: overwriteFromLegacy,
      activeShift: 0,
    }, now);
    assert.equal(savedFromLegacy.inferredShiftDurations, false);
    assert.equal(savedFromLegacy.shiftDurationProvenance, "original");
    const storedFromLegacy = JSON.parse(legacyOverwriteStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedFromLegacy.inferredShiftDurations, false);
    assert.equal("shiftDurationProvenance" in storedFromLegacy, false);
    const reloadedFromLegacy = loadPersistedSession(legacyOverwriteStorage, now);
    assert.equal(reloadedFromLegacy?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(reloadedFromLegacy?.inferredShiftDurations, undefined);
    assert.equal(reloadedFromLegacy?.result?.diagnosticId, `overwrite-plain-legacy-${pairedCase.name}`);
    assert.deepEqual(loadPersistedSession(legacyOverwriteStorage, now), reloadedFromLegacy);

    // 从 V4 已知补值（inferred）会话先验证同引用展开保留 true，再验证替换新结果自动清掉继承的 true
    const inferredSourceStorage = new MemoryStorage();
    const v4InferredRaw = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    v4InferredRaw.diagnosticId = `v4-inferred-source-${pairedCase.name}`;
    const v4InferredShifts = (v4InferredRaw.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    v4InferredShifts[0]!.duration_hours = pairedCase.durations[0];
    delete v4InferredShifts[1]!.duration_hours;
    inferredSourceStorage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: v4InferredRaw,
      activeShift: 0,
    }));
    const loadedInferred = loadPersistedSession(inferredSourceStorage, now);
    assert.ok(loadedInferred?.result);
    assert.equal(loadedInferred.inferredShiftDurations, true);
    assert.equal(loadedInferred.shiftDurationProvenance, "inferred");
    assert.equal(loadedInferred.rotationSelection, undefined);

    const resavedSameInferred = persistSession(inferredSourceStorage, {
      ...loadedInferred,
      activeShift: 1,
    }, now);
    assert.equal(resavedSameInferred.inferredShiftDurations, true);
    assert.equal(resavedSameInferred.shiftDurationProvenance, "inferred");
    const reloadedSameInferred = loadPersistedSession(inferredSourceStorage, now);
    assert.equal(reloadedSameInferred?.activeShift, 1);
    assert.equal(reloadedSameInferred?.rotationSelection, undefined);
    assert.equal(reloadedSameInferred?.inferredShiftDurations, true);
    assert.deepEqual(loadPersistedSession(inferredSourceStorage, now), reloadedSameInferred);

    const overwriteFromInferred = structuredClone(freshResult);
    overwriteFromInferred.diagnosticId = `overwrite-plain-inferred-${pairedCase.name}`;
    const savedFromInferred = persistSession(inferredSourceStorage, {
      ...loadedInferred,
      result: overwriteFromInferred,
      activeShift: 0,
    }, now);
    assert.equal(savedFromInferred.inferredShiftDurations, false);
    assert.equal(savedFromInferred.shiftDurationProvenance, "original");
    const storedFromInferred = JSON.parse(inferredSourceStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedFromInferred.inferredShiftDurations, false);
    assert.equal("shiftDurationProvenance" in storedFromInferred, false);
    const reloadedFromInferred = loadPersistedSession(inferredSourceStorage, now);
    assert.equal(reloadedFromInferred?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(reloadedFromInferred?.inferredShiftDurations, undefined);
    assert.equal(reloadedFromInferred?.result?.diagnosticId, `overwrite-plain-inferred-${pairedCase.name}`);
    assert.deepEqual(loadPersistedSession(inferredSourceStorage, now), reloadedFromInferred);

    // 显式传 shiftDurationProvenance: "original" / replacementShiftDurationProvenance: "original"
    // 不仅覆盖来自 inferred 会话的新结果，也必须真正覆写 WeakMap 中已登记为 "inferred" 的同一 result 引用
    const explicitOriginalStorage = new MemoryStorage();
    const overwriteExplicitOriginal = structuredClone(freshResult);
    overwriteExplicitOriginal.diagnosticId = `overwrite-explicit-original-${pairedCase.name}`;
    const savedExplicitOriginal = persistSession(explicitOriginalStorage, {
      ...loadedInferred,
      result: overwriteExplicitOriginal,
      shiftDurationProvenance: "original",
      activeShift: 0,
    }, now);
    assert.equal(savedExplicitOriginal.inferredShiftDurations, false);
    assert.equal(savedExplicitOriginal.shiftDurationProvenance, "original");
    const reloadedExplicitOriginal = loadPersistedSession(explicitOriginalStorage, now);
    assert.equal(reloadedExplicitOriginal?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(reloadedExplicitOriginal?.inferredShiftDurations, undefined);
    assert.equal(reloadedExplicitOriginal?.result?.diagnosticId, `overwrite-explicit-original-${pairedCase.name}`);

    const baseInputForOriginal = {
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample" as const,
      layoutDirty: false,
      layoutSource: "local" as const,
      rotationProfile: "abc_12_6_6" as const,
      customRotation: { topology: "main_backup" as const, hours: [12, 12] },
      fiammettaEnabled: false,
      activeShift: 0,
    };
    const taggedInferredRef1 = structuredClone(freshResult);
    taggedInferredRef1.diagnosticId = `tagged-inferred-override-prop-${pairedCase.name}`;
    persistSession(new MemoryStorage(), {
      ...baseInputForOriginal,
      result: taggedInferredRef1,
      inferredShiftDurations: true,
    }, now);
    // 不传 "original" 时，WeakMap 中的 "inferred" 记录会让同引用重存保持 true 且无选择键
    const unoverwrittenCheck = persistSession(new MemoryStorage(), {
      ...loadedInferred,
      result: taggedInferredRef1,
    }, now);
    assert.equal(unoverwrittenCheck.inferredShiftDurations, true);
    // 显式传 shiftDurationProvenance: "original" 必须覆写 WeakMap 中的 "inferred" 并同步更新该引用记录
    const overrideByProvenanceStorage = new MemoryStorage();
    const overriddenByProvenance = persistSession(overrideByProvenanceStorage, {
      ...loadedInferred,
      result: taggedInferredRef1,
      shiftDurationProvenance: "original",
      activeShift: 0,
    }, now);
    assert.equal(overriddenByProvenance.inferredShiftDurations, false);
    assert.equal(overriddenByProvenance.shiftDurationProvenance, "original");
    const followUpAfterProvenanceOverride = persistSession(overrideByProvenanceStorage, {
      ...baseInputForOriginal,
      result: taggedInferredRef1,
      activeShift: 1,
    }, now);
    assert.equal(followUpAfterProvenanceOverride.inferredShiftDurations, false);
    assert.equal(followUpAfterProvenanceOverride.shiftDurationProvenance, "original");
    const reloadedOverrideByProvenance = loadPersistedSession(overrideByProvenanceStorage, now);
    assert.equal(reloadedOverrideByProvenance?.activeShift, 1);
    assert.equal(reloadedOverrideByProvenance?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(reloadedOverrideByProvenance?.inferredShiftDurations, undefined);

    const taggedInferredRef2 = structuredClone(freshResult);
    taggedInferredRef2.diagnosticId = `tagged-inferred-override-replacement-${pairedCase.name}`;
    persistSession(new MemoryStorage(), {
      ...baseInputForOriginal,
      result: taggedInferredRef2,
      inferredShiftDurations: true,
    }, now);
    const overrideByReplacementStorage = new MemoryStorage();
    const overriddenByReplacement = persistSession(overrideByReplacementStorage, {
      ...loadedInferred,
      result: taggedInferredRef2,
      replacementShiftDurationProvenance: "original",
      activeShift: 0,
    }, now);
    assert.equal(overriddenByReplacement.inferredShiftDurations, false);
    assert.equal(overriddenByReplacement.shiftDurationProvenance, "original");
    assert.equal("replacementShiftDurationProvenance" in overriddenByReplacement, false);
    const storedOverrideByReplacement = JSON.parse(
      overrideByReplacementStorage.getItem(SESSION_KEY_V5) ?? "{}",
    ) as Record<string, unknown>;
    assert.equal(storedOverrideByReplacement.inferredShiftDurations, false);
    assert.equal("replacementShiftDurationProvenance" in storedOverrideByReplacement, false);
    assert.equal("shiftDurationProvenance" in storedOverrideByReplacement, false);
    const followUpAfterReplacementOverride = persistSession(overrideByReplacementStorage, {
      ...baseInputForOriginal,
      result: taggedInferredRef2,
      activeShift: 1,
    }, now);
    assert.equal(followUpAfterReplacementOverride.inferredShiftDurations, false);
    const reloadedOverrideByReplacement = loadPersistedSession(overrideByReplacementStorage, now);
    assert.equal(reloadedOverrideByReplacement?.activeShift, 1);
    assert.equal(reloadedOverrideByReplacement?.rotationSelection, pairedCase.expectedSelection);
    assert.equal(reloadedOverrideByReplacement?.inferredShiftDurations, undefined);
  }

  // 3b-v5-replacement-provenance. 成对替换对照：未进 WeakMap 的 [18, 6] 投影结果 B 在展开替换时，
  //                               不指定来源则落盘 false 并恢复 custom_zb_18_6；
  //                               从 legacy_unknown 显式传 inferredShiftDurations: true 或从 inferred 传
  //                               replacementShiftDurationProvenance: "inferred" 时，必须保留 true 且二次重载均无选择键
  {
    const createProjected18_6 = (diagnosticId: string): PublicPlanData => {
      const raw = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
      raw.diagnosticId = diagnosticId;
      const shifts = (raw.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
      shifts[0]!.duration_hours = 18;
      delete shifts[1]!.duration_hours;
      const projected = normalizePersistedPlanData(raw, "abc_12_6_6");
      assert.ok(projected);
      assert.deepEqual(projected.rotation.shifts.map((shift) => shift.duration_hours), [18, 6]);
      return projected;
    };

    const legacySourceStorage = new MemoryStorage();
    const legacy18_6 = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    delete legacy18_6.debug;
    legacy18_6.diagnosticId = "legacy-replacement-source";
    ((legacy18_6.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 18;
    ((legacy18_6.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 6;
    legacySourceStorage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: legacy18_6,
      activeShift: 0,
    }));
    const loadedLegacy = loadPersistedSession(legacySourceStorage, now);
    assert.ok(loadedLegacy?.result);
    assert.equal(loadedLegacy.inferredShiftDurations, undefined);
    assert.equal(loadedLegacy.shiftDurationProvenance, "legacy_unknown");

    // 对照 1a：{ ...loadedLegacy, result: B }（未指定来源） -> 落盘 false，重载恢复 custom_zb_18_6
    const legacyNoSourceStorage = new MemoryStorage();
    const projectedLegacyDefault = createProjected18_6("projected-legacy-default");
    const savedLegacyDefault = persistSession(legacyNoSourceStorage, {
      ...loadedLegacy,
      result: projectedLegacyDefault,
      activeShift: 0,
    }, now);
    assert.equal(savedLegacyDefault.inferredShiftDurations, false);
    assert.equal(savedLegacyDefault.shiftDurationProvenance, "original");
    const storedLegacyDefault = JSON.parse(legacyNoSourceStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedLegacyDefault.inferredShiftDurations, false);
    const reloadedLegacyDefault = loadPersistedSession(legacyNoSourceStorage, now);
    assert.equal(reloadedLegacyDefault?.rotationSelection, "custom_zb_18_6");
    assert.equal(reloadedLegacyDefault?.inferredShiftDurations, undefined);

    // 对照 1b：{ ...loadedLegacy, result: B, inferredShiftDurations: true } -> 落盘 true，二次重载均无选择键
    const legacyExplicitTrueStorage = new MemoryStorage();
    const projectedLegacyExplicitTrue = createProjected18_6("projected-legacy-explicit-true");
    const savedLegacyExplicitTrue = persistSession(legacyExplicitTrueStorage, {
      ...loadedLegacy,
      result: projectedLegacyExplicitTrue,
      inferredShiftDurations: true,
      activeShift: 0,
    }, now);
    assert.equal(savedLegacyExplicitTrue.inferredShiftDurations, true);
    assert.equal(savedLegacyExplicitTrue.shiftDurationProvenance, "inferred");
    assert.equal(savedLegacyExplicitTrue.rotationSelection, undefined);
    const storedLegacyExplicitTrue = JSON.parse(
      legacyExplicitTrueStorage.getItem(SESSION_KEY_V5) ?? "{}",
    ) as Record<string, unknown>;
    assert.equal(storedLegacyExplicitTrue.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedLegacyExplicitTrue, false);
    assert.equal("shiftDurationProvenance" in storedLegacyExplicitTrue, false);
    assert.equal("replacementShiftDurationProvenance" in storedLegacyExplicitTrue, false);
    const reloadedLegacyExplicitTrue1 = loadPersistedSession(legacyExplicitTrueStorage, now);
    const reloadedLegacyExplicitTrue2 = loadPersistedSession(legacyExplicitTrueStorage, now);
    assert.equal(reloadedLegacyExplicitTrue1?.rotationSelection, undefined);
    assert.equal(reloadedLegacyExplicitTrue1?.inferredShiftDurations, true);
    assert.equal(reloadedLegacyExplicitTrue2?.rotationSelection, undefined);
    assert.equal(reloadedLegacyExplicitTrue2?.inferredShiftDurations, true);
    assert.deepEqual(reloadedLegacyExplicitTrue2, reloadedLegacyExplicitTrue1);

    // 对照 2：从 inferred 会话出发，{ ...loadedInferred, result: B } vs { ...loadedInferred, result: B, replacementShiftDurationProvenance: "inferred" }
    const inferredOriginStorage = new MemoryStorage();
    const v4InferredSource = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    v4InferredSource.diagnosticId = "v4-inferred-replacement-source";
    const v4InferredSourceShifts = (v4InferredSource.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    v4InferredSourceShifts[0]!.duration_hours = 18;
    delete v4InferredSourceShifts[1]!.duration_hours;
    inferredOriginStorage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: v4InferredSource,
      activeShift: 0,
    }));
    const loadedInferredOrigin = loadPersistedSession(inferredOriginStorage, now);
    assert.ok(loadedInferredOrigin?.result);
    assert.equal(loadedInferredOrigin.inferredShiftDurations, true);
    assert.equal(loadedInferredOrigin.shiftDurationProvenance, "inferred");

    const inferredDefaultStorage = new MemoryStorage();
    const projectedInferredDefault = createProjected18_6("projected-inferred-default");
    const savedInferredDefault = persistSession(inferredDefaultStorage, {
      ...loadedInferredOrigin,
      result: projectedInferredDefault,
      activeShift: 0,
    }, now);
    assert.equal(savedInferredDefault.inferredShiftDurations, false);
    assert.equal(loadPersistedSession(inferredDefaultStorage, now)?.rotationSelection, "custom_zb_18_6");

    const inferredExplicitStorage = new MemoryStorage();
    const projectedInferredExplicit = createProjected18_6("projected-inferred-explicit-replacement");
    const savedInferredExplicit = persistSession(inferredExplicitStorage, {
      ...loadedInferredOrigin,
      result: projectedInferredExplicit,
      replacementShiftDurationProvenance: "inferred",
      activeShift: 0,
    }, now);
    assert.equal(savedInferredExplicit.inferredShiftDurations, true);
    assert.equal(savedInferredExplicit.shiftDurationProvenance, "inferred");
    assert.equal(savedInferredExplicit.rotationSelection, undefined);
    assert.equal("replacementShiftDurationProvenance" in savedInferredExplicit, false);
    assert.equal("replacementShiftDurationProvenance" in savedInferredExplicit.result!, false);
    assert.equal(Object.getOwnPropertySymbols(savedInferredExplicit.result!).length, 0);
    const storedInferredExplicit = JSON.parse(
      inferredExplicitStorage.getItem(SESSION_KEY_V5) ?? "{}",
    ) as Record<string, unknown>;
    assert.equal(storedInferredExplicit.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedInferredExplicit, false);
    assert.equal("shiftDurationProvenance" in storedInferredExplicit, false);
    assert.equal("replacementShiftDurationProvenance" in storedInferredExplicit, false);
    const reloadedInferredExplicit1 = loadPersistedSession(inferredExplicitStorage, now);
    const reloadedInferredExplicit2 = loadPersistedSession(inferredExplicitStorage, now);
    assert.equal(reloadedInferredExplicit1?.rotationSelection, undefined);
    assert.equal(reloadedInferredExplicit1?.inferredShiftDurations, true);
    assert.equal(reloadedInferredExplicit2?.rotationSelection, undefined);
    assert.equal(reloadedInferredExplicit2?.inferredShiftDurations, true);
    assert.deepEqual(reloadedInferredExplicit2, reloadedInferredExplicit1);
  }

  // 3b-v5-91eb0cba-shape-compat. 构造等效于 91eb0cba 迁移落盘 V5 输出形状的兼容夹具：
  //                              以当前 normalizePersistedPlanData 将 V4 [18, 缺失] 归一化为 [18, 6]，
  //                              再按 91eb0cba 落盘形状手工组装无标记 V5 JSON，验证新版连续读取两次
  //                              保持保留展示、rotationSelection === undefined、inferredShiftDurations === undefined 且幂等
  {
    const storage = new MemoryStorage();
    const v4SecondMissing18 = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    v4SecondMissing18.diagnosticId = "legacy-second-missing-18";
    const v4Shifts = (v4SecondMissing18.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    v4Shifts[0]!.duration_hours = 18;
    delete v4Shifts[1]!.duration_hours;

    const normalizedFixture = normalizePersistedPlanData(v4SecondMissing18, "abc_12_6_6");
    assert.ok(normalizedFixture);
    assert.deepEqual(normalizedFixture.rotation.shifts.map((shift) => shift.duration_hours), [18, 6]);
    storage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      customRotation: { topology: "main_backup", hours: [12, 12] },
      fiammettaEnabled: false,
      result: normalizedFixture,
      activeShift: 0,
    }));

    const firstUpgraded = loadPersistedSession(storage, now);
    assert.ok(firstUpgraded?.result);
    assert.equal(firstUpgraded.rotationSelection, undefined);
    assert.equal(firstUpgraded.inferredShiftDurations, undefined);
    assert.deepEqual(firstUpgraded.result.rotation.shifts.map((shift) => shift.duration_hours), [18, 6]);
    assert.deepEqual(loadPersistedSession(storage, now), firstUpgraded);
  }

  // 3c. 对比正例：原始班次明确携带 [18, 6] 的旧 generic_main_backup 会话仍推导出 custom_zb_18_6 且两次读取相等
  {
    const storage = new MemoryStorage();
    const explicit18_6 = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    explicit18_6.diagnosticId = "legacy-explicit-18-6";
    ((explicit18_6.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = 18;
    ((explicit18_6.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1]!.duration_hours = 6;
    storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: explicit18_6,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.equal(first?.rotationSelection, "custom_zb_18_6");
    assert.deepEqual(loadPersistedSession(storage, now), first);
  }

  // 3d. normalizePersistedPlanData 严禁把显式 0 / null / 字符串 duration_hours 修复为合法时长
  for (const badDuration of [0, -2, null, "12"]) {
    const corrupted = structuredClone(resultWithShifts(3, "abc_12_6_6")) as unknown as Record<string, unknown>;
    ((corrupted.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = badDuration;
    assert.equal(normalizePersistedPlanData(corrupted, "abc_12_6_6"), null);
  }

  // 4. 若旧会话已显式携带相互矛盾的 rotationSelection="auto" 配 [16, 8] 结果，首轮即裁决清空且二次读取幂等
  {
    const storage = new MemoryStorage();
    const auto168 = structuredClone(resultWithShifts(2)) as unknown as Record<string, unknown>;
    (auto168.profile as Record<string, unknown>).rotation_profile = "auto";
    auto168.rotation = {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [
        { ...((auto168.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0], duration_hours: 16 },
        { ...((auto168.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1], duration_hours: 8 },
      ],
      daily: { trade: 1, manufacture: 2, power: 3 },
    };
    storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "auto",
      rotationSelection: "auto",
      result: auto168,
      activeShift: 0,
    }));

    const first = loadPersistedSession(storage, now);
    assert.equal(first?.rotationSelection, "auto");
    assert.equal(first?.result, null);
    assert.deepEqual(loadPersistedSession(storage, now), first);
  }
});

test("explicit rotationSelection, quota failures, and same-reference provenance overrides preserve input result provenance", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const baseInput = {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample" as const,
    layoutDirty: false,
    layoutSource: "local" as const,
    rotationProfile: "abc_12_6_6" as const,
    customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    fiammettaEnabled: false,
    activeShift: 0,
  };

  const makeLoadedInferredB = () => {
    const v4Storage = new MemoryStorage();
    const raw = structuredClone(resultWithShifts(2, "generic_main_backup")) as unknown as Record<string, unknown>;
    raw.diagnosticId = "v4-inferred-18-missing";
    const shifts = (raw.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>;
    shifts[0]!.duration_hours = 18;
    delete shifts[1]!.duration_hours;
    v4Storage.setItem(SESSION_KEY_V4, JSON.stringify({
      version: 4,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      rotationProfile: "abc_12_6_6",
      result: raw,
      activeShift: 0,
    }));
    const loaded = loadPersistedSession(v4Storage, now);
    assert.ok(loaded?.result);
    assert.equal(loaded.inferredShiftDurations, true);
    assert.equal(loaded.shiftDurationProvenance, "inferred");
    return loaded;
  };

  // 1. 显式 rotationSelection 保存必须保留已知 "inferred" 来源，跨 loadPersistedSession 刷新再无键保存仍落盘 true
  {
    const loaded = makeLoadedInferredB();
    const inferredB = loaded.result!;
    const storage = new MemoryStorage();

    const savedWithExplicitSelection = persistSession(storage, {
      ...baseInput,
      rotationSelection: "custom_zb_18_6",
      result: inferredB,
    }, now);
    assert.equal(savedWithExplicitSelection.rotationSelection, "custom_zb_18_6");
    assert.equal(savedWithExplicitSelection.inferredShiftDurations, true);
    assert.equal(savedWithExplicitSelection.shiftDurationProvenance, "inferred");
    assert.equal("inferredShiftDurations" in savedWithExplicitSelection.result!, false);
    assert.equal("shiftDurationProvenance" in savedWithExplicitSelection.result!, false);
    assert.equal(Object.getOwnPropertySymbols(savedWithExplicitSelection.result!).length, 0);
    const storedAfterExplicit = JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedAfterExplicit.rotationSelection, "custom_zb_18_6");
    assert.equal(storedAfterExplicit.inferredShiftDurations, true);
    assert.equal("shiftDurationProvenance" in storedAfterExplicit, false);
    assert.equal("inferredShiftDurations" in (storedAfterExplicit.result as Record<string, unknown>), false);

    // 真实跨刷新闭环：带键保存 -> loadPersistedSession -> 仅传 reloaded.result 无键保存 -> 再 loadPersistedSession
    const crossReloadStorage = new MemoryStorage();
    persistSession(crossReloadStorage, {
      ...baseInput,
      rotationSelection: "custom_zb_18_6",
      result: inferredB,
    }, now);
    const reloadedWithExplicit1 = loadPersistedSession(crossReloadStorage, now);
    const reloadedWithExplicit2 = loadPersistedSession(crossReloadStorage, now);
    assert.ok(reloadedWithExplicit1?.result);
    assert.notEqual(reloadedWithExplicit1.result, inferredB);
    assert.equal(reloadedWithExplicit1.rotationSelection, "custom_zb_18_6");
    assert.equal(reloadedWithExplicit1.inferredShiftDurations, true);
    assert.equal(reloadedWithExplicit1.shiftDurationProvenance, "inferred");
    assert.equal("inferredShiftDurations" in reloadedWithExplicit1.result, false);
    assert.equal("shiftDurationProvenance" in reloadedWithExplicit1.result, false);
    assert.deepEqual(reloadedWithExplicit2, reloadedWithExplicit1);

    const resavedFromReloadedOnly = persistSession(crossReloadStorage, {
      ...baseInput,
      result: reloadedWithExplicit1.result,
      activeShift: 1,
    }, now);
    assert.equal(resavedFromReloadedOnly.rotationSelection, undefined);
    assert.equal(resavedFromReloadedOnly.inferredShiftDurations, true);
    assert.equal(resavedFromReloadedOnly.shiftDurationProvenance, "inferred");
    const storedAfterReloadedResave = JSON.parse(crossReloadStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedAfterReloadedResave.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedAfterReloadedResave, false);
    assert.equal("shiftDurationProvenance" in storedAfterReloadedResave, false);
    assert.equal("inferredShiftDurations" in (storedAfterReloadedResave.result as Record<string, unknown>), false);

    const finalReloaded1 = loadPersistedSession(crossReloadStorage, now);
    const finalReloaded2 = loadPersistedSession(crossReloadStorage, now);
    assert.equal(finalReloaded1?.activeShift, 1);
    assert.equal(finalReloaded1?.rotationSelection, undefined);
    assert.equal(finalReloaded1?.inferredShiftDurations, true);
    assert.equal(finalReloaded1?.shiftDurationProvenance, "inferred");
    assert.deepEqual(finalReloaded2, finalReloaded1);

    // 显式 rotationSelection + inferredShiftDurations: true 仍保留严格校验语义：不匹配时长必须丢弃 result
    const strictInferredMismatchStorage = new MemoryStorage();
    const mismatch16_8 = structuredClone(inferredB);
    mismatch16_8.rotation.shifts[0]!.duration_hours = 16;
    mismatch16_8.rotation.shifts[1]!.duration_hours = 8;
    strictInferredMismatchStorage.setItem(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "示例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      rotationSelection: "custom_zb_18_6",
      inferredShiftDurations: true,
      result: mismatch16_8,
      activeShift: 0,
    }));
    const strictMismatchRestored = loadPersistedSession(strictInferredMismatchStorage, now);
    assert.equal(strictMismatchRestored?.rotationSelection, "custom_zb_18_6");
    assert.equal(strictMismatchRestored?.result, null);
    assert.equal(strictMismatchRestored?.inferredShiftDurations, undefined);

    // 第三次仅传同一输入引用 B（无 rotationSelection、无 provenance 字段）
    const resavedWithoutSelection = persistSession(storage, {
      ...baseInput,
      result: inferredB,
      activeShift: 1,
    }, now);
    assert.equal(resavedWithoutSelection.rotationSelection, undefined);
    assert.equal(resavedWithoutSelection.inferredShiftDurations, true);
    assert.equal(resavedWithoutSelection.shiftDurationProvenance, "inferred");
    const storedAfterResave = JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedAfterResave.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedAfterResave, false);
    assert.equal("shiftDurationProvenance" in storedAfterResave, false);

    const reloaded1 = loadPersistedSession(storage, now);
    const reloaded2 = loadPersistedSession(storage, now);
    assert.equal(reloaded1?.activeShift, 1);
    assert.equal(reloaded1?.rotationSelection, undefined);
    assert.equal(reloaded1?.inferredShiftDurations, true);
    assert.equal(reloaded1?.shiftDurationProvenance, "inferred");
    assert.deepEqual(reloaded2, reloaded1);

    // 传入第二次保存返回的 result（或展开 savedWithExplicitSelection 去掉 rotationSelection）也同样保留 "inferred"
    const secondaryStorage = new MemoryStorage();
    const resavedReturnedResult = persistSession(secondaryStorage, {
      ...savedWithExplicitSelection,
      rotationSelection: undefined,
      activeShift: 1,
    }, now);
    assert.equal(resavedReturnedResult.inferredShiftDurations, true);
    assert.equal(resavedReturnedResult.shiftDurationProvenance, "inferred");
    assert.equal(loadPersistedSession(secondaryStorage, now)?.rotationSelection, undefined);
    assert.equal(loadPersistedSession(secondaryStorage, now)?.inferredShiftDurations, true);

    // 若调用方在带显式 selection 时同时显式声明新的 provenance，则按新声明更新
    const explicitOverrideStorage = new MemoryStorage();
    persistSession(explicitOverrideStorage, {
      ...baseInput,
      rotationSelection: "custom_zb_18_6",
      result: inferredB,
      replacementShiftDurationProvenance: "original",
    }, now);
    const resavedAfterOverride = persistSession(explicitOverrideStorage, {
      ...baseInput,
      result: inferredB,
      activeShift: 1,
    }, now);
    assert.equal(resavedAfterOverride.inferredShiftDurations, false);
    assert.equal(resavedAfterOverride.shiftDurationProvenance, "original");
    assert.equal(loadPersistedSession(explicitOverrideStorage, now)?.rotationSelection, "custom_zb_18_6");
  }

  // 2. 存储写入失败（QuotaExceededError）不得在 WeakMap 中提前污染 resultProvenance
  {
    const loaded = makeLoadedInferredB();
    const inferredB = loaded.result!;
    const storage = new MemoryStorage();
    persistSession(storage, {
      ...loaded,
      activeShift: 0,
    }, now);
    const beforeFailureRaw = storage.getItem(SESSION_KEY_V5);

    storage.failWrites = true;
    assert.throws(() => persistSession(storage, {
      ...loaded,
      replacementShiftDurationProvenance: "original",
      activeShift: 1,
    }, now), /Quota/);
    assert.throws(() => persistSession(storage, {
      ...loaded,
      shiftDurationProvenance: "original",
      activeShift: 1,
    }, now), /Quota/);
    assert.equal(storage.getItem(SESSION_KEY_V5), beforeFailureRaw);

    storage.failWrites = false;
    const recovered = persistSession(storage, {
      ...baseInput,
      result: inferredB,
      activeShift: 1,
    }, now);
    assert.equal(recovered.inferredShiftDurations, true);
    assert.equal(recovered.shiftDurationProvenance, "inferred");
    const storedAfterRecovery = JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedAfterRecovery.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedAfterRecovery, false);
    const reloaded = loadPersistedSession(storage, now);
    assert.equal(reloaded?.activeShift, 1);
    assert.equal(reloaded?.rotationSelection, undefined);
    assert.equal(reloaded?.inferredShiftDurations, true);
    assert.equal(reloaded?.shiftDurationProvenance, "inferred");
  }

  // 3. 同引用展开仅覆写 shiftDurationProvenance（未改 inferredShiftDurations）双向均必须生效
  {
    const loadedInferred = makeLoadedInferredB();
    const storageForward = new MemoryStorage();
    const overriddenToOriginal = persistSession(storageForward, {
      ...loadedInferred,
      shiftDurationProvenance: "original",
      activeShift: 1,
    }, now);
    assert.equal(overriddenToOriginal.inferredShiftDurations, false);
    assert.equal(overriddenToOriginal.shiftDurationProvenance, "original");
    const storedForward = JSON.parse(storageForward.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedForward.inferredShiftDurations, false);
    assert.equal("shiftDurationProvenance" in storedForward, false);
    const reloadedForward = loadPersistedSession(storageForward, now);
    assert.equal(reloadedForward?.activeShift, 1);
    assert.equal(reloadedForward?.rotationSelection, "custom_zb_18_6");
    assert.equal(reloadedForward?.inferredShiftDurations, undefined);

    const complete18_6 = structuredClone(resultWithShifts(2, "generic_main_backup"));
    complete18_6.diagnosticId = "complete-18-6-same-ref-reverse";
    complete18_6.rotation.shifts[0]!.duration_hours = 18;
    complete18_6.rotation.shifts[1]!.duration_hours = 6;
    const storageReverse = new MemoryStorage();
    const savedOriginal = persistSession(storageReverse, {
      ...baseInput,
      result: complete18_6,
      activeShift: 0,
    }, now);
    assert.equal(savedOriginal.inferredShiftDurations, false);
    assert.equal(savedOriginal.shiftDurationProvenance, "original");

    const overriddenToInferred = persistSession(storageReverse, {
      ...savedOriginal,
      shiftDurationProvenance: "inferred",
      activeShift: 1,
    }, now);
    assert.equal(overriddenToInferred.inferredShiftDurations, true);
    assert.equal(overriddenToInferred.shiftDurationProvenance, "inferred");
    const storedReverse = JSON.parse(storageReverse.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedReverse.inferredShiftDurations, true);
    assert.equal("rotationSelection" in storedReverse, false);
    const reloadedReverse1 = loadPersistedSession(storageReverse, now);
    const reloadedReverse2 = loadPersistedSession(storageReverse, now);
    assert.equal(reloadedReverse1?.activeShift, 1);
    assert.equal(reloadedReverse1?.rotationSelection, undefined);
    assert.equal(reloadedReverse1?.inferredShiftDurations, true);
    assert.deepEqual(reloadedReverse2, reloadedReverse1);
  }
});

test("explicit legacy_unknown is rejected when V5 reload would silently upgrade to a rotationSelection, and allowed for ambiguous or partial results", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const baseInput = {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample" as const,
    layoutDirty: false,
    layoutSource: "local" as const,
    rotationProfile: "abc_12_6_6" as const,
    customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    fiammettaEnabled: false,
    activeShift: 0,
  };

  // 拒绝边界：complete [16, 8] generic_main_backup（2 班 2 MAA）、named profile、auto_rotation
  const complete16_8 = structuredClone(resultWithShifts(2, "generic_main_backup"));
  complete16_8.diagnosticId = "reject-legacy-unknown-16-8";
  complete16_8.rotation.shifts[0]!.duration_hours = 16;
  complete16_8.rotation.shifts[1]!.duration_hours = 8;

  const named24_24 = structuredClone(resultWithShifts(2, "main_backup_24_24"));
  named24_24.diagnosticId = "reject-legacy-unknown-named";

  const auto16_8 = structuredClone(resultWithShifts(2)) as unknown as Record<string, unknown>;
  auto16_8.diagnosticId = "reject-legacy-unknown-auto";
  (auto16_8.profile as Record<string, unknown>).rotation_profile = "auto";
  auto16_8.rotation = {
    profile: "auto",
    rotation_mode: "auto_rotation",
    auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
    shifts: [
      { ...((auto16_8.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0], duration_hours: 16 },
      { ...((auto16_8.rotation as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[1], duration_hours: 8 },
    ],
    daily: { trade: 1, manufacture: 2, power: 3 },
  };

  for (const rejectCase of [
    { result: complete16_8, field: "shiftDurationProvenance" as const },
    { result: complete16_8, field: "replacementShiftDurationProvenance" as const },
    { result: named24_24, field: "replacementShiftDurationProvenance" as const },
    { result: auto16_8 as unknown as PublicPlanData, field: "replacementShiftDurationProvenance" as const },
  ]) {
    const storage = new MemoryStorage();
    assert.throws(() => persistSession(storage, {
      ...baseInput,
      result: rejectCase.result,
      [rejectCase.field]: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), null);
  }

  // 允许边界：1) [18, 6] generic_main_backup（符合 V5 歧义保留规则）；2) [16, 8] 缺 1 份 MAA（无法推导选择键）
  const ambiguous18_6 = structuredClone(resultWithShifts(2, "generic_main_backup"));
  ambiguous18_6.diagnosticId = "allow-legacy-unknown-18-6";
  ambiguous18_6.rotation.shifts[0]!.duration_hours = 18;
  ambiguous18_6.rotation.shifts[1]!.duration_hours = 6;

  const partial16_8 = structuredClone(complete16_8);
  partial16_8.diagnosticId = "allow-legacy-unknown-partial-16-8";
  partial16_8.maa.plans = partial16_8.maa.plans.slice(0, 1);

  for (const allowedResult of [ambiguous18_6, partial16_8]) {
    const storage = new MemoryStorage();
    const saved = persistSession(storage, {
      ...baseInput,
      result: allowedResult,
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);
    assert.equal(saved.shiftDurationProvenance, "legacy_unknown");
    assert.equal(saved.inferredShiftDurations, undefined);
    assert.equal(saved.rotationSelection, undefined);
    const stored = JSON.parse(storage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal("inferredShiftDurations" in stored, false);
    assert.equal("shiftDurationProvenance" in stored, false);
    assert.equal("replacementShiftDurationProvenance" in stored, false);

    const reloaded1 = loadPersistedSession(storage, now);
    const reloaded2 = loadPersistedSession(storage, now);
    assert.equal(reloaded1?.rotationSelection, undefined);
    assert.equal(reloaded1?.inferredShiftDurations, undefined);
    assert.equal(reloaded1?.shiftDurationProvenance, "legacy_unknown");
    assert.deepEqual(reloaded2, reloaded1);
  }

  // 带显式 rotationSelection 同时显式声明 legacy_unknown 时，即使结果本身为 [18, 6] 歧义形状或严格带键校验返回 null（如 partial16_8 / 不匹配时长）也无法在 V5 无损往返，
  // 必须在写入前拒绝并保持已有 JSON 与 WeakMap 原封不动
  for (const explicitRejectCase of [
    {
      result: ambiguous18_6,
      rotationSelection: "custom_zb_18_6",
      field: "replacementShiftDurationProvenance" as const,
    },
    {
      result: ambiguous18_6,
      rotationSelection: "custom_zb_18_6",
      field: "shiftDurationProvenance" as const,
    },
    {
      result: complete16_8,
      rotationSelection: "custom_zb_16_8",
      field: "replacementShiftDurationProvenance" as const,
    },
    {
      result: partial16_8,
      rotationSelection: "custom_zb_16_8",
      field: "replacementShiftDurationProvenance" as const,
    },
    {
      result: partial16_8,
      rotationSelection: "custom_zb_16_8",
      field: "shiftDurationProvenance" as const,
    },
    {
      result: complete16_8,
      rotationSelection: "custom_zb_18_6",
      field: "replacementShiftDurationProvenance" as const,
    },
    {
      result: named24_24,
      rotationSelection: "main_backup_24_24",
      field: "replacementShiftDurationProvenance" as const,
    },
    {
      result: auto16_8 as unknown as PublicPlanData,
      rotationSelection: "auto_16_8",
      field: "replacementShiftDurationProvenance" as const,
    },
  ]) {
    const storage = new MemoryStorage();
    persistSession(storage, {
      ...baseInput,
      result: partial16_8,
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);
    const beforeRejectRaw = storage.getItem(SESSION_KEY_V5);
    assert.ok(beforeRejectRaw);

    assert.throws(() => persistSession(storage, {
      ...baseInput,
      rotationSelection: explicitRejectCase.rotationSelection,
      result: explicitRejectCase.result,
      [explicitRejectCase.field]: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), beforeRejectRaw);
  }

  // 即使 partial16_8 引用已以 legacy_unknown 存入 WeakMap，带显式选择键 + 显式 legacy_unknown 拒收后也不得污染原 JSON 或 WeakMap；
  // 而仅继承 legacy_unknown 的普通带键保存仍保留严格带键校验（丢弃不匹配的 partial16_8 为 result: null）
  {
    const storage = new MemoryStorage();
    const savedPartialLegacy = persistSession(storage, {
      ...baseInput,
      result: structuredClone(partial16_8),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);
    const loadedPartialLegacy = loadPersistedSession(storage, now);
    assert.ok(loadedPartialLegacy?.result);
    assert.equal(loadedPartialLegacy.shiftDurationProvenance, "legacy_unknown");
    const beforeRejectRaw = storage.getItem(SESSION_KEY_V5);
    assert.ok(beforeRejectRaw);

    assert.throws(() => persistSession(storage, {
      ...loadedPartialLegacy,
      rotationSelection: "custom_zb_16_8",
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), beforeRejectRaw);

    // 确认 WeakMap 未受拒收污染：随后无键重存仍保留 legacy_unknown
    const resavedUnkeyed = persistSession(storage, {
      ...baseInput,
      result: loadedPartialLegacy.result,
      activeShift: 0,
    }, now);
    assert.equal(resavedUnkeyed.shiftDurationProvenance, "legacy_unknown");
    assert.equal(savedPartialLegacy.shiftDurationProvenance, "legacy_unknown");

    // 仅继承未知来源（未显式声明 legacy_unknown）+ 不匹配的带键保存仍走严格校验置 null
    const strictPartialSelected = persistSession(storage, {
      ...loadedPartialLegacy,
      rotationSelection: "custom_zb_16_8",
    }, now);
    assert.equal(strictPartialSelected.rotationSelection, "custom_zb_16_8");
    assert.equal(strictPartialSelected.result, null);
    assert.equal(loadPersistedSession(storage, now)?.result, null);
  }

  // 从 original 会话展开并主动将 shiftDurationProvenance 覆写为 legacy_unknown 同时带显式 selection 同样必须拒绝
  {
    const storage = new MemoryStorage();
    const savedOriginal = persistSession(storage, {
      ...baseInput,
      result: structuredClone(ambiguous18_6),
      shiftDurationProvenance: "original",
    }, now);
    const beforeOverrideRejectRaw = storage.getItem(SESSION_KEY_V5);
    assert.throws(() => persistSession(storage, {
      ...savedOriginal,
      rotationSelection: "custom_zb_18_6",
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), beforeOverrideRejectRaw);
  }

  // 对比正例：从旧会话加载的 legacy_unknown 结果（未在本轮显式声明 legacy_unknown）随后正常选键仍应放行，
  // 且保存返回值 saved.result 与 V5 重读结果 reloaded.result 后续无键重存及再重载行为必须 100% 一致
  for (const selectionMode of ["result_only", "spread_inherited"] as const) {
    const storage = new MemoryStorage();
    persistSession(storage, {
      ...baseInput,
      result: structuredClone(ambiguous18_6),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);
    const loadedLegacy = loadPersistedSession(storage, now);
    assert.equal(loadedLegacy?.shiftDurationProvenance, "legacy_unknown");
    const savedAfterSelection = persistSession(
      storage,
      selectionMode === "result_only"
        ? {
            ...baseInput,
            rotationSelection: "custom_zb_18_6",
            result: loadedLegacy!.result,
          }
        : {
            ...loadedLegacy!,
            rotationSelection: "custom_zb_18_6",
          },
      now,
    );
    assert.equal(savedAfterSelection.rotationSelection, "custom_zb_18_6");
    assert.equal(savedAfterSelection.inferredShiftDurations, undefined);
    assert.equal(savedAfterSelection.shiftDurationProvenance, undefined);
    assert.ok(savedAfterSelection.result);
    assert.equal("inferredShiftDurations" in savedAfterSelection.result, false);
    assert.equal("shiftDurationProvenance" in savedAfterSelection.result, false);
    assert.equal(Object.getOwnPropertySymbols(savedAfterSelection.result).length, 0);

    const reloadedSelected = loadPersistedSession(storage, now);
    assert.equal(reloadedSelected?.rotationSelection, "custom_zb_18_6");
    assert.equal(reloadedSelected?.inferredShiftDurations, undefined);
    assert.equal(reloadedSelected?.shiftDurationProvenance, undefined);
    assert.equal(reloadedSelected?.result?.diagnosticId, "allow-legacy-unknown-18-6");
    assert.ok(reloadedSelected?.result);
    assert.equal("inferredShiftDurations" in reloadedSelected.result, false);
    assert.equal("shiftDurationProvenance" in reloadedSelected.result, false);
    assert.equal(Object.getOwnPropertySymbols(reloadedSelected.result).length, 0);

    // 成对比较：1) 仅传 result 无键重存；2) 展开会话并去掉 rotationSelection 无键重存
    const savedPathStorage = new MemoryStorage();
    const resavedFromSavedResult = persistSession(savedPathStorage, {
      ...baseInput,
      result: savedAfterSelection.result,
      activeShift: 1,
    }, now);
    const reloadedPathStorage = new MemoryStorage();
    const resavedFromReloadedResult = persistSession(reloadedPathStorage, {
      ...baseInput,
      result: reloadedSelected.result,
      activeShift: 1,
    }, now);

    assert.equal(resavedFromSavedResult.rotationSelection, undefined);
    assert.equal(resavedFromSavedResult.inferredShiftDurations, false);
    assert.equal(resavedFromSavedResult.shiftDurationProvenance, "original");
    assert.equal(resavedFromReloadedResult.rotationSelection, resavedFromSavedResult.rotationSelection);
    assert.equal(resavedFromReloadedResult.inferredShiftDurations, resavedFromSavedResult.inferredShiftDurations);
    assert.equal(resavedFromReloadedResult.shiftDurationProvenance, resavedFromSavedResult.shiftDurationProvenance);

    const storedFromSaved = JSON.parse(savedPathStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    const storedFromReloaded = JSON.parse(reloadedPathStorage.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal(storedFromSaved.inferredShiftDurations, false);
    assert.equal(storedFromReloaded.inferredShiftDurations, false);
    assert.equal("rotationSelection" in storedFromSaved, false);
    assert.equal("rotationSelection" in storedFromReloaded, false);
    assert.equal("shiftDurationProvenance" in storedFromSaved, false);
    assert.equal("shiftDurationProvenance" in storedFromReloaded, false);

    const finalFromSaved = loadPersistedSession(savedPathStorage, now);
    const finalFromReloaded = loadPersistedSession(reloadedPathStorage, now);
    assert.equal(finalFromSaved?.activeShift, 1);
    assert.equal(finalFromSaved?.rotationSelection, "custom_zb_18_6");
    assert.equal(finalFromSaved?.inferredShiftDurations, undefined);
    assert.equal(finalFromSaved?.shiftDurationProvenance, undefined);
    assert.deepEqual(finalFromReloaded, finalFromSaved);

    const savedSpreadStorage = new MemoryStorage();
    const resavedFromSavedSpread = persistSession(savedSpreadStorage, {
      ...savedAfterSelection,
      rotationSelection: undefined,
      activeShift: 1,
    }, now);
    const reloadedSpreadStorage = new MemoryStorage();
    const resavedFromReloadedSpread = persistSession(reloadedSpreadStorage, {
      ...reloadedSelected,
      rotationSelection: undefined,
      activeShift: 1,
    }, now);
    assert.equal(resavedFromSavedSpread.inferredShiftDurations, false);
    assert.equal(resavedFromSavedSpread.shiftDurationProvenance, "original");
    assert.equal(resavedFromReloadedSpread.inferredShiftDurations, resavedFromSavedSpread.inferredShiftDurations);
    assert.equal(resavedFromReloadedSpread.shiftDurationProvenance, resavedFromSavedSpread.shiftDurationProvenance);
    assert.deepEqual(loadPersistedSession(reloadedSpreadStorage, now), loadPersistedSession(savedSpreadStorage, now));
    assert.equal(loadPersistedSession(savedSpreadStorage, now)?.rotationSelection, "custom_zb_18_6");
  }
});

test("explicit legacy_unknown on parsed stored V5 JSON with boolean inferredShiftDurations is rejected without modifying stored JSON", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const baseInput = {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample" as const,
    layoutDirty: false,
    layoutSource: "local" as const,
    rotationProfile: "abc_12_6_6" as const,
    customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    fiammettaEnabled: false,
    activeShift: 0,
  };

  const partial16_8 = structuredClone(resultWithShifts(2, "generic_main_backup"));
  partial16_8.diagnosticId = "raw-v5-partial-16-8";
  partial16_8.rotation.shifts[0]!.duration_hours = 16;
  partial16_8.rotation.shifts[1]!.duration_hours = 8;
  partial16_8.maa.plans = partial16_8.maa.plans.slice(0, 1);

  const ambiguous18_6 = structuredClone(resultWithShifts(2, "generic_main_backup"));
  ambiguous18_6.diagnosticId = "raw-v5-ambiguous-18-6";
  ambiguous18_6.rotation.shifts[0]!.duration_hours = 18;
  ambiguous18_6.rotation.shifts[1]!.duration_hours = 6;

  // 1. 存储 V5 JSON 带 inferredShiftDurations: false（序列化的 JSON 不含 shiftDurationProvenance / Symbol）：
  //    从实际存储 JSON 字符串解析展开 + 显式 shiftDurationProvenance: "legacy_unknown"（带键或不带键）均必须拒收且原 JSON 一字节不变
  {
    const storage = new MemoryStorage();
    persistSession(storage, {
      ...baseInput,
      result: structuredClone(partial16_8),
    }, now);
    const storedRawBefore = storage.getItem(SESSION_KEY_V5);
    assert.ok(storedRawBefore);
    const parsedStored = JSON.parse(storedRawBefore) as Record<string, unknown>;
    assert.equal(parsedStored.inferredShiftDurations, false);
    assert.equal("shiftDurationProvenance" in parsedStored, false);

    assert.throws(() => persistSession(storage, {
      ...(parsedStored as unknown as Parameters<typeof persistSession>[1]),
      rotationSelection: "custom_zb_16_8",
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), storedRawBefore);

    assert.throws(() => persistSession(storage, {
      ...(parsedStored as unknown as Parameters<typeof persistSession>[1]),
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), storedRawBefore);

    // 若同时显式提供更高优先级的 replacementShiftDurationProvenance，则以 replacement 为准正常落盘
    const overridden = persistSession(storage, {
      ...(parsedStored as unknown as Parameters<typeof persistSession>[1]),
      rotationSelection: "custom_zb_18_6",
      result: structuredClone(ambiguous18_6),
      shiftDurationProvenance: "legacy_unknown",
      replacementShiftDurationProvenance: "original",
    }, now);
    assert.equal(overridden.rotationSelection, "custom_zb_18_6");
    assert.equal(overridden.result?.diagnosticId, "raw-v5-ambiguous-18-6");
    assert.equal(loadPersistedSession(storage, now)?.rotationSelection, "custom_zb_18_6");
  }

  // 2. 存储 V5 JSON 或直接输入带 inferredShiftDurations: true + shiftDurationProvenance: "legacy_unknown" 的冲突声明同样必须拒收且原 JSON 不变
  {
    const storage = new MemoryStorage();
    persistSession(storage, {
      ...baseInput,
      result: structuredClone(ambiguous18_6),
      inferredShiftDurations: true,
    }, now);
    const storedRawBefore = storage.getItem(SESSION_KEY_V5);
    assert.ok(storedRawBefore);
    const parsedStoredTrue = JSON.parse(storedRawBefore) as Record<string, unknown>;
    assert.equal(parsedStoredTrue.inferredShiftDurations, true);
    assert.equal("shiftDurationProvenance" in parsedStoredTrue, false);

    assert.throws(() => persistSession(storage, {
      ...(parsedStoredTrue as unknown as Parameters<typeof persistSession>[1]),
      rotationSelection: "custom_zb_18_6",
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), storedRawBefore);

    assert.throws(() => persistSession(storage, {
      ...(parsedStoredTrue as unknown as Parameters<typeof persistSession>[1]),
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), storedRawBefore);

    assert.throws(() => persistSession(storage, {
      ...baseInput,
      result: structuredClone(partial16_8),
      rotationSelection: "custom_zb_16_8",
      inferredShiftDurations: true,
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storage.getItem(SESSION_KEY_V5), storedRawBefore);
  }

  // 3. 无选择键且非空输入归一化返回 null（如 rotationProfile: "auto" + 定时 [18, 6]）：
  //    真实解析 V5 JSON 带 inferredShiftDurations: false/true + 显式 shiftDurationProvenance: "legacy_unknown"
  //    均必须拒收并保持原 JSON 一字节不变；传入更高优先级 replacementShiftDurationProvenance: "original" 仍走正常归一化逻辑
  {
    const storageFalse = new MemoryStorage();
    persistSession(storageFalse, {
      ...baseInput,
      result: structuredClone(ambiguous18_6),
    }, now);
    const storedFalseRawBefore = storageFalse.getItem(SESSION_KEY_V5);
    assert.ok(storedFalseRawBefore);
    const parsedFalseNoSelection = JSON.parse(storedFalseRawBefore) as Record<string, unknown>;
    assert.equal("rotationSelection" in parsedFalseNoSelection, false);
    assert.equal(parsedFalseNoSelection.inferredShiftDurations, false);
    assert.equal("shiftDurationProvenance" in parsedFalseNoSelection, false);

    assert.throws(() => persistSession(storageFalse, {
      ...(parsedFalseNoSelection as unknown as Parameters<typeof persistSession>[1]),
      rotationProfile: "auto",
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageFalse.getItem(SESSION_KEY_V5), storedFalseRawBefore);

    // 3a. 最高优先级 replacementShiftDurationProvenance: "legacy_unknown" 在归一化返回 null 时同样必须拒收
    assert.throws(() => persistSession(storageFalse, {
      ...(parsedFalseNoSelection as unknown as Parameters<typeof persistSession>[1]),
      rotationProfile: "auto",
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageFalse.getItem(SESSION_KEY_V5), storedFalseRawBefore);

    assert.throws(() => persistSession(storageFalse, {
      ...(parsedFalseNoSelection as unknown as Parameters<typeof persistSession>[1]),
      rotationProfile: "auto",
      shiftDurationProvenance: "legacy_unknown",
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageFalse.getItem(SESSION_KEY_V5), storedFalseRawBefore);

    // 3b. 直接构造无 inferredShiftDurations 字段输入 + 显式 shiftDurationProvenance/replacementShiftDurationProvenance: "legacy_unknown" 同样必须拒收
    assert.throws(() => persistSession(storageFalse, {
      ...baseInput,
      rotationProfile: "auto",
      result: structuredClone(ambiguous18_6),
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageFalse.getItem(SESSION_KEY_V5), storedFalseRawBefore);

    assert.throws(() => persistSession(storageFalse, {
      ...baseInput,
      rotationProfile: "auto",
      result: structuredClone(ambiguous18_6),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageFalse.getItem(SESSION_KEY_V5), storedFalseRawBefore);

    const normalizedFalseWithReplacement = persistSession(storageFalse, {
      ...(parsedFalseNoSelection as unknown as Parameters<typeof persistSession>[1]),
      rotationProfile: "auto",
      shiftDurationProvenance: "legacy_unknown",
      replacementShiftDurationProvenance: "original",
    }, now);
    assert.equal(normalizedFalseWithReplacement.result, null);
    assert.equal(normalizedFalseWithReplacement.inferredShiftDurations, undefined);
    assert.equal(normalizedFalseWithReplacement.shiftDurationProvenance, undefined);
    assert.equal(loadPersistedSession(storageFalse, now)?.result, null);

    const storageTrue = new MemoryStorage();
    persistSession(storageTrue, {
      ...baseInput,
      rotationProfile: "auto",
      rotationSelection: "custom_zb_18_6",
      inferredShiftDurations: true,
      result: structuredClone(ambiguous18_6),
    }, now);
    const storedTrueRawBefore = storageTrue.getItem(SESSION_KEY_V5);
    assert.ok(storedTrueRawBefore);
    const parsedTrueWithoutSelection = JSON.parse(storedTrueRawBefore) as Record<string, unknown>;
    delete parsedTrueWithoutSelection.rotationSelection;
    assert.equal(parsedTrueWithoutSelection.rotationProfile, "auto");
    assert.equal(parsedTrueWithoutSelection.inferredShiftDurations, true);
    assert.equal("shiftDurationProvenance" in parsedTrueWithoutSelection, false);

    assert.throws(() => persistSession(storageTrue, {
      ...(parsedTrueWithoutSelection as unknown as Parameters<typeof persistSession>[1]),
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageTrue.getItem(SESSION_KEY_V5), storedTrueRawBefore);

    assert.throws(() => persistSession(storageTrue, {
      ...(parsedTrueWithoutSelection as unknown as Parameters<typeof persistSession>[1]),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageTrue.getItem(SESSION_KEY_V5), storedTrueRawBefore);

    const normalizedTrueWithReplacement = persistSession(storageTrue, {
      ...(parsedTrueWithoutSelection as unknown as Parameters<typeof persistSession>[1]),
      shiftDurationProvenance: "legacy_unknown",
      replacementShiftDurationProvenance: "original",
    }, now);
    assert.equal(normalizedTrueWithReplacement.result, null);
    assert.equal(normalizedTrueWithReplacement.inferredShiftDurations, undefined);
    assert.equal(normalizedTrueWithReplacement.shiftDurationProvenance, undefined);
    assert.equal(loadPersistedSession(storageTrue, now)?.result, null);

    // 3c. 无 inferredShiftDurations 字段的历史 V5 JSON 解析展开 + 显式 shiftDurationProvenance: "legacy_unknown" 同样必须拒收，
    //     而仅继承加载的 legacy_unknown（{ ...loadedLegacy, rotationProfile: "auto" }）仍正常归一化为 null
    const storageMissingInferred = new MemoryStorage();
    persistSession(storageMissingInferred, {
      ...baseInput,
      result: structuredClone(ambiguous18_6),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);
    const storedMissingInferredRawBefore = storageMissingInferred.getItem(SESSION_KEY_V5);
    assert.ok(storedMissingInferredRawBefore);
    const parsedMissingInferred = JSON.parse(storedMissingInferredRawBefore) as Record<string, unknown>;
    assert.equal("inferredShiftDurations" in parsedMissingInferred, false);
    assert.equal("shiftDurationProvenance" in parsedMissingInferred, false);

    assert.throws(() => persistSession(storageMissingInferred, {
      ...(parsedMissingInferred as unknown as Parameters<typeof persistSession>[1]),
      rotationProfile: "auto",
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageMissingInferred.getItem(SESSION_KEY_V5), storedMissingInferredRawBefore);

    const loadedLegacyForAuto = loadPersistedSession(storageMissingInferred, now);
    assert.ok(loadedLegacyForAuto?.result);
    assert.equal(loadedLegacyForAuto.shiftDurationProvenance, "legacy_unknown");
    const normalizedInheritedLegacy = persistSession(storageMissingInferred, {
      ...loadedLegacyForAuto,
      rotationProfile: "auto",
    }, now);
    assert.equal(normalizedInheritedLegacy.result, null);
    assert.equal(normalizedInheritedLegacy.shiftDurationProvenance, undefined);
    assert.equal(loadPersistedSession(storageMissingInferred, now)?.result, null);

    // 3d. 展开 loadedInferred（didOverrideSpreadProvenanceOnly 清空 effectiveInputInferred 为 undefined）并覆写 shiftDurationProvenance: "legacy_unknown" 必须拒收
    const storageLoadedInferred = new MemoryStorage();
    persistSession(storageLoadedInferred, {
      ...baseInput,
      result: structuredClone(ambiguous18_6),
      inferredShiftDurations: true,
    }, now);
    const loadedInferred = loadPersistedSession(storageLoadedInferred, now);
    assert.ok(loadedInferred?.result);
    assert.equal(loadedInferred.inferredShiftDurations, true);
    assert.equal(loadedInferred.shiftDurationProvenance, "inferred");
    const storedInferredRawBefore = storageLoadedInferred.getItem(SESSION_KEY_V5);
    assert.ok(storedInferredRawBefore);

    assert.throws(() => persistSession(storageLoadedInferred, {
      ...loadedInferred,
      rotationProfile: "auto",
      shiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageLoadedInferred.getItem(SESSION_KEY_V5), storedInferredRawBefore);

    assert.throws(() => persistSession(storageLoadedInferred, {
      ...loadedInferred,
      rotationProfile: "auto",
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now), /legacy_unknown/);
    assert.equal(storageLoadedInferred.getItem(SESSION_KEY_V5), storedInferredRawBefore);
  }
});

test("normal key selection in storage B isolates provenance from storage A input reference while explicit overrides update input reference", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const baseInput = {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample" as const,
    layoutDirty: false,
    layoutSource: "local" as const,
    rotationProfile: "abc_12_6_6" as const,
    customRotation: { topology: "main_backup" as const, hours: [12, 12] },
    fiammettaEnabled: false,
    activeShift: 0,
  };

  const makeAmbiguous18_6 = (diagnosticId: string) => {
    const result18_6 = structuredClone(resultWithShifts(2, "generic_main_backup"));
    result18_6.diagnosticId = diagnosticId;
    result18_6.rotation.shifts[0]!.duration_hours = 18;
    result18_6.rotation.shifts[1]!.duration_hours = 6;
    return result18_6;
  };

  // 1. 独立存储 A/B 隔离：A 加载 legacy_unknown 结果 B 后，在 B 带键保存（不显式覆写来源）绝不回写覆盖 B 在 WeakMap 中的来源
  for (const selectionMode of ["result_only", "spread_inherited"] as const) {
    const storageA = new MemoryStorage();
    persistSession(storageA, {
      ...baseInput,
      result: makeAmbiguous18_6(`isolated-a-b-${selectionMode}`),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);

    const loadedA = loadPersistedSession(storageA, now);
    assert.ok(loadedA?.result);
    assert.equal(loadedA.shiftDurationProvenance, "legacy_unknown");
    const beforeRawA = storageA.getItem(SESSION_KEY_V5);
    assert.ok(beforeRawA);
    const sharedInputRef = loadedA.result;

    const storageB = new MemoryStorage();
    const savedB = persistSession(
      storageB,
      selectionMode === "result_only"
        ? {
            ...baseInput,
            rotationSelection: "custom_zb_18_6",
            result: sharedInputRef,
          }
        : {
            ...loadedA,
            rotationSelection: "custom_zb_18_6",
          },
      now,
    );
    assert.equal(storageA.getItem(SESSION_KEY_V5), beforeRawA);
    assert.equal(savedB.rotationSelection, "custom_zb_18_6");
    assert.equal(savedB.inferredShiftDurations, undefined);
    assert.equal(savedB.shiftDurationProvenance, undefined);
    assert.ok(savedB.result);
    assert.notEqual(savedB.result, sharedInputRef);
    assert.equal("inferredShiftDurations" in savedB.result, false);
    assert.equal("shiftDurationProvenance" in savedB.result, false);
    assert.equal(Object.getOwnPropertySymbols(savedB.result).length, 0);

    const reloadedB = loadPersistedSession(storageB, now);
    assert.ok(reloadedB?.result);
    assert.equal(reloadedB.rotationSelection, "custom_zb_18_6");
    assert.equal("inferredShiftDurations" in reloadedB.result, false);
    assert.equal("shiftDurationProvenance" in reloadedB.result, false);
    assert.equal(Object.getOwnPropertySymbols(reloadedB.result).length, 0);

    // B 的 savedB.result 与 reloadedB.result 无键重存均写入 inferredShiftDurations: false 并恢复 custom_zb_18_6
    const storageBSavedCheck = new MemoryStorage();
    const resavedFromSavedB = persistSession(storageBSavedCheck, {
      ...baseInput,
      result: savedB.result,
      activeShift: 1,
    }, now);
    const storageBReloadedCheck = new MemoryStorage();
    const resavedFromReloadedB = persistSession(storageBReloadedCheck, {
      ...baseInput,
      result: reloadedB.result,
      activeShift: 1,
    }, now);
    assert.equal(resavedFromSavedB.inferredShiftDurations, false);
    assert.equal(resavedFromSavedB.shiftDurationProvenance, "original");
    assert.equal(resavedFromReloadedB.inferredShiftDurations, false);
    assert.equal(resavedFromReloadedB.shiftDurationProvenance, "original");
    assert.equal(
      (JSON.parse(storageBSavedCheck.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>).inferredShiftDurations,
      false,
    );
    assert.equal(
      (JSON.parse(storageBReloadedCheck.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>).inferredShiftDurations,
      false,
    );
    assert.equal(loadPersistedSession(storageBSavedCheck, now)?.rotationSelection, "custom_zb_18_6");
    assert.equal(loadPersistedSession(storageBReloadedCheck, now)?.rotationSelection, "custom_zb_18_6");

    // A 未选键：用原 loadedA.result 无键重存回 A，必须仍然保持 legacy_unknown 且无选择键
    const resavedA = persistSession(storageA, {
      ...baseInput,
      result: sharedInputRef,
      activeShift: 1,
    }, now);
    assert.equal(resavedA.rotationSelection, undefined);
    assert.equal(resavedA.inferredShiftDurations, undefined);
    assert.equal(resavedA.shiftDurationProvenance, "legacy_unknown");
    const storedAAfterResave = JSON.parse(storageA.getItem(SESSION_KEY_V5) ?? "{}") as Record<string, unknown>;
    assert.equal("inferredShiftDurations" in storedAAfterResave, false);
    assert.equal("rotationSelection" in storedAAfterResave, false);
    assert.equal("shiftDurationProvenance" in storedAAfterResave, false);
    const reloadedA = loadPersistedSession(storageA, now);
    assert.equal(reloadedA?.activeShift, 1);
    assert.equal(reloadedA?.rotationSelection, undefined);
    assert.equal(reloadedA?.inferredShiftDurations, undefined);
    assert.equal(reloadedA?.shiftDurationProvenance, "legacy_unknown");
  }

  // 2. 显式覆写来源（replacementShiftDurationProvenance 或显式非继承 shiftDurationProvenance）时，仍保留更新 input.result 引用的既有行为
  for (const overrideMode of ["replacement", "explicit_non_inherited"] as const) {
    const storageA = new MemoryStorage();
    persistSession(storageA, {
      ...baseInput,
      result: makeAmbiguous18_6(`explicit-override-${overrideMode}`),
      replacementShiftDurationProvenance: "legacy_unknown",
    }, now);
    const loadedA = loadPersistedSession(storageA, now);
    assert.ok(loadedA?.result);
    assert.equal(loadedA.shiftDurationProvenance, "legacy_unknown");

    const storageB = new MemoryStorage();
    persistSession(
      storageB,
      overrideMode === "replacement"
        ? {
            ...baseInput,
            rotationSelection: "custom_zb_18_6",
            result: loadedA.result,
            replacementShiftDurationProvenance: "original",
          }
        : {
            ...loadedA,
            rotationSelection: "custom_zb_18_6",
            shiftDurationProvenance: "original",
          },
      now,
    );

    const followUpStorage = new MemoryStorage();
    const resavedRef = persistSession(followUpStorage, {
      ...baseInput,
      result: loadedA.result,
      activeShift: 1,
    }, now);
    assert.equal(resavedRef.inferredShiftDurations, false);
    assert.equal(resavedRef.shiftDurationProvenance, "original");
    assert.equal(loadPersistedSession(followUpStorage, now)?.rotationSelection, "custom_zb_18_6");
  }
});
