import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLSET_IDS } from "@riic/contracts/agent";
import { assembleAgentPrompt, CORE_RULES, CORE_RULES_CHAR_LIMIT, LEGACY_STATIC_PROMPT_CHARS, STATIC_PROMPT_BUDGET, staticPromptReduction } from "../src/prompts/assembler.ts";
import { TOOLSET_ACTIVATION_TOOL, ToolsetRegistry, activatedToolsets, confirmedConfiguration, ConfirmationPatchError } from "../src/toolsets/registry.ts";
import { testContext, testToolsets } from "./fixtures.ts";

const registry = new ToolsetRegistry(testToolsets());

function toolDescriptionChars(names: string[]) {
  const built = registry.build(testContext("t"));
  return names.reduce((sum, name) => sum + (built.tools[name]?.description?.length ?? 0), 0);
}

test("registry holds exactly the five contract toolsets in contract order", () => {
  assert.deepEqual(registry.ids(), [...TOOLSET_IDS]);
  const built = registry.build(testContext("t"));
  assert.equal(Object.keys(built.tools).length, 16, "15 domain tools + activation meta-tool");
  assert.ok(built.tools[TOOLSET_ACTIVATION_TOOL]);
});

test("deterministic selection: default, keywords, page, requested, deep", () => {
  assert.deepEqual(registry.select({ text: "你好" }), ["core-lookup"]);
  assert.deepEqual(registry.select({ text: "帮我搓玉" }), ["core-lookup", "schedule-workflow"]);
  assert.deepEqual(registry.select({ text: "银灰专三要多久，顺便看看库存" }), ["core-lookup", "calculators", "account-health"]);
  assert.deepEqual(registry.select({ text: "嗯", pageContext: { page: "account-health" } }), ["core-lookup", "account-health"]);
  assert.deepEqual(registry.select({ text: "嗯", requested: ["knowledge-rag"] }), ["core-lookup", "knowledge-rag"]);
  assert.deepEqual(registry.select({ text: "嗯", mode: "deep" }), [...TOOLSET_IDS]);
});

test("activeToolNames exposes only active toolsets (+ meta-tool while anything is inactive)", () => {
  const built = registry.build(testContext("t"));
  assert.deepEqual(registry.activeToolNames(built, ["core-lookup"]), ["query_skills", "resolve_operator", "read_schedule", TOOLSET_ACTIVATION_TOOL]);
  assert.ok(!registry.activeToolNames(built, [...TOOLSET_IDS]).includes(TOOLSET_ACTIVATION_TOOL));
  assert.deepEqual(activatedToolsets([{ toolCalls: [{ toolName: TOOLSET_ACTIVATION_TOOL, input: { toolsets: ["calculators", "bogus"] } }] }]), ["calculators"]);
});

test("registry validation rejects malformed definitions", () => {
  const defs = testToolsets();
  assert.throws(() => new ToolsetRegistry([...defs, defs[0]]), /duplicate/);
  assert.throws(() => new ToolsetRegistry([{ ...defs[1], alwaysActive: true }]), /Only core-lookup/);
  assert.throws(() => new ToolsetRegistry([{ ...defs[4], confirmations: {} }]), /requires confirmation/);
  assert.throws(() => new ToolsetRegistry([{ ...defs[0], description: "x".repeat(81) }]), /description/);
  const clash = { ...defs[1], createTools: defs[0].createTools };
  assert.throws(() => new ToolsetRegistry([defs[0], clash]).build(testContext("t")), /Duplicate tool name/);
});

test("confirmation patches are limited to editable fields", () => {
  assert.deepEqual(confirmedConfiguration({ a: 1, b: 2 }, { b: 3 }, ["b"]), { a: 1, b: 3 });
  assert.throws(() => confirmedConfiguration({ a: 1 }, { a: 2 }, ["b"]), ConfirmationPatchError);
});

test("core rules stay within 1,500 chars", () => {
  assert.ok(CORE_RULES.length <= CORE_RULES_CHAR_LIMIT, `core rules are ${CORE_RULES.length} chars`);
  assert.throws(() => assembleAgentPrompt({ toolsets: [], active: [], coreRules: "x".repeat(1501) }), /exceed/);
});

test("four-layer prompt: persona → core → dynamic context → active toolset rules only", () => {
  const prompt = assembleAgentPrompt({
    persona: "# 银灰\n冷静、优雅。",
    dynamicContext: ["L1 偏好：习惯两班轮换", "当前页面：基建计算器"],
    toolsets: registry.list(),
    active: ["core-lookup", "calculators"],
  });
  const order = ["# 银灰", "# 核心守则", "# 当前上下文", "# 当前能力规则"].map(marker => prompt.system.indexOf(marker));
  assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1])), `layer order ${order}`);
  assert.ok(prompt.system.includes("目标干员与等级明确时"));
  assert.ok(!prompt.system.includes("排班求解占用求解器算力"), "inactive rules excluded");
  assert.ok(prompt.system.includes("schedule-workflow："), "inactive toolsets listed as one-line hints");
  assert.equal(assembleAgentPrompt({ persona: null, toolsets: [], active: [] }).layers.persona, "");
});

test("default static prompt (rules + active tool descriptions) is ≥50% smaller than the legacy ~9,900 chars", () => {
  const active = registry.select({ text: "你好" });
  const prompt = assembleAgentPrompt({ toolsets: registry.list(), active });
  const built = registry.build(testContext("t"));
  const tools = registry.activeToolNames(built, active);
  const { current, reduction } = staticPromptReduction(prompt.stats, toolDescriptionChars(tools));
  assert.ok(current <= STATIC_PROMPT_BUDGET, `default static prompt is ${current} chars (budget ${STATIC_PROMPT_BUDGET})`);
  assert.ok(reduction >= 0.5, `reduction ${(reduction * 100).toFixed(1)}% vs ${LEGACY_STATIC_PROMPT_CHARS}`);

  // Even with every toolset active the prompt stays below the legacy all-in-one prompt.
  const all = assembleAgentPrompt({ toolsets: registry.list(), active: [...TOOLSET_IDS] });
  assert.ok(staticPromptReduction(all.stats, toolDescriptionChars(registry.activeToolNames(built, [...TOOLSET_IDS]))).current < LEGACY_STATIC_PROMPT_CHARS);
});
