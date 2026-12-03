import assert from "node:assert/strict";
import test from "node:test";
import { manualEditableRooms, RECYCLING_ROOM, RECYCLING_ROOM_ID, recyclingRoom, withRecyclingRoom } from "./recycling-room.ts";
import { assignManualOperator, clearManualRoom, createManualScheduleDraft, createManualScheduleDraftFromCalculator, findManualOperatorConflict, loadManualScheduleDraft, manualRoomCapacity, manualScheduleToMaa, normalizeMaaScheduleForManualImport, parseMaaScheduleText, persistManualScheduleDraft, reconcileManualScheduleDraft } from "./manual-schedule.ts";
import { downloadManualMaa, rememberMaaImport } from "./maa-import-export.ts";
import { buildManualEvaluateRequest, mapManualEvaluateResponseToResult, resolveManualMaaExport } from "./manual-plan-result.ts";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import type { ManualEvaluateResponse } from "@riic/contracts/solver-http";

const layoutWithoutRecycle: BaseBlueprint = { template: "test", drone_cap: 200, scenario: {}, rooms: [
  { id: "control", kind: "control_center", level: 5 },
  { id: "training_room", kind: "training_room", level: 3 },
] };

const layoutWithRecycle: BaseBlueprint = {
  ...layoutWithoutRecycle,
  rooms: [...layoutWithoutRecycle.rooms, recyclingRoom(3)],
};

test("recycling assignments retain two slots through storage and MAA export without changing solver layouts", () => {
  const original = JSON.stringify(layoutWithRecycle);
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft(), layoutWithRecycle);
  assert.equal(manualScheduleToMaa(draft, layoutWithRecycle, false).plans[0]?.rooms.recycle, undefined);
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
  const localMaa = manualScheduleToMaa(restored, layoutWithRecycle, false);
  assert.deepEqual(localMaa.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  const preEvalExport = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: restored,
    currentMaa: localMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  assert.deepEqual(preEvalExport.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);

  const backendResponse: ManualEvaluateResponse = {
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
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · test",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            recycle: [{ operators: ["阿米娅"], sort: true, autofill: false }],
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
  const evaluated = mapManualEvaluateResponseToResult({ layout: layoutWithRecycle, response: backendResponse, evaluationKey: "recycle-k" });
  const postEvalExport = resolveManualMaaExport({
    result: evaluated,
    resultOutdated: false,
    maaDraft: restored,
    currentMaa: localMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  assert.deepEqual(postEvalExport.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  assert.equal(postEvalExport.plans[0]?.rooms.recycle?.[0]?.skip, undefined);
  assert.equal(preEvalExport.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.deepEqual(
    postEvalExport.plans[0]?.rooms.recycle,
    preEvalExport.plans[0]?.rooms.recycle?.map((room) => Object.fromEntries(
      Object.entries(room).filter(([key]) => key !== "skip"),
    )),
  );
  assert.equal(JSON.stringify(layoutWithRecycle), original);
});

test("recycling MAA export respects emptyRecycle and preserves untouched imported slots while compacting reassigned ones", () => {
  const emptyDraft = reconcileManualScheduleDraft(createManualScheduleDraft(), layoutWithRecycle);
  emptyDraft.shifts[0]!.emptyRecycle = true;
  assert.deepEqual(manualScheduleToMaa(emptyDraft, layoutWithRecycle, false).plans[0]?.rooms.recycle, []);

  const sparseSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { recycle: [{ operators: [null, "阿米娅"] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const sparseIndexes: number[] = [];
  const sparseNorm = normalizeMaaScheduleForManualImport(sparseSource, sparseIndexes);
  const sparseDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: sparseNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  sparseDraft.maaImport = rememberMaaImport(sparseSource, manualScheduleToMaa(sparseDraft, layoutWithRecycle, false), sparseIndexes);
  assert.deepEqual(sparseDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, "阿米娅"]);
  assert.deepEqual(
    manualScheduleToMaa(sparseDraft, layoutWithRecycle, false).plans[0]?.rooms.recycle?.[0]?.operators,
    [null, "阿米娅"],
  );

  const importedNamedSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { recycle: [{ operators: ["银灰"] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const namedIndexes: number[] = [];
  const namedNorm = normalizeMaaScheduleForManualImport(importedNamedSource, namedIndexes);
  let reassignedDraft = reconcileManualScheduleDraft(
    createManualScheduleDraftFromCalculator({
      layout: layoutWithRecycle,
      maa: namedNorm,
      fallbackDurations: [],
      fiammettaEnabled: false,
      preferMaaTiming: true,
      preserveExternalOperators: true,
    }),
    layoutWithRecycle,
    [],
    true,
  );
  reassignedDraft.maaImport = rememberMaaImport(
    importedNamedSource,
    manualScheduleToMaa(reassignedDraft, layoutWithRecycle, false),
    namedIndexes,
  );
  reassignedDraft = assignManualOperator({
    draft: reassignedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: RECYCLING_ROOM_ID,
    slotIndex: 0,
    operator: null,
  }).draft;
  reassignedDraft = assignManualOperator({
    draft: reassignedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: RECYCLING_ROOM_ID,
    slotIndex: 1,
    operator: "阿米娅",
  }).draft;
  assert.deepEqual(reassignedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, "阿米娅"]);
  assert.deepEqual(
    manualScheduleToMaa(reassignedDraft, layoutWithRecycle, false).plans[0]?.rooms.recycle?.[0]?.operators,
    ["阿米娅"],
  );
});

test("R17 #2: clearing imported sparse recycle and reassigning original operator to slot 2 preserves sparse operators before and after evaluation without resurrecting candidates or skip", () => {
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
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(sparseMetaSource, indexes);
  const importedDraft = reconcileManualScheduleDraft(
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
  importedDraft.maaImport = rememberMaaImport(
    sparseMetaSource,
    manualScheduleToMaa(importedDraft, layoutWithRecycle, false),
    indexes,
  );

  // 1. Clear room (drops maaSource / candidates / skip) and verify empty state does not resurrect.
  const clearedDraft = clearManualRoom(importedDraft, layoutWithRecycle, 0, RECYCLING_ROOM_ID);
  assert.deepEqual(clearedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, null]);
  assert.equal(clearedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.maaSource, undefined);
  assert.equal(manualScheduleToMaa(clearedDraft, layoutWithRecycle, false).plans[0]?.rooms.recycle, undefined);

  // 2. Reassign 阿米娅 back to slot 1 ([null, "阿米娅"]).
  const reassignedSameSlot = assignManualOperator({
    draft: clearedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: RECYCLING_ROOM_ID,
    slotIndex: 1,
    operator: "阿米娅",
  }).draft;
  assert.deepEqual(reassignedSameSlot.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators, [null, "阿米娅"]);

  const evalReq = buildManualEvaluateRequest({
    draft: reassignedSameSlot,
    layout: layoutWithRecycle,
    operbox: [],
    mode: "schedule",
  });
  assert.deepEqual(evalReq.shifts[0]?.rooms?.[RECYCLING_ROOM_ID]?.candidates, []);
  assert.equal(evalReq.shifts[0]?.rooms?.[RECYCLING_ROOM_ID]?.skip, false);

  const preLocalMaa = manualScheduleToMaa(reassignedSameSlot, layoutWithRecycle, false);
  const preDownloaded = downloadManualMaa(reassignedSameSlot, preLocalMaa, true, false, layoutWithRecycle);
  const preResolved = resolveManualMaaExport({
    result: null,
    resultOutdated: true,
    maaDraft: reassignedSameSlot,
    currentMaa: preLocalMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  assert.deepEqual(preDownloaded.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(preDownloaded.plans[0]?.rooms.recycle?.[0]?.candidates, undefined);
  assert.equal(preDownloaded.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.deepEqual(preResolved, preDownloaded);

  // Mirror frozen Rust cc6f3c1d maa.rs:1901, 1938, 1957, 1961 output.
  const backendResponse: ManualEvaluateResponse = {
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
    elapsed_ms: 1,
    maa_lossy_notes: [],
    maa_plan: {
      title: "手动排班 · test",
      plans: [
        {
          name: "班次 1",
          duration: 720,
          Fiammetta: { enable: false, order: "pre", target: "" },
          rooms: {
            recycle: [{ operators: [null, "阿米娅"], sort: true, skip: false, autofill: false, candidates: [] }],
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
  const evaluated = mapManualEvaluateResponseToResult({ layout: layoutWithRecycle, response: backendResponse, evaluationKey: "recycle-sparse-reassigned" });
  const postResolved = resolveManualMaaExport({
    result: evaluated,
    resultOutdated: false,
    maaDraft: reassignedSameSlot,
    currentMaa: preLocalMaa,
    strictMaaOperatorOrder: true,
    allowReplacementOperatorSort: false,
    layout: layoutWithRecycle,
  });
  assert.deepEqual(postResolved.plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(postResolved.plans[0]?.rooms.recycle?.[0]?.candidates, undefined);
  assert.equal(postResolved.plans[0]?.rooms.recycle?.[0]?.skip, false);
  assert.deepEqual(postResolved, preDownloaded);

  // Moving 阿米娅 to slot 0 does not match original slots, so local export compacts to ["阿米娅"].
  const movedSlot0Draft = assignManualOperator({
    draft: clearedDraft,
    layout: layoutWithRecycle,
    shiftIndex: 0,
    roomId: RECYCLING_ROOM_ID,
    slotIndex: 0,
    operator: "阿米娅",
  }).draft;
  const movedSlot0Maa = manualScheduleToMaa(movedSlot0Draft, layoutWithRecycle, false);
  const movedSlot0Downloaded = downloadManualMaa(movedSlot0Draft, movedSlot0Maa, true, false, layoutWithRecycle);
  assert.deepEqual(movedSlot0Downloaded.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅"]);
  assert.equal(movedSlot0Downloaded.plans[0]?.rooms.recycle?.[0]?.candidates, undefined);
  assert.equal(movedSlot0Downloaded.plans[0]?.rooms.recycle?.[0]?.skip, false);
});

test("R18 #3: recycle import match compares full rawSlots so oversized [null, op1, op2] never falsely matches [null, op1]", () => {
  const sparseSource = parseMaaScheduleText(JSON.stringify({
    plans: [
      { name: "班次 1", duration: 720, rooms: { recycle: [{ operators: [null, "阿米娅"] }] } },
      { name: "班次 2", duration: 720, rooms: {} },
    ],
  }));
  const indexes: number[] = [];
  const normalized = normalizeMaaScheduleForManualImport(sparseSource, indexes);
  const importedDraft = reconcileManualScheduleDraft(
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
  importedDraft.maaImport = rememberMaaImport(
    sparseSource,
    manualScheduleToMaa(importedDraft, layoutWithRecycle, false),
    indexes,
  );

  // Oversized un-trimmed slots [null, "阿米娅", "银灰"] on capacity-2 recycle room after clearing maaSource.
  const oversizedDraft = clearManualRoom(importedDraft, layoutWithRecycle, 0, RECYCLING_ROOM_ID);
  oversizedDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators = [null, "阿米娅", "银灰"];
  const evalReq = buildManualEvaluateRequest({
    draft: oversizedDraft,
    layout: layoutWithRecycle,
    operbox: [],
    mode: "schedule",
  });
  assert.deepEqual(evalReq.shifts[0]?.rooms?.[RECYCLING_ROOM_ID]?.operators, [null, "阿米娅", "银灰"]);
  const exported = manualScheduleToMaa(oversizedDraft, layoutWithRecycle, false);
  assert.deepEqual(exported.plans[0]?.rooms.recycle?.[0]?.operators, ["阿米娅", "银灰"]);

  // Normal 2-slot sparse draft (with or without trailing null) still matches original [null, "阿米娅"].
  const normalSparseDraft = clearManualRoom(importedDraft, layoutWithRecycle, 0, RECYCLING_ROOM_ID);
  normalSparseDraft.shifts[0]!.rooms[RECYCLING_ROOM_ID]!.operators = [null, "阿米娅", null];
  assert.deepEqual(
    manualScheduleToMaa(normalSparseDraft, layoutWithRecycle, false).plans[0]?.rooms.recycle?.[0]?.operators,
    [null, "阿米娅"],
  );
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
  assert.equal(manualScheduleToMaa(assigned.draft, layoutWithoutRecycle, false).plans[0]?.rooms.recycle, undefined);
});

test("the display helper keeps empty states and existing recycling assignments intact", () => {
  assert.deepEqual(withRecyclingRoom([]), []);
  const row = { key: "control", roomId: "control", group: "control" as const, groupLabel: "控制中枢", title: "控制中枢", index: 0, operators: [], operatorSlots: [], autofill: false, rule: "", suspicious: false };
  const rows = withRecyclingRoom([row]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.level, 3);
  assert.equal(withRecyclingRoom(rows), rows);
});

test("the recycling room level stays within its level one through three range", () => {
  assert.equal(recyclingRoom(0).level, 1);
  assert.equal(recyclingRoom(2).level, 2);
  assert.equal(recyclingRoom(4).level, 3);
  const row = { key: "control", roomId: "control", group: "control" as const, groupLabel: "控制中枢", title: "控制中枢", index: 0, operators: [], operatorSlots: [], autofill: false, rule: "", suspicious: false };
  assert.equal(withRecyclingRoom([row], 2)[1]?.level, 2);
});
