import assert from "node:assert/strict";
import test from "node:test";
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
