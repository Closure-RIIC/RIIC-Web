import assert from "node:assert/strict";
import { test } from "node:test";

import { createArknightsToolsets, createScheduleWorkflowTools } from "../src/index.ts";
import { baseCtx, createFakes, run } from "./helpers.ts";

function scheduleToolset(fakes = createFakes({ withBilling: true, savedPlanLabel: "342" })) {
  const toolset = createArknightsToolsets(fakes.deps).find((candidate) => candidate.id === "schedule-workflow")!;
  return { ...fakes, toolset, spec: toolset.confirmations!.solve_schedule! };
}

test("schedule-workflow declares a native-approval confirmation spec for solve_schedule only", () => {
  const { toolset, spec } = scheduleToolset();
  assert.equal(toolset.requiresConfirmation, true);
  assert.deepEqual(Object.keys(toolset.confirmations!), ["solve_schedule"]);
  assert.deepEqual([spec.workflowKind, spec.reason], ["schedule_confirm", "confirm_solve_defaults"]);
  for (const other of createArknightsToolsets(createFakes().deps).filter((candidate) => candidate.id !== "schedule-workflow")) {
    assert.equal(other.confirmations, undefined, `${other.id} has no confirmations`);
  }
});

test("when(): only explicit instructions using a real pool may skip confirmation", async () => {
  const { spec } = scheduleToolset();
  assert.equal(await spec.when!({}), true);
  assert.equal(await spec.when!({ scene: "orundum" }), true);
  assert.equal(await spec.when!({ layoutPreset: "243", boxSource: "sample", rotation: "abc_12_12_12" }), true, "scene omitted is still an assumption");
  assert.equal(await spec.when!({ layoutPreset: "243", boxSource: "sample", rotation: "abc_12_12_12", scene: "balanced" }), true);
  const real = { layoutPreset: "243", boxSource: "skland", rotation: "abc_12_12_12", scene: "balanced" };
  assert.equal(await spec.when!(real, baseCtx({ userRequest: "帮我排个班" })), true);
  assert.equal(await spec.when!(real, baseCtx({ userRequest: "按243 森空岛 一天两换 常规排班" })), false);
  assert.equal(await spec.when!(real, baseCtx({ userRequest: "不要按243 森空岛 一天两换 常规排班" })), true);
});

test("describe(): resolves user-specific defaults from the per-run context and never charges or solves", async () => {
  const { spec, rec } = scheduleToolset();
  const description = await spec.describe({ scene: "orundum" }, baseCtx());
  assert.deepEqual(description.proposedConfig, { layout: "342", rotation: "abc_12_12_12", boxSource: "sample", recipe: "orundum", fiammettaEnable: false });
  assert.deepEqual(description.editableFields, ["layout", "rotation", "boxSource", "recipe"]);
  assert.equal(description.estimatedPoints, 3);
  assert.deepEqual(description.assumedFields, ["layout", "boxSource", "rotation"]);
  assert.ok(description.summary.includes("342"));
  assert.deepEqual([rec.solverRuns.length, rec.charges.length], [0, 0]);
  await assert.rejects(async () => spec.describe({}), /per-run tool context/, "missing ctx fails loudly instead of describing wrong defaults");
});

test("applyPatch(): the core's {...proposedConfig, ...patch} becomes explicit tool input, so the approved call solves with no marker", async () => {
  const { spec, deps, rec } = scheduleToolset();
  const original = { scene: "orundum" } as const;
  const proposed = (await spec.describe(original, baseCtx())).proposedConfig;
  const patched = spec.applyPatch!(original, { ...proposed, rotation: "abc_12_6_6", layout: "333" });
  assert.deepEqual(patched, { scene: "orundum", layoutPreset: "333", rotation: "abc_12_6_6", boxSource: "sample", fiammettaEnable: false });
  assert.equal(await spec.when!(patched), true, "explicit arguments alone are not authorization");
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ approvedCall: {toolCallId: "call-solve_schedule", toolName: "solve_schedule", input: patched, modified: true} })), "solve_schedule", patched);
  assert.equal(result.solved, true);
  assert.equal(result.confirmation.status, "modified");
  assert.equal(rec.solverRuns[0]!.rotation, "abc_12_6_6");
  assert.equal(result.defaultsApplied.layoutPreset, "333");
  assert.throws(() => spec.applyPatch!(original, { layout: "999" }), "invalid patch values are rejected");
  assert.throws(() => spec.applyPatch!(original, { ...proposed, extra: 1 }), "unknown keys are rejected");
});

test("defense in depth: an unapproved assumption-bearing call still returns the marker and never solves", async () => {
  const { deps, rec } = scheduleToolset();
  const result = await run(createScheduleWorkflowTools(deps, baseCtx()), "solve_schedule", {});
  assert.equal(result.status, "confirmation_required");
  assert.deepEqual([rec.solverRuns.length, rec.charges.length], [0, 0]);
});

test("the core's abortSignal alias cancels a running solve", async () => {
  const { deps } = createFakes({ solverDelayMs: 500 });
  deps.solveTimeoutMs = 10_000;
  const controller = new AbortController();
  const pending = run(createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm" }, abortSignal: controller.signal })), "solve_schedule", {
    layoutPreset: "243", boxSource: "sample", rotation: "abc_12_12_12", scene: "balanced",
  });
  setTimeout(() => controller.abort(new Error("用户取消")), 20);
  assert.deepEqual(await pending, { error: "用户取消" });
});

test("deterministic activation signals route typical requests to the right toolset", () => {
  const toolsets = createArknightsToolsets(createFakes().deps);
  const select = (text: string, page?: string) => toolsets.filter((toolset) => toolset.alwaysActive
    || (page && toolset.activation?.pages?.includes(page))
    || toolset.activation?.keywords?.some((keyword) => typeof keyword === "string" ? text.includes(keyword) : keyword.test(text))).map((toolset) => toolset.id);
  assert.deepEqual(select("帮我搓玉排个班"), ["core-lookup", "schedule-workflow"]);
  assert.deepEqual(select("银灰专三要多久"), ["core-lookup", "calculators"]);
  assert.deepEqual(select("给我做个账号体检"), ["core-lookup", "account-health"]);
  assert.deepEqual(select("你好"), ["core-lookup"]);
  assert.deepEqual(select("随便", "account-health"), ["core-lookup", "account-health"]);
});
