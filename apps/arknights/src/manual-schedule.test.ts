import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { downloadManualMaa, MaaExportError, readMaaImport, rememberMaaImport, roomCapacitiesByKind, sanitizePlanAutofillSlots } from "./maa-import-export.ts";
import {
  assembleNativeManualPlanResult,
  buildManualEvaluateRequest,
  buildManualEvaluationKey,
  evaluateManualScheduleFromBackend,
  isManualResultOutdated,
  mapContractMaaToMaaJson,
  mapManualEvaluateResponseToResult,
  resolveManualMaaExport,
} from "./manual-plan-result.ts";
import type { ManualEvaluateResponse } from "@riic/contracts/solver-http";
import { buildMoodSimulateRequest } from "./mood-view-store.ts";
import { defaultMoodSettings } from "./mood-simulation/types.ts";
import { prepareMaaForExport } from "@riic/arknights-domain/maa-safety";

import {
  assignManualOperator,
  buildManualEditorRows,
  clearManualRoom,
  clearManualShift,
  createManualScheduleDraft,
  createManualScheduleDraftFromCalculator,
  expandDormLocksForCycles,
  isDormOperatorLocked,
  layoutFromMaaSchedule,
  loadManualScheduleDraft,
  MANUAL_SCHEDULE_STORAGE_KEY,
  manualScheduleDraftContentEqual,
  manualShiftTimeRanges,
  manualScheduleToMaa,
  manualRoomCapacity,
  normalizeMaaScheduleForManualImport,
  parseMaaScheduleText,
  persistManualScheduleDraft,
  reconcileManualScheduleDraft,
  resizeManualScheduleDraft,
  resizeManualShiftDurations,
  restPreviousShiftOperators,
  setManualDormAutofill,
  toggleDormOperatorLock,
  updateManualShiftBoundary,
  moveManualShiftBoundaryByHour,
  snapManualShiftDurationsToHours,
  setManualDroneTarget,
  setManualRoomProduct,
  swapManualOperators,
  withPrunedDormLocks,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import type { BaseBlueprint, MaaRoom, OperBoxEntry } from "@riic/arknights-domain/types";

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

test("saved one-shift drafts retain their assignments below the new setup minimum", () => {
  for (const version of [2, 3]) {
    const saved = JSON.stringify({
      version,
      activeShift: 0,
      fiammettaEnabled: false,
      shifts: [{
        durationHours: 9,
        rooms: { trade_1: { operators: ["阿米娅", null, null] } },
        fiammettaTarget: null,
      }],
    });
    const restored = loadManualScheduleDraft({
      getItem: () => saved,
      setItem: () => assert.fail("loading must not replace a saved draft"),
    });
    assert.equal(restored?.version, 3);
    assert.equal(restored?.shifts.length, 1);
    assert.equal(restored?.shifts[0]?.durationHours, 24);
    assert.deepEqual(restored?.shifts[0]?.rooms.trade_1?.operators, ["阿米娅", null, null]);
  }
  assert.equal(loadManualScheduleDraft({ getItem: () => JSON.stringify({ shifts: [] }), setItem: () => undefined }), null);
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
  assert.equal(reconciled.version, 3);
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

test("MAA export includes contiguous minute periods, per-shift Fiammetta targets and dorm autofill", () => {
  let draft = createManualScheduleDraft([12, 6, 6], "08:15", "period");
  draft.shifts[0]!.fiammettaTarget = "但书";
  draft = setManualDormAutofill(draft, layout, 0, "dorm_1", true);
  draft = setManualDroneTarget(draft, layout, 0, "manu_1");
  draft = setManualDroneTarget(draft, layout, 1, "trade_1");
  draft = setManualDroneTarget(draft, layout, 2, "manu_1");
  const maa = manualScheduleToMaa(draft, layout, true);
  assert.equal(maa.planTimes, "3班");
  assert.deepEqual(maa.plans.map((plan) => plan.duration), [720, 360, 360]);
  assert.deepEqual(maa.plans.map((plan) => plan.period), [
    [["08:15", "20:14"]],
    [["20:15", "23:59"], ["00:00", "02:14"]],
    [["02:15", "08:14"]],
  ]);
  assert.deepEqual(maa.plans[0]?.Fiammetta, { enable: true, target: "但书", order: "pre" });
  assert.deepEqual(maa.plans.map((plan) => plan.drones), [
    { enable: true, room: "manufacture", index: 1, rule: "all", order: "pre" },
    { enable: true, room: "manufacture", index: 1, rule: "all", order: "pre" },
    { enable: true, room: "trading", index: 1, rule: "all", order: "pre" },
  ]);
  assert.deepEqual(maa.plans[1]?.Fiammetta, { enable: false, target: "", order: "pre" });
  assert.equal(maa.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.deepEqual(maa.plans[0]?.rooms.dormitory?.[0]?.operators, []);
  assert.deepEqual(maa.plans[0]?.rooms.control?.[0], { operators: [], sort: true, skip: false, autofill: false });
  assert.equal(maa.plans[0]?.rooms.trading?.[0]?.product, "LMD");
  assert.equal(maa.plans[0]?.rooms.manufacture?.[0]?.product, "Battle Record");
  assert.equal("training" in (maa.plans[0]?.rooms ?? {}), false);
});

test("multi-day poster cycles export as sequential MAA plans without invalid daily periods", () => {
  const draft = createManualScheduleDraft([24, 24], "08:00", "period");
  const maa = manualScheduleToMaa(draft, layout, false);
  assert.deepEqual(maa.plans.map((plan) => plan.duration), [1440, 1440]);
  assert.equal(maa.plans.some((plan) => plan.period !== undefined), false);
});

test("MAA export writes Orundum for originium trading orders and Originium Shard for shard factories", () => {
  const originiumLayout: BaseBlueprint = {
    ...layout,
    rooms: layout.rooms.map((room) => {
      if (room.id === "trade_1") return { ...room, product: { trade: { order: "originium" as const } } };
      if (room.id === "manu_1") return { ...room, product: { factory: { recipe: "originium" as const } } };
      return room;
    }),
  };
  const maa = manualScheduleToMaa(createManualScheduleDraft([12]), originiumLayout, false);
  assert.equal(maa.plans[0]?.rooms.trading?.[0]?.product, "Orundum");
  assert.equal(maa.plans[0]?.rooms.manufacture?.[0]?.product, "Originium Shard");
});

test("manual production products are isolated per shift and flow to MAA export", () => {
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

  const maa = manualScheduleToMaa(draft, layout, false);
  assert.deepEqual(maa.plans.map((plan) => plan.rooms.manufacture?.[0]?.product), ["Pure Gold", "Originium Shard"]);
  assert.deepEqual(maa.plans.map((plan) => plan.rooms.trading?.[0]?.product), ["LMD", "Orundum"]);

  const cleared = clearManualShift(draft, layout, 1);
  assert.deepEqual(cleared.shifts[1]?.rooms.manu_1?.product, { factory: { recipe: "originium" } });
  assert.deepEqual(cleared.shifts[0]?.rooms.manu_1?.product, { factory: { recipe: "gold" } });
});

test("calculator results become an editable manual draft with room order, shifts, Fiammetta and training room preserved", () => {
  const draft = createManualScheduleDraftFromCalculator({
    layout,
    maa: {
      title: "求解结果",
      plans: [
        {
          name: "班次 1",
          duration: 600,
          Fiammetta: { enable: true, target: ["但书", "巫恋"], order: "pre" },
          drones: { enable: true, room: "trading", index: 1, order: "pre" },
          rooms: {
            control: [{ operators: [{ name: "菲亚梅塔", skill: 2 }], autofill: true }],
            trading: [{ operators: ["但书", null, { name: "巫恋" }] }],
            dormitory: [{ operators: ["菲亚梅塔"], autofill: false }],
          },
        },
        { name: "班次 2", rooms: { manufacture: [{ operators: ["巫恋"] }] } },
      ],
    },
    // 合法周期（24 小时）；这个用例验证房间/Fiammetta/训练室映射，时长不是重点。
    fallbackDurations: [12, 12],
    fiammettaEnabled: true,
    trainingRoomShifts: [
      { trainee: "巫恋", trainer: "菲亚梅塔" },
      { trainee: null, trainer: "但书" },
    ],
  });

  assert.deepEqual(draft.shifts.map((shift) => shift.durationHours), [12, 12]);
  assert.deepEqual(draft.shifts[0]?.rooms.control?.operators, ["菲亚梅塔", null, null, null, null]);
  assert.equal(draft.shifts[0]?.rooms.control?.autofill, true);
  assert.deepEqual(draft.shifts[0]?.rooms.trade_1?.operators, ["但书", null, "巫恋"]);
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.autofill, false);
  assert.equal(draft.shifts[0]?.fiammettaTarget, "但书");
  assert.equal(draft.shifts[0]?.droneTargetRoomId, null);
  assert.equal(draft.shifts[1]?.droneTargetRoomId, "trade_1");
  assert.deepEqual(draft.shifts[0]?.rooms.training_room?.operators, ["巫恋", "菲亚梅塔"]);
  assert.deepEqual(draft.shifts[1]?.rooms.manu_1?.operators, ["巫恋", null, null]);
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

test("external MAA schedules import periods, operator groups and operators outside the current Box", () => {
  const maa = normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    title: "外部排版",
    plans: [
      {
        name: "白班",
        period: [["08:15", "19:59"]],
        groups: [{ name: "贸易候选", operators: ["但书", "巫恋"] }],
        rooms: {
          trading: [{ operators: ["贸易候选", "巫恋"], use_operator_groups: true }],
        },
      },
      {
        name: "夜班",
        period: [["20:00", "23:59"], ["00:00", "08:14"]],
        rooms: { manufacture: [{ operators: ["未拥有", "巫恋"] }] },
      },
    ],
  })));
  const imported = reconcileManualScheduleDraft(createManualScheduleDraftFromCalculator({
    layout,
    maa,
    fallbackDurations: [],
    fiammettaEnabled: false,
    preferMaaTiming: true,
    preserveExternalOperators: true,
  }), layout, box);

  assert.equal(imported.startTime, "08:15");
  assert.deepEqual(imported.shifts.map((shift) => shift.durationHours), [11.75, 12.25]);
  assert.deepEqual(imported.shifts[0]?.rooms.trade_1?.operators, ["但书", "巫恋", null]);
  assert.deepEqual(imported.shifts[1]?.rooms.manu_1?.operators, ["未拥有", "巫恋", null]);
});

test("timed MAA imports merge midnight ranges and expand reused non-contiguous plans", () => {
  const normalized = normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "A", period: [["18:00", "23:59"], ["00:00", "05:59"], ["12:00", "13:59"]], rooms: { control: [{ operators: ["但书"] }] } },
      { name: "B", period: [["06:00", "11:59"], ["14:00", "17:59"]], rooms: { control: [{ operators: ["巫恋"] }] } },
    ],
  })));
  assert.equal(normalized.plans.length, 4);
  assert.deepEqual(normalized.plans.map((plan) => plan.period), [
    [["18:00", "23:59"], ["00:00", "05:59"]],
    [["06:00", "11:59"]],
    [["12:00", "13:59"]],
    [["14:00", "17:59"]],
  ]);
});

test("timed MAA imports give overlapping boundaries to the first matching plan", () => {
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      { period: [["00:00", "12:00"], ["08:00", "10:00"]], rooms: { control: [{ operators: ["但书"] }] } },
      { period: [["12:00", "23:59"]], rooms: { control: [{ operators: ["巫恋"] }] } },
    ],
  }));
  const original = structuredClone(source);
  const normalized = normalizeMaaScheduleForManualImport(source);
  assert.deepEqual(source, original);
  assert.deepEqual(normalized.plans.map(plan => plan.period), [
    [["00:00", "12:00"]], [["12:01", "23:59"]],
  ]);
  assert.deepEqual(normalized.plans.map(plan => plan.duration), [721, 719]);
  assert.deepEqual(normalized.plans.map(plan => plan.rooms.control?.[0]?.operators), [["但书"], ["巫恋"]]);
});

test("timed MAA imports use the first plan for uncovered time including midnight", () => {
  const normalized = normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    plans: [
      { period: [["04:00", "11:59"]], rooms: { control: [{ operators: ["但书"] }] } },
      { period: [["12:00", "23:59"]], rooms: { control: [{ operators: ["巫恋"] }] } },
    ],
  })));
  assert.deepEqual(normalized.plans.map(plan => plan.period), [
    [["00:00", "11:59"]], [["12:00", "23:59"]],
  ]);
  assert.deepEqual(normalized.plans.map(plan => plan.duration), [720, 720]);
  assert.deepEqual(normalized.plans.map(plan => plan.rooms.control?.[0]?.operators), [["但书"], ["巫恋"]]);
});

test("timed MAA imports allow an untimed first plan as the fallback", () => {
  const normalized = normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    plans: [
      { rooms: { control: [{ operators: ["但书"] }] } },
      { period: [["08:00", "19:59"]], rooms: { control: [{ operators: ["巫恋"] }] } },
    ],
  })));
  assert.deepEqual(normalized.plans.map(plan => plan.rooms.control?.[0]?.operators), [["巫恋"], ["但书"]]);
  assert.deepEqual(normalized.plans.map(plan => plan.period), [
    [["08:00", "19:59"]], [["20:00", "23:59"], ["00:00", "07:59"]],
  ]);
});

test("timed MAA imports collapse fully shadowed plans but still reject invalid times", () => {
  const normalized = normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    plans: [
      { period: [["00:00", "23:59"]], rooms: { control: [{ operators: ["但书"] }] } },
      { period: [["06:00", "11:59"]], rooms: { control: [{ operators: ["巫恋"] }] } },
    ],
  })));
  assert.equal(normalized.plans.length, 1);
  assert.equal(normalized.plans[0]?.duration, 1440);
  assert.deepEqual(normalized.plans[0]?.rooms.control?.[0]?.operators, ["但书"]);
  assert.throws(() => normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    plans: [{ period: [["25:00", "12:00"]], rooms: {} }],
  }))), /无效时间区间/);
});

test("sequential MAA imports preserve multi-day durations and plan order", () => {
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [12, 12, 12].map((hours, index) => ({ name: `Shift ${index + 1}`, duration: hours * 60, rooms: {} })),
  }));
  const normalized = normalizeMaaScheduleForManualImport(source);
  assert.deepEqual(normalized, source);
  assert.notEqual(normalized, source);
});

test("MAA layout import overrides specified room counts and imports room products", () => {
  const imported = layoutFromMaaSchedule(parseMaaScheduleText(JSON.stringify({
    plans: [{ rooms: {
      trading: [
        { product: "Originium Shard", operators: [] },
        { product: "LMD", operators: [] },
        { product: "Orundum", operators: [] },
      ],
      manufacture: [
        { product: "Battle Record", operators: [] },
        { product: "Gold", operators: [] },
        { product: "originium", operators: [] },
      ],
    } }],
  })), layout);
  assert.equal(imported.rooms.filter((room) => room.kind === "trade_post").length, 3);
  assert.equal(imported.rooms.filter((room) => room.kind === "factory").length, 3);
  assert.deepEqual(imported.rooms.filter((room) => room.kind === "trade_post").map((room) => (
    room.product && "trade" in room.product ? room.product.trade.order : null
  )), ["originium", "gold", "originium"]);
  assert.deepEqual(imported.rooms.filter((room) => room.kind === "factory").map((room) => (
    room.product && "factory" in room.product ? room.product.factory.recipe : null
  )), ["battle_record", "gold", "originium"]);
});

test("MAA layout import preserves current products when the file omits or does not recognize them", () => {
  const imported = layoutFromMaaSchedule(parseMaaScheduleText(JSON.stringify({
    plans: [{ rooms: {
      trading: [{ operators: [] }],
      manufacture: [{ product: "unknown product", operators: [] }],
    } }],
  })), layout);
  const importedTrade = imported.rooms.find((room) => room.id === "trade_1");
  const importedFactory = imported.rooms.find((room) => room.id === "manu_1");
  assert.ok(importedTrade?.product && "trade" in importedTrade.product);
  assert.ok(importedFactory?.product && "factory" in importedFactory.product);
  assert.equal(importedTrade.product.trade.order, "gold");
  assert.equal(importedFactory.product.factory.recipe, "battle_record");
});

test("MAA schedule import rejects JSON without valid plans and rooms", () => {
  assert.throws(() => parseMaaScheduleText("{}"), /plans/);
  assert.throws(() => parseMaaScheduleText(JSON.stringify({ plans: [{}] })), /rooms/);
});

test("all ten MAA facilities survive import, local reload and download across three shifts", () => {
  const plans = [0, 1, 2].map(i => ({
    name: String(i), duration: 480,
    groups: [{ name: "回收组", operators: [`回收甲${i}`, `回收乙${i}`] }],
    rooms: {
      ...Object.fromEntries(["control", "trading", "manufacture", "power", "dormitory", "meeting", "hire", "processing"]
        .map(kind => [kind, [{ operators: [kind + i] }]])),
      dormitory: [{ operators: ["dormitory" + i], candidates: ["备用宿舍"], skip: true }],
      training: [{ operatorsA: [`协助${i}`, "备用协助"], operatorsB: i ? [`受训${i}`, "备用受训"] : [], skip: false }],
      recycle: [{ operators: ["回收组"], use_operator_groups: true, candidates: ["备用回收"] }],
    },
  }));
  const maa = parseMaaScheduleText(JSON.stringify({ plans }));
  const importedLayout = layoutFromMaaSchedule(maa, layout);
  const draft = createManualScheduleDraftFromCalculator({
    maa, layout: importedLayout, fiammettaEnabled: false, fallbackDurations: [],
    preferMaaTiming: true, preserveExternalOperators: true,
  });
  const stored = loadManualScheduleDraft({ getItem: () => JSON.stringify(draft), setItem() {} });
  assert.ok(stored);
  const restored = reconcileManualScheduleDraft(stored, importedLayout, []);
  const downloaded = prepareMaaForExport(manualScheduleToMaa(restored, importedLayout, false), true, false, true);
  downloaded.plans.forEach((plan, i) => {
    assert.deepEqual(restored.shifts[i]?.rooms.recycling_station?.operators, [`回收甲${i}`, `回收乙${i}`]);
    assert.deepEqual(restored.shifts[i]?.rooms.training_room?.operators, [i ? `受训${i}` : null, `协助${i}`]);
    assert.deepEqual(plan.rooms.training, plans[i]!.rooms.training);
    assert.deepEqual(plan.rooms.recycle?.[0]?.operators, ["回收组"]);
    assert.equal(plan.rooms.recycle?.[0]?.use_operator_groups, true);
    assert.deepEqual(plan.rooms.recycle?.[0]?.candidates, ["备用回收"]);
    assert.deepEqual(plan.groups, plans[i]!.groups);
    assert.deepEqual(plan.rooms.dormitory?.[0]?.candidates, ["备用宿舍"]);
    assert.equal(plan.rooms.dormitory?.[0]?.skip, true);
    for (const kind of ["control", "trading", "manufacture", "power", "dormitory", "meeting", "hire", "processing"] as const) {
      assert.deepEqual(plan.rooms[kind]?.[0]?.operators, [kind + i]);
    }
  });
});

test("annotated MAA documents preserve original intent on download and apply edits only to changed fields", () => {
  const source = parseMaaScheduleText(`{
    // A URL inside a string is not a comment.
    "title":"https://example.test/base","description":"夜班",
    "plans":[{"name":"早班","description":"交接","description_post":"结束","duration":360,
      "period":[["22:00","23:59"],["00:00","06:00"]],
      "Fiammetta":{"target":["银灰","巫恋"],"order":"post"},
      "drones":{"room":"trading","index":1,"order":"post","rule":"all"},
      "rooms":{"power":[],"trading":[{"product":"LMD","sort":false}],
        "manufacture":[{"operators":["芬"],"product":"Dualchip","sort":false}],
        "dormitory":[{}],"recycle":[{"operators":["芬","克洛丝"]}],
        "training":[{"operatorsA":["杜宾","备用"],"operatorsB":["银灰"]}]}},
      {"name":"晚班" /* example omits its rooms */}]
  }`);
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const importedLayout = layoutFromMaaSchedule(normalized, layout);
  const converted = createManualScheduleDraftFromCalculator({
    maa: normalized, layout: importedLayout, fiammettaEnabled: true, fallbackDurations: [],
    preferMaaTiming: true, preserveExternalOperators: true,
  });
  const draft = reconcileManualScheduleDraft(converted, importedLayout, [], true);
  const baseline = manualScheduleToMaa(draft, importedLayout, true);
  draft.maaImport = rememberMaaImport(source, baseline, indexes);
  const restored = loadManualScheduleDraft({ getItem: () => JSON.stringify(draft), setItem() {} })!;
  assert.deepEqual(restored.shifts[0]!.rooms.recycling_station!.operators, ["芬","克洛丝"]);
  assert.deepEqual(downloadManualMaa(restored, manualScheduleToMaa(restored, importedLayout, true)), source);
  const edited = assignManualOperator({ draft: restored, layout: importedLayout, shiftIndex: 0,
    roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;
  const expected = structuredClone(source);
  expected.plans[0]!.rooms.trading![0]!.operators = ["但书"];
  assert.deepEqual(downloadManualMaa(edited, manualScheduleToMaa(edited, importedLayout, true)), expected);
});

test("MAA recycle rooms use the blueprint identity once and keep its configured level", () => {
  for (const id of ["recycling_station", "custom_recycle"]) {
    const current: BaseBlueprint = {
      ...structuredClone(layout),
      rooms: [...structuredClone(layout.rooms), { id, kind: "recycle", level: 2 }],
    };
    const source = parseMaaScheduleText(JSON.stringify({ plans: [{ name: "test", duration: 720, rooms: {
      recycle: [{ operators: ["红云", "稀音"], candidates: ["备用回收"], product: "ignored" }],
    } }] }));
    const imported = layoutFromMaaSchedule(source, current);
    assert.deepEqual(imported.rooms.filter(room => room.kind === "recycle"), [{ id, kind: "recycle", level: 2 }]);
    const draft = createManualScheduleDraftFromCalculator({
      maa: source, layout: imported, fallbackDurations: [], fiammettaEnabled: false,
      preferMaaTiming: true, preserveExternalOperators: true,
    });
    const restored = reconcileManualScheduleDraft(loadManualScheduleDraft({
      getItem: () => JSON.stringify(draft), setItem() {},
    })!, imported);
    assert.deepEqual(restored.shifts[0]!.rooms[id]!.operators, ["红云", "稀音"]);
    const currentMaa = manualScheduleToMaa(restored, imported, false);
    const rooms = prepareMaaForExport(currentMaa).plans[0]!.rooms.recycle!;
    assert.equal(rooms.length, 1);
    assert.deepEqual(rooms[0]!.operators, ["红云", "稀音"]);
    assert.deepEqual(rooms[0]!.candidates, ["备用回收"]);
    assert.equal("product" in rooms[0]!, false);
    assert.deepEqual(current.rooms.at(-1), { id, kind: "recycle", level: 2 });

    // R15 #3: editor rows must expose the real blueprint roomId, level, and slots for custom recycle IDs.
    for (const activePlan of [currentMaa.plans[0], undefined]) {
      const editorRows = buildManualEditorRows({ layout: imported, draft: restored, activeShift: 0, activePlan });
      const recycleRow = editorRows.find((row) => row.group === "recycle");
      assert.equal(recycleRow?.roomId, id);
      assert.equal(recycleRow?.level, 2);
      assert.deepEqual(recycleRow?.operators, ["红云", "稀音"]);
      assert.deepEqual(recycleRow?.slotAssignments?.map((slot) => slot?.name ?? null), ["红云", "稀音"]);
    }

    const rowId = buildManualEditorRows({
      layout: imported,
      draft: restored,
      activeShift: 0,
      activePlan: currentMaa.plans[0],
    }).find((row) => row.group === "recycle")!.roomId;
    const reassigned = assignManualOperator({
      draft: restored,
      layout: imported,
      shiftIndex: 0,
      roomId: rowId,
      slotIndex: 0,
      operator: "风笛",
    }).draft;
    assert.deepEqual(reassigned.shifts[0]!.rooms[id]!.operators, ["风笛", "稀音"]);
    const reassignedRow = buildManualEditorRows({
      layout: imported,
      draft: reassigned,
      activeShift: 0,
      activePlan: manualScheduleToMaa(reassigned, imported, false).plans[0],
    }).find((row) => row.group === "recycle");
    assert.equal(reassignedRow?.roomId, id);
    assert.deepEqual(reassignedRow?.operators, ["风笛", "稀音"]);

    const cleared = clearManualRoom(reassigned, imported, 0, rowId);
    assert.deepEqual(cleared.shifts[0]!.rooms[id]!.operators, [null, null]);
    const clearedRow = buildManualEditorRows({
      layout: imported,
      draft: cleared,
      activeShift: 0,
      activePlan: manualScheduleToMaa(cleared, imported, false).plans[0],
    }).find((row) => row.group === "recycle");
    assert.equal(clearedRow?.roomId, id);
    assert.deepEqual(clearedRow?.operators, []);
    assert.deepEqual(clearedRow?.slotAssignments, [undefined, undefined]);
  }
  const level1Layout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: [...structuredClone(layout.rooms), { id: "custom_recycle", kind: "recycle", level: 1 }],
  };
  const level1Draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), level1Layout);
  const level1Row = buildManualEditorRows({
    layout: level1Layout,
    draft: level1Draft,
    activeShift: 0,
    activePlan: undefined,
  }).find((row) => row.group === "recycle");
  assert.equal(level1Row?.roomId, "custom_recycle");
  assert.equal(level1Row?.level, 1);
  assert.equal(level1Row?.slotAssignments?.length, 1);
});

test("MAA special rooms preserve single training roles and omit untouched empty assignments", () => {
  const current: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: [...structuredClone(layout.rooms), { id: "recycling_station", kind: "recycle", level: 3 }],
  };
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), current);
  const empty = manualScheduleToMaa(draft, current, false);
  assert.equal(empty.plans[0]!.rooms.training, undefined);
  assert.equal(empty.plans[0]!.rooms.recycle, undefined);
  draft = assignManualOperator({ draft, layout: current, shiftIndex: 0, roomId: "training_room", slotIndex: 0, operator: "银灰" }).draft;
  draft = assignManualOperator({ draft, layout: current, shiftIndex: 1, roomId: "training_room", slotIndex: 1, operator: "杜宾" }).draft;
  const before = structuredClone(draft);
  const maa = prepareMaaForExport(manualScheduleToMaa(draft, current, false));
  assert.deepEqual(maa.plans[0]!.rooms.training, [{ operatorsB: ["银灰"], operatorsA: [] }]);
  assert.deepEqual(maa.plans[1]!.rooms.training, [{ operatorsB: [], operatorsA: ["杜宾"] }]);
  assert.deepEqual(draft, before);
  const imported = createManualScheduleDraftFromCalculator({
    layout: current, maa, fallbackDurations: [], fiammettaEnabled: false,
    preferMaaTiming: true, preserveExternalOperators: true,
  });
  assert.deepEqual(imported.shifts[0]!.rooms.training_room!.operators, ["银灰", null]);
  assert.deepEqual(imported.shifts[1]!.rooms.training_room!.operators, [null, "杜宾"]);
});

test("MAA downloads omit unedited padding shifts and export a padding shift once edited", () => {
  const source = parseMaaScheduleText(JSON.stringify({ plans: [{ name: "only", duration: 720, rooms: {
    training: [{ operatorsA: ["杜宾"], operatorsB: [] }],
    recycle: [{ operators: ["红云"] }],
  } }] }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const importedLayout = layoutFromMaaSchedule(normalized, layout);
  const draft = createManualScheduleDraftFromCalculator({
    layout: importedLayout, maa: normalized, fallbackDurations: [], fiammettaEnabled: false,
    preferMaaTiming: true, preserveExternalOperators: true,
  });
  const baseline = manualScheduleToMaa(draft, importedLayout, false);
  assert.equal(draft.shifts.length, 2);
  draft.maaImport = rememberMaaImport(source, baseline, indexes);
  assert.deepEqual(downloadManualMaa(draft, baseline), source);
  const changed = assignManualOperator({ draft, layout: importedLayout, shiftIndex: 1,
    roomId: "training_room", slotIndex: 0, operator: "银灰" }).draft;
  const exported = downloadManualMaa(changed, manualScheduleToMaa(changed, importedLayout, false));
  assert.equal(exported.plans.length, 2);
  assert.deepEqual(exported.plans[0]!.rooms, source.plans[0]!.rooms);
  assert.deepEqual(exported.plans[1]!.rooms.training, [{ operatorsB: ["银灰"], operatorsA: [] }]);
});

test("legacy v1/v3 manual drafts load losslessly without dormLocks and preserve dormLocks when present", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  const legacyV1 = {
    version: 1,
    startTime: "08:00",
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: [
      { durationHours: 12, rooms: { dorm_1: { operators: ["夜莺", null, null, null, null] } }, fiammettaTarget: null, droneTargetRoomId: null },
      { durationHours: 12, rooms: { trade_1: { operators: ["但书", null, null] } }, fiammettaTarget: null, droneTargetRoomId: null },
    ],
  };
  store.set(MANUAL_SCHEDULE_STORAGE_KEY, JSON.stringify(legacyV1));
  const restoredLegacy = loadManualScheduleDraft(storage);
  assert.ok(restoredLegacy);
  assert.equal(restoredLegacy.version, 3);
  assert.equal(restoredLegacy.dormLocks, undefined);
  assert.equal(restoredLegacy.shifts[0]!.rooms.dorm_1!.operators[0], "夜莺");

  const withLocks = { ...restoredLegacy, dormLocks: ["0:夜莺", "-1:夜莺", "0:夜莺", "0:1:阿米娅", "9:夜莺"] };
  persistManualScheduleDraft(storage, withLocks);
  const restoredWithLocks = loadManualScheduleDraft(storage);
  assert.deepEqual(restoredWithLocks?.dormLocks, ["0:夜莺", "0:1:阿米娅"]);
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

  // Non-dorm operator cannot be dorm-locked.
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

  // Explicit 0-based cycle:shift:operator witness "0:1:阿米娅" must survive reconcile and map strictly to cycle 0, shift 1.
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

  // Replacing a locked dorm operator in slot 0 prunes their lock.
  const replaced = assignManualOperator({ draft: locked, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: null }).draft;
  assert.deepEqual(replaced.dormLocks, ["1:巫恋"]);

  // Moving a locked dorm operator out of dorm into a working room prunes their lock.
  const movedOut = assignManualOperator({ draft: locked, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "夜莺", moveExisting: true }).draft;
  assert.deepEqual(movedOut.dormLocks, ["1:巫恋"]);

  // Clearing room / shift / restPreviousShiftOperators / resize / reconcile all prune invalidated locks.
  const clearedRoom = clearManualRoom(locked, layout, 0, "dorm_1");
  assert.deepEqual(clearedRoom.dormLocks, ["1:巫恋"]);

  const clearedShift = clearManualShift(locked, layout, 1);
  assert.deepEqual(clearedShift.dormLocks, ["0:夜莺"]);

  const rested = restPreviousShiftOperators(locked, layout, 1);
  assert.deepEqual(rested.dormLocks, ["0:夜莺"]);

  const shrunk = resizeManualScheduleDraft(locked, [24]);
  assert.deepEqual(shrunk.dormLocks, ["0:夜莺"]);

  const missingBox = expandedBox.filter((entry) => entry.name !== "巫恋");
  const reconciled = reconcileManualScheduleDraft(locked, layout, missingBox);
  assert.deepEqual(reconciled.dormLocks, ["0:夜莺"]);
});

test("dormLocks cycle-prefixed entries respect single-cycle UI visibility and preserve other cycles on toggle", () => {
  const expandedBox: OperBoxEntry[] = ["阿米娅", "夜莺"].map((name, index) => ({
    id: String(index), name, own: true, elite: 2, level: 80, potential: 1, rarity: 6,
  }));
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, expandedBox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "阿米娅" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;

  // Cycle-1-only lock "1:0:阿米娅" must NOT appear locked in default/single-cycle (cycle 0) UI.
  const cycle1Only = { ...draft, dormLocks: ["1:0:阿米娅"] };
  assert.equal(isDormOperatorLocked(cycle1Only, 0, "阿米娅"), false);
  assert.equal(isDormOperatorLocked(cycle1Only, 0, "阿米娅", 0), false);
  assert.equal(isDormOperatorLocked(cycle1Only, 0, "阿米娅", 1), true);
  assert.deepEqual(expandDormLocksForCycles(cycle1Only.dormLocks, 2, 1), []);
  assert.deepEqual(expandDormLocksForCycles(cycle1Only.dormLocks, 2, 2), ["1:0:阿米娅"]);

  // Toggling in default UI adds shift lock "0:阿米娅" without deleting "1:0:阿米娅"; toggling again restores ["1:0:阿米娅"].
  const addedDefault = toggleDormOperatorLock(cycle1Only, layout, 0, "阿米娅");
  assert.deepEqual(addedDefault.dormLocks, ["1:0:阿米娅", "0:阿米娅"]);
  assert.equal(isDormOperatorLocked(addedDefault, 0, "阿米娅"), true);
  const removedDefault = toggleDormOperatorLock(addedDefault, layout, 0, "阿米娅");
  assert.deepEqual(removedDefault.dormLocks, ["1:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(removedDefault, 0, "阿米娅"), false);
  assert.equal(isDormOperatorLocked(removedDefault, 0, "阿米娅", 1), true);

  // Explicit cycle argument targets only that cycle without deleting locks for other cycles.
  const bothCycles = { ...draft, dormLocks: ["0:0:阿米娅", "1:0:阿米娅"] };
  assert.equal(isDormOperatorLocked(bothCycles, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(bothCycles, 0, "阿米娅", 1), true);

  const unlockedCycle0 = toggleDormOperatorLock(bothCycles, layout, 0, "阿米娅", 0);
  assert.deepEqual(unlockedCycle0.dormLocks, ["1:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(unlockedCycle0, 0, "阿米娅", 0), false);
  assert.equal(isDormOperatorLocked(unlockedCycle0, 0, "阿米娅", 1), true);

  const unlockedCycle1 = toggleDormOperatorLock(bothCycles, layout, 0, "阿米娅", 1);
  assert.deepEqual(unlockedCycle1.dormLocks, ["0:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(unlockedCycle1, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(unlockedCycle1, 0, "阿米娅", 1), false);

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

  // 1. Mixed ["0:阿米娅", "1:0:阿米娅"] with explicit cycle=1 unlock must preserve cycle 0 as "0:0:阿米娅".
  const mixed = { ...draft, dormLocks: ["0:阿米娅", "1:0:阿米娅"] };
  const unlockedExplicitCycle1 = toggleDormOperatorLock(mixed, layout, 0, "阿米娅", 1);
  assert.deepEqual(unlockedExplicitCycle1.dormLocks, ["0:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(unlockedExplicitCycle1, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(unlockedExplicitCycle1, 0, "阿米娅", 1), false);
  assert.deepEqual(expandDormLocksForCycles(unlockedExplicitCycle1.dormLocks, 2, 2), ["0:0:阿米娅"]);

  // 2. Explicit cycles=3 splits unprefixed "0:阿米娅" into [0..2] \ {1}.
  const shiftLockOnly = { ...draft, dormLocks: ["0:阿米娅"] };
  const unlockedWithCycles = toggleDormOperatorLock(shiftLockOnly, layout, 0, "阿米娅", 1, 3);
  assert.deepEqual(unlockedWithCycles.dormLocks, ["0:0:阿米娅", "2:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(unlockedWithCycles, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(unlockedWithCycles, 0, "阿米娅", 1), false);
  assert.equal(isDormOperatorLocked(unlockedWithCycles, 0, "阿米娅", 2), true);

  // 2b. Explicit cycle=2 with omitted cycles on ["0:阿米娅"] expands knownCycles to 0..=2 and keeps 0:0 and 1:0.
  const shiftLockOmittedCycles = { ...draft, dormLocks: ["0:阿米娅"] };
  const unlockedCycle2Omitted = toggleDormOperatorLock(shiftLockOmittedCycles, layout, 0, "阿米娅", 2);
  assert.deepEqual(unlockedCycle2Omitted.dormLocks, ["0:0:阿米娅", "1:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(unlockedCycle2Omitted, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(unlockedCycle2Omitted, 0, "阿米娅", 1), true);
  assert.equal(isDormOperatorLocked(unlockedCycle2Omitted, 0, "阿米娅", 2), false);

  // 3. Global unprefixed lock "阿米娅" with explicit cycle=1 & cycles=2 keeps other shift lock + cycle 0 of target shift.
  const globalLock = { ...draft, dormLocks: ["阿米娅"] };
  const unlockedGlobalCycle1 = toggleDormOperatorLock(globalLock, layout, 0, "阿米娅", 1, 2);
  assert.deepEqual(unlockedGlobalCycle1.dormLocks, ["1:阿米娅", "0:0:阿米娅"]);
  assert.equal(isDormOperatorLocked(unlockedGlobalCycle1, 0, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(unlockedGlobalCycle1, 0, "阿米娅", 1), false);
  assert.equal(isDormOperatorLocked(unlockedGlobalCycle1, 1, "阿米娅", 0), true);
  assert.equal(isDormOperatorLocked(unlockedGlobalCycle1, 1, "阿米娅", 1), true);

  // 4. Default UI (no explicit cycle) on mixed ["0:阿米娅", "1:0:阿米娅"] still removes "0:阿米娅" and keeps "1:0:阿米娅".
  const unlockedDefault = toggleDormOperatorLock(mixed, layout, 0, "阿米娅");
  assert.deepEqual(unlockedDefault.dormLocks, ["1:0:阿米娅"]);
});

test("MAA 3-way merge drops occupied or disabled autofill_slots and respects room capacity", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (
      room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room
    )),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    title: "宿舍槽位测试",
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["玫兰莎"], autofill: true, autofill_slots: [1] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  assert.deepEqual(draft.shifts[0]?.rooms.dorm_1?.autofillSlots, [1]);
  assert.deepEqual(
    buildManualEvaluateRequest({ draft, layout: twoBedLayout, operbox: [], mode: "schedule" })
      .shifts[0]?.rooms?.dorm_1?.autofill_slots,
    [1],
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, twoBedLayout, false), indexes);

  // User fills slot 1 with 香草 -> autofillSlots is cleared and request explicitly sends autofill_slots: [] so Rust never inherits [1].
  draft = assignManualOperator({
    draft,
    layout: twoBedLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 1,
    operator: "香草",
  }).draft;
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.autofillSlots, undefined);
  assert.deepEqual(
    buildManualEvaluateRequest({ draft, layout: twoBedLayout, operbox: [], mode: "schedule" })
      .shifts[0]?.rooms?.dorm_1?.autofill_slots,
    [],
  );

  // Fresh backend ManualEvaluateResponse (with empty candidates/autofill_slots) mapped via mapManualEvaluateResponseToResult + resolveManualMaaExport must NOT resurrect [1]!
  const freshBackendResponse: ManualEvaluateResponse = {
    mode: "schedule",
    daily: {
      trade: 0,
      manufacture: 0,
      power: 0,
      production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
    },
    drone_accounting: {
      per_shift: [],
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
      total_battle_records_per_day: 0,
    },
    effective_dorm_locks: [],
    elapsed_ms: 2,
    maa_lossy_notes: [],
    maa_plan: {
      title: "宿舍槽位测试",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            dormitory: [{ operators: ["玫兰莎", "香草"], sort: true, skip: false, autofill: true, candidates: [] }],
          },
        },
        {
          name: "班次 2",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {},
        },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  };
  const freshResult = mapManualEvaluateResponseToResult({
    layout: twoBedLayout,
    response: freshBackendResponse,
    evaluationKey: "k-af",
  });
  const downloadedFromBackend = downloadManualMaa(draft, freshResult.maa, true, false, twoBedLayout);
  const exportedDorm = downloadedFromBackend.plans[0]?.rooms.dormitory?.[0] as { operators: unknown[]; autofill?: boolean; autofill_slots?: number[]; candidates?: string[] };
  assert.deepEqual(exportedDorm.operators, ["玫兰莎", "香草"]);
  assert.equal("autofill_slots" in exportedDorm, false);
  assert.equal("candidates" in exportedDorm, false);

  const resolvedExport = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: manualScheduleToMaa(draft, twoBedLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedLayout,
  });
  assert.equal("autofill_slots" in (resolvedExport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.equal("candidates" in (resolvedExport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  // Partial occupancy + autofill=false + out-of-capacity indices are all pruned consistently.
  const multiSlotSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["玫兰莎"], autofill: true, autofill_slots: [1, 3, 4] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const fiveBedLayout = structuredClone(layout);
  const multiIdx: number[] = [];
  const multiNorm = normalizeMaaScheduleForManualImport(multiSlotSource, multiIdx);
  let multiDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: multiNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  multiDraft.maaImport = rememberMaaImport(multiSlotSource, manualScheduleToMaa(multiDraft, fiveBedLayout, false), multiIdx);
  multiDraft = assignManualOperator({
    draft: multiDraft,
    layout: fiveBedLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 1,
    operator: "香草",
  }).draft;

  const partialDownload = downloadManualMaa(multiDraft, manualScheduleToMaa(multiDraft, fiveBedLayout, false), true, false, fiveBedLayout);
  const partialDorm = partialDownload.plans[0]?.rooms.dormitory?.[0] as { autofill_slots?: number[] };
  assert.deepEqual(partialDorm.autofill_slots, [3, 4]);

  // If exported against a 2-bed dorm layout, indices >= 2 are also stripped.
  const twoBedPruned = downloadManualMaa(multiDraft, manualScheduleToMaa(multiDraft, twoBedLayout, false), true, false, twoBedLayout);
  assert.equal("autofill_slots" in (twoBedPruned.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  // Disabling autofill clears autofill_slots in downloaded MAA, evaluate request, mood request, and reconcile.
  const disabledDorm = setManualDormAutofill(multiDraft, fiveBedLayout, 0, "dorm_1", false);
  const disabledDownload = downloadManualMaa(disabledDorm, manualScheduleToMaa(disabledDorm, fiveBedLayout, false), true, false, fiveBedLayout);
  const disabledExportDorm = disabledDownload.plans[0]?.rooms.dormitory?.[0] as { autofill?: boolean; autofill_slots?: number[] };
  assert.equal(disabledExportDorm.autofill, false);
  assert.equal("autofill_slots" in disabledExportDorm, false);

  const corrupted = structuredClone(multiDraft);
  corrupted.shifts[0]!.rooms.dorm_1 = { operators: ["玫兰莎", "香草", null, null, null], autofill: false, autofillSlots: [1, 3] };
  assert.equal(
    buildManualEvaluateRequest({ draft: corrupted, layout: fiveBedLayout, operbox: [], mode: "schedule" }).shifts[0]?.rooms?.dorm_1?.autofill_slots,
    undefined,
  );
  assert.equal(
    buildMoodSimulateRequest({
      layout: fiveBedLayout,
      operbox: [],
      draft: corrupted,
      settings: defaultMoodSettings(),
      fiammettaEnabled: false,
      inputVersion: "v1:af",
    }).shifts[0]?.rooms?.dorm_1?.autofill_slots,
    undefined,
  );
  const reconciledCorrupted = reconcileManualScheduleDraft(corrupted, fiveBedLayout, [], true);
  assert.equal(reconciledCorrupted.shifts[0]?.rooms.dorm_1?.autofillSlots, undefined);
});

test("resizing shifts 3 -> 2 -> 3 drops deleted maaImport plans so a new shift never inherits old shift metadata", () => {
  const source = parseMaaScheduleText(JSON.stringify({
    title: "三班导入",
    planTimes: "3班",
    plans: [
      {
        name: "一班",
        duration: 720,
        rooms: { control: [{ operators: ["阿米娅"] }] },
      },
      {
        name: "二班",
        duration: 360,
        rooms: { control: [{ operators: ["菲亚梅塔"] }] },
      },
      {
        name: "旧第3班",
        description: "旧三班描述",
        duration: 360,
        groups: [{ name: "旧候补组", operators: ["但书"] }],
        rooms: {
          trading: [{ operators: ["但书"], skip: true, candidates: ["巫恋"] }],
          dormitory: [{ operators: ["玫兰莎"], autofill: true, autofill_slots: [1] }],
        },
      },
    ],
  }));

  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const importedLayout = layoutFromMaaSchedule(normalized, layout);
  const imported = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: importedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    importedLayout,
    [],
    true,
  );
  imported.maaImport = rememberMaaImport(source, manualScheduleToMaa(imported, importedLayout, false), indexes);

  // Shrink 3 -> 2 (even with matching [12, 6] durations, deleted plan 3 must not reappear via keepTiming).
  const shrunkSameDurations = resizeManualScheduleDraft(imported, [12, 6]);
  assert.ok(shrunkSameDurations.maaImport);
  const shrunkImportRecord = readMaaImport(shrunkSameDurations.maaImport);
  assert.deepEqual(shrunkImportRecord.sourceIndexes, [0, 1]);
  assert.equal(shrunkImportRecord.baseline.plans.length, 2);
  assert.equal(shrunkImportRecord.original.plans.length, 2);
  const shrunkExport = downloadManualMaa(shrunkSameDurations, manualScheduleToMaa(shrunkSameDurations, importedLayout, false));
  assert.equal(shrunkExport.plans.length, 2);
  assert.deepEqual(shrunkExport.plans.map((plan) => plan.name), ["一班", "二班"]);

  // Standard 3 -> 2 -> 3 flow without editing the newly created 3rd shift.
  const shrunk = resizeManualScheduleDraft(imported, resizeManualShiftDurations([12, 6, 6], 2));
  const expanded = resizeManualScheduleDraft(shrunk, resizeManualShiftDurations(shrunk.shifts.map((s) => s.durationHours), 3));
  assert.ok(expanded.maaImport);
  const expandedRecord = readMaaImport(expanded.maaImport);
  assert.deepEqual(expandedRecord.sourceIndexes, [0, 1, null]);
  assert.equal(expandedRecord.baseline.plans.length, 3);
  assert.equal(expandedRecord.original.plans.length, 2);

  // Download MAA: shift 0 & 1 keep imported names; shift 2 must NOT inherit 旧第3班 / skip: true / candidates / groups / autofill_slots; planTimes matches Rust "3班".
  const exported = downloadManualMaa(expanded, manualScheduleToMaa(expanded, importedLayout, false));
  assert.equal(exported.planTimes, "3班");
  assert.equal(exported.plans.length, 3);
  assert.equal(exported.plans[0]?.name, "一班");
  assert.equal(exported.plans[1]?.name, "二班");
  assert.equal(exported.plans[2]?.name, "班次 3");
  assert.equal(exported.plans[2]?.description, undefined);
  assert.equal(exported.plans[2]?.groups, undefined);
  assert.equal(exported.plans[2]?.rooms.trading?.[0]?.skip, false);
  assert.equal(exported.plans[2]?.rooms.trading?.[0]?.candidates, undefined);
  assert.equal("autofill_slots" in (exported.plans[2]?.rooms.dormitory?.[0] ?? {}), false);

  // Evaluate request maa_import payload also cannot let Rust re-claim deleted 3rd shift.
  const evalReq = buildManualEvaluateRequest({ draft: expanded, layout: importedLayout, operbox: [], mode: "schedule" });
  const sentRecord = readMaaImport(evalReq.maa_import!.raw_json!);
  assert.deepEqual(sentRecord.sourceIndexes, [0, 1, null]);
  assert.equal(sentRecord.original.plans.length, 2);
  assert.equal(sentRecord.baseline.plans.length, 3);

  // Unmapped shadowed plan in original stays preserved while dropped mapped plan is removed, and dropping all mapped plans clears maaImport.
  const shadowedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "激活0", period: [["00:00", "11:59"]], rooms: { control: [{ operators: ["阿米娅"] }] } },
      { name: "被遮蔽", period: [["02:00", "05:00"]], rooms: { control: [{ operators: ["杜宾"] }] } },
      { name: "激活1", period: [["12:00", "23:59"]], rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
    ],
  }));
  const shadowIdx: number[] = [];
  const shadowNorm = normalizeMaaScheduleForManualImport(shadowedSource, shadowIdx);
  assert.deepEqual(shadowIdx, [0, 2]);
  const shadowDraft = createManualScheduleDraftFromCalculator({
    layout,
    maa: shadowNorm,
    fallbackDurations: [],
    fiammettaEnabled: false,
    preferMaaTiming: true,
    preserveExternalOperators: true,
  });
  shadowDraft.maaImport = rememberMaaImport(shadowedSource, manualScheduleToMaa(shadowDraft, layout, false), shadowIdx);
  const shadowShrunk = resizeManualScheduleDraft(shadowDraft, [24]);
  const shadowRec = readMaaImport(shadowShrunk.maaImport!);
  assert.deepEqual(shadowRec.sourceIndexes, [0]);
  assert.deepEqual(shadowRec.original.plans.map((p) => p.name), ["激活0", "被遮蔽"]);

  const singleSource = parseMaaScheduleText(JSON.stringify({ plans: [{ name: "唯一", duration: 720, rooms: {} }] }));
  const singleBaseline = manualScheduleToMaa(createManualScheduleDraft([12, 12]), layout, false);
  const singleDraft = createManualScheduleDraft([12, 12]);
  singleDraft.maaImport = JSON.stringify({
    original: singleSource,
    baseline: singleBaseline,
    sourceIndexes: [null, 0],
  });
  const clearedAllOriginal = resizeManualScheduleDraft(singleDraft, [24]);
  assert.equal(clearedAllOriginal.maaImport, undefined);
});

test("sparse 5-bed dorm [甲, null, null, 乙, null] + autofill_slots [1, 3] round-trips without compressing nulls or shifting slots", () => {
  const source = parseMaaScheduleText(JSON.stringify({
    title: "稀疏宿舍往返",
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["甲"], autofill: true, autofill_slots: [1, 3] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, layout, false), indexes);

  // Assign 乙 to bed index 3 -> draft is [甲, null, null, 乙, null] with remaining autofillSlots [1].
  draft = assignManualOperator({
    draft,
    layout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 3,
    operator: "乙",
  }).draft;
  assert.deepEqual(draft.shifts[0]?.rooms.dorm_1?.operators, ["甲", null, null, "乙", null]);
  assert.deepEqual(draft.shifts[0]?.rooms.dorm_1?.autofillSlots, [1]);

  // Evaluate request keeps exact coordinates and [1].
  const evalReq = buildManualEvaluateRequest({ draft, layout, operbox: [], mode: "schedule" });
  assert.deepEqual(evalReq.shifts[0]?.rooms?.dorm_1?.operators, ["甲", null, null, "乙", null]);
  assert.deepEqual(evalReq.shifts[0]?.rooms?.dorm_1?.autofill_slots, [1]);

  // Direct local download (without backend eval) preserves positional null slots and autofill_slots [1] (NOT [甲, 乙] + [3]).
  const directCurrent = manualScheduleToMaa(draft, layout, false);
  assert.deepEqual(directCurrent.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲", null, null, "乙"]);
  assert.deepEqual(directCurrent.plans[0]?.rooms.dormitory?.[0]?.autofill_slots, [1]);

  const downloadedDirect = downloadManualMaa(draft, directCurrent, true, false, layout);
  const directDorm = downloadedDirect.plans[0]?.rooms.dormitory?.[0];
  assert.deepEqual(directDorm?.operators, ["甲", null, null, "乙"]);
  assert.equal(directDorm?.autofill, true);
  assert.deepEqual(directDorm?.autofill_slots, [1]);

  // Re-importing the downloaded MAA JSON recovers exact [甲, null, null, 乙, null] and [1].
  const reimported = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: normalizeMaaScheduleForManualImport(downloadedDirect),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  assert.deepEqual(reimported.shifts[0]?.rooms.dorm_1?.operators, ["甲", null, null, "乙", null]);
  assert.deepEqual(reimported.shifts[0]?.rooms.dorm_1?.autofillSlots, [1]);

  // Fresh backend result export also preserves exact positional coordinates and [1].
  const backendRes: ManualEvaluateResponse = {
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: [],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "稀疏宿舍往返",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            dormitory: [{ operators: ["甲", null, null, "乙"], autofill: true, autofill_slots: [1], sort: true, skip: false }],
          },
        },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  };
  const freshResult = mapManualEvaluateResponseToResult({ layout, response: backendRes, evaluationKey: "sparse" });
  const freshExported = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: directCurrent,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout,
  });
  assert.deepEqual(freshExported.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲", null, null, "乙"]);
  assert.deepEqual(freshExported.plans[0]?.rooms.dormitory?.[0]?.autofill_slots, [1]);
});

test("toggling dorm autofill off then on deletes autofill_slots from original and sends autofill_slots: [] to backend", () => {
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["甲"], autofill: true, autofill_slots: [1] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, layout, false);
  assert.deepEqual(baseline.plans[0]?.rooms.dormitory?.[0]?.autofill_slots, [1]);
  draft.maaImport = rememberMaaImport(source, baseline, indexes);

  // Close autofill then re-open -> autofillSlots is cleared in draft.
  draft = setManualDormAutofill(draft, layout, 0, "dorm_1", false);
  draft = setManualDormAutofill(draft, layout, 0, "dorm_1", true);
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.autofill, true);
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.autofillSlots, undefined);

  // Request explicitly sends autofill_slots: [] so Rust will not inherit [1].
  const req = buildManualEvaluateRequest({ draft, layout, operbox: [], mode: "schedule" });
  assert.deepEqual(req.shifts[0]?.rooms?.dorm_1?.autofill_slots, []);

  // Local 3-way merge deletes autofill_slots from original instead of keeping [1].
  const downloaded = downloadManualMaa(draft, manualScheduleToMaa(draft, layout, false), true, false, layout);
  const dorm = downloaded.plans[0]?.rooms.dormitory?.[0];
  assert.equal(dorm?.autofill, true);
  assert.equal("autofill_slots" in (dorm ?? {}), false);

  // Even with a legacy maaImport whose baseline omitted autofill_slots, clearing autofillSlots still deletes [1].
  const legacyBaseline = structuredClone(baseline);
  delete legacyBaseline.plans[0]!.rooms.dormitory![0]!.autofill_slots;
  const legacyDraft = { ...draft, maaImport: rememberMaaImport(source, legacyBaseline, indexes) };
  const legacyDownloaded = downloadManualMaa(legacyDraft, manualScheduleToMaa(legacyDraft, layout, false), true, false, layout);
  assert.equal("autofill_slots" in (legacyDownloaded.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
});

test("personal draft without maaImport keeps explicit dorm autofill=false on both direct and fresh backend downloads", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, box);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
  draft = setManualDormAutofill(draft, layout, 0, "dorm_1", false);
  assert.equal(draft.maaImport, undefined);

  const directCurrent = manualScheduleToMaa(draft, layout, false);
  assert.equal(directCurrent.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  const directExport = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: draft,
    currentMaa: directCurrent,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout,
  });
  assert.equal(directExport.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  // Fresh backend result without maaImport, skip, or candidates still preserves autofill: false and sanitizes order/sort/training.
  const backendRes: ManualEvaluateResponse = {
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: [],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "个人草稿",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: true, order: "post", target: "夜莺" },
          rooms: {
            dormitory: [{ operators: ["夜莺"], autofill: false, skip: false, sort: false }],
            trading: [{ operators: ["但书"], autofill: false, skip: false, sort: false, product: "LMD" }],
          },
        },
        {
          name: "班次 2",
          duration: 720,
          Fiammetta: { enable: false, order: "post", target: "" },
          rooms: {
            dormitory: [{ operators: [], autofill: true, skip: false, sort: false }],
          },
        },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  };
  const freshResult = mapManualEvaluateResponseToResult({ layout, response: backendRes, evaluationKey: "k-af-false" });
  const freshExport = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: directCurrent,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout,
  });
  assert.equal(freshExport.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
  assert.equal(freshExport.plans[1]?.rooms.dormitory?.[0]?.autofill, true);
  assert.equal(freshExport.plans[0]?.Fiammetta?.order, "pre");
  assert.equal(freshExport.plans[0]?.rooms.trading?.[0]?.sort, true);
});

test("clearing imported room prevents skip: true and candidates from resurrecting in backend request and local export", () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: [...structuredClone(layout.rooms), { id: "recycling_station", kind: "recycle", level: 3 }],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["但书"], skip: true, candidates: ["巫恋"] }],
          recycle: [{ operators: ["红云"], skip: true, candidates: ["稀音"] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, layoutWithRecycle, false), indexes);

  // Clear trade_1 and assign a new operator 阿米娅; clear recycling_station and leave it empty first.
  draft = clearManualRoom(draft, layoutWithRecycle, 0, "trade_1");
  draft = assignManualOperator({ draft, layout: layoutWithRecycle, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "阿米娅" }).draft;
  draft = clearManualRoom(draft, layoutWithRecycle, 0, "recycling_station");

  const reqEmptyRecycle = buildManualEvaluateRequest({ draft, layout: layoutWithRecycle, operbox: [], mode: "schedule" });
  assert.equal(reqEmptyRecycle.shifts[0]?.rooms?.trade_1?.skip, false);
  assert.deepEqual(reqEmptyRecycle.shifts[0]?.rooms?.trade_1?.candidates, []);
  // Empty recycle must not send skip/candidates metadata (which would trigger Rust has_meta = true on empty recycle).
  assert.equal(reqEmptyRecycle.shifts[0]?.rooms?.recycling_station?.skip, undefined);
  assert.equal(reqEmptyRecycle.shifts[0]?.rooms?.recycling_station?.candidates, undefined);

  // Re-populating recycle sends skip: false and candidates: [] so old skip/candidates cannot resurrect.
  draft = assignManualOperator({ draft, layout: layoutWithRecycle, shiftIndex: 0, roomId: "recycling_station", slotIndex: 0, operator: "菲亚梅塔" }).draft;
  const reqFilledRecycle = buildManualEvaluateRequest({ draft, layout: layoutWithRecycle, operbox: [], mode: "schedule" });
  assert.equal(reqFilledRecycle.shifts[0]?.rooms?.recycling_station?.skip, false);
  assert.deepEqual(reqFilledRecycle.shifts[0]?.rooms?.recycling_station?.candidates, []);

  // Local export drops skip: true and candidates.
  const downloaded = downloadManualMaa(draft, manualScheduleToMaa(draft, layoutWithRecycle, false), true, false, layoutWithRecycle);
  assert.equal(downloaded.plans[0]?.rooms.trading?.[0]?.skip, false);
  assert.equal("candidates" in (downloaded.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(downloaded.plans[0]?.rooms.trading?.[0]?.operators, ["阿米娅"]);
  assert.equal(downloaded.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloaded.plans[0]?.rooms.recycle?.[0] ?? {}), false);

  // mapContractMaaToMaaJson strips empty candidates: [] returned by Rust.
  const mapped = mapContractMaaToMaaJson({
    title: "test",
    plans: [{
      name: "班次 1",
      Fiammetta: { enable: false, order: "pre", target: "" },
      rooms: {
        trading: [{ operators: ["阿米娅"], skip: false, sort: true, autofill: false, candidates: [] }],
      },
    }],
  });
  assert.equal("candidates" in (mapped.plans[0]?.rooms.trading?.[0] ?? {}), false);
});

test("local download without re-eval enforces dormLocks across dorm and working-room candidate groups and preserves group autofill_slots", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room)),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["芬"] },
          { name: "G2", operators: ["香草"] },
          { name: "T1", operators: ["但书"] },
          { name: "T2", operators: ["芬"] },
        ],
        rooms: {
          dormitory: [{ operators: ["G1", "G2"], use_operator_groups: true, autofill: true, autofill_slots: [1] }],
          trading: [{ operators: ["T1", "T2"], use_operator_groups: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, twoBedLayout, false), indexes);

  // 1) Sol R7 #3: without locks, group names ["G1", "G2"] at indices 0..1 must NOT cause autofill_slots: [1] to be stripped!
  const unlockedExport = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: draft,
    currentMaa: manualScheduleToMaa(draft, twoBedLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedLayout,
  });
  const unlockedDorm = unlockedExport.plans[0]?.rooms.dormitory?.[0];
  assert.equal(unlockedDorm?.use_operator_groups, true);
  assert.deepEqual(unlockedDorm?.operators, ["G1", "G2"]);
  assert.deepEqual(unlockedDorm?.autofill_slots, [1]);

  // 2) Cycle-1-only lock "1:0:芬" does NOT affect cycle-0 export.
  const cycle1Only = { ...draft, dormLocks: ["1:0:芬"] };
  const cycle0Unlocked = downloadManualMaa(cycle1Only, manualScheduleToMaa(cycle1Only, twoBedLayout, false), true, false, twoBedLayout);
  assert.equal(cycle0Unlocked.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.equal(cycle0Unlocked.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);

  // 3) Sol R7 #2: locking 芬 in dorm_1 (without re-eval) downgrades BOTH dorm_1 (G2 lacks 芬) and trade_1 (T2 contains 芬) to concrete operators.
  const locked = toggleDormOperatorLock(draft, twoBedLayout, 0, "芬");
  const lockedExport = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: locked,
    currentMaa: manualScheduleToMaa(locked, twoBedLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedLayout,
  });
  const lockedDorm = lockedExport.plans[0]?.rooms.dormitory?.[0];
  const lockedTrade = lockedExport.plans[0]?.rooms.trading?.[0];
  assert.equal("use_operator_groups" in (lockedDorm ?? {}), false);
  assert.deepEqual(lockedDorm?.operators, ["芬"]);
  assert.deepEqual(lockedDorm?.autofill_slots, [1]);
  assert.equal("use_operator_groups" in (lockedTrade ?? {}), false);
  assert.deepEqual(lockedTrade?.operators, ["但书"]);
});

test("R13 #1: cross-dorm lock conflict downgrades another dorm's candidate group containing locked operator (both unlocked and independently locked dorm B)", () => {
  const twoDormsLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: [
      ...structuredClone(layout.rooms),
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 2 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "D1A", operators: ["芬"] },
          { name: "D1B", operators: ["芬", "米格鲁"] },
          { name: "D2A", operators: ["香草"] },
          { name: "D2B", operators: ["香草", "芬"] },
          { name: "D2Safe", operators: ["香草", "卡缇"] },
        ],
        rooms: {
          dormitory: [
            { operators: ["D1A", "D1B"], use_operator_groups: true, autofill: true },
            { operators: ["D2A", "D2B"], use_operator_groups: true, autofill: true },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormsLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormsLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, twoDormsLayout, false), indexes);

  // Case A: 芬 locked in dorm_1; dorm_2 has NO own lock, yet D2B contains 芬 -> dorm_2 MUST downgrade to concrete 香草.
  const lockedDorm1Only = toggleDormOperatorLock(draft, twoDormsLayout, 0, "芬");
  const directA = manualScheduleToMaa(lockedDorm1Only, twoDormsLayout, false);
  assert.equal(directA.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.equal("use_operator_groups" in (directA.plans[0]?.rooms.dormitory?.[1] ?? {}), false);
  assert.deepEqual(directA.plans[0]?.rooms.dormitory?.[1]?.operators, ["香草"]);

  const downloadedA = downloadManualMaa(lockedDorm1Only, directA, true, false, twoDormsLayout);
  assert.equal(downloadedA.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.equal("use_operator_groups" in (downloadedA.plans[0]?.rooms.dormitory?.[1] ?? {}), false);
  assert.deepEqual(downloadedA.plans[0]?.rooms.dormitory?.[1]?.operators, ["香草"]);

  // Case B: 芬 locked in dorm_1 AND 香草 locked in dorm_2; D2B contains both 香草 and 芬 -> dorm_2 MUST STILL downgrade.
  const lockedBoth = toggleDormOperatorLock(lockedDorm1Only, twoDormsLayout, 0, "香草");
  const downloadedB = downloadManualMaa(lockedBoth, manualScheduleToMaa(lockedBoth, twoDormsLayout, false), true, false, twoDormsLayout);
  assert.equal("use_operator_groups" in (downloadedB.plans[0]?.rooms.dormitory?.[1] ?? {}), false);
  assert.deepEqual(downloadedB.plans[0]?.rooms.dormitory?.[1]?.operators, ["香草"]);

  // Case C: when dorm_2 only uses [D2A, D2Safe] (no 芬), locking both 芬 (dorm_1) and 香草 (dorm_2) preserves both dorm groups.
  const safeSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        ...source.plans[0],
        rooms: {
          dormitory: [
            { operators: ["D1A", "D1B"], use_operator_groups: true, autofill: true },
            { operators: ["D2A", "D2Safe"], use_operator_groups: true, autofill: true },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const safeIdx: number[] = [];
  const safeDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormsLayout,
      maa: normalizeMaaScheduleForManualImport(safeSource, safeIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormsLayout,
    [],
    true,
  );
  safeDraft.maaImport = rememberMaaImport(safeSource, manualScheduleToMaa(safeDraft, twoDormsLayout, false), safeIdx);
  const safeLockedBoth = toggleDormOperatorLock(toggleDormOperatorLock(safeDraft, twoDormsLayout, 0, "芬"), twoDormsLayout, 0, "香草");
  const safeExported = downloadManualMaa(safeLockedBoth, manualScheduleToMaa(safeLockedBoth, twoDormsLayout, false), true, false, twoDormsLayout);
  assert.equal(safeExported.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.equal(safeExported.plans[0]?.rooms.dormitory?.[1]?.use_operator_groups, true);
});

test("R13 #2: union of candidate group slots conflicts with autofill_slots in direct export, 3-way unedited merge, and sanitizePlanAutofillSlots", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room)),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙", "丙"] },
        ],
        rooms: {
          dormitory: [{ operators: ["G1", "G2"], use_operator_groups: true, autofill: true, autofill_slots: [1] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoBedLayout, false);
  // Direct projection already downgrades G1/G2 because G2 occupies slot 1, keeping autofill_slots: [1].
  assert.equal("use_operator_groups" in (baseline.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(baseline.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(baseline.plans[0]?.rooms.dormitory?.[0]?.autofill_slots, [1]);

  // Even without editing dorm_1, 3-way merge download must NOT resurrect G1/G2 alongside autofill_slots: [1].
  draft.maaImport = rememberMaaImport(source, baseline, indexes);
  const downloaded = downloadManualMaa(draft, manualScheduleToMaa(draft, twoBedLayout, false), true, false, twoBedLayout);
  const dorm = downloaded.plans[0]?.rooms.dormitory?.[0];
  assert.equal("use_operator_groups" in (dorm ?? {}), false);
  assert.deepEqual(dorm?.operators, ["甲"]);
  assert.equal(dorm?.autofill, true);
  assert.deepEqual(dorm?.autofill_slots, [1]);

  // Direct sanitizePlanAutofillSlots uses union (.some), never keeping autofill_slots [1] when G2 occupies slot 1.
  const rawPlan = structuredClone(source.plans[0]!);
  sanitizePlanAutofillSlots(rawPlan, roomCapacitiesByKind(twoBedLayout));
  assert.equal("autofill_slots" in (rawPlan.rooms.dormitory?.[0] ?? {}), false);
});

test("R13 #3 + R14 #2: legacy layout without recycling_station never generates virtual editor row, local MAA export, or request rooms", () => {
  // Confirm fixture layout genuinely has no recycle room.
  assert.equal(layout.rooms.some((room) => room.kind === "recycle"), false);

  // 1. Personal draft without maaImport: reconcile, assignManualOperator, editor rows, local export, post-eval export, and requests all omit recycling_station.
  let draftNoImport = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, box);
  assert.equal("recycling_station" in (draftNoImport.shifts[0]?.rooms ?? {}), false);
  draftNoImport = assignManualOperator({ draft: draftNoImport, layout, shiftIndex: 0, roomId: "recycling_station", slotIndex: 0, operator: "菲亚梅塔" }).draft;
  assert.equal("recycling_station" in (draftNoImport.shifts[0]?.rooms ?? {}), false);

  const localMaaNoImport = manualScheduleToMaa(draftNoImport, layout, false);
  assert.equal("recycle" in (localMaaNoImport.plans[0]?.rooms ?? {}), false);
  const editorRowsNoImport = buildManualEditorRows({
    layout,
    draft: draftNoImport,
    activeShift: 0,
    activePlan: localMaaNoImport.plans[0],
  });
  assert.equal(editorRowsNoImport.some((row) => row.group === "recycle" || row.roomId === "recycling_station"), false);

  // Even if an old persisted draft still carries recycling_station, local MAA export, post-eval download, and requests stay consistent and omit recycle.
  const staleLegacyDraft = structuredClone(draftNoImport);
  staleLegacyDraft.shifts[0]!.rooms.recycling_station = { operators: ["菲亚梅塔", null] };
  assert.equal("recycling_station" in (reconcileManualScheduleDraft(staleLegacyDraft, layout, box).shifts[0]?.rooms ?? {}), false);
  const staleLocalMaa = manualScheduleToMaa(staleLegacyDraft, layout, false);
  assert.equal("recycle" in (staleLocalMaa.plans[0]?.rooms ?? {}), false);
  const stalePreEvalDownload = resolveManualMaaExport({
    result: null,
    resultOutdated: false,
    maaDraft: staleLegacyDraft,
    currentMaa: staleLocalMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout,
  });
  assert.equal("recycle" in (stalePreEvalDownload.plans[0]?.rooms ?? {}), false);
  const postEvalDownload = resolveManualMaaExport({
    result: {
      kind: "manual",
      revision: 1,
      mode: "schedule",
      layout,
      maa: staleLocalMaa,
      maaLossyNotes: [],
      effectiveDormLocks: [],
      droneAccounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      rotation: { profile: "abc_12_12_12", shifts: [], daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 }, drone_production: { lmd: 0, pure_gold: 0, battle_records: 0 } } },
      roomsByShift: [[], []],
      warnings: [],
      elapsedMs: 1,
    },
    resultOutdated: false,
    maaDraft: staleLegacyDraft,
    currentMaa: staleLocalMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout,
  });
  assert.deepEqual(postEvalDownload, stalePreEvalDownload);
  assert.equal("recycle" in (postEvalDownload.plans[0]?.rooms ?? {}), false);

  const evalReqNoImport = buildManualEvaluateRequest({ draft: staleLegacyDraft, layout, operbox: box, mode: "schedule" });
  assert.equal("recycling_station" in (evalReqNoImport.shifts[0]?.rooms ?? {}), false);
  assert.equal(evalReqNoImport.layout.rooms.some((room) => room.kind === "recycle"), false);

  const moodReqNoImport = buildMoodSimulateRequest({
    layout,
    operbox: box,
    draft: staleLegacyDraft,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
    inputVersion: "v1:legacy-no-import",
  });
  assert.equal("recycling_station" in (moodReqNoImport.shifts[0]?.rooms ?? {}), false);

  // 2. Imported draft with maaImport on legacy layout without recycling_station: editor, local export, and requests all omit recycling_station.
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { trading: [{ operators: ["但书"] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const draftWithImport = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  const importCurrentMaa = manualScheduleToMaa(draftWithImport, layout, false);
  draftWithImport.maaImport = rememberMaaImport(source, importCurrentMaa, indexes);
  assert.equal("recycling_station" in (draftWithImport.shifts[0]?.rooms ?? {}), false);
  assert.equal(
    buildManualEditorRows({ layout, draft: draftWithImport, activeShift: 0, activePlan: importCurrentMaa.plans[0] })
      .some((row) => row.group === "recycle" || row.roomId === "recycling_station"),
    false,
  );
  assert.equal("recycle" in (downloadManualMaa(draftWithImport, importCurrentMaa, true, false, layout).plans[0]?.rooms ?? {}), false);

  const evalReqWithImport = buildManualEvaluateRequest({ draft: draftWithImport, layout, operbox: box, mode: "schedule" });
  assert.equal("recycling_station" in (evalReqWithImport.shifts[0]?.rooms ?? {}), false);

  const moodReqWithImport = buildMoodSimulateRequest({
    layout,
    operbox: box,
    draft: draftWithImport,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
    inputVersion: "v1:legacy-import",
  });
  assert.equal("recycling_station" in (moodReqWithImport.shifts[0]?.rooms ?? {}), false);
});

test("R13 #4: sameAssignedSlots compares full original slots so out-of-bounds operators never resurrect from maaSource or 3-way merge", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room)),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["甲", null, null, { name: "乙" }], skip: false },
          ],
          trading: [
            { operators: ["但书", { name: "巫恋", skill: 2 }], skip: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  const direct = manualScheduleToMaa(draft, twoBedLayout, false);
  // Out-of-bounds 乙 at index 3 must NOT be copied back on direct projection.
  assert.deepEqual(direct.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  // In-bounds detailed entry { name: "巫恋", skill: 2 } IS preserved.
  assert.deepEqual(direct.plans[0]?.rooms.trading?.[0]?.operators, ["但书", { name: "巫恋", skill: 2 }]);

  // 3-way merge without editing dorm_1 must also NOT restore out-of-bounds 乙.
  draft.maaImport = rememberMaaImport(source, direct, indexes);
  const downloaded = downloadManualMaa(draft, manualScheduleToMaa(draft, twoBedLayout, false), true, false, twoBedLayout);
  assert.deepEqual(downloaded.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(downloaded.plans[0]?.rooms.trading?.[0]?.operators, ["但书", { name: "巫恋", skill: 2 }]);
});

test("R13 #5: clearing imported room then re-assigning primary clears use_groups and prevents training candidate resurrection", () => {
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "T1", operators: ["甲"] },
          { name: "T2", operators: ["乙"] },
        ],
        rooms: {
          trading: [{ operators: ["T1", "T2"], use_operator_groups: true, skip: true, candidates: ["巫恋"] }],
          training: [{ operatorsA: ["丁", "乙"], operatorsB: ["银灰"], skip: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, layout, false), indexes);
  const originalImportSnapshot = draft.maaImport;

  // Clear trade_1 and re-assign original primary 甲; clear training_room and re-assign 丙 as trainer.
  draft = clearManualRoom(draft, layout, 0, "trade_1");
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "甲" }).draft;
  draft = clearManualRoom(draft, layout, 0, "training_room");
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "training_room", slotIndex: 1, operator: "丙" }).draft;

  const evalReq = buildManualEvaluateRequest({ draft, layout, operbox: [], mode: "schedule" });
  assert.equal(evalReq.shifts[0]?.rooms?.trade_1?.use_groups, false);
  assert.equal(evalReq.shifts[0]?.rooms?.trade_1?.skip, false);
  assert.deepEqual(evalReq.shifts[0]?.rooms?.trade_1?.candidates, []);
  assert.equal(evalReq.shifts[0]?.rooms?.training_room?.skip, false);
  assert.equal(evalReq.shifts[0]?.training_assist, "丙");

  // Draft's own maaImport is never mutated, while the sent request scrubs cleared training room from original.plans[0] so Rust cannot resurrect 乙.
  assert.equal(draft.maaImport, originalImportSnapshot);
  const sentImport = readMaaImport(evalReq.maa_import!.raw_json!);
  assert.equal(sentImport.original.plans[0]?.rooms.training, undefined);

  // Local 3-way merge export also drops use_operator_groups and 乙.
  const downloaded = downloadManualMaa(draft, manualScheduleToMaa(draft, layout, false), true, false, layout);
  assert.equal("use_operator_groups" in (downloaded.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(downloaded.plans[0]?.rooms.trading?.[0]?.operators, ["甲"]);
  assert.deepEqual(downloaded.plans[0]?.rooms.training?.[0], { operatorsB: [], operatorsA: ["丙"] });

  // Multi-segment shared original plan: split per segment in request copy so cleared segment drops training candidates while untouched segment keeps them.
  const sharedDraft = structuredClone(draft);
  sharedDraft.shifts[1]!.rooms.training_room = { operators: ["银灰", "丁"] };
  sharedDraft.shifts[1]!.maaTraining = [{ operatorsA: ["丁", "乙"], operatorsB: ["银灰"], skip: true }];
  sharedDraft.maaImport = JSON.stringify({
    ...readMaaImport(originalImportSnapshot),
    sourceIndexes: [0, 0],
  });
  const sharedReq = buildManualEvaluateRequest({ draft: sharedDraft, layout, operbox: [], mode: "schedule" });
  const sharedSentImport = readMaaImport(sharedReq.maa_import!.raw_json!);
  assert.notEqual(sharedSentImport.sourceIndexes[0], sharedSentImport.sourceIndexes[1]);
  assert.equal(sharedSentImport.original.plans[sharedSentImport.sourceIndexes[0]!]?.rooms.training, undefined);
  assert.deepEqual(
    sharedSentImport.original.plans[sharedSentImport.sourceIndexes[1]!]?.rooms.training,
    [{ operatorsA: ["丁", "乙"], operatorsB: ["银灰"], skip: true }],
  );
  const sharedDownloaded = downloadManualMaa(sharedDraft, manualScheduleToMaa(sharedDraft, layout, false), true, false, layout);
  assert.deepEqual(sharedDownloaded.plans[0]?.rooms.training?.[0], { operatorsB: [], operatorsA: ["丙"] });
  assert.deepEqual(sharedDownloaded.plans[1]?.rooms.training?.[0], { operatorsB: ["银灰"], operatorsA: ["丁", "乙"], skip: true });

  // Authentic multi-segment period import ([08:00-11:59, 20:00-23:59] + [12:00-19:59] + [00:00-07:59] -> sourceIndexes [0, 1, 0, 2]):
  // clearing training on segment 0 and assigning 丙 keeps segment 2's [丁, 乙] in both local download and request payload copy.
  const periodSource = parseMaaScheduleText(JSON.stringify({
    planTimes: "3班",
    plans: [
      {
        name: "主计划",
        period: [["08:00", "11:59"], ["20:00", "23:59"]],
        rooms: {
          training: [{ operatorsA: ["丁", "乙"], operatorsB: ["银灰"], skip: true }],
        },
      },
      {
        name: "中段",
        period: [["12:00", "19:59"]],
        rooms: {},
      },
      {
        name: "夜段",
        period: [["00:00", "07:59"]],
        rooms: {},
      },
    ],
  }));
  const periodIndexes: number[] = [];
  const periodNormalized = normalizeMaaScheduleForManualImport(periodSource, periodIndexes);
  assert.deepEqual(periodIndexes, [0, 1, 0, 2]);
  let periodDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: periodNormalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  const periodBaseline = manualScheduleToMaa(periodDraft, layout, false);
  periodDraft.maaImport = rememberMaaImport(periodSource, periodBaseline, periodIndexes);
  const periodImportBefore = periodDraft.maaImport;

  periodDraft = clearManualRoom(periodDraft, layout, 0, "training_room");
  periodDraft = assignManualOperator({ draft: periodDraft, layout, shiftIndex: 0, roomId: "training_room", slotIndex: 1, operator: "丙" }).draft;

  const periodReq = buildManualEvaluateRequest({ draft: periodDraft, layout, operbox: [], mode: "schedule" });
  assert.equal(periodDraft.maaImport, periodImportBefore);
  const periodSent = readMaaImport(periodReq.maa_import!.raw_json!);
  const si0 = periodSent.sourceIndexes[0]!;
  const si2 = periodSent.sourceIndexes[2]!;
  assert.notEqual(si0, si2);
  assert.equal(periodSent.original.planTimes, undefined);
  assert.equal(periodSent.original.plans[si0]?.rooms.training, undefined);
  assert.equal(periodSent.original.plans[si0]?.duration, periodSent.baseline.plans[0]?.duration);
  assert.deepEqual(periodSent.original.plans[si0]?.period, periodSent.baseline.plans[0]?.period);
  assert.deepEqual(periodSent.original.plans[si2]?.rooms.training, [{ operatorsA: ["丁", "乙"], operatorsB: ["银灰"], skip: true }]);
  assert.equal(periodSent.original.plans[si2]?.duration, periodSent.baseline.plans[2]?.duration);
  assert.deepEqual(periodSent.original.plans[si2]?.period, periodSent.baseline.plans[2]?.period);

  const periodDownloaded = downloadManualMaa(periodDraft, manualScheduleToMaa(periodDraft, layout, false), true, false, layout);
  assert.equal(periodDownloaded.planTimes, "4班");
  assert.deepEqual(periodDownloaded.plans[0]?.rooms.training?.[0], { operatorsB: [], operatorsA: ["丙"] });
  assert.deepEqual(periodDownloaded.plans[2]?.rooms.training?.[0], { operatorsB: ["银灰"], operatorsA: ["丁", "乙"], skip: true });
});

test("R13 #6 + R14 #4: shrinking 3 -> 2 emits '2班' directly and expanding 3 -> 2 -> 3 emits '3班' for numeric and omitted original planTimes", () => {
  for (const planTimesInput of [3, undefined] as const) {
    const source = parseMaaScheduleText(JSON.stringify({
      title: "数字或缺失planTimes",
      ...(planTimesInput !== undefined ? { planTimes: planTimesInput } : {}),
      plans: [
        { name: "一班", duration: 720, rooms: { control: [{ operators: ["阿米娅"] }] } },
        { name: "二班", duration: 360, rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
        { name: "三班", duration: 360, rooms: { control: [{ operators: ["但书"] }] } },
      ],
    }));
    const indexes: number[] = [];
    const normalized = normalizeMaaScheduleForManualImport(source, indexes);
    const imported = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout,
        maa: normalized,
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      layout,
      [],
      true,
    );
    imported.maaImport = rememberMaaImport(source, manualScheduleToMaa(imported, layout, false), indexes);

    const shrunk = resizeManualScheduleDraft(imported, resizeManualShiftDurations([12, 6, 6], 2));
    assert.equal(readMaaImport(shrunk.maaImport!).original.planTimes, "2班");
    const shrunkExport = downloadManualMaa(shrunk, manualScheduleToMaa(shrunk, layout, false), true, false, layout);
    assert.equal(shrunkExport.plans.length, 2);
    assert.equal(shrunkExport.planTimes, "2班");

    const expanded = resizeManualScheduleDraft(shrunk, resizeManualShiftDurations(shrunk.shifts.map((s) => s.durationHours), 3));
    const exported = downloadManualMaa(expanded, manualScheduleToMaa(expanded, layout, false), true, false, layout);
    assert.equal(exported.plans.length, 3);
    assert.equal(exported.planTimes, "3班");
  }

  // R15 #4(a): [A, B, A, B] (2 original plans) shrunk directly to 2 shifts (both A & B still referenced) emits "2班".
  for (const planTimesInput of [2, undefined] as const) {
    const abSource = parseMaaScheduleText(JSON.stringify({
      title: "两计划四时段缩为两班",
      ...(planTimesInput !== undefined ? { planTimes: planTimesInput } : {}),
      plans: [
        { name: "计划A", period: [["00:00", "05:59"], ["12:00", "17:59"]], rooms: { control: [{ operators: ["阿米娅"] }] } },
        { name: "计划B", period: [["06:00", "11:59"], ["18:00", "23:59"]], rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
      ],
    }));
    const abIndexes: number[] = [];
    const abNorm = normalizeMaaScheduleForManualImport(abSource, abIndexes);
    assert.deepEqual(abIndexes, [0, 1, 0, 1]);
    const abDraft = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout,
        maa: abNorm,
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      layout,
      [],
      true,
    );
    abDraft.maaImport = rememberMaaImport(abSource, manualScheduleToMaa(abDraft, layout, false), abIndexes);

    for (const targetDurations of [
      resizeManualShiftDurations([6, 6, 6, 6], 2),
      [6, 6],
    ]) {
      const abShrunk = resizeManualScheduleDraft(abDraft, targetDurations);
      const abExported = downloadManualMaa(abShrunk, manualScheduleToMaa(abShrunk, layout, false), true, false, layout);
      assert.equal(abExported.plans.length, 2);
      assert.equal(abExported.planTimes, "2班");
    }
  }

  // R15 #4(b): 4 segments / 3 plans shrunk to 3 segments / 2 plans (planTimes="2班", originalPlanCount=3),
  // then exported with changed durations (!keepTiming) updates planTimes to "3班".
  const threePlanSource = parseMaaScheduleText(JSON.stringify({
    title: "三计划四时段缩为三班再改时长",
    planTimes: "3班",
    plans: [
      { name: "计划A", period: [["00:00", "05:59"], ["12:00", "17:59"]], rooms: { control: [{ operators: ["阿米娅"] }] } },
      { name: "计划B", period: [["06:00", "11:59"]], rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
      { name: "计划C", period: [["18:00", "23:59"]], rooms: { control: [{ operators: ["但书"] }] } },
    ],
  }));
  const threeIndexes: number[] = [];
  const threeNorm = normalizeMaaScheduleForManualImport(threePlanSource, threeIndexes);
  assert.deepEqual(threeIndexes, [0, 1, 0, 2]);
  const threeDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: threeNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  threeDraft.maaImport = rememberMaaImport(threePlanSource, manualScheduleToMaa(threeDraft, layout, false), threeIndexes);
  const threeShrunk = resizeManualScheduleDraft(threeDraft, resizeManualShiftDurations([6, 6, 6, 6], 3));
  assert.equal(readMaaImport(threeShrunk.maaImport!).original.plans.length, 2);
  assert.equal(readMaaImport(threeShrunk.maaImport!).original.planTimes, "2班");
  assert.equal(readMaaImport(threeShrunk.maaImport!).originalPlanCount, 3);
  const threeReTimed = resizeManualScheduleDraft(threeShrunk, [8, 8, 8]);
  const threeExported = downloadManualMaa(threeReTimed, manualScheduleToMaa(threeReTimed, layout, false), true, false, layout);
  assert.equal(threeExported.plans.length, 3);
  assert.equal(threeExported.planTimes, "3班");
});

test("R14 #1 + R15 #2: clearing a room whose baseline downgraded conflicting group then re-assigning primary never resurrects group references even without layout while another room keeps groups", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room)),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙", "丙"] },
          { name: "TG", operators: ["能天使", "德克萨斯"] },
        ],
        rooms: {
          trading: [{ operators: ["TG"], use_operator_groups: true }],
          dormitory: [{ operators: ["G1", "G2"], use_operator_groups: true, autofill: true, autofill_slots: [1] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoBedLayout, false);
  assert.equal("use_operator_groups" in (baseline.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(baseline.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.equal(baseline.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  draft.maaImport = rememberMaaImport(source, baseline, indexes);

  // Clear dorm_1 (removes maaSource, autofill_slots, and autofill) and re-assign only primary 甲, leaving trade_1 untouched with useGroups=true.
  draft = clearManualRoom(draft, twoBedLayout, 0, "dorm_1");
  draft = assignManualOperator({ draft, layout: twoBedLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "甲" }).draft;
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.maaSource, undefined);
  assert.equal(draft.shifts[0]?.rooms.trade_1?.maaSource?.useGroups, true);

  const evalReq = buildManualEvaluateRequest({ draft, layout: twoBedLayout, operbox: [], mode: "schedule" });
  assert.equal(evalReq.shifts[0]?.rooms?.dorm_1?.use_groups, false);

  const currentMaa = manualScheduleToMaa(draft, twoBedLayout, false);
  const preEvalDownload = downloadManualMaa(draft, currentMaa, true, false, twoBedLayout);
  const dormPre = preEvalDownload.plans[0]?.rooms.dormitory?.[0];
  assert.equal("use_operator_groups" in (dormPre ?? {}), false);
  assert.deepEqual(dormPre?.operators, ["甲"]);
  assert.equal(preEvalDownload.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  assert.deepEqual(preEvalDownload.plans[0]?.rooms.trading?.[0]?.operators, ["TG"]);

  // Verify without passing layout when another room in the same shift (trade_1) still has useGroups=true.
  const preEvalNoLayout = downloadManualMaa(draft, currentMaa);
  assert.equal("use_operator_groups" in (preEvalNoLayout.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(preEvalNoLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.equal(preEvalNoLayout.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  assert.deepEqual(preEvalNoLayout.plans[0]?.rooms.trading?.[0]?.operators, ["TG"]);

  const postEvalDownload = resolveManualMaaExport({
    result: {
      kind: "manual",
      revision: 1,
      mode: "schedule",
      layout: twoBedLayout,
      maa: currentMaa,
      maaLossyNotes: [],
      effectiveDormLocks: [],
      droneAccounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      rotation: { profile: "abc_12_12_12", shifts: [], daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 }, drone_production: { lmd: 0, pure_gold: 0, battle_records: 0 } } },
      roomsByShift: [[], []],
      warnings: [],
      elapsedMs: 1,
    },
    resultOutdated: false,
    maaDraft: draft,
    currentMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedLayout,
  });
  assert.equal("use_operator_groups" in (postEvalDownload.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(postEvalDownload.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.equal(postEvalDownload.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
});

test("R15 #1: non-continuous segments sharing a double-bed dorm group plan project per-segment locks before deciding keepTiming", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room)),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "共享宿舍",
        period: [["00:00", "05:59"], ["12:00", "17:59"]],
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙", "丙"] },
        ],
        rooms: {
          dormitory: [{ operators: ["G1", "G2"], use_operator_groups: true, autofill: true, autofill_slots: [1] }],
        },
      },
      {
        name: "中间班",
        period: [["06:00", "11:59"]],
        rooms: {},
      },
      {
        name: "夜班",
        period: [["18:00", "23:59"]],
        rooms: {},
      },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  assert.deepEqual(indexes, [0, 1, 0, 2]);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoBedLayout, false);
  assert.equal("use_operator_groups" in (baseline.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.equal("use_operator_groups" in (baseline.plans[2]?.rooms.dormitory?.[0] ?? {}), false);
  draft.maaImport = rememberMaaImport(source, baseline, indexes);

  // Turn off autofill on both segments and lock 甲 ONLY in the second shared segment (shift 2).
  draft = setManualDormAutofill(draft, twoBedLayout, 0, "dorm_1", false);
  draft = setManualDormAutofill(draft, twoBedLayout, 2, "dorm_1", false);
  draft = toggleDormOperatorLock(draft, twoBedLayout, 2, "甲");

  const exported = downloadManualMaa(draft, manualScheduleToMaa(draft, twoBedLayout, false), true, false, twoBedLayout);
  assert.equal(exported.plans.length, 4);
  assert.equal(exported.planTimes, "4班");
  const firstDorm = exported.plans[0]?.rooms.dormitory?.[0];
  const lastDorm = exported.plans[2]?.rooms.dormitory?.[0];
  assert.equal(firstDorm?.use_operator_groups, true);
  assert.deepEqual(firstDorm?.operators, ["G1", "G2"]);
  assert.equal(firstDorm?.autofill, false);
  assert.equal("use_operator_groups" in (lastDorm ?? {}), false);
  assert.deepEqual(lastDorm?.operators, ["甲"]);
  assert.equal(lastDorm?.autofill, false);
});

test("R16 #1: no-layout download syncs stale autofill_slots against concrete projection and never strips use_operator_groups without concrete operators", () => {
  const twoBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: layout.rooms.map((room) => (room.id === "dorm_1" ? { ...room, dorm_beds: 2 } : room)),
  };

  // Trigger 1: G=["甲","乙"] on 2-bed dorm with autofill_slots:[1] (slot 1 is occupied by 乙).
  // Both with-layout and without-layout downloadManualMaa must produce identical room objects keeping use_operator_groups:true and pruning [1].
  for (const [dormLayout, slotsInput, expectedSlots] of [
    [twoBedLayout, [1], undefined],
    [layout, [1, 2], [2]],
  ] as const) {
    const source = parseMaaScheduleText(JSON.stringify({
      plans: [
        {
          name: "班次 1",
          duration: 720,
          groups: [{ name: "G", operators: ["甲", "乙"] }],
          rooms: {
            dormitory: [{ operators: ["G"], use_operator_groups: true, autofill: true, autofill_slots: [...slotsInput] }],
          },
        },
        { name: "班次 2", duration: 720, rooms: {} },
      ],
    }));
    const indexes: number[] = [];
    const normalized = normalizeMaaScheduleForManualImport(source, indexes);
    const draft = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout: dormLayout,
        maa: normalized,
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      dormLayout,
      [],
      true,
    );
    const currentMaa = manualScheduleToMaa(draft, dormLayout, false);
    draft.maaImport = rememberMaaImport(source, currentMaa, indexes);

    const withLayout = downloadManualMaa(draft, currentMaa, true, false, dormLayout);
    const withoutLayout = downloadManualMaa(draft, currentMaa);
    assert.deepEqual(withoutLayout, withLayout);
    const dormWith = withLayout.plans[0]?.rooms.dormitory?.[0] as { operators: unknown[]; use_operator_groups?: boolean; autofill?: boolean; autofill_slots?: number[] };
    const dormWithout = withoutLayout.plans[0]?.rooms.dormitory?.[0] as { operators: unknown[]; use_operator_groups?: boolean; autofill?: boolean; autofill_slots?: number[] };
    assert.equal(dormWith.use_operator_groups, true);
    assert.deepEqual(dormWith.operators, ["G"]);
    assert.equal(dormWithout.use_operator_groups, true);
    assert.deepEqual(dormWithout.operators, ["G"]);
    assert.deepEqual(dormWith.autofill_slots, expectedSlots);
    assert.deepEqual(dormWithout.autofill_slots, expectedSlots);
  }

  // Trigger 2: true conflict downgrade without layout (e.g., stale currentMaa still has use_operator_groups:true under dormLocks).
  const conflictSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙", "丙"] },
        ],
        rooms: {
          dormitory: [{ operators: ["G1", "G2"], use_operator_groups: true, autofill: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const conflictIdx: number[] = [];
  const conflictNorm = normalizeMaaScheduleForManualImport(conflictSource, conflictIdx);
  let conflictDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedLayout,
      maa: conflictNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedLayout,
    [],
    true,
  );
  const staleCurrentMaa = manualScheduleToMaa(conflictDraft, twoBedLayout, false);
  assert.equal(staleCurrentMaa.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  conflictDraft.maaImport = rememberMaaImport(conflictSource, staleCurrentMaa, conflictIdx);
  conflictDraft = toggleDormOperatorLock(conflictDraft, twoBedLayout, 0, "甲");

  // When shift.rooms provides concrete operators for dorm_1, conflict downgrade replaces operators with ["甲"] and deletes use_operator_groups.
  const downgradedNoLayout = downloadManualMaa(conflictDraft, staleCurrentMaa);
  const downgradedDorm = downgradedNoLayout.plans[0]?.rooms.dormitory?.[0];
  assert.equal("use_operator_groups" in (downgradedDorm ?? {}), false);
  assert.deepEqual(downgradedDorm?.operators, ["甲"]);

  // When neither concreteRoom nor shift.rooms can provide concrete operators while a conflict DOES trigger
  // (e.g. another dorm locks 甲 so allDormLocked triggers conflict on dorm_2, whose shift.rooms entry is missing),
  // downloadManualMaa must block export and ask the user to complete the layout rather than silently exporting conflicting groups.
  const unmappedDraft = structuredClone(conflictDraft);
  unmappedDraft.shifts[0]!.rooms = { dorm_1: { operators: ["甲"] } };
  const unmappedCurrentMaa = structuredClone(staleCurrentMaa);
  unmappedCurrentMaa.plans[0]!.rooms.dormitory = [
    { operators: ["甲"], sort: true, skip: false, autofill: true },
    structuredClone(staleCurrentMaa.plans[0]!.rooms.dormitory![0]!),
  ];
  const unmappedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙", "丙"] },
        ],
        rooms: {
          dormitory: [
            { operators: ["甲"] },
            { operators: ["G1", "G2"], use_operator_groups: true, autofill: true },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  unmappedDraft.maaImport = rememberMaaImport(unmappedSource, unmappedCurrentMaa, conflictIdx);
  assert.throws(
    () => downloadManualMaa(unmappedDraft, unmappedCurrentMaa),
    /冲突.*补全排班布局/,
  );

  // When the unmapped room's groups do NOT conflict with any dorm lock or autofill_slots, no-layout export still succeeds.
  const safeUnmappedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["丁"] },
          { name: "G2", operators: ["乙", "丙"] },
        ],
        rooms: {
          dormitory: [
            { operators: ["甲"] },
            { operators: ["G1", "G2"], use_operator_groups: true, autofill: true },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const safeUnmappedDraft = structuredClone(unmappedDraft);
  safeUnmappedDraft.shifts[0]!.rooms.dorm_1!.maaSource = {
    primary: ["甲"],
    operators: ["甲"],
    kind: "dormitory",
    roomIndex: 0,
  };
  const safeUnmappedCurrent = structuredClone(unmappedCurrentMaa);
  safeUnmappedCurrent.plans[0]!.rooms.dormitory![0]!.autofill = false;
  safeUnmappedDraft.maaImport = rememberMaaImport(safeUnmappedSource, safeUnmappedCurrent, conflictIdx);
  const safeUnmappedMaa = structuredClone(safeUnmappedCurrent);
  safeUnmappedMaa.plans[0]!.groups = [
    { name: "G1", operators: ["丁"] },
    { name: "G2", operators: ["乙", "丙"] },
  ];
  const preservedGroupNoLayout = downloadManualMaa(safeUnmappedDraft, safeUnmappedMaa);
  const unmappedDorm = preservedGroupNoLayout.plans[0]?.rooms.dormitory?.[1];
  assert.equal(unmappedDorm?.use_operator_groups, true);
  assert.deepEqual(unmappedDorm?.operators, ["G1", "G2"]);

  // Missing maaSource on dorm_1 (unverified lock ownership) or unknown capacity with autofill: true must block export.
  const unsourcedSafeDraft = structuredClone(safeUnmappedDraft);
  delete unsourcedSafeDraft.shifts[0]!.rooms.dorm_1!.maaSource;
  assert.throws(
    () => downloadManualMaa(unsourcedSafeDraft, structuredClone(safeUnmappedMaa)),
    /宿舍锁定冲突.*补全排班布局/,
  );
  const unknownAutofillMaa = structuredClone(safeUnmappedMaa);
  unknownAutofillMaa.plans[0]!.rooms.dormitory![0]!.autofill = true;
  assert.throws(
    () => downloadManualMaa(safeUnmappedDraft, unknownAutofillMaa),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
});

test("R16 #3: legacy 345d4153 shrunk drafts with originalPlanCount but without originalShiftCount emit planTimes on direct download and re-timed download", () => {
  for (const planTimesInput of [2, undefined] as const) {
    const abSource = parseMaaScheduleText(JSON.stringify({
      title: "345d4153遗留缩班草稿",
      ...(planTimesInput !== undefined ? { planTimes: planTimesInput } : {}),
      plans: [
        { name: "计划A", period: [["00:00", "05:59"], ["12:00", "17:59"]], rooms: { control: [{ operators: ["阿米娅"] }] } },
        { name: "计划B", period: [["06:00", "11:59"], ["18:00", "23:59"]], rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
      ],
    }));
    const abIndexes: number[] = [];
    const abNorm = normalizeMaaScheduleForManualImport(abSource, abIndexes);
    assert.deepEqual(abIndexes, [0, 1, 0, 1]);
    const abDraft = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout,
        maa: abNorm,
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      layout,
      [],
      true,
    );
    const abBaseline = manualScheduleToMaa(abDraft, layout, false);

    // Exact 345d4153 persisted shape when [A, B, A, B] (2 plans, 4 segments) was shrunk to 2 shifts:
    // original still has 2 plans (planTimes is 2 or undefined), baseline sliced to 2 plans, originalPlanCount=2,
    // and neither originalShiftCount nor shiftCountChanged exists.
    const legacyShrunkImport = JSON.stringify({
      original: abSource,
      baseline: { ...abBaseline, plans: abBaseline.plans.slice(0, 2) },
      sourceIndexes: [0, 1],
      originalPlanCount: 2,
    });

    const upgradedDraft = structuredClone(abDraft);
    upgradedDraft.shifts = upgradedDraft.shifts.slice(0, 2).map((shift, idx) => ({
      ...shift,
      durationHours: idx === 0 ? 6 : 18,
    }));
    upgradedDraft.maaImport = legacyShrunkImport;

    // 1. Direct download after upgrading without resizing again.
    const directExported = downloadManualMaa(
      upgradedDraft,
      manualScheduleToMaa(upgradedDraft, layout, false),
      true,
      false,
      layout,
    );
    assert.equal(directExported.plans.length, 2);
    assert.equal(directExported.planTimes, "2班");

    // 2. Re-timed download (changing durations while keeping 2 shifts).
    const retimedDraft = resizeManualScheduleDraft(upgradedDraft, [8, 16]);
    const retimedExported = downloadManualMaa(
      retimedDraft,
      manualScheduleToMaa(retimedDraft, layout, false),
      true,
      false,
      layout,
    );
    assert.equal(retimedExported.plans.length, 2);
    assert.equal(retimedExported.planTimes, "2班");
  }

  // Un-shrunk normal 2-plan schedule must remain unaffected.
  const normalSource = parseMaaScheduleText(JSON.stringify({
    title: "未缩班普通两班",
    planTimes: 2,
    plans: [
      { name: "计划A", period: [["00:00", "11:59"]], rooms: { control: [{ operators: ["阿米娅"] }] } },
      { name: "计划B", period: [["12:00", "23:59"]], rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
    ],
  }));
  const normalIndexes: number[] = [];
  const normalNorm = normalizeMaaScheduleForManualImport(normalSource, normalIndexes);
  const normalDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout,
      maa: normalNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layout,
    [],
    true,
  );
  normalDraft.maaImport = rememberMaaImport(normalSource, manualScheduleToMaa(normalDraft, layout, false), normalIndexes);
  const normalExport = downloadManualMaa(normalDraft, manualScheduleToMaa(normalDraft, layout, false), true, false, layout);
  assert.equal(normalExport.planTimes, 2);
});

test("R17 #1: reversed dorm order [dorm_2, dorm_1] never maps locked dorm_1 onto dorm_2 with or without layout/WeakMap", () => {
  const reversedDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: [
      ...layout.rooms.filter((room) => room.kind !== "dormitory"),
      { id: "dorm_2", kind: "dormitory", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
    ],
  };

  const reversedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["丙"] },
        ],
        rooms: {
          dormitory: [
            { operators: ["G1", "G2"], use_operator_groups: true, autofill: true },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(reversedSource, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: reversedDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    reversedDormLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(reversedSource, manualScheduleToMaa(draft, reversedDormLayout, false), indexes);

  // Directly clear dorm_1 (2nd dorm), assign 乙 (no maaSource), and lock 乙.
  draft = clearManualRoom(draft, reversedDormLayout, 0, "dorm_1");
  draft = assignManualOperator({
    draft,
    layout: reversedDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, reversedDormLayout, 0, "乙");
  assert.equal(draft.shifts[0]?.rooms.dorm_1?.maaSource, undefined);

  const currentMaa = manualScheduleToMaa(draft, reversedDormLayout, false);
  const detachedCurrentMaa = structuredClone(currentMaa);
  const legacyNoKindDraft = structuredClone(draft);
  for (const room of Object.values(legacyNoKindDraft.shifts[0]!.rooms)) {
    if (room.maaSource) {
      delete room.maaSource.kind;
      delete room.maaSource.roomIndex;
    }
  }

  const withLayout = downloadManualMaa(draft, currentMaa, true, false, reversedDormLayout);
  const viaWeakMap = downloadManualMaa(draft, currentMaa);
  const withoutLayoutDetached = downloadManualMaa(draft, detachedCurrentMaa);
  const legacyWithoutLayoutDetached = downloadManualMaa(legacyNoKindDraft, detachedCurrentMaa);

  // R18 #1: Reordering shift.rooms keys as [dorm_1, dorm_2] on a legacy draft without kind/roomIndex
  // must match dorm_2 by its unique group signature, never swapping dorm_1's lock onto dorm_2.
  const reorderedLegacyDraft = structuredClone(legacyNoKindDraft);
  reorderedLegacyDraft.shifts[0]!.rooms = {
    dorm_1: structuredClone(legacyNoKindDraft.shifts[0]!.rooms.dorm_1!),
    dorm_2: structuredClone(legacyNoKindDraft.shifts[0]!.rooms.dorm_2!),
    ...Object.fromEntries(
      Object.entries(legacyNoKindDraft.shifts[0]!.rooms).filter(([id]) => id !== "dorm_1" && id !== "dorm_2"),
    ),
  };
  const reorderedLegacyDetached = downloadManualMaa(reorderedLegacyDraft, structuredClone(currentMaa));

  assert.deepEqual(viaWeakMap, withLayout);
  assert.deepEqual(withoutLayoutDetached, withLayout);
  assert.deepEqual(legacyWithoutLayoutDetached, withLayout);
  assert.deepEqual(reorderedLegacyDetached, withLayout);

  const dorm0 = withLayout.plans[0]?.rooms.dormitory?.[0];
  const dorm1 = withLayout.plans[0]?.rooms.dormitory?.[1];
  assert.equal(dorm0?.use_operator_groups, true);
  assert.deepEqual(dorm0?.operators, ["G1", "G2"]);
  assert.equal("use_operator_groups" in (dorm1 ?? {}), false);
  assert.deepEqual(dorm1?.operators, ["乙"]);

  // Cross-dorm conflict case on reversed [dorm_2, dorm_1]: dorm_2 has G1=[甲], G2=[乙] while dorm_1 locks 乙.
  // Even with a stale currentMaa (cloned, bypassing WeakMap), dorm_2 must downgrade to ["甲"], NEVER ["乙"].
  const conflictReversedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙"] },
        ],
        rooms: {
          dormitory: [
            { operators: ["G1", "G2"], use_operator_groups: true, autofill: true },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const cIndexes: number[] = [];
  const cNorm = normalizeMaaScheduleForManualImport(conflictReversedSource, cIndexes);
  let conflictDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: reversedDormLayout,
      maa: cNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    reversedDormLayout,
    [],
    true,
  );
  conflictDraft = clearManualRoom(conflictDraft, reversedDormLayout, 0, "dorm_1");
  conflictDraft = assignManualOperator({
    draft: conflictDraft,
    layout: reversedDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  const staleCurrentMaa = manualScheduleToMaa(conflictDraft, reversedDormLayout, false);
  conflictDraft.maaImport = rememberMaaImport(conflictReversedSource, staleCurrentMaa, cIndexes);
  conflictDraft = toggleDormOperatorLock(conflictDraft, reversedDormLayout, 0, "乙");

  const conflictWithLayout = downloadManualMaa(conflictDraft, staleCurrentMaa, true, false, reversedDormLayout);
  const conflictDetached = downloadManualMaa(conflictDraft, structuredClone(staleCurrentMaa));
  assert.deepEqual(conflictDetached, conflictWithLayout);
  assert.equal("use_operator_groups" in (conflictDetached.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(conflictDetached.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(conflictDetached.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);

  // Reordered legacy no-kind/no-roomIndex cross-dorm conflict must also resolve dorm_2 to ["甲"] via group signature.
  const reorderedConflictLegacy = structuredClone(conflictDraft);
  for (const room of Object.values(reorderedConflictLegacy.shifts[0]!.rooms)) {
    if (room.maaSource) {
      delete room.maaSource.kind;
      delete room.maaSource.roomIndex;
    }
  }
  reorderedConflictLegacy.shifts[0]!.rooms = {
    dorm_1: structuredClone(reorderedConflictLegacy.shifts[0]!.rooms.dorm_1!),
    dorm_2: structuredClone(reorderedConflictLegacy.shifts[0]!.rooms.dorm_2!),
    ...Object.fromEntries(
      Object.entries(reorderedConflictLegacy.shifts[0]!.rooms).filter(([id]) => id !== "dorm_1" && id !== "dorm_2"),
    ),
  };
  assert.deepEqual(downloadManualMaa(reorderedConflictLegacy, structuredClone(staleCurrentMaa)), conflictWithLayout);

  // R18 #2: Partial shift.rooms missing dorm_2 when G2=[乙] conflicts with dorm_1 locking 乙
  // must block export and prompt to complete the layout rather than silently exporting conflicting groups.
  const partialDraft = structuredClone(conflictDraft);
  partialDraft.shifts[0]!.rooms = { dorm_1: { operators: ["乙"] } };
  assert.throws(
    () => downloadManualMaa(partialDraft, structuredClone(staleCurrentMaa)),
    /宿舍锁定冲突.*补全排班布局/,
  );
  // R24 #1 (updating superseded R18 partialWithLayout): missing dorm_2 entry in partialDraft must still block even with explicit layout;
  // only an explicitly cleared dorm_2 entry (via clearManualRoom) resolves to concrete [].
  assert.throws(
    () => downloadManualMaa(partialDraft, structuredClone(staleCurrentMaa), true, false, reversedDormLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT",
  );
  const clearedDorm2Draft = clearManualRoom(conflictDraft, reversedDormLayout, 0, "dorm_2");
  const clearedWithLayout = downloadManualMaa(clearedDorm2Draft, structuredClone(staleCurrentMaa), true, false, reversedDormLayout);
  assert.equal("use_operator_groups" in (clearedWithLayout.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(clearedWithLayout.plans[0]?.rooms.dormitory?.[0]?.operators, []);
  assert.deepEqual(clearedWithLayout.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);

  // Unmatched dorm lock (dorm_1 locks 乙 with no maaSource while stale currentMaa dormitory[1] still has groups)
  // must also block no-layout export instead of guessing or exporting potentially conflicting groups.
  const unmatchedLockCurrentMaa = structuredClone(staleCurrentMaa);
  unmatchedLockCurrentMaa.plans[0]!.groups = [
    { name: "G1", operators: ["甲"] },
    { name: "G2", operators: ["丙"] },
    { name: "G3", operators: ["丁"] },
  ];
  unmatchedLockCurrentMaa.plans[0]!.rooms.dormitory = [
    { operators: ["G1", "G2"], use_operator_groups: true, autofill: true },
    { operators: ["G3"], use_operator_groups: true, autofill: false },
  ];
  assert.throws(
    () => downloadManualMaa(partialDraft, unmatchedLockCurrentMaa),
    /宿舍锁定冲突.*补全排班布局/,
  );

  // Autofill_slots conflict on a partial draft without layout must also block export instead of preserving conflicting groups.
  const autofillConflictSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G1", operators: ["甲"] }],
        rooms: {
          dormitory: [
            { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const afDraft = structuredClone(partialDraft);
  delete afDraft.dormLocks;
  const afCurrentMaa = structuredClone(staleCurrentMaa);
  afCurrentMaa.plans[0]!.groups = [{ name: "G1", operators: ["甲"] }];
  afCurrentMaa.plans[0]!.rooms.dormitory = [
    { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
    { operators: ["乙"], sort: true, skip: false, autofill: true },
  ];
  afDraft.maaImport = rememberMaaImport(autofillConflictSource, afCurrentMaa, cIndexes);
  assert.throws(
    () => downloadManualMaa(afDraft, afCurrentMaa),
    /槽位自动补位冲突.*补全排班布局/,
  );
});

test("R19 #1: cross-facility identical group signature never leaks custom_trade operator into dormitory on partial no-layout draft", () => {
  const customTradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "custom_trade", kind: "trade_post", level: 3 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
    ],
  };

  const sharedGroupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G1", operators: ["甲"] }],
        rooms: {
          trading: [
            { operators: ["G1"], use_operator_groups: true, autofill: false },
          ],
          dormitory: [
            { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(sharedGroupSource, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: customTradeLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    customTradeLayout,
    [],
    true,
  );
  const staleCurrentMaa = manualScheduleToMaa(draft, customTradeLayout, false);
  // Simulate a stale projection before autofill_slots conflict downgrade (dormitory[0] still uses G1).
  staleCurrentMaa.plans[0]!.rooms.dormitory = [
    { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
  ];
  draft.maaImport = rememberMaaImport(sharedGroupSource, staleCurrentMaa, indexes);

  // Strip kind/roomIndex from custom_trade (current operator "丁", preserving maaSource.operators=["G1"]),
  // and omit dorm_1 from the partial draft so dormitory[0] cannot locate its concrete operators.
  const partialDraft = structuredClone(draft);
  const tradeEntry = structuredClone(partialDraft.shifts[0]!.rooms.custom_trade!);
  tradeEntry.operators = ["丁"];
  if (tradeEntry.maaSource) {
    delete tradeEntry.maaSource.kind;
    delete tradeEntry.maaSource.roomIndex;
  }
  partialDraft.shifts[0]!.rooms = { custom_trade: tradeEntry };

  assert.throws(
    () => downloadManualMaa(partialDraft, structuredClone(staleCurrentMaa)),
    (error: unknown) => (
      error instanceof MaaExportError
      && error.code === "MAA_GROUP_AUTOFILL_CONFLICT"
      && error.details.kind === "dormitory"
      && error.details.roomIndex === 0
    ),
  );

  // Even when currentMaa already downgraded trading[0] to concrete ["丁"] while source still had trading[0]=G1,
  // custom_trade without kind must still NOT match dormitory[0].
  const downgradedTradeCurrent = structuredClone(staleCurrentMaa);
  downgradedTradeCurrent.plans[0]!.rooms.trading = [{ operators: ["丁"], sort: true, skip: false, autofill: false }];
  assert.throws(
    () => downloadManualMaa(partialDraft, downgradedTradeCurrent),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_AUTOFILL_CONFLICT",
  );

  // When dorm_1 IS present (confirmed dormitory kind via roomId) alongside custom_trade, dorm_1 still resolves cleanly.
  const bothRoomsDraft = structuredClone(partialDraft);
  const dormEntry = structuredClone(draft.shifts[0]!.rooms.dorm_1!);
  dormEntry.operators = ["丙"];
  if (dormEntry.maaSource) {
    delete dormEntry.maaSource.kind;
    delete dormEntry.maaSource.roomIndex;
  }
  bothRoomsDraft.shifts[0]!.rooms = { custom_trade: tradeEntry, dorm_1: dormEntry };
  const bothResolved = downloadManualMaa(bothRoomsDraft, structuredClone(staleCurrentMaa));
  assert.equal("use_operator_groups" in (bothResolved.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(bothResolved.plans[0]?.rooms.dormitory?.[0]?.operators, ["丙"]);

  // Legacy unknown-ID entry (custom_dorm without kind/roomIndex) still matches when G1 is unique across the entire plan.
  const uniqueDormSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G1", operators: ["甲"] }],
        rooms: {
          dormitory: [
            { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const uIndexes: number[] = [];
  const uNorm = normalizeMaaScheduleForManualImport(uniqueDormSource, uIndexes);
  const uniqueDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "custom_dorm", kind: "dormitory", level: 5 },
    ],
  };
  const uniqueDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: uniqueDormLayout,
      maa: uNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    uniqueDormLayout,
    [],
    true,
  );
  const uniqueCurrent = manualScheduleToMaa(uniqueDraft, uniqueDormLayout, false);
  uniqueDraft.maaImport = rememberMaaImport(uniqueDormSource, uniqueCurrent, uIndexes);
  const staleUniqueCurrent = structuredClone(uniqueCurrent);
  staleUniqueCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
  ];
  const legacyUniqueDraft = structuredClone(uniqueDraft);
  const customDormEntry = legacyUniqueDraft.shifts[0]!.rooms.custom_dorm!;
  customDormEntry.operators = ["戊"];
  if (customDormEntry.maaSource) {
    delete customDormEntry.maaSource.kind;
    delete customDormEntry.maaSource.roomIndex;
  }
  const uniqueResolved = downloadManualMaa(legacyUniqueDraft, staleUniqueCurrent);
  assert.equal("use_operator_groups" in (uniqueResolved.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(uniqueResolved.plans[0]?.rooms.dormitory?.[0]?.operators, ["戊"]);
});

test("R19 #2: all-concrete projection blocks unmatched dorm locks or fixes them when uniquely locatable", () => {
  const reversedDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    rooms: [
      ...layout.rooms.filter((room) => room.kind !== "dormitory"),
      { id: "dorm_2", kind: "dormitory", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
    ],
  };
  const concreteSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["甲"], autofill: false },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(concreteSource, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: reversedDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    reversedDormLayout,
    [],
    true,
  );
  const concreteCurrentMaa = manualScheduleToMaa(draft, reversedDormLayout, false);
  draft.maaImport = rememberMaaImport(concreteSource, concreteCurrentMaa, indexes);

  // Partial draft keeps only dorm_1=["乙"] (no maaSource) with shift lock 0:乙, while stale detached projection
  // has all-concrete dormitories ["甲"] and ["丁"] (no use_operator_groups). Must block export rather than dropping 乙.
  const partialDraft = structuredClone(draft);
  partialDraft.shifts[0]!.rooms = { dorm_1: { operators: ["乙"] } };
  partialDraft.dormLocks = ["0:乙"];

  assert.throws(
    () => downloadManualMaa(partialDraft, structuredClone(concreteCurrentMaa)),
    (error: unknown) => (
      error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 0
      && error.details.operators?.includes("乙") === true
    ),
  );

  // When explicit layout is provided, dorm_1 is uniquely located at dormitory[1] and fixed to ["乙"].
  const fixedWithLayout = downloadManualMaa(partialDraft, structuredClone(concreteCurrentMaa), true, false, reversedDormLayout);
  assert.deepEqual(fixedWithLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(fixedWithLayout.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);

  // Without layout, explicit maaSource (kind="dormitory", roomIndex=1) also uniquely locates dorm_1 at dormitory[1].
  const sourcedPartialDraft = structuredClone(partialDraft);
  sourcedPartialDraft.shifts[0]!.rooms.dorm_1!.maaSource = {
    primary: ["丁"],
    operators: ["丁"],
    kind: "dormitory",
    roomIndex: 1,
  };
  const fixedWithoutLayout = downloadManualMaa(sourcedPartialDraft, structuredClone(concreteCurrentMaa));
  assert.deepEqual(fixedWithoutLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(fixedWithoutLayout.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);
});

test("R20 #1: historical two-dorm source/baseline blocks single-dorm partial draft dorm_2 from overwriting dormitory[0]", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5 },
    ],
  };
  const twoDormSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G1", operators: ["甲"] }],
        rooms: {
          dormitory: [
            { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(twoDormSource, indexes);
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoDormLayout, false);
  draft.maaImport = rememberMaaImport(twoDormSource, baseline, indexes);

  // Detached currentMaa truncated to only 1 dormitory (dormitory[0] still has G1 + autofill_slots: [0]),
  // while single-shift partial draft retains only dorm_2=["乙"] (no maaSource).
  // Must block rather than misidentifying dorm_2 as dormitory[0].
  const staleSingleDormCurrent = structuredClone(baseline);
  staleSingleDormCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
  ];
  const partialDraft = structuredClone(draft);
  partialDraft.shifts[0]!.rooms = { dorm_2: { operators: ["乙"] } };
  partialDraft.shifts[1]!.rooms = {};

  assert.throws(
    () => downloadManualMaa(partialDraft, staleSingleDormCurrent),
    (error: unknown) => (
      error instanceof MaaExportError
      && error.code === "MAA_GROUP_AUTOFILL_CONFLICT"
      && error.details.kind === "dormitory"
      && error.details.roomIndex === 0
    ),
  );

  // Even on a true 1-dorm base, an entry without maaSource cannot blindly match a group room without layout.
  const oneDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
    ],
  };
  const oneDormSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G1", operators: ["甲"] }],
        rooms: {
          dormitory: [{ operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const oneIdx: number[] = [];
  const oneNorm = normalizeMaaScheduleForManualImport(oneDormSource, oneIdx);
  const oneDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: oneDormLayout,
      maa: oneNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    oneDormLayout,
    [],
    true,
  );
  const oneBaseline = manualScheduleToMaa(oneDraft, oneDormLayout, false);
  oneDraft.maaImport = rememberMaaImport(oneDormSource, oneBaseline, oneIdx);
  const staleOneCurrent = structuredClone(oneBaseline);
  staleOneCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
  ];
  const unsourcedOneDraft = structuredClone(oneDraft);
  unsourcedOneDraft.shifts[0]!.rooms = { dorm_1: { operators: ["乙"] } };
  unsourcedOneDraft.shifts[1]!.rooms = {};

  assert.throws(
    () => downloadManualMaa(unsourcedOneDraft, structuredClone(staleOneCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_AUTOFILL_CONFLICT",
  );

  // Positive: when dorm_1 retains matching group maaSource identity, single-dorm export succeeds without layout.
  const sourcedOneDraft = structuredClone(oneDraft);
  sourcedOneDraft.shifts[0]!.rooms.dorm_1!.operators = ["乙"];
  delete sourcedOneDraft.shifts[0]!.rooms.dorm_1!.maaSource?.kind;
  delete sourcedOneDraft.shifts[0]!.rooms.dorm_1!.maaSource?.roomIndex;
  const resolvedOne = downloadManualMaa(sourcedOneDraft, structuredClone(staleOneCurrent));
  assert.equal("use_operator_groups" in (resolvedOne.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(resolvedOne.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
});

test("R20 #2: moving locked operator between rooms fixes both old and new rooms with layout, or blocks partial export without layout", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["丙"], autofill: false }],
          dormitory: [
            { operators: ["乙"], autofill: false },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const staleCurrentMaa = manualScheduleToMaa(draft, twoDormLayout, false);
  draft.maaImport = rememberMaaImport(source, staleCurrentMaa, indexes);

  // Move 乙 from dorm_1 to dorm_2 and lock 0:乙.
  draft = clearManualRoom(draft, twoDormLayout, 0, "dorm_1");
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");

  // With explicit layout against stale projection (dormitory[0]=["乙"], dormitory[1]=["丁"]),
  // both rooms are updated so 乙 appears only in dormitory[1], never ["乙"]/["乙"].
  const fixedWithLayout = downloadManualMaa(draft, structuredClone(staleCurrentMaa), true, false, twoDormLayout);
  assert.deepEqual(fixedWithLayout.plans[0]?.rooms.dormitory?.[0]?.operators, []);
  assert.deepEqual(fixedWithLayout.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);

  // Also verify moving locked operator out of a non-dormitory room (trading[0]) clears stale duplicate.
  const staleTradeCurrent = structuredClone(staleCurrentMaa);
  staleTradeCurrent.plans[0]!.rooms.trading = [{ operators: ["乙"], sort: true, skip: false, autofill: false }];
  staleTradeCurrent.plans[0]!.rooms.dormitory = [
    { operators: [], sort: true, skip: false, autofill: false },
    { operators: ["丁"], sort: true, skip: false, autofill: false },
  ];
  const fixedTradeWithLayout = downloadManualMaa(draft, staleTradeCurrent, true, false, twoDormLayout);
  assert.deepEqual(fixedTradeWithLayout.plans[0]?.rooms.trading?.[0]?.operators, ["丙"]);
  assert.deepEqual(fixedTradeWithLayout.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);

  // Without layout, a partial draft missing dorm_1 cannot confirm dorm_1 no longer holds 乙 -> must block export.
  const partialDraft = structuredClone(draft);
  partialDraft.shifts[0]!.rooms = {
    dorm_2: {
      operators: ["乙"],
      maaSource: { primary: ["丁"], operators: ["丁"], kind: "dormitory", roomIndex: 1 },
    },
  };
  assert.throws(
    () => downloadManualMaa(partialDraft, structuredClone(staleCurrentMaa)),
    (error: unknown) => (
      error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 0
      && error.details.operators?.includes("乙") === true
    ),
  );
});

test("R20 #3: omitted rooms: {} in original MAA reconstructs locked dormitory from layout instead of throwing", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 1 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const omittedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: {} },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(omittedSource, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoDormLayout, false);
  draft.maaImport = rememberMaaImport(omittedSource, baseline, indexes);

  // Assign and lock 乙 in dorm_2 (index 1) while baseline/current still matches baseline (same(previous, next) preserves rooms: {}).
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");

  const rebuiltFromBaseline = downloadManualMaa(draft, structuredClone(baseline), true, false, twoDormLayout);
  assert.equal(rebuiltFromBaseline.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.deepEqual(rebuiltFromBaseline.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);
  assert.equal(rebuiltFromBaseline.plans[0]?.rooms.dormitory?.[1]?.autofill, true);

  // Also works when current projection itself omitted rooms.dormitory (rooms: {}).
  const emptyCurrent = structuredClone(omittedSource);
  const rebuiltFromEmpty = downloadManualMaa(draft, emptyCurrent, true, false, twoDormLayout);
  assert.deepEqual(rebuiltFromEmpty.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);

  // Assigning and locking 乙 in 1-bed dorm_1 reconstructs dormitory[0] with autofill: false.
  let oneBedLockedDraft = assignManualOperator({
    draft: clearManualRoom(draft, twoDormLayout, 0, "dorm_2"),
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  oneBedLockedDraft = toggleDormOperatorLock(oneBedLockedDraft, twoDormLayout, 0, "乙");
  const rebuiltOneBed = downloadManualMaa(oneBedLockedDraft, structuredClone(baseline), true, false, twoDormLayout);
  assert.deepEqual(rebuiltOneBed.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(rebuiltOneBed.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  // Without layout and with empty rooms: {} in current, reconstruction is impossible and still blocks safely.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(omittedSource)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
});

test("R20 #4: full locked dormitory disables autofill even when locked operator is already in stale projection", () => {
  const mixedDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 1, dorm_beds: 1 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["乙"], autofill: true, autofill_slots: [0] },
            { operators: ["甲"], autofill: true },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: mixedDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    mixedDormLayout,
    [],
    true,
  );
  const staleCurrentMaa = manualScheduleToMaa(draft, mixedDormLayout, false);
  // Ensure stale projection still has autofill: true before locks were added.
  staleCurrentMaa.plans[0]!.rooms.dormitory = [
    { operators: ["乙"], sort: true, skip: false, autofill: true },
    { operators: ["甲"], sort: true, skip: false, autofill: true },
  ];
  draft.maaImport = rememberMaaImport(source, staleCurrentMaa, indexes);

  // Add locks without changing operators (missingLocked is empty).
  draft = toggleDormOperatorLock(draft, mixedDormLayout, 0, "乙");
  draft = toggleDormOperatorLock(draft, mixedDormLayout, 0, "甲");

  const exported = downloadManualMaa(draft, structuredClone(staleCurrentMaa), true, false, mixedDormLayout);
  // 1-bed dorm_1 is full with locked 乙 -> autofill must become false (aligned with manual-schedule.ts:1819).
  assert.deepEqual(exported.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(exported.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
  assert.equal("autofill_slots" in (exported.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  // 5-bed dorm_2 still has 4 free beds -> autofill remains true.
  assert.deepEqual(exported.plans[0]?.rooms.dormitory?.[1]?.operators, ["甲"]);
  assert.equal(exported.plans[0]?.rooms.dormitory?.[1]?.autofill, true);
});

test("R21 #1: draft-only dorm lock ownership blocks truncated 1-dorm stale projection, stripped maaSource move, unsourced partial draft, and duplicate dorm positions", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["乙"], autofill: false },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(source, indexes);
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalized,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const staleTwoDormCurrent = manualScheduleToMaa(draft, twoDormLayout, false);
  draft.maaImport = rememberMaaImport(source, staleTwoDormCurrent, indexes);

  // Move 乙 from dorm_1 to dorm_2 and lock 0:乙.
  draft = clearManualRoom(draft, twoDormLayout, 0, "dorm_1");
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");

  // 1a. Truncated 1-dorm current (dormitory[0]=["乙"]) + partial draft with dorm_2 (roomIndex: 1) must block instead of trusting currentDorms[0].
  const truncatedSingleDormCurrent = structuredClone(staleTwoDormCurrent);
  truncatedSingleDormCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["乙"], sort: true, skip: false, autofill: false },
  ];
  const sourcedPartialDorm2Draft = structuredClone(draft);
  sourcedPartialDorm2Draft.shifts[0]!.rooms = {
    dorm_2: {
      operators: ["乙"],
      maaSource: { primary: ["丁"], operators: ["丁"], kind: "dormitory", roomIndex: 1 },
    },
  };
  assert.throws(
    () => downloadManualMaa(sourcedPartialDorm2Draft, truncatedSingleDormCurrent),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // 1b. Stripped maaSource on both dorms (via clearManualRoom / restPreviousShiftOperators) with dorm_1=[] and dorm_2=["乙"]
  //     must block against stale 2-dorm current ([["乙"], ["丁"]]) without layout.
  const strippedDraft = clearManualRoom(draft, twoDormLayout, 0, "dorm_2");
  const movedStrippedDraft = toggleDormOperatorLock(
    assignManualOperator({
      draft: strippedDraft,
      layout: twoDormLayout,
      shiftIndex: 0,
      roomId: "dorm_2",
      slotIndex: 0,
      operator: "乙",
    }).draft,
    twoDormLayout,
    0,
    "乙",
  );
  assert.equal(movedStrippedDraft.shifts[0]?.rooms.dorm_1?.maaSource, undefined);
  assert.equal(movedStrippedDraft.shifts[0]?.rooms.dorm_2?.maaSource, undefined);
  assert.throws(
    () => downloadManualMaa(movedStrippedDraft, structuredClone(staleTwoDormCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  // Also verify restPreviousShiftOperators stripping maaSource in shift 1 blocks without layout when stale shift 1 has [["乙"], ["丁"]].
  const restedDraftBase = structuredClone(draft);
  restedDraftBase.shifts[0]!.rooms.control = { operators: ["乙", null, null, null, null] };
  let restedDraft = restPreviousShiftOperators(restedDraftBase, twoDormLayout, 1);
  restedDraft = clearManualRoom(restedDraft, twoDormLayout, 1, "dorm_1");
  restedDraft = assignManualOperator({
    draft: restedDraft,
    layout: twoDormLayout,
    shiftIndex: 1,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  restedDraft = toggleDormOperatorLock(restedDraft, twoDormLayout, 1, "乙");
  const staleShift1Current = structuredClone(staleTwoDormCurrent);
  staleShift1Current.plans[1]!.rooms.dormitory = [
    { operators: ["乙"], sort: true, skip: false, autofill: false },
    { operators: ["丁"], sort: true, skip: false, autofill: false },
  ];
  assert.throws(
    () => downloadManualMaa(restedDraft, staleShift1Current),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // 1c. Unsourced partial draft (dorm_2=["乙"] without maaSource, dorm_1 omitted) must block instead of falling back to currentDorms[0].
  const unsourcedPartialDorm2Draft = structuredClone(draft);
  unsourcedPartialDorm2Draft.shifts[0]!.rooms = { dorm_2: { operators: ["乙"] } };
  assert.throws(
    () => downloadManualMaa(unsourcedPartialDorm2Draft, structuredClone(staleTwoDormCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // 1d. Duplicate locked operator across two dorms (imported with preserveImportedPositions=true) must block even with explicit layout,
  //     and zero dorm matches for an explicit shift lock must also block.
  const duplicateSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["乙"], autofill: false },
            { operators: ["乙"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const dupIdx: number[] = [];
  const dupNorm = normalizeMaaScheduleForManualImport(duplicateSource, dupIdx);
  let dupDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: dupNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const dupCurrent = manualScheduleToMaa(dupDraft, twoDormLayout, false);
  dupDraft.maaImport = rememberMaaImport(duplicateSource, dupCurrent, dupIdx);
  dupDraft = toggleDormOperatorLock(dupDraft, twoDormLayout, 0, "乙");
  assert.throws(
    () => downloadManualMaa(dupDraft, dupCurrent, true, false, twoDormLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  assert.throws(
    () => downloadManualMaa(dupDraft, structuredClone(dupCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  const zeroOwnerDraft = structuredClone(draft);
  zeroOwnerDraft.shifts[0]!.rooms.dorm_2!.operators = [null, null, null, null, null];
  assert.throws(
    () => downloadManualMaa(zeroOwnerDraft, structuredClone(staleTwoDormCurrent), true, false, twoDormLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
});

test("R21 #2: training room deduplicates locked operators across operatorsA and operatorsB or blocks when training arrangement is unconfirmed", () => {
  const trainingLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "training_room", kind: "training_room", level: 3 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };

  // Case A: operatorsA has locked 乙 (trainer cleared) while operatorsB keeps unrelated trainee 银灰.
  const trainerSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          training: [{ operatorsA: ["乙"], operatorsB: ["银灰"] }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idxA: number[] = [];
  let draftA = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: trainingLayout,
      maa: normalizeMaaScheduleForManualImport(trainerSource, idxA),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    trainingLayout,
    [],
    true,
  );
  const staleCurrentA = manualScheduleToMaa(draftA, trainingLayout, false);
  draftA.maaImport = rememberMaaImport(trainerSource, staleCurrentA, idxA);
  draftA = assignManualOperator({
    draft: draftA,
    layout: trainingLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  draftA = toggleDormOperatorLock(draftA, trainingLayout, 0, "乙");

  const exportedA = downloadManualMaa(draftA, structuredClone(staleCurrentA), true, false, trainingLayout);
  assert.deepEqual(exportedA.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.deepEqual(exportedA.plans[0]?.rooms.training?.[0]?.operatorsA, []);
  assert.deepEqual(exportedA.plans[0]?.rooms.training?.[0]?.operatorsB, ["银灰"]);

  // Without layout, partial draft omitting training_room cannot confirm training arrangement -> must throw MAA_UNMATCHED_DORM_LOCK.
  const partialNoTrainingDraft = structuredClone(draftA);
  delete partialNoTrainingDraft.shifts[0]!.rooms.training_room;
  assert.throws(
    () => downloadManualMaa(partialNoTrainingDraft, structuredClone(staleCurrentA)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "training",
  );

  // Case B: operatorsB has locked 乙 (trainee cleared) while operatorsA keeps unrelated trainer 丙.
  const traineeSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          training: [{ operatorsA: ["丙"], operatorsB: ["乙"] }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idxB: number[] = [];
  let draftB = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: trainingLayout,
      maa: normalizeMaaScheduleForManualImport(traineeSource, idxB),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    trainingLayout,
    [],
    true,
  );
  const staleCurrentB = manualScheduleToMaa(draftB, trainingLayout, false);
  draftB.maaImport = rememberMaaImport(traineeSource, staleCurrentB, idxB);
  draftB = assignManualOperator({
    draft: draftB,
    layout: trainingLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  draftB = toggleDormOperatorLock(draftB, trainingLayout, 0, "乙");

  const exportedB = downloadManualMaa(draftB, structuredClone(staleCurrentB), true, false, trainingLayout);
  assert.deepEqual(exportedB.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.deepEqual(exportedB.plans[0]?.rooms.training?.[0]?.operatorsA, ["丙"]);
  assert.deepEqual(exportedB.plans[0]?.rooms.training?.[0]?.operatorsB, []);

  // Case C: clearManualRoom(training_room) removes training cleanly when stale current still has operatorsA: ["乙"].
  const soloTrainerSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          training: [{ operatorsA: ["乙"], operatorsB: [], skip: true }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idxC: number[] = [];
  let draftC = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: trainingLayout,
      maa: normalizeMaaScheduleForManualImport(soloTrainerSource, idxC),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    trainingLayout,
    [],
    true,
  );
  const staleCurrentC = manualScheduleToMaa(draftC, trainingLayout, false);
  draftC.maaImport = rememberMaaImport(soloTrainerSource, staleCurrentC, idxC);
  draftC = clearManualRoom(draftC, trainingLayout, 0, "training_room");
  draftC = assignManualOperator({
    draft: draftC,
    layout: trainingLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draftC = toggleDormOperatorLock(draftC, trainingLayout, 0, "乙");

  const exportedC = downloadManualMaa(draftC, structuredClone(staleCurrentC), true, false, trainingLayout);
  assert.deepEqual(exportedC.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal("training" in (exportedC.plans[0]?.rooms ?? {}), false);
});

test("R21 #3 + #6: unique single dorm named dorm_2 maps to dormitory[0] without layout and trims Branch 3 locked operator names", () => {
  const singleDorm2Layout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const oneDormSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G1", operators: ["甲"] }],
        rooms: {
          dormitory: [{ operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: singleDorm2Layout,
      maa: normalizeMaaScheduleForManualImport(oneDormSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    singleDorm2Layout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, singleDorm2Layout, false);
  draft.maaImport = rememberMaaImport(oneDormSource, baseline, idx);
  const staleOneCurrent = structuredClone(baseline);
  staleOneCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["G1"], use_operator_groups: true, autofill: true, autofill_slots: [0] },
  ];

  // Positive (#3): single dorm_2 with matching group maaSource (without kind/roomIndex) resolves to dormitory[0] without layout.
  const sourcedDorm2Draft = structuredClone(draft);
  sourcedDorm2Draft.shifts[0]!.rooms.dorm_2!.operators = ["乙"];
  delete sourcedDorm2Draft.shifts[0]!.rooms.dorm_2!.maaSource?.kind;
  delete sourcedDorm2Draft.shifts[0]!.rooms.dorm_2!.maaSource?.roomIndex;
  const resolved = downloadManualMaa(sourcedDorm2Draft, structuredClone(staleOneCurrent));
  assert.equal("use_operator_groups" in (resolved.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(resolved.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);

  // Positive (#6): Branch 3 unique group signature with whitespace-padded locked operator trims before matching.
  const paddedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["乙"] },
          { name: "G2", operators: ["丙"] },
        ],
        rooms: {
          dormitory: [
            { operators: ["G1", "G2"], use_operator_groups: true, autofill: false },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5 },
    ],
  };
  const pIdx: number[] = [];
  const paddedDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(paddedSource, pIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const paddedBaseline = manualScheduleToMaa(paddedDraft, twoDormLayout, false);
  paddedDraft.maaImport = rememberMaaImport(paddedSource, paddedBaseline, pIdx);
  paddedDraft.dormLocks = ["0:乙"];
  paddedDraft.shifts[0]!.rooms.dorm_1!.operators = [" 乙 ", null, null, null, null];
  delete paddedDraft.shifts[0]!.rooms.dorm_1!.maaSource?.kind;
  delete paddedDraft.shifts[0]!.rooms.dorm_1!.maaSource?.roomIndex;
  const paddedStaleCurrent = structuredClone(paddedBaseline);
  paddedStaleCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["G1", "G2"], use_operator_groups: true, autofill: false },
    { operators: ["丁"], sort: true, skip: false, autofill: false },
  ];
  const paddedExported = downloadManualMaa(paddedDraft, paddedStaleCurrent);
  assert.deepEqual(paddedExported.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.deepEqual(paddedExported.plans[0]?.rooms.dormitory?.[1]?.operators, ["丁"]);
});

test("R21 #4: reconstructing omitted rooms: {} preserves occupied preceding dorms and completes fields when restoring { skip: true } placeholders", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const omittedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: {} },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(omittedSource, indexes),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  // Both original and baseline omit rooms.dormitory (rooms: {}).
  draft.maaImport = rememberMaaImport(omittedSource, structuredClone(omittedSource), indexes);
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "甲",
  }).draft;
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");

  const rebuilt = downloadManualMaa(draft, structuredClone(omittedSource), true, false, twoDormLayout);
  assert.deepEqual(rebuilt.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.equal(rebuilt.plans[0]?.rooms.dormitory?.[0]?.skip, false);
  assert.equal(rebuilt.plans[0]?.rooms.dormitory?.[0]?.sort, true);
  assert.deepEqual(rebuilt.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);
  assert.equal(rebuilt.plans[0]?.rooms.dormitory?.[1]?.skip, false);

  // Restoring { skip: true } placeholder objects completes sort, autofill, and autofill_slots.
  const draftWithSlots = structuredClone(draft);
  draftWithSlots.shifts[0]!.rooms.dorm_2!.autofill = true;
  draftWithSlots.shifts[0]!.rooms.dorm_2!.autofillSlots = [1, 2];
  const skipPlaceholderCurrent = structuredClone(omittedSource);
  skipPlaceholderCurrent.plans[0]!.rooms.dormitory = [
    { skip: true } as MaaRoom,
    { skip: true } as MaaRoom,
  ];
  const restoredFromPlaceholders = downloadManualMaa(draftWithSlots, skipPlaceholderCurrent, true, false, twoDormLayout);
  const dorm0 = restoredFromPlaceholders.plans[0]?.rooms.dormitory?.[0];
  const dorm1 = restoredFromPlaceholders.plans[0]?.rooms.dormitory?.[1];
  assert.deepEqual(dorm0?.operators, ["甲"]);
  assert.equal(dorm0?.skip, false);
  assert.equal(dorm0?.sort, true);
  assert.equal(dorm0?.autofill, true);
  assert.deepEqual(dorm1?.operators, ["乙"]);
  assert.equal(dorm1?.skip, false);
  assert.equal(dorm1?.sort, true);
  assert.equal(dorm1?.autofill, true);
  assert.deepEqual(dorm1?.autofill_slots, [1, 2]);

  // Step 2 path: a skipped room carrying stale operators still flips skip to false and completes fields.
  const step2SkipCurrent = structuredClone(omittedSource);
  step2SkipCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["甲"], sort: true, skip: false, autofill: true },
    { operators: ["丙"], skip: true },
  ];
  const restoredStep2 = downloadManualMaa(draftWithSlots, step2SkipCurrent, true, false, twoDormLayout);
  const step2Dorm1 = restoredStep2.plans[0]?.rooms.dormitory?.[1];
  assert.deepEqual(step2Dorm1?.operators, ["乙"]);
  assert.equal(step2Dorm1?.skip, false);
  assert.equal(step2Dorm1?.sort, true);
  assert.equal(step2Dorm1?.autofill, true);
  assert.deepEqual(step2Dorm1?.autofill_slots, [1, 2]);
});

test("R21 #5: unknown dorm capacity without layout/WeakMap blocks autofill: true on locked dorms instead of assuming 5 beds", () => {
  const oneBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 1, dorm_beds: 1 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["乙"], autofill: true, autofill_slots: [0] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: oneBedLayout,
      maa: normalizeMaaScheduleForManualImport(source, indexes),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    oneBedLayout,
    [],
    true,
  );
  const staleCurrent = manualScheduleToMaa(draft, oneBedLayout, false);
  staleCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["乙"], sort: true, skip: false, autofill: true },
  ];
  draft.maaImport = rememberMaaImport(source, staleCurrent, indexes);
  draft = toggleDormOperatorLock(draft, oneBedLayout, 0, "乙");

  // Negative: detached WeakMap + no layout on 1-operator locked dorm with autofill: true must block instead of falling back to 5 beds.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Positive control 1: explicit layout confirms 1 bed -> exports autofill: false.
  const withExplicitLayout = downloadManualMaa(draft, structuredClone(staleCurrent), true, false, oneBedLayout);
  assert.equal(withExplicitLayout.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  // Positive control 2: explicit autofill: false does not depend on unknown capacity -> succeeds without layout.
  const disabledAutofillCurrent = structuredClone(staleCurrent);
  disabledAutofillCurrent.plans[0]!.rooms.dormitory![0]!.autofill = false;
  const disabledDraft = setManualDormAutofill(draft, oneBedLayout, 0, "dorm_1", false);
  const exportedDisabled = downloadManualMaa(disabledDraft, disabledAutofillCurrent);
  assert.equal(exportedDisabled.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  // Positive control 3: 5 occupied locked operators reaches protocol max (5) -> safely sets autofill: false without layout.
  const fiveBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const fiveOps = ["乙", "丙", "丁", "戊", "己"];
  const fiveSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: fiveOps, autofill: true }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const fiveIdx: number[] = [];
  let fiveDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: normalizeMaaScheduleForManualImport(fiveSource, fiveIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  const fiveCurrent = manualScheduleToMaa(fiveDraft, fiveBedLayout, false);
  fiveCurrent.plans[0]!.rooms.dormitory = [{ operators: fiveOps, sort: true, skip: false, autofill: true }];
  fiveDraft.maaImport = rememberMaaImport(fiveSource, fiveCurrent, fiveIdx);
  fiveDraft = toggleDormOperatorLock(fiveDraft, fiveBedLayout, 0, "乙");
  const exportedFive = downloadManualMaa(fiveDraft, structuredClone(fiveCurrent));
  assert.equal(exportedFive.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
});

test("R22 #1: unknown capacity never uses stale 5-bed projection when current draft removed operators", () => {
  const fiveBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const oneBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 1, dorm_beds: 1 },
    ],
  };
  const fiveOps = ["乙", "甲", "丙", "丁", "戊"];
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: fiveOps, autofill: true }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: normalizeMaaScheduleForManualImport(source, indexes),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  const staleFiveCurrent = manualScheduleToMaa(draft, fiveBedLayout, false);
  staleFiveCurrent.plans[0]!.rooms.dormitory = [{ operators: fiveOps, sort: true, skip: false, autofill: true }];
  draft.maaImport = rememberMaaImport(source, staleFiveCurrent, indexes);

  // Remove 甲, 丙, 丁, 戊 from draft, leaving only 乙, then lock 0:乙.
  for (let slot = 1; slot < 5; slot += 1) {
    draft = assignManualOperator({
      draft,
      layout: fiveBedLayout,
      shiftIndex: 0,
      roomId: "dorm_1",
      slotIndex: slot,
      operator: null,
    }).draft;
  }
  draft = setManualDormAutofill(draft, fiveBedLayout, 0, "dorm_1", true);
  draft = toggleDormOperatorLock(draft, fiveBedLayout, 0, "乙");

  // Negative: detached WeakMap + no layout against stale 5-bed projection must block instead of exporting 4 removed operators.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleFiveCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Positive control 1: explicit 5-bed layout syncs draft operators (["乙"]) and keeps autofill: true.
  const withFiveLayout = downloadManualMaa(draft, structuredClone(staleFiveCurrent), true, false, fiveBedLayout);
  assert.deepEqual(withFiveLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(withFiveLayout.plans[0]?.rooms.dormitory?.[0]?.autofill, true);

  // Positive control 2: explicit 1-bed layout syncs draft operators (["乙"]) and sets autofill: false.
  const withOneLayout = downloadManualMaa(draft, structuredClone(staleFiveCurrent), true, false, oneBedLayout);
  assert.deepEqual(withOneLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(withOneLayout.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  // R23 assertion audit: stale 5-bed projection with autofill: false must NOT mask draft's explicit autofill: true.
  const staleFiveFalseCurrent = structuredClone(staleFiveCurrent);
  staleFiveFalseCurrent.plans[0]!.rooms.dormitory![0]!.autofill = false;
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleFiveFalseCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  const falseStaleFiveLayout = downloadManualMaa(draft, structuredClone(staleFiveFalseCurrent), true, false, fiveBedLayout);
  assert.deepEqual(falseStaleFiveLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(falseStaleFiveLayout.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  const falseStaleOneLayout = downloadManualMaa(draft, structuredClone(staleFiveFalseCurrent), true, false, oneBedLayout);
  assert.deepEqual(falseStaleOneLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(falseStaleOneLayout.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
});

test("R22 #2: stale skip: true on a locked dorm flips to false even when locked operator is already in stale operators, while unlocked explicit skip: true stays skipped", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const omittedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: {} },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(omittedSource, indexes),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(omittedSource, structuredClone(omittedSource), indexes);
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "甲",
  }).draft;
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");
  draft.shifts[0]!.rooms.dorm_2!.autofill = true;
  draft.shifts[0]!.rooms.dorm_2!.autofillSlots = [1, 2];

  // Stale current has { operators: ["乙"], skip: true } — locked operator 乙 is already in stale list.
  const staleHitCurrent = structuredClone(omittedSource);
  staleHitCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["甲"], sort: true, skip: false, autofill: true },
    { operators: ["乙"], skip: true },
  ];
  const exported = downloadManualMaa(draft, staleHitCurrent, true, false, twoDormLayout);
  const dorm1 = exported.plans[0]?.rooms.dormitory?.[1];
  assert.deepEqual(dorm1?.operators, ["乙"]);
  assert.equal(dorm1?.skip, false);
  assert.equal(dorm1?.sort, true);
  assert.equal(dorm1?.autofill, true);
  assert.deepEqual(dorm1?.autofill_slots, [1, 2]);

  // Positive control: an unlocked dorm that explicitly carries maaSource.skip: true keeps skip: true.
  const explicitSkipSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["甲"], skip: true },
            { operators: ["丙"], skip: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const expIdx: number[] = [];
  let explicitDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(explicitSkipSource, expIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const expBaseline = manualScheduleToMaa(explicitDraft, twoDormLayout, false);
  explicitDraft.maaImport = rememberMaaImport(explicitSkipSource, expBaseline, expIdx);
  explicitDraft = assignManualOperator({
    draft: explicitDraft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  explicitDraft = toggleDormOperatorLock(explicitDraft, twoDormLayout, 0, "乙");
  const expExported = downloadManualMaa(explicitDraft, manualScheduleToMaa(explicitDraft, twoDormLayout, false), true, false, twoDormLayout);
  assert.equal(expExported.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.equal(expExported.plans[0]?.rooms.dormitory?.[1]?.skip, false);
  assert.deepEqual(expExported.plans[0]?.rooms.dormitory?.[1]?.operators, ["乙"]);
});

test("R22 #3: shift-wide dorm lock checks strip locked operators from room.candidates and training candidates on both maaImport and non-maaImport paths", () => {
  const fullLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "training_room", kind: "training_room", level: 3 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };

  // Path A: With maaImport — trading & secondary dorm candidates strip locked 乙 while preserving remaining candidate order.
  const importSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["甲"], candidates: ["乙", "丙", "丁"], autofill: false }],
          dormitory: [
            { operators: ["路人"], autofill: false },
            { operators: ["戊"], candidates: ["乙", "己"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const impIdx: number[] = [];
  let importDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fullLayout,
      maa: normalizeMaaScheduleForManualImport(importSource, impIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fullLayout,
    [],
    true,
  );
  const importBaseline = manualScheduleToMaa(importDraft, fullLayout, false);
  importDraft.maaImport = rememberMaaImport(importSource, importBaseline, impIdx);
  importDraft = assignManualOperator({
    draft: importDraft,
    layout: fullLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  importDraft = toggleDormOperatorLock(importDraft, fullLayout, 0, "乙");

  const importedDirect = manualScheduleToMaa(importDraft, fullLayout, false);
  assert.deepEqual(importedDirect.plans[0]?.rooms.trading?.[0]?.candidates, ["丙", "丁"]);
  assert.deepEqual(importedDirect.plans[0]?.rooms.dormitory?.[1]?.candidates, ["己"]);

  // Even against stale current that still includes 乙 in candidates, downloadManualMaa strips 乙 and keeps remaining order.
  const importedExport = downloadManualMaa(importDraft, structuredClone(importBaseline), true, false, fullLayout);
  assert.deepEqual(importedExport.plans[0]?.rooms.trading?.[0]?.candidates, ["丙", "丁"]);
  assert.deepEqual(importedExport.plans[0]?.rooms.dormitory?.[1]?.candidates, ["己"]);

  // Path B: Without maaImport (calculator-derived draft with training operatorsA/operatorsB candidates & room.candidates).
  const calcSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["甲"], candidates: ["乙"], autofill: false }],
          training: [{ operatorsA: ["甲", "乙", "丙"], operatorsB: ["丁", "乙", "戊"] }],
          dormitory: [{ operators: ["路人"], autofill: true }, { operators: [], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  let calcDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fullLayout,
      maa: calcSource,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: false,
      preserveExternalOperators: true,
    }),
    fullLayout,
    [],
    true,
  );
  assert.equal(calcDraft.maaImport, undefined);
  calcDraft = assignManualOperator({
    draft: calcDraft,
    layout: fullLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  calcDraft = toggleDormOperatorLock(calcDraft, fullLayout, 0, "乙");

  const calcDirect = manualScheduleToMaa(calcDraft, fullLayout, false);
  assert.deepEqual(calcDirect.plans[0]?.rooms.training?.[0]?.operatorsA, ["甲", "丙"]);
  assert.deepEqual(calcDirect.plans[0]?.rooms.training?.[0]?.operatorsB, ["丁", "戊"]);
  assert.equal("candidates" in (calcDirect.plans[0]?.rooms.trading?.[0] ?? {}), false);

  // Passing stale current (still carrying 乙 in training operatorsA/B and trading.candidates) without maaImport
  // must NOT bypass terminal lock validation.
  const calcExport = downloadManualMaa(calcDraft, structuredClone(calcSource), true, false, fullLayout);
  assert.deepEqual(calcExport.plans[0]?.rooms.training?.[0]?.operatorsA, ["甲", "丙"]);
  assert.deepEqual(calcExport.plans[0]?.rooms.training?.[0]?.operatorsB, ["丁", "戊"]);
  assert.equal("candidates" in (calcExport.plans[0]?.rooms.trading?.[0] ?? {}), false);

  // resolveManualMaaExport on fresh non-maaImport result must also enforce dormLocks AND keep backend-only candidates absent from calcDirect.
  assert.equal(calcDirect.plans[0]?.rooms.dormitory?.[1]?.candidates, undefined);
  assert.equal(calcDirect.plans[0]?.rooms.training?.[0]?.operatorsA?.includes("庚"), false);
  assert.equal(calcDirect.plans[0]?.rooms.training?.[0]?.operatorsB?.includes("辛"), false);
  const freshResolve = resolveManualMaaExport({
    result: mapManualEvaluateResponseToResult({
      layout: fullLayout,
      evaluationKey: "k-r22-3",
      response: {
        mode: "schedule",
        daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
        drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
        effective_dorm_locks: [],
        elapsed_ms: 1,
        maa_lossy_notes: [],
        maa_plan: {
          title: "计算器导出",
          plans: [
            {
              name: "班次 1",
              duration: 720,
              Fiammetta: { enable: false, order: "pre", target: "" },
              rooms: {
                trading: [{ operators: ["甲"], candidates: ["乙"], autofill: false, skip: false, sort: true }],
                training: [{ operatorsA: ["甲", "乙", "丙", "庚"], operatorsB: ["丁", "乙", "戊", "辛"] }],
                dormitory: [
                  { operators: ["路人"], autofill: true, skip: false, sort: true },
                  { operators: [], candidates: ["乙", "己"], autofill: false, skip: false, sort: true },
                ],
              },
            },
            { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
          ],
        },
        rooms_by_shift: [[], []],
        shifts: [
          { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
          { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        ],
        warnings: [],
      },
    }),
    resultOutdated: false,
    maaDraft: calcDraft,
    currentMaa: calcDirect,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
  });
  assert.deepEqual(freshResolve.plans[0]?.rooms.training?.[0]?.operatorsA, ["甲", "丙", "庚"]);
  assert.deepEqual(freshResolve.plans[0]?.rooms.training?.[0]?.operatorsB, ["丁", "戊", "辛"]);
  assert.deepEqual(freshResolve.plans[0]?.rooms.dormitory?.[1]?.candidates, ["己"]);
  assert.equal("candidates" in (freshResolve.plans[0]?.rooms.trading?.[0] ?? {}), false);

  // Negative: without maaImport, if draft training_room itself still holds locked 乙, export must block.
  const conflictedCalcDraft = structuredClone(calcDraft);
  conflictedCalcDraft.shifts[0]!.rooms.training_room!.operators = ["乙", "甲"];
  assert.throws(
    () => downloadManualMaa(conflictedCalcDraft, manualScheduleToMaa(conflictedCalcDraft, fullLayout, false), true, false, fullLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
});

test("R22 #4: missing training_room entry in shift.rooms blocks even with explicit layout, distinct from an explicitly cleared entry", () => {
  const trainingLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "training_room", kind: "training_room", level: 3 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          training: [{ operatorsA: ["乙"], operatorsB: ["银灰"] }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: trainingLayout,
      maa: normalizeMaaScheduleForManualImport(source, indexes),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    trainingLayout,
    [],
    true,
  );
  const staleCurrent = manualScheduleToMaa(draft, trainingLayout, false);
  draft.maaImport = rememberMaaImport(source, staleCurrent, indexes);
  draft = assignManualOperator({
    draft,
    layout: trainingLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  draft = toggleDormOperatorLock(draft, trainingLayout, 0, "乙");

  // Negative: partial draft omitting training_room must block EVEN when explicit trainingLayout is passed.
  const partialNoTrainingDraft = structuredClone(draft);
  delete partialNoTrainingDraft.shifts[0]!.rooms.training_room;
  assert.throws(
    () => downloadManualMaa(partialNoTrainingDraft, structuredClone(staleCurrent), true, false, trainingLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "training",
  );

  // Positive control: explicitly cleared training_room entry ({ operators: [null, null] }) with explicit layout succeeds and drops training.
  const clearedDraft = clearManualRoom(draft, trainingLayout, 0, "training_room");
  assert.ok(clearedDraft.shifts[0]!.rooms.training_room);
  const clearedExport = downloadManualMaa(clearedDraft, structuredClone(staleCurrent), true, false, trainingLayout);
  assert.equal("training" in (clearedExport.plans[0]?.rooms ?? {}), false);
});

test("R22 #5: no-layout resolution rejects corrupted or out-of-range maaSource.roomIndex in O(1) and skips resolution when shift has no dorm locks", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["乙"], autofill: false },
            { operators: ["丙"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(source, indexes),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  const current = manualScheduleToMaa(draft, twoDormLayout, false);
  draft.maaImport = rememberMaaImport(source, current, indexes);

  // Simulate legacy persisted draft carrying huge corrupted roomIndex (via loadManualScheduleDraft).
  const corruptedPersisted = structuredClone(draft);
  corruptedPersisted.shifts[0]!.rooms.dorm_1!.maaSource = {
    primary: ["乙"],
    operators: ["乙"],
    kind: "dormitory",
    roomIndex: 1_000_000_000,
  };
  const loadedUnlocked = loadManualScheduleDraft({
    getItem: () => JSON.stringify(corruptedPersisted),
    setItem() {},
  });
  assert.ok(loadedUnlocked);

  // Positive control: without dorm locks, no-layout export skips dorm-lock resolution and completes immediately.
  const unlockedExport = downloadManualMaa(loadedUnlocked, structuredClone(current));
  assert.deepEqual(unlockedExport.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);

  // Negative 1: with dorm lock on shift 0, huge roomIndex must immediately throw MAA_UNMATCHED_DORM_LOCK instead of iterating 1e9 times.
  const lockedHuge = { ...structuredClone(loadedUnlocked), dormLocks: ["0:乙"] };
  assert.throws(
    () => downloadManualMaa(lockedHuge, structuredClone(current)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Negative 2: out-of-range roomIndex (2 >= provable maxDormCount 2) must also throw MAA_UNMATCHED_DORM_LOCK.
  const lockedOutOfRange = structuredClone(lockedHuge);
  lockedOutOfRange.shifts[0]!.rooms.dorm_1!.maaSource!.roomIndex = 2;
  assert.throws(
    () => downloadManualMaa(lockedOutOfRange, structuredClone(current)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
});

test("R23 #1: activating a stale skip: true unlocked room syncs operators, autofill, autofill_slots, and sort from the located draft in the same step", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const omittedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: {} },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(omittedSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(omittedSource, structuredClone(omittedSource), idx);
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "甲",
  }).draft;
  draft = assignManualOperator({
    draft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");
  draft.shifts[0]!.rooms.dorm_1!.autofill = true;
  draft.shifts[0]!.rooms.dorm_1!.autofillSlots = [1];

  // Stale projection has { operators: ["丁"], skip: true, sort: false, autofill: false, autofill_slots: [4] } on unlocked dorm_1.
  const staleCurrent = structuredClone(omittedSource);
  staleCurrent.plans[0]!.rooms.dormitory = [
    { operators: ["丁"], skip: true, sort: false, autofill: false, autofill_slots: [4] },
    { operators: ["乙"], sort: true, skip: false, autofill: true },
  ];

  const exported = downloadManualMaa(draft, staleCurrent, true, false, twoDormLayout);
  const dorm0 = exported.plans[0]?.rooms.dormitory?.[0];
  assert.deepEqual(dorm0?.operators, ["甲"]);
  assert.equal(dorm0?.skip, false);
  assert.equal(dorm0?.sort, true);
  assert.equal(dorm0?.autofill, true);
  assert.deepEqual(dorm0?.autofill_slots, [1]);

  // Positive control: explicitly skipped unlocked room with maaSource.skip: true stays skipped and retains ["丁"].
  const explicitSkipDraft = structuredClone(draft);
  explicitSkipDraft.shifts[0]!.rooms.dorm_1!.maaSource = {
    primary: ["丁"],
    operators: ["丁"],
    skip: true,
    kind: "dormitory",
    roomIndex: 0,
  };
  const explicitExport = downloadManualMaa(explicitSkipDraft, structuredClone(staleCurrent), true, false, twoDormLayout);
  assert.equal(explicitExport.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.deepEqual(explicitExport.plans[0]?.rooms.dormitory?.[0]?.operators, ["丁"]);
});

test("R23 #2: slot-reassigned dorm or facility never resurrects removed operators via stale group references on download", () => {
  const fiveBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G", operators: ["乙", "甲"] },
          { name: "TG", operators: ["丙", "丁"] },
        ],
        rooms: {
          dormitory: [{ operators: ["G"], use_operator_groups: true, autofill: true }],
          trading: [{ operators: ["TG"], use_operator_groups: true, autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  const initialBaseline = manualScheduleToMaa(draft, fiveBedLayout, false);
  assert.equal(initialBaseline.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.equal(initialBaseline.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  draft.maaImport = rememberMaaImport(source, initialBaseline, idx);

  // Positive control: untouched slots retain group references when there is no lock conflict.
  const untouchedExport = downloadManualMaa(draft, structuredClone(initialBaseline), true, false, fiveBedLayout);
  assert.equal(untouchedExport.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.deepEqual(untouchedExport.plans[0]?.rooms.dormitory?.[0]?.operators, ["G"]);
  assert.equal(untouchedExport.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);

  // Remove 甲 from dorm_1 (preserving maaSource) and 丁 from trade_1, then lock 乙.
  draft = assignManualOperator({
    draft,
    layout: fiveBedLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 1,
    operator: null,
  }).draft;
  draft = assignManualOperator({
    draft,
    layout: fiveBedLayout,
    shiftIndex: 0,
    roomId: "trade_1",
    slotIndex: 1,
    operator: null,
  }).draft;
  draft.shifts[0]!.rooms.dorm_1!.autofill = true;
  draft.shifts[0]!.rooms.dorm_1!.autofillSlots = [1];
  draft = toggleDormOperatorLock(draft, fiveBedLayout, 0, "乙");

  // Downloading against stale projection still carrying use_operator_groups: true must downgrade both rooms.
  const withLayoutExport = downloadManualMaa(draft, structuredClone(initialBaseline), true, false, fiveBedLayout);
  const dorm0 = withLayoutExport.plans[0]?.rooms.dormitory?.[0];
  const trade0 = withLayoutExport.plans[0]?.rooms.trading?.[0];
  assert.equal("use_operator_groups" in (dorm0 ?? {}), false);
  assert.deepEqual(dorm0?.operators, ["乙"]);
  assert.equal(dorm0?.autofill, true);
  assert.deepEqual(dorm0?.autofill_slots, [1]);
  assert.equal("use_operator_groups" in (trade0 ?? {}), false);
  assert.deepEqual(trade0?.operators, ["丙"]);
  assert.equal(trade0?.autofill, false);

  // Detached WeakMap + no-layout export must also downgrade trade_1 via unique group signature and block unknown dorm capacity.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(initialBaseline)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  const explicitOffDraft = setManualDormAutofill(draft, fiveBedLayout, 0, "dorm_1", false);
  const noLayoutExport = downloadManualMaa(explicitOffDraft, structuredClone(initialBaseline));
  assert.equal("use_operator_groups" in (noLayoutExport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(noLayoutExport.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(noLayoutExport.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
  assert.equal("use_operator_groups" in (noLayoutExport.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(noLayoutExport.plans[0]?.rooms.trading?.[0]?.operators, ["丙"]);
});

test("R23 #3: autofill and autofill_slots come from the same confirmed draft before full-bed and unknown-capacity checks", () => {
  const fiveBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const oneBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 1, dorm_beds: 1 },
    ],
  };
  const fiveOps = ["乙", "甲", "丙", "丁", "戊"];
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: fiveOps, autofill: false }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  const staleFalseCurrent = manualScheduleToMaa(draft, fiveBedLayout, false);
  staleFalseCurrent.plans[0]!.rooms.dormitory = [{ operators: fiveOps, sort: true, skip: false, autofill: false }];
  draft.maaImport = rememberMaaImport(source, staleFalseCurrent, idx);

  for (let slot = 1; slot < 5; slot += 1) {
    draft = assignManualOperator({
      draft,
      layout: fiveBedLayout,
      shiftIndex: 0,
      roomId: "dorm_1",
      slotIndex: slot,
      operator: null,
    }).draft;
  }
  draft = setManualDormAutofill(draft, fiveBedLayout, 0, "dorm_1", true);
  draft.shifts[0]!.rooms.dorm_1!.autofillSlots = [2];
  draft = toggleDormOperatorLock(draft, fiveBedLayout, 0, "乙");

  // Negative: unknown capacity without layout blocks even when stale projection carries autofill: false.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleFalseCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Positive 1: explicit 5-bed layout exports draft ["乙"] + autofill: true + autofill_slots: [2].
  const exportedFive = downloadManualMaa(draft, structuredClone(staleFalseCurrent), true, false, fiveBedLayout);
  assert.deepEqual(exportedFive.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(exportedFive.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.deepEqual(exportedFive.plans[0]?.rooms.dormitory?.[0]?.autofill_slots, [2]);

  // Positive 2: explicit 1-bed layout enforces full-bed autofill: false and strips autofill_slots.
  const exportedOne = downloadManualMaa(draft, structuredClone(staleFalseCurrent), true, false, oneBedLayout);
  assert.deepEqual(exportedOne.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(exportedOne.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
  assert.equal("autofill_slots" in (exportedOne.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  // Positive 3: only when draft itself sets autofill: false does no-layout export allow autofill: false even against stale autofill: true.
  const staleTrueCurrent = structuredClone(staleFalseCurrent);
  staleTrueCurrent.plans[0]!.rooms.dormitory![0]!.autofill = true;
  const draftOff = setManualDormAutofill(draft, fiveBedLayout, 0, "dorm_1", false);
  const exportedOff = downloadManualMaa(draftOff, staleTrueCurrent);
  assert.deepEqual(exportedOff.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(exportedOff.plans[0]?.rooms.dormitory?.[0]?.autofill, false);
  assert.equal("autofill_slots" in (exportedOff.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
});

test("R23 #4: missing regular room entry in shift.rooms blocks export on dorm lock conflict even with explicit layout, distinct from explicitly cleared entry", () => {
  const tradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["乙", "丙"], autofill: false }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  const staleCurrent = manualScheduleToMaa(draft, tradeLayout, false);
  draft.maaImport = rememberMaaImport(source, staleCurrent, idx);
  draft = assignManualOperator({
    draft,
    layout: tradeLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  draft = toggleDormOperatorLock(draft, tradeLayout, 0, "乙");

  // Negative: partial draft missing trade_1 entry must throw MAA_UNMATCHED_DORM_LOCK instead of dropping unrelated 丙.
  const partialMissingTrade = structuredClone(draft);
  delete partialMissingTrade.shifts[0]!.rooms.trade_1;
  assert.throws(
    () => downloadManualMaa(partialMissingTrade, structuredClone(staleCurrent), true, false, tradeLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "trading",
  );
  // Real page flow: passing manualScheduleToMaa(partialDraft, layout, false) (which projects missing trade_1 as [])
  // must NOT overwrite original ["乙", "丙"] before lock validation.
  assert.throws(
    () => downloadManualMaa(partialMissingTrade, manualScheduleToMaa(partialMissingTrade, tradeLayout, false), true, false, tradeLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "trading",
  );
  const unlockedConcretePartial = structuredClone(partialMissingTrade);
  delete unlockedConcretePartial.dormLocks;
  const unlockedConcreteExport = downloadManualMaa(
    unlockedConcretePartial,
    manualScheduleToMaa(unlockedConcretePartial, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.deepEqual(unlockedConcreteExport.plans[0]?.rooms.trading?.[0]?.operators, ["乙", "丙"]);

  // Positive control: explicitly cleared trade_1 ({ operators: [null, null, null] }) succeeds and exports [].
  const clearedTradeDraft = clearManualRoom(draft, tradeLayout, 0, "trade_1");
  assert.ok(clearedTradeDraft.shifts[0]!.rooms.trade_1);
  const clearedExport = downloadManualMaa(clearedTradeDraft, structuredClone(staleCurrent), true, false, tradeLayout);
  assert.deepEqual(clearedExport.plans[0]?.rooms.trading?.[0]?.operators, []);
  const clearedDirectExport = downloadManualMaa(
    clearedTradeDraft,
    manualScheduleToMaa(clearedTradeDraft, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.deepEqual(clearedDirectExport.plans[0]?.rooms.trading?.[0]?.operators, []);

  // R24 #1: use_operator_groups: true regular room missing from partial draft must also block (both maaImport and non-maaImport paths)
  // instead of silently clearing to [] and bypassing dorm-lock checks; explicit clearManualRoom exports [].
  const groupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "TG", operators: ["乙", "丙"] },
          { name: "UG", operators: ["丙", "丁"] },
        ],
        rooms: {
          trading: [{ operators: ["TG"], use_operator_groups: true, autofill: false }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const groupIdx: number[] = [];
  let groupDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(groupSource, groupIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  groupDraft = assignManualOperator({
    draft: groupDraft,
    layout: tradeLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  const staleGroupCurrent = structuredClone(groupSource);
  staleGroupCurrent.plans[0]!.rooms.dormitory = [{ operators: ["乙"], autofill: false, skip: false, sort: true }];
  groupDraft.maaImport = rememberMaaImport(groupSource, staleGroupCurrent, groupIdx);
  groupDraft = toggleDormOperatorLock(groupDraft, tradeLayout, 0, "乙");

  // maaImport path — negative: missing trade_1 with explicit layout throws MAA_GROUP_DORM_LOCK_CONFLICT (never []!),
  // both with staleGroupCurrent and with live ManualSchedulePage.tsx:616 projection manualScheduleToMaa(partialDraft, layout, false).
  const partialMissingGroupTrade = structuredClone(groupDraft);
  delete partialMissingGroupTrade.shifts[0]!.rooms.trade_1;
  assert.throws(
    () => downloadManualMaa(partialMissingGroupTrade, structuredClone(staleGroupCurrent), true, false, tradeLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "trading",
  );
  const partialGroupCurrentFromPage = manualScheduleToMaa(partialMissingGroupTrade, tradeLayout, false);
  assert.throws(
    () => downloadManualMaa(partialMissingGroupTrade, partialGroupCurrentFromPage, true, false, tradeLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "trading",
  );
  assert.throws(
    () => downloadManualMaa(partialMissingGroupTrade, structuredClone(partialGroupCurrentFromPage)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "trading",
  );
  // R26 #1: saving a partial draft missing trade_1 and running the exact ManualSchedulePage recovery/reconcile/re-persist
  // round-trip must NOT materialize trade_1 as an explicit clear; it must still throw MAA_GROUP_DORM_LOCK_CONFLICT.
  const pageStore = new Map<string, string>();
  const pageStorage = {
    getItem: (key: string) => pageStore.get(key) ?? null,
    setItem: (key: string, value: string) => { pageStore.set(key, value); },
  };
  persistManualScheduleDraft(pageStorage, partialMissingGroupTrade);
  const loadedPartial = loadManualScheduleDraft(pageStorage);
  assert.ok(loadedPartial);
  const reconciledPartial = reconcileManualScheduleDraft(loadedPartial, tradeLayout, [], true);
  persistManualScheduleDraft(pageStorage, reconciledPartial);
  const reloadedPartial = loadManualScheduleDraft(pageStorage);
  assert.ok(reloadedPartial);
  const resizedReconciledPartial = reconcileManualScheduleDraft(
    resizeManualScheduleDraft(reloadedPartial, reloadedPartial.shifts.map((s) => s.durationHours), reloadedPartial.startTime),
    tradeLayout,
    [],
    true,
  );
  assert.equal(resizedReconciledPartial.shifts[0]!.rooms.trade_1, undefined);
  assert.throws(
    () => downloadManualMaa(
      resizedReconciledPartial,
      manualScheduleToMaa(resizedReconciledPartial, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "trading",
  );
  // Positive control: explicitly cleared trade_1 survives the same persistence/reconcile round-trip and exports [].
  const clearedGroupTradeDraft = clearManualRoom(groupDraft, tradeLayout, 0, "trade_1");
  persistManualScheduleDraft(pageStorage, clearedGroupTradeDraft);
  const restoredCleared = reconcileManualScheduleDraft(loadManualScheduleDraft(pageStorage)!, tradeLayout, [], true);
  persistManualScheduleDraft(pageStorage, restoredCleared);
  const reloadedCleared = reconcileManualScheduleDraft(loadManualScheduleDraft(pageStorage)!, tradeLayout, [], true);
  const clearedRoundTripExport = downloadManualMaa(
    reloadedCleared,
    manualScheduleToMaa(reloadedCleared, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.equal("use_operator_groups" in (clearedRoundTripExport.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(clearedRoundTripExport.plans[0]?.rooms.trading?.[0]?.operators, []);

  // maaImport path — positive: explicit clearManualRoom drops use_operator_groups and exports [].
  const clearedGroupExport = downloadManualMaa(clearedGroupTradeDraft, structuredClone(staleGroupCurrent), true, false, tradeLayout);
  assert.equal("use_operator_groups" in (clearedGroupExport.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(clearedGroupExport.plans[0]?.rooms.trading?.[0]?.operators, []);
  const clearedGroupDirectExport = downloadManualMaa(
    clearedGroupTradeDraft,
    manualScheduleToMaa(clearedGroupTradeDraft, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.equal("use_operator_groups" in (clearedGroupDirectExport.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(clearedGroupDirectExport.plans[0]?.rooms.trading?.[0]?.operators, []);

  // Unlocked group missing from partial draft must also preserve group instead of silently wiping to [].
  const unlockedGroupDraft = structuredClone(partialMissingGroupTrade);
  delete unlockedGroupDraft.dormLocks;
  const unlockedGroupCurrent = structuredClone(staleGroupCurrent);
  unlockedGroupCurrent.plans[0]!.rooms.trading = [{ operators: ["UG"], use_operator_groups: true, autofill: false }];
  const unlockedGroupExport = downloadManualMaa(unlockedGroupDraft, unlockedGroupCurrent, true, false, tradeLayout);
  assert.equal(unlockedGroupExport.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  assert.deepEqual(unlockedGroupExport.plans[0]?.rooms.trading?.[0]?.operators, ["UG"]);
  const unlockedGroupPageExport = downloadManualMaa(
    unlockedGroupDraft,
    manualScheduleToMaa(unlockedGroupDraft, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.equal(unlockedGroupPageExport.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  assert.deepEqual(unlockedGroupPageExport.plans[0]?.rooms.trading?.[0]?.operators, ["TG"]);
  persistManualScheduleDraft(pageStorage, unlockedGroupDraft);
  const restoredUnlockedPartial = reconcileManualScheduleDraft(loadManualScheduleDraft(pageStorage)!, tradeLayout, [], true);
  const unlockedRoundTripExport = downloadManualMaa(
    restoredUnlockedPartial,
    manualScheduleToMaa(restoredUnlockedPartial, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.equal(unlockedRoundTripExport.plans[0]?.rooms.trading?.[0]?.use_operator_groups, true);
  assert.deepEqual(unlockedRoundTripExport.plans[0]?.rooms.trading?.[0]?.operators, ["TG"]);

  // Partial imported draft missing dorm_1 through persistence/reconcile round-trip also preserves original dorm group instead of clearing.
  const dormGroupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "DG", operators: ["乙", "丙"] }],
        rooms: {
          dormitory: [{ operators: ["DG"], use_operator_groups: true, autofill: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const dgIdx: number[] = [];
  const dgDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(dormGroupSource, dgIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  dgDraft.maaImport = rememberMaaImport(dormGroupSource, manualScheduleToMaa(dgDraft, tradeLayout, false), dgIdx);
  const partialMissingDorm = structuredClone(dgDraft);
  delete partialMissingDorm.shifts[0]!.rooms.dorm_1;
  persistManualScheduleDraft(pageStorage, partialMissingDorm);
  const restoredPartialDorm = reconcileManualScheduleDraft(loadManualScheduleDraft(pageStorage)!, tradeLayout, [], true);
  assert.equal(restoredPartialDorm.shifts[0]!.rooms.dorm_1, undefined);
  const restoredPartialDormExport = downloadManualMaa(
    restoredPartialDorm,
    manualScheduleToMaa(restoredPartialDorm, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.equal(restoredPartialDormExport.plans[0]?.rooms.dormitory?.[0]?.use_operator_groups, true);
  assert.deepEqual(restoredPartialDormExport.plans[0]?.rooms.dormitory?.[0]?.operators, ["DG"]);

  // R27 #1: when partial draft is missing dorm_1 AND has explicit dormLocks: ["0:乙"],
  // page persistence/reconcile/re-persist round-trip must preserve dormLocks: ["0:乙"]
  // (instead of pruning unknown ownership to unlocked) and block export; explicit clearManualRoom prunes lock and exports [].
  const lockedPartialMissingDorm = {
    ...structuredClone(partialMissingDorm),
    dormLocks: ["0:乙"],
  };
  persistManualScheduleDraft(pageStorage, lockedPartialMissingDorm);
  const loadedLockedDorm = loadManualScheduleDraft(pageStorage);
  assert.deepEqual(loadedLockedDorm?.dormLocks, ["0:乙"]);
  const reconciledLockedDorm = reconcileManualScheduleDraft(loadedLockedDorm!, tradeLayout, [], true);
  assert.deepEqual(reconciledLockedDorm.dormLocks, ["0:乙"]);
  persistManualScheduleDraft(pageStorage, reconciledLockedDorm);
  const reloadedLockedDorm = loadManualScheduleDraft(pageStorage);
  assert.deepEqual(reloadedLockedDorm?.dormLocks, ["0:乙"]);
  const resizedLockedDorm = reconcileManualScheduleDraft(
    resizeManualScheduleDraft(reloadedLockedDorm!, reloadedLockedDorm!.shifts.map((s) => s.durationHours), reloadedLockedDorm!.startTime),
    tradeLayout,
    [],
    true,
  );
  assert.deepEqual(resizedLockedDorm.dormLocks, ["0:乙"]);
  assert.equal(resizedLockedDorm.shifts[0]!.rooms.dorm_1, undefined);
  assert.throws(
    () => downloadManualMaa(
      resizedLockedDorm,
      manualScheduleToMaa(resizedLockedDorm, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "dormitory",
  );
  // Concrete (non-group) missing dorm with dormLocks: ["0:乙"] also preserves lock across round-trip and throws MAA_UNMATCHED_DORM_LOCK.
  const nonImportLockedMissingDorm = structuredClone(lockedPartialMissingDorm);
  delete nonImportLockedMissingDorm.maaImport;
  persistManualScheduleDraft(pageStorage, nonImportLockedMissingDorm);
  const reconciledNonImportMissingDorm = reconcileManualScheduleDraft(loadManualScheduleDraft(pageStorage)!, tradeLayout, [], false);
  persistManualScheduleDraft(pageStorage, reconciledNonImportMissingDorm);
  const reloadedNonImportMissingDorm = loadManualScheduleDraft(pageStorage);
  assert.deepEqual(reloadedNonImportMissingDorm?.dormLocks, ["0:乙"]);
  assert.throws(
    () => downloadManualMaa(
      reloadedNonImportMissingDorm!,
      manualScheduleToMaa(reloadedNonImportMissingDorm!, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  // Positive control: explicit clearManualRoom removes 乙 from dorm_1, prunes dormLocks, and exports [].
  const lockedDgDraft = toggleDormOperatorLock(dgDraft, tradeLayout, 0, "乙");
  assert.deepEqual(lockedDgDraft.dormLocks, ["0:乙"]);
  const clearedLockedDormDraft = clearManualRoom(lockedDgDraft, tradeLayout, 0, "dorm_1");
  assert.equal(clearedLockedDormDraft.dormLocks, undefined);
  persistManualScheduleDraft(pageStorage, clearedLockedDormDraft);
  const reloadedClearedDorm = reconcileManualScheduleDraft(loadManualScheduleDraft(pageStorage)!, tradeLayout, [], true);
  assert.equal(reloadedClearedDorm.dormLocks, undefined);
  const clearedDormExport = downloadManualMaa(
    reloadedClearedDorm,
    manualScheduleToMaa(reloadedClearedDorm, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.equal("use_operator_groups" in (clearedDormExport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  assert.deepEqual(clearedDormExport.plans[0]?.rooms.dormitory?.[0]?.operators, []);

  // non-maaImport path — negative: missing trade_1 with explicit layout throws MAA_GROUP_DORM_LOCK_CONFLICT; clearManualRoom exports [].
  const nonImportGroupDraft = structuredClone(partialMissingGroupTrade);
  delete nonImportGroupDraft.maaImport;
  assert.throws(
    () => downloadManualMaa(nonImportGroupDraft, structuredClone(staleGroupCurrent), true, false, tradeLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "trading",
  );
  const nonImportClearedDraft = structuredClone(clearedGroupTradeDraft);
  delete nonImportClearedDraft.maaImport;
  const nonImportClearedExport = downloadManualMaa(nonImportClearedDraft, structuredClone(staleGroupCurrent), true, false, tradeLayout);
  assert.equal("use_operator_groups" in (nonImportClearedExport.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.deepEqual(nonImportClearedExport.plans[0]?.rooms.trading?.[0]?.operators, []);
});

test("R23 #5: fresh backend results for non-first export_cycle propagate exportCycle and match cycle-scoped dorm locks", async () => {
  const fullLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "training_room", kind: "training_room", level: 3 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), fullLayout, box);
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "乙" }).draft;
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "己" }).draft;
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "training_room", slotIndex: 0, operator: "丁" }).draft;
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "training_room", slotIndex: 1, operator: "甲" }).draft;
  // Lock 乙 ONLY in cycle 0, shift 0 ("0:0:乙").
  draft = toggleDormOperatorLock(draft, fullLayout, 0, "乙", 0, 2);
  assert.deepEqual(draft.dormLocks, ["0:0:乙"]);

  let capturedExportCycle: number | null | undefined;
  const cycle1Result = await assembleNativeManualPlanResult({
    draft,
    layout: fullLayout,
    operbox: box,
    cycles: 2,
    exportCycle: 1,
    evaluationKey: "k-r23-5-cycle1",
    evaluator: async (payload) => {
      capturedExportCycle = payload.export_cycle;
      return {
        mode: "schedule",
        daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
        drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
        effective_dorm_locks: payload.dorm_locks ?? [],
        elapsed_ms: 1,
        maa_lossy_notes: [],
        maa_plan: {
          title: "第二周期",
          plans: [
            {
              name: "班次 1",
              duration: 720,
              Fiammetta: { enable: false, order: "pre", target: "" },
              rooms: {
                trading: [{ operators: ["己"], candidates: ["乙", "丙"], autofill: false, skip: false, sort: true }],
                training: [{ operatorsA: ["甲", "乙"], operatorsB: ["丁", "乙"] }],
                dormitory: [{ operators: [], autofill: true, skip: false, sort: true }],
              },
            },
            { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
          ],
        },
        rooms_by_shift: [[], []],
        shifts: [
          { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
          { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        ],
        warnings: [],
      };
    },
  });
  assert.equal(capturedExportCycle, 1);
  assert.equal(cycle1Result.exportCycle, 1);

  // Cycle 1 must NOT apply cycle-0 lock "0:0:乙": legal cycle-1 candidate 乙 in training and trading is preserved.
  const exportedCycle1 = resolveManualMaaExport({
    result: cycle1Result,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: manualScheduleToMaa(draft, fullLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
  });
  assert.deepEqual(exportedCycle1.plans[0]?.rooms.training?.[0]?.operatorsA, ["甲", "乙"]);
  assert.deepEqual(exportedCycle1.plans[0]?.rooms.training?.[0]?.operatorsB, ["丁", "乙"]);
  assert.deepEqual(exportedCycle1.plans[0]?.rooms.trading?.[0]?.candidates, ["乙", "丙"]);

  // Negative / control 1: evaluating cycle 0 (or adding cycle-1 lock "1:0:乙") strips 乙 from training and trading candidates.
  const cycle0Result = await evaluateManualScheduleFromBackend({
    draft,
    layout: fullLayout,
    operbox: box,
    mode: "schedule",
    cycles: 2,
    exportCycle: 0,
    evaluationKey: "k-r23-5-cycle0",
    evaluator: async () => ({
      mode: "schedule",
      daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
      drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      effective_dorm_locks: ["0:0:乙"],
      elapsed_ms: 1,
      maa_lossy_notes: [],
      maa_plan: structuredClone(cycle1Result.maa) as unknown as ManualEvaluateResponse["maa_plan"],
      rooms_by_shift: [[], []],
      shifts: [
        { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      ],
      warnings: [],
    }),
  });
  const exportedCycle0 = resolveManualMaaExport({
    result: cycle0Result,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: manualScheduleToMaa(draft, fullLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
  });
  assert.deepEqual(exportedCycle0.plans[0]?.rooms.training?.[0]?.operatorsA, ["甲"]);
  assert.deepEqual(exportedCycle0.plans[0]?.rooms.training?.[0]?.operatorsB, ["丁"]);
  assert.deepEqual(exportedCycle0.plans[0]?.rooms.trading?.[0]?.candidates, ["丙"]);

  // Negative / control 2: explicit cycle-1 lock "1:0:乙" strips 乙 even when export_cycle is 1.
  const bothCycleDraft = { ...structuredClone(draft), dormLocks: ["0:0:乙", "1:0:乙"] };
  const exportedCycle1Locked = resolveManualMaaExport({
    result: cycle1Result,
    resultOutdated: false,
    maaDraft: bothCycleDraft,
    currentMaa: manualScheduleToMaa(bothCycleDraft, fullLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
  });
  assert.deepEqual(exportedCycle1Locked.plans[0]?.rooms.training?.[0]?.operatorsA, ["甲"]);
  assert.deepEqual(exportedCycle1Locked.plans[0]?.rooms.training?.[0]?.operatorsB, ["丁"]);
  assert.deepEqual(exportedCycle1Locked.plans[0]?.rooms.trading?.[0]?.candidates, ["丙"]);
});

test("R24 #2: cleared imported candidates never override draft autofill or bypass unknown capacity, while fresh backend-only candidates are preserved", () => {
  const fiveBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["乙"], candidates: ["丙"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  const staleCurrent = manualScheduleToMaa(draft, fiveBedLayout, false);
  draft.maaImport = rememberMaaImport(source, staleCurrent, idx);

  // Clear dorm_1 (deletes maaSource & candidates), re-assign locked 乙, and enable autofill: true.
  draft = clearManualRoom(draft, fiveBedLayout, 0, "dorm_1");
  draft = assignManualOperator({
    draft,
    layout: fiveBedLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = setManualDormAutofill(draft, fiveBedLayout, 0, "dorm_1", true);
  draft = toggleDormOperatorLock(draft, fiveBedLayout, 0, "乙");

  // Negative (maaImport): unknown capacity without layout MUST block instead of letting stale 丙 satisfy autofill check.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Positive (maaImport): 5-bed layout exports autofill: true and drops deleted candidate 丙.
  const fiveExport = downloadManualMaa(draft, structuredClone(staleCurrent), true, false, fiveBedLayout);
  assert.deepEqual(fiveExport.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(fiveExport.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.equal("candidates" in (fiveExport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  // Same guarantee on non-maaImport path when staleCurrent still carries cleared candidates.
  const nonImportDraft = structuredClone(draft);
  delete nonImportDraft.maaImport;
  assert.throws(
    () => downloadManualMaa(nonImportDraft, structuredClone(staleCurrent)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  const nonImportFive = downloadManualMaa(nonImportDraft, structuredClone(staleCurrent), true, false, fiveBedLayout);
  assert.deepEqual(nonImportFive.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.equal(nonImportFive.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.equal("candidates" in (nonImportFive.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  // R25 #2: uncloned real mapContractMaaToMaaJson / backend response object must NOT bypass unknown capacity or
  // override autofill: true when passed directly to downloadManualMaa or resolveManualMaaExport(..., resultOutdated: true).
  const staleBackendResponse: ManualEvaluateResponse = {
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: ["0:0:乙"],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "旧后端映射对象",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            dormitory: [{ operators: ["乙"], candidates: ["丙"], autofill: false, skip: false, sort: true }],
          },
        },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  };
  const unclonedMappedBackend = mapContractMaaToMaaJson(staleBackendResponse.maa_plan);
  assert.throws(
    () => downloadManualMaa(draft, unclonedMappedBackend),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  assert.throws(
    () => downloadManualMaa(nonImportDraft, unclonedMappedBackend),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  const directFiveImport = downloadManualMaa(draft, unclonedMappedBackend, true, false, fiveBedLayout);
  assert.equal(directFiveImport.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.equal("candidates" in (directFiveImport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
  const directFiveNonImport = downloadManualMaa(nonImportDraft, unclonedMappedBackend, true, false, fiveBedLayout);
  assert.equal(directFiveNonImport.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.equal("candidates" in (directFiveNonImport.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  const staleBackendResult = mapManualEvaluateResponseToResult({
    layout: fiveBedLayout,
    evaluationKey: "k-r25-2-stale",
    response: staleBackendResponse,
  });
  assert.throws(
    () => resolveManualMaaExport({
      result: staleBackendResult,
      resultOutdated: true,
      maaDraft: draft,
      currentMaa: staleBackendResult.maa,
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
    }),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
  const outdatedResolvedFive = resolveManualMaaExport({
    result: staleBackendResult,
    resultOutdated: true,
    maaDraft: draft,
    currentMaa: staleBackendResult.maa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fiveBedLayout,
  });
  assert.equal(outdatedResolvedFive.plans[0]?.rooms.dormitory?.[0]?.autofill, true);
  assert.equal("candidates" in (outdatedResolvedFive.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

  // Fresh backend-only candidates returned by resolveManualMaaExport (resultOutdated: false) are kept (filtered for dorm locks).
  const freshLayout: BaseBlueprint = {
    ...structuredClone(fiveBedLayout),
    rooms: [
      ...structuredClone(fiveBedLayout.rooms),
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
    ],
  };
  let freshDraft = reconcileManualScheduleDraft(draft, freshLayout, [], true);
  freshDraft = assignManualOperator({
    draft: freshDraft,
    layout: freshLayout,
    shiftIndex: 0,
    roomId: "trade_1",
    slotIndex: 0,
    operator: "丁",
  }).draft;
  const freshResult = mapManualEvaluateResponseToResult({
    layout: freshLayout,
    evaluationKey: "k-r24-2-fresh",
    response: {
      mode: "schedule",
      daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
      drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      effective_dorm_locks: ["0:0:乙"],
      elapsed_ms: 1,
      maa_lossy_notes: [],
      maa_plan: {
        title: "新鲜后端候选",
        plans: [
          {
            name: "班次 1",
            duration: 720,
            Fiammetta: { enable: false, order: "pre", target: "" },
            rooms: {
              trading: [{ operators: ["丁"], candidates: ["乙", "己"], autofill: false, skip: false, sort: true }],
              dormitory: [{ operators: ["乙"], candidates: ["乙", "己"], autofill: false, skip: false, sort: true }],
            },
          },
          { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
        ],
      },
      rooms_by_shift: [[], []],
      shifts: [
        { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      ],
      warnings: [],
    },
  });
  const freshResolved = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: freshDraft,
    currentMaa: manualScheduleToMaa(freshDraft, freshLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: freshLayout,
  });
  assert.deepEqual(freshResolved.plans[0]?.rooms.trading?.[0]?.candidates, ["己"]);
  assert.deepEqual(freshResolved.plans[0]?.rooms.dormitory?.[0]?.candidates, ["乙", "己"]);
  assert.equal(freshResolved.plans[0]?.rooms.dormitory?.[0]?.autofill, false);

  // R26 #5: when non-empty maaSource.candidates (e.g. ["乙", "丙"]) differs from stale backend projection's ["己"],
  // non-fresh paths (downloadManualMaa / resolveManualMaaExport with resultOutdated: true) MUST restore confirmed source
  // candidates in order and filter by cycle dorm locks -> ["丙"], while fresh path (resultOutdated: false) keeps ["己"].
  const tradeCandidatesSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["丁"], candidates: ["乙", "丙"], autofill: false }],
          dormitory: [{ operators: ["乙"], autofill: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const tcIdx: number[] = [];
  let tradeCandDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: freshLayout,
      maa: normalizeMaaScheduleForManualImport(tradeCandidatesSource, tcIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    freshLayout,
    [],
    true,
  );
  tradeCandDraft.maaImport = rememberMaaImport(
    tradeCandidatesSource,
    manualScheduleToMaa(tradeCandDraft, freshLayout, false),
    tcIdx,
  );
  tradeCandDraft = toggleDormOperatorLock(tradeCandDraft, freshLayout, 0, "乙");
  const staleDifferentCandResult = mapManualEvaluateResponseToResult({
    layout: freshLayout,
    evaluationKey: "k-r26-5-stale",
    response: {
      mode: "schedule",
      daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
      drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      effective_dorm_locks: ["0:0:乙"],
      elapsed_ms: 1,
      maa_lossy_notes: [],
      maa_plan: {
        title: "不同候选旧对象",
        plans: [
          {
            name: "班次 1",
            duration: 720,
            Fiammetta: { enable: false, order: "pre", target: "" },
            rooms: {
              trading: [{ operators: ["丁"], candidates: ["己"], autofill: false, skip: false, sort: true }],
              dormitory: [{ operators: ["乙"], autofill: true, skip: false, sort: true }],
            },
          },
          { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
        ],
      },
      rooms_by_shift: [[], []],
      shifts: [
        { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      ],
      warnings: [],
    },
  });
  const staleDirectDownload = downloadManualMaa(tradeCandDraft, staleDifferentCandResult.maa, true, false, freshLayout);
  assert.deepEqual(staleDirectDownload.plans[0]?.rooms.trading?.[0]?.candidates, ["丙"]);
  const staleOutdatedResolved = resolveManualMaaExport({
    result: staleDifferentCandResult,
    resultOutdated: true,
    maaDraft: tradeCandDraft,
    currentMaa: staleDifferentCandResult.maa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: freshLayout,
  });
  assert.deepEqual(staleOutdatedResolved.plans[0]?.rooms.trading?.[0]?.candidates, ["丙"]);
  const unlockedTradeCandDraft = structuredClone(tradeCandDraft);
  delete unlockedTradeCandDraft.dormLocks;
  const unlockedRestoredOrder = downloadManualMaa(unlockedTradeCandDraft, staleDifferentCandResult.maa, true, false, freshLayout);
  assert.deepEqual(unlockedRestoredOrder.plans[0]?.rooms.trading?.[0]?.candidates, ["乙", "丙"]);
  const freshKeptControl = resolveManualMaaExport({
    result: staleDifferentCandResult,
    resultOutdated: false,
    maaDraft: tradeCandDraft,
    currentMaa: manualScheduleToMaa(tradeCandDraft, freshLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: freshLayout,
  });
  assert.deepEqual(freshKeptControl.plans[0]?.rooms.trading?.[0]?.candidates, ["己"]);
});

test("R24 #3: sparse slots [null, 甲] in a 1-bed dorm with import history project identically to [甲] in manualScheduleToMaa and downloadManualMaa", () => {
  const fiveBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const oneBedLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 1, dorm_beds: 1 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: [null, "甲"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fiveBedLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fiveBedLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, fiveBedLayout, false);
  draft.maaImport = rememberMaaImport(source, baseline, idx);
  assert.deepEqual(draft.shifts[0]!.rooms.dorm_1!.operators, [null, "甲", null, null, null]);

  // Without dorm locks, exporting under a 1-bed layout must compact [null, 甲] -> [甲] on both direct generation and download.
  const directOneBed = manualScheduleToMaa(draft, oneBedLayout, false);
  assert.deepEqual(directOneBed.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);

  const downloadedFromDirect = downloadManualMaa(draft, directOneBed, true, false, oneBedLayout);
  assert.deepEqual(downloadedFromDirect.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);

  const staleEmpty = structuredClone(directOneBed);
  staleEmpty.plans[0]!.rooms.dormitory![0]!.operators = [];
  const downloadedFromStaleEmpty = downloadManualMaa(draft, staleEmpty, true, false, oneBedLayout);
  assert.deepEqual(downloadedFromStaleEmpty.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);

  // R25 #3: preceding unlocked 2-bed dorm with sparse [null, null, "甲"] + autofillSlots: [0] reconstructed
  // ahead of a locked 2nd dorm must match manualScheduleToMaa on BOTH operators AND autofill_slots: [1].
  const twoBedTwoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 2, dorm_beds: 2 },
      { id: "dorm_2", kind: "dormitory", level: 2, dorm_beds: 2 },
    ],
  };
  let reconstructDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), twoBedTwoDormLayout, box);
  reconstructDraft.shifts[0]!.rooms.dorm_1 = {
    operators: [null, null, "甲"],
    autofill: true,
    autofillSlots: [0],
  };
  reconstructDraft = assignManualOperator({
    draft: reconstructDraft,
    layout: twoBedTwoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  reconstructDraft = toggleDormOperatorLock(reconstructDraft, twoBedTwoDormLayout, 0, "乙");

  const directTwoDorm = manualScheduleToMaa(reconstructDraft, twoBedTwoDormLayout, false);
  assert.deepEqual(directTwoDorm.plans[0]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual((directTwoDorm.plans[0]?.rooms.dormitory?.[0] as { autofill_slots?: number[] } | undefined)?.autofill_slots, [1]);

  const emptyRoomsCurrent = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: {} },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const reconstructedDownload = downloadManualMaa(reconstructDraft, emptyRoomsCurrent, true, false, twoBedTwoDormLayout);
  assert.deepEqual(reconstructedDownload.plans[0]?.rooms.dormitory?.[0], directTwoDorm.plans[0]?.rooms.dormitory?.[0]);
  assert.deepEqual(reconstructedDownload.plans[0]?.rooms.dormitory?.[1], directTwoDorm.plans[0]?.rooms.dormitory?.[1]);

  // R26 #4: preceding 2-bed dorm with 0 assigned operators ([null, null]) + autofill: true + autofillSlots: [1]
  // reconstructed ahead of locked dorm_2 must NOT become { skip: true }; must match manualScheduleToMaa object-for-object.
  const autofillOnlyDraft = structuredClone(reconstructDraft);
  autofillOnlyDraft.shifts[0]!.rooms.dorm_1 = {
    operators: [null, null],
    autofill: true,
    autofillSlots: [1],
  };
  const directAutofillOnly = manualScheduleToMaa(autofillOnlyDraft, twoBedTwoDormLayout, false);
  assert.deepEqual(directAutofillOnly.plans[0]?.rooms.dormitory?.[0], {
    operators: [],
    sort: true,
    skip: false,
    autofill: true,
    autofill_slots: [1],
  });
  const reconstructedAutofillOnly = downloadManualMaa(
    autofillOnlyDraft,
    structuredClone(emptyRoomsCurrent),
    true,
    false,
    twoBedTwoDormLayout,
  );
  assert.deepEqual(reconstructedAutofillOnly.plans[0]?.rooms.dormitory?.[0], directAutofillOnly.plans[0]?.rooms.dormitory?.[0]);
  assert.deepEqual(reconstructedAutofillOnly.plans[0]?.rooms.dormitory?.[1], directAutofillOnly.plans[0]?.rooms.dormitory?.[1]);

  // R27 #4: preceding 2-bed dorm with 0 fixed operators, 0 autofillSlots, and only filtered candidates: ["丙"]
  // with skip: false reconstructed ahead of locked dorm_2 must NOT become { skip: true };
  // explicit skip: true control must preserve skip: true.
  const candidatesOnlyDraft = structuredClone(reconstructDraft);
  candidatesOnlyDraft.shifts[0]!.rooms.dorm_1 = {
    operators: [null, null],
    autofill: false,
    maaSource: { primary: [null, null], candidates: ["丙"], skip: false, kind: "dormitory", roomIndex: 0 },
  };
  const directCandidatesOnly = manualScheduleToMaa(candidatesOnlyDraft, twoBedTwoDormLayout, false);
  assert.deepEqual(directCandidatesOnly.plans[0]?.rooms.dormitory?.[0], {
    operators: [],
    candidates: ["丙"],
    sort: true,
    skip: false,
    autofill: false,
  });
  const reconstructedCandidatesOnly = downloadManualMaa(
    candidatesOnlyDraft,
    structuredClone(emptyRoomsCurrent),
    true,
    false,
    twoBedTwoDormLayout,
  );
  assert.deepEqual(reconstructedCandidatesOnly.plans[0]?.rooms.dormitory?.[0], directCandidatesOnly.plans[0]?.rooms.dormitory?.[0]);
  assert.deepEqual(reconstructedCandidatesOnly.plans[0]?.rooms.dormitory?.[1], directCandidatesOnly.plans[0]?.rooms.dormitory?.[1]);

  // Re-activating a stale skipped room with candidates: ["丙"] and skip: false in source sets skip: false.
  const staleSkippedWithCandidates = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: [], candidates: ["丙"], skip: true, autofill: false },
            { operators: ["乙"], skip: false, autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const reactivatedCandidatesOnly = downloadManualMaa(
    candidatesOnlyDraft,
    structuredClone(staleSkippedWithCandidates),
    true,
    false,
    twoBedTwoDormLayout,
  );
  assert.deepEqual(reactivatedCandidatesOnly.plans[0]?.rooms.dormitory?.[0], directCandidatesOnly.plans[0]?.rooms.dormitory?.[0]);

  // Positive control: explicit maaSource.skip: true preserves skip: true (both on rooms: {} reconstruction and stale skipped projection).
  const explicitSkipCandidatesDraft = structuredClone(candidatesOnlyDraft);
  explicitSkipCandidatesDraft.shifts[0]!.rooms.dorm_1!.maaSource!.skip = true;
  const directExplicitSkipCandidates = manualScheduleToMaa(explicitSkipCandidatesDraft, twoBedTwoDormLayout, false);
  assert.equal(directExplicitSkipCandidates.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.deepEqual(directExplicitSkipCandidates.plans[0]?.rooms.dormitory?.[0]?.candidates, ["丙"]);
  const reconstructedExplicitSkipCandidates = downloadManualMaa(
    explicitSkipCandidatesDraft,
    structuredClone(emptyRoomsCurrent),
    true,
    false,
    twoBedTwoDormLayout,
  );
  assert.deepEqual(reconstructedExplicitSkipCandidates.plans[0]?.rooms.dormitory?.[0], directExplicitSkipCandidates.plans[0]?.rooms.dormitory?.[0]);
  const keptExplicitSkipCandidates = downloadManualMaa(
    explicitSkipCandidatesDraft,
    structuredClone(staleSkippedWithCandidates),
    true,
    false,
    twoBedTwoDormLayout,
  );
  assert.deepEqual(keptExplicitSkipCandidates.plans[0]?.rooms.dormitory?.[0], directExplicitSkipCandidates.plans[0]?.rooms.dormitory?.[0]);

  // Negative control: if the only candidate is dorm-locked in dorm_2 (filteredCandidates becomes empty), rooms: {} reconstructs { skip: true }.
  const allLockedCandidateDraft = structuredClone(candidatesOnlyDraft);
  allLockedCandidateDraft.shifts[0]!.rooms.dorm_1!.maaSource!.candidates = ["乙"];
  const allLockedReconstructed = downloadManualMaa(
    allLockedCandidateDraft,
    structuredClone(emptyRoomsCurrent),
    true,
    false,
    twoBedTwoDormLayout,
  );
  assert.deepEqual(allLockedReconstructed.plans[0]?.rooms.dormitory?.[0], { skip: true });
});

test("R24 #4: resolveManualMaaExport pairs plan and cycle together and rejects missing target cycle", async () => {
  const fullLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), fullLayout, box);
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "乙" }).draft;
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 1, operator: "丙" }).draft;
  draft = assignManualOperator({ draft, layout: fullLayout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "己" }).draft;
  // Cycle 0 locks 乙 ("0:0:乙"); cycle 1 locks 丙 ("1:0:丙").
  draft = toggleDormOperatorLock(draft, fullLayout, 0, "乙", 0, 2);
  draft = toggleDormOperatorLock(draft, fullLayout, 0, "丙", 1, 2);
  assert.deepEqual(draft.dormLocks, ["0:0:乙", "1:0:丙"]);

  // Import trading candidates so local draft regeneration carries ["乙", "丙", "丁"].
  const candidateSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["己"], candidates: ["乙", "丙", "丁"], autofill: false }],
          dormitory: [{ operators: ["乙", "丙"], autofill: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const cIdx: number[] = [];
  const importedDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: fullLayout,
      maa: normalizeMaaScheduleForManualImport(candidateSource, cIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    fullLayout,
    [],
    true,
  );
  importedDraft.maaImport = rememberMaaImport(candidateSource, manualScheduleToMaa(importedDraft, fullLayout, false), cIdx);
  importedDraft.dormLocks = ["0:0:乙", "1:0:丙"];

  const makeCyclePlan = (title: string, candidates: string[]) => ({
    title,
    plans: [
      {
        name: "班次 1",
        duration: 720,
        Fiammetta: { enable: false, order: "pre" as const, target: "" },
        rooms: {
          trading: [{ operators: ["己"], candidates, autofill: false, skip: false, sort: true }],
          dormitory: [{ operators: ["乙", "丙"], autofill: true, skip: false, sort: true }],
        },
      },
      { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre" as const, target: "" }, rooms: {} },
    ],
  });

  const twoCycleResult = await assembleNativeManualPlanResult({
    draft: importedDraft,
    layout: fullLayout,
    operbox: box,
    cycles: 2,
    exportCycle: 0,
    evaluationKey: "k-r24-4",
    evaluator: async () => ({
      mode: "schedule",
      daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
      drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      effective_dorm_locks: ["0:0:乙", "1:0:丙"],
      elapsed_ms: 1,
      maa_lossy_notes: [],
      maa_plan: makeCyclePlan("第一周期", ["丙", "丁"]),
      maa_plans_by_cycle: [
        makeCyclePlan("第一周期", ["丙", "丁"]),
        makeCyclePlan("第二周期", ["乙", "丙", "戊"]),
      ],
      rooms_by_shift: [[], []],
      shifts: [
        { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      ],
      warnings: [],
    }),
  });

  const cycle0LocalMaa = manualScheduleToMaa(importedDraft, fullLayout, false);
  assert.deepEqual(cycle0LocalMaa.plans[0]?.rooms.trading?.[0]?.candidates, ["丙", "丁"]);

  // Fresh result + explicit exportCycle: 1 pairs maaPlansByCycle[1] with cycle-1 locks (strips 丙, keeps cycle-1-only 乙 & 戊).
  const freshCycle1 = resolveManualMaaExport({
    result: twoCycleResult,
    resultOutdated: false,
    maaDraft: importedDraft,
    currentMaa: cycle0LocalMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
    exportCycle: 1,
  });
  assert.deepEqual(freshCycle1.plans[0]?.rooms.trading?.[0]?.candidates, ["乙", "戊"]);

  // Without maaImport, non-imported fresh result also preserves cycle-1 plan title & candidates paired with cycle-1 locks.
  const nonImportFreshCycle1 = resolveManualMaaExport({
    result: twoCycleResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: manualScheduleToMaa(draft, fullLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
    exportCycle: 1,
  });
  assert.equal(nonImportFreshCycle1.title, "第二周期");
  assert.deepEqual(nonImportFreshCycle1.plans[0]?.rooms.trading?.[0]?.candidates, ["乙", "戊"]);

  // Fresh result + missing cycle 2 must throw instead of silently falling back to cycle-0 result.maa.
  assert.throws(
    () => resolveManualMaaExport({
      result: twoCycleResult,
      resultOutdated: false,
      maaDraft: importedDraft,
      currentMaa: cycle0LocalMaa,
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      layout: fullLayout,
      exportCycle: 2,
    }),
    /第 3 周期/,
  );

  // Without fresh result: passing exportCycle: 1 rebuilds from draft for cycle 1, restoring cycle-0-only 乙 and stripping cycle-1 丙.
  const staleExportCycle1 = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: importedDraft,
    currentMaa: cycle0LocalMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
    exportCycle: 1,
  });
  assert.deepEqual(staleExportCycle1.plans[0]?.rooms.trading?.[0]?.candidates, ["乙", "丁"]);

  // Without fresh result and without layout/WeakMap, non-zero exportCycle cannot safely reuse cycle-0 currentMaa.
  assert.throws(
    () => resolveManualMaaExport({
      result: null,
      resultOutdated: true,
      maaDraft: importedDraft,
      currentMaa: structuredClone(cycle0LocalMaa),
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      exportCycle: 1,
    }),
    /缺少排班布局/,
  );

  // R25 #5: without fresh result, explicit exportCycle: 0 MUST also rebuild from draft (restoring [丙, 丁] and
  // stripping cycle-0-locked 乙), and must use current Fiammetta switch instead of stale projection's Fiammetta.enable: true.
  const fiammettaOffDraft = structuredClone(importedDraft);
  fiammettaOffDraft.fiammettaEnabled = false;
  fiammettaOffDraft.shifts[0]!.fiammettaTarget = "己";
  const staleCycle1FiammettaOnMaa = manualScheduleToMaa(fiammettaOffDraft, fullLayout, true, 1);
  assert.deepEqual(staleCycle1FiammettaOnMaa.plans[0]?.rooms.trading?.[0]?.candidates, ["乙", "丁"]);
  assert.equal(staleCycle1FiammettaOnMaa.plans[0]?.Fiammetta?.enable, true);
  assert.equal(staleCycle1FiammettaOnMaa.plans[0]?.Fiammetta?.target, "己");

  const rebuiltCycle0 = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: fiammettaOffDraft,
    currentMaa: staleCycle1FiammettaOnMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
    exportCycle: 0,
  });
  assert.deepEqual(rebuiltCycle0.plans[0]?.rooms.trading?.[0]?.candidates, ["丙", "丁"]);
  assert.equal(Boolean(rebuiltCycle0.plans[0]?.Fiammetta?.enable), false);

  const nonImportFiammettaOffDraft = structuredClone(fiammettaOffDraft);
  delete nonImportFiammettaOffDraft.maaImport;
  const staleNonImportFiammettaOnMaa = manualScheduleToMaa(nonImportFiammettaOffDraft, fullLayout, true, 1);
  assert.equal(staleNonImportFiammettaOnMaa.plans[0]?.Fiammetta?.enable, true);
  const rebuiltNonImportCycle0 = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: nonImportFiammettaOffDraft,
    currentMaa: staleNonImportFiammettaOnMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
    exportCycle: 0,
  });
  assert.equal(rebuiltNonImportCycle0.plans[0]?.Fiammetta?.enable, false);
  assert.equal(rebuiltNonImportCycle0.plans[0]?.Fiammetta?.target, "");

  // When explicit fiammettaEnabled: true is provided by caller, rebuild honors that current switch.
  const rebuiltCycle0FiammettaOn = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: fiammettaOffDraft,
    currentMaa: staleCycle1FiammettaOnMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: fullLayout,
    exportCycle: 0,
    fiammettaEnabled: true,
  });
  assert.equal(rebuiltCycle0FiammettaOn.plans[0]?.Fiammetta?.enable, true);
  assert.equal(rebuiltCycle0FiammettaOn.plans[0]?.Fiammetta?.target, "己");

  // Without layout/WeakMap, explicit exportCycle: 0 also rejects blindly reusing stale cycle-1 currentMaa.
  assert.throws(
    () => resolveManualMaaExport({
      result: null,
      resultOutdated: true,
      maaDraft: fiammettaOffDraft,
      currentMaa: structuredClone(staleCycle1FiammettaOnMaa),
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      exportCycle: 0,
    }),
    /缺少排班布局/,
  );
});

test("R24 #5: re-activating a skip: true room without maaImport respects export sort preference (strictOrder=false, replacementSort=false)", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), twoDormLayout, box);
  draft = assignManualOperator({ draft, layout: twoDormLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "乙" }).draft;
  draft = assignManualOperator({ draft, layout: twoDormLayout, shiftIndex: 0, roomId: "dorm_2", slotIndex: 0, operator: "甲" }).draft;
  draft = toggleDormOperatorLock(draft, twoDormLayout, 0, "乙");
  assert.equal(draft.maaImport, undefined);

  const staleSkipCurrent = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["丁"], skip: true, sort: true, autofill: false },
            { operators: ["甲"], skip: false, sort: true, autofill: true },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));

  const unsortedExport = downloadManualMaa(draft, structuredClone(staleSkipCurrent), false, false, twoDormLayout);
  const dorm0Unsorted = unsortedExport.plans[0]?.rooms.dormitory?.[0];
  const dorm1Unsorted = unsortedExport.plans[0]?.rooms.dormitory?.[1];
  assert.equal(dorm0Unsorted?.skip, false);
  assert.deepEqual(dorm0Unsorted?.operators, ["乙"]);
  assert.equal(dorm0Unsorted?.sort, false);
  assert.equal(dorm1Unsorted?.sort, false);

  const sortedExport = downloadManualMaa(draft, structuredClone(staleSkipCurrent), true, false, twoDormLayout);
  assert.equal(sortedExport.plans[0]?.rooms.dormitory?.[0]?.sort, true);
  assert.equal(sortedExport.plans[0]?.rooms.dormitory?.[1]?.sort, true);

  const replacementSortedExport = downloadManualMaa(draft, structuredClone(staleSkipCurrent), false, true, twoDormLayout);
  assert.equal(replacementSortedExport.plans[0]?.rooms.dormitory?.[0]?.sort, true);
});

test("R25 #4: recycle sparse original [null, 阿米娅] stays within current layout capacity (compact on lv1, sparse on lv2)", () => {
  const lv2RecycleLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const lv1RecycleLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "recycling_station", kind: "recycle", level: 1 },
    ],
  };
  const sparseRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { recycle: [{ operators: [null, "阿米娅"] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const rIdx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: lv2RecycleLayout,
      maa: normalizeMaaScheduleForManualImport(sparseRecycleSource, rIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    lv2RecycleLayout,
    [],
    true,
  );
  const lv2Direct = manualScheduleToMaa(draft, lv2RecycleLayout, false);
  draft.maaImport = rememberMaaImport(sparseRecycleSource, lv2Direct, rIdx);

  // Under lv2 (2 slots), both manualScheduleToMaa and downloadManualMaa keep [null, "阿米娅"].
  assert.deepEqual(lv2Direct.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  const lv2Download = downloadManualMaa(draft, lv2Direct, true, false, lv2RecycleLayout);
  assert.deepEqual(lv2Download.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);

  // Under lv1 (1 slot), both manualScheduleToMaa and downloadManualMaa (even from stale lv2 projection) must compact to ["阿米娅"].
  const lv1Direct = manualScheduleToMaa(draft, lv1RecycleLayout, false);
  assert.deepEqual(lv1Direct.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  const lv1FromDirect = downloadManualMaa(draft, lv1Direct, true, false, lv1RecycleLayout);
  assert.deepEqual(lv1FromDirect.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  const lv1FromStaleLv2 = downloadManualMaa(draft, structuredClone(lv2Direct), true, false, lv1RecycleLayout);
  assert.deepEqual(lv1FromStaleLv2.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);

  // R26 #3: actual layout downgrade reconciliation (ManualSchedulePage.tsx:588) from Lv2 -> Lv1 must preserve 阿米娅
  // and remap autofillSlots before truncating capacity, rather than slicing index 0 to [null].
  const downgradedDraft = reconcileManualScheduleDraft(
    resizeManualScheduleDraft(draft, draft.shifts.map((s) => s.durationHours), draft.startTime),
    lv1RecycleLayout,
    [],
    true,
  );
  assert.deepEqual(downgradedDraft.shifts[0]!.rooms.recycling_station!.operators, ["阿米娅"]);
  const downgradedDirect = manualScheduleToMaa(downgradedDraft, lv1RecycleLayout, false);
  assert.deepEqual(downgradedDirect.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  const downgradedExport = downloadManualMaa(downgradedDraft, downgradedDirect, true, false, lv1RecycleLayout);
  assert.deepEqual(downgradedExport.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);

  // Also verify dorm downgrade (5 beds -> 2 beds) preserves [null, null, "甲"] as ["甲", null] and remaps autofillSlots [0] -> [1].
  const fiveBedDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const twoBedDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 2 },
      { id: "dorm_1", kind: "dormitory", level: 2, dorm_beds: 2 },
    ],
  };
  const dormBeforeDowngrade = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), fiveBedDormLayout, box);
  dormBeforeDowngrade.shifts[0]!.rooms.dorm_1 = {
    operators: [null, null, "但书", null, null],
    autofill: true,
    autofillSlots: [0],
  };
  const dormAfterDowngrade = reconcileManualScheduleDraft(dormBeforeDowngrade, twoBedDormLayout, box);
  assert.deepEqual(dormAfterDowngrade.shifts[0]!.rooms.dorm_1!.operators, ["但书", null]);
  assert.deepEqual(dormAfterDowngrade.shifts[0]!.rooms.dorm_1!.autofillSlots, [1]);
});

test("R25 #6: unedited rooms with explicit candidates: [] round-trip untouched while cleared rooms drop candidates", () => {
  const twoRoomLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const emptyCandidatesSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["甲"], candidates: [], autofill: false }],
          dormitory: [{ operators: ["乙"], candidates: [], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const cIdx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoRoomLayout,
      maa: normalizeMaaScheduleForManualImport(emptyCandidatesSource, cIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoRoomLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoRoomLayout, false);
  draft.maaImport = rememberMaaImport(emptyCandidatesSource, baseline, cIdx);

  // Unedited download via downloadManualMaa preserves explicit `candidates: []`.
  const directRoundTrip = downloadManualMaa(draft, baseline, true, false, twoRoomLayout);
  assert.equal("candidates" in (directRoundTrip.plans[0]?.rooms.trading?.[0] ?? {}), true);
  assert.deepEqual(directRoundTrip.plans[0]?.rooms.trading?.[0]?.candidates, []);
  assert.equal("candidates" in (directRoundTrip.plans[0]?.rooms.dormitory?.[0] ?? {}), true);
  assert.deepEqual(directRoundTrip.plans[0]?.rooms.dormitory?.[0]?.candidates, []);

  // Even when a dorm lock exists on dorm_1, unedited `candidates: []` is still preserved.
  const lockedRoundTripDraft = toggleDormOperatorLock(draft, twoRoomLayout, 0, "乙");
  const lockedRoundTrip = downloadManualMaa(lockedRoundTripDraft, baseline, true, false, twoRoomLayout);
  assert.equal("candidates" in (lockedRoundTrip.plans[0]?.rooms.dormitory?.[0] ?? {}), true);
  assert.deepEqual(lockedRoundTrip.plans[0]?.rooms.dormitory?.[0]?.candidates, []);

  // Outdated projection sneaking in stale non-empty candidates ["丙"] must NOT leak when maaSource.candidates is [],
  // and must restore the explicit empty `candidates: []` key/value from the unedited source.
  const staleSneakCurrent = structuredClone(baseline);
  staleSneakCurrent.plans[0]!.rooms.dormitory![0]!.candidates = ["丙"];
  const staleSneakExport = downloadManualMaa(lockedRoundTripDraft, staleSneakCurrent, true, false, twoRoomLayout);
  assert.equal("candidates" in (staleSneakExport.plans[0]?.rooms.dormitory?.[0] ?? {}), true);
  assert.deepEqual(staleSneakExport.plans[0]?.rooms.dormitory?.[0]?.candidates, []);

  // Explicitly clearing trade_1 drops maaSource and removes `candidates`.
  const clearedTradeDraft = clearManualRoom(draft, twoRoomLayout, 0, "trade_1");
  const clearedExport = downloadManualMaa(
    clearedTradeDraft,
    manualScheduleToMaa(clearedTradeDraft, twoRoomLayout, false),
    true,
    false,
    twoRoomLayout,
  );
  assert.equal("candidates" in (clearedExport.plans[0]?.rooms.trading?.[0] ?? {}), false);
});

test("R26 #2: partial draft missing recycle (without emptyRecycle) while layout still has recycle must not delete the section or bypass lock protection", () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const layoutWithoutRecycle: BaseBlueprint = {
    ...structuredClone(layoutWithRecycle),
    rooms: layoutWithRecycle.rooms.filter((room) => room.kind !== "recycle"),
  };

  // 1. Group-based recycle G=["乙", "丙"] with 乙 locked in dorm_1.
  const groupRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G", operators: ["乙", "丙"] }],
        rooms: {
          recycle: [{ operators: ["G"], use_operator_groups: true, autofill: false }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const gIdx: number[] = [];
  let groupRecycleDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(groupRecycleSource, gIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  groupRecycleDraft.maaImport = rememberMaaImport(
    groupRecycleSource,
    manualScheduleToMaa(groupRecycleDraft, layoutWithRecycle, false),
    gIdx,
  );
  groupRecycleDraft = assignManualOperator({
    draft: groupRecycleDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  groupRecycleDraft = toggleDormOperatorLock(groupRecycleDraft, layoutWithRecycle, 0, "乙");

  const partialMissingGroupRecycle = structuredClone(groupRecycleDraft);
  delete partialMissingGroupRecycle.shifts[0]!.rooms.recycling_station;
  assert.equal(partialMissingGroupRecycle.shifts[0]!.emptyRecycle, undefined);

  // Page recovery/persistence round-trip preserves missing recycle entry and still blocks on lock conflict.
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storageMap.set(key, value); },
  };
  persistManualScheduleDraft(storage, partialMissingGroupRecycle);
  const restoredPartialGroupRecycle = reconcileManualScheduleDraft(
    loadManualScheduleDraft(storage)!,
    layoutWithRecycle,
    [],
    true,
  );
  assert.equal(restoredPartialGroupRecycle.shifts[0]!.rooms.recycling_station, undefined);
  assert.throws(
    () => downloadManualMaa(
      restoredPartialGroupRecycle,
      manualScheduleToMaa(restoredPartialGroupRecycle, layoutWithRecycle, false),
      true,
      false,
      layoutWithRecycle,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "recycle",
  );

  // Unlocked partial draft missing recycle preserves original G=["乙", "丙"] group.
  const unlockedPartialGroupRecycle = structuredClone(restoredPartialGroupRecycle);
  delete unlockedPartialGroupRecycle.dormLocks;
  const unlockedGroupExport = downloadManualMaa(
    unlockedPartialGroupRecycle,
    manualScheduleToMaa(unlockedPartialGroupRecycle, layoutWithRecycle, false),
    true,
    false,
    layoutWithRecycle,
  );
  assert.equal(unlockedGroupExport.plans[0]?.rooms.recycle?.[0]?.use_operator_groups, true);
  assert.deepEqual(unlockedGroupExport.plans[0]?.rooms.recycle?.[0]?.operators, ["G"]);

  // Explicit emptyRecycle: true exports rooms.recycle = [].
  const explicitEmptyRecycleDraft = structuredClone(restoredPartialGroupRecycle);
  explicitEmptyRecycleDraft.shifts[0]!.emptyRecycle = true;
  const explicitEmptyExport = downloadManualMaa(
    explicitEmptyRecycleDraft,
    manualScheduleToMaa(explicitEmptyRecycleDraft, layoutWithRecycle, false),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(explicitEmptyExport.plans[0]?.rooms.recycle, []);

  // Explicit clearManualRoom deletes recycle section instead of preserving locked group.
  const clearedRecycleDraft = clearManualRoom(groupRecycleDraft, layoutWithRecycle, 0, "recycling_station");
  const clearedRecycleExport = downloadManualMaa(
    clearedRecycleDraft,
    manualScheduleToMaa(clearedRecycleDraft, layoutWithRecycle, false),
    true,
    false,
    layoutWithRecycle,
  );
  assert.equal("recycle" in (clearedRecycleExport.plans[0]?.rooms ?? {}), false);

  // Layout without recycle removes recycle section cleanly.
  const removedLayoutExport = downloadManualMaa(
    unlockedPartialGroupRecycle,
    manualScheduleToMaa(unlockedPartialGroupRecycle, layoutWithoutRecycle, false),
    true,
    false,
    layoutWithoutRecycle,
  );
  assert.equal("recycle" in (removedLayoutExport.plans[0]?.rooms ?? {}), false);

  // 2. Concrete recycle ["乙", "丙"] with 乙 locked in dorm_1 and missing draft entry also blocks (MAA_UNMATCHED_DORM_LOCK) and preserves when unlocked.
  const concreteRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [{ operators: ["乙", "丙"], autofill: false }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const cIdx: number[] = [];
  let concreteRecycleDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(concreteRecycleSource, cIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  concreteRecycleDraft.maaImport = rememberMaaImport(
    concreteRecycleSource,
    manualScheduleToMaa(concreteRecycleDraft, layoutWithRecycle, false),
    cIdx,
  );
  concreteRecycleDraft = assignManualOperator({
    draft: concreteRecycleDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  concreteRecycleDraft = toggleDormOperatorLock(concreteRecycleDraft, layoutWithRecycle, 0, "乙");
  const partialMissingConcreteRecycle = structuredClone(concreteRecycleDraft);
  delete partialMissingConcreteRecycle.shifts[0]!.rooms.recycling_station;
  assert.throws(
    () => downloadManualMaa(
      partialMissingConcreteRecycle,
      manualScheduleToMaa(partialMissingConcreteRecycle, layoutWithRecycle, false),
      true,
      false,
      layoutWithRecycle,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "recycle",
  );
  const unlockedConcreteRecycle = structuredClone(partialMissingConcreteRecycle);
  delete unlockedConcreteRecycle.dormLocks;
  const unlockedConcreteExport = downloadManualMaa(
    unlockedConcreteRecycle,
    manualScheduleToMaa(unlockedConcreteRecycle, layoutWithRecycle, false),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(unlockedConcreteExport.plans[0]?.rooms.recycle?.[0]?.operators, ["乙", "丙"]);

  // R27 #2: stale projection carrying rooms.recycle: [] must NOT bypass recycle protection when layout still has recycle.
  const staleEmptyGroupProjection = manualScheduleToMaa(restoredPartialGroupRecycle, layoutWithRecycle, false);
  staleEmptyGroupProjection.plans[0]!.rooms.recycle = [];
  assert.throws(
    () => downloadManualMaa(
      restoredPartialGroupRecycle,
      structuredClone(staleEmptyGroupProjection),
      true,
      false,
      layoutWithRecycle,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "recycle",
  );
  const unlockedFromEmptyGroupProjection = downloadManualMaa(
    unlockedPartialGroupRecycle,
    structuredClone(staleEmptyGroupProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.equal(unlockedFromEmptyGroupProjection.plans[0]?.rooms.recycle?.[0]?.use_operator_groups, true);
  assert.deepEqual(unlockedFromEmptyGroupProjection.plans[0]?.rooms.recycle?.[0]?.operators, ["G"]);
  const explicitEmptyFromEmptyGroupProjection = downloadManualMaa(
    explicitEmptyRecycleDraft,
    structuredClone(staleEmptyGroupProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(explicitEmptyFromEmptyGroupProjection.plans[0]?.rooms.recycle, []);

  const staleEmptyConcreteProjection = manualScheduleToMaa(partialMissingConcreteRecycle, layoutWithRecycle, false);
  staleEmptyConcreteProjection.plans[0]!.rooms.recycle = [];
  assert.throws(
    () => downloadManualMaa(
      partialMissingConcreteRecycle,
      structuredClone(staleEmptyConcreteProjection),
      true,
      false,
      layoutWithRecycle,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "recycle",
  );
  const unlockedFromEmptyConcreteProjection = downloadManualMaa(
    unlockedConcreteRecycle,
    structuredClone(staleEmptyConcreteProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(unlockedFromEmptyConcreteProjection.plans[0]?.rooms.recycle?.[0]?.operators, ["乙", "丙"]);
});

test("R27 #3: without-layout export rejects implicitDefault placeholder instead of overwriting stale trading room", () => {
  const oneTradeOneDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), oneTradeOneDormLayout, box);
  assert.equal(draft.shifts[0]!.rooms.trade_1!.implicitDefault, true);
  draft = assignManualOperator({
    draft,
    layout: oneTradeOneDormLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = setManualDormAutofill(draft, oneTradeOneDormLayout, 0, "dorm_1", false);
  draft = toggleDormOperatorLock(draft, oneTradeOneDormLayout, 0, "乙");

  const staleMaa = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["乙", "丙"], autofill: false }],
          dormitory: [{ operators: ["乙"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));

  // With layout: blocks because trade_1 is an unedited implicit placeholder.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleMaa), true, false, oneTradeOneDormLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "trading",
  );
  // Detached from WeakMap and WITHOUT layout: must identically block instead of treating implicitDefault as explicit clear.
  assert.throws(
    () => downloadManualMaa(draft, structuredClone(staleMaa)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "trading",
  );

  // Positive control: explicitly clearing trade_1 drops implicitDefault and allows exporting [] without layout.
  const explicitlyClearedDraft = clearManualRoom(draft, oneTradeOneDormLayout, 0, "trade_1");
  assert.equal(explicitlyClearedDraft.shifts[0]!.rooms.trade_1!.implicitDefault, undefined);
  const clearedExport = downloadManualMaa(explicitlyClearedDraft, structuredClone(staleMaa));
  assert.deepEqual(clearedExport.plans[0]?.rooms.trading?.[0]?.operators, []);
});

test("R27 #5: restoring non-maaImport draft without operbox trims operator names before cross-room deduplication", () => {
  const twoRoomLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "battle_record" } } },
    ],
  };
  const persistedWhitespaceDraft: ManualScheduleDraft = {
    ...createManualScheduleDraft([12, 12]),
    shifts: [
      {
        durationHours: 12,
        fiammettaTarget: null,
        droneTargetRoomId: null,
        rooms: {
          trade_1: { operators: ["乙", null, null] },
          manu_1: { operators: [" 乙 ", null, null] },
        },
      },
      {
        durationHours: 12,
        fiammettaTarget: null,
        droneTargetRoomId: null,
        rooms: {},
      },
    ],
  };
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  persistManualScheduleDraft(storage, persistedWhitespaceDraft);
  const loaded = loadManualScheduleDraft(storage)!;
  const reconciled = reconcileManualScheduleDraft(loaded, twoRoomLayout, null);
  assert.deepEqual(reconciled.shifts[0]!.rooms.trade_1!.operators, ["乙", null, null]);
  assert.deepEqual(reconciled.shifts[0]!.rooms.manu_1!.operators, [null, null, null]);
  const exported = manualScheduleToMaa(reconciled, twoRoomLayout, false);
  assert.deepEqual(exported.plans[0]?.rooms.trading?.[0]?.operators, ["乙"]);
  assert.deepEqual(exported.plans[0]?.rooms.manufacture?.[0]?.operators, []);

  // Even without loadManualScheduleDraft, direct reconcileManualScheduleDraft with operbox: null trims before deduplicating.
  const directReconciled = reconcileManualScheduleDraft(persistedWhitespaceDraft, twoRoomLayout, null);
  assert.deepEqual(directReconciled.shifts[0]!.rooms.trade_1!.operators, ["乙", null, null]);
  assert.deepEqual(directReconciled.shifts[0]!.rooms.manu_1!.operators, [null, null, null]);

  // Control: maaImport mode preserves intentional duplicate positions across rooms while normalizing whitespace.
  const dupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { trading: [{ operators: ["乙"] }], manufacture: [{ operators: ["乙"] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const importedWithWhitespace: ManualScheduleDraft = {
    ...structuredClone(persistedWhitespaceDraft),
    maaImport: rememberMaaImport(dupSource, dupSource, [0, 1]),
  };
  const reconciledImport = reconcileManualScheduleDraft(importedWithWhitespace, twoRoomLayout, null, true);
  assert.deepEqual(reconciledImport.shifts[0]!.rooms.trade_1!.operators, ["乙", null, null]);
  assert.deepEqual(reconciledImport.shifts[0]!.rooms.manu_1!.operators, ["乙", null, null]);
});

test("R28 #1: unrelated edits between second load and export preserve unconfirmed dormLocks and keep blocking download", () => {
  const tradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const dormGroupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "DG", operators: ["乙", "丙"] }],
        rooms: {
          dormitory: [{ operators: ["DG"], use_operator_groups: true, autofill: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const dgIdx: number[] = [];
  const dgDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(dormGroupSource, dgIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  dgDraft.maaImport = rememberMaaImport(dormGroupSource, manualScheduleToMaa(dgDraft, tradeLayout, false), dgIdx);

  const partialMissingDorm = structuredClone(dgDraft);
  delete partialMissingDorm.shifts[0]!.rooms.dorm_1;
  partialMissingDorm.dormLocks = ["0:乙"];

  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  // 1st persist -> load -> reconcile -> 2nd persist -> 2nd load.
  persistManualScheduleDraft(storage, partialMissingDorm);
  const firstLoaded = loadManualScheduleDraft(storage)!;
  const firstReconciled = reconcileManualScheduleDraft(firstLoaded, tradeLayout, [], true);
  persistManualScheduleDraft(storage, firstReconciled);
  const secondLoaded = loadManualScheduleDraft(storage)!;
  assert.deepEqual(secondLoaded.dormLocks, ["0:乙"]);

  // Edit shift 1 trade_1 between 2nd load and download (simulating ManualSchedulePage assignManualOperator + persist).
  const afterTradeEdit = assignManualOperator({
    draft: secondLoaded,
    layout: tradeLayout,
    shiftIndex: 1,
    roomId: "trade_1",
    slotIndex: 0,
    operator: "甲",
  }).draft;
  assert.deepEqual(afterTradeEdit.dormLocks, ["0:乙"]);
  assert.equal(afterTradeEdit.shifts[1]!.rooms.trade_1!.operators[0], "甲");
  persistManualScheduleDraft(storage, afterTradeEdit);

  const reloadedAfterEdit = reconcileManualScheduleDraft(
    resizeManualScheduleDraft(
      loadManualScheduleDraft(storage)!,
      afterTradeEdit.shifts.map((s) => s.durationHours),
      afterTradeEdit.startTime,
    ),
    tradeLayout,
    [],
    true,
  );
  assert.deepEqual(reloadedAfterEdit.dormLocks, ["0:乙"]);
  assert.equal(reloadedAfterEdit.shifts[0]!.rooms.dorm_1, undefined);
  assert.throws(
    () => downloadManualMaa(
      reloadedAfterEdit,
      manualScheduleToMaa(reloadedAfterEdit, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "dormitory",
  );

  // Other unrelated shift/room edits (shift 1 dorm batch withPrunedDormLocks, clearManualRoom on trade_1, clearManualShift(1), restPreviousShiftOperators(1), toggleDormOperatorLock on shift 1) also preserve "0:乙".
  const batchOnShift1 = structuredClone(reloadedAfterEdit);
  batchOnShift1.shifts[1]!.rooms.dorm_1 = { operators: ["丁", null, null, null, null], autofill: false };
  const afterBatch = withPrunedDormLocks(batchOnShift1, tradeLayout);
  assert.deepEqual(afterBatch.dormLocks, ["0:乙"]);
  assert.deepEqual(clearManualRoom(afterBatch, tradeLayout, 1, "trade_1").dormLocks, ["0:乙"]);
  assert.deepEqual(clearManualShift(afterBatch, tradeLayout, 1).dormLocks, ["0:乙"]);
  assert.deepEqual(restPreviousShiftOperators(afterBatch, tradeLayout, 1).dormLocks, ["0:乙"]);
  const toggledShift1 = toggleDormOperatorLock(afterBatch, tradeLayout, 1, "丁");
  assert.deepEqual(toggledShift1.dormLocks, ["0:乙", "1:丁"]);

  // Multi-dorm explicit removal control: removing 乙 from explicit dorm_2 while dorm_1 is missing still prunes "0:乙".
  const twoDormLayout: BaseBlueprint = {
    ...tradeLayout,
    rooms: [
      ...tradeLayout.rooms,
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  let twoDormDraft = assignManualOperator({
    draft: structuredClone(partialMissingDorm),
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  twoDormDraft.dormLocks = ["0:乙"];
  twoDormDraft = assignManualOperator({
    draft: twoDormDraft,
    layout: twoDormLayout,
    shiftIndex: 0,
    roomId: "dorm_2",
    slotIndex: 0,
    operator: null,
  }).draft;
  assert.equal(twoDormDraft.shifts[0]!.rooms.dorm_1, undefined);
  assert.equal(twoDormDraft.dormLocks, undefined);

  // Single-dorm clearManualRoom positive control: explicitly clearing dorm_1 prunes "0:乙" and exports [].
  const lockedCompleteDraft = toggleDormOperatorLock(dgDraft, tradeLayout, 0, "乙");
  const clearedDormDraft = clearManualRoom(lockedCompleteDraft, tradeLayout, 0, "dorm_1");
  assert.equal(clearedDormDraft.dormLocks, undefined);
  const clearedExport = downloadManualMaa(
    clearedDormDraft,
    manualScheduleToMaa(clearedDormDraft, tradeLayout, false),
    true,
    false,
    tradeLayout,
  );
  assert.deepEqual(clearedExport.plans[0]?.rooms.dormitory?.[0]?.operators, []);
});

test("R28 #2: legacy global dormLocks ['乙'] aligns with ['0:乙'] to block export when dorm_1 is missing", () => {
  const tradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };

  // 1. Group-based DG=["乙", "丙"] with missing dorm_1 and legacy global lock ["乙"].
  const groupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "DG", operators: ["乙", "丙"] }],
        rooms: {
          dormitory: [{ operators: ["DG"], use_operator_groups: true, autofill: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const gIdx: number[] = [];
  const groupDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(groupSource, gIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  groupDraft.maaImport = rememberMaaImport(groupSource, manualScheduleToMaa(groupDraft, tradeLayout, false), gIdx);
  delete groupDraft.shifts[0]!.rooms.dorm_1;
  groupDraft.dormLocks = ["乙"];

  persistManualScheduleDraft(storage, groupDraft);
  const restoredGroup = reconcileManualScheduleDraft(loadManualScheduleDraft(storage)!, tradeLayout, [], true);
  assert.deepEqual(restoredGroup.dormLocks, ["乙"]);
  assert.deepEqual(
    buildManualEvaluateRequest({ draft: restoredGroup, layout: tradeLayout, operbox: [], mode: "schedule" }).dorm_locks,
    ["0:0:乙", "0:1:乙"],
  );
  assert.throws(
    () => downloadManualMaa(
      restoredGroup,
      manualScheduleToMaa(restoredGroup, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "dormitory",
  );
  assert.throws(
    () => downloadManualMaa(
      restoredGroup,
      structuredClone(manualScheduleToMaa(restoredGroup, tradeLayout, false)),
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT" && error.details.kind === "dormitory",
  );

  // 2. Concrete ["乙", "丙"] with missing dorm_1 and legacy global lock ["乙"].
  const concreteSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["乙", "丙"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const cIdx: number[] = [];
  const concreteDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(concreteSource, cIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  concreteDraft.maaImport = rememberMaaImport(concreteSource, manualScheduleToMaa(concreteDraft, tradeLayout, false), cIdx);
  delete concreteDraft.shifts[0]!.rooms.dorm_1;
  concreteDraft.dormLocks = ["乙"];

  persistManualScheduleDraft(storage, concreteDraft);
  const restoredConcrete = reconcileManualScheduleDraft(loadManualScheduleDraft(storage)!, tradeLayout, [], true);
  assert.deepEqual(restoredConcrete.dormLocks, ["乙"]);
  assert.throws(
    () => downloadManualMaa(
      restoredConcrete,
      manualScheduleToMaa(restoredConcrete, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Non-maaImport implicit placeholder dorm_1 with legacy global lock ["乙"] also blocks.
  const nonImportGlobal = structuredClone(restoredConcrete);
  delete nonImportGlobal.maaImport;
  const reconciledNonImportGlobal = reconcileManualScheduleDraft(nonImportGlobal, tradeLayout, [], false);
  assert.deepEqual(reconciledNonImportGlobal.dormLocks, ["乙"]);
  assert.throws(
    () => downloadManualMaa(
      reconciledNonImportGlobal,
      manualScheduleToMaa(reconciledNonImportGlobal, tradeLayout, false),
      true,
      false,
      tradeLayout,
    ),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  // Positive control: when all shifts have explicit dorm_1 (shift 0 has 乙, shift 1 has 甲), global lock ["乙"] exports cleanly and still filters shift 1 candidates.
  let completeGlobal = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), tradeLayout, []);
  completeGlobal = assignManualOperator({ draft: completeGlobal, layout: tradeLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "乙" }).draft;
  completeGlobal = setManualDormAutofill(completeGlobal, tradeLayout, 0, "dorm_1", false);
  completeGlobal = assignManualOperator({ draft: completeGlobal, layout: tradeLayout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "甲" }).draft;
  completeGlobal = setManualDormAutofill(completeGlobal, tradeLayout, 1, "dorm_1", false);
  completeGlobal.dormLocks = ["乙"];
  const currentWithShift1Cand = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["乙"], autofill: false }] } },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          trading: [{ operators: ["丙"], candidates: ["乙", "丁"], autofill: false }],
          dormitory: [{ operators: ["甲"], autofill: false }],
        },
      },
    ],
  }));
  const exportedCompleteGlobal = downloadManualMaa(completeGlobal, currentWithShift1Cand, true, false, tradeLayout);
  assert.deepEqual(exportedCompleteGlobal.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.deepEqual(exportedCompleteGlobal.plans[1]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(exportedCompleteGlobal.plans[1]?.rooms.trading?.[0]?.candidates, ["丁"]);
});

test("R28 #3: implicitDefault training_room blocks on both explicit-layout and without-layout paths without wiping operators, while clearManualRoom clears it", () => {
  const trainingLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "training_room", kind: "training_room", level: 3 },
    ],
  };
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), trainingLayout, box);
  assert.equal(draft.shifts[0]!.rooms.training_room!.implicitDefault, true);
  draft = assignManualOperator({
    draft,
    layout: trainingLayout,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
  }).draft;
  draft = setManualDormAutofill(draft, trainingLayout, 0, "dorm_1", false);
  draft = toggleDormOperatorLock(draft, trainingLayout, 0, "乙");
  assert.equal(draft.maaImport, undefined);

  const staleMaa = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["乙"], autofill: false }],
          training: [{ operatorsA: ["乙"], operatorsB: ["银灰"] }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));

  // Explicit layout path: must block instead of treating implicitDefault training_room as cleared and wiping 乙 / 银灰.
  const explicitTarget = structuredClone(staleMaa);
  assert.throws(
    () => downloadManualMaa(draft, explicitTarget, true, false, trainingLayout),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "training",
  );
  assert.deepEqual(explicitTarget.plans[0]?.rooms.training?.[0]?.operatorsA, ["乙"]);
  assert.deepEqual(explicitTarget.plans[0]?.rooms.training?.[0]?.operatorsB, ["银灰"]);

  // Without-layout path (detached from WeakMap): must identically block.
  const noLayoutTarget = structuredClone(staleMaa);
  assert.throws(
    () => downloadManualMaa(draft, noLayoutTarget),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK" && error.details.kind === "training",
  );
  assert.deepEqual(noLayoutTarget.plans[0]?.rooms.training?.[0]?.operatorsA, ["乙"]);
  assert.deepEqual(noLayoutTarget.plans[0]?.rooms.training?.[0]?.operatorsB, ["银灰"]);

  // Positive control: explicit clearManualRoom drops implicitDefault and clears training on both paths.
  const clearedTrainingDraft = clearManualRoom(draft, trainingLayout, 0, "training_room");
  assert.equal(clearedTrainingDraft.shifts[0]!.rooms.training_room!.implicitDefault, undefined);

  const clearedExplicitExport = downloadManualMaa(clearedTrainingDraft, structuredClone(staleMaa), true, false, trainingLayout);
  assert.equal("training" in (clearedExplicitExport.plans[0]?.rooms ?? {}), false);

  const clearedNoLayoutExport = downloadManualMaa(clearedTrainingDraft, structuredClone(staleMaa));
  assert.equal("training" in (clearedNoLayoutExport.plans[0]?.rooms ?? {}), false);
});

test("R28 #4: clearManualRoom deletes recycle key even under stale rooms.recycle: [], distinct from emptyRecycle: true", () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const layoutWithoutRecycle: BaseBlueprint = {
    ...structuredClone(layoutWithRecycle),
    rooms: layoutWithRecycle.rooms.filter((room) => room.kind !== "recycle"),
  };

  const groupRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "G", operators: ["乙", "丙"] }],
        rooms: {
          recycle: [{ operators: ["G"], use_operator_groups: true, autofill: false }],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const gIdx: number[] = [];
  let groupRecycleDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(groupRecycleSource, gIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  groupRecycleDraft.maaImport = rememberMaaImport(
    groupRecycleSource,
    manualScheduleToMaa(groupRecycleDraft, layoutWithRecycle, false),
    gIdx,
  );
  groupRecycleDraft = assignManualOperator({
    draft: groupRecycleDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "dorm_1",
    slotIndex: 0,
    operator: "乙",
    moveExisting: true,
  }).draft;
  groupRecycleDraft = toggleDormOperatorLock(groupRecycleDraft, layoutWithRecycle, 0, "乙");

  const clearedRecycleDraft = clearManualRoom(groupRecycleDraft, layoutWithRecycle, 0, "recycling_station");
  const staleEmptyProjection = manualScheduleToMaa(clearedRecycleDraft, layoutWithRecycle, false);
  staleEmptyProjection.plans[0]!.rooms.recycle = [];

  // 1. Active clearManualRoom with stale projection `rooms.recycle: []` MUST delete the `recycle` key (not write `recycle: []`).
  const clearedFromStaleEmpty = downloadManualMaa(
    clearedRecycleDraft,
    structuredClone(staleEmptyProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.equal("recycle" in (clearedFromStaleEmpty.plans[0]?.rooms ?? {}), false);

  // 2. Layout without recycle with stale projection `rooms.recycle: []` MUST also delete the `recycle` key.
  const unlockedDraft = structuredClone(groupRecycleDraft);
  delete unlockedDraft.dormLocks;
  delete unlockedDraft.shifts[0]!.rooms.recycling_station;
  const removedLayoutFromStaleEmpty = downloadManualMaa(
    unlockedDraft,
    structuredClone(staleEmptyProjection),
    true,
    false,
    layoutWithoutRecycle,
  );
  assert.equal("recycle" in (removedLayoutFromStaleEmpty.plans[0]?.rooms ?? {}), false);

  // 3. Explicit `emptyRecycle: true` outputs `rooms.recycle = []` under both `rooms.recycle: []` and omitted-recycle stale projections.
  const explicitEmptyDraft = structuredClone(groupRecycleDraft);
  delete explicitEmptyDraft.shifts[0]!.rooms.recycling_station;
  explicitEmptyDraft.shifts[0]!.emptyRecycle = true;
  const fromStaleEmptyProj = downloadManualMaa(
    explicitEmptyDraft,
    structuredClone(staleEmptyProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(fromStaleEmptyProj.plans[0]?.rooms.recycle, []);

  const staleOmittedProjection = structuredClone(staleEmptyProjection);
  delete staleOmittedProjection.plans[0]!.rooms.recycle;
  const fromStaleOmittedProj = downloadManualMaa(
    explicitEmptyDraft,
    staleOmittedProjection,
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(fromStaleOmittedProj.plans[0]?.rooms.recycle, []);

  // 4. Clearing a recycle room that previously had `emptyRecycle: true` clears `emptyRecycle` and deletes the `recycle` key.
  const clearedAfterEmptyRecycle = clearManualRoom(explicitEmptyDraft, layoutWithRecycle, 0, "recycling_station");
  assert.equal(clearedAfterEmptyRecycle.shifts[0]!.emptyRecycle, undefined);
  const exportedClearedAfterEmpty = downloadManualMaa(
    clearedAfterEmptyRecycle,
    structuredClone(staleEmptyProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.equal("recycle" in (exportedClearedAfterEmpty.plans[0]?.rooms ?? {}), false);
});

test("R28 #5: fresh backend explicit empty candidates { skip: true, operators: [], candidates: [] } never resurrect draft maaSource.candidates", async () => {
  const twoBedTwoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 2, dorm_beds: 2 },
      { id: "dorm_2", kind: "dormitory", level: 2, dorm_beds: 2 },
    ],
  };

  const makeDraftWithSourceCandidates = () => {
    let d = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), twoBedTwoDormLayout, box);
    d.shifts[0]!.rooms.dorm_1 = {
      operators: [null, null],
      autofill: false,
      maaSource: { primary: [null, null], candidates: ["丙"], skip: false, kind: "dormitory", roomIndex: 0 },
    };
    d = assignManualOperator({
      draft: d,
      layout: twoBedTwoDormLayout,
      shiftIndex: 0,
      roomId: "dorm_2",
      slotIndex: 0,
      operator: "乙",
    }).draft;
    d = toggleDormOperatorLock(d, twoBedTwoDormLayout, 0, "乙");
    return d;
  };

  type DormSlot = NonNullable<ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"]["dormitory"]>[number];
  const makeMockResponse = (dorm0: DormSlot): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: ["0:0:乙"],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            dormitory: [
              dorm0,
              { operators: ["乙"], skip: false, autofill: false, sort: true },
            ],
          },
        },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  // 1. Non-maaImport fresh result via resolveManualMaaExport (resultOutdated: false) AND direct downloadManualMaa(preserveFreshBackendCandidates: true).
  const nonImportDraft = makeDraftWithSourceCandidates();
  const emptyFreshResult = await assembleNativeManualPlanResult({
    draft: nonImportDraft,
    layout: twoBedTwoDormLayout,
    operbox: box,
    evaluationKey: "k-r28-5-empty",
    evaluator: async () => makeMockResponse({ skip: true, operators: [], candidates: [], autofill: false, sort: true }),
  });
  const resolvedEmptyFresh = resolveManualMaaExport({
    result: emptyFreshResult,
    resultOutdated: false,
    maaDraft: nonImportDraft,
    currentMaa: manualScheduleToMaa(nonImportDraft, twoBedTwoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedTwoDormLayout,
  });
  assert.equal(resolvedEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.deepEqual(resolvedEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.operators, []);
  assert.equal(resolvedEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.candidates?.length ?? 0, 0);

  const directFreshEmpty = downloadManualMaa(
    nonImportDraft,
    parseMaaScheduleText(JSON.stringify({
      plans: [
        {
          name: "班次 1",
          duration: 720,
          rooms: {
            dormitory: [
              { skip: true, operators: [], candidates: [], autofill: false },
              { operators: ["乙"], skip: false, autofill: false },
            ],
          },
        },
        { name: "班次 2", duration: 720, rooms: {} },
      ],
    })),
    true,
    false,
    twoBedTwoDormLayout,
    0,
    { preserveFreshBackendCandidates: true },
  );
  assert.equal(directFreshEmpty.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.equal(directFreshEmpty.plans[0]?.rooms.dormitory?.[0]?.candidates?.length ?? 0, 0);

  // 2. maaImport fresh path also preserves { skip: true } without resurrecting ["丙"].
  const importSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: [], candidates: ["丙"], skip: false, autofill: false },
            { operators: ["乙"], skip: false, autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const importDraft = makeDraftWithSourceCandidates();
  importDraft.maaImport = rememberMaaImport(importSource, manualScheduleToMaa(importDraft, twoBedTwoDormLayout, false), [0, 1]);
  const importEmptyKey = buildManualEvaluationKey({ layout: twoBedTwoDormLayout, draft: importDraft, operbox: box, mode: "native" });
  const importEmptyFreshResult = await assembleNativeManualPlanResult({
    draft: importDraft,
    layout: twoBedTwoDormLayout,
    operbox: box,
    evaluationKey: importEmptyKey,
    evaluator: async () => makeMockResponse({ skip: true, operators: [], candidates: [], autofill: false, sort: true }),
  });
  assert.equal(isManualResultOutdated(importEmptyFreshResult, importEmptyKey, importEmptyKey), false);
  const resolvedImportEmptyFresh = resolveManualMaaExport({
    result: importEmptyFreshResult,
    resultOutdated: false,
    maaDraft: importDraft,
    currentMaa: manualScheduleToMaa(importDraft, twoBedTwoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedTwoDormLayout,
  });
  assert.equal(resolvedImportEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.skip, true);
  assert.deepEqual(resolvedImportEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.operators, []);
  assert.equal(resolvedImportEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.candidates?.length ?? 0, 0);

  // 3. Positive control: fresh result returning non-empty candidates: ["丁"] (and filtering dorm_2 locked "乙") keeps ["丁"] instead of ["丙"].
  const nonEmptyKey = buildManualEvaluationKey({ layout: twoBedTwoDormLayout, draft: importDraft, operbox: box, mode: "native" });
  const nonEmptyFreshResult = await assembleNativeManualPlanResult({
    draft: importDraft,
    layout: twoBedTwoDormLayout,
    operbox: box,
    evaluationKey: nonEmptyKey,
    evaluator: async () => makeMockResponse({ skip: false, operators: [], candidates: ["丁", "乙"], autofill: false, sort: true }),
  });
  const resolvedNonEmptyFresh = resolveManualMaaExport({
    result: nonEmptyFreshResult,
    resultOutdated: false,
    maaDraft: importDraft,
    currentMaa: manualScheduleToMaa(importDraft, twoBedTwoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedTwoDormLayout,
  });
  assert.equal(resolvedNonEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.skip, false);
  assert.deepEqual(resolvedNonEmptyFresh.plans[0]?.rooms.dormitory?.[0]?.candidates, ["丁"]);

  // 4. Stale control: when resultOutdated: true (preserveFreshBackendCandidates: false), draft maaSource.candidates ["丙"] is restored.
  const staleControl = resolveManualMaaExport({
    result: importEmptyFreshResult,
    resultOutdated: true,
    maaDraft: importDraft,
    currentMaa: manualScheduleToMaa(importDraft, twoBedTwoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoBedTwoDormLayout,
  });
  assert.equal(staleControl.plans[0]?.rooms.dormitory?.[0]?.skip, false);
  assert.deepEqual(staleControl.plans[0]?.rooms.dormitory?.[0]?.candidates, ["丙"]);
});

test("R29 #1: unlocking global dormLock on shift 0 preserves explicit lock on shift 1 with missing or implicitDefault dorm", () => {
  const tradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const groupSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["乙"], autofill: false }],
        },
      },
      {
        name: "班次 2",
        duration: 720,
        groups: [{ name: "DG", operators: ["乙", "丙"] }],
        rooms: {
          dormitory: [{ operators: ["DG"], use_operator_groups: true, autofill: true }],
        },
      },
    ],
  }));
  const idx: number[] = [];
  const imported = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: tradeLayout,
      maa: normalizeMaaScheduleForManualImport(groupSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    tradeLayout,
    [],
    true,
  );
  imported.maaImport = rememberMaaImport(groupSource, manualScheduleToMaa(imported, tradeLayout, false), idx);

  // 1. Shift 1 missing dorm_1 with shared global lock ["乙"]. Unlocking shift 0 MUST retain "1:乙".
  const missingShift1Dorm = structuredClone(imported);
  delete missingShift1Dorm.shifts[1]!.rooms.dorm_1;
  missingShift1Dorm.dormLocks = ["乙"];

  const unlockedMissing = toggleDormOperatorLock(missingShift1Dorm, tradeLayout, 0, "乙");
  assert.deepEqual(unlockedMissing.dormLocks, ["1:乙"]);

  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  persistManualScheduleDraft(storage, unlockedMissing);
  const reloaded = reconcileManualScheduleDraft(loadManualScheduleDraft(storage)!, tradeLayout, [], true);
  assert.deepEqual(reloaded.dormLocks, ["1:乙"]);
  assert.deepEqual(
    buildManualEvaluateRequest({ draft: reloaded, layout: tradeLayout, operbox: [], mode: "schedule" }).dorm_locks,
    ["0:1:乙"],
  );
  assert.deepEqual(
    buildManualEvaluateRequest({ draft: reloaded, layout: tradeLayout, operbox: [], mode: "schedule", cycles: 2 }).dorm_locks,
    ["0:1:乙", "1:1:乙"],
  );
  assert.throws(
    () => downloadManualMaa(reloaded, manualScheduleToMaa(reloaded, tradeLayout, false), true, false, tradeLayout),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_GROUP_DORM_LOCK_CONFLICT"
      && error.details.shiftIndex === 1
      && error.details.kind === "dormitory",
  );

  // 2. Shift 1 with implicitDefault dorm_1 also preserves "1:乙" when unlocking shift 0.
  const implicitShift1Draft = structuredClone(reloaded);
  delete implicitShift1Draft.maaImport;
  implicitShift1Draft.dormLocks = ["乙"];
  implicitShift1Draft.shifts[1]!.rooms.dorm_1 = {
    operators: [null, null, null, null, null],
    autofill: true,
    implicitDefault: true,
  };
  const unlockedImplicit = toggleDormOperatorLock(implicitShift1Draft, tradeLayout, 0, "乙");
  assert.deepEqual(unlockedImplicit.dormLocks, ["1:乙"]);
  assert.deepEqual(
    buildManualEvaluateRequest({ draft: unlockedImplicit, layout: tradeLayout, operbox: [], mode: "schedule" }).dorm_locks,
    ["0:1:乙"],
  );

  // 3. Cycle-specific unlock on shift 0 cycle 0 of 2 preserves "1:0:乙" AND "1:乙" for missing shift 1 dorm.
  const unlockedCycle0 = toggleDormOperatorLock(missingShift1Dorm, tradeLayout, 0, "乙", 0, 2);
  assert.deepEqual(unlockedCycle0.dormLocks, ["1:乙", "1:0:乙"]);
  assert.deepEqual(
    buildManualEvaluateRequest({ draft: unlockedCycle0, layout: tradeLayout, operbox: [], mode: "schedule", cycles: 2 }).dorm_locks,
    ["0:1:乙", "1:1:乙", "1:0:乙"],
  );

  // 4. Positive control: when shift 1 has explicit non-placeholder dorm_1 without 乙, unlocking shift 0 omits "1:乙".
  const explicitOtherShift = structuredClone(imported);
  explicitOtherShift.dormLocks = ["乙"];
  explicitOtherShift.shifts[1]!.rooms.dorm_1 = {
    operators: ["丙", null, null, null, null],
    autofill: false,
  };
  const unlockedExplicit = toggleDormOperatorLock(explicitOtherShift, tradeLayout, 0, "乙");
  assert.equal(unlockedExplicit.dormLocks, undefined);
});

test("R29 #2: without-layout export succeeds with global dormLock when all unique explicit dorms exclude locked operator, while still blocking missing/placeholder", () => {
  const tradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  let completeGlobal = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), tradeLayout, []);
  completeGlobal = assignManualOperator({ draft: completeGlobal, layout: tradeLayout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "乙" }).draft;
  completeGlobal = setManualDormAutofill(completeGlobal, tradeLayout, 0, "dorm_1", false);
  completeGlobal = assignManualOperator({ draft: completeGlobal, layout: tradeLayout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "甲" }).draft;
  completeGlobal = setManualDormAutofill(completeGlobal, tradeLayout, 1, "dorm_1", false);
  completeGlobal.dormLocks = ["乙"];

  const currentWithShift1Cand = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["乙"], autofill: false }] } },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          trading: [{ operators: ["丙"], candidates: ["乙", "丁"], autofill: false }],
          dormitory: [{ operators: ["甲"], autofill: false }],
        },
      },
    ],
  }));

  // Without layout (structuredClone detaches WeakMap): exports cleanly and filters shift 1 trading candidates to ["丁"].
  const exportedNoLayout = downloadManualMaa(completeGlobal, structuredClone(currentWithShift1Cand));
  assert.deepEqual(exportedNoLayout.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.deepEqual(exportedNoLayout.plans[1]?.rooms.dormitory?.[0]?.operators, ["甲"]);
  assert.deepEqual(exportedNoLayout.plans[1]?.rooms.trading?.[0]?.candidates, ["丁"]);

  // Negative controls: without-layout still blocks when shift 1 dorm is implicitDefault or missing (unknown dorm count).
  const placeholderShift1 = structuredClone(completeGlobal);
  placeholderShift1.shifts[1]!.rooms.dorm_1 = {
    operators: [null, null, null, null, null],
    autofill: true,
    implicitDefault: true,
  };
  assert.throws(
    () => downloadManualMaa(placeholderShift1, structuredClone(currentWithShift1Cand)),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );

  const missingShift1Dorm = structuredClone(completeGlobal);
  delete missingShift1Dorm.shifts[1]!.rooms.dorm_1;
  const omittedShift1DormPlan = structuredClone(currentWithShift1Cand);
  delete omittedShift1DormPlan.plans[1]!.rooms.dormitory;
  assert.throws(
    () => downloadManualMaa(missingShift1Dorm, omittedShift1DormPlan),
    (error: unknown) => error instanceof MaaExportError && error.code === "MAA_UNMATCHED_DORM_LOCK",
  );
});

test("R29 #3: partial import draft missing dorm_1 respects fresh backend { skip: true, operators: [], candidates: [] } generated from the partial draft itself", async () => {
  const twoBedTwoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 2, dorm_beds: 2 },
      { id: "dorm_2", kind: "dormitory", level: 2, dorm_beds: 2 },
    ],
  };
  const importSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: [], candidates: ["丙"], skip: false, autofill: false },
            { operators: ["乙"], skip: false, autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const baseImported = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoBedTwoDormLayout,
      maa: normalizeMaaScheduleForManualImport(importSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoBedTwoDormLayout,
    box,
    true,
  );
  const lockedBase = toggleDormOperatorLock(baseImported, twoBedTwoDormLayout, 0, "乙");

  const makePartialDraft = (deleteDorm1BeforeBaseline: boolean) => {
    const d = structuredClone(lockedBase);
    if (deleteDorm1BeforeBaseline) {
      delete d.shifts[0]!.rooms.dorm_1;
      d.maaImport = rememberMaaImport(importSource, manualScheduleToMaa(d, twoBedTwoDormLayout, false), idx);
    } else {
      d.maaImport = rememberMaaImport(importSource, manualScheduleToMaa(d, twoBedTwoDormLayout, false), idx);
      delete d.shifts[0]!.rooms.dorm_1;
    }
    return d;
  };

  type DormSlot = NonNullable<ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"]["dormitory"]>[number];
  const makeResponseForPartial = (dorm0: DormSlot): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: ["0:0:乙"],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "部分导入草稿新鲜结果",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            dormitory: [
              dorm0,
              { operators: ["乙"], skip: false, autofill: false, sort: true },
            ],
          },
        },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  for (const deleteBeforeBaseline of [false, true]) {
    const partialDraft = makePartialDraft(deleteBeforeBaseline);
    assert.equal(partialDraft.shifts[0]!.rooms.dorm_1, undefined);
    const evalKey = buildManualEvaluationKey({ layout: twoBedTwoDormLayout, draft: partialDraft, operbox: box, mode: "native" });
    const freshEmptyResult = await assembleNativeManualPlanResult({
      draft: partialDraft,
      layout: twoBedTwoDormLayout,
      operbox: box,
      evaluationKey: evalKey,
      evaluator: async (req) => {
        assert.equal(req.shifts[0]?.rooms?.dorm_1, undefined);
        assert.ok(req.maa_import?.raw_json);
        return makeResponseForPartial({ skip: true, operators: [], candidates: [], autofill: false, sort: true });
      },
    });
    assert.equal(isManualResultOutdated(freshEmptyResult, evalKey, evalKey), false);

    const resolvedFresh = resolveManualMaaExport({
      result: freshEmptyResult,
      resultOutdated: false,
      maaDraft: partialDraft,
      currentMaa: manualScheduleToMaa(partialDraft, twoBedTwoDormLayout, false),
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      layout: twoBedTwoDormLayout,
    });
    assert.equal(resolvedFresh.plans[0]?.rooms.dormitory?.[0]?.skip, true);
    assert.deepEqual(resolvedFresh.plans[0]?.rooms.dormitory?.[0]?.operators, []);
    assert.equal("candidates" in (resolvedFresh.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

    const directFresh = downloadManualMaa(
      partialDraft,
      parseMaaScheduleText(JSON.stringify({
        plans: [
          {
            name: "班次 1",
            duration: 720,
            rooms: {
              dormitory: [
                { skip: true, operators: [], candidates: [], autofill: false },
                { operators: ["乙"], skip: false, autofill: false },
              ],
            },
          },
          { name: "班次 2", duration: 720, rooms: {} },
        ],
      })),
      true,
      false,
      twoBedTwoDormLayout,
      0,
      { preserveFreshBackendCandidates: true },
    );
    assert.equal(directFresh.plans[0]?.rooms.dormitory?.[0]?.skip, true);
    assert.deepEqual(directFresh.plans[0]?.rooms.dormitory?.[0]?.operators, []);
    assert.equal("candidates" in (directFresh.plans[0]?.rooms.dormitory?.[0] ?? {}), false);

    // Non-fresh control preserves original candidates ["丙"] and skip: false.
    const staleOutdated = resolveManualMaaExport({
      result: freshEmptyResult,
      resultOutdated: true,
      maaDraft: partialDraft,
      currentMaa: manualScheduleToMaa(partialDraft, twoBedTwoDormLayout, false),
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      layout: twoBedTwoDormLayout,
    });
    assert.equal(staleOutdated.plans[0]?.rooms.dormitory?.[0]?.skip, false);
    assert.deepEqual(staleOutdated.plans[0]?.rooms.dormitory?.[0]?.candidates, ["丙"]);
  }
});

test("R29 #4: assigning recycle operator after importing rooms.recycle: [] rebuilds recycle room under stale empty projection", () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const emptyRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  let draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(emptyRecycleSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  assert.equal(draft.shifts[0]!.emptyRecycle, true);
  draft.maaImport = rememberMaaImport(
    emptyRecycleSource,
    manualScheduleToMaa(draft, layoutWithRecycle, false),
    idx,
  );

  // Assign 甲 into recycling_station after importing empty recycle.
  draft = assignManualOperator({
    draft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "recycling_station",
    slotIndex: 0,
    operator: "甲",
  }).draft;
  assert.deepEqual(manualScheduleToMaa(draft, layoutWithRecycle, false).plans[0]?.rooms.recycle?.[0]?.operators, ["甲"]);

  // Passing stale projection with `rooms.recycle: []` MUST rebuild [甲] instead of preserving empty [].
  const staleEmptyProjection = manualScheduleToMaa(draft, layoutWithRecycle, false);
  staleEmptyProjection.plans[0]!.rooms.recycle = [];
  const exportedFromStaleEmpty = downloadManualMaa(
    draft,
    structuredClone(staleEmptyProjection),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(exportedFromStaleEmpty.plans[0]?.rooms.recycle?.[0]?.operators, ["甲"]);

  // Omitted `recycle` key in stale projection also rebuilds [甲].
  const staleOmittedProjection = structuredClone(staleEmptyProjection);
  delete staleOmittedProjection.plans[0]!.rooms.recycle;
  const exportedFromStaleOmitted = downloadManualMaa(
    draft,
    staleOmittedProjection,
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(exportedFromStaleOmitted.plans[0]?.rooms.recycle?.[0]?.operators, ["甲"]);
});

test("R29 #5: explicit layout without recycle omits recycle key even when draft carries historical emptyRecycle: true", () => {
  const layoutWithoutRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const emptyRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithoutRecycle,
      maa: normalizeMaaScheduleForManualImport(emptyRecycleSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithoutRecycle,
    [],
    true,
  );
  assert.equal(draft.shifts[0]!.emptyRecycle, true);
  const staleEmptyProj = manualScheduleToMaa(draft, layoutWithoutRecycle, false);
  // Assert manualScheduleToMaa itself omits recycle when layout has no recycle.
  assert.equal("recycle" in (staleEmptyProj.plans[0]?.rooms ?? {}), false);

  draft.maaImport = rememberMaaImport(emptyRecycleSource, staleEmptyProj, idx);

  // downloadManualMaa with stale rooms.recycle: [] and layoutWithoutRecycle deletes recycle.
  const projWithEmptyRecycle = structuredClone(staleEmptyProj);
  projWithEmptyRecycle.plans[0]!.rooms.recycle = [];
  const downloadedFromEmpty = downloadManualMaa(
    draft,
    projWithEmptyRecycle,
    true,
    false,
    layoutWithoutRecycle,
  );
  assert.equal("recycle" in (downloadedFromEmpty.plans[0]?.rooms ?? {}), false);

  // downloadManualMaa with omitted recycle key and layoutWithoutRecycle also omits recycle.
  const projWithOmittedRecycle = structuredClone(staleEmptyProj);
  delete projWithOmittedRecycle.plans[0]!.rooms.recycle;
  const downloadedFromOmitted = downloadManualMaa(
    draft,
    projWithOmittedRecycle,
    true,
    false,
    layoutWithoutRecycle,
  );
  assert.equal("recycle" in (downloadedFromOmitted.plans[0]?.rooms ?? {}), false);

  // Non-maaImport draft with emptyRecycle: true and layoutWithoutRecycle also omits recycle in both functions.
  const nonImportDraft = structuredClone(draft);
  delete nonImportDraft.maaImport;
  assert.equal("recycle" in (manualScheduleToMaa(nonImportDraft, layoutWithoutRecycle, false).plans[0]?.rooms ?? {}), false);
  const nonImportProjWithEmpty = structuredClone(projWithEmptyRecycle);
  assert.equal(
    "recycle" in (downloadManualMaa(nonImportDraft, nonImportProjWithEmpty, true, false, layoutWithoutRecycle).plans[0]?.rooms ?? {}),
    false,
  );
});

test("R30 #1: without-layout export uses max provable dorm count across all shifts to block missing second dorm on shift 1 without cross-shift operator inference", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const oneDormLayout: BaseBlueprint = {
    ...twoDormLayout,
    rooms: twoDormLayout.rooms.filter((room) => room.id !== "dorm_2"),
  };

  // Both shifts only keep explicit dorm_1 (source index 0) with autofill: false and global lock ["乙"].
  const makePartialTwoShiftDraft = () => {
    const d = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), oneDormLayout, []);
    d.shifts[0]!.rooms.dorm_1 = {
      operators: ["乙", null, null, null, null],
      autofill: false,
      maaSource: { primary: ["乙", null, null, null, null], kind: "dormitory", roomIndex: 0 },
    };
    d.shifts[1]!.rooms.dorm_1 = {
      operators: ["甲", null, null, null, null],
      autofill: false,
      maaSource: { primary: ["甲", null, null, null, null], kind: "dormitory", roomIndex: 0 },
    };
    d.dormLocks = ["乙"];
    return d;
  };

  // Shift 0 projection proves 2 dorms while shift 1 stale projection only has 1 dorm.
  const asymmetricCurrent = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["乙"], autofill: false },
            { operators: ["丙"], autofill: false },
          ],
        },
      },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["甲"], autofill: false }],
        },
      },
    ],
  }));

  const nonImportDraft = makePartialTwoShiftDraft();
  // Explicit two-dorm layout blocks shift 1 due to missing dorm_2.
  assert.throws(
    () => downloadManualMaa(nonImportDraft, structuredClone(asymmetricCurrent), true, false, twoDormLayout),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1,
  );
  // Without layout (detached from WeakMap) MUST identically block shift 1 instead of trusting shift 1's single-dorm projection.
  assert.throws(
    () => downloadManualMaa(nonImportDraft, structuredClone(asymmetricCurrent)),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1,
  );

  // Also test maaImport path where original shift 0 proves 2 dorms while shift 1 original/projection only has 1 dorm.
  const asymmetricSource = structuredClone(asymmetricCurrent);
  const importDraft = makePartialTwoShiftDraft();
  importDraft.maaImport = rememberMaaImport(asymmetricSource, structuredClone(asymmetricCurrent), [0, 1]);
  assert.throws(
    () => downloadManualMaa(importDraft, structuredClone(asymmetricCurrent)),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1,
  );

  // Negative control for cross-shift operator/group inference: even if shift 0 proves 2 dorms (and has group DG=["乙"] at index 0),
  // shift 1 with dorm_1 lacking `maaSource.roomIndex` must NOT infer ownership from shift 0 or single-dorm shortcut, and must block on shift 1.
  const noRoomIndexSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [{ name: "DG", operators: ["乙"] }],
        rooms: {
          dormitory: [
            { operators: ["DG"], use_operator_groups: true, autofill: false },
            { operators: ["丙"], autofill: false },
          ],
        },
      },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["乙"], autofill: false }],
        },
      },
    ],
  }));
  const noRoomIndexDraft = makePartialTwoShiftDraft();
  noRoomIndexDraft.shifts[0]!.rooms.dorm_1 = {
    operators: ["乙", null, null, null, null],
    autofill: false,
    maaSource: { primary: ["乙", null, null, null, null], operators: ["DG"], useGroups: true, kind: "dormitory", roomIndex: 0 },
  };
  noRoomIndexDraft.shifts[1]!.rooms.dorm_1 = {
    operators: ["乙", null, null, null, null],
    autofill: false,
  };
  noRoomIndexDraft.maaImport = rememberMaaImport(noRoomIndexSource, structuredClone(noRoomIndexSource), [0, 1]);
  assert.throws(
    () => downloadManualMaa(noRoomIndexDraft, structuredClone(noRoomIndexSource)),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1,
  );

  // Positive control: when BOTH shifts provably have only 1 dorm, without-layout export succeeds.
  const singleDormCurrent = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["乙"], autofill: false }] } },
      { name: "班次 2", duration: 720, rooms: { dormitory: [{ operators: ["甲"], autofill: false }] } },
    ],
  }));
  const exportedSingleDorm = downloadManualMaa(nonImportDraft, structuredClone(singleDormCurrent));
  assert.deepEqual(exportedSingleDorm.plans[0]?.rooms.dormitory?.[0]?.operators, ["乙"]);
  assert.deepEqual(exportedSingleDorm.plans[1]?.rooms.dormitory?.[0]?.operators, ["甲"]);
});

test("R31 #1: without-layout export passes cross-shift minimumDormCount to unlocked shift so sourceless dorm_2 does not overwrite index 0", () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const oneDormLayout: BaseBlueprint = {
    ...twoDormLayout,
    rooms: twoDormLayout.rooms.filter((room) => room.id !== "dorm_2"),
  };
  const asymmetricSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { operators: ["丙"], autofill: false },
            { operators: ["丁"], autofill: false },
          ],
        },
      },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["甲"], autofill: false }],
        },
      },
    ],
  }));

  // Shift 0 keeps dorm_2 (source roomIndex 1); shift 1 is unlocked and only keeps sourceless dorm_2: ["乙"].
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), twoDormLayout, []);
  delete draft.shifts[0]!.rooms.dorm_1;
  draft.shifts[0]!.rooms.dorm_2 = {
    operators: ["丁", null, null, null, null],
    autofill: false,
    maaSource: { primary: ["丁", null, null, null, null], kind: "dormitory", roomIndex: 1 },
  };
  delete draft.shifts[1]!.rooms.dorm_1;
  draft.shifts[1]!.rooms.dorm_2 = {
    operators: ["乙", null, null, null, null],
    autofill: false,
  };
  const baseline = parseMaaScheduleText(JSON.stringify(asymmetricSource));
  draft.maaImport = rememberMaaImport(asymmetricSource, baseline, [0, 1]);

  // Detached from WeakMap without layout: shift 0 proves 2 dorms, so shift 1 unlocked sourceless dorm_2
  // MUST NOT take the single-dorm shortcut and overwrite shift 1 dormitory[0] (["甲"]) with ["乙"].
  const exportedWithoutLayout = downloadManualMaa(draft, structuredClone(asymmetricSource));
  assert.deepEqual(exportedWithoutLayout.plans[1]?.rooms.dormitory?.[0]?.operators, ["甲"]);

  // Positive control: single-dorm layout / single-dorm snapshots allow sourceless dorm_2 to map to index 0.
  const singleDormSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["丙"], autofill: false }] } },
      { name: "班次 2", duration: 720, rooms: { dormitory: [{ operators: ["甲"], autofill: false }] } },
    ],
  }));
  const singleDormDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), oneDormLayout, []);
  singleDormDraft.shifts[0]!.rooms = {
    dorm_2: { operators: ["丁", null, null, null, null], autofill: false },
  };
  singleDormDraft.shifts[1]!.rooms = {
    dorm_2: { operators: ["乙", null, null, null, null], autofill: false },
  };
  singleDormDraft.maaImport = rememberMaaImport(singleDormSource, structuredClone(singleDormSource), [0, 1]);
  const exportedSingle = downloadManualMaa(singleDormDraft, structuredClone(singleDormSource));
  assert.deepEqual(exportedSingle.plans[0]?.rooms.dormitory?.[0]?.operators, ["丁"]);
  assert.deepEqual(exportedSingle.plans[1]?.rooms.dormitory?.[0]?.operators, ["乙"]);
});

test("R30 #2: unedited rooms with explicit candidates: [] preserve empty array after fresh backend evaluation, while clearManualRoom and non-empty source still drop candidates", async () => {
  const twoRoomLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const emptyCandidatesSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [{ operators: ["甲"], candidates: [], autofill: false }],
          dormitory: [{ operators: ["乙"], candidates: [], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const cIdx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoRoomLayout,
      maa: normalizeMaaScheduleForManualImport(emptyCandidatesSource, cIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoRoomLayout,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, twoRoomLayout, false);
  draft.maaImport = rememberMaaImport(emptyCandidatesSource, baseline, cIdx);

  const makeEvalResponse = (rooms: ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"]): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: [],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        { name: "班次 1", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  // 1. Fresh backend evaluation returning candidates: [] preserves explicit `candidates: []` via resolveManualMaaExport AND direct downloadManualMaa.
  const evalKey = buildManualEvaluationKey({ layout: twoRoomLayout, draft, operbox: [], mode: "native" });
  const freshResult = await assembleNativeManualPlanResult({
    draft,
    layout: twoRoomLayout,
    operbox: [],
    evaluationKey: evalKey,
    evaluator: async () => makeEvalResponse({
      trading: [{ operators: ["甲"], candidates: [], autofill: false, skip: false, sort: true }],
      dormitory: [{ operators: ["乙"], candidates: [], autofill: false, skip: false, sort: true }],
    }),
  });
  assert.equal(isManualResultOutdated(freshResult, evalKey, evalKey), false);
  const resolvedFresh = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: baseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoRoomLayout,
  });
  assert.equal("candidates" in (resolvedFresh.plans[0]?.rooms.trading?.[0] ?? {}), true);
  assert.deepEqual(resolvedFresh.plans[0]?.rooms.trading?.[0]?.candidates, []);
  assert.equal("candidates" in (resolvedFresh.plans[0]?.rooms.dormitory?.[0] ?? {}), true);
  assert.deepEqual(resolvedFresh.plans[0]?.rooms.dormitory?.[0]?.candidates, []);

  const directFresh = downloadManualMaa(
    draft,
    parseMaaScheduleText(JSON.stringify({
      plans: [
        {
          name: "班次 1",
          duration: 720,
          rooms: {
            trading: [{ operators: ["甲"], candidates: [], autofill: false }],
            dormitory: [{ operators: ["乙"], candidates: [], autofill: false }],
          },
        },
        { name: "班次 2", duration: 720, rooms: {} },
      ],
    })),
    true,
    false,
    twoRoomLayout,
    0,
    { preserveFreshBackendCandidates: true },
  );
  assert.equal("candidates" in (directFresh.plans[0]?.rooms.trading?.[0] ?? {}), true);
  assert.deepEqual(directFresh.plans[0]?.rooms.trading?.[0]?.candidates, []);
  assert.equal("candidates" in (directFresh.plans[0]?.rooms.dormitory?.[0] ?? {}), true);
  assert.deepEqual(directFresh.plans[0]?.rooms.dormitory?.[0]?.candidates, []);

  // 2. Active clearManualRoom on trade_1 still drops `candidates` even after fresh evaluation returns `candidates: []`.
  const clearedTradeDraft = clearManualRoom(draft, twoRoomLayout, 0, "trade_1");
  const clearedKey = buildManualEvaluationKey({ layout: twoRoomLayout, draft: clearedTradeDraft, operbox: [], mode: "native" });
  const clearedFreshResult = await assembleNativeManualPlanResult({
    draft: clearedTradeDraft,
    layout: twoRoomLayout,
    operbox: [],
    evaluationKey: clearedKey,
    evaluator: async () => makeEvalResponse({
      trading: [{ operators: [], candidates: [], autofill: false, skip: false, sort: true }],
      dormitory: [{ operators: ["乙"], candidates: [], autofill: false, skip: false, sort: true }],
    }),
  });
  const resolvedCleared = resolveManualMaaExport({
    result: clearedFreshResult,
    resultOutdated: false,
    maaDraft: clearedTradeDraft,
    currentMaa: manualScheduleToMaa(clearedTradeDraft, twoRoomLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoRoomLayout,
  });
  assert.equal("candidates" in (resolvedCleared.plans[0]?.rooms.trading?.[0] ?? {}), false);
  assert.equal("candidates" in (resolvedCleared.plans[0]?.rooms.dormitory?.[0] ?? {}), true);
  assert.deepEqual(resolvedCleared.plans[0]?.rooms.dormitory?.[0]?.candidates, []);

  // 3. Control: original non-empty candidates ["丙"] cleared by fresh backend { skip: true, operators: [], candidates: [] } does NOT keep `candidates`.
  const nonEmptySource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [{ operators: [], candidates: ["丙"], skip: false, autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const nonEmptyIdx: number[] = [];
  const nonEmptyDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoRoomLayout,
      maa: normalizeMaaScheduleForManualImport(nonEmptySource, nonEmptyIdx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoRoomLayout,
    [],
    true,
  );
  nonEmptyDraft.maaImport = rememberMaaImport(nonEmptySource, manualScheduleToMaa(nonEmptyDraft, twoRoomLayout, false), nonEmptyIdx);
  const nonEmptyClearedKey = buildManualEvaluationKey({ layout: twoRoomLayout, draft: nonEmptyDraft, operbox: [], mode: "native" });
  const nonEmptyClearedResult = await assembleNativeManualPlanResult({
    draft: nonEmptyDraft,
    layout: twoRoomLayout,
    operbox: [],
    evaluationKey: nonEmptyClearedKey,
    evaluator: async () => makeEvalResponse({
      dormitory: [{ operators: [], candidates: [], skip: true, autofill: false, sort: true }],
    }),
  });
  const resolvedNonEmptyCleared = resolveManualMaaExport({
    result: nonEmptyClearedResult,
    resultOutdated: false,
    maaDraft: nonEmptyDraft,
    currentMaa: manualScheduleToMaa(nonEmptyDraft, twoRoomLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoRoomLayout,
  });
  assert.equal("candidates" in (resolvedNonEmptyCleared.plans[0]?.rooms.dormitory?.[0] ?? {}), false);
});

test("R31 #2: unedited skipped dorm with autofill_slots and explicit candidates: [] keeps candidates: [] after buildReconstructedDorm, while clearManualRoom drops it", async () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { skip: true, operators: [], candidates: [], autofill: true, autofill_slots: [1] },
            { operators: ["乙"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoDormLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoDormLayout,
    [],
    true,
  );
  draft.dormLocks = ["0:乙"];
  const baseline = manualScheduleToMaa(draft, twoDormLayout, false);
  draft.maaImport = rememberMaaImport(source, baseline, idx);

  const makeEvalResponse = (dorm0: ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"]["dormitory"]): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: ["0:0:乙"],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            dormitory: [
              ...(dorm0 ?? []),
              { operators: ["乙"], autofill: false, skip: false, sort: true },
            ],
          },
        },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  const evalKey = buildManualEvaluationKey({ layout: twoDormLayout, draft, operbox: [], mode: "native" });
  const freshResult = await assembleNativeManualPlanResult({
    draft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: evalKey,
    evaluator: async () => makeEvalResponse([
      { skip: true, operators: [], candidates: [], autofill: true, autofill_slots: [1], sort: true },
    ]),
  });
  const resolved = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: baseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  const dorm0 = resolved.plans[0]?.rooms.dormitory?.[0];
  assert.ok(dorm0);
  assert.equal("candidates" in dorm0, true);
  assert.deepEqual(dorm0.candidates, []);
  assert.deepEqual((dorm0 as MaaRoom & { autofill_slots?: number[] }).autofill_slots, [1]);
  assert.equal(dorm0.skip, true);
  assert.equal(dorm0.autofill, true);

  // Control: clearing dorm_1 (even if autofill + autofillSlots are re-enabled so buildReconstructedDorm runs) drops candidates.
  const clearedDorm0Draft = setManualDormAutofill(
    clearManualRoom(draft, twoDormLayout, 0, "dorm_1"),
    twoDormLayout,
    0,
    "dorm_1",
    true,
  );
  clearedDorm0Draft.shifts[0]!.rooms.dorm_1!.autofillSlots = [1];
  const clearedKey = buildManualEvaluationKey({ layout: twoDormLayout, draft: clearedDorm0Draft, operbox: [], mode: "native" });
  const clearedResult = await assembleNativeManualPlanResult({
    draft: clearedDorm0Draft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: clearedKey,
    evaluator: async () => makeEvalResponse([
      { skip: true, operators: [], candidates: [], autofill: true, autofill_slots: [1], sort: true },
    ]),
  });
  const resolvedCleared = resolveManualMaaExport({
    result: clearedResult,
    resultOutdated: false,
    maaDraft: clearedDorm0Draft,
    currentMaa: manualScheduleToMaa(clearedDorm0Draft, twoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  const clearedDorm0 = resolvedCleared.plans[0]?.rooms.dormitory?.[0];
  assert.ok(clearedDorm0);
  assert.equal("candidates" in clearedDorm0, false);
  assert.deepEqual((clearedDorm0 as MaaRoom & { autofill_slots?: number[] }).autofill_slots, [1]);
});

test("R30 #3: R17 #2 sparse recycle [null, 阿米娅] with stale empty rooms.recycle: [] preserves sparse slot without restoring skip: true or candidates", () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const sparseMetaSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [{ operators: [null, "阿米娅"], candidates: ["银灰"], skip: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const importedDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(sparseMetaSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  importedDraft.maaImport = rememberMaaImport(
    sparseMetaSource,
    manualScheduleToMaa(importedDraft, layoutWithRecycle, false),
    idx,
  );

  // Clear recycle (drops maaSource / candidates / skip) then assign 阿米娅 back to slot 1 ([null, "阿米娅"]).
  const clearedDraft = clearManualRoom(importedDraft, layoutWithRecycle, 0, "recycling_station");
  const reassignedSameSlot = assignManualOperator({
    draft: clearedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "recycling_station",
    slotIndex: 1,
    operator: "阿米娅",
  }).draft;
  assert.deepEqual(reassignedSameSlot.shifts[0]!.rooms.recycling_station!.operators, [null, "阿米娅"]);

  const staleEmptyRecycleProj = manualScheduleToMaa(reassignedSameSlot, layoutWithRecycle, false);
  staleEmptyRecycleProj.plans[0]!.rooms.recycle = [];
  const downloadedFromStaleEmpty = downloadManualMaa(
    reassignedSameSlot,
    structuredClone(staleEmptyRecycleProj),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(downloadedFromStaleEmpty.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(downloadedFromStaleEmpty.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloadedFromStaleEmpty.plans[0]?.rooms.recycle?.[0] ?? {}), false);

  // Also works when stale projection omits `recycle` key or detaches layout.
  const staleOmittedRecycleProj = structuredClone(staleEmptyRecycleProj);
  delete staleOmittedRecycleProj.plans[0]!.rooms.recycle;
  const downloadedFromOmitted = downloadManualMaa(reassignedSameSlot, staleOmittedRecycleProj);
  assert.deepEqual(downloadedFromOmitted.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(downloadedFromOmitted.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloadedFromOmitted.plans[0]?.rooms.recycle?.[0] ?? {}), false);

  // Control 1: moving 阿米娅 to slot 0 compacts to ["阿米娅"] under stale `rooms.recycle: []`.
  const movedSlot0Draft = assignManualOperator({
    draft: clearedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "recycling_station",
    slotIndex: 0,
    operator: "阿米娅",
  }).draft;
  const downloadedMovedSlot0 = downloadManualMaa(
    movedSlot0Draft,
    structuredClone(staleEmptyRecycleProj),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(downloadedMovedSlot0.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  assert.equal(downloadedMovedSlot0.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloadedMovedSlot0.plans[0]?.rooms.recycle?.[0] ?? {}), false);

  // Control 2: level 1 recycle (capacity 1) never restores oversized slot 2.
  const lv1RecycleLayout: BaseBlueprint = {
    ...structuredClone(layoutWithRecycle),
    rooms: layoutWithRecycle.rooms.map((room) => (
      room.kind === "recycle" ? { ...room, level: 1 } : room
    )),
  };
  const lv1Draft = reconcileManualScheduleDraft(structuredClone(reassignedSameSlot), lv1RecycleLayout, [], true);
  const downloadedLv1 = downloadManualMaa(
    lv1Draft,
    structuredClone(staleEmptyRecycleProj),
    true,
    false,
    lv1RecycleLayout,
  );
  assert.deepEqual(downloadedLv1.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  assert.equal(downloadedLv1.plans[0]?.rooms.recycle?.[0]?.skip, false);

  // R31 #3: when projection is compact [{ operators: ["阿米娅"], skip: false }], reassigning to slot 2 still preserves [null, "阿米娅"].
  const staleCompactRecycleProj = structuredClone(staleEmptyRecycleProj);
  staleCompactRecycleProj.plans[0]!.rooms.recycle = [{ operators: ["阿米娅"], skip: false }];
  const downloadedCompactWithLayout = downloadManualMaa(
    reassignedSameSlot,
    structuredClone(staleCompactRecycleProj),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(downloadedCompactWithLayout.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(downloadedCompactWithLayout.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloadedCompactWithLayout.plans[0]?.rooms.recycle?.[0] ?? {}), false);

  const downloadedCompactWithoutLayout = downloadManualMaa(
    reassignedSameSlot,
    structuredClone(staleCompactRecycleProj),
  );
  assert.deepEqual(downloadedCompactWithoutLayout.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(downloadedCompactWithoutLayout.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloadedCompactWithoutLayout.plans[0]?.rooms.recycle?.[0] ?? {}), false);

  // Control 3: moving 阿米娅 to slot 0 under compact projection exports compact ["阿米娅"].
  const downloadedMovedSlot0Compact = downloadManualMaa(
    movedSlot0Draft,
    structuredClone(staleCompactRecycleProj),
    true,
    false,
    layoutWithRecycle,
  );
  assert.deepEqual(downloadedMovedSlot0Compact.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  assert.equal(downloadedMovedSlot0Compact.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.equal("candidates" in (downloadedMovedSlot0Compact.plans[0]?.rooms.recycle?.[0] ?? {}), false);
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
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const emptyRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [],
          dormitory: [{ operators: ["丁"], autofill: false }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithoutRecycle,
      maa: normalizeMaaScheduleForManualImport(emptyRecycleSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithoutRecycle,
    [],
    true,
  );
  assert.equal(draft.shifts[0]!.emptyRecycle, true);

  // Without recycle facility in layout: neither request sends `empty_recycle: true`, and draft retains historical flag.
  const evalWithoutRecycle = buildManualEvaluateRequest({
    draft,
    layout: layoutWithoutRecycle,
    operbox: [],
    mode: "schedule",
  });
  assert.equal("empty_recycle" in (evalWithoutRecycle.shifts[0] ?? {}), false);
  assert.notEqual(evalWithoutRecycle.shifts[0]?.empty_recycle, true);

  const moodWithoutRecycle = buildMoodSimulateRequest({
    layout: layoutWithoutRecycle,
    operbox: [],
    draft,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
    inputVersion: "r30-4-no-recycle",
  });
  assert.equal("empty_recycle" in (moodWithoutRecycle.shifts[0] ?? {}), false);
  assert.notEqual(moodWithoutRecycle.shifts[0]?.empty_recycle, true);
  assert.equal(draft.shifts[0]!.emptyRecycle, true);

  // Positive control: with recycle facility in layout, both requests still send `empty_recycle: true`.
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

test("R30 #5: downloadManualMaa strips recycle key from shadowed unmapped original plans when layout has no recycle while preserving period and other fields", () => {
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
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const shadowedRecycleSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "激活0", period: [["00:00", "11:59"]], rooms: { control: [{ operators: ["阿米娅"] }], recycle: [] } },
      { name: "被遮蔽", period: [["02:00", "05:00"]], rooms: { control: [{ operators: ["杜宾"] }], recycle: [] } },
      { name: "激活1", period: [["12:00", "23:59"]], rooms: { control: [{ operators: ["菲亚梅塔"] }] } },
    ],
  }));
  const shadowIdx: number[] = [];
  const shadowNorm = normalizeMaaScheduleForManualImport(shadowedRecycleSource, shadowIdx);
  assert.deepEqual(shadowIdx, [0, 2]);
  const shadowDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithoutRecycle,
      maa: shadowNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithoutRecycle,
    [],
    true,
  );
  const currentMaa = manualScheduleToMaa(shadowDraft, layoutWithoutRecycle, false);
  shadowDraft.maaImport = rememberMaaImport(shadowedRecycleSource, currentMaa, shadowIdx);

  // Explicit layout without recycle strips `recycle` from ALL plans including shadowed plan index 1, keeping period & control.
  const exportedNoRecycle = downloadManualMaa(shadowDraft, structuredClone(currentMaa), true, false, layoutWithoutRecycle);
  assert.equal(exportedNoRecycle.plans.length, 3);
  for (const plan of exportedNoRecycle.plans) {
    assert.equal("recycle" in plan.rooms, false);
  }
  assert.equal(exportedNoRecycle.plans[1]?.name, "被遮蔽");
  assert.deepEqual(exportedNoRecycle.plans[1]?.period, [["02:00", "05:00"]]);
  assert.deepEqual(exportedNoRecycle.plans[1]?.rooms.control?.[0]?.operators, ["杜宾"]);

  // Detached-WeakMap without explicit layout keeps shadowed plan's `recycle`, and explicit layoutWithRecycle also keeps shadowed plan's `recycle`.
  const exportedWithoutLayout = downloadManualMaa(shadowDraft, structuredClone(currentMaa));
  assert.equal("recycle" in (exportedWithoutLayout.plans[1]?.rooms ?? {}), true);
  assert.deepEqual(exportedWithoutLayout.plans[1]?.rooms.recycle, []);

  const exportedWithRecycle = downloadManualMaa(shadowDraft, structuredClone(currentMaa), true, false, layoutWithRecycle);
  assert.equal("recycle" in (exportedWithRecycle.plans[1]?.rooms ?? {}), true);
  assert.deepEqual(exportedWithRecycle.plans[1]?.rooms.recycle, []);
});

test("R31 #4: without-layout download after clearing multiple same-kind rooms with explicit candidates: [] does not re-add candidates", () => {
  const twoTradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "trade_2", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { operators: ["甲"], candidates: [], autofill: false },
            { operators: ["乙"], candidates: [], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoTradeLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoTradeLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, twoTradeLayout, false), idx);

  const clearedBoth = clearManualRoom(
    clearManualRoom(draft, twoTradeLayout, 0, "trade_1"),
    twoTradeLayout,
    0,
    "trade_2",
  );
  const freshEmptyProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { skip: false, operators: [] },
            { skip: false, operators: [] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const exportedClearedBoth = downloadManualMaa(
    clearedBoth,
    structuredClone(freshEmptyProjection),
    true,
    false,
    undefined,
    0,
    { preserveFreshBackendCandidates: true },
  );
  const clearedBothTrading = exportedClearedBoth.plans[0]?.rooms.trading;
  assert.equal(clearedBothTrading?.length, 2);
  const clearedTrade0 = clearedBothTrading?.[0];
  const clearedTrade1 = clearedBothTrading?.[1];
  assert.ok(clearedTrade0);
  assert.ok(clearedTrade1);
  assert.deepEqual(clearedTrade0.operators, []);
  assert.deepEqual(clearedTrade1.operators, []);
  assert.equal("candidates" in clearedTrade0, false);
  assert.equal("candidates" in clearedTrade1, false);

  // Control: clearing only trade_2 keeps candidates: [] on unedited trade_1 while dropping it on trade_2.
  const clearedSecondOnly = clearManualRoom(draft, twoTradeLayout, 0, "trade_2");
  const exportedSecondCleared = downloadManualMaa(
    clearedSecondOnly,
    structuredClone(freshEmptyProjection),
    true,
    false,
    undefined,
    0,
    { preserveFreshBackendCandidates: true },
  );
  const secondClearedTrading = exportedSecondCleared.plans[0]?.rooms.trading;
  assert.equal(secondClearedTrading?.length, 2);
  const keptTrade0 = secondClearedTrading?.[0];
  const clearedOnlyTrade1 = secondClearedTrading?.[1];
  assert.ok(keptTrade0);
  assert.ok(clearedOnlyTrade1);
  assert.deepEqual(keptTrade0.operators, ["甲"]);
  assert.deepEqual(clearedOnlyTrade1.operators, []);
  assert.equal("candidates" in keptTrade0, true);
  assert.deepEqual(keptTrade0.candidates, []);
  assert.equal("candidates" in clearedOnlyTrade1, false);
});

test("R32 #1: cleared-and-reassigned recycle with fresh empty/omitted rooms.recycle rebuilds verified slots without restoring old candidates or skip", async () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const sparseMetaSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [{ operators: [null, "阿米娅"], candidates: ["银灰"], skip: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const importedDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(sparseMetaSource, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  importedDraft.maaImport = rememberMaaImport(
    sparseMetaSource,
    manualScheduleToMaa(importedDraft, layoutWithRecycle, false),
    idx,
  );

  const clearedDraft = clearManualRoom(importedDraft, layoutWithRecycle, 0, "recycling_station");
  const reassignedSameSlot = assignManualOperator({
    draft: assignManualOperator({
      draft: clearedDraft,
      layout: layoutWithRecycle,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "但书",
    }).draft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "recycling_station",
    slotIndex: 1,
    operator: "阿米娅",
  }).draft;

  const makeEvalResponse = (rooms: ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"]): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: [],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        { name: "班次 1", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  const evalKey = buildManualEvaluationKey({ layout: layoutWithRecycle, draft: reassignedSameSlot, operbox: [], mode: "native" });
  const freshRoomVariants: ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"][] = [
    { recycle: [], trading: [{ operators: ["但书"], candidates: ["新鲜候选"], autofill: false, skip: false, sort: true }] },
    { trading: [{ operators: ["但书"], candidates: ["新鲜候选"], autofill: false, skip: false, sort: true }] },
  ];
  for (const freshRooms of freshRoomVariants) {
    const freshResult = await assembleNativeManualPlanResult({
      draft: reassignedSameSlot,
      layout: layoutWithRecycle,
      operbox: [],
      evaluationKey: evalKey,
      evaluator: async () => makeEvalResponse(freshRooms),
    });
    const resolved = resolveManualMaaExport({
      result: freshResult,
      resultOutdated: false,
      maaDraft: reassignedSameSlot,
      currentMaa: manualScheduleToMaa(reassignedSameSlot, layoutWithRecycle, false),
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      layout: layoutWithRecycle,
    });
    const recycleRoom = resolved.plans[0]?.rooms.recycle?.[0];
    assert.ok(recycleRoom);
    assert.deepEqual(recycleRoom.operators, [null, "阿米娅"]);
    assert.equal(recycleRoom.skip, false);
    assert.equal("candidates" in recycleRoom, false);
    const tradeRoom = resolved.plans[0]?.rooms.trading?.[0];
    assert.ok(tradeRoom);
    assert.deepEqual(tradeRoom.operators, ["但书"]);
    assert.deepEqual(tradeRoom.candidates, ["新鲜候选"]);
  }
});

test("R32 #2: unedited skipped recycle [null, 阿米娅] with skip: true preserves second slot under compact skip: true projection", () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const lv1RecycleLayout: BaseBlueprint = {
    ...structuredClone(layoutWithRecycle),
    rooms: layoutWithRecycle.rooms.map((room) => (room.kind === "recycle" ? { ...room, level: 1 } : room)),
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [{ operators: [null, "阿米娅"], skip: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  const baseline = manualScheduleToMaa(draft, layoutWithRecycle, false);
  draft.maaImport = rememberMaaImport(source, baseline, idx);

  const compactSkippedProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          recycle: [{ operators: ["阿米娅"], skip: true }],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));

  for (const options of [undefined, { preserveFreshBackendCandidates: true }] as const) {
    const exported = downloadManualMaa(
      draft,
      structuredClone(compactSkippedProjection),
      true,
      false,
      layoutWithRecycle,
      0,
      options,
    );
    const recycleRoom = exported.plans[0]?.rooms.recycle?.[0];
    assert.ok(recycleRoom);
    assert.deepEqual(recycleRoom.operators, [null, "阿米娅"]);
    assert.equal(recycleRoom.skip, true);
  }

  // Control: level 1 layout (capacity 1) compacts to ["阿米娅"] while preserving skip: true.
  const exportedLv1 = downloadManualMaa(
    draft,
    structuredClone(compactSkippedProjection),
    true,
    false,
    lv1RecycleLayout,
  );
  const lv1Recycle = exportedLv1.plans[0]?.rooms.recycle?.[0];
  assert.ok(lv1Recycle);
  assert.deepEqual(lv1Recycle.operators, ["阿米娅"]);
  assert.equal(lv1Recycle.skip, true);
});

test("R32 #3: omitted dormitory section in fresh response preserves unedited explicit candidates: [] during lock reconstruction without backfilling non-empty candidates", async () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const makeSourceWithDorm0Candidates = (candidates: string[]) => parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { skip: true, operators: [], candidates, autofill: true, autofill_slots: [1] },
            { operators: ["乙"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const importDraft = (source: ReturnType<typeof parseMaaScheduleText>) => {
    const idx: number[] = [];
    const draft = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout: twoDormLayout,
        maa: normalizeMaaScheduleForManualImport(source, idx),
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      twoDormLayout,
      [],
      true,
    );
    draft.dormLocks = ["0:乙"];
    const baseline = manualScheduleToMaa(draft, twoDormLayout, false);
    draft.maaImport = rememberMaaImport(source, baseline, idx);
    return { draft, baseline };
  };
  const emptyEvalResponse = (): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: ["0:0:乙"],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        { name: "班次 1", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  // 1. Unedited dorm_1 with candidates: [] and fresh rooms: {} preserves candidates: [] and autofill_slots: [1].
  const { draft, baseline } = importDraft(makeSourceWithDorm0Candidates([]));
  const evalKey = buildManualEvaluationKey({ layout: twoDormLayout, draft, operbox: [], mode: "native" });
  const freshResult = await assembleNativeManualPlanResult({
    draft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: evalKey,
    evaluator: async () => emptyEvalResponse(),
  });
  const resolved = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: baseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  assert.equal(resolved.plans[0]?.rooms.dormitory?.length, 2);
  const dorm0 = resolved.plans[0]?.rooms.dormitory?.[0];
  const dorm1 = resolved.plans[0]?.rooms.dormitory?.[1];
  assert.ok(dorm0);
  assert.ok(dorm1);
  assert.equal("candidates" in dorm0, true);
  assert.deepEqual(dorm0.candidates, []);
  assert.deepEqual((dorm0 as MaaRoom & { autofill_slots?: number[] }).autofill_slots, [1]);
  assert.equal(dorm0.skip, true);
  assert.equal(dorm0.autofill, true);
  assert.deepEqual(dorm1.operators, ["乙"]);

  // 2. Control 1: cleared dorm_1 (re-enabling autofill + autofill_slots) drops candidates under rooms: {}.
  const clearedDraft = setManualDormAutofill(
    clearManualRoom(draft, twoDormLayout, 0, "dorm_1"),
    twoDormLayout,
    0,
    "dorm_1",
    true,
  );
  clearedDraft.shifts[0]!.rooms.dorm_1!.autofillSlots = [1];
  const clearedKey = buildManualEvaluationKey({ layout: twoDormLayout, draft: clearedDraft, operbox: [], mode: "native" });
  const clearedResult = await assembleNativeManualPlanResult({
    draft: clearedDraft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: clearedKey,
    evaluator: async () => emptyEvalResponse(),
  });
  const resolvedCleared = resolveManualMaaExport({
    result: clearedResult,
    resultOutdated: false,
    maaDraft: clearedDraft,
    currentMaa: manualScheduleToMaa(clearedDraft, twoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  const clearedDorm0 = resolvedCleared.plans[0]?.rooms.dormitory?.[0];
  assert.ok(clearedDorm0);
  assert.equal("candidates" in clearedDorm0, false);
  assert.deepEqual((clearedDorm0 as MaaRoom & { autofill_slots?: number[] }).autofill_slots, [1]);

  // 3. Control 2: unedited dorm_1 with non-empty candidates: ["丙"] does NOT backfill ["丙"] or emit candidates: [] under rooms: {}.
  const { draft: nonEmptyDraft, baseline: nonEmptyBaseline } = importDraft(makeSourceWithDorm0Candidates(["丙"]));
  const nonEmptyKey = buildManualEvaluationKey({ layout: twoDormLayout, draft: nonEmptyDraft, operbox: [], mode: "native" });
  const nonEmptyResult = await assembleNativeManualPlanResult({
    draft: nonEmptyDraft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: nonEmptyKey,
    evaluator: async () => emptyEvalResponse(),
  });
  const resolvedNonEmpty = resolveManualMaaExport({
    result: nonEmptyResult,
    resultOutdated: false,
    maaDraft: nonEmptyDraft,
    currentMaa: nonEmptyBaseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  const nonEmptyDorm0 = resolvedNonEmpty.plans[0]?.rooms.dormitory?.[0];
  assert.ok(nonEmptyDorm0);
  assert.equal("candidates" in nonEmptyDorm0, false);
});

test("R32 #4: without-layout clear-room attribution does not strip sibling room on partial draft and drops candidates after clearing & reassigning both rooms", () => {
  const twoTradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "trade_2", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { operators: ["甲"], candidates: [], autofill: false },
            { operators: ["乙"], candidates: [], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: twoTradeLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    twoTradeLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, twoTradeLayout, false), idx);

  // 1. Partial draft missing trade_1 and clearing only trade_2 keeps candidates: [] on trading[0] and drops it on trading[1].
  const partialClearedSecond = clearManualRoom(draft, twoTradeLayout, 0, "trade_2");
  delete partialClearedSecond.shifts[0]!.rooms.trade_1;
  const freshPartialProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { operators: ["甲"] },
            { skip: false, operators: [] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const exportedPartial = downloadManualMaa(
    partialClearedSecond,
    freshPartialProjection,
    true,
    false,
    undefined,
    0,
    { preserveFreshBackendCandidates: true },
  );
  const partialTrading = exportedPartial.plans[0]?.rooms.trading;
  assert.equal(partialTrading?.length, 2);
  assert.ok(partialTrading?.[0]);
  assert.ok(partialTrading?.[1]);
  assert.deepEqual(partialTrading[0].operators, ["甲"]);
  assert.equal("candidates" in partialTrading[0], true);
  assert.deepEqual(partialTrading[0].candidates, []);
  assert.deepEqual(partialTrading[1].operators, []);
  assert.equal("candidates" in partialTrading[1], false);

  // 2. Clearing both trade_1 and trade_2 then reassigning new operators drops candidates on both rooms.
  let clearedAndReassigned = clearManualRoom(
    clearManualRoom(draft, twoTradeLayout, 0, "trade_1"),
    twoTradeLayout,
    0,
    "trade_2",
  );
  clearedAndReassigned = assignManualOperator({
    draft: clearedAndReassigned,
    layout: twoTradeLayout,
    shiftIndex: 0,
    roomId: "trade_1",
    slotIndex: 0,
    operator: "丙",
  }).draft;
  clearedAndReassigned = assignManualOperator({
    draft: clearedAndReassigned,
    layout: twoTradeLayout,
    shiftIndex: 0,
    roomId: "trade_2",
    slotIndex: 0,
    operator: "丁",
  }).draft;
  const freshReassignedProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { operators: ["丙"] },
            { operators: ["丁"] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const exportedReassigned = downloadManualMaa(
    clearedAndReassigned,
    freshReassignedProjection,
    true,
    false,
    undefined,
    0,
    { preserveFreshBackendCandidates: true },
  );
  const reassignedTrading = exportedReassigned.plans[0]?.rooms.trading;
  assert.equal(reassignedTrading?.length, 2);
  assert.ok(reassignedTrading?.[0]);
  assert.ok(reassignedTrading?.[1]);
  assert.deepEqual(reassignedTrading[0].operators, ["丙"]);
  assert.deepEqual(reassignedTrading[1].operators, ["丁"]);
  assert.equal("candidates" in reassignedTrading[0], false);
  assert.equal("candidates" in reassignedTrading[1], false);
});

test("R33 #1: skipped room cannot re-introduce a dorm-locked operator after initial lock validation in no-maaImport export", () => {
  const oneTradeOneDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const makeDraft = (tradeOperators: string[], skipInSource: boolean) => {
    const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), oneTradeOneDormLayout, []);
    draft.dormLocks = ["乙"];
    draft.shifts[0]!.rooms.dorm_1 = { operators: ["乙", null, null, null, null], autofill: false };
    draft.shifts[1]!.rooms.dorm_1 = { operators: ["甲", null, null, null, null], autofill: false };
    draft.shifts[1]!.rooms.trade_1 = {
      operators: [tradeOperators[0] ?? null, null, null],
      ...(skipInSource
        ? { maaSource: { primary: [tradeOperators[0] ?? null, null, null], operators: tradeOperators, skip: true, kind: "trading", roomIndex: 0 } }
        : {}),
    };
    return draft;
  };
  const staleSkippedProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["乙"], autofill: false }] } },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["甲"], autofill: false }],
          trading: [{ operators: ["丙"], skip: true }],
        },
      },
    ],
  }));

  // 1. Draft keeps locked operator 乙 with maaSource.skip: true while projection has ["丙"], skip: true.
  const lockedSkippedDraft = makeDraft(["乙"], true);
  assert.throws(
    () => downloadManualMaa(lockedSkippedDraft, structuredClone(staleSkippedProjection), true, false, oneTradeOneDormLayout),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1
      && error.details.kind === "trading"
      && Boolean(error.details.operators?.includes("乙")),
  );
  assert.throws(
    () => downloadManualMaa(lockedSkippedDraft, structuredClone(staleSkippedProjection)),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1
      && error.details.kind === "trading"
      && Boolean(error.details.operators?.includes("乙")),
  );

  // 2. Activating a stale skip: true room whose draft assigns locked operator 乙 also blocks export.
  const lockedActivatedDraft = makeDraft(["乙"], false);
  assert.throws(
    () => downloadManualMaa(lockedActivatedDraft, structuredClone(staleSkippedProjection), true, false, oneTradeOneDormLayout),
    (error: unknown) => error instanceof MaaExportError
      && error.code === "MAA_UNMATCHED_DORM_LOCK"
      && error.details.shiftIndex === 1
      && error.details.kind === "trading"
      && Boolean(error.details.operators?.includes("乙")),
  );

  // 3. Control: non-locked replacement ["丙"] succeeds when stale projection had ["乙"], skip: true.
  const staleWithLockedProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { dormitory: [{ operators: ["乙"], autofill: false }] } },
      {
        name: "班次 2",
        duration: 720,
        rooms: {
          dormitory: [{ operators: ["甲"], autofill: false }],
          trading: [{ operators: ["乙"], skip: true }],
        },
      },
    ],
  }));
  const cleanDraft = makeDraft(["丙"], true);
  const cleanExport = downloadManualMaa(cleanDraft, structuredClone(staleWithLockedProjection), true, false, oneTradeOneDormLayout);
  assert.deepEqual(cleanExport.plans[1]?.rooms.trading?.[0]?.operators, ["丙"]);
});

test("R33 #2: fresh response omitting recycle preserves unedited valid operator groups while stripping stale candidates", async () => {
  const layoutWithRecycle: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "recycling_station", kind: "recycle", level: 2 },
    ],
  };
  const makeGroupSource = (candidates?: string[]) => parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        groups: [
          { name: "G1", operators: ["甲"] },
          { name: "G2", operators: ["乙"] },
        ],
        rooms: {
          recycle: [
            {
              operators: ["G1", "G2"],
              use_operator_groups: true,
              ...(candidates !== undefined ? { candidates } : {}),
            },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const importGroupDraft = (source: ReturnType<typeof parseMaaScheduleText>) => {
    const idx: number[] = [];
    const draft = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout: layoutWithRecycle,
        maa: normalizeMaaScheduleForManualImport(source, idx),
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      layoutWithRecycle,
      [],
      true,
    );
    const baseline = manualScheduleToMaa(draft, layoutWithRecycle, false);
    draft.maaImport = rememberMaaImport(source, baseline, idx);
    return { draft, baseline };
  };
  const makeFreshGroupResponse = (
    rooms: ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"],
    groups: ManualEvaluateResponse["maa_plan"]["plans"][number]["groups"] = [
      { name: "G1", operators: ["甲"] },
      { name: "G2", operators: ["乙"] },
    ],
  ): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: [],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        { name: "班次 1", duration: 720, groups, Fiammetta: { enable: false, order: "pre", target: "" }, rooms },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  // 1. Unedited recycle with stale candidates ["丙"] preserves ["G1", "G2"] + use_operator_groups: true and strips ["丙"].
  const { draft: staleCandDraft, baseline: staleCandBaseline } = importGroupDraft(makeGroupSource(["丙"]));
  const staleCandKey = buildManualEvaluationKey({ layout: layoutWithRecycle, draft: staleCandDraft, operbox: [], mode: "native" });
  for (const freshRooms of [{ recycle: [] }, {}] as ManualEvaluateResponse["maa_plan"]["plans"][number]["rooms"][]) {
    const freshResult = await assembleNativeManualPlanResult({
      draft: staleCandDraft,
      layout: layoutWithRecycle,
      operbox: [],
      evaluationKey: staleCandKey,
      evaluator: async () => makeFreshGroupResponse(freshRooms),
    });
    const resolved = resolveManualMaaExport({
      result: freshResult,
      resultOutdated: false,
      maaDraft: staleCandDraft,
      currentMaa: staleCandBaseline,
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
      layout: layoutWithRecycle,
    });
    const recycleRoom = resolved.plans[0]?.rooms.recycle?.[0];
    assert.ok(recycleRoom);
    assert.deepEqual(recycleRoom.operators, ["G1", "G2"]);
    assert.equal(recycleRoom.use_operator_groups, true);
    assert.equal("candidates" in recycleRoom, false);
    assert.deepEqual(resolved.plans[0]?.groups, [
      { name: "G1", operators: ["甲"] },
      { name: "G2", operators: ["乙"] },
    ]);
  }

  // 2. Unedited recycle with explicit candidates: [] preserves both group reference and candidates: [].
  const { draft: emptyCandDraft, baseline: emptyCandBaseline } = importGroupDraft(makeGroupSource([]));
  const emptyCandKey = buildManualEvaluationKey({ layout: layoutWithRecycle, draft: emptyCandDraft, operbox: [], mode: "native" });
  const emptyCandResult = await assembleNativeManualPlanResult({
    draft: emptyCandDraft,
    layout: layoutWithRecycle,
    operbox: [],
    evaluationKey: emptyCandKey,
    evaluator: async () => makeFreshGroupResponse({}),
  });
  const resolvedEmptyCand = resolveManualMaaExport({
    result: emptyCandResult,
    resultOutdated: false,
    maaDraft: emptyCandDraft,
    currentMaa: emptyCandBaseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  const emptyCandRecycle = resolvedEmptyCand.plans[0]?.rooms.recycle?.[0];
  assert.ok(emptyCandRecycle);
  assert.deepEqual(emptyCandRecycle.operators, ["G1", "G2"]);
  assert.equal(emptyCandRecycle.use_operator_groups, true);
  assert.deepEqual(emptyCandRecycle.candidates, []);

  // 3. Control: when G2 conflicts with a dorm lock on 乙, export falls back to concrete ["甲"] without use_operator_groups.
  const lockedGroupDraft = structuredClone(staleCandDraft);
  lockedGroupDraft.shifts[0]!.rooms.dorm_1 = { operators: ["乙", null, null, null, null], autofill: false };
  lockedGroupDraft.dormLocks = ["0:乙"];
  const lockedBaseline = manualScheduleToMaa(lockedGroupDraft, layoutWithRecycle, false);
  const lockedKey = buildManualEvaluationKey({ layout: layoutWithRecycle, draft: lockedGroupDraft, operbox: [], mode: "native" });
  const lockedResult = await assembleNativeManualPlanResult({
    draft: lockedGroupDraft,
    layout: layoutWithRecycle,
    operbox: [],
    evaluationKey: lockedKey,
    evaluator: async () => makeFreshGroupResponse({ dormitory: [{ operators: ["乙"], autofill: false, skip: false, sort: true }] }),
  });
  const resolvedLocked = resolveManualMaaExport({
    result: lockedResult,
    resultOutdated: false,
    maaDraft: lockedGroupDraft,
    currentMaa: lockedBaseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  const lockedRecycle = resolvedLocked.plans[0]?.rooms.recycle?.[0];
  assert.ok(lockedRecycle);
  assert.deepEqual(lockedRecycle.operators, ["甲"]);
  assert.equal("use_operator_groups" in lockedRecycle, false);

  // 4. Control: when fresh response drops G2 from groups, export degrades to concrete ["甲"] without dangling group refs.
  const droppedGroupResult = await assembleNativeManualPlanResult({
    draft: staleCandDraft,
    layout: layoutWithRecycle,
    operbox: [],
    evaluationKey: staleCandKey,
    evaluator: async () => makeFreshGroupResponse({}, [{ name: "G1", operators: ["甲"] }]),
  });
  const resolvedDroppedGroup = resolveManualMaaExport({
    result: droppedGroupResult,
    resultOutdated: false,
    maaDraft: staleCandDraft,
    currentMaa: staleCandBaseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  const droppedRecycle = resolvedDroppedGroup.plans[0]?.rooms.recycle?.[0];
  assert.ok(droppedRecycle);
  assert.deepEqual(droppedRecycle.operators, ["甲"]);
  assert.equal("use_operator_groups" in droppedRecycle, false);

  // 5. Control: when user reassigns recycle in draft, export uses concrete ["丁"] without use_operator_groups.
  const editedDraft = assignManualOperator({
    draft: staleCandDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: "recycling_station",
    slotIndex: 0,
    operator: "丁",
  }).draft;
  const editedKey = buildManualEvaluationKey({ layout: layoutWithRecycle, draft: editedDraft, operbox: [], mode: "native" });
  const editedResult = await assembleNativeManualPlanResult({
    draft: editedDraft,
    layout: layoutWithRecycle,
    operbox: [],
    evaluationKey: editedKey,
    evaluator: async () => makeFreshGroupResponse({}),
  });
  const resolvedEdited = resolveManualMaaExport({
    result: editedResult,
    resultOutdated: false,
    maaDraft: editedDraft,
    currentMaa: manualScheduleToMaa(editedDraft, layoutWithRecycle, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  const editedRecycle = resolvedEdited.plans[0]?.rooms.recycle?.[0];
  assert.ok(editedRecycle);
  assert.deepEqual(editedRecycle.operators, ["丁"]);
  assert.equal("use_operator_groups" in editedRecycle, false);
});

test("R33 #3: without-layout attribution does not infer room index from ID suffix when layout order is [trade_2, trade_1]", () => {
  const reversedTwoTradeLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "trade_2", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const source = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { operators: ["甲"], candidates: [], autofill: false },
            { operators: ["乙"], candidates: [], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idx: number[] = [];
  const draft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: reversedTwoTradeLayout,
      maa: normalizeMaaScheduleForManualImport(source, idx),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    reversedTwoTradeLayout,
    [],
    true,
  );
  draft.maaImport = rememberMaaImport(source, manualScheduleToMaa(draft, reversedTwoTradeLayout, false), idx);

  // Clear trade_2 (actually trading[0]) and drop trade_1 (trading[1]) from partial draft.
  const partialClearedFirst = clearManualRoom(draft, reversedTwoTradeLayout, 0, "trade_2");
  delete partialClearedFirst.shifts[0]!.rooms.trade_1;
  const freshReversedProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { skip: false, operators: [] },
            { operators: ["乙"] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const exportedPartial = downloadManualMaa(
    partialClearedFirst,
    freshReversedProjection,
    true,
    false,
    undefined,
    0,
    { preserveFreshBackendCandidates: true },
  );
  const partialTrading = exportedPartial.plans[0]?.rooms.trading;
  assert.equal(partialTrading?.length, 2);
  assert.ok(partialTrading?.[0]);
  assert.ok(partialTrading?.[1]);
  assert.deepEqual(partialTrading[0].operators, []);
  assert.equal("candidates" in partialTrading[0], false);
  assert.deepEqual(partialTrading[1].operators, ["乙"]);
  assert.equal("candidates" in partialTrading[1], true);
  assert.deepEqual(partialTrading[1].candidates, []);

  // Ambiguous control: when both trading rooms are empty and trade_1 is omitted, trade_2 suffix must not strip trading[1].
  const emptySource = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { operators: [], candidates: [], autofill: false },
            { operators: [], candidates: [], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const idxEmpty: number[] = [];
  const emptyDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: reversedTwoTradeLayout,
      maa: normalizeMaaScheduleForManualImport(emptySource, idxEmpty),
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    reversedTwoTradeLayout,
    [],
    true,
  );
  emptyDraft.maaImport = rememberMaaImport(emptySource, manualScheduleToMaa(emptyDraft, reversedTwoTradeLayout, false), idxEmpty);
  const ambiguousPartial = clearManualRoom(emptyDraft, reversedTwoTradeLayout, 0, "trade_2");
  delete ambiguousPartial.shifts[0]!.rooms.trade_1;
  const freshBothEmptyProjection = parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          trading: [
            { skip: false, operators: [] },
            { skip: false, operators: [] },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const exportedAmbiguous = downloadManualMaa(
    ambiguousPartial,
    freshBothEmptyProjection,
    true,
    false,
    undefined,
    0,
    { preserveFreshBackendCandidates: true },
  );
  const ambiguousTrading = exportedAmbiguous.plans[0]?.rooms.trading;
  assert.equal(ambiguousTrading?.length, 2);
  assert.deepEqual(ambiguousTrading?.[1]?.candidates, []);
});

test("R33 #4: unedited empty preceding skipped dorm without autofill_slots preserves explicit candidates: [] under fresh rooms: {} without backfilling non-empty candidates", async () => {
  const twoDormLayout: BaseBlueprint = {
    ...structuredClone(layout),
    template: "243",
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "dorm_1", kind: "dormitory", level: 5, dorm_beds: 5 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  const makeSourceWithDorm0Candidates = (candidates: string[]) => parseMaaScheduleText(JSON.stringify({
    plans: [
      {
        name: "班次 1",
        duration: 720,
        rooms: {
          dormitory: [
            { skip: true, operators: [], candidates, autofill: true },
            { operators: ["乙"], autofill: false },
          ],
        },
      },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const importDraft = (source: ReturnType<typeof parseMaaScheduleText>) => {
    const idx: number[] = [];
    const draft = reconcileManualScheduleDraft(
      createManualScheduleDraftFromCalculator({
        layout: twoDormLayout,
        maa: normalizeMaaScheduleForManualImport(source, idx),
        fallbackDurations: [],
        fiammettaEnabled: false,
        preferMaaTiming: true,
        preserveExternalOperators: true,
      }),
      twoDormLayout,
      [],
      true,
    );
    draft.dormLocks = ["0:乙"];
    const baseline = manualScheduleToMaa(draft, twoDormLayout, false);
    draft.maaImport = rememberMaaImport(source, baseline, idx);
    return { draft, baseline };
  };
  const emptyEvalResponse = (): ManualEvaluateResponse => ({
    mode: "schedule",
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
    effective_dorm_locks: ["0:0:乙"],
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · 243",
      plans: [
        { name: "班次 1", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
        { name: "班次 2", duration: 720, Fiammetta: { enable: false, order: "pre", target: "" }, rooms: {} },
      ],
    },
    rooms_by_shift: [[], []],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      { index: 1, duration_hours: 12, trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    ],
    warnings: [],
  });

  // 1. Unedited dorm_1 with skip: true, operators: [], candidates: [] (no autofill_slots) preserves skip: true and candidates: [].
  const { draft, baseline } = importDraft(makeSourceWithDorm0Candidates([]));
  const evalKey = buildManualEvaluationKey({ layout: twoDormLayout, draft, operbox: [], mode: "native" });
  const freshResult = await assembleNativeManualPlanResult({
    draft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: evalKey,
    evaluator: async () => emptyEvalResponse(),
  });
  const resolved = resolveManualMaaExport({
    result: freshResult,
    resultOutdated: false,
    maaDraft: draft,
    currentMaa: baseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  assert.equal(resolved.plans[0]?.rooms.dormitory?.length, 2);
  const dorm0 = resolved.plans[0]?.rooms.dormitory?.[0];
  const dorm1 = resolved.plans[0]?.rooms.dormitory?.[1];
  assert.ok(dorm0);
  assert.ok(dorm1);
  assert.equal(dorm0.skip, true);
  assert.equal("candidates" in dorm0, true);
  assert.deepEqual(dorm0.candidates, []);
  assert.deepEqual(dorm0.operators, []);
  assert.deepEqual(dorm1.operators, ["乙"]);

  // 2. Control 1: cleared dorm_1 without autofill_slots drops candidates under rooms: {}.
  const clearedDraft = clearManualRoom(draft, twoDormLayout, 0, "dorm_1");
  const clearedKey = buildManualEvaluationKey({ layout: twoDormLayout, draft: clearedDraft, operbox: [], mode: "native" });
  const clearedResult = await assembleNativeManualPlanResult({
    draft: clearedDraft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: clearedKey,
    evaluator: async () => emptyEvalResponse(),
  });
  const resolvedCleared = resolveManualMaaExport({
    result: clearedResult,
    resultOutdated: false,
    maaDraft: clearedDraft,
    currentMaa: manualScheduleToMaa(clearedDraft, twoDormLayout, false),
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  const clearedDorm0 = resolvedCleared.plans[0]?.rooms.dormitory?.[0];
  assert.ok(clearedDorm0);
  assert.equal("candidates" in clearedDorm0, false);

  // 3. Control 2: unedited dorm_1 with non-empty candidates: ["丙"] (no autofill_slots) does NOT backfill ["丙"] or emit candidates: [].
  const { draft: nonEmptyDraft, baseline: nonEmptyBaseline } = importDraft(makeSourceWithDorm0Candidates(["丙"]));
  const nonEmptyKey = buildManualEvaluationKey({ layout: twoDormLayout, draft: nonEmptyDraft, operbox: [], mode: "native" });
  const nonEmptyResult = await assembleNativeManualPlanResult({
    draft: nonEmptyDraft,
    layout: twoDormLayout,
    operbox: [],
    evaluationKey: nonEmptyKey,
    evaluator: async () => emptyEvalResponse(),
  });
  const resolvedNonEmpty = resolveManualMaaExport({
    result: nonEmptyResult,
    resultOutdated: false,
    maaDraft: nonEmptyDraft,
    currentMaa: nonEmptyBaseline,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: twoDormLayout,
  });
  const nonEmptyDorm0 = resolvedNonEmpty.plans[0]?.rooms.dormitory?.[0];
  assert.ok(nonEmptyDorm0);
  assert.equal("candidates" in nonEmptyDorm0, false);
});

test("#830 & #822: single 24h timed MAA plan keeps 1 shift [24] and legacyMaaShiftHours parses Shift/本班 titles", () => {
  const normalizedFullDay = normalizeMaaScheduleForManualImport(parseMaaScheduleText(JSON.stringify({
    plans: [
      { period: [["00:00", "23:59"]], rooms: { control: [{ operators: ["阿米娅"] }] } },
    ],
  })));
  const fullDayDraft = createManualScheduleDraftFromCalculator({
    layout,
    maa: normalizedFullDay,
    fallbackDurations: [12, 6, 6],
    fiammettaEnabled: false,
    preferMaaTiming: true,
  });
  assert.deepEqual(fullDayDraft.shifts.map(shift => shift.durationHours), [24]);

  const legacyMaa = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "Shift 1 · 16h", rooms: { control: [{ operators: ["阿米娅"] }] } },
      { name: "第二班", description: "本班 8 小时", rooms: { control: [{ operators: ["凯尔希"] }] } },
    ],
  }));
  const legacyDraft = createManualScheduleDraftFromCalculator({
    layout,
    maa: legacyMaa,
    fallbackDurations: [],
    fiammettaEnabled: false,
    preferMaaTiming: true,
  });
  assert.deepEqual(legacyDraft.shifts.map(shift => shift.durationHours), [16, 8]);
});
