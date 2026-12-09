import assert from "node:assert/strict";
import test from "node:test";

import type { ContractScheduleModel, TimedRotationProfile } from "@riic/contracts/solver-http";
import type { BaseBlueprint, PublicPlanData, RotationProfile } from "./types.ts";
import { defaultRecycleRoom, normalizeRecycleRoomInLayout } from "./blueprint.ts";
import { DEFAULT_ROTATION_PROFILE, rotationDurations } from "./rotation-settings.ts";
import {
  applyLocalLayoutPatch,
  clearLocalProductData,
  loadPersistedSession,
  normalizePersistedPlanData,
  persistSession,
  resolveRestoredSessionAssets,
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
  removedKeys: string[] = [];

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) throw new DOMException("Quota exceeded", "QuotaExceededError");
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.removedKeys.push(key);
    this.values.delete(key);
  }
}

const layout = {
  template: "243",
  drone_cap: 235,
  scenario: {},
  rooms: [{ id: "control", kind: "control_center" as const, level: 5 }],
};
const recycleRoom = { id: "recycle", kind: "recycle", level: 3 } as const;
const layoutWithRecycle = { ...layout, rooms: [...layout.rooms, recycleRoom] };
const operbox = [{ id: "char_1", name: "测试干员", elite: 2, level: 90, own: true, potential: 1, rarity: 6 }];

function makeV2Schedule(
  count: number,
  rotationProfile: RotationProfile = DEFAULT_ROTATION_PROFILE,
  durationsOverride?: number[],
): ContractScheduleModel {
  const presetDurations = rotationDurations(rotationProfile);
  const durations = durationsOverride
    ?? (presetDurations.length === count
      ? presetDurations
      : count === 4
        ? [8, 8, 4, 4]
        : count === 1
          ? [24]
          : Array.from({ length: count }, () => 12));
  const isAuto = rotationProfile === "auto";
  return {
    profile_key: rotationProfile,
    rotation_mode: isAuto ? "auto_rotation" : "timed",
    execution_complete: !isAuto,
    daily_is_estimate: isAuto,
    ...(isAuto
      ? {
          auto_metadata: {
            complete: true,
            constant_dorm_support: [],
            fiammetta: {
              available: false,
              enabled: false,
              exchanges: [],
              priority: [],
              recovery_per_hour: 0,
              service_period_hours: 24,
              targets: [],
            },
            mode: "auto_rotation",
            timing: {
              shift_hours: [durations[0] ?? 24, durations[1] ?? 24] as [number, number],
            },
          },
        }
      : {}),
    daily: {
      manufacture: 2,
      power: 3,
      trade: 1,
      production: {
        battle_records: 20000,
        lmd: 30000,
        originium_shards: 0,
        orundum: 0,
        pure_gold: 40000,
      },
    },
    drone_accounting: {
      per_shift: [],
      total_battle_records_per_day: 0,
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
    },
    shifts: Array.from({ length: count }, (_, index) => ({
      index,
      duration_hours: durations[index] ?? 12,
      active_teams: ["alpha"],
      resting_team: "beta",
      efficiencies: {
        manufacture_efficiency: 1.5,
        power_efficiency: 1.1,
        trade_efficiency: 1.2,
        weighted_manufacture: 0.75,
        weighted_power: 0.55,
        weighted_trade: 0.6,
      },
      events: {},
      rooms: [
        {
          room_id: "control",
          facility: "control_center",
          level: 5,
          slots: [{ operator: "阿米娅" }],
          candidates: ["凯尔希", "B"],
        },
      ],
    })),
  };
}

function makeV2Result(
  count = 3,
  rotationProfile: RotationProfile = DEFAULT_ROTATION_PROFILE,
  durationsOverride?: number[],
): PublicPlanData {
  const profileRot: TimedRotationProfile =
    rotationProfile === "auto" ? "main_backup_24_24" : rotationProfile;
  return {
    contractVersion: 2,
    schedule: makeV2Schedule(count, rotationProfile, durationsOverride),
    profile: {
      schema_version: 2,
      rotation_profile: profileRot,
      layout_label: "243",
      operbox_label: "示例",
      baseline_label: "产品推荐基准",
      summary: {
        manufacture_pool_ready: 1,
        owned: 1,
        tier_up_owned: 1,
        trade_pool_ready: 1,
      },
      domains: [],
      rotation: {
        daily_manufacture_efficiency: 2,
        daily_power_efficiency: 3,
        daily_trade_efficiency: 1,
      },
      baseline_rotation: {
        daily_manufacture_efficiency: 2,
        daily_power_efficiency: 3,
        daily_trade_efficiency: 1,
      },
      actions: [],
      flags: [],
      narration_hints: [],
    },
    trainingAdvice: {
      schema_version: 2,
      context: {},
      newbie_section_status: "complete",
      incomplete_newbie: [],
      combinations: [],
      recommendations: [],
    },
    durationMs: 10,
    diagnosticId: "diag",
    debug: { command: "must be removed", stdout: "secret" },
  };
}

test("v5 persistence stores source, expiry metadata, and strips debug fields", () => {
  const storage = new MemoryStorage();
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const result = makeV2Result(3, DEFAULT_ROTATION_PROFILE);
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
  assert.equal(saved.result?.contractVersion, 2);
  assert.deepEqual(saved.result?.trainingAdvice, result.trainingAdvice);
  assert.equal(saved.layoutSource, "local");
  assert.deepEqual(saved.localLayoutBackup, layout);
  const reloaded = loadPersistedSession(storage, now);
  assert.deepEqual(reloaded?.localLayoutBackup, layoutWithRecycle);
  assert.deepEqual(reloaded?.result?.schedule.shifts[0]?.rooms[0]?.candidates, ["凯尔希", "B"]);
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

test("P0: v5 and legacy sessions with valid assets and retired legacy result keep all assets without removing SESSION_KEY_V5", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const legacyDualTrackResult = {
    profile: { schema_version: 4, rotation_profile: "abc_12_6_6" },
    maa: { title: "排班", plans: [{ name: "班次 1", rooms: {} }] },
    rotation: { profile: "abc_12_6_6", shifts: [], daily: { trade: 1, manufacture: 2, power: 3 } },
    durationMs: 10,
    diagnosticId: "legacy-diag",
  };
  const backupLayout = {
    template: "252",
    drone_cap: 235,
    scenario: {},
    rooms: [{ id: "control", kind: "control_center" as const, level: 4 }],
  };

  const storageV5 = new MemoryStorage();
  storageV5.setItem(SESSION_KEY_V5, JSON.stringify({
    version: 5,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "box.json",
    boxSource: "maa",
    layoutDirty: true,
    layoutSource: "local",
    localLayoutBackup: backupLayout,
    rotationProfile: "main_backup_12_12",
    rotationSelection: "custom_zb_16_8",
    customRotation: { topology: "main_backup", hours: [16, 8] },
    fiammettaEnabled: true,
    result: legacyDualTrackResult,
    activeShift: 1,
  }));

  const restored = loadPersistedSession(storageV5, now);
  assert.ok(restored);
  assert.equal(storageV5.removedKeys.includes(SESSION_KEY_V5), false);
  assert.ok(storageV5.getItem(SESSION_KEY_V5));
  assert.deepEqual(restored.layout, layoutWithRecycle);
  assert.deepEqual(restored.operbox, operbox);
  assert.deepEqual(restored.localLayoutBackup, { ...backupLayout, rooms: [...backupLayout.rooms, recycleRoom] });
  assert.equal(restored.rotationSelection, "custom_zb_16_8");
  assert.deepEqual(restored.customRotation, { topology: "main_backup", hours: [16, 8] });
  assert.equal(restored.fiammettaEnabled, true);
  assert.equal(restored.result, null);
  assert.equal(restored.activeShift, 0);
  assert.equal(restored.legacyResultRejected, true);
  assert.equal("legacyResultRejected" in JSON.parse(storageV5.getItem(SESSION_KEY_V5)!), false);

  // Even if storage is read-only / over quota, valid assets & legacyResultRejected still load cleanly
  const readOnlyStorage = new MemoryStorage();
  readOnlyStorage.setItem(SESSION_KEY_V5, JSON.stringify({
    version: 5,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    presetLabel: "243",
    layout,
    operbox,
    boxSource: "maa",
    result: legacyDualTrackResult,
  }));
  readOnlyStorage.failWrites = true;
  const restoredReadOnly = loadPersistedSession(readOnlyStorage, now);
  assert.deepEqual(restoredReadOnly?.operbox, operbox);
  assert.equal(restoredReadOnly?.result, null);
  assert.equal(restoredReadOnly?.legacyResultRejected, true);
  assert.equal(readOnlyStorage.removedKeys.includes(SESSION_KEY_V5), false);

  // Legacy v2/v3/v4 migration also preserves assets while stripping retired dual-track results
  for (const legacyKey of [SESSION_KEY_V2, SESSION_KEY_V3, SESSION_KEY_V4]) {
    const storageLegacy = new MemoryStorage();
    storageLegacy.setItem(legacyKey, JSON.stringify({
      preset: { label: "243" },
      layout,
      operbox,
      fileName: "box.json",
      boxSource: "maa",
      result: legacyDualTrackResult,
      activeShift: 1,
    }));
    const migrated = loadPersistedSession(storageLegacy, now);
    assert.equal(migrated?.version, 5);
    assert.deepEqual(migrated?.layout, layoutWithRecycle);
    assert.deepEqual(migrated?.operbox, operbox);
    assert.equal(migrated?.result, null);
    assert.equal(migrated?.legacyResultRejected, true);
    assert.equal(storageLegacy.getItem(legacyKey), null);
    assert.ok(storageLegacy.getItem(SESSION_KEY_V5));
  }
});

test("v2 through v5 restore missing and legacy recycling rooms without losing player assets", () => {
  const layoutWithRecipe: BaseBlueprint = {
    ...layout,
    scenario: { initial_global: { monster_cuisine: 2 } },
    rooms: [...layout.rooms, { id: "factory_1", kind: "factory", level: 3, product: { factory: { recipe: "battle_record" } } }],
  };
  const storageKeys = [SESSION_KEY_V2, SESSION_KEY_V3, SESSION_KEY_V4, SESSION_KEY_V5];
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  for (const [index, key] of storageKeys.entries()) {
    for (const legacyId of [undefined, "recycling_station", "recycling"]) {
      const storage = new MemoryStorage();
      const legacyRoom = legacyId ? { id: legacyId, kind: "recycle", level: 2 } as const : null;
      const storedLayout = {
        ...layoutWithRecipe,
        rooms: [...layoutWithRecipe.rooms, ...(legacyRoom ? [legacyRoom] : [])],
      };
      const result = makeV2Result(2, "generic_main_backup", [16, 8]);
      if (legacyRoom) {
        for (const shift of result.schedule.shifts) {
          shift.rooms.push({
            room_id: legacyRoom.id,
            facility: "recycle",
            level: legacyRoom.level,
            slots: [{ operator: "稀音", skill_index: 1 }, { is_autofill: true }],
            autofill: true,
            autofill_slots: [1],
            candidates: ["红云"],
          });
        }
      }
      const settings = {
        rotationProfile: "main_backup_12_12",
        rotationSelection: "custom_zb_16_8",
        customRotation: { topology: "main_backup", hours: [16, 8] },
        fiammettaEnabled: true,
        activeShift: 1,
      };
      storage.setItem(key, JSON.stringify({
        version: index + 2,
        layout: storedLayout,
        localLayoutBackup: { ...storedLayout, template: "252" },
        operbox,
        result,
        ...settings,
      }));

      const restored = loadPersistedSession(storage, now);
      assert.ok(restored);
      const expectedRoom = { ...recycleRoom, level: legacyRoom?.level ?? 3 };
      const expectedLayout = { ...layoutWithRecipe, rooms: [...layoutWithRecipe.rooms, expectedRoom] };
      assert.deepEqual(restored.layout, expectedLayout);
      assert.deepEqual(restored.localLayoutBackup, { ...expectedLayout, template: "252" });
      assert.deepEqual(restored.operbox, operbox);
      for (const [key, expected] of Object.entries(settings)) {
        assert.deepEqual(restored[key as keyof typeof settings], expected);
      }
      assert.deepEqual(restored.result?.schedule.shifts, result.schedule.shifts.map((shift) => ({
        ...shift,
        rooms: shift.rooms.map((room) => room.facility === "recycle" ? { ...room, room_id: "recycle" } : room),
      })));
      assert.deepEqual(loadPersistedSession(storage, now), restored);
    }
  }
});

test("recycling room normalization respects custom and occupied IDs, clamps levels, and clones layouts", () => {
  for (const [level, expected] of [[-2, 1], [2.9, 2], [9, 3], [NaN, 3], [Infinity, 3]] as const) {
    assert.deepEqual(defaultRecycleRoom(level), { ...recycleRoom, level: expected });
  }
  const occupied: BaseBlueprint = {
    ...layout,
    rooms: [{ ...layout.rooms[0]!, id: "recycle" }],
  };
  assert.deepEqual(normalizeRecycleRoomInLayout(occupied), occupied);
  const input: BaseBlueprint = {
    ...occupied,
    rooms: [
      ...occupied.rooms,
      { id: "recycling_station", kind: "recycle", level: 5, product: { factory: { recipe: "gold" } } },
      { id: "custom_recycle", kind: "recycle", level: 0 },
    ],
  };
  const snapshot = structuredClone(input);
  const normalized = normalizeRecycleRoomInLayout(input);
  assert.deepEqual(input, snapshot);
  assert.notEqual(normalized.scenario, input.scenario);
  assert.notEqual(normalized.rooms[0], input.rooms[0]);
  assert.deepEqual(normalized.rooms, [
    ...occupied.rooms,
    { id: "recycling_station", kind: "recycle", level: 3 },
    { id: "custom_recycle", kind: "recycle", level: 1 },
  ]);
  assert.deepEqual(normalizeRecycleRoomInLayout(normalized), normalized);
});

test("layout normalization recognizes recycling as a legacy room ID", () => {
  const legacyLayout: BaseBlueprint = {
    ...layout,
    rooms: [...layout.rooms, { id: "recycling", kind: "recycle", level: 2 }],
  };
  const normalized = normalizeRecycleRoomInLayout(legacyLayout);
  assert.deepEqual(normalized.rooms, [...layout.rooms, { ...recycleRoom, level: 2 }]);
  assert.deepEqual(normalizeRecycleRoomInLayout(normalized), normalized);
});

test("a full legacy layout still reloads after its canonical recycling room is written back", () => {
  const storage = new MemoryStorage();
  const fullLayout = {
    ...layout,
    rooms: [...layout.rooms, ...Array.from({ length: 63 }, (_, index) => ({
      id: `room_${index}`, kind: "factory", level: 1, product: { factory: { recipe: "gold" } },
    }))],
  };
  storage.setItem(SESSION_KEY_V5, JSON.stringify({ layout: fullLayout, localLayoutBackup: fullLayout }));
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  const restored = loadPersistedSession(storage, now);
  const expected = { ...fullLayout, rooms: [...fullLayout.rooms, recycleRoom] };
  assert.deepEqual(restored?.layout, expected);
  assert.deepEqual(restored?.localLayoutBackup, expected);
  assert.deepEqual(loadPersistedSession(storage, now), restored);
  assert.deepEqual(storage.removedKeys, []);
});

test("legacy Skland sessions discard UID-bearing source and plan labels during migration", () => {
  const now = Date.parse("2026-07-28T00:00:00.000Z");
  for (const sessionKey of [SESSION_KEY_V4, SESSION_KEY_V3]) {
    const storage = new MemoryStorage();
    const v2Result = makeV2Result(3, DEFAULT_ROTATION_PROFILE);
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
        ...v2Result,
        profile: {
          ...v2Result.profile,
          operbox_label: "skland:123456789:1785196800",
        },
      },
      activeShift: 0,
    }));

    const migrated = loadPersistedSession(storage, now);
    assert.equal(migrated?.sourceName, "森空岛同步");
    assert.equal(migrated?.result, null);
    assert.equal(migrated?.legacyResultRejected, undefined);
    assert.equal(JSON.stringify([...storage.values.values()]).includes("123456789"), false);
  }
});

test("new Skland persistence always uses a non-identifying source label", () => {
  const storage = new MemoryStorage();
  const v2Result = makeV2Result(3, DEFAULT_ROTATION_PROFILE);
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
      ...v2Result,
      profile: {
        ...v2Result.profile,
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
  const base = makeV2Result(3, DEFAULT_ROTATION_PROFILE);
  const unsafeResult = structuredClone(base) as PublicPlanData & {
    profile: PublicPlanData["profile"] & { cliPath?: string };
    schedule: PublicPlanData["schedule"] & { command?: string };
    trainingAdvice: NonNullable<PublicPlanData["trainingAdvice"]> & { command?: string };
  };
  unsafeResult.profile.cliPath = "C:\\secret\\infra-cli.exe";
  unsafeResult.schedule.command = "secret-cmd";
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
  assert.equal("command" in saved.result!.schedule, false);
  assert.equal("command" in saved.result!.trainingAdvice!, false);
  assert.deepEqual(saved.result!.schedule.shifts[0]?.rooms[0]?.candidates, ["凯尔希", "B"]);
});

test("v5 persistence restores single_24 and custom_single_24, fourth shift, and clamps stale shift index", () => {
  const storage = new MemoryStorage();

  // single_24 (1 shift)
  const singleResult = makeV2Result(1, "single_24", [24]);
  persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "single_24",
    rotationSelection: "single_24",
    customRotation: { topology: "single", hours: [24] },
    result: singleResult,
    activeShift: 2,
  });
  const loadedSingle = loadPersistedSession(storage);
  assert.equal(loadedSingle?.activeShift, 0);
  assert.equal(loadedSingle?.result?.schedule.profile_key, "single_24");
  assert.deepEqual(loadedSingle?.customRotation, { topology: "single", hours: [24] });

  // 4 shifts
  persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "fiammetta_8_8_4_4",
    result: makeV2Result(4, "fiammetta_8_8_4_4"),
    activeShift: 3,
  });
  assert.equal(loadPersistedSession(storage)?.activeShift, 3);

  // clamp stale shift index
  const saved = persistSession(storage, {
    presetLabel: "243",
    layout,
    operbox,
    sourceName: "示例",
    boxSource: "sample",
    layoutDirty: false,
    layoutSource: "local",
    rotationProfile: "main_backup_12_12",
    result: makeV2Result(2, "main_backup_12_12"),
    activeShift: 3,
  });
  assert.equal(saved.activeShift, 1);
  assert.equal(loadPersistedSession(storage)?.activeShift, 1);
});

test("normalizePersistedPlanData validates contractVersion 2 schedules and rejects legacy dual-track and mismatched rotations", () => {
  const custom168 = makeV2Result(2, "generic_main_backup", [16, 8]);
  assert.equal(normalizePersistedPlanData(custom168, "custom_zb_16_8")?.schedule.profile_key, "generic_main_backup");
  assert.equal(normalizePersistedPlanData(custom168, "not_a_real_profile"), null);
  assert.equal(normalizePersistedPlanData(custom168, "auto_16_8"), null);
  assert.equal(normalizePersistedPlanData(custom168, "auto"), null);

  const auto168 = makeV2Result(2, "auto", [16, 8]);
  assert.equal(normalizePersistedPlanData(auto168, "auto_16_8", { requestedRotation: "auto_16_8" })?.schedule.rotation_mode, "auto_rotation");

  const customSingle = makeV2Result(1, "generic_single", [24]);
  assert.equal(
    normalizePersistedPlanData(customSingle, "custom_single_24", { requestedRotation: "custom_single_24" })?.schedule.profile_key,
    "generic_single",
  );

  // Reject legacy { maa, rotation } dual-track shapes
  assert.equal(
    normalizePersistedPlanData({
      profile: custom168.profile,
      maa: { title: "t", plans: [] },
      rotation: { profile: "abc_12_6_6", shifts: [] },
      durationMs: 1,
      diagnosticId: "legacy",
    }, "abc_12_6_6"),
    null,
  );
  // Reject mixed contractVersion 2 + stray legacy maa/rotation fields
  assert.equal(
    normalizePersistedPlanData({
      ...custom168,
      maa: { title: "t", plans: [] },
    }, "custom_zb_16_8"),
    null,
  );
});

test("clear removes all session generations and product preferences", () => {
  const storage = new MemoryStorage();
  [SESSION_KEY_V2, SESSION_KEY_V3, SESSION_KEY_V4, SESSION_KEY_V5, TELEMETRY_SESSION_STORAGE_KEY, "onboarding"].forEach((key) => storage.setItem(key, "1"));
  clearLocalProductData(storage, ["onboarding"]);
  assert.equal(storage.values.size, 0);
});

test("resolveRestoredSessionAssets keeps skland boxSource, layoutSource, result, and localLayoutBackup when client Skland UI is disabled", () => {
  const backupLayout = structuredClone(layout);
  const v2Result = makeV2Result(3, DEFAULT_ROTATION_PROFILE);
  const resolved = resolveRestoredSessionAssets(
    {
      boxSource: "skland",
      sourceName: "森空岛同步",
      layoutSource: "skland",
      localLayoutBackup: backupLayout,
      result: v2Result,
    },
    {
      clientSklandEnabled: false,
      fallbackSklandSourceName: "已保存的干员数据",
    },
  );
  assert.equal(resolved.boxSource, "skland");
  assert.equal(resolved.sourceName, "已保存的干员数据");
  assert.equal(resolved.layoutSource, "skland");
  assert.deepEqual(resolved.localLayoutBackup, backupLayout);
  assert.equal(resolved.result, v2Result);
});
