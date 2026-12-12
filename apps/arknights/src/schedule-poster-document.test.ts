import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPosterDocument, POSTER_MAX_BYTES, posterDraftForPersonalBox, readPosterFile, posterDataOnly, posterDraftForManual, SchedulePosterClientError, serializePosterDocument, serializePosterFileDownload } from "./schedule-poster-document.ts";
import { assignManualOperator, buildScheduleExportShiftsInput, createManualScheduleDraft, createManualScheduleDraftFromScheduleModel, reconcileManualScheduleDraft, loadManualScheduleDraft } from "./manual-schedule.ts";
import type { ContractScheduleModel } from "@riic/contracts/solver-http";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import { defaultPosterOperator, mergePosterOperatorsWithPersonalBox, posterOperators, posterScheduledOperatorNames } from "./schedule-poster-operators.ts";
import { OPERATOR_CATALOG } from "./operatorPortraits.ts";

const layout = JSON.parse(readFileSync(new URL("../../../packages/arknights-domain/src/layouts/252.json", import.meta.url), "utf8")) as BaseBlueprint;
test("work files preserve the preset recycling room and its configured operators", () => {
  const recycling = layout.rooms.find(room => room.kind === "recycle");
  assert.ok(recycling);
  const draft = createManualScheduleDraft([12, 12]);
  draft.shifts[0]!.rooms[recycling.id] = { operators: ["红云", "稀音"] };
  const decoded = readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout, draft))));
  assert.deepEqual(decoded.layout.rooms.find(room => room.kind === "recycle"), recycling);
  assert.deepEqual(decoded.draft.shifts[0]!.rooms[recycling.id]!.operators, ["红云", "稀音"]);
});
test("editable work file preserves shift products, efficiency, training roles and dormant facilities", () => {
  const draft = createManualScheduleDraft([8, 8, 8]);
  draft.shifts[0]!.rooms.trade_1 = {
    operators: ["巫恋", null, "龙舌兰"],
    autofill: true,
    autofillSlots: [1],
    manualSkillEfficiencyPct: 125,
  };
  draft.shifts[1]!.rooms.trade_1 = { operators: ["能天使"], product: { trade: { order: "originium" } }, manualSkillEfficiencyPct: 100 };
  draft.shifts[0]!.rooms.training_room = { operators: ["银灰", "杜宾"] };
  draft.shifts[0]!.maaGroups = [{ name: "回收组", operators: ["克洛丝"] }];
  draft.shifts[0]!.rooms.recycle = {
    operators: ["克洛丝", null],
    useGroups: true,
    candidates: ["香草"],
  };
  draft.shifts[0]!.rooms.dorm_4 = { operators: ["德克萨斯"], autofill: false };
  const document = createPosterDocument(layout, draft);
  const decoded = readPosterFile(JSON.stringify(posterDataOnly(document)));
  assert.deepEqual(decoded.draft, draft);
  const manual = posterDraftForManual(decoded);
  assert.deepEqual(manual.shifts[0]!.rooms.training_room?.operators, ["银灰", "杜宾"]);
  assert.equal(manual.shifts[0]!.rooms.dorm_4?.operators[0], "德克萨斯");
  assert.equal(manual.shifts[0]!.rooms.trade_1?.manualSkillEfficiencyPct, 125);
  assert.deepEqual(manual.shifts[0]!.rooms.trade_1?.autofillSlots, [1]);
  assert.deepEqual(manual.shifts[1]!.rooms.trade_1?.product, { trade: { order: "originium" } });
  const edited = assignManualOperator({ draft: manual, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "但书" }).draft;
  assert.equal(edited.shifts[0]!.rooms.trade_1?.operators[1], "但书");
  assert.deepEqual(edited.shifts[1], manual.shifts[1]);
  const persisted = loadManualScheduleDraft({ getItem: () => JSON.stringify(edited), setItem: () => {} });
  assert.deepEqual(persisted?.shifts[1]!.rooms.trade_1?.product, draft.shifts[1]!.rooms.trade_1?.product);
});
test("poster work files accept recycle autofill and reject training room autofill", () => {
  const doc = createPosterDocument(layout, createManualScheduleDraft([24]));
  const assignment = { operators: [null, "克洛丝"], autofill: true, autofillSlots: [0] };
  doc.draft.shifts[0]!.rooms.recycle = assignment;
  const decoded = readPosterFile(JSON.stringify(doc));
  assert.deepEqual(decoded.draft.shifts[0]!.rooms.recycle, assignment);
  assert.deepEqual(posterDraftForManual(decoded).shifts[0]!.rooms.recycle, assignment);

  doc.draft.shifts[0]!.rooms.training_room = { operators: [null], autofill: true, autofillSlots: [0] };
  assert.throws(() => readPosterFile(JSON.stringify(doc)), {
    name: "SchedulePosterClientError", status: 400, message: /training_room 不支持 MAA 自动填充/,
  });
});

test("poster work files normalize legacy recycle assignments and hidden facilities idempotently", () => {
  const legacyLayout = { ...layout, rooms: layout.rooms.filter(room => room.kind !== "recycle") };
  for (const recycle of [
    undefined,
    { id: "recycling_station", kind: "recycle", level: 2 },
    { id: "recycling", kind: "recycle", level: 2 },
    { id: "custom_recycle", kind: "recycle", level: 2 },
  ] as const) {
    const doc = createPosterDocument(recycle ? { ...legacyLayout, rooms: [...legacyLayout.rooms, recycle] } : legacyLayout);
    const recycleId = recycle?.id === "custom_recycle" ? recycle.id : "recycle";
    const alias = recycle?.id === "recycling" ? "recycling" : "recycling_station";
    const assignment = { operators: [null, "克洛丝"], candidates: ["香草"], skip: true, autofill: true, autofillSlots: [0] };
    doc.draft.shifts[0]!.rooms[alias] = assignment;
    doc.presentation.hiddenFacilities = ["trade_1", alias, "control", recycleId];
    const baseline = { room_id: alias, operators: [null, "克洛丝"], autofill: true, autofill_slots: [0] };
    const tradeBaseline = { room_id: "trade_1", operators: ["阿米娅"] };
    doc.draft.importContext = { shift_room_baselines: [[baseline, tradeBaseline]] };

    const decoded = readPosterFile(JSON.stringify(doc));
    assert.deepEqual(decoded.layout.rooms.find(room => room.kind === "recycle"), {
      id: recycleId, kind: "recycle", level: recycle?.level ?? 3,
    });
    assert.deepEqual(decoded.draft.shifts[0]!.rooms[recycleId], assignment);
    assert.equal(decoded.draft.shifts[0]!.rooms[alias], undefined);
    assert.deepEqual(decoded.draft.importContext?.shift_room_baselines, [[{ ...baseline, room_id: recycleId }, tradeBaseline]]);
    assert.deepEqual(decoded.presentation.hiddenFacilities, ["trade_1", recycleId, "control"]);
    assert.deepEqual(readPosterFile(serializePosterDocument(decoded)), decoded);
  }
});

test("poster work files reject conflicting recycle keys within the same shift", () => {
  const doc = createPosterDocument(layout);
  doc.draft.shifts[1]!.rooms.recycle = { operators: [] };
  doc.draft.shifts[1]!.rooms.recycling_station = { operators: ["克洛丝"] };
  assert.throws(() => readPosterFile(JSON.stringify(doc)), {
    name: "SchedulePosterClientError", status: 400, message: /第 2 班同时包含 recycling_station 与 recycle/,
  });
});

test("poster work files enforce the 25-room limit after adding a missing recycle room", () => {
  const rooms = layout.rooms.filter(room => room.kind !== "recycle");
  while (rooms.length < 25) rooms.push({ id: `office_${rooms.length}`, kind: "office", level: 1 });
  const withinLimit = createPosterDocument({ ...layout, rooms: rooms.slice(0, 24) });
  assert.equal(readPosterFile(JSON.stringify(withinLimit)).layout.rooms.length, 25);
  const overLimit = createPosterDocument({ ...layout, rooms });
  assert.throws(() => readPosterFile(JSON.stringify(overLimit)), {
    name: "SchedulePosterClientError", status: 400, message: /设施总数不能超过 25/,
  });
});

test("downloaded schedule files retain the full operator pool, unowned entries and dormLocks", () => {
  const draft = {
    ...createManualScheduleDraft([24]),
    dormLocks: ["0:阿米娅"],
  };
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", "巫恋", null] };
  const training: OperBoxEntry[] = [
    { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 73, own: true, potential: 4, rarity: 5 },
    { id: "char_254_vodfox", name: "巫恋", elite: 0, level: 1, own: false, potential: 0, rarity: 5 },
    { id: "char_348_ceylon", name: "锡兰", elite: 2, level: 60, own: true, potential: 1, rarity: 5 },
    { id: "char_172_svrash", name: "银灰", elite: -1, level: 0, own: false, potential: 0, rarity: 6 },
  ];
  const downloaded = readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout, draft, training))));
  assert.deepEqual(downloaded.operators, training);
  assert.deepEqual(downloaded.draft.dormLocks, ["0:阿米娅"]);
  assert.deepEqual(posterDraftForManual(downloaded).dormLocks, ["0:阿米娅"]);
  assert.deepEqual(posterOperators(downloaded), training);
  assert.deepEqual(posterScheduledOperatorNames(downloaded), ["阿米娅", "巫恋"]);

  const [amiya, vodfox, ceylon, silverAsh] = training;
  assert.ok(amiya && vodfox && ceylon && silverAsh);
  const exusiai = defaultPosterOperator("能天使");
  assert.ok(exusiai);
  const currentBox = [{ ...amiya, level: 60, own: false }, vodfox, exusiai];
  const workingDocument = { ...downloaded, operators: currentBox };
  workingDocument.operators = posterOperators(workingDocument, downloaded.operators);
  const savedWorkingCopy = JSON.stringify({ code: "123456789abc", document: workingDocument });
  const restoredDocument = readPosterFile(JSON.stringify(JSON.parse(savedWorkingCopy).document));
  assert.deepEqual(restoredDocument.operators, [...currentBox, ceylon, silverAsh]);
  assert.deepEqual(posterOperators(restoredDocument), restoredDocument.operators);
});

test("personal box inheritance updates operator training while preserving schedule and dormLocks", () => {
  const draft = {
    ...createManualScheduleDraft([24]),
    dormLocks: ["0:银灰"],
  };
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", "巫恋", null] };
  draft.shifts[0]!.rooms.dorm_1 = { operators: ["银灰", null, null, null, null], autofill: false };
  const authorPool: OperBoxEntry[] = [
    { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
    { id: "char_254_vodfox", name: "巫恋", elite: 2, level: 80, own: true, potential: 1, rarity: 5 },
    { id: "char_172_svrash", name: "银灰", elite: 2, level: 90, own: true, potential: 1, rarity: 6 },
    { id: "char_348_ceylon", name: "锡兰", elite: 2, level: 60, own: true, potential: 1, rarity: 5 },
  ];
  const poster = readPosterFile(JSON.stringify(posterDataOnly(createPosterDocument(layout, draft, authorPool))));

  const personalBox: OperBoxEntry[] = [
    { id: "char_002_amiya", name: "阿米娅", elite: 1, level: 45, own: true, potential: 2, rarity: 5 },
    { id: "char_254_vodfox", name: "巫恋", elite: -1, level: 0, own: false, potential: 0, rarity: 5 },
    { id: "char_103_angel", name: "能天使", elite: 2, level: 90, own: true, potential: 3, rarity: 6 },
  ];

  const mergedOperators = mergePosterOperatorsWithPersonalBox(poster, personalBox);
  assert.deepEqual(mergedOperators.find(entry => entry.name === "阿米娅"), personalBox[0]);
  assert.deepEqual(mergedOperators.find(entry => entry.name === "巫恋"), personalBox[1]);
  assert.deepEqual(mergedOperators.find(entry => entry.name === "能天使"), personalBox[2]);
  assert.deepEqual(mergedOperators.find(entry => entry.name === "银灰"), { ...authorPool[2]!, own: false });
  assert.equal(mergedOperators.find(entry => entry.name === "锡兰"), undefined);

  const inheritedDraft = posterDraftForPersonalBox(poster, personalBox);
  assert.deepEqual(inheritedDraft.shifts[0]!.rooms.trade_1?.operators, ["阿米娅", "巫恋", null]);
  assert.deepEqual(inheritedDraft.shifts[0]!.rooms.dorm_1?.operators, ["银灰", null, null, null, null]);
  assert.deepEqual(inheritedDraft.dormLocks, ["0:银灰"]);
  assert.deepEqual(inheritedDraft.externalOperatorNames, ["巫恋", "银灰"]);
});

test("poster documents distinguish and round-trip skill specialization and mainSkillLevel while staying legacy-compatible", () => {
  const draft = createManualScheduleDraft([24]);
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };

  const spec1Pool: OperBoxEntry[] = [
    {
      id: "char_002_amiya",
      name: "阿米娅",
      elite: 2,
      level: 80,
      own: true,
      potential: 6,
      rarity: 5,
      mainSkillLevel: 7,
      skills: [
        { index: 1, specializeLevel: 0 },
        { index: 2, specializeLevel: 0 },
        { index: 3, specializeLevel: 1 },
      ],
    },
    {
      id: "char_172_svrash",
      name: "银灰",
      elite: 2,
      level: 90,
      own: true,
      potential: 1,
      rarity: 6,
      mainSkillLevel: 7,
      skills: [{ index: 3, specializeLevel: 3 }],
    },
  ];
  const spec3Pool: OperBoxEntry[] = [
    {
      ...spec1Pool[0]!,
      skills: [
        { index: 1, specializeLevel: 0 },
        { index: 2, specializeLevel: 0 },
        { index: 3, specializeLevel: 3 },
      ],
    },
    spec1Pool[1]!,
  ];

  const serialized1 = JSON.stringify(posterDataOnly(createPosterDocument(layout, draft, spec1Pool)));
  const serialized3 = JSON.stringify(posterDataOnly(createPosterDocument(layout, draft, spec3Pool)));
  assert.notEqual(serialized1, serialized3);

  const decoded1 = readPosterFile(serialized1);
  const decoded3 = readPosterFile(serialized3);
  assert.deepEqual(decoded1.operators, spec1Pool);
  assert.deepEqual(decoded3.operators, spec3Pool);
  assert.equal(decoded1.operators[0]?.skills?.[2]?.specializeLevel, 1);
  assert.equal(decoded3.operators[0]?.skills?.[2]?.specializeLevel, 3);

  // Personal box specialization overrides author specialization for owned operators, while preserving author specialization for external scheduled operators.
  const personalBox: OperBoxEntry[] = [
    {
      id: "char_002_amiya",
      name: "阿米娅",
      elite: 2,
      level: 60,
      own: true,
      potential: 3,
      rarity: 5,
      mainSkillLevel: 7,
      skills: [
        { index: 1, specializeLevel: 0 },
        { index: 2, specializeLevel: 0 },
        { index: 3, specializeLevel: 2 },
      ],
    },
  ];
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", "银灰", null] };
  const multiDoc = createPosterDocument(layout, draft, spec1Pool);
  const merged = mergePosterOperatorsWithPersonalBox(multiDoc, personalBox);
  assert.deepEqual(merged.find(entry => entry.name === "阿米娅")?.skills, personalBox[0]!.skills);
  assert.deepEqual(merged.find(entry => entry.name === "银灰")?.skills, spec1Pool[1]!.skills);
  assert.equal(merged.find(entry => entry.name === "银灰")?.own, false);

  // Legacy poster without skills/mainSkillLevel still parses cleanly.
  const legacyDoc = createPosterDocument(layout, draft, [
    { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
  ]);
  const decodedLegacy = readPosterFile(JSON.stringify(legacyDoc));
  assert.equal(decodedLegacy.operators[0]?.skills, undefined);
  assert.equal(decodedLegacy.operators[0]?.mainSkillLevel, undefined);

  // Invalid specialization or duplicate skill indices are rejected.
  const badSpec = structuredClone(decoded3);
  badSpec.operators[0]!.skills = [{ index: 1, specializeLevel: 4 }];
  assert.throws(() => readPosterFile(JSON.stringify(badSpec)));
  const dupIndex = structuredClone(decoded3);
  dupIndex.operators[0]!.skills = [{ index: 1, specializeLevel: 1 }, { index: 1, specializeLevel: 2 }];
  assert.throws(() => readPosterFile(JSON.stringify(dupIndex)));

  // File download serializer stays within 256 KiB and remains re-importable.
  const downloadText = serializePosterFileDownload(decoded3);
  assert.deepEqual(readPosterFile(downloadText), decoded3);
});
test("external operators default to the highest training permitted by their rarity", () => {
  const maximums = [[0, 30], [0, 30], [1, 55], [2, 70], [2, 80], [2, 90]];
  for (const operator of OPERATOR_CATALOG) {
    const entry = defaultPosterOperator(operator.name)!;
    assert.deepEqual([entry.elite, entry.level], maximums[operator.rarity - 1], operator.name);
    assert.equal(entry.rarity, operator.rarity);
  }
  assert.equal(defaultPosterOperator("not-an-operator"), undefined);
});
test("per-shift products survive schedule export DTO conversion and schedule model reconciliation", () => {
  const draft = createManualScheduleDraft([12, 12]);
  draft.shifts[1]!.rooms.trade_1 = { operators: [], product: { trade: { order: "originium" } } };
  draft.shifts[1]!.rooms.manu_1 = { operators: [], product: { factory: { recipe: "battle_record" } } };
  const exportShifts = buildScheduleExportShiftsInput(reconcileManualScheduleDraft(draft, layout), layout);
  assert.deepEqual(exportShifts[0]!.rooms?.find((room) => room.room_id === "trade_1")?.product, { trade: { order: "gold" } });
  assert.deepEqual(exportShifts[1]!.rooms?.find((room) => room.room_id === "trade_1")?.product, { trade: { order: "originium" } });
  assert.deepEqual(exportShifts[1]!.rooms?.find((room) => room.room_id === "manu_1")?.product, { factory: { recipe: "battle_record" } });
  const schedule: ContractScheduleModel = {
    profile_key: "main_backup_12_12",
    rotation_mode: "timed",
    execution_complete: true,
    daily_is_estimate: false,
    daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
    drone_accounting: {
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
      total_battle_records_per_day: 0,
      per_shift: [],
    },
    shifts: exportShifts.map((shift, index) => ({
      index,
      duration_hours: shift.duration_hours,
      efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      events: {},
      rooms: (shift.rooms ?? []).map((room) => ({
        room_id: room.room_id,
        facility: room.facility!,
        level: room.level ?? 3,
        slots: room.slots ?? [],
        ...(room.product ? { product: room.product } : {}),
      })),
    })),
  };
  const imported = createManualScheduleDraftFromScheduleModel({
    layout,
    schedule,
    fiammettaEnabled: false,
  });
  assert.deepEqual(imported.shifts[1]!.rooms.trade_1?.product, draft.shifts[1]!.rooms.trade_1?.product);
});
test("poster files may omit the first shift start time and use the default for timing", () => {
  const document = createPosterDocument(layout, createManualScheduleDraft([24]));
  document.draft.startTime = "";
  const decoded = readPosterFile(JSON.stringify(posterDataOnly(document)));
  assert.equal(decoded.draft.startTime, "");
  assert.equal(buildScheduleExportShiftsInput(decoded.draft, layout)[0]?.duration_hours, 24);
});
test("dorm hanger is poster-only and leaves the five-slot schedule unchanged", () => {
  const draft = createManualScheduleDraft([24]);
  draft.shifts[0]!.rooms.dorm_1 = { operators: ["阿米娅", "锡兰", null, null, null], autofill: false };
  const document = createPosterDocument(layout, draft);
  document.presentation.dormHangerOperators[0] = "菲亚梅塔";
  document.operators = [{ id: "char_300_phenxi", name: "菲亚梅塔", elite: 2, level: 60, own: true, potential: 1, rarity: 6 }];
  const decoded = readPosterFile(JSON.stringify(posterDataOnly(document)));
  assert.deepEqual(decoded.draft.shifts[0]!.rooms.dorm_1!.operators, ["阿米娅", "锡兰", null, null, null]);
  assert.equal(decoded.presentation.dormHangerOperators[0], "菲亚梅塔");
  assert.deepEqual(posterDraftForManual(decoded).shifts[0]!.rooms.dorm_1!.operators, ["阿米娅", "锡兰", null, null, null]);
  assert.ok(!posterDraftForManual(decoded).externalOperatorNames.includes("菲亚梅塔"));
  assert.deepEqual(decoded.operators.map(operator => operator.name), ["菲亚梅塔"]);
});
test("import rejects duplicate assignments, low-level orundum, excess capacity and unsupported versions", () => {
  const good = createPosterDocument(layout, createManualScheduleDraft([12, 12]));
  for (const mutate of [
    (doc: typeof good) => { doc.draft.shifts[0]!.rooms.trade_1 = { operators: ["芬", "芬"] }; },
    (doc: typeof good) => { doc.draft.shifts[0]!.rooms.trade_2 = { operators: [], product: { trade: { order: "originium" } } }; },
    (doc: typeof good) => { doc.draft.shifts[0]!.rooms.trade_2 = { operators: ["芬", "香草", "红豆"] }; },
    (doc: typeof good) => { doc.draft.shifts[0]!.rooms.control = { operators: ["芬"], autofillSlots: [5] }; },
    (doc: typeof good) => { doc.draft.shifts[0]!.rooms.training_room = { operators: [], autofillSlots: [0] }; },
    (doc: typeof good) => { doc.draft.shifts[0]!.rooms.control = { operators: [], autofillSlots: [1, 1] }; },
  ]) { const bad = structuredClone(good); mutate(bad); assert.throws(() => readPosterFile(JSON.stringify(bad))); }
  const multiDay = structuredClone(good);
  multiDay.draft.shifts[0]!.durationHours = 20;
  multiDay.draft.shifts[1]!.durationHours = 20;
  assert.deepEqual(readPosterFile(JSON.stringify(multiDay)).draft.shifts.map((shift) => shift.durationHours), [20, 20]);
  assert.throws(() => readPosterFile(JSON.stringify({ ...good, version: 99 })));
});

test("readPosterFile rejects documents at 256 KiB raw when schema defaults push serialized output over 256 KiB", () => {
  const base = createPosterDocument(layout, createManualScheduleDraft([12, 12]));
  const rawObject = {
    ...base,
    presentation: { hiddenFacilities: [], backgroundColor: "#eff0ec" },
    meta: { ...base.meta, notes: "" },
    operators: Array.from({ length: 1000 }, (_, idx) => ({
      id: `char_${String(idx).padStart(4, "0")}_${"x".repeat(70)}`,
      name: `op_${String(idx).padStart(4, "0")}_${"y".repeat(70)}`,
      elite: 2,
      level: 90,
      own: true,
      potential: 6,
      rarity: 6,
      mainSkillLevel: 7,
      skills: [
        { index: 1, specializeLevel: 3 },
        { index: 2, specializeLevel: 3 },
        { index: 3, specializeLevel: 3 },
      ],
    })),
  };
  while (Buffer.byteLength(JSON.stringify(rawObject), "utf8") > POSTER_MAX_BYTES - 40) {
    rawObject.operators.pop();
  }
  const fillerNeeded = POSTER_MAX_BYTES - Buffer.byteLength(JSON.stringify(rawObject), "utf8");
  assert.ok(fillerNeeded >= 40 && fillerNeeded <= 450);
  const instructionsPad = Math.min(240, fillerNeeded);
  rawObject.meta.instructions = "a".repeat(instructionsPad);
  const notesPad = Math.min(120, fillerNeeded - instructionsPad);
  rawObject.meta.notes = "b".repeat(notesPad);
  const remaining = fillerNeeded - instructionsPad - notesPad;
  if (remaining > 0) {
    rawObject.draft.externalOperatorNames = ["x".repeat(remaining - 2)];
  }
  const rawJson = JSON.stringify(rawObject);
  assert.equal(Buffer.byteLength(rawJson, "utf8"), POSTER_MAX_BYTES);

  assert.throws(
    () => readPosterFile(rawJson),
    (error) => error instanceof SchedulePosterClientError && error.status === 413,
  );

  // A document within 256 KiB after normalization imports and exports without 413.
  rawObject.operators.pop();
  const validNormalized = readPosterFile(JSON.stringify(rawObject));
  assert.ok(Buffer.byteLength(serializePosterDocument(validNormalized), "utf8") <= POSTER_MAX_BYTES);
  assert.deepEqual(readPosterFile(serializePosterFileDownload(validNormalized)), validNormalized);
});

test("readPosterFile losslessly imports legacy origin/develop object-array dormLocks including empty beds", () => {
  const draft = createManualScheduleDraft([12, 12]);
  const base = createPosterDocument(layout, draft);
  const withDevelopDormLocks = {
    ...base,
    draft: {
      ...base.draft,
      dormLocks: [
        { roomId: "dorm_1", slotIndex: 0, fromShift: 0, operator: "砾" },
        { roomId: "dorm_1", slotIndex: 2, fromShift: 1, operator: null },
      ],
    },
  };
  const imported = readPosterFile(JSON.stringify(withDevelopDormLocks));
  assert.deepEqual(imported.draft.dormSlotLocks, [
    { roomId: "dorm_1", slotIndex: 0, fromShift: 0, operator: "砾" },
    { roomId: "dorm_1", slotIndex: 2, fromShift: 1, operator: null },
  ]);
  assert.deepEqual(imported.draft.dormLocks, ["0:砾", "1:砾"]);
});
