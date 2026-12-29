import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeMaaJson } from "@riic/arknights-domain/maa-safety";
import type { ContractMaaPlan } from "@riic/contracts/solver-http";
import { toPublicScheduleExportData, toPublicScheduleImportData } from "./public-plan.ts";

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

test("MAA import context and cycle downloads retain explicit queues without changing room order", () => {
  const fixed = { operators: ["A"], skip: false, sort: true };
  const plan = {
    name: "A", Fiammetta: { enable: false, order: "pre", target: "" },
    rooms: {
      control: [{ ...fixed, preset_queue: 1 }],
      trading: [fixed, { ...fixed, preset_queue: 2, skip: true }],
      power: [{ ...fixed, preset_queue: 3 }],
      meeting: [{ ...fixed, preset_queue: 2, candidates: ["B"] }],
      hire: [{ ...fixed, preset_queue: 1 }],
      manufacture: [{ ...fixed, preset_queue: 3, product: "Gold" }],
      recycle: [{ operators: ["B"], preset_queue: 2 }],
    },
  };
  const imported = toPublicScheduleImportData({
    detected_format: "maa", layout: { rooms: [] },
    schedule: { schedule_mode: "sequential", shifts: [{ duration_hours: 24 }] },
    import_context: { plans: [plan] },
  });
  assert.deepEqual(imported.import_context?.plans, [plan]);
  const restored = JSON.parse(JSON.stringify(imported.import_context));
  const result = toPublicScheduleExportData({
    target_format: "maa", maa_document: restored, maa_documents_by_cycle: [restored],
  });
  assert.deepEqual(result.maa_document?.plans, [plan]);
  assert.deepEqual(result.maa_documents_by_cycle?.[0]?.plans, [plan]);
});

test("MAA projection omits unsupported, malformed and private queue data", () => {
  const fixed = { operators: ["A"], skip: false, sort: false };
  const invalid = [0, 4, 1.5, "2", true, null, { path: "private" }];
  const rooms = {
    trading: invalid.map(preset_queue => ({ ...fixed, preset_queue })),
    recycle: [{ ...fixed, preset_queue: "1" }],
    dormitory: [{ ...fixed, preset_queue: 1 }],
    processing: [{ ...fixed, preset_queue: 2 }],
    training: [{ operatorsA: ["B"], preset_queue: 3 }],
  };
  const plan = { name: "A", rooms } as unknown as ContractMaaPlan;
  const result = toPublicScheduleExportData({ target_format: "maa", maa_document: { plans: [plan] } });
  assert.deepEqual(result.maa_document?.plans[0]?.rooms, {
    trading: invalid.map(() => fixed), recycle: [fixed], dormitory: [fixed],
    processing: [fixed], training: [{ operatorsA: ["B"] }],
  });
});

test("MAA sanitizer keeps recycle candidates and valid queues without mutating the draft", () => {
  const source = {
    title: "A", plans: [{ name: "A", rooms: {
      recycle: [{ operators: ["A"], candidates: ["B"], preset_queue: 3 as const }],
      dormitory: [{ operators: [], preset_queue: 1 as const }],
    } }],
  };
  const cleaned = sanitizeMaaJson(source);
  assert.deepEqual(cleaned.plans[0]?.rooms.recycle, source.plans[0]?.rooms.recycle);
  assert.deepEqual(cleaned.plans[0]?.rooms.dormitory, [{ operators: [] }]);
  assert.equal(source.plans[0]?.rooms.dormitory[0]?.preset_queue, 1);
});
