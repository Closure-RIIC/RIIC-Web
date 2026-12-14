import test from "node:test";
import assert from "node:assert/strict";
import type { ToolSet } from "ai";
import { definitions,groups,scopeTools } from "./index.ts";
import { baseRules,groupRules,DEFAULT_AGENT_SYSTEM_PROMPT } from "./rules.ts";

test("15 abilities, request-local activation and model-directed escalation",async () => {
  const names = Object.values(groups).flat();
  assert.equal(names.length,15);
  assert.deepEqual(Object.keys(definitions).sort(),[...names].sort());
  assert.equal(new Set(names).size,15);
  const make = () => Object.fromEntries(names.map(name=>[name,{execute:async()=>name}])) as ToolSet;
  const tools = make();
  const first = scopeTools(tools,[]);
  const other = scopeTools(make(),[]);
  assert.deepEqual(first.prepareStep().activeTools,groups["core-lookup"]);
  const execute = tools.load_agent_skill.execute!;
  await execute({id:"group:schedule-workflow"},{context:{},messages:[],toolCallId:"test"});
  assert.ok(first.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(!other.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(baseRules.length+groupRules["core-lookup"].length < DEFAULT_AGENT_SYSTEM_PROMPT.length/2);
});

test("multi-intent requests activate calculator and health tools together",()=>{
  const tools = Object.fromEntries(Object.values(groups).flat().map(name=>[name,{}])) as ToolSet;
  const session = scopeTools(tools,[{id:"a",role:"user",parts:[{type:"text",text:"查库存和专精耗时"}]}]);
  assert.ok(session.prepareStep().activeTools.includes("calculate_mastery"));
  assert.ok(session.prepareStep().activeTools.includes("analyze_stock_and_training"));
});
