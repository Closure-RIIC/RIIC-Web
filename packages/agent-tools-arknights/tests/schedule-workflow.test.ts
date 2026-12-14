import assert from "node:assert/strict";
import { test } from "node:test";

import { PRESETS, buildBlueprint, factoryRecipeFor, tradeOrderFor } from "@riic/arknights-domain/blueprint";

import {
  SCHEDULE_CONFIRMATION_REQUIRED, createArknightsToolsets, createScheduleWorkflowTools, isScheduleConfirmationRequired,
  scheduleConfirmationDecisionSchema,
} from "../src/index.ts";
import { baseCtx, createFakes, fakeSklandSnapshot, run } from "./helpers.ts";

const FULL = { layoutPreset: "243", boxSource: "sample", rotation: "abc_12_12_12", scene: "balanced" } as const;

test("preview_solve_defaults infers the layout from the latest saved plan and applies the orundum scene with real domain recipes", async () => {
  const { deps } = createFakes({ savedPlanLabel: "342" });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx()), "preview_solve_defaults", { scene: "orundum" });
  assert.equal(result.layoutPreset, "342");
  assert.equal(result.layoutSource, "来自最近一次保存的排班");
  assert.equal(result.boxSource, "sample");
  assert.equal(result.rotation, "abc_12_12_12");
  assert.equal(result.fiammettaEnable, false);
  // 342 orundum default: 3 gold + 1 originium factory lines, 2 gold + 1 originium trade orders.
  assert.deepEqual(result.factoryRecipes, ["gold", "gold", "gold", "originium"]);
  assert.deepEqual(result.tradeOrders, ["gold", "gold", "originium"]);
  assert.equal(result.scenarioNote, "搓玉默认配置已应用（贸易线 + 碎片线两条都配齐）。");
});

test("preview_solve_defaults prefers the in-game Skland layout and a real operator pool; 153 has no orundum default", async () => {
  const { deps } = createFakes({ skland: fakeSklandSnapshot({ layoutLabel: "153" }), savedPlanLabel: "342" });
  const tools = createScheduleWorkflowTools(deps, baseCtx());
  const orundum = await run(tools, "preview_solve_defaults", { scene: "orundum" });
  assert.deepEqual([orundum.layoutPreset, orundum.layoutSource, orundum.boxSource], ["153", "来自当前游戏内基建布局", "skland"]);
  assert.ok(orundum.scenarioNote.includes("没有标准搓玉默认配置"));
  const defaultFactories = buildBlueprint(PRESETS.find((preset) => preset.label === "153")!).rooms
    .filter((room) => room.kind === "factory").map((room) => factoryRecipeFor(room));
  assert.deepEqual(orundum.factoryRecipes, defaultFactories, "layout defaults are untouched when no scene default exists");
  const money = await run(tools, "preview_solve_defaults", { scene: "money" });
  assert.ok(money.factoryRecipes.every((recipe: string) => recipe === "gold"));
  assert.ok(money.tradeOrders.every((order: string) => order === "gold"));
  assert.ok(buildBlueprint(PRESETS[0]!).rooms.some((room) => tradeOrderFor(room) !== undefined));
});

test("preview_solve_defaults falls back to 243 and the MAA pool when Skland is unavailable", async () => {
  const maa = [{ id: "char_272_strong", name: "孑", elite: 2, level: 70, own: true, potential: 6, rarity: 4 }];
  const { deps } = createFakes({ skland: new Error("下线"), maaOperbox: maa });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx()), "preview_solve_defaults", {});
  assert.deepEqual([result.layoutPreset, result.layoutSource, result.boxSource], ["243", "未找到可推断的布局，使用默认值", "maa"]);
});

// ───────── solve_schedule: human-in-the-loop gate ─────────

test("a model that supplies a complete sample configuration still needs consent", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx()), "solve_schedule", FULL);
  assert.equal(result.status, "confirmation_required");
  assert.equal(rec.solverRuns.length, 0);
  assert.equal(rec.charges.length, 0);
});

test("solve_schedule with user confirmation charges once and binds the artifact to the thread", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  const tools = createScheduleWorkflowTools(deps, baseCtx({ threadId: "thread-1", confirmation: { decision: "confirm" } }));
  const result = await run(tools, "solve_schedule", FULL);
  assert.equal(result.solved, true);
  assert.equal(result.confirmation.status, "confirmed");
  assert.equal(result.artifactId, "11111111-1111-4111-8111-111111111111");
  assert.equal(rec.solverRuns.length, 1);
  assert.deepEqual(rec.charges.map((charge) => charge.userId), ["user-1"]);
  assert.deepEqual(result.billing, { pointsCharged: 3, usageId: "usage-1", remainingPoints: 7 });
  assert.equal(rec.saved[0]!.conversationId, "thread-1");
  assert.equal(rec.solverRuns[0]!.sourceName, "243 全精二示例");
  assert.equal(result.goldBalance.netGoldBars, 7);
  assert.equal(result.defaultsApplied.layoutSource, "由博士指定");
  assert.ok(result.workbenchSession, "workbench handoff payload is kept for the UI card");
});

test("solve_schedule that would assume defaults suspends BEFORE any solve or charge and returns the confirmation payload", async () => {
  const { deps, rec } = createFakes({ withBilling: true, savedPlanLabel: "342" });
  const tools = createScheduleWorkflowTools(deps, baseCtx());
  const result = await run(tools, "solve_schedule", { scene: "orundum" });
  assert.equal(isScheduleConfirmationRequired(result), true);
  assert.equal(result.status, SCHEDULE_CONFIRMATION_REQUIRED);
  assert.equal(result.solved, false);
  assert.deepEqual(rec.solverRuns, []);
  assert.deepEqual(rec.charges, []);
  assert.deepEqual(rec.saved, []);
  const payload = result.confirmation;
  assert.deepEqual([payload.workflowKind, payload.reason, payload.estimatedPoints], ["schedule_confirm", "confirm_solve_defaults", 3]);
  assert.deepEqual(payload.proposedConfig, { layout: "342", rotation: "abc_12_12_12", boxSource: "sample", recipe: "orundum", fiammettaEnable: false });
  assert.deepEqual(payload.assumedFields, ["layout", "boxSource", "rotation"]);
  assert.deepEqual(payload.editableFields, ["layout", "rotation", "boxSource", "recipe"]);
  assert.equal(payload.expiresAt, "2026-12-15T00:00:00.000Z");
  assert.ok(payload.summary.includes("示例干员池") && payload.summary.includes("342") && payload.summary.includes("搓玉"));
});

test("a confirm decision solves exactly the proposed configuration", async () => {
  const { deps, rec } = createFakes({ withBilling: true, savedPlanLabel: "342" });
  const tools = createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm", idempotencyKey: "ignored-extra-field" } }));
  const result = await run(tools, "solve_schedule", { scene: "orundum" });
  assert.equal(result.solved, true);
  assert.deepEqual(result.confirmation, { status: "confirmed", assumedFields: ["layout", "boxSource", "rotation"] });
  assert.equal(rec.charges.length, 1);
  assert.deepEqual(result.factoryRecipes, ["gold", "gold", "gold", "originium"]);
  assert.equal(rec.solverRuns[0]!.rotation, "abc_12_12_12");
  assert.equal(result.defaultsApplied.layoutPreset, "342");
});

test("a modify decision applies the user's patch (layout, rotation, scene) and nothing else is re-inferred", async () => {
  const { deps, rec } = createFakes({ savedPlanLabel: "342" });
  const confirmation = { decision: "modify", patch: { layout: "243", rotation: "abc_12_6_6", recipe: "money", fiammettaEnable: true } };
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation })), "solve_schedule", { scene: "orundum" });
  assert.equal(result.solved, true);
  assert.equal(result.confirmation.status, "modified");
  assert.equal(result.defaultsApplied.layoutPreset, "243");
  assert.equal(result.defaultsApplied.scenario, "money");
  assert.ok(result.factoryRecipes.every((recipe: string) => recipe === "gold"));
  assert.equal(rec.solverRuns[0]!.rotation, "abc_12_6_6");
  assert.equal(rec.solverRuns[0]!.fiammettaEnable, true);
  assert.equal(rec.solverRuns[0]!.layout.rooms.filter((room) => room.kind === "factory").length, 4);
});

test("a cancel decision never reaches the solver or billing", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "cancel" } })), "solve_schedule", {});
  assert.deepEqual([result.solved, result.cancelled], [false, true]);
  assert.deepEqual([rec.solverRuns.length, rec.charges.length, rec.saved.length], [0, 0, 0]);
});

test("untrusted resume values are validated: bad decisions and unknown patch fields fail closed", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  for (const confirmation of [
    { decision: "yolo" }, { decision: "modify" }, { decision: "modify", patch: { layout: "999" } },
    { decision: "modify", patch: { notAField: 1 } }, "confirm", null,
  ]) {
    const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation })), "solve_schedule", {});
    assert.equal(result.code, "confirmation_invalid", JSON.stringify(confirmation));
  }
  assert.deepEqual([rec.solverRuns.length, rec.charges.length], [0, 0]);
  assert.equal(scheduleConfirmationDecisionSchema.safeParse({ decision: "modify", patch: { rotation: "single_24" } }).success, true);
});

test("an inline confirm hook receives the payload and its resolved value drives the solve", async () => {
  const { deps, rec } = createFakes();
  let received: unknown;
  const ctx = baseCtx({ confirm: async (payload) => { received = payload; return { decision: "modify", patch: { boxSource: "sample", layout: "333" } }; } });
  const result = await run(createScheduleWorkflowTools(deps, ctx), "solve_schedule", {});
  assert.equal((received as { workflowKind: string }).workflowKind, "schedule_confirm");
  assert.equal(result.defaultsApplied.layoutPreset, "333");
  assert.equal(rec.solverRuns.length, 1);
});

test("control-flow errors from the confirm hook (LangGraph GraphInterrupt) are re-thrown, not turned into tool errors", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  const interrupt = Object.assign(new Error("interrupted"), { name: "GraphInterrupt" });
  const ctx = baseCtx({ confirm: async () => { throw interrupt; } });
  await assert.rejects(() => run(createScheduleWorkflowTools(deps, ctx), "solve_schedule", {}), (error: Error) => error === interrupt);
  assert.deepEqual([rec.solverRuns.length, rec.charges.length], [0, 0]);
  assert.ok(!rec.telemetry.some((event) => event.tool === "solve_schedule" && event.failed), "an interrupt is not a failed tool call");
  // ...whereas an ordinary error inside the hook is shaped as a tool error.
  const broken = baseCtx({ confirm: async () => { throw new Error("hook failed"); } });
  assert.deepEqual(await run(createScheduleWorkflowTools(deps, broken), "solve_schedule", {}), { error: "hook failed" });
});

// ───────── solve_schedule: execution & billing safety ─────────

test("gateway billing skips the per-call charge; the result marks token settlement as pending", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ gatewayBilling: true, confirmation: { decision: "confirm" } })), "solve_schedule", FULL);
  assert.deepEqual(rec.charges, []);
  assert.deepEqual(result.billing, { pendingSettlement: true });
});

test("a failing solver refunds the charge and surfaces a tool error", async () => {
  const { deps, rec } = createFakes({ withBilling: true, solverFails: true });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm" } })), "solve_schedule", FULL);
  assert.deepEqual(result, { error: "solver exploded" });
  assert.deepEqual(rec.refunds, ["usage-1"]);
  assert.deepEqual(rec.saved, []);
});

test("a solver timeout refunds the charge", async () => {
  const { deps, rec } = createFakes({ withBilling: true, solverDelayMs: 200 });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm" } })), "solve_schedule", FULL);
  assert.ok(result.error.startsWith("求解超时"));
  assert.deepEqual(rec.refunds, ["usage-1"]);
});

test("unavailable MAA source is rejected before billing", async () => {
  const { deps, rec } = createFakes({ withBilling: true });
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm" } })), "solve_schedule", { ...FULL, boxSource: "maa" });
  assert.ok(result.error.includes("没有可用的 MAA 上传数据"));
  assert.deepEqual([rec.charges.length, rec.solverRuns.length], [0, 0]);
});

test("explicit recipe and order overrides win over the scene defaults", async () => {
  const { deps, rec } = createFakes();
  const result = await run(createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm" } })), "solve_schedule", {
    ...FULL, scene: "orundum", manufactureRecipes: ["originium"], tradeOrders: ["originium"],
  });
  assert.equal(result.factoryRecipes[0], "originium");
  assert.equal(result.tradeOrders[0], "originium");
  assert.equal(rec.solverRuns[0]!.layout.rooms.filter((room) => room.kind === "trade_post").length, 2);
});

test("solve_schedule hides the workbench session from the model but keeps it in the tool output", async () => {
  const { deps } = createFakes();
  const tools = createScheduleWorkflowTools(deps, baseCtx({ confirmation: { decision: "confirm" } })) as unknown as {
    solve_schedule: { toModelOutput: (arg: { output: unknown }) => { type: string; value: string } };
  };
  const output = await run(tools, "solve_schedule", FULL);
  assert.ok(output.workbenchSession);
  const modelView = tools.solve_schedule.toModelOutput({ output });
  assert.equal(modelView.type, "text");
  assert.ok(!modelView.value.includes("workbenchSession"));
  assert.equal(JSON.parse(modelView.value).solved, true);
});

test("the schedule-workflow toolset requires confirmation, and read_schedule sees what solve_schedule saved in the same request", async () => {
  const { deps } = createFakes();
  const toolsets = createArknightsToolsets(deps);
  const ctx = baseCtx({ threadId: "thread-1", confirmation: { decision: "confirm" } });
  const byId = Object.fromEntries(toolsets.map((toolset) => [toolset.id, toolset]));
  assert.equal(byId["schedule-workflow"]!.requiresConfirmation, true);
  const solved = await run(byId["schedule-workflow"]!.createTools(ctx), "solve_schedule", FULL);
  assert.equal(solved.solved, true);
  // Same request context → same schedule context: the new artifact becomes the active reference immediately.
  const read = await run(byId["core-lookup"]!.createTools(ctx), "read_schedule", {});
  assert.equal(read.available, true);
  assert.equal(read.artifactId, solved.artifactId);
  assert.equal(read.goldBalance.netGoldBars, 7);
  // A different conversation cannot read it even if it somehow carries the id.
  const foreign = await run(byId["core-lookup"]!.createTools(baseCtx({ threadId: "thread-2", scheduleReferences: [solved.artifactId] })), "read_schedule", {});
  assert.equal(foreign.available, false);
});
