import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_OPTIONS, evaluateManual, manualTemplate, parseWorkspace } from "@riic/endfield-solver/index.mjs";
import { buildManualEvaluationPayload } from "../src/manual-evaluation-payload.ts";

const options = {
  ...DEFAULT_OPTIONS,
  levels: { center: 5, mfg1: 1, mfg2: 3, grow: 0, guest: 0 },
  grow: { 晶植: 0, 菌类: 0, 矿物: 0 },
};

test("buildManualEvaluationPayload strips empty draft slots without mutating draft and evaluates cleanly", () => {
  const draft = manualTemplate(options).map(room =>
    room.key === "制造舱2" ? { ...room, a: ["", "小刻", ""], b: ["", "", ""] } : room,
  );
  const restored = parseWorkspace(JSON.stringify({
    version: 1,
    operators: [{ name: "小刻", elite: 4 }],
    options,
    manual: draft,
  }));
  assert.deepEqual(restored.manual.find(room => room.key === "制造舱2").a, ["", "小刻", ""]);
  assert.deepEqual(restored.manual.find(room => room.key === "制造舱2").b, ["", "", ""]);

  const payload = buildManualEvaluationPayload(restored, restored.manual);
  // Original workspace draft remains untouched with positional "" placeholders.
  assert.deepEqual(restored.manual.find(room => room.key === "制造舱2").a, ["", "小刻", ""]);
  assert.deepEqual(restored.manual.find(room => room.key === "制造舱2").b, ["", "", ""]);
  // Worker payload strips empty slots for evaluateManual.
  assert.deepEqual(payload.assignments.find(room => room.key === "制造舱2").a, ["小刻"]);
  assert.deepEqual(payload.assignments.find(room => room.key === "制造舱2").b, []);

  const evaluated = evaluateManual(payload.input, payload.assignments);
  assert.equal(evaluated.verification.ok, true, evaluated.verification.errors.join("; "));
  const mfg2 = evaluated.rooms.find(room => room.key === "制造舱2");
  assert.deepEqual(mfg2.a, ["小刻"]);
  assert.deepEqual(mfg2.b, []);
  assert.ok(Math.abs(mfg2.bonusA - 0.82) < 1e-9);
  assert.equal(mfg2.bonusB, null);
  assert.equal(evaluated.rooms.find(room => room.key === "制造舱1").value, 0);
});

test("buildManualEvaluationPayload handles all-empty draft slots with zero output", () => {
  const emptyDraft = manualTemplate(options).map(room => ({
    ...room,
    a: Array(room.slots).fill(""),
    b: Array(room.slots).fill(""),
  }));
  const restored = parseWorkspace(JSON.stringify({ version: 1, operators: [], options, manual: emptyDraft }));
  const payload = buildManualEvaluationPayload(restored, restored.manual);
  assert.ok(payload.assignments.every(room => room.a.length === 0 && room.b.length === 0));
  const evaluated = evaluateManual(payload.input, payload.assignments);
  assert.equal(evaluated.verification.ok, true, evaluated.verification.errors.join("; "));
  assert.ok(evaluated.rooms.every(room => room.value === 0 && room.bonusA === null && room.bonusB === null));
});
