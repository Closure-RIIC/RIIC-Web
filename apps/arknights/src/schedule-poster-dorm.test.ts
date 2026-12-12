import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { buildScheduleExportShiftsInput, createManualScheduleDraft } from "./manual-schedule.ts";
import { applyScheduleText, scheduleDraftToText } from "./schedule-poster-text.ts";
import {
  assignPosterDormOperator,
  POSTER_DORM_SLOTS,
  posterDormOperators,
  posterDormPosition,
  posterDormSlotCount,
  posterDormSlotTargets,
} from "./schedule-poster-dorm.ts";
import { createPosterDocument, posterDataOnly, readPosterFile } from "./schedule-poster-document.ts";

const layout252 = JSON.parse(
  readFileSync(new URL("../../../packages/arknights-domain/src/layouts/252.json", import.meta.url), "utf8"),
) as BaseBlueprint;

const names = ["森蚺", "塑心", "虎狼丸", "爱丽丝", "车尔尼", "锡兰", "德克萨斯", "能天使", "银灰", "阿米娅"];

test("standard 4-dorm vertical read/write compacts empty beds and round-trips through text and poster files", () => {
  const draft = createManualScheduleDraft([12, 12]);
  const parsed = applyScheduleText(
    "宿舍1：森蚺、塑心、虎狼丸、auto | =\n宿舍2：爱丽丝、车尔尼、auto | =",
    layout252,
    draft,
    new Set(names),
  );
  assert.deepEqual(parsed.errors, []);
  const before = structuredClone(parsed.draft);
  for (const index of [0, 1]) {
    assert.deepEqual(posterDormOperators(layout252, parsed.draft, index), ["森蚺", "爱丽丝", "塑心", "车尔尼", "虎狼丸", null]);
  }
  assert.deepEqual(parsed.draft, before);

  // Writing all six cards vertically into an empty shift assigns dorm_1..4[0] then dorm_1..2[1].
  let edited = createManualScheduleDraft([12, 12]);
  const untouchedShift = structuredClone(edited.shifts[1]);
  for (const [posterSlot, operator] of names.slice(0, 6).entries()) {
    const result = assignPosterDormOperator({ layout: layout252, draft: edited, shiftIndex: 0, posterSlot, operator });
    assert.equal(result.conflict, null);
    edited = result.draft;
  }
  assert.equal(edited.shifts[0]!.rooms.dorm_1?.operators[0], names[0]);
  assert.equal(edited.shifts[0]!.rooms.dorm_2?.operators[0], names[1]);
  assert.equal(edited.shifts[0]!.rooms.dorm_3?.operators[0], names[2]);
  assert.equal(edited.shifts[0]!.rooms.dorm_4?.operators[0], names[3]);
  assert.equal(edited.shifts[0]!.rooms.dorm_1?.operators[1], names[4]);
  assert.equal(edited.shifts[0]!.rooms.dorm_2?.operators[1], names[5]);
  assert.deepEqual(edited.shifts[1], untouchedShift);
  assert.deepEqual(posterDormOperators(layout252, edited, 0), names.slice(0, 6));

  const decoded = readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout252, edited))));
  assert.deepEqual(posterDormOperators(layout252, decoded.draft, 0), names.slice(0, 6));

  // Verify text round-trip against a fresh blank draft of the same shifts (never reusing `edited`).
  const roundTrip = applyScheduleText(
    scheduleDraftToText(layout252, edited),
    layout252,
    createManualScheduleDraft([12, 12]),
    new Set(names),
  );
  assert.deepEqual(roundTrip.errors, []);
  for (const roomId of ["dorm_1", "dorm_2", "dorm_3", "dorm_4"] as const) {
    const expectedBeds = Array.from({ length: 5 }, (_, slot) => edited.shifts[0]!.rooms[roomId]?.operators[slot] ?? null);
    const actualBeds = Array.from({ length: 5 }, (_, slot) => roundTrip.draft.shifts[0]!.rooms[roomId]?.operators[slot] ?? null);
    assert.deepEqual(actualBeds, expectedBeds, `${roomId} mismatch after text round-trip`);
  }
  const exportShifts = buildScheduleExportShiftsInput(roundTrip.draft, layout252);
  const dormRooms = (exportShifts[0]!.rooms ?? []).filter((room) => room.facility === "dormitory");
  assert.equal(dormRooms.length, 4);
  assert.deepEqual(
    dormRooms.map((room) => (room.slots ?? []).filter((slot) => slot.operator).map((slot) => slot.operator)),
    [[names[0], names[4]], [names[1], names[5]], [names[2]], [names[3]]],
  );

  // Regular posterDormSlotTargets must all be non-legacy with pairwise-distinct (roomId, slotIndex).
  for (const targetDraft of [createManualScheduleDraft([12, 12]), edited]) {
    const targets = posterDormSlotTargets(layout252, targetDraft, 0);
    assert.equal(targets.length, POSTER_DORM_SLOTS);
    assert.ok(targets.every(target => target.isLegacyHanger === false));
    assert.equal(new Set(targets.map(target => `${target.roomId}:${target.slotIndex}`)).size, POSTER_DORM_SLOTS);
  }
});

test("editing poster cards with >6 dorm occupants preserves occupants #7+ and dormLocks", () => {
  const draft = {
    ...createManualScheduleDraft([12, 12]),
    dormLocks: ["0:银灰", "0:阿米娅", "1:锡兰"],
  };
  draft.shifts[0]!.rooms.dorm_1 = { operators: ["森蚺", "车尔尼", "银灰", null, null], autofill: true };
  draft.shifts[0]!.rooms.dorm_2 = { operators: ["塑心", "锡兰", "阿米娅", null, null], autofill: true };
  draft.shifts[0]!.rooms.dorm_3 = { operators: ["虎狼丸", "德克萨斯", null, null, null], autofill: true };
  draft.shifts[0]!.rooms.dorm_4 = { operators: ["爱丽丝", "能天使", null, null, null], autofill: true };

  // Vertical order: [森蚺(d1[0]), 塑心(d2[0]), 虎狼丸(d3[0]), 爱丽丝(d4[0]), 车尔尼(d1[1]), 锡兰(d2[1])]
  // #7..#10 are 德克萨斯(d3[1]), 能天使(d4[1]), 银灰(d1[2]), 阿米娅(d2[2]).
  assert.deepEqual(posterDormOperators(layout252, draft, 0), ["森蚺", "塑心", "虎狼丸", "爱丽丝", "车尔尼", "锡兰"]);

  // Replace card 2 (dorm_3[0]: 虎狼丸 -> 芬).
  const replaced = assignPosterDormOperator({ layout: layout252, draft, shiftIndex: 0, posterSlot: 2, operator: "芬" });
  assert.equal(replaced.conflict, null);
  assert.deepEqual(replaced.draft.dormLocks, ["0:银灰", "0:阿米娅", "1:锡兰"]);
  assert.equal(replaced.draft.shifts[0]!.rooms.dorm_3?.operators[0], "芬");
  assert.equal(replaced.draft.shifts[0]!.rooms.dorm_3?.operators[1], "德克萨斯");
  assert.equal(replaced.draft.shifts[0]!.rooms.dorm_4?.operators[1], "能天使");
  assert.equal(replaced.draft.shifts[0]!.rooms.dorm_1?.operators[2], "银灰");
  assert.equal(replaced.draft.shifts[0]!.rooms.dorm_2?.operators[2], "阿米娅");

  // Clear card 0 (dorm_1[0]: 森蚺 -> null): #7 (德克萨斯) slides into card 5 view, nothing is deleted!
  const cleared = assignPosterDormOperator({ layout: layout252, draft: replaced.draft, shiftIndex: 0, posterSlot: 0, operator: null });
  assert.equal(cleared.conflict, null);
  assert.deepEqual(cleared.draft.dormLocks, ["0:银灰", "0:阿米娅", "1:锡兰"]);
  assert.deepEqual(cleared.draft.shifts[0]!.rooms.dorm_1?.operators, [null, "车尔尼", "银灰", null, null]);
  assert.equal(cleared.draft.shifts[0]!.rooms.dorm_3?.operators[1], "德克萨斯");
  assert.equal(cleared.draft.shifts[0]!.rooms.dorm_4?.operators[1], "能天使");
  assert.equal(cleared.draft.shifts[0]!.rooms.dorm_2?.operators[2], "阿米娅");
  assert.deepEqual(posterDormOperators(layout252, cleared.draft, 0), ["塑心", "芬", "爱丽丝", "车尔尼", "锡兰", "德克萨斯"]);
  assert.doesNotThrow(() => readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout252, cleared.draft)))));
});

test("editing or clearing non-full dorms preserves autofill: false, unrelated autofillSlots, and import metadata", () => {
  const draft = createManualScheduleDraft([12, 12]);
  draft.shifts[0]!.rooms.dorm_1 = {
    operators: ["森蚺", null, null, null, null],
    autofill: false,
    candidates: ["香草"],
    skip: false,
  };
  draft.shifts[0]!.rooms.dorm_2 = {
    operators: ["塑心", "爱丽丝", null, null, null],
    autofill: true,
    autofillSlots: [2, 3, 4],
    useGroups: true,
    maaGroupName: "宿舍组",
  };
  draft.shifts[0]!.rooms.dorm_3 = {
    operators: [null, null, null, null, null],
    autofill: false,
  };

  // Clear card 0 (dorm_1[0]): dorm_1 keeps autofill: false and metadata; dorm_2 & dorm_3 stay untouched.
  const clearedDorm1 = assignPosterDormOperator({ layout: layout252, draft, shiftIndex: 0, posterSlot: 0, operator: null });
  assert.equal(clearedDorm1.conflict, null);
  assert.equal(clearedDorm1.draft.shifts[0]!.rooms.dorm_1?.autofill, false);
  assert.deepEqual(clearedDorm1.draft.shifts[0]!.rooms.dorm_1?.candidates, ["香草"]);
  assert.equal(clearedDorm1.draft.shifts[0]!.rooms.dorm_1?.skip, false);
  assert.equal(clearedDorm1.draft.shifts[0]!.rooms.dorm_1?.autofillSlots, undefined);
  assert.deepEqual(clearedDorm1.draft.shifts[0]!.rooms.dorm_2, draft.shifts[0]!.rooms.dorm_2);
  assert.deepEqual(clearedDorm1.draft.shifts[0]!.rooms.dorm_3, draft.shifts[0]!.rooms.dorm_3);

  // Clear card 0 of clearedDorm1 (which is now dorm_2[0]: 塑心): dorm_2 keeps autofill: true, autofillSlots [2,3,4], group metadata.
  const clearedDorm2 = assignPosterDormOperator({ layout: layout252, draft: clearedDorm1.draft, shiftIndex: 0, posterSlot: 0, operator: null });
  assert.equal(clearedDorm2.conflict, null);
  assert.equal(clearedDorm2.draft.shifts[0]!.rooms.dorm_2?.autofill, true);
  assert.deepEqual(clearedDorm2.draft.shifts[0]!.rooms.dorm_2?.autofillSlots, [2, 3, 4]);
  assert.equal(clearedDorm2.draft.shifts[0]!.rooms.dorm_2?.useGroups, true);
  assert.equal(clearedDorm2.draft.shifts[0]!.rooms.dorm_2?.maaGroupName, "宿舍组");
  assert.deepEqual(clearedDorm2.draft.shifts[0]!.rooms.dorm_2?.operators, [null, "爱丽丝", null, null, null]);

  // Assign card 3 (empty dorm_3[0]) preserves dorm_3.autofill === false.
  const targets = posterDormSlotTargets(layout252, draft, 0);
  const dorm3Card = targets.find(target => target.roomId === "dorm_3");
  assert.ok(dorm3Card);
  const assignedDorm3 = assignPosterDormOperator({ layout: layout252, draft, shiftIndex: 0, posterSlot: dorm3Card.posterSlot, operator: "锡兰" });
  assert.equal(assignedDorm3.conflict, null);
  assert.equal(assignedDorm3.draft.shifts[0]!.rooms.dorm_3?.operators[0], "锡兰");
  assert.equal(assignedDorm3.draft.shifts[0]!.rooms.dorm_3?.autofill, false);
  assert.doesNotThrow(() => readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout252, assignedDorm3.draft)))));
});

test("single-dorm (<6 beds) and heterogeneous-capacity layouts stay strictly within bounds", () => {
  const singleDorm3Beds: BaseBlueprint = {
    ...structuredClone(layout252),
    rooms: [
      ...layout252.rooms.filter(room => room.kind !== "dormitory"),
      { id: "dorm_1", kind: "dormitory", level: 3, dorm_beds: 3 },
    ],
  };

  assert.equal(posterDormSlotCount(singleDorm3Beds), 3);
  const draft = createManualScheduleDraft([24]);
  assert.equal(posterDormOperators(singleDorm3Beds, draft, 0).length, 3);
  assert.deepEqual(posterDormPosition(singleDorm3Beds, 2, draft, 0), { roomId: "dorm_1", slotIndex: 2 });
  assert.equal(posterDormPosition(singleDorm3Beds, 3, draft, 0), null);
  assert.equal(posterDormPosition(singleDorm3Beds, 3), null);

  const filled = assignPosterDormOperator({ layout: singleDorm3Beds, draft, shiftIndex: 0, posterSlot: 2, operator: "森蚺" });
  assert.equal(filled.conflict, null);
  assert.deepEqual(filled.draft.shifts[0]!.rooms.dorm_1?.operators, [null, null, "森蚺"]);

  // Out-of-bounds slots leave draft unchanged.
  for (const invalidSlot of [-1, 3, 5, 6, 1.5]) {
    assert.equal(
      assignPosterDormOperator({ layout: singleDorm3Beds, draft: filled.draft, shiftIndex: 0, posterSlot: invalidSlot, operator: "塑心" }).draft,
      filled.draft,
    );
  }

  // Heterogeneous capacities (dorm_1: 2 beds, dorm_2: 5 beds => 7 total, capped at POSTER_DORM_SLOTS=6).
  const heteroLayout: BaseBlueprint = {
    ...structuredClone(layout252),
    rooms: [
      ...layout252.rooms.filter(room => room.kind !== "dormitory"),
      { id: "dorm_1", kind: "dormitory", level: 2, dorm_beds: 2 },
      { id: "dorm_2", kind: "dormitory", level: 5, dorm_beds: 5 },
    ],
  };
  assert.equal(posterDormSlotCount(heteroLayout), POSTER_DORM_SLOTS);
  assert.deepEqual(
    Array.from({ length: POSTER_DORM_SLOTS }, (_, slot) => posterDormPosition(heteroLayout, slot)),
    [
      { roomId: "dorm_1", slotIndex: 0 },
      { roomId: "dorm_2", slotIndex: 0 },
      { roomId: "dorm_1", slotIndex: 1 },
      { roomId: "dorm_2", slotIndex: 1 },
      { roomId: "dorm_2", slotIndex: 2 },
      { roomId: "dorm_2", slotIndex: 3 },
    ],
  );
});

test("poster dorm cards project cross-shift locks and only map editable empty beds", () => {
  const layout: BaseBlueprint = {
    ...layout252,
    rooms: [
      ...layout252.rooms.filter(room => room.kind !== "dormitory"),
      { id: "dorm_1", kind: "dormitory", level: 3, dorm_beds: 3 },
    ],
  };
  const draft = createManualScheduleDraft([8, 8, 8]);
  draft.shifts[1]!.rooms.dorm_1 = { operators: ["森蚺", null, null] };
  draft.shifts[2]!.rooms.dorm_1 = { operators: [null, null, "森蚺"] };
  draft.dormSlotLocks = [
    { roomId: "dorm_1", slotIndex: 0, fromShift: 1, operator: "森蚺" },
    { roomId: "dorm_1", slotIndex: 1, fromShift: 1, operator: null },
  ];
  assert.equal(posterDormSlotTargets(layout, draft, 0).length, 3);
  const targets = posterDormSlotTargets(layout, draft, 2, "森蚺");
  assert.deepEqual(targets.map(({ slotIndex, operator }) => [slotIndex, operator]), [[0, "森蚺"], [2, null]]);
  const access = { draft, layout, shiftIndex: 2, legacyHanger: "森蚺" };
  assert.equal(assignPosterDormOperator({ ...access, posterSlot: 0, operator: "塑心" }).draft, draft);
  assert.equal(assignPosterDormOperator({ ...access, posterSlot: 0, operator: null }).draft, draft);
  assert.equal(assignPosterDormOperator({ ...access, posterSlot: 2, operator: "塑心" }).draft, draft);
  const assigned = assignPosterDormOperator({ ...access, posterSlot: 1, operator: "塑心" });
  assert.deepEqual(posterDormOperators(layout, assigned.draft, 2), ["森蚺", "塑心", null]);
  assert.equal(assigned.draft.shifts[2]!.rooms.dorm_1?.operators[1], null);
});

test("legacyHanger blocks same-shift conflicts and migrates cleanly when non-conflicting", () => {
  // 1. Conflicting legacyHanger (already assigned in trade_1) must not appear or write duplicate operators.
  const conflictingDraft = createManualScheduleDraft([24]);
  conflictingDraft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };
  conflictingDraft.shifts[0]!.rooms.dorm_1 = { operators: ["森蚺", null, null, null, null], autofill: false };

  assert.deepEqual(posterDormOperators(layout252, conflictingDraft, 0, "阿米娅"), ["森蚺", null, null, null, null, null]);
  assert.ok(posterDormSlotTargets(layout252, conflictingDraft, 0, "阿米娅").every(target => target.isLegacyHanger === false));
  const editedWithConflictingLegacy = assignPosterDormOperator({
    layout: layout252,
    draft: conflictingDraft,
    shiftIndex: 0,
    posterSlot: 1,
    operator: "塑心",
    legacyHanger: "阿米娅",
  });
  assert.equal(editedWithConflictingLegacy.conflict, null);
  assert.equal(editedWithConflictingLegacy.draft.shifts[0]!.rooms.trade_1?.operators[0], "阿米娅");
  assert.equal(editedWithConflictingLegacy.draft.shifts[0]!.rooms.dorm_2?.operators[0], "塑心");
  assert.equal(editedWithConflictingLegacy.draft.shifts[0]!.rooms.dorm_2?.operators[1], null);
  // Document validation confirms zero duplicate assignments.
  assert.doesNotThrow(() => readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout252, editedWithConflictingLegacy.draft)))));

  // 2. Non-conflicting legacyHanger surfaces on the last card and migrates into its mapped empty bed on edit.
  const cleanDraft = createManualScheduleDraft([24]);
  cleanDraft.shifts[0]!.rooms.dorm_1 = { operators: ["森蚺", null, null, null, null], autofill: false };
  const legacyTargets = posterDormSlotTargets(layout252, cleanDraft, 0, "锡兰");
  assert.equal(legacyTargets.length, POSTER_DORM_SLOTS);
  assert.equal(new Set(legacyTargets.map(target => `${target.roomId}:${target.slotIndex}`)).size, POSTER_DORM_SLOTS);
  assert.ok(legacyTargets.slice(0, -1).every(target => target.isLegacyHanger === false));
  assert.equal(legacyTargets[POSTER_DORM_SLOTS - 1]!.isLegacyHanger, true);
  assert.equal(legacyTargets[POSTER_DORM_SLOTS - 1]!.operator, "锡兰");
  assert.deepEqual(posterDormOperators(layout252, cleanDraft, 0, "锡兰"), ["森蚺", null, null, null, null, "锡兰"]);

  const migrated = assignPosterDormOperator({
    layout: layout252,
    draft: cleanDraft,
    shiftIndex: 0,
    posterSlot: 0,
    operator: "塑心",
    legacyHanger: "锡兰",
  });
  assert.equal(migrated.conflict, null);
  assert.equal(migrated.draft.shifts[0]!.rooms.dorm_1?.operators[0], "塑心");
  assert.equal(migrated.draft.shifts[0]!.rooms.dorm_1?.autofill, false);
  assert.equal(migrated.draft.shifts[0]!.rooms.dorm_2?.operators[1], "锡兰");
  assert.doesNotThrow(() => readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout252, migrated.draft)))));

  // 3. Assigning the legacy operator itself to another poster slot must not duplicate or conflict.
  const placedDirectly = assignPosterDormOperator({
    layout: layout252,
    draft: cleanDraft,
    shiftIndex: 0,
    posterSlot: 1,
    operator: "锡兰",
    legacyHanger: "锡兰",
  });
  assert.equal(placedDirectly.conflict, null);
  assert.equal(placedDirectly.draft.shifts[0]!.rooms.dorm_2?.operators[0], "锡兰");
  assert.equal(placedDirectly.draft.shifts[0]!.rooms.dorm_2?.operators[1], null);
});

test("posterDormPosition reports the exact conflict destination room for empty and compacted drafts", () => {
  const emptyDraft = createManualScheduleDraft([24]);
  emptyDraft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };

  // Empty dorms: card 5 maps vertically to dorm_2[1].
  assert.deepEqual(posterDormPosition(layout252, 5, emptyDraft, 0), { roomId: "dorm_2", slotIndex: 1 });
  assert.deepEqual(posterDormPosition(layout252, 5), { roomId: "dorm_2", slotIndex: 1 });

  const blocked = assignPosterDormOperator({
    layout: layout252,
    draft: emptyDraft,
    shiftIndex: 0,
    posterSlot: 5,
    operator: "阿米娅",
  });
  assert.equal(blocked.draft, emptyDraft);
  assert.deepEqual(blocked.conflict, { roomId: "trade_1", slotIndex: 0 });

  const moved = assignPosterDormOperator({
    layout: layout252,
    draft: emptyDraft,
    shiftIndex: 0,
    posterSlot: 5,
    operator: "阿米娅",
    moveExisting: true,
  });
  assert.equal(moved.conflict, null);
  assert.equal(moved.draft.shifts[0]!.rooms.trade_1?.operators[0], null);
  assert.equal(moved.draft.shifts[0]!.rooms.dorm_2?.operators[1], "阿米娅");

  // Draft with gap at dorm_1[0] and occupant at dorm_1[1]: card 0 -> dorm_1[1], card 1 -> dorm_1[0].
  const gappedDraft = createManualScheduleDraft([24]);
  gappedDraft.shifts[0]!.rooms.dorm_1 = { operators: [null, "森蚺", null, null, null], autofill: false };
  gappedDraft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };
  assert.deepEqual(posterDormPosition(layout252, 0, gappedDraft, 0), { roomId: "dorm_1", slotIndex: 1 });
  assert.deepEqual(posterDormPosition(layout252, 1, gappedDraft, 0), { roomId: "dorm_1", slotIndex: 0 });
  assert.deepEqual(posterDormPosition(layout252, 2, gappedDraft, 0), { roomId: "dorm_2", slotIndex: 0 });
});

test("same-dorm swap and cross-dorm move preserve valid draft state", () => {
  const draft = createManualScheduleDraft([24]);
  draft.shifts[0]!.rooms.dorm_1 = { operators: ["森蚺", "塑心", null, null, null], autofill: true, autofillSlots: [2, 3, 4] };
  draft.shifts[0]!.rooms.dorm_2 = { operators: ["虎狼丸", null, null, null, null], autofill: false };

  // Compact vertical order: card 0 = 森蚺 (dorm_1[0]), card 1 = 虎狼丸 (dorm_2[0]), card 2 = 塑心 (dorm_1[1]).
  // Assigning 塑心 to card 0 swaps within dorm_1 without conflict.
  const swapped = assignPosterDormOperator({ layout: layout252, draft, shiftIndex: 0, posterSlot: 0, operator: "塑心" });
  assert.equal(swapped.conflict, null);
  assert.deepEqual(swapped.draft.shifts[0]!.rooms.dorm_1?.operators, ["塑心", "森蚺", null, null, null]);
  assert.deepEqual(swapped.draft.shifts[0]!.rooms.dorm_1?.autofillSlots, [2, 3, 4]);
  assert.deepEqual(swapped.draft.shifts[0]!.rooms.dorm_2, draft.shifts[0]!.rooms.dorm_2);

  // Assigning 森蚺 (dorm_1[1]) to card 1 (dorm_2[0]) reports dorm_1 conflict and moves on confirmation.
  const crossBlocked = assignPosterDormOperator({ layout: layout252, draft: swapped.draft, shiftIndex: 0, posterSlot: 1, operator: "森蚺" });
  assert.deepEqual(crossBlocked.conflict, { roomId: "dorm_1", slotIndex: 1 });
  assert.equal(crossBlocked.draft, swapped.draft);

  const crossMoved = assignPosterDormOperator({ layout: layout252, draft: swapped.draft, shiftIndex: 0, posterSlot: 1, operator: "森蚺", moveExisting: true });
  assert.equal(crossMoved.conflict, null);
  assert.deepEqual(crossMoved.draft.shifts[0]!.rooms.dorm_1?.operators, ["塑心", null, null, null, null]);
  assert.deepEqual(crossMoved.draft.shifts[0]!.rooms.dorm_2?.operators, ["森蚺", null, null, null, null]);
  assert.equal(crossMoved.draft.shifts[0]!.rooms.dorm_2?.autofill, false);
  assert.doesNotThrow(() => readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout252, crossMoved.draft)))));
});
