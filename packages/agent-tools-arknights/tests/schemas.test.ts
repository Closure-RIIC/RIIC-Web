import assert from "node:assert/strict";
import { test } from "node:test";

import { createArknightsToolsets } from "../src/index.ts";
import { baseCtx, createFakes } from "./helpers.ts";

const { deps } = createFakes();
const tools: Record<string, { inputSchema: { safeParse(value: unknown): { success: boolean } } }> = {};
for (const toolset of createArknightsToolsets(deps)) Object.assign(tools, toolset.createTools(baseCtx()));

const ok = (name: string, input: unknown) => assert.equal(tools[name]!.inputSchema.safeParse(input).success, true, `${name} should accept ${JSON.stringify(input)}`);
const bad = (name: string, input: unknown) => assert.equal(tools[name]!.inputSchema.safeParse(input).success, false, `${name} should reject ${JSON.stringify(input)}`);

test("core-lookup schemas", () => {
  ok("resolve_operator", { query: "银灰" });
  bad("resolve_operator", { query: "   " });
  bad("resolve_operator", { query: "银灰", extra: 1 });
  ok("query_skills", { query: "赤金", tag: "生产力", limit: 30 });
  bad("query_skills", { query: "" });
  bad("query_skills", { query: "赤金", limit: 31 });
  ok("read_schedule", {});
  ok("read_schedule", { artifactId: "11111111-1111-4111-8111-111111111111" });
  bad("read_schedule", { artifactId: "not-a-uuid" });
});

test("knowledge schemas", () => {
  ok("kb_route", { question: "搓玉" });
  bad("kb_route", { question: "" });
  ok("kb_read", { path: "docs/a.md", offset: 0 });
  bad("kb_read", { path: "docs/a.md", offset: -1 });
  bad("kb_read", { path: "docs/a.md", offset: 1.5 });
  ok("load_agent_skill", { id: "skill-1" });
  bad("load_agent_skill", { id: "skill-1", extra: true });
});

test("calculator schemas", () => {
  ok("calculate_mastery", { targetOperator: "银灰", target: 3 });
  ok("calculate_mastery", { targetOperator: "银灰", current: 1, target: 2, environment: { sami: 5 } });
  bad("calculate_mastery", { targetOperator: "银灰", target: 4 });
  bad("calculate_mastery", { targetOperator: "银灰", current: 3, target: 3 });
  bad("calculate_mastery", { targetOperator: "银灰", target: 3, environment: { sami: 6 } }); // above configured max
  bad("calculate_mastery", { targetOperator: "银灰", target: 3, environment: { unknownEnv: 1 } });
  ok("calculate_recruitment", { tags: ["医疗干员"], minutes: 540, fourStarOnly: true });
  bad("calculate_recruitment", { tags: [] });
  bad("calculate_recruitment", { tags: ["不存在的词条"] });
  bad("calculate_recruitment", { tags: ["医疗干员", "减速", "高级资深干员", "医疗干员", "减速", "高级资深干员"] });
  bad("calculate_recruitment", { tags: ["医疗干员"], minutes: 65 });
  bad("calculate_recruitment", { tags: ["医疗干员"], minutes: 600 });
  ok("calculate_training", { operator: "银灰", targetElite: 2, targetLevel: 90, targetMasteries: [{ skill: 3, level: 3 }] });
  bad("calculate_training", { operator: "银灰", targetElite: 3, targetLevel: 90 });
  bad("calculate_training", { operator: "银灰", targetElite: 2, targetLevel: 91 });
  bad("calculate_training", { operator: "银灰", targetElite: 2, targetLevel: 90, targetModules: [{ module: "x", level: 4 }] });
});

test("account-health schemas", () => {
  ok("diagnose_account", {});
  ok("diagnose_account", { operators: ["银灰"] });
  bad("diagnose_account", { operators: [""] });
  ok("analyze_stock_and_training", {});
  bad("analyze_stock_and_training", { anything: 1 });
  const day = { lmd: 1, goldValue: 2, experience: 3 };
  ok("analyze_daily_production", { reportDays: [day, day, day] });
  bad("analyze_daily_production", { reportDays: [day, day] });
  bad("analyze_daily_production", { reportDays: [{ lmd: -1 }, day, day] });
  bad("analyze_daily_production", { reportDays: [{ lmd: 1, bogus: 1 }, day, day] });
  ok("diagnose_account_health", { demand: {} });
  ok("diagnose_account_health", { demand: { orundumPlan: "planned", loginCadence: "daily" } });
  bad("diagnose_account_health", {});
  bad("diagnose_account_health", { demand: { orundumPlan: "maybe" } });
});

test("schedule-workflow schemas", () => {
  ok("preview_solve_defaults", {});
  ok("preview_solve_defaults", { scene: "orundum" });
  bad("preview_solve_defaults", { scene: "other" });
  ok("solve_schedule", {});
  ok("solve_schedule", { layoutPreset: "342", scene: "orundum", rotation: "single_24", tradeOrders: ["originium", "gold"], fiammettaEnable: true });
  bad("solve_schedule", { layoutPreset: "999" });
  bad("solve_schedule", { rotation: "fiammetta_8_8_4_4" });
  bad("solve_schedule", { manufactureRecipes: ["silver"] });
  bad("solve_schedule", { boxSource: "excel" });
});
