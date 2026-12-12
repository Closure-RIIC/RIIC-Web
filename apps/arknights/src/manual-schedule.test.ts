import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildManualEvaluateRequest,
  buildManualExportRequest,
  isManualResultOutdated,
  type ManualPlanResult,
} from "./manual-plan-result.ts";
import type { ContractScheduleModel } from "@riic/contracts/solver-http";
import { buildMoodSimulateRequest } from "./mood-view-store.ts";
import { defaultMoodSettings } from "./mood-simulation/types.ts";
import { normalizeRecycleRoomInLayout } from "@riic/arknights-domain/blueprint";

import {
  assignManualOperator,
  buildManualEditorRows,
  buildScheduleExportShiftsInput,
  clearManualRoom,
  clearManualShift,
  createManualScheduleDraft,
  createManualScheduleDraftFromImportResponse,
  createManualScheduleDraftFromScheduleModel,
  expandDormLocksForCycles,
  inferCycleCountFromDormLocks,
  inspectManualScheduleStorage,
  isDormOperatorLocked,
  loadManualScheduleDraft,
  manualScheduleDraftContentEqual,
  manualShiftTimeRanges,
  manualRoomCapacity,
  persistManualScheduleDraft,
  reconcileManualScheduleDraft,
  resizeManualScheduleDraft,
  resizeManualShiftDurations,
  restPreviousShiftOperators,
  setManualDormAutofill,
  toggleDormOperatorLock,
  toggleManualDormLock,
  updateManualShiftBoundary,
  moveManualShiftBoundaryByHour,
  snapManualShiftDurationsToHours,
  setManualDroneTarget,
  setManualRoomProduct,
  swapManualOperators,
} from "./manual-schedule.ts";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

const layout: BaseBlueprint = {
  template: "243",
  drone_cap: 235,
  scenario: {},
  rooms: [
    { id: "control", kind: "control_center", level: 5 },
    { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
    { id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "battle_record" } } },
    { id: "dorm_1", kind: "dormitory", level: 5 },
    { id: "training_room", kind: "training_room", level: 3 },
  ],
};

const box: OperBoxEntry[] = ["菲亚梅塔", "但书", "巫恋"].map((name, index) => ({
  id: String(index), name, own: true, elite: 2, level: 80, potential: 1, rarity: 6,
}));

function makeScheduleModel(
  shifts: ContractScheduleModel["shifts"],
  overrides: Partial<ContractScheduleModel> = {},
): ContractScheduleModel {
  return {
    profile_key: shifts.length === 1 ? "single_24" : "main_backup_12_12",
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
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
      total_battle_records_per_day: 0,
      per_shift: [],
    },
    shifts,
    ...overrides,
  };
}

test("manual sorting swaps one room in one shift without mutating the source draft", () => {
  let draft = createManualScheduleDraft();
  for (const [slotIndex, operator] of ["但书", "巫恋"].entries()) {
    draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex, operator }).draft;
  }
  const before = structuredClone(draft);
  const swapped = swapManualOperators(draft, layout, 0, "trade_1", 0, 1);
  assert.deepEqual(draft, before);
  assert.deepEqual(swapped.shifts[0]?.rooms.trade_1?.operators.slice(0, 2), ["巫恋", "但书"]);
  assert.deepEqual(swapped.shifts.slice(1), before.shifts.slice(1));
  assert.equal(swapManualOperators(draft, layout, 0, "trade_1", -1, 1), draft);
  assert.equal(swapManualOperators(draft, layout, 0, "trade_1", 0.5, 1), draft);
  assert.equal(swapManualOperators(draft, layout, 0, "trade_1", 0, 3), draft);
});

test("dorm sorting respects occupied bed, empty bed and operator locks", () => {
  const draft = createManualScheduleDraft([12, 12]);
  draft.shifts[0]!.rooms.dorm_1 = { operators: ["但书", null, "巫恋"] };
  draft.shifts[1]!.rooms.dorm_1 = { operators: ["但书", null, "巫恋"] };
  draft.dormSlotLocks = [
    { roomId: "dorm_1", slotIndex: 0, fromShift: 1, operator: "但书" },
    { roomId: "dorm_1", slotIndex: 1, fromShift: 1, operator: null },
  ];
  draft.dormLocks = ["1:巫恋"];
  const unlocked = swapManualOperators(draft, layout, 0, "dorm_1", 0, 2);
  assert.deepEqual(unlocked.shifts[0]!.rooms.dorm_1?.operators, ["巫恋", null, "但书"]);
  for (const [first, second] of [[0, 3], [3, 1], [2, 3]] as const) {
    assert.equal(swapManualOperators(draft, layout, 1, "dorm_1", first, second), draft);
  }
  assert.equal(assignManualOperator({
    draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 1, operator: "菲亚梅塔",
  }).draft, draft);
});

test("manual draft defaults to independent 12/6/6 shifts and preserves filled shifts when resized", () => {
  const initial = createManualScheduleDraft();
  assert.deepEqual(initial.shifts.map((shift) => shift.durationHours), [12, 6, 6]);
  const assigned = assignManualOperator({
    draft: initial, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书",
  }).draft;
  const resized = resizeManualScheduleDraft(assigned, resizeManualShiftDurations([12, 6, 6], 4));
  assert.equal(resized.shifts[0]?.rooms.trade_1?.operators[0], "但书");
  assert.deepEqual(resized.shifts.map((shift) => shift.durationHours), [12, 6, 3, 3]);
});

test("manual room capacity follows control, trading and manufacturing room levels", () => {
  assert.equal(manualRoomCapacity({ kind: "control_center", level: 2, id: "control" } as never), 2);
  assert.equal(manualRoomCapacity({ kind: "control_center", level: 5, id: "control" } as never), 5);
  assert.equal(manualRoomCapacity({ kind: "trade_post", level: 1, id: "trade_1" } as never), 1);
  assert.equal(manualRoomCapacity({ kind: "factory", level: 2, id: "manu_1" } as never), 2);
  assert.equal(manualRoomCapacity({ kind: "factory", level: 5, id: "manu_1" } as never), 3);
});

test("switching from 243 to the 153 preset preserves five control-center operators", () => {
  const loadPreset = (preset: string): BaseBlueprint => JSON.parse(readFileSync(new URL(`../../../packages/arknights-domain/src/layouts/${preset}.json`, import.meta.url), "utf8"));
  const previousLayout = loadPreset("243");
  const nextLayout = loadPreset("153");
  const operators = ["control-1", "control-2", "control-3", "control-4", "control-5"];
  let draft = createManualScheduleDraft();
  for (const [slotIndex, operator] of operators.entries()) {
    draft = assignManualOperator({ draft, layout: previousLayout, shiftIndex: 0, roomId: "control", slotIndex, operator }).draft;
  }
  const reconciled = reconcileManualScheduleDraft(draft, nextLayout);
  assert.equal(manualRoomCapacity(nextLayout.rooms.find(room => room.kind === "control_center")!), 5);
  assert.deepEqual(reconciled.shifts[0]?.rooms.control?.operators, operators);
  assert.equal(previousLayout.rooms.find(room => room.kind === "control_center")?.level, 5);
});

test("manual shift boundaries use minute precision, stay contiguous and cover one day", () => {
  const durations = updateManualShiftBoundary("08:15", [12, 6, 6], 0, "19:59");
  assert.ok(durations);
  assert.deepEqual(manualShiftTimeRanges("08:15", durations), [
    { startTime: "08:15", endTime: "19:59", durationMinutes: 705 },
    { startTime: "20:00", endTime: "02:14", durationMinutes: 375 },
    { startTime: "02:15", endTime: "08:14", durationMinutes: 360 },
  ]);
  assert.equal(updateManualShiftBoundary("08:15", durations, 0, "02:15"), null);
});

test("hourly timeline boundaries snap, cannot cross and retain a complete day", () => {
  const source = [12, 6, 6];
  assert.deepEqual(moveManualShiftBoundaryByHour(source, 0, 9.4), [9, 9, 6]);
  assert.deepEqual(moveManualShiftBoundaryByHour(source, 0, 23), [17, 1, 6]);
  assert.deepEqual(moveManualShiftBoundaryByHour(source, 0, -5), [1, 17, 6]);
  assert.deepEqual(moveManualShiftBoundaryByHour(source, 1, 22.8), [12, 11, 1]);
  assert.deepEqual(source, [12, 6, 6]);
  assert.deepEqual(moveManualShiftBoundaryByHour([24], 0, 5), [24]);
  assert.deepEqual(moveManualShiftBoundaryByHour(source, 0, NaN), source);
  for (let count = 2; count <= 12; count++) {
    const hours = snapManualShiftDurationsToHours(resizeManualShiftDurations(source, count));
    assert.equal(hours.length, count);
    assert.equal(hours.reduce((sum, hour) => sum + hour, 0), 24);
    assert.ok(hours.every(hour => Number.isInteger(hour) && hour >= 1));
  }
  const legacy = [11.75, 6.25, 6];
  assert.deepEqual(snapManualShiftDurationsToHours(legacy), [12, 6, 6]);
  assert.deepEqual(legacy, [11.75, 6.25, 6]);
  assert.deepEqual(manualShiftTimeRanges("23:00", moveManualShiftBoundaryByHour(source, 0, 3)), [
    { startTime: "23:00", endTime: "01:59", durationMinutes: 180 },
    { startTime: "02:00", endTime: "16:59", durationMinutes: 900 },
    { startTime: "17:00", endTime: "22:59", durationMinutes: 360 },
  ]);
});

test("saved v4 and legacy v3 drafts retain assignments (with lossless v3->v4 migration) while v1/v2 drafts remain legacy_incompatible", () => {
  const savedV4 = JSON.stringify({
    version: 4,
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: [{
      durationHours: 9,
      rooms: { trade_1: { operators: ["阿米娅", null, null] } },
      fiammettaTarget: null,
    }],
  });
  const restored = loadManualScheduleDraft({
    getItem: () => savedV4,
    setItem: () => assert.fail("loading must not replace a saved draft"),
  });
  assert.equal(restored?.version, 4);
  assert.equal(restored?.shifts.length, 1);
  assert.equal(restored?.shifts[0]?.durationHours, 24);
  assert.deepEqual(restored?.shifts[0]?.rooms.trade_1?.operators, ["阿米娅", null, null]);

  const v3Raw = JSON.stringify({
    version: 3,
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: [{ durationHours: 24, rooms: { trade_1: { operators: ["阿米娅", null, null] } }, fiammettaTarget: null }],
  });
  const migratedV3 = inspectManualScheduleStorage({ getItem: () => v3Raw });
  assert.equal(migratedV3.kind, "valid");
  if (migratedV3.kind === "valid") {
    assert.equal(migratedV3.draft.version, 4);
    assert.deepEqual(migratedV3.draft.shifts[0]?.rooms.trade_1?.operators, ["阿米娅", null, null]);
  }
  assert.equal(loadManualScheduleDraft({ getItem: () => v3Raw, setItem: () => assert.fail("must not overwrite") })?.version, 4);

  for (const legacyVersion of [1, 2]) {
    const raw = JSON.stringify({
      version: legacyVersion,
      activeShift: 0,
      fiammettaEnabled: false,
      shifts: [{ durationHours: 24, rooms: { trade_1: { operators: ["阿米娅", null, null] } }, fiammettaTarget: null }],
    });
    const inspected = inspectManualScheduleStorage({ getItem: () => raw });
    assert.deepEqual(inspected, { kind: "legacy_incompatible" });
    assert.equal(loadManualScheduleDraft({ getItem: () => raw, setItem: () => assert.fail("must not overwrite") }), null);
  }
  assert.deepEqual(inspectManualScheduleStorage({ getItem: () => JSON.stringify({ shifts: [] }) }), { kind: "legacy_incompatible" });
});

test("manual assignment reports a same-shift conflict and moves only after confirmation", () => {
  const first = assignManualOperator({
    draft: createManualScheduleDraft(), layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋",
  }).draft;
  const blocked = assignManualOperator({
    draft: first, layout, shiftIndex: 0, roomId: "manu_1", slotIndex: 1, operator: "巫恋",
  });
  assert.deepEqual(blocked.conflict, { roomId: "trade_1", slotIndex: 0 });
  assert.equal(blocked.draft.shifts[0]?.rooms.manu_1, undefined);

  const moved = assignManualOperator({
    draft: first, layout, shiftIndex: 0, roomId: "manu_1", slotIndex: 1, operator: "巫恋", moveExisting: true,
  }).draft;
  assert.equal(moved.shifts[0]?.rooms.trade_1?.operators[0], null);
  assert.equal(moved.shifts[0]?.rooms.manu_1?.operators[1], "巫恋");
});

test("selecting within one room swaps positions and selecting the current operator is a no-op", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12]), layout, box);
  draft = assignManualOperator({
    draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书",
  }).draft;
  draft = assignManualOperator({
    draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "巫恋",
  }).draft;

  const swapped = assignManualOperator({
    draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "但书",
  });
  assert.equal(swapped.conflict, null);
  assert.deepEqual(swapped.draft.shifts[0]?.rooms.trade_1?.operators, ["巫恋", "但书", null]);

  const unchanged = assignManualOperator({
    draft: swapped.draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "但书",
  });
  assert.equal(unchanged.draft, swapped.draft);
  assert.deepEqual(unchanged.draft.shifts[0]?.rooms.trade_1?.operators, ["巫恋", "但书", null]);
});

test("reconcile removes missing rooms and operators no longer owned", () => {
  let draft = createManualScheduleDraft([12]);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;
  draft.shifts[0]!.rooms.removed = { operators: ["巫恋"] };
  const reconciled = reconcileManualScheduleDraft(draft, layout, box.filter((entry) => entry.name !== "但书"));
  assert.equal(reconciled.shifts[0]?.rooms.trade_1?.operators[0], null);
  assert.equal(reconciled.shifts[0]?.rooms.removed, undefined);
});

test("dormitories default to autofill and become explicitly empty when cleared", () => {
  let reconciled = reconcileManualScheduleDraft(createManualScheduleDraft([12]), layout, box);
  assert.equal(reconciled.version, 4);
  assert.equal(reconciled.shifts[0]?.rooms.dorm_1?.autofill, true);
  assert.equal(reconciled.shifts[0]?.rooms.dorm_1?.operators.length, 5);

  reconciled = assignManualOperator({
    draft: reconciled,
    layout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "但书",
  }).draft;
  const autofillDisabled = setManualDormAutofill(reconciled, layout, 0, "dorm_1", false);
  assert.equal(autofillDisabled.shifts[0]?.rooms.dorm_1?.operators[0], "但书");
  assert.equal(autofillDisabled.shifts[0]?.rooms.dorm_1?.autofill, false);

  const cleared = clearManualRoom(reconciled, layout, 0, "dorm_1");
  assert.deepEqual(cleared.shifts[0]?.rooms.dorm_1?.operators, [null, null, null, null, null]);
  assert.equal(cleared.shifts[0]?.rooms.dorm_1?.autofill, false);
});

test("room and shift clearing keep their intended scope", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, box);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;
  draft = setManualDroneTarget(draft, layout, 0, "manu_1");

  const roomCleared = clearManualRoom(draft, layout, 0, "manu_1");
  assert.equal(roomCleared.shifts[0]?.droneTargetRoomId, "manu_1");

  const shiftCleared = clearManualShift(draft, layout, 0);
  assert.equal(shiftCleared.shifts[0]?.rooms.trade_1?.operators.every((operator) => operator === null), true);
  assert.equal(shiftCleared.shifts[0]?.rooms.dorm_1?.autofill, false);
  assert.equal(shiftCleared.shifts[0]?.droneTargetRoomId, null);
  assert.equal(shiftCleared.shifts[1]?.rooms.trade_1?.operators[0], "但书");
});

test("export DTO preserves durations, Fiammetta targets, drone targets, dorm autofill, and room products", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 6, 6], "08:15", "period"), layout, box);
  draft.shifts[0]!.fiammettaTarget = "但书";
  draft = setManualDormAutofill(draft, layout, 0, "dorm_1", true);
  draft = setManualDroneTarget(draft, layout, 0, "manu_1");
  draft = setManualDroneTarget(draft, layout, 1, "trade_1");
  draft = setManualDroneTarget(draft, layout, 2, "manu_1");
  const req = buildManualExportRequest({
    result: null,
    resultOutdated: true,
    draft,
    layout,
    targetFormat: "maa",
    options: { strict_operator_order: true, allow_replacement_sort: false },
  });
  assert.equal(req.schedule_mode, "period");
  assert.equal(req.start_time, "08:15");
  assert.deepEqual(req.shifts.map((shift) => shift.duration_hours), [12, 6, 6]);
  assert.equal(req.shifts[0]?.fiammetta_target, "但书");
  assert.equal(req.shifts[1]?.fiammetta_target, null);
  assert.deepEqual(req.shifts.map((shift) => shift.drone_target_room_id), ["manu_1", "trade_1", "manu_1"]);
  const shift0Dorm = req.shifts[0]?.rooms?.find((room) => room.room_id === "dorm_1");
  const shift0Trade = req.shifts[0]?.rooms?.find((room) => room.room_id === "trade_1");
  const shift0Manu = req.shifts[0]?.rooms?.find((room) => room.room_id === "manu_1");
  assert.equal(shift0Dorm?.autofill, true);
  assert.deepEqual(shift0Trade?.product, { trade: { order: "gold" } });
  assert.deepEqual(shift0Manu?.product, { factory: { recipe: "battle_record" } });

  const multiDay = buildManualExportRequest({
    result: null,
    resultOutdated: true,
    draft: createManualScheduleDraft([24, 24], "08:00", "period"),
    layout,
    targetFormat: "maa",
  });
  assert.deepEqual(multiDay.shifts.map((shift) => shift.duration_hours), [24, 24]);
  assert.equal(multiDay.shifts.some((shift) => shift.periods !== undefined), false);
});

test("manual production products are isolated per shift and flow to export DTO", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, box);
  draft = setManualRoomProduct(draft, layout, 0, "manu_1", { factory: { recipe: "gold" } });
  draft = setManualRoomProduct(draft, layout, 1, "manu_1", { factory: { recipe: "originium" } });
  draft = setManualRoomProduct(draft, layout, 1, "trade_1", { trade: { order: "originium" } });

  assert.deepEqual(draft.shifts.map((shift) => shift.rooms.manu_1?.product), [
    { factory: { recipe: "gold" } },
    { factory: { recipe: "originium" } },
  ]);
  assert.deepEqual(draft.shifts.map((shift) => shift.rooms.trade_1?.product), [
    { trade: { order: "gold" } },
    { trade: { order: "originium" } },
  ]);

  const exportShifts = buildScheduleExportShiftsInput(draft, layout);
  assert.deepEqual(
    exportShifts.map((shift) => shift.rooms?.find((room) => room.room_id === "manu_1")?.product),
    [{ factory: { recipe: "gold" } }, { factory: { recipe: "originium" } }],
  );
  assert.deepEqual(
    exportShifts.map((shift) => shift.rooms?.find((room) => room.room_id === "trade_1")?.product),
    [{ trade: { order: "gold" } }, { trade: { order: "originium" } }],
  );

  const cleared = clearManualShift(draft, layout, 1);
  assert.deepEqual(cleared.shifts[1]?.rooms.manu_1?.product, { factory: { recipe: "originium" } });
  assert.deepEqual(cleared.shifts[0]?.rooms.manu_1?.product, { factory: { recipe: "gold" } });
});

test("calculator schedule models become an editable manual draft with room order, shifts, Fiammetta, training room, and single_24 1-shift preserved", () => {
  const schedule = makeScheduleModel([
    {
      index: 0,
      duration_hours: 12,
      efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      events: { fiammetta_target: "但书", drone_target_room_id: "trade_1", training_assist: "菲亚梅塔" },
      rooms: [
        { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "菲亚梅塔", skill_index: 2 }], autofill: true },
        { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "但书" }, { operator: null }, { operator: "巫恋" }] },
        { room_id: "dorm_1", facility: "dormitory", level: 5, slots: [{ operator: "菲亚梅塔" }], autofill: false },
        { room_id: "training_room", facility: "training_room", level: 3, slots: [{ operator: "巫恋" }, { operator: "菲亚梅塔" }] },
      ],
    },
    {
      index: 1,
      duration_hours: 12,
      efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      events: { training_assist: "但书" },
      rooms: [
        { room_id: "manu_1", facility: "factory", level: 3, slots: [{ operator: "巫恋" }] },
        { room_id: "training_room", facility: "training_room", level: 3, slots: [{ operator: null }, { operator: "但书" }] },
      ],
    },
  ]);
  const draft = createManualScheduleDraftFromScheduleModel({
    layout,
    schedule,
    fiammettaEnabled: true,
  });

  assert.deepEqual(draft.shifts.map((shift) => shift.durationHours), [12, 12]);
  assert.deepEqual(draft.shifts[0]?.rooms.control?.operators, ["菲亚梅塔", null, null, null, null]);
  assert.equal(draft.shifts[0]?.rooms.control?.autofill, true);
  assert.deepEqual(draft.shifts[0]?.rooms.trade_1?.operators, ["但书", null, "巫恋"]);
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.autofill, false);
  assert.equal(draft.shifts[0]?.fiammettaTarget, "但书");
  assert.equal(draft.shifts[0]?.droneTargetRoomId, "trade_1");
  assert.equal(draft.shifts[1]?.droneTargetRoomId, null);
  assert.deepEqual(draft.shifts[0]?.rooms.training_room?.operators, ["巫恋", "菲亚梅塔"]);
  assert.deepEqual(draft.shifts[1]?.rooms.manu_1?.operators, ["巫恋", null, null]);

  // single_24 must preserve 1 shift [24] across creation and localStorage reload (never split into 12/12).
  const singleSchedule = makeScheduleModel([{
    index: 0,
    duration_hours: 24,
    efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    events: {},
    rooms: [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] }],
  }], { profile_key: "single_24", rotation_mode: "timed" });
  const singleDraft = createManualScheduleDraftFromScheduleModel({
    layout,
    schedule: singleSchedule,
    fiammettaEnabled: false,
  });
  assert.deepEqual(singleDraft.shifts.map((s) => s.durationHours), [24]);
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  persistManualScheduleDraft(storage, singleDraft);
  const reloadedSingle = loadManualScheduleDraft(storage);
  assert.deepEqual(reloadedSingle?.shifts.map((s) => s.durationHours), [24]);
  assert.equal(reloadedSingle?.shifts[0]?.rooms.control?.operators[0], "阿米娅");
});

test("manual draft source survives reconciliation without affecting content equality", () => {
  const original = createManualScheduleDraft([12, 6]);
  original.source = {
    kind: "calculator",
    variant: "progression-adjusted",
    createdAt: "2026-09-05T00:00:00.000Z",
  };
  const reconciled = reconcileManualScheduleDraft(original, layout, box);
  const sameContent = structuredClone(reconciled);
  sameContent.source = {
    kind: "calculator",
    variant: "baseline",
    createdAt: "2026-09-05T01:00:00.000Z",
  };

  assert.equal(reconciled.source?.variant, "progression-adjusted");
  assert.equal(manualScheduleDraftContentEqual(reconciled, sameContent), true);
  sameContent.startTime = "08:15";
  assert.equal(manualScheduleDraftContentEqual(reconciled, sameContent), false);
  sameContent.startTime = reconciled.startTime;
  sameContent.scheduleMode = "period";
  assert.equal(manualScheduleDraftContentEqual(reconciled, sameContent), false);
  sameContent.scheduleMode = reconciled.scheduleMode;
  sameContent.shifts[0]!.durationHours = 10;
  assert.equal(manualScheduleDraftContentEqual(reconciled, sameContent), false);
});

test("manual draft loading preserves only valid calculator source metadata", () => {
  const draft = createManualScheduleDraft([12, 6]);
  draft.source = {
    kind: "calculator",
    variant: "progression-adjusted",
    createdAt: "2026-09-05T00:00:00.000Z",
  };
  const storage = {
    getItem: () => JSON.stringify(draft),
    setItem: () => undefined,
  };

  assert.deepEqual(loadManualScheduleDraft(storage)?.source, draft.source);

  const invalidDraft = structuredClone(draft);
  assert.ok(invalidDraft.source);
  invalidDraft.source.createdAt = "not-a-date";
  assert.equal(loadManualScheduleDraft({
    ...storage,
    getItem: () => JSON.stringify(invalidDraft),
  })?.source, undefined);
});

test("custom recycle rooms expose real roomId, level, and slots in editor rows across reassignment and clear", () => {
  for (const id of ["recycle", "custom_recycle"]) {
    const current: BaseBlueprint = {
      ...structuredClone(layout),
      rooms: [...structuredClone(layout.rooms), { id, kind: "recycle", level: 2 }],
    };
    const schedule = makeScheduleModel([{
      index: 0,
      duration_hours: 12,
      efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      events: {},
      rooms: [{ room_id: id, facility: "recycle", level: 2, slots: [{ operator: "红云" }, { operator: "稀音" }], candidates: ["备用回收"] }],
    }]);
    const draft = createManualScheduleDraftFromScheduleModel({
      layout: current,
      schedule,
      fiammettaEnabled: false,
      preserveExternalOperators: true,
    });
    const restored = reconcileManualScheduleDraft(loadManualScheduleDraft({
      getItem: () => JSON.stringify(draft),
      setItem() {},
    })!, current);
    assert.deepEqual(restored.shifts[0]!.rooms[id]!.operators, ["红云", "稀音"]);

    const editorRows = buildManualEditorRows({ layout: current, draft: restored, activeShift: 0 });
    const recycleRow = editorRows.find((row) => row.group === "recycle");
    assert.equal(recycleRow?.roomId, id);
    assert.equal(recycleRow?.level, 2);
    assert.deepEqual(recycleRow?.operators, ["红云", "稀音"]);
    assert.deepEqual(recycleRow?.slotAssignments?.map((slot) => slot?.name ?? null), ["红云", "稀音"]);

    const reassigned = assignManualOperator({
      draft: restored,
      layout: current,
      shiftIndex: 0,
      roomId: id,
      slotIndex: 0,
      operator: "风笛",
    }).draft;
    const reassignedRow = buildManualEditorRows({
      layout: current,
      draft: reassigned,
      activeShift: 0,
    }).find((row) => row.group === "recycle");
    assert.equal(reassignedRow?.roomId, id);
    assert.deepEqual(reassignedRow?.operators, ["风笛", "稀音"]);

    const cleared = clearManualRoom(reassigned, current, 0, id);
    assert.deepEqual(cleared.shifts[0]!.rooms[id]!.operators, [null, null]);
    const clearedRow = buildManualEditorRows({
      layout: current,
      draft: cleared,
      activeShift: 0,
    }).find((row) => row.group === "recycle");
    assert.equal(clearedRow?.roomId, id);
    assert.deepEqual(clearedRow?.operators, []);
    assert.deepEqual(clearedRow?.slotAssignments, [undefined, undefined]);
  }
});

for (const legacyId of ["recycling_station", "recycling"]) {
  test(`stored and in-memory drafts migrate ${legacyId} while preserving canonical assignments`, () => {
    const current = normalizeRecycleRoomInLayout({
      ...layout,
      rooms: [...layout.rooms, { id: legacyId, kind: "recycle", level: 2 }],
    });
    const draft = createManualScheduleDraft([12, 12]);
    const legacy = {
      operators: [null, "稀音"],
      skillIndexes: [null, 1],
      autofill: true,
      autofillSlots: [0],
      candidates: ["红云"],
      skip: false,
      useGroups: true,
      maaGroupName: "回收站",
    };
    const canonical = { operators: ["克洛丝", null], autofill: false };
    draft.shifts[0]!.rooms[legacyId] = legacy;
    draft.shifts[1]!.rooms[legacyId] = legacy;
    draft.shifts[1]!.rooms.recycle = canonical;
    const stored = loadManualScheduleDraft({
      getItem: () => JSON.stringify(draft),
      setItem: () => assert.fail("reading an old draft must not write to storage"),
    });
    assert.ok(stored);
    assert.deepEqual(stored.shifts.map((shift) => shift.rooms), draft.shifts.map((shift) => shift.rooms));
    for (const migrated of [reconcileManualScheduleDraft(draft, current), reconcileManualScheduleDraft(stored, current)]) {
      assert.deepEqual(migrated.shifts[0]!.rooms.recycle, legacy);
      assert.deepEqual(migrated.shifts[1]!.rooms.recycle, canonical);
      assert.ok(migrated.shifts.every(shift => !Object.hasOwn(shift.rooms, legacyId)));
    }
    assert.deepEqual(draft.shifts[0]!.rooms[legacyId], legacy);
  });
}

test("draft restore preserves the factory named recycling and the canonical recycle room independently", () => {
  const product = { factory: { recipe: "gold" } } as const;
  const current: BaseBlueprint = {
    ...layout,
    rooms: [
      ...layout.rooms,
      { id: "recycling", kind: "factory", level: 3, product },
      { id: "recycle", kind: "recycle", level: 2 },
    ],
  };
  const draft = createManualScheduleDraft([12, 12]);
  const factory = { operators: ["红云", null, null], product };
  const recycle = { operators: [null, "稀音"] };
  draft.shifts[0]!.rooms.recycling = factory;
  draft.shifts[0]!.rooms.recycle = recycle;
  draft.shifts[1]!.rooms.recycling = factory;

  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  };
  persistManualScheduleDraft(storage, draft);
  const stored = loadManualScheduleDraft(storage);
  assert.ok(stored);
  assert.deepEqual(stored.shifts.map((shift) => shift.rooms), draft.shifts.map((shift) => shift.rooms));

  const reconciled = reconcileManualScheduleDraft(stored, current);
  assert.deepEqual(reconciled.shifts[0]!.rooms.recycling, factory);
  assert.deepEqual(reconciled.shifts[0]!.rooms.recycle, recycle);
  assert.deepEqual(reconciled.shifts[1]!.rooms.recycling, factory);
  assert.deepEqual(reconciled.shifts[1]!.rooms.recycle, { operators: [null, null], implicitDefault: true });
});

test("inspectManualScheduleStorage distinguishes empty, valid/migrated v3/maaImport, and legacy_incompatible payloads without mutating storage", () => {
  assert.deepEqual(inspectManualScheduleStorage({ getItem: () => null }), { kind: "empty" });
  assert.deepEqual(inspectManualScheduleStorage({ getItem: () => "   " }), { kind: "empty" });
  assert.deepEqual(inspectManualScheduleStorage({ getItem: () => "{corrupt-json" }), { kind: "legacy_incompatible" });

  const v3Inspected = inspectManualScheduleStorage({
    getItem: () => JSON.stringify({
      version: 3,
      scheduleMode: "sequential",
      externalOperatorNames: [],
      startTime: "08:00",
      activeShift: 0,
      fiammettaEnabled: false,
      dormLocks: [{ roomId: "dorm_1", slotIndex: 0, fromShift: 0, operator: "夜莺" }],
      shifts: [{
        durationHours: 24,
        rooms: {
          trade_1: { operators: ["阿米娅"] },
          dorm_1: { operators: ["夜莺", null, null, null, null] },
        },
        fiammettaTarget: null,
        droneTargetRoomId: null,
      }],
    }),
  });
  assert.equal(v3Inspected.kind, "valid");
  if (v3Inspected.kind === "valid") {
    assert.equal(v3Inspected.draft.version, 4);
    assert.deepEqual(v3Inspected.draft.shifts[0]?.rooms.trade_1?.operators, ["阿米娅"]);
    assert.deepEqual(v3Inspected.draft.dormSlotLocks, [{ roomId: "dorm_1", slotIndex: 0, fromShift: 0, operator: "夜莺" }]);
    assert.deepEqual(v3Inspected.draft.dormLocks, ["0:夜莺"]);
  }

  const maaImportInspected = inspectManualScheduleStorage({
    getItem: () => JSON.stringify({
      version: 4,
      maaImport: "{\"plans\":[]}",
      shifts: [{
        durationHours: 24,
        maaTraining: [{ operatorsA: ["砾"], operatorsB: ["艾丽妮"] }],
        rooms: {
          trade_1: { operators: [], maaSource: { primary: ["能天使", "德克萨斯"], candidates: ["拉普兰德"], skip: true, useGroups: true } },
        },
      }],
    }),
  });
  assert.equal(maaImportInspected.kind, "valid");
  if (maaImportInspected.kind === "valid") {
    assert.deepEqual(maaImportInspected.draft.shifts[0]?.rooms.trade_1?.operators, ["能天使", "德克萨斯"]);
    assert.deepEqual(maaImportInspected.draft.shifts[0]?.rooms.trade_1?.candidates, ["拉普兰德"]);
    assert.equal(maaImportInspected.draft.shifts[0]?.rooms.trade_1?.skip, true);
    assert.equal(maaImportInspected.draft.shifts[0]?.rooms.trade_1?.useGroups, true);
    assert.deepEqual(maaImportInspected.draft.shifts[0]?.rooms.training_room?.operators, ["砾", "艾丽妮"]);
  }

  const valid = {
    ...createManualScheduleDraft([12, 12]),
    dormLocks: ["0:夜莺", "-1:夜莺", "0:夜莺", "0:1:阿米娅", "9:夜莺"],
  };
  valid.shifts[0]!.rooms.dorm_1 = { operators: ["夜莺", null, null, null, null] };
  const inspected = inspectManualScheduleStorage({ getItem: () => JSON.stringify(valid) });
  assert.equal(inspected.kind, "valid");
  if (inspected.kind === "valid") {
    assert.deepEqual(inspected.draft.dormLocks, ["0:夜莺", "0:1:阿米娅"]);
  }
});

test("dormLocks uses 0-based cycle:shift:operator contract across parse, prune, reconcile, toggle, and cycle expansion", () => {
  const expandedBox: OperBoxEntry[] = ["夜莺", "菲亚梅塔", "但书", "巫恋", "阿米娅"].map((name, index) => ({
    id: String(index), name, own: true, elite: 2, level: 80, potential: 1, rarity: 6,
  }));
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, expandedBox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 1, operator: "菲亚梅塔" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "巫恋" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 1, operator: "阿米娅" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;

  const ignored = toggleDormOperatorLock(draft, layout, 0, "但书");
  assert.equal(ignored.dormLocks, undefined);

  const locked = toggleDormOperatorLock(
    toggleDormOperatorLock(draft, layout, 0, "夜莺"),
    layout,
    1,
    "巫恋",
  );
  assert.deepEqual(locked.dormLocks, ["0:夜莺", "1:巫恋"]);
  assert.equal(isDormOperatorLocked(locked, 0, "夜莺"), true);
  assert.equal(isDormOperatorLocked(locked, 1, "巫恋"), true);
  assert.equal(manualScheduleDraftContentEqual(draft, locked), false);

  assert.deepEqual(expandDormLocksForCycles(locked.dormLocks, 2, 1), ["0:0:夜莺", "0:1:巫恋"]);
  assert.deepEqual(expandDormLocksForCycles(locked.dormLocks, 2, 2), ["0:0:夜莺", "1:0:夜莺", "0:1:巫恋", "1:1:巫恋"]);

  const withWitness: typeof locked = { ...locked, dormLocks: [...(locked.dormLocks ?? []), "0:1:阿米娅"] };
  const reconciledWitness = reconcileManualScheduleDraft(withWitness, layout, expandedBox);
  assert.deepEqual(reconciledWitness.dormLocks, ["0:夜莺", "1:巫恋", "0:1:阿米娅"]);
  assert.equal(isDormOperatorLocked(reconciledWitness, 0, "阿米娅"), false);
  assert.equal(isDormOperatorLocked(reconciledWitness, 1, "阿米娅"), true);
  assert.deepEqual(expandDormLocksForCycles(reconciledWitness.dormLocks, 2, 2), [
    "0:0:夜莺",
    "1:0:夜莺",
    "0:1:巫恋",
    "1:1:巫恋",
    "0:1:阿米娅",
  ]);

  const replaced = assignManualOperator({ draft: locked, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: null }).draft;
  assert.deepEqual(replaced.dormLocks, ["0:夜莺", "1:巫恋"]);
  assert.equal(replaced.shifts[0]?.rooms.dorm_1?.operators[0], "夜莺");

  const movedOut = assignManualOperator({ draft: locked, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "夜莺", moveExisting: true }).draft;
  assert.deepEqual(movedOut.dormLocks, ["0:夜莺", "1:巫恋"]);
  assert.equal(movedOut.shifts[0]?.rooms.dorm_1?.operators[0], "夜莺");

  const clearedRoom = clearManualRoom(locked, layout, 0, "dorm_1");
  assert.deepEqual(clearedRoom.dormLocks, ["0:夜莺", "1:巫恋"]);
  assert.deepEqual(clearedRoom.shifts[0]?.rooms.dorm_1?.operators, ["夜莺", null, null, null, null]);

  const clearedShift = clearManualShift(locked, layout, 1);
  assert.deepEqual(clearedShift.dormLocks, ["0:夜莺", "1:巫恋"]);
  assert.deepEqual(clearedShift.shifts[1]?.rooms.dorm_1?.operators, ["巫恋", null, null, null, null]);

  const rested = restPreviousShiftOperators(locked, layout, 1);
  assert.deepEqual(rested.dormLocks, ["0:夜莺", "1:巫恋"]);
  assert.equal(rested.shifts[1]?.rooms.dorm_1?.operators[0], "巫恋");

  const shrunk = resizeManualScheduleDraft(locked, [24]);
  assert.deepEqual(shrunk.dormLocks, ["0:夜莺"]);

  const missingBox = expandedBox.filter((entry) => entry.name !== "巫恋");
  const reconciled = reconcileManualScheduleDraft(locked, layout, missingBox);
  assert.deepEqual(reconciled.dormLocks, ["0:夜莺"]);
});

test("bed-level dormSlotLocks supports occupied and empty beds, protects locked beds on edit/clear, and populates lockedSlotIndices", () => {
  const expandedBox: OperBoxEntry[] = ["夜莺", "巫恋", "但书"].map((name, index) => ({
    id: String(index), name, own: true, elite: 2, level: 80, potential: 1, rarity: 6,
  }));
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, expandedBox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
  draft = toggleManualDormLock(draft, layout, 0, "dorm_1", 0);
  draft = toggleManualDormLock(draft, layout, 0, "dorm_1", 2);

  assert.equal(draft.dormSlotLocks?.length, 2);
  assert.deepEqual(draft.dormSlotLocks?.[0], { roomId: "dorm_1", slotIndex: 0, fromShift: 0, operator: "夜莺" });
  assert.deepEqual(draft.dormSlotLocks?.[1], { roomId: "dorm_1", slotIndex: 2, fromShift: 0, operator: null });
  assert.deepEqual(draft.dormLocks, ["0:夜莺", "1:夜莺"]);

  const shift0Rows = buildManualEditorRows({ layout, draft, activeShift: 0 });
  const shift1Rows = buildManualEditorRows({ layout, draft, activeShift: 1 });
  assert.deepEqual(shift0Rows.find((r) => r.roomId === "dorm_1")?.lockedSlotIndices, [0, 2]);
  assert.deepEqual(shift1Rows.find((r) => r.roomId === "dorm_1")?.lockedSlotIndices, [0, 2]);
  assert.equal(shift1Rows.find((r) => r.roomId === "dorm_1")?.slotAssignments?.[0]?.name, "夜莺");

  // Locked empty bed at slot 2 cannot be filled by assignManualOperator.
  const attemptEmptyBed = assignManualOperator({
    draft,
    layout,
    shiftIndex: 1,
    roomId: "dorm_1",
    slotIndex: 2,
    operator: "但书",
  }).draft;
  assert.equal(attemptEmptyBed.shifts[1]?.rooms.dorm_1?.operators[2] ?? null, null);

  // Shift 1 restPreviousShiftOperators respects locked empty bed slot 2 and places resters around it.
  let withPrevWorker = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;
  withPrevWorker = assignManualOperator({ draft: withPrevWorker, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "巫恋" }).draft;
  const rested = restPreviousShiftOperators(withPrevWorker, layout, 1);
  const dormOpsShift1 = rested.shifts[1]?.rooms.dorm_1?.operators ?? [];
  assert.equal(dormOpsShift1[0], "夜莺");
  assert.equal(dormOpsShift1[1], "但书");
  assert.equal(dormOpsShift1[2], null);
  assert.equal(dormOpsShift1[3], "巫恋");

  // Export shifts input overlays occupied locked beds onto subsequent shifts while keeping locked empty beds null.
  const exportedShifts = buildScheduleExportShiftsInput(draft, layout);
  const exportedDorm1 = exportedShifts[1]?.rooms?.find((r) => r.room_id === "dorm_1");
  assert.equal(exportedDorm1?.slots?.[0]?.operator, "夜莺");
  assert.equal(exportedDorm1?.slots?.[2]?.operator, null);

  // Toggling bed 0 and bed 2 again removes their locks.
  const unlocked = toggleManualDormLock(toggleManualDormLock(draft, layout, 0, "dorm_1", 0), layout, 0, "dorm_1", 2);
  assert.equal(unlocked.dormSlotLocks, undefined);
  assert.equal(unlocked.dormLocks, undefined);
});

test("dormLocks cycle-prefixed entries respect single-cycle UI visibility and preserve other cycles on toggle", () => {
  const expandedBox: OperBoxEntry[] = ["阿米娅", "夜莺"].map((name, index) => ({
    id: String(index), name, own: true, elite: 2, level: 80, potential: 1, rarity: 6,
  }));
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, expandedBox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "阿米娅" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;

  const cycle1Only = { ...draft, dormLocks: ["1:0:阿米娅"] };
  assert.equal(isDormOperatorLocked(cycle1Only, 0, "阿米娅"), false);
  assert.equal(isDormOperatorLocked(cycle1Only, 0, "阿米娅", 0), false);
  assert.equal(isDormOperatorLocked(cycle1Only, 0, "阿米娅", 1), true);
  assert.deepEqual(expandDormLocksForCycles(cycle1Only.dormLocks, 2, 1), []);
  assert.deepEqual(expandDormLocksForCycles(cycle1Only.dormLocks, 2, 2), ["1:0:阿米娅"]);

  const addedDefault = toggleDormOperatorLock(cycle1Only, layout, 0, "阿米娅");
  assert.deepEqual(addedDefault.dormLocks, ["1:0:阿米娅", "0:阿米娅"]);
  assert.equal(isDormOperatorLocked(addedDefault, 0, "阿米娅"), true);
  const removedDefault = toggleDormOperatorLock(addedDefault, layout, 0, "阿米娅");
  assert.deepEqual(removedDefault.dormLocks, ["1:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(removedDefault, 0, "阿米娅"), false);
  assert.equal(isDormOperatorLocked(removedDefault, 0, "阿米娅", 1), true);

  const bothCycles = { ...draft, dormLocks: ["0:0:阿米娅", "1:0:阿米娅"] };
  assert.equal(isDormOperatorLocked(bothCycles, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(bothCycles, 0, "阿米娅", 1), true);

  const unlockedCycle0 = toggleDormOperatorLock(bothCycles, layout, 0, "阿米娅", 0);
  assert.deepEqual(unlockedCycle0.dormLocks, ["1:0:阿米娅"]);
  const unlockedCycle1 = toggleDormOperatorLock(bothCycles, layout, 0, "阿米娅", 1);
  assert.deepEqual(unlockedCycle1.dormLocks, ["0:0:阿米娅"]);
  const addedCycle1 = toggleDormOperatorLock(draft, layout, 0, "阿米娅", 1);
  assert.deepEqual(addedCycle1.dormLocks, ["1:0:阿米娅"]);
});

test("mixed dormLocks with unprefixed shift/global lock preserve other cycles when toggling an explicit cycle off", () => {
  const expandedBox: OperBoxEntry[] = ["阿米娅"].map((name, index) => ({
    id: String(index), name, own: true, elite: 2, level: 80, potential: 1, rarity: 6,
  }));
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, expandedBox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "阿米娅" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "阿米娅" }).draft;

  const mixed = { ...draft, dormLocks: ["0:阿米娅", "1:0:阿米娅"] };
  const unlockedExplicitCycle1 = toggleDormOperatorLock(mixed, layout, 0, "阿米娅", 1);
  assert.deepEqual(unlockedExplicitCycle1.dormLocks, ["0:0:阿米娅"]);

  const shiftLockOnly = { ...draft, dormLocks: ["0:阿米娅"] };
  const unlockedWithCycles = toggleDormOperatorLock(shiftLockOnly, layout, 0, "阿米娅", 1, 3);
  assert.deepEqual(unlockedWithCycles.dormLocks, ["0:0:阿米娅", "2:0:阿米娅"]);

  const unlockedCycle2Omitted = toggleDormOperatorLock(shiftLockOnly, layout, 0, "阿米娅", 2);
  assert.deepEqual(unlockedCycle2Omitted.dormLocks, ["0:0:阿米娅", "1:0:阿米娅"]);

  const globalLock = { ...draft, dormLocks: ["阿米娅"] };
  const unlockedGlobalCycle1 = toggleDormOperatorLock(globalLock, layout, 0, "阿米娅", 1, 2);
  assert.deepEqual(unlockedGlobalCycle1.dormLocks, ["1:阿米娅", "0:0:阿米娅"]);

  const unlockedDefault = toggleDormOperatorLock(mixed, layout, 0, "阿米娅");
  assert.deepEqual(unlockedDefault.dormLocks, ["1:0:阿米娅"]);
});

test("clearing imported maaGroups with importContext sends explicit maa_groups: [] so upstream groups never resurrect", () => {
  const schedule = makeScheduleModel([{
    index: 0,
    duration_hours: 24,
    efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    events: {},
    maa_groups: [{ name: "贸易组", operators: ["但书"] }],
    rooms: [{ room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "但书" }], use_groups: true, maa_group_name: "贸易组" }],
  }]);
  const imported = createManualScheduleDraftFromScheduleModel({
    layout,
    schedule,
    fiammettaEnabled: false,
  });
  imported.importContext = {
    plans: [{
      name: "班次 1",
      Fiammetta: { enable: false, order: "pre", target: "" },
      groups: [{ name: "贸易组", operators: ["但书"] }],
      rooms: {},
    }],
  };
  assert.deepEqual(imported.shifts[0]?.maaGroups, [{ name: "贸易组", operators: ["但书"] }]);

  delete imported.shifts[0]!.maaGroups;
  const exportShifts = buildScheduleExportShiftsInput(imported, layout);
  assert.deepEqual(exportShifts[0]?.maa_groups, []);
});

test("R30 #4: layout without recycle suppresses empty_recycle in both manual evaluate and mood simulate requests while keeping draft emptyRecycle", () => {
  const layoutWithoutRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layoutWithoutRecycle),
    rooms: [
      ...layoutWithoutRecycle.rooms,
      { id: "recycle", kind: "recycle", level: 2 },
    ],
  };
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraft([12, 12]),
    layoutWithoutRecycle,
    [],
    true,
  );
  draft.shifts[0]!.emptyRecycle = true;

  const evalWithoutRecycle = buildManualEvaluateRequest({
    draft,
    layout: layoutWithoutRecycle,
    operbox: [],
    mode: "schedule",
  });
  assert.equal("empty_recycle" in (evalWithoutRecycle.shifts[0] ?? {}), false);

  const moodWithoutRecycle = buildMoodSimulateRequest({
    layout: layoutWithoutRecycle,
    operbox: [],
    draft,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
    inputVersion: "r30-4-no-recycle",
  });
  assert.equal("empty_recycle" in (moodWithoutRecycle.shifts[0] ?? {}), false);
  assert.equal(draft.shifts[0]!.emptyRecycle, true);

  const evalWithRecycle = buildManualEvaluateRequest({
    draft,
    layout: layoutWithRecycle,
    operbox: [],
    mode: "schedule",
  });
  assert.equal(evalWithRecycle.shifts[0]?.empty_recycle, true);

  const moodWithRecycle = buildMoodSimulateRequest({
    layout: layoutWithRecycle,
    operbox: [],
    draft,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
    inputVersion: "r30-4-with-recycle",
  });
  assert.equal(moodWithRecycle.shifts[0]?.empty_recycle, true);
});

test("R23 #5: inferCycleCountFromDormLocks prevents silent filtering of cycle >= 1 dorm_locks when cycles is omitted", () => {
  assert.equal(inferCycleCountFromDormLocks(undefined), 1);
  assert.equal(inferCycleCountFromDormLocks(["0:夜莺"]), 1);
  assert.equal(inferCycleCountFromDormLocks(["1:0:阿米娅"]), 2);
  assert.equal(inferCycleCountFromDormLocks(["2:0:阿米娅"], 2), 3);
  assert.equal(inferCycleCountFromDormLocks(["9:0:阿米娅"]), 7);

  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, box);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "阿米娅" }).draft;
  draft = { ...draft, dormLocks: ["1:0:阿米娅"] };

  const exportReq = buildManualExportRequest({
    result: null,
    resultOutdated: true,
    draft,
    layout,
    targetFormat: "maa",
  });
  assert.equal(exportReq.cycles, 2);
  assert.deepEqual(exportReq.dorm_locks, ["1:0:阿米娅"]);

  const evalReq = buildManualEvaluateRequest({
    draft,
    layout,
    operbox: box,
    mode: "schedule",
  });
  assert.equal(evalReq.cycles, 2);
  assert.deepEqual(evalReq.dorm_locks, ["1:0:阿米娅"]);
});

test("R24 #4: empty personal Box schedule import keeps imported operators in externalOperatorNames across reconcile", () => {
  const { layout: importedLayout, draft } = createManualScheduleDraftFromImportResponse({
    detected_format: "maa",
    layout,
    lossy_notes: [],
    schedule: {
      schedule_mode: "sequential",
      start_time: "08:00",
      external_operator_names: [],
      shifts: [{
        duration_hours: 24,
        fiammetta_target: "能天使",
        rooms: [{ room_id: "trade_1", facility: "trade_post", slots: [{ operator: "巫恋" }], skip: false }],
      }],
    },
  }, []);
  assert.deepEqual(draft.externalOperatorNames, ["巫恋", "能天使"]);
  const reconciled = reconcileManualScheduleDraft(draft, importedLayout, [], Boolean(draft.importContext));
  assert.deepEqual(reconciled.shifts[0]?.rooms.trade_1?.operators, ["巫恋", null, null]);
  assert.equal(reconciled.shifts[0]?.fiammettaTarget, "能天使");
});

test("isManualResultOutdated does not flag uncalculated drafts as outdated while still catching stale or invalidated evaluations", () => {
  const keyA = "eval-key-a";
  const keyB = "eval-key-b";
  const resultA = { evaluationKey: keyA } as ManualPlanResult;

  // Never evaluated (e.g. fresh personal draft or newly opened schedule copy): must not report outdated.
  assert.equal(isManualResultOutdated(null, "", keyA), false);
  assert.equal(isManualResultOutdated(undefined, "", keyA), false);
  assert.equal(isManualResultOutdated(null, keyA), false);

  // Evaluated once, then context change cleared supplied result (e.g. poster shift count changed): stays outdated.
  assert.equal(isManualResultOutdated(null, keyA, keyB), true);
  assert.equal(isManualResultOutdated(null, keyA, keyA), false);

  // Non-null results still require matching evaluationKey and local evaluatedKey.
  assert.equal(isManualResultOutdated({ evaluationKey: undefined } as ManualPlanResult, "", keyA), true);
  assert.equal(isManualResultOutdated(resultA, "", keyA), false);
  assert.equal(isManualResultOutdated(resultA, keyA, keyA), false);
  assert.equal(isManualResultOutdated(resultA, keyA, keyB), true);
  assert.equal(isManualResultOutdated(resultA, keyB, keyA), true);
  assert.equal(isManualResultOutdated(resultA, keyA), false);
  assert.equal(isManualResultOutdated(resultA, keyB), true);

  // Exporting without a result still treats candidates as non-fresh even when resultOutdated is false.
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, box);
  const exportReq = buildManualExportRequest({
    result: null,
    resultOutdated: isManualResultOutdated(null, "", keyA),
    draft,
    layout,
    targetFormat: "maa",
  });
  assert.equal(exportReq.preserve_fresh_candidates, false);
});
