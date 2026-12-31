import assert from "node:assert/strict";
import test from "node:test";
import type { ContractMaaPlan } from "@riic/contracts/solver-http";
import { toPublicScheduleExportData, toPublicScheduleImportData } from "./public-plan.ts";
import { assertValidScheduleExportResponse } from "./solver-output-contract.ts";

test("MAA export removes null operators without compacting the imported draft", () => {
  const plan: ContractMaaPlan = {
    name: "早班",
    Fiammetta: { enable: false, order: "pre", target: "" },
    rooms: {
      dormitory: [{
        operators: ["芬", "香草", null, "克洛丝", "null"],
        autofill: true, autofill_slots: [2], skip: false, sort: false,
      }],
      trading: [],
    },
  };
  const imported = toPublicScheduleImportData({
    detected_format: "maa", layout: { rooms: [] },
    schedule: { schedule_mode: "sequential", shifts: [{ duration_hours: 24 }] },
    import_context: { plans: [plan] },
  });
  const saved = JSON.stringify(imported.import_context);
  const restored = JSON.parse(saved);
  const result = toPublicScheduleExportData({ target_format: "maa", maa_document: restored });
  assert.deepEqual(result.maa_document?.plans[0]?.rooms, {
    dormitory: [{
      operators: ["芬", "香草", "克洛丝"],
      autofill: true, autofill_slots: [2], skip: false, sort: false,
    }],
    trading: [],
  });
  assert.deepEqual(restored.plans, [plan]);
  assert.equal(JSON.stringify(restored), saved);
});

test("MAA cycle downloads clean operator lists independently and keep other null fields", () => {
  const plan: ContractMaaPlan = {
    name: "晚班", drones: null,
    Fiammetta: { enable: false, order: "pre", target: "" },
    groups: [{ name: "甲组", operators: [null, "阿米娅", "null", "能天使"] }],
    rooms: {
      recycle: [{ operators: [null, "null"], candidates: ["芬", "null"] }],
      control: [{
        operators: [null, { name: "null" }, { name: "阿米娅", skill: null }, "能天使"],
        candidates: ["null", "香草"], skip: false, sort: true,
      }],
      training: [{ operatorsA: ["null"], operatorsB: ["芬", "null", "香草"] }],
    },
  };
  const result = toPublicScheduleExportData({
    target_format: "maa", lossy_notes: ["保留提示"],
    maa_documents_by_cycle: [{ plans: [plan] }, { plans: [{ ...plan, name: "次日" }] }],
  });
  assert.deepEqual(result.lossy_notes, ["保留提示"]);
  assert.deepEqual(result.maa_documents_by_cycle?.map((doc) => doc.plans[0]?.name), ["晚班", "次日"]);
  for (const doc of result.maa_documents_by_cycle!) {
    const exported = doc.plans[0]!;
    assert.equal(exported.drones, null);
    assert.deepEqual(exported.groups, [{ name: "甲组", operators: ["阿米娅", "能天使"] }]);
    assert.deepEqual(exported.rooms, {
      recycle: [{ operators: [], candidates: ["芬"] }],
      control: [{
        operators: [{ name: "阿米娅", skill: null }, "能天使"],
        candidates: ["香草"], skip: false, sort: true,
      }],
      training: [{ operatorsA: [], operatorsB: ["芬", "香草"] }],
    });
  }
});

test("preset download whitelists queues for all seven fixed-roster facilities without changing import context", () => {
  const slot = { operators: ["阿米娅"], preset_queue: 1, skip: false, sort: true, private_field: "omit" };
  const recycle = { operators: ["香草"], preset_queue: 2, private_field: "omit" };
  const plan: ContractMaaPlan = {
    name: "早班", Fiammetta: { enable: false, order: "pre", target: "" },
    rooms: {
      control: [slot], meeting: [slot], trading: [slot], power: [slot], hire: [slot],
      manufacture: [{ ...slot, product: "Pure Gold", preset_queue: 3 }],
      recycle: [recycle],
      dormitory: [{ operators: [], skip: false, sort: false, autofill: true }],
      processing: [{ operators: [], skip: true, sort: false }],
    },
  };
  const doc = { plans: [plan, { ...plan, name: "晚班" }] };
  const response = { target_format: "maa" as const, maa_document: doc, maa_documents_by_cycle: [doc] };
  assertValidScheduleExportResponse(response, "maa", 2);
  const result = toPublicScheduleExportData(response, true);
  assert.deepEqual(result.maa_document, result.maa_documents_by_cycle?.[0]);
  const rooms = result.maa_document!.plans[0]!.rooms;
  for (const kind of ["control", "meeting", "trading", "power", "hire"] as const) {
    assert.deepEqual(rooms[kind], [{ operators: ["阿米娅"], preset_queue: 1, skip: false, sort: true }]);
  }
  assert.deepEqual(rooms.manufacture, [{ operators: ["阿米娅"], product: "Pure Gold", preset_queue: 3, skip: false, sort: true }]);
  assert.deepEqual(rooms.recycle, [{ operators: ["香草"], preset_queue: 2 }]);
  assert.deepEqual(rooms.dormitory, plan.rooms.dormitory);
  assert.deepEqual(rooms.processing, plan.rooms.processing);
  const imported = toPublicScheduleImportData({
    detected_format: "maa", layout: { rooms: [] }, import_context: doc,
    schedule: { schedule_mode: "sequential", shifts: [{ duration_hours: 12 }, { duration_hours: 12 }] },
  });
  assert.equal(imported.import_context?.plans?.[0]?.rooms.control?.[0]?.preset_queue, undefined);
  assert.equal(imported.import_context?.plans?.[0]?.rooms.recycle?.[0]?.preset_queue, undefined);
  assert.equal(slot.preset_queue, 1);
});

test("a valid queue cannot mask invalid numbers, unsupported rooms or non-fixed rosters", () => {
  const slot = { operators: ["阿米娅"], preset_queue: 1, skip: false, sort: true };
  const plan: ContractMaaPlan = {
    name: "主班", rooms: { control: [slot] }, Fiammetta: { enable: false, order: "pre", target: "" },
  };
  for (const rooms of [
    ...[0, 4, 1.5, "1", true, null].map((preset_queue) => ({ manufacture: [{ ...slot, preset_queue }] })),
    { dormitory: [slot] }, { processing: [slot] }, { training: [slot] },
    { recycle: [{ ...slot, skip: true }] }, { power: [{ ...slot, operators: [] }] },
    { control: [{ ...slot, operators: ["芬", null] }] }, { meeting: [{ ...slot, operators: [{ name: "芬" }] }] },
    { control: [{ ...slot, candidates: ["芬"] }] }, { manufacture: [{ ...slot, autofill_slots: [0] }] },
    { trading: [{ ...slot, use_operator_groups: true }] }, { hire: [{ ...slot, autofill: true }] },
  ]) {
    const doc = { plans: [plan, { ...plan, rooms }] };
    assert.throws(() => assertValidScheduleExportResponse({ target_format: "maa", maa_document: doc }, "maa", 2), /preset queues/);
  }
  const response = { target_format: "maa", maa_document: { plans: [plan, plan] } };
  assert.throws(() => assertValidScheduleExportResponse(response, "maa", 3), /preset queues/);
  assert.throws(() => assertValidScheduleExportResponse({
    ...response, maa_documents_by_cycle: [{ plans: [] }],
  }, "maa", 2), /preset queues/);
});
