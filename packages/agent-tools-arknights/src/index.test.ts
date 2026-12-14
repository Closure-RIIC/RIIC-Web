import test from "node:test";
import assert from "node:assert/strict";
import type { ToolSet } from "ai";
import { z } from "zod";
import { definitions,groups,requestedGroups,scopeTools } from "./index.ts";
import { baseRules,groupRules } from "./rules.ts";

test("inventory/report/layout trade-offs plan in isolation, single mastery stays on the calculator", () => {
  const route = (text: string) => requestedGroups([{ id: "test", role: "user", parts: [{ type: "text", text }] }]);
  for (const text of ["结合库存和三日报表评估是否换布局并给培养顺序", "帮我结合库存和三日报表评估要不要改布局并给出培养顺序"]) {
    assert.deepEqual(route(text), { selected: ["calculators", "account-health", "schedule-workflow"], planning: true });
  }
  assert.deepEqual(route("帮我算专精方案"), { selected: ["calculators"], planning: false });
  assert.deepEqual(route("帮我搓玉"), { selected: ["schedule-workflow"], planning: false });
});

test("15 abilities, request-local activation and model-directed escalation",async () => {
  const names = Object.values(groups).flat();
  assert.equal(names.length,15);
  assert.deepEqual(Object.keys(definitions).sort(),[...names].sort());
  assert.equal(new Set(names).size,15);
  const make = () => Object.fromEntries(names.map(name=>[name,{inputSchema:z.unknown(),execute:async()=>name}])) as ToolSet;
  const tools = make();
  const first = scopeTools(tools,[]);
  const other = scopeTools(make(),[]);
  assert.deepEqual(first.prepareStep().activeTools,groups["core-lookup"]);
  const execute = tools.load_agent_skill.execute!;
  await execute({id:"group:schedule-workflow"},{context:{},messages:[],toolCallId:"test"});
  assert.ok(first.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(!other.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(baseRules.length+groupRules["core-lookup"].length < 5338 / 2, "less than half of the legacy built-in rules alone");
});

test("multi-intent requests activate calculator and health tools together",()=>{
  const tools = Object.fromEntries(Object.values(groups).flat().map(name=>[name,{}])) as ToolSet;
  const session = scopeTools(tools,[{id:"a",role:"user",parts:[{type:"text",text:"查库存和专精耗时"}]}]);
  assert.ok(session.prepareStep().activeTools.includes("calculate_mastery"));
  assert.ok(session.prepareStep().activeTools.includes("analyze_stock_and_training"));
});

test("inactive and parallel interrupt calls cannot bypass the request-local tool gate", async () => {
  const tools = {
    load_agent_skill: { execute: async () => ({}) },
    solve_schedule: { execute: async () => ({ confirmationRequired: true }) },
  } as unknown as ToolSet;
  const scoped = scopeTools(tools, []);
  const options = { context: {}, messages: [], toolCallId: "call" };
  const solve = () => tools.solve_schedule.execute!({}, options);
  scoped.prepareStep();
  assert.ok("error" in (await solve() as object));
  await tools.load_agent_skill.execute!({ id: "group:schedule-workflow" }, options);
  assert.ok("error" in (await solve() as object), "group activation takes effect in the next turn");
  scoped.addChoice({ inputSchema: z.unknown(), execute: async () => ({ choose: true }) });
  scoped.prepareStep();
  const results = await Promise.all([solve(), solve(), tools.request_plan_choice.execute!({}, options)]);
  assert.equal(results.filter(output => "confirmationRequired" in (output as object)).length, 1);
  assert.equal(results.filter(output => "error" in (output as object)).length, 2);
});

test("a simple follow-up resets complex routing and all built-in group rules fit the prompt budget", () => {
  const tools = Object.fromEntries(Object.values(groups).flat().map(name => [name, {}])) as ToolSet;
  const turn = (text: string) => ({ id: text, role: "user" as const, parts: [{ type: "text" as const, text }] });
  const last = turn("综合规划排班和库存");
  assert.ok(scopeTools(tools, [last]).planning);
  const next = scopeTools(tools, [last, turn("你好")]);
  assert.equal(next.planning, false);
  assert.deepEqual(next.prepareStep().activeTools, groups["core-lookup"]);
  assert.ok([baseRules, ...Object.values(groupRules)].join("\n").length < 5338 / 2);
});
