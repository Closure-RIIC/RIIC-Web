import assert from "node:assert/strict";
import test from "node:test";
import { manualEditableRooms, RECYCLING_ROOM, RECYCLING_ROOM_ID, recyclingRoom, withRecyclingRoom } from "./recycling-room.ts";
import { assignManualOperator, clearManualRoom, createManualScheduleDraft, findManualOperatorConflict, loadManualScheduleDraft, manualRoomCapacity, manualScheduleToMaa, persistManualScheduleDraft, reconcileManualScheduleDraft } from "./manual-schedule.ts";
import type { BaseBlueprint } from "@riic/arknights-domain/types";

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
  assert.deepEqual(manualScheduleToMaa(restored, layoutWithRecycle, false).plans[0]?.rooms.recycle?.[0]?.operators, [null, "阿米娅"]);
  assert.equal(JSON.stringify(layoutWithRecycle), original);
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
