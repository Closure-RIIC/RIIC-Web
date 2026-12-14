import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AGENT_PLAN_ID, agentPlanReferences, createCalculatorTools, createCoreLookupTools, createKnowledgeRagTools,
  createAccountHealthTools, parsePlanReferences, scheduleGoldBalance, type AgentPlanArtifactLike,
} from "../src/index.ts";
import { baseCtx, createFakes, fakeSklandSnapshot, memoryKnowledge, realCatalogPort, run } from "./helpers.ts";

const PLAN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLAN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const artifact = (id: string, conversationId: string | null, result: unknown): AgentPlanArtifactLike => ({
  id, conversationId, createdAt: new Date("2026-12-14T00:00:00Z"),
  plan: { diagnosticId: `diag-${id.slice(0, 1)}` }, meta: { layoutPreset: "243" }, session: { result },
});

const SOLVED = { schedule: { daily: { production: { pure_gold: 5000, lmd: 2500, equivalent_gold: 500 }, drone_production: { pure_gold: 500, lmd: 0 } } } };

// ───────── core-lookup ─────────

test("query_skills uses the real generated catalog and honours limit/truncation", async () => {
  const { deps } = createFakes();
  const tools = createCoreLookupTools(deps, baseCtx());
  const byName = await run(tools, "query_skills", { query: "孑" });
  assert.equal(byName.query, "孑");
  assert.ok(byName.matchedCount >= 2, "孑 has two building skills in the generated catalog");
  assert.ok(byName.skills.every((skill: { operator: string }) => skill.operator === "孑"));
  const limited = await run(tools, "query_skills", { query: "孑", limit: 1 });
  assert.equal(limited.skills.length, 1);
  assert.equal(limited.truncated, true);
  const none = await run(tools, "query_skills", { query: "zzzz-不存在" });
  assert.deepEqual([none.matchedCount, none.skills.length, none.truncated], [0, 0, false]);
});

test("resolve_operator: exact catalog hit, alias ambiguity, unknown, and sample-pool ownership semantics", async () => {
  const { deps } = createFakes();
  const tools = createCoreLookupTools(deps, baseCtx());
  const exact = await run(tools, "resolve_operator", { query: "孑" });
  assert.equal(exact.operator.id, "char_272_strong");
  assert.equal(exact.isSample, true);
  assert.equal(exact.ownershipKnown, false, "the sample pool never proves personal ownership");
  assert.equal(exact.warnings[0].code, "ownership_unknown");
  assert.deepEqual(exact.targetAssumptions, { owned: true, elite: 2 });

  const unknown = await run(tools, "resolve_operator", { query: "完全不存在的干员名" });
  assert.equal(unknown.code, "identity_unknown");

  // A partial name shared by several operators (and equal to none of them) must yield candidates, never a guess.
  const names = realCatalogPort.operators.map((operator) => operator.name);
  const partial = names.flatMap((name) => [...name].slice(0, -1).map((_, index) => name.slice(0, index + 2)))
    .find((fragment) => !names.includes(fragment) && names.filter((name) => name.includes(fragment)).length >= 2)!;
  const ambiguous = await run(tools, "resolve_operator", { query: partial });
  assert.equal(ambiguous.code, "identity_ambiguous");
  assert.ok(ambiguous.error.includes("请确认目标干员"));
});

test("resolve_operator with a bound Skland pool reports real ownership and not_owned warnings", async () => {
  const { deps } = createFakes({ skland: fakeSklandSnapshot() });
  const tools = createCoreLookupTools(deps, baseCtx());
  const owned = await run(tools, "resolve_operator", { query: "孑" });
  assert.deepEqual([owned.source, owned.ownershipKnown, owned.own, owned.elite, owned.warnings.length], ["skland", true, true, 2, 0]);
  const missing = await run(tools, "resolve_operator", { query: "银灰" });
  assert.equal(missing.own, false);
  assert.equal(missing.warnings[0].code, "not_owned");
});

test("read_schedule is conversation-scoped and computes the 24h gold balance from verified data", async () => {
  const artifacts = {
    [PLAN_A]: artifact(PLAN_A, "thread-1", SOLVED),
    [PLAN_B]: artifact(PLAN_B, "other-thread", SOLVED),
  };
  const { deps } = createFakes({ artifacts });
  const ctx = baseCtx({ threadId: "thread-1", scheduleReferences: [PLAN_A, PLAN_B] });
  const tools = createCoreLookupTools(deps, ctx);

  const active = await run(tools, "read_schedule", {});
  assert.equal(active.available, false, "latest reference is PLAN_B, which belongs to another conversation");
  assert.ok(active.error.includes("不属于当前对话"));

  const own = await run(tools, "read_schedule", { artifactId: PLAN_A });
  assert.equal(own.available, true);
  // (5000 + 500 + 500 - 2500 - 0) / 500 = 7 gold bars net
  assert.equal(own.goldBalance.netGoldBars, 7);
  assert.equal(own.goldBalance.surplus, true);
  assert.equal(own.diagnosticId, "diag-a");

  const unreferenced = await run(tools, "read_schedule", { artifactId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
  assert.ok(unreferenced.error.includes("没有这份排班的可验证引用"));

  const noContext = createCoreLookupTools(deps, baseCtx());
  assert.equal((await run(noContext, "read_schedule", {})).available, false);
});

test("scheduleGoldBalance refuses incomplete solver output instead of inventing zeros", () => {
  assert.equal(scheduleGoldBalance({ schedule: { daily: { production: { pure_gold: 1, lmd: 1 } } } }).available, false);
  assert.equal(scheduleGoldBalance(null).available, false);
  const balance = scheduleGoldBalance(SOLVED);
  assert.equal(balance.available && balance.tradeGoldEquivalentDemandBars, 4);
});

test("plan reference helpers only trust verified solve_schedule outputs", () => {
  const messages = [{ parts: [
    { type: "tool-solve_schedule", state: "output-available", output: { solved: true, artifactId: PLAN_A } },
    { type: "tool-solve_schedule", state: "output-available", output: { solved: false, artifactId: PLAN_B } },
    { type: "tool-solve_schedule", state: "input-available", output: { solved: true, artifactId: PLAN_B } },
    { type: "tool-solve_schedule", state: "output-available", output: { solved: true, artifactId: "nope" } },
  ] }];
  assert.deepEqual(agentPlanReferences(messages), [PLAN_A]);
  assert.ok(AGENT_PLAN_ID.test(PLAN_A));
  assert.deepEqual(parsePlanReferences([PLAN_A, PLAN_A]), [PLAN_A]);
  assert.throws(() => parsePlanReferences(["nope"]), /排班引用无效/);
});

// ───────── knowledge-rag ─────────

test("kb_route expands the disambiguation dictionary and ranks catalog titles", async () => {
  const { deps } = createFakes();
  const tools = createKnowledgeRagTools(deps, baseCtx());
  const routed = await run(tools, "kb_route", { question: "合成玉" });
  assert.equal(routed.matched[0].path, "docs/2-机制/搓玉.md", "合成玉 normalises to 搓玉 through normalized_keys");
  assert.ok(routed.hint.includes("kb_read"));
  const withWarning = await run(tools, "kb_route", { question: "陈 搓玉" });
  assert.equal(withWarning.disambiguation.length > 0, true);
  const miss = await run(tools, "kb_route", { question: "完全无关zzzz" });
  assert.deepEqual(miss.matched, []);
});

test("kb_read validates paths, strips internals from errors and paginates long documents", async () => {
  const { deps, rec } = createFakes();
  const tools = createKnowledgeRagTools(deps, baseCtx());
  const doc = await run(tools, "kb_read", { path: "docs/2-机制/搓玉.md" });
  assert.deepEqual([doc.title, doc.truncated, doc.nextOffset], ["搓玉机制", false, null]);

  const first = await run(tools, "kb_read", { path: "docs/long.md" });
  assert.deepEqual([first.truncated, first.nextOffset, first.content.length], [true, 16_000, 16_000]);
  const second = await run(tools, "kb_read", { path: "docs/long.md", offset: first.nextOffset });
  assert.deepEqual([second.truncated, second.nextOffset], [false, null]);

  for (const path of ["index/标题清单.md", "docs/../secret.md", "docs\\x.md", "docs/readme.txt"]) {
    const result = await run(tools, "kb_read", { path });
    assert.equal(typeof result.error, "string", `${path} must be rejected`);
  }
  const missing = await run(tools, "kb_read", { path: "docs/absent.md" });
  assert.ok(missing.error.includes("不存在或无法读取"));
  assert.ok(!missing.error.includes("secret"), "host error details never reach the model");
  assert.ok(rec.telemetry.some((event) => event.tool === "kb_read" && event.failed));
});

test("load_agent_skill returns enabled skills and a friendly error otherwise", async () => {
  const { deps } = createFakes({ knowledge: memoryKnowledge() });
  const tools = createKnowledgeRagTools(deps, baseCtx());
  assert.deepEqual(await run(tools, "load_agent_skill", { id: "skill-1" }), { id: "skill-1", title: "示例指引", content: "步骤" });
  assert.deepEqual(await run(tools, "load_agent_skill", { id: "skill-9" }), { error: "该任务指引尚未启用。" });
});

test("kb_route delegates to an injected hybrid retriever when the host provides one", async () => {
  const { deps } = createFakes();
  deps.knowledge.search = async (_source, query) => ({ query, matched: [{ path: "docs/hybrid.md", label: "hybrid" }], hint: "rrf", disambiguation: [] });
  const routed = await run(createKnowledgeRagTools(deps, baseCtx()), "kb_route", { question: "任意" });
  assert.equal(routed.matched[0].path, "docs/hybrid.md");
});

// ───────── calculators ─────────

test("calculate_mastery merges explicit input, observed Skland environment and defaults — and reports each source", async () => {
  const { deps, rec } = createFakes({ skland: fakeSklandSnapshot() });
  const tools = createCalculatorTools(deps, baseCtx());
  const result = await run(tools, "calculate_mastery", { targetOperator: "孑", target: 3, environment: { knights: 2 } });
  const call = rec.masteryCalls[0]!;
  assert.deepEqual(call.environment, { sami: 2, knights: 2 });
  assert.equal(call.controlBonus, false, "observed control bonus (false) beats the default true");
  assert.equal(call.bufferMinutes, 1);
  assert.deepEqual(result.settingsSources, { controlBonus: "森空岛自动读取", environment: { sami: "森空岛自动读取", knights: "手动指定" } });
  assert.equal(result.savedSeconds, 3600);
  assert.deepEqual(result.simple.instructions, ["plan:simple"]);
  assert.equal(result.source, "skland");
  assert.equal(result.targetStatus.own, true);
});

test("calculate_mastery without a snapshot falls back to defaults and flags the sample pool", async () => {
  const { deps, rec } = createFakes();
  const result = await run(createCalculatorTools(deps, baseCtx()), "calculate_mastery", { targetOperator: "孑", target: 2, controlBonus: false });
  assert.deepEqual(rec.masteryCalls[0]!.environment, { sami: 0, knights: 0 });
  assert.equal(result.isSample, true);
  assert.equal(result.settingsSources.controlBonus, "手动指定");
  assert.equal(result.settingsSources.environment.sami, "默认值");
  const unsupported = await run(createCalculatorTools(deps, baseCtx()), "calculate_mastery", { targetOperator: "不存在的人", target: 2 });
  assert.equal(unsupported.code, "identity_unknown");
});

test("calculate_recruitment maps tag names to ids, de-duplicates, and never uses the sample pool as personal data", async () => {
  const { deps } = createFakes();
  const sample = await run(createCalculatorTools(deps, baseCtx()), "calculate_recruitment", { tags: ["高级资深干员", "高级资深干员"], missingOnly: true });
  assert.equal(sample.ownershipKnown, false);
  assert.equal(sample.missingFilterApplied, false);
  assert.deepEqual(sample.results[0].tags, ["高级资深干员"]);
  assert.equal(sample.minutes, 540);
  assert.equal(sample.dataSource.name, "fake-recruitment-data");

  const { deps: bound } = createFakes({ skland: fakeSklandSnapshot() });
  const personal = await run(createCalculatorTools(bound, baseCtx()), "calculate_recruitment", { tags: ["医疗干员"], missingOnly: true, fourStarOnly: false });
  assert.equal(personal.ownershipKnown, true);
  assert.equal(personal.missingFilterApplied, true);
  assert.equal(personal.results.length, 1, "missingOnly drops combinations with no missing operators");
});

test("calculate_training fails closed with a clear error when Skland inventory is unavailable (never assumes zero stock)", async () => {
  const { deps } = createFakes();
  const threeStar = realCatalogPort.operators.find((operator) => operator.rarity === 3)!;
  deps.domain.training.data = {
    operators: {
      char_272_strong: { skills: [], modules: [], skillLevels: [] },
      [threeStar.id]: { skills: [], modules: [], skillLevels: [] },
    },
    items: {},
  };
  const tools = createCalculatorTools(deps, baseCtx());
  const unbound = await run(tools, "calculate_training", { operator: "孑", targetElite: 2, targetLevel: 70 });
  assert.equal(unbound.error, "需要先绑定森空岛，才能读取当前干员练度和仓库库存。");
  // Elite/level caps come from the real `@riic/arknights-domain/manual-operbox` rules, checked before any Skland I/O.
  const eliteCap = await run(tools, "calculate_training", { operator: threeStar.name, targetElite: 2, targetLevel: 50 });
  assert.deepEqual([eliteCap.code, eliteCap.error], ["invalid_target", `${threeStar.name}最高可精英化至精1。`]);
  const levelCap = await run(tools, "calculate_training", { operator: "孑", targetElite: 2, targetLevel: 90 });
  assert.equal(levelCap.code, "invalid_target");
  assert.ok(levelCap.error.startsWith("精2最高等级为"));
  const identity = await run(tools, "calculate_training", { operator: "完全不存在", targetElite: 1, targetLevel: 10 });
  assert.equal(identity.code, "identity_unknown");
});

// ───────── account-health ─────────

test("diagnose_account reports the unbound state without failing and inspects named operators", async () => {
  const { deps } = createFakes({ savedPlanLabel: "342" });
  const result = await run(createAccountHealthTools(deps, baseCtx()), "diagnose_account", { operators: ["孑", "银灰"] });
  assert.equal(result.skland.connected, false);
  assert.ok(result.skland.reason.includes("森空岛"));
  assert.equal(result.operatorPool.isSample, true);
  assert.deepEqual(result.operators.map((entry: { name: string; ownershipKnown: boolean; own: boolean | null }) => [entry.name, entry.ownershipKnown, entry.own]),
    [["孑", false, null], ["银灰", false, null]]);
  assert.deepEqual(result.savedPlans[0], { title: "旧排班", createdAt: "2026-12-01", layoutLabel: "342" });
});

test("diagnose_account with Skland returns pool stats and the current infrastructure", async () => {
  const { deps } = createFakes({ skland: fakeSklandSnapshot({ layoutLabel: "243" }) });
  const result = await run(createAccountHealthTools(deps, baseCtx()), "diagnose_account", { operators: ["孑"] });
  assert.equal(result.skland.connected, true);
  assert.equal(result.skland.player.nickname, "博士甲");
  assert.equal(result.skland.currentInfrastructure.layoutLabel, "243");
  assert.deepEqual([result.operatorPool.owned, result.operatorPool.elite2], [2, 2]);
  assert.deepEqual(result.operators[0], { name: "孑", id: "char_272_strong", ownershipKnown: true, own: true, elite: 2, level: 70 });
});

test("analyze_daily_production prefers conversation-provided days over the saved report and tolerates missing inventory", async () => {
  const saved = { days: [{ lmd: 1 }, { lmd: 2 }, { lmd: 3 }], createdAt: "2026-12-10" };
  const { deps, rec } = createFakes({ gameReport: saved });
  const tools = createAccountHealthTools(deps, baseCtx());
  const fromSaved = await run(tools, "analyze_daily_production", {});
  assert.deepEqual(fromSaved.dataSources.report, { available: true, source: "saved", days: 3, createdAt: "2026-12-10" });
  const day = { lmd: 9, goldValue: 10 };
  const override = await run(tools, "analyze_daily_production", { reportDays: [day, day, day] });
  assert.equal(override.dataSources.report.source, "conversation");
  assert.deepEqual(rec.healthExtractCalls.at(-1)!.report, { days: [day, day, day], source: "game-report" });
  assert.equal(rec.healthExtractCalls.at(-1)!.inventory, undefined, "unbound Skland → inventory omitted, not zero-filled");

  const { deps: empty } = createFakes();
  const none = await run(createAccountHealthTools(empty, baseCtx()), "analyze_daily_production", {});
  assert.equal(none.dataSources.report.available, false);
});

test("diagnose_account_health adds a demand note only when no preference was supplied", async () => {
  const { deps, rec } = createFakes({ skland: fakeSklandSnapshot() });
  const tools = createAccountHealthTools(deps, baseCtx());
  const without = await run(tools, "diagnose_account_health", { demand: {} });
  assert.ok(String(without.demandNote).includes("未提供基建使用偏好"));
  const withDemand = await run(tools, "diagnose_account_health", { demand: { orundumPlan: "planned" } });
  assert.equal(withDemand.demandNote, undefined);
  assert.deepEqual(rec.healthExtractCalls.at(-1)!.demand, { orundumPlan: "planned" });
  assert.equal(withDemand.dataSources.operators.isSample, false);
});

test("analyze_stock_and_training reports inventory unavailability instead of defaulting to zero", async () => {
  const { deps } = createFakes();
  const result = await run(createAccountHealthTools(deps, baseCtx()), "analyze_stock_and_training", {});
  assert.equal(result.dataSources.inventory.available, false);
  assert.ok(result.dataSources.inventory.reason.includes("森空岛"));
  assert.equal(result.dataSources.operators.available && result.dataSources.operators.isSample, true);
});

test("tool failures are returned as { error } and recorded in telemetry (no throw into the model loop)", async () => {
  const { deps, rec } = createFakes({ skland: new Error("上游 502") });
  const result = await run(createAccountHealthTools(deps, baseCtx()), "diagnose_account", {});
  assert.equal(result.skland.connected, false);
  assert.equal(result.skland.reason, "上游 502");
  assert.ok(rec.telemetry.every((event) => !event.failed), "diagnose_account degrades gracefully, it does not fail");
  const failing = createKnowledgeRagTools(deps, baseCtx());
  assert.ok((await run(failing, "kb_read", { path: "docs/absent.md" })).error);
  assert.deepEqual(rec.telemetry.at(-1), { tool: "kb_read", failed: true });
});
