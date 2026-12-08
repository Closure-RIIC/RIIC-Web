import assert from "node:assert/strict";
import test from "node:test";
import { manualEditableRooms, RECYCLING_ROOM, RECYCLING_ROOM_ID, recyclingRoom, withRecyclingRoom, withRecyclingRoomInLayout } from "./recycling-room.ts";
import {
  assignManualOperator,
  buildScheduleExportShiftsInput,
  clearManualRoom,
  createManualScheduleDraft,
  createManualScheduleDraftFromScheduleModel,
  findManualOperatorConflict,
  loadManualScheduleDraft,
  manualRoomCapacity,
  persistManualScheduleDraft,
  reconcileManualScheduleDraft,
} from "./manual-schedule.ts";
import { buildManualEvaluateRequest, buildManualExportRequest, mapManualEvaluateResponseToResult } from "./manual-plan-result.ts";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import type { ContractScheduleModel, ManualEvaluateResponse } from "@riic/contracts/solver-http";

const layoutWithoutRecycle: BaseBlueprint = { template: "test", drone_cap: 200, scenario: {}, rooms: [
  { id: "control", kind: "control_center", level: 5 },
  { id: "training_room", kind: "training_room", level: 3 },
] };

const layoutWithRecycle: BaseBlueprint = {
  ...layoutWithoutRecycle,
  rooms: [...layoutWithoutRecycle.rooms, recyclingRoom(3)],
};

function makeRecycleSchedule(slots: Array<{ operator?: string | null }>): ContractScheduleModel {
  return {
    profile_key: "main_backup_12_12",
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
    shifts: [
      {
        index: 0,
        duration_hours: 12,
        efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        events: {},
        rooms: [{ room_id: RECYCLING_ROOM_ID, facility: "recycle", level: 3, slots }],
      },
      {
        index: 1,
        duration_hours: 12,
        efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        events: {},
        rooms: [],
      },
    ],
  };
}

test("recycling assignments retain two slots through storage and export DTO without changing solver layouts", () => {
  const original = JSON.stringify(layoutWithRecycle);
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft(), layoutWithRecycle);
  assert.equal(manualRoomCapacity(RECYCLING_ROOM), 2);
  draft = assignManualOperator({ draft, layout: layoutWithRecycle, shiftIndex: 0, roomId: RECYCLING_ROOM_ID, slotIndex: 1, operator: "阿米娅" }).draft;
  assert.deepEqual(draft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, "阿米娅"]);
  assert.equal(assignManualOperator({ draft, layout: layoutWithRecycle, shiftIndex: 0, roomId: RECYCLING_ROOM_ID, slotIndex: 2, operator: "陈" }).draft, draft);
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  persistManualScheduleDraft(storage, draft);
  const loaded = loadManualScheduleDraft(storage);
  assert.ok(loaded);
  const restored = reconcileManualScheduleDraft(loaded, layoutWithRecycle);
  assert.deepEqual(restored.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, "阿米娅"]);
  const preEvalReq = buildManualExportRequest({
    result: null,
    resultOutdated: true,
    draft: restored,
    layout: layoutWithRecycle,
    targetFormat: "maa",
    options: { strict_operator_order: true, allow_replacement_sort: false },
  });
  assert.deepEqual(
    preEvalReq.shifts[0]?.rooms?.find((room) => room.room_id === RECYCLING_ROOM_ID)?.slots,
    [{ operator: null }, { operator: "阿米娅" }],
  );

  const backendResponse: ManualEvaluateResponse = {
    contract_version: 2,
    mode: "schedule",
    elapsed_ms: 1,
    schedule: makeRecycleSchedule([{ operator: null }, { operator: "阿米娅" }]),
    warnings: [],
  };
  const evaluated = mapManualEvaluateResponseToResult({ layout: layoutWithRecycle, response: backendResponse, evaluationKey: "recycle-k" });
  const postEvalReq = buildManualExportRequest({
    result: evaluated,
    resultOutdated: false,
    draft: restored,
    layout: layoutWithRecycle,
    targetFormat: "maa",
    options: { strict_operator_order: true, allow_replacement_sort: false },
  });
  assert.deepEqual(
    postEvalReq.shifts[0]?.rooms?.find((room) => room.room_id === RECYCLING_ROOM_ID)?.slots,
    [{ operator: null }, { operator: "阿米娅" }],
  );
  assert.equal(JSON.stringify(layoutWithRecycle), original);
});

test("recycling export DTO respects emptyRecycle and preserves imported sparse slots cleanly", () => {
  const emptyDraft = reconcileManualScheduleDraft(createManualScheduleDraft(), layoutWithRecycle);
  emptyDraft.shifts[0]!.emptyRecycle = true;
  const emptyShifts = buildScheduleExportShiftsInput(emptyDraft, layoutWithRecycle);
  assert.equal(emptyShifts[0]?.empty_recycle, true);

  const importedSchedule = makeRecycleSchedule([{ operator: null }, { operator: "阿米娅" }]);
  importedSchedule.shifts[0]!.rooms[0]!.candidates = ["银灰"];
  importedSchedule.shifts[0]!.rooms[0]!.skip = true;
  const sparseDraft = reconcileManualScheduleDraft(
    {
      ...createManualScheduleDraftFromScheduleModel({
        layout: layoutWithRecycle,
        schedule: importedSchedule,
        fiammettaEnabled: false,
        preserveExternalOperators: true,
      }),
      importContext: {
        plans: [{
          name: "班次 1",
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: { recycle: [{ operators: [null, "阿米娅"], candidates: ["银灰"], skip: true }] },
        }],
      },
    },
    layoutWithRecycle,
    [],
    true,
  );
  assert.deepEqual(sparseDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, "阿米娅"]);
  assert.deepEqual(sparseDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.candidates, ["银灰"]);
  assert.equal(sparseDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.skip, true);

  const exportedRecycle = buildScheduleExportShiftsInput(sparseDraft, layoutWithRecycle)[0]?.rooms?.find((room) => room.room_id === RECYCLING_ROOM_ID);
  assert.deepEqual(exportedRecycle?.slots, [{ operator: null }, { operator: "阿米娅" }]);
  assert.deepEqual(exportedRecycle?.candidates, ["银灰"]);
  assert.equal(exportedRecycle?.skip, true);

  const clearedDraft = clearManualRoom(sparseDraft, layoutWithRecycle, 0, RECYCLING_ROOM_ID);
  assert.deepEqual(clearedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, null]);
  assert.equal(clearedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.candidates, undefined);
  assert.equal(clearedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.skip, undefined);

  const reassignedDraft = assignManualOperator({
    draft: clearedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: RECYCLING_ROOM_ID,
    slotIndex: 1,
    operator: "阿米娅",
  }).draft;
  const evalReq = buildManualEvaluateRequest({
    draft: reassignedDraft,
    layout: layoutWithRecycle,
    operbox: [],
    mode: "schedule",
  });
  const evalRecycle = evalReq.shifts[0]?.rooms?.find((room) => room.room_id === RECYCLING_ROOM_ID);
  assert.deepEqual(evalRecycle?.slots, [{ operator: null }, { operator: "阿米娅" }]);
  assert.deepEqual(evalRecycle?.candidates, []);
  assert.equal(evalRecycle?.skip, false);
  assert.equal(evalRecycle?.use_groups, false);
});

test("recycling participates in same-shift conflicts and clearing without affecting other shifts", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft(), layoutWithRecycle);
  draft = assignManualOperator({ draft, layout: layoutWithRecycle, shiftIndex: 0, roomId: "control", slotIndex: 0, operator: "阿米娅" }).draft;
  const request = { draft, layout: layoutWithRecycle, shiftIndex: 0, roomId: RECYCLING_ROOM_ID, slotIndex: 0, operator: "阿米娅" };
  const denied = assignManualOperator(request);
  assert.equal(denied.draft, draft);
  assert.equal(denied.conflict?.roomId, "control");
  const moved = assignManualOperator({ ...request, moveExisting: true }).draft;
  assert.equal(moved.shifts[0]!.rooms.control!.operators[0], null);
  assert.equal(findManualOperatorConflict(moved.shifts[0]!, "阿米娅", "control", 0)?.roomId, RECYCLING_ROOM_ID);
  assert.deepEqual(clearManualRoom(moved, layoutWithRecycle, 0, RECYCLING_ROOM_ID).shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, null]);
  assert.deepEqual(moved.shifts[1], draft.shifts[1]);
});

test("layouts without a recycle room do not inject a virtual recycling room on edit or export", () => {
  assert.deepEqual(manualEditableRooms(layoutWithoutRecycle), layoutWithoutRecycle.rooms);
  assert.equal(manualEditableRooms(layoutWithoutRecycle).some((room) => room.kind === "recycle"), false);
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft(), layoutWithoutRecycle);
  assert.equal(draft.shifts[0]!.rooms[RECYCLING_ROOM_ID], undefined);
  const assigned = assignManualOperator({
    draft,
    layout: layoutWithoutRecycle,
    shiftIndex: 0,
    roomId: RECYCLING_ROOM_ID,
    slotIndex: 0,
    operator: "阿米娅",
  });
  assert.equal(assigned.draft, draft);
  assert.equal(assigned.conflict, null);
  assert.equal(assigned.draft.shifts[0]!.rooms[RECYCLING_ROOM_ID], undefined);
  assert.equal(
    buildScheduleExportShiftsInput(assigned.draft, layoutWithoutRecycle)[0]?.rooms?.some((room) => room.facility === "recycle"),
    false,
  );
});

test("the display helper keeps empty states and existing recycling assignments intact", () => {
  assert.deepEqual(withRecyclingRoom([]), []);
  const row = { key: "control", roomId: "control", group: "control" as const, groupLabel: "控制中枢", title: "控制中枢", index: 0, operators: [], operatorSlots: [], autofill: false, rule: "", suspicious: false };
  const rows = withRecyclingRoom([row]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.roomId, "recycle");
  assert.equal(rows[1]!.level, 3);
  assert.equal(withRecyclingRoom(rows), rows);
});

test("the recycling room level stays within its level one through three range", () => {
  for (const [input, expected] of [[0, 1], [2, 2], [4, 3]]) {
    assert.equal(recyclingRoom(input).level, expected);
    assert.deepEqual(withRecyclingRoomInLayout(layoutWithoutRecycle, input).rooms.at(-1), {
      id: "recycle", kind: "recycle", level: expected,
    });
  }
  const row = { key: "control", roomId: "control", group: "control" as const, groupLabel: "控制中枢", title: "控制中枢", index: 0, operators: [], operatorSlots: [], autofill: false, rule: "", suspicious: false };
  assert.equal(withRecyclingRoom([row], 2)[1]?.level, 2);
});

test("normalizing a legacy or incomplete layout keeps the saved recycle assignment", () => {
  const legacyLayout: BaseBlueprint = {
    ...layoutWithoutRecycle,
    rooms: [...layoutWithoutRecycle.rooms, { id: "recycling_station", kind: "recycle", level: 2 }],
  };
  const draft = createManualScheduleDraft([24]);
  const assignment = { operators: [null, "阿米娅"], candidates: ["杜宾"], skip: true };
  draft.shifts[0]!.rooms.recycling_station = assignment;
  draft.shifts[0]!.rooms.control = { operators: ["银灰", null, null, null, null] };
  const restored = loadManualScheduleDraft({ getItem: () => JSON.stringify(draft), setItem: () => {} });
  assert.ok(restored);

  for (const [original, level] of [[legacyLayout, 2], [layoutWithoutRecycle, 3]] as const) {
    const normalized = withRecyclingRoomInLayout(original);
    assert.deepEqual(normalized.rooms, [...layoutWithoutRecycle.rooms, { id: "recycle", kind: "recycle", level }]);
    assert.deepEqual(withRecyclingRoomInLayout(normalized), normalized);
    const reconciled = reconcileManualScheduleDraft(restored, normalized);
    assert.deepEqual(reconciled.shifts[0]!.rooms.recycle, assignment);
    assert.deepEqual(reconciled.shifts[0]!.rooms.control, draft.shifts[0]!.rooms.control);
    assert.equal(reconciled.shifts[0]!.rooms.recycling_station, undefined);
  }
});
