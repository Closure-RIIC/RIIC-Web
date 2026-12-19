import test from "node:test";
import assert from "node:assert/strict";
import type { ToolSet } from "ai";
import { z } from "zod";
import { definitions, expandTerms, operatorSearchTerms, groups, requestedGroups, scopeTools, type ToolFactories } from "./index.ts";
import { AGENT_ANSWER_RULES, baseRules, groupRules } from "./rules.ts";

function factories(tools: ToolSet): ToolFactories {
  const build = () => tools;
  return {
    "core-lookup": build, "knowledge-rag": build, calculators: build,
    "account-health": build, "schedule-workflow": build,
  };
}

test("inventory/report/layout trade-offs plan in isolation, single mastery stays on the calculator", () => {
  const route = (text: string) => requestedGroups([{ id: "test", role: "user", parts: [{ type: "text", text }] }]);
  for (const text of ["结合库存和三日报表评估是否换布局并给培养顺序", "帮我结合库存和三日报表评估要不要改布局并给出培养顺序"]) {
    assert.deepEqual(route(text), { selected: ["calculators", "account-health", "schedule-workflow"], planning: true });
  }
  assert.deepEqual(route("帮我算专精方案"), { selected: ["calculators"], planning: false });
  assert.deepEqual(route("帮我搓玉"), { selected: ["schedule-workflow"], planning: false });
});

test("short schedule follow-ups only preload the workflow with a current reference", async () => {
  const ask = async (text: string, hasScheduleReference: boolean) => {
    const session = await scopeTools(factories({}), [
      { id: "question", role: "user", parts: [{ type: "text", text }] },
    ], { hasScheduleReference });
    return session.activeGroups();
  };
  for (const query of ["还剩多少赤金？", "等效赤金有算進去嗎？", "How many gold bars are left?"]) {
    assert.deepEqual(await ask(query, true), ["core-lookup", "schedule-workflow"]);
    assert.deepEqual(await ask(query, false), ["core-lookup"]);
  }
  assert.deepEqual(await ask("阿米娅是谁", true), ["core-lookup"]);
  assert.deepEqual(await ask("我的库存有多少赤金", true), ["core-lookup", "account-health"]);
});

test("production feasibility stays read-only after earlier proposals and dynamic activation", async () => {
  const tools = Object.fromEntries(Object.values(groups).flat().map(name => [name, {
    inputSchema: z.unknown(), execute: async () => name,
  }])) as ToolSet;
  const ask = (text: string, reference = false) => scopeTools(factories(tools), [
    { id: "first", role: "user", parts: [{ type: "text", text: "帮我排个搓玉的班" }] },
    { id: "next", role: "user", parts: [{ type: "text", text }] },
  ], { hasScheduleReference: reference });
  for (const query of [
    "一天赚六万龙门币可行吗", "这套排班一天能产6万龙门币吗？", "日產六萬龍門幣有可能嗎？",
    "帮我看看这个排班一天能赚多少龙门币？", "请问搓玉时的收益如何？", "Can I earn 60k LMD a day?",
  ]) {
    const session = await ask(query);
    assert.ok(session.prepareStep().activeTools.includes("analyze_daily_production"));
    await session.tools.load_agent_skill.execute!({ id: "group:schedule-workflow" }, { context: {}, messages: [], toolCallId: "check" });
    assert.ok(session.prepareStep().activeTools.includes("read_schedule"));
    assert.ok(!session.prepareStep().activeTools.includes("solve_schedule"));
    assert.equal(session.tools.solve_schedule, undefined);
    const existing = await ask(query, true);
    assert.ok(existing.prepareStep().activeTools.includes("read_schedule"));
    assert.ok(!existing.prepareStep().activeTools.includes("solve_schedule"));
  }
  for (const query of ["帮我排一套日产六万龙门币的方案", "能不能帮我安排一个日赚6万龙门币的排班？",
    "把排班改成纯产钱可以吗", "Can you generate a schedule for 60k LMD per day?"]) {
    assert.ok((await ask(query)).prepareStep().activeTools.includes("solve_schedule"), query);
  }
});

test("natural requests and short replies reach the original workflow without extra setup calls", () => {
  const route = (...questions: string[]) => requestedGroups(questions.map((text, index) =>
    ({ id: String(index), role: "user", parts: [{ type: "text", text }] })));
  for (const query of ["帮我排个班", "给我搞一套纯产钱的", "我想合成玉，帮我安排一下", "帮我排個班", "帮我排个243班", "幫我排一個 333"]) {
    assert.deepEqual(route(query), { selected: ["schedule-workflow"], planning: false });
  }
  assert.deepEqual(route("阿米娅从未专精到专三", "那维娜呢？"), { selected: ["calculators"], planning: false });
  assert.deepEqual(route("帮我排个班", "你好"), { selected: [], planning: false });
  for (const query of ["抽卡欧不欧", "查最近的尋訪紀錄", "中坚垫了多少抽", "最近抽卡花了多少合成玉", "Which banners did I pull on?", "How close am I to pity?"]) {
    assert.deepEqual(route(query), { selected: ["account-health"], planning: false });
  }
  assert.deepEqual(route("我抽到了谁", "那煌呢？"), { selected: ["account-health"], planning: false });
  assert.deepEqual(route("我当前的基建布局是什么"), { selected: ["account-health"], planning: false });
  assert.deepEqual(route("帮我调整我的布局"), { selected: ["schedule-workflow"], planning: false });
  assert.deepEqual(route("我适合搓玉吗？"), { selected: ["account-health"], planning: false });
  assert.deepEqual(route("公招，治疗、远程位"), { selected: ["calculators"], planning: false });
});

test("default preview lets the assistant speak before a later turn can ask to solve", async () => {
  const tools = {
    preview_solve_defaults: { execute: async () => ({ layoutPreset: "243" }) },
    solve_schedule: { execute: async () => ({ confirmationRequired: true }) },
  } as unknown as ToolSet;
  const message = { id: "request", role: "user" as const, parts: [{ type: "text" as const, text: "帮我排个班" }] };
  const session = await scopeTools(factories(tools), [message]);
  const call = { context: {}, messages: [], toolCallId: "call" };
  assert.match(session.rules, /preview_solve_defaults/);
  await session.tools.preview_solve_defaults.execute!({}, call);
  assert.ok(!session.prepareStep().activeTools.includes("solve_schedule"));
  assert.equal(session.tools.solve_schedule.execute, undefined);
  assert.ok("error" in (await session.approvals.get("solve_schedule")!({}, call) as object));
  const next = await scopeTools(factories(tools), [message,
    { id: "follow", role: "user", parts: [{ type: "text", text: "就按这个来" }] }], { previousSchedulePreview: true });
  assert.ok(next.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(!next.prepareStep().activeTools.includes("preview_solve_defaults"));
  for (const text of ["可以再预览一下吗？", "好奇一天三换怎么样", "可以改成一天三换先看看吗？"]) {
    const followUp = await scopeTools(factories(tools), [message,
      { id: "follow", role: "user", parts: [{ type: "text", text }] }], { previousSchedulePreview: true });
    assert.ok(followUp.prepareStep().activeTools.includes("preview_solve_defaults"), text);
    assert.doesNotMatch(followUp.rules, /博士明确同意采用/, text);
  }
  const unrelated = await scopeTools(factories(tools), [message,
    { id: "other", role: "user", parts: [{ type: "text", text: "可以算公招吗？" }] }], { previousSchedulePreview: true });
  assert.deepEqual(unrelated.activeGroups(), ["core-lookup", "calculators"]);
  for (const text of ["就按这个来", "好的", "Yes!"]) {
    const pending = await scopeTools(factories(tools), [message,
      { id: "confirm", role: "user", parts: [{ type: "text", text }] }], { hasPendingSchedule: true });
    assert.ok(!pending.prepareStep().activeTools.includes("solve_schedule"));
    assert.ok(!pending.prepareStep().activeTools.includes("preview_solve_defaults"));
  }
  const preview = await scopeTools(factories(tools), [message,
    { id: "again", role: "user", parts: [{ type: "text", text: "可以再预览一下吗？" }] }], { previousSchedulePreview: true });
  assert.ok(!preview.prepareStep().activeTools.includes("solve_schedule"));
  assert.match(next.rules, /点击确认后才执行/);
});

test("gacha tools use strict archive, range, date and pagination inputs", () => {
  const summary = definitions.get_gacha_summary.inputSchema;
  const records = definitions.query_gacha_records.inputSchema;
  assert.deepEqual(summary.parse({ timeRange: "30d" }), { timeRange: "30d" });
  assert.ok(!summary.safeParse({ uid: "123" }).success);
  assert.ok(!summary.safeParse({ timeRange: "7d" }).success);
  assert.ok(!summary.safeParse({ userId: "other" }).success);
  assert.equal(records.parse({ operatorName: " 煌 ", fromDate: "2024-02-29" }).operatorName, "煌");
  for (const invalid of [{ operatorName: " " }, { fromDate: "2026-02-29" }, { offset: -1 }, { limit: 51 }, { userId: "other" }]) {
    assert.ok(!records.safeParse(invalid).success);
  }
});

test("17 abilities, request-local activation and model-directed escalation",async () => {
  const names = Object.values(groups).flat();
  assert.equal(names.length,17);
  assert.deepEqual(Object.keys(definitions).sort(),[...names].sort());
  assert.equal(new Set(names).size,17);
  const make = () => Object.fromEntries(names.map(name=>[name,{inputSchema:z.unknown(),execute:async()=>name}])) as ToolSet;
  const tools = make();
  const first = await scopeTools(factories(tools), []);
  const other = await scopeTools(factories(tools), []);
  assert.deepEqual(first.prepareStep().activeTools,groups["core-lookup"]);
  const execute = first.tools.load_agent_skill.execute!;
  await execute({id:"group:schedule-workflow"},{context:{},messages:[],toolCallId:"test"});
  assert.ok(first.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(!other.prepareStep().activeTools.includes("solve_schedule"));
  assert.ok(baseRules.length+groupRules["core-lookup"].length < 5338 / 2, "less than half of the legacy built-in rules alone");
});

test("multi-intent requests activate calculator and health tools together",async()=>{
  const tools = Object.fromEntries(Object.values(groups).flat().map(name=>[name,{}])) as ToolSet;
  const session = await scopeTools(factories(tools),[{id:"a",role:"user",parts:[{type:"text",text:"查库存和专精耗时"}]}]);
  assert.ok(session.prepareStep().activeTools.includes("calculate_mastery"));
  assert.ok(session.prepareStep().activeTools.includes("analyze_stock_and_training"));
});

test("inactive and parallel interrupt calls cannot bypass the request-local tool gate", async () => {
  const tools = {
    load_agent_skill: { execute: async () => ({}) },
    solve_schedule: { execute: async () => ({ confirmationRequired: true }) },
  } as unknown as ToolSet;
  const scoped = await scopeTools(factories(tools), []);
  const options = { context: {}, messages: [], toolCallId: "call" };
  const solve = () => scoped.approvals.get("solve_schedule")!({}, options);
  scoped.prepareStep();
  assert.ok(!Object.hasOwn(scoped.tools, "solve_schedule"));
  await scoped.tools.load_agent_skill.execute!({ id: "group:schedule-workflow" }, options);
  assert.equal(scoped.tools.solve_schedule.execute, undefined, "SDK cannot execute a billable tool");
  assert.ok(scoped.approvals.has("solve_schedule"));
  assert.ok("error" in (await solve() as object), "group activation takes effect in the next turn");
  scoped.addChoice({ inputSchema: z.unknown(), execute: async () => ({ choose: true }) });
  scoped.prepareStep();
  assert.equal(scoped.tools.request_plan_choice.execute, undefined);
  const results = await Promise.all([solve(), solve(), scoped.approvals.get("request_plan_choice")!({}, options)]);
  assert.equal(results.filter(output => "confirmationRequired" in (output as object)).length, 1);
  assert.equal(results.filter(output => "error" in (output as object)).length, 2);
});

test("a simple follow-up resets complex routing and all built-in group rules fit the prompt budget", async () => {
  const tools = Object.fromEntries(Object.values(groups).flat().map(name => [name, {}])) as ToolSet;
  const turn = (text: string) => ({ id: text, role: "user" as const, parts: [{ type: "text" as const, text }] });
  const last = turn("综合规划排班和库存");
  assert.ok((await scopeTools(factories(tools), [last])).planning);
  const next = await scopeTools(factories(tools), [last, turn("你好")]);
  assert.equal(next.planning, false);
  assert.deepEqual(next.prepareStep().activeTools, groups["core-lookup"]);
  assert.ok([baseRules, AGENT_ANSWER_RULES, ...Object.values(groupRules)].join("\n").length < 5338 / 2);
});

test("a final answer disables execution and group escalation even for a stale tool call", async () => {
  let executed = 0;
  const tools: ToolSet = {
    load_agent_skill: { inputSchema: z.unknown(), execute: async () => ++executed },
    resolve_operator: { inputSchema: z.unknown(), execute: async () => ++executed },
    solve_schedule: { inputSchema: z.unknown(), execute: async () => ++executed },
  };
  const session = await scopeTools(factories(tools), []);
  const options = { context: {}, messages: [], toolCallId: "stale" };
  const resolve = session.tools.resolve_operator.execute!;
  await resolve({}, options);
  assert.equal(executed, 1);
  assert.deepEqual(session.prepareStep({ allowTools: false }).activeTools, []);
  await resolve({}, options);
  await session.tools.load_agent_skill.execute!({ id: "group:schedule-workflow" }, options);
  assert.deepEqual(session.activeGroups(), ["core-lookup"]);
  assert.deepEqual(session.prepareStep().activeTools, []);
  assert.equal(executed, 1);
});

test("on-demand groups initialize once and cannot skip moderation or the next-step boundary", async () => {
  const calls: string[] = [];
  const available = factories({ load_agent_skill: { inputSchema: z.unknown(), execute: async () => ({}) } });
  available.calculators = async () => {
    calls.push("load");
    return { calculate_training: { inputSchema: z.unknown(), execute: async () => { calls.push("run"); return 1; } } };
  };
  const session = await scopeTools(available, [], {
    wrap: execute => async (input, call) => {
      calls.push("before " + call.toolCallId);
      const result = await execute(input, call);
      calls.push("after " + call.toolCallId);
      return result;
    },
  });
  assert.equal(calls.length, 0);
  const options = { context: {}, messages: [], toolCallId: "compute" };
  const load = session.tools.load_agent_skill.execute!;
  await Promise.all(["load1", "load2"].map(toolCallId =>
    load({ id: "group:calculators" }, { ...options, toolCallId })));
  assert.equal(calls.filter(c => c === "load").length, 1);
  const compute = session.tools.calculate_training.execute!;
  assert.ok("error" in (await compute({}, options) as object));
  assert.ok(!calls.includes("run"));
  session.prepareStep();
  assert.equal(await compute({}, options), 1);
  assert.deepEqual(calls.slice(-3), ["before compute", "run", "after compute"]);
});

test("facility vocabulary bridges localized queries without matching fragments of English words", () => {
  assert.match(expandTerms("How to collect clues in the reception room?"), /会客室/);
  assert.match(expandTerms("貿易站訂單要多少金條"), /贸易站.*赤金/);
  assert.match(expandTerms("How to recharge my drones?"), /无人机/);
  assert.match(expandTerms("製造站推薦哪些幹員單掛？"), /散件/);
  assert.match(expandTerms("factory fillers for my last slot"), /散件/);
  assert.doesNotMatch(expandTerms("单独设置班次"), /散件/);
  assert.equal(expandTerms("trustworthy officers and disorders"), "trustworthy officers and disorders");
  assert.ok(expandTerms("代理".repeat(400)).length <= 400);
});

test("operator names add localized search terms without guessing short words or overlapping alters", () => {
  const extra = operatorSearchTerms({
    "德克萨斯": ["德克萨斯", "德克薩斯", "Texas"],
    "缄默德克萨斯": ["緘默德克薩斯", "Texas the Omertosa"],
    "但书": ["但書", "Proviso"], "阿能": ["Exusiai"], "梅": ["May"], "新德克薩斯": ["New Texas"],
    "测试": ["Same Name"], "同名": ["Same Name"], "陈": ["陳", "Ch'en"],
  });
  assert.deepEqual(extra("緘默德克薩斯和但書"), ["缄默德克萨斯", "但书"]);
  assert.deepEqual(extra("Texas the Omertosa 與 Proviso 和但書"), ["缄默德克萨斯", "但书"]);
  assert.deepEqual(extra("May I compare Exusiai's skills with Ch'en?"), ["阿能", "陈"]);
  assert.deepEqual(extra("Provisional trades, exusiai123 and Same Name"), []);
  assert.deepEqual(extra("但书 Proviso"), []);
  assert.deepEqual(extra("新德克薩斯"), []);
});
