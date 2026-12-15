import assert from "node:assert/strict";
import { test } from "node:test";

import { ARKNIGHTS_TOOLSET_TOOLS, TOOLSET_IDS, createArknightsToolsets } from "../src/index.ts";
import { baseCtx, createFakes } from "./helpers.ts";

const EXPECTED_15 = [
  "query_skills", "resolve_operator", "read_schedule",
  "kb_route", "kb_read", "load_agent_skill",
  "calculate_mastery", "calculate_training", "calculate_recruitment",
  "diagnose_account", "analyze_stock_and_training", "analyze_daily_production", "diagnose_account_health",
  "preview_solve_defaults", "solve_schedule",
];

test("createArknightsToolsets returns the five contract toolsets in order", () => {
  const { deps } = createFakes();
  const toolsets = createArknightsToolsets(deps);
  assert.deepEqual(toolsets.map((toolset) => toolset.id), [...TOOLSET_IDS]);
  for (const toolset of toolsets) {
    assert.ok(toolset.description.length > 0 && toolset.description.length <= 80, `${toolset.id} description <= 80 chars`);
    assert.ok(toolset.rulePrompt.trim().length > 20, `${toolset.id} has a rule prompt`);
    assert.equal(typeof toolset.createTools, "function");
  }
  assert.deepEqual(toolsets.filter((toolset) => toolset.alwaysActive).map((toolset) => toolset.id), ["core-lookup"]);
  assert.deepEqual(toolsets.filter((toolset) => toolset.requiresConfirmation).map((toolset) => toolset.id), ["schedule-workflow"]);
});

test("all 15 tools register exactly once, in their contract toolset", () => {
  const { deps } = createFakes();
  const ctx = baseCtx();
  const seen = new Map<string, string>();
  for (const toolset of createArknightsToolsets(deps)) {
    const tools = toolset.createTools(ctx);
    assert.deepEqual(Object.keys(tools).sort(), [...ARKNIGHTS_TOOLSET_TOOLS[toolset.id]].sort(), `${toolset.id} tool names`);
    for (const name of Object.keys(tools)) {
      assert.ok(!seen.has(name), `${name} duplicated in ${seen.get(name)} and ${toolset.id}`);
      seen.set(name, toolset.id);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), [...EXPECTED_15].sort());
});

test("every tool is an AI SDK tool: description, zod inputSchema and execute", () => {
  const { deps } = createFakes();
  for (const toolset of createArknightsToolsets(deps)) {
    for (const [name, definition] of Object.entries(toolset.createTools(baseCtx()))) {
      const candidate = definition as { description?: string; inputSchema?: { safeParse?: unknown }; execute?: unknown };
      assert.ok(candidate.description && candidate.description.length > 20, `${name} description`);
      assert.equal(typeof candidate.inputSchema?.safeParse, "function", `${name} inputSchema is zod`);
      assert.equal(typeof candidate.execute, "function", `${name} execute`);
    }
  }
});

test("default toolset prompt budget stays far below the legacy ~9,900 character static prompt", () => {
  const { deps } = createFakes();
  const toolsets = createArknightsToolsets(deps);
  const always = toolsets.filter((toolset) => toolset.alwaysActive);
  const alwaysChars = always.reduce((sum, toolset) => sum + toolset.rulePrompt.length + toolset.description.length, 0);
  const allChars = toolsets.reduce((sum, toolset) => sum + toolset.rulePrompt.length + toolset.description.length, 0);
  assert.ok(alwaysChars < 1_500, `always-active rules are ${alwaysChars} chars`);
  // Even with every group active the tool rules must not exceed what the monolithic prompt spent on them.
  assert.ok(allChars < 6_000, `all toolset rules are ${allChars} chars`);
});

test("toolsets built for one request context share the memoised operator pool", async () => {
  const { deps, rec } = createFakes();
  const toolsets = createArknightsToolsets(deps);
  const ctx = baseCtx();
  const byId = Object.fromEntries(toolsets.map((toolset) => [toolset.id, toolset.createTools(ctx)]));
  // calculate_recruitment + diagnose_account both need the operator pool; with a shared runtime it is resolved once.
  let sampleLoads = 0;
  const original = deps.workspace.getSampleOperbox;
  deps.workspace.getSampleOperbox = async () => { sampleLoads += 1; return original(); };
  const { run } = await import("./helpers.ts");
  await run(byId.calculators!, "calculate_recruitment", { tags: ["医疗干员"] });
  await run(byId["account-health"]!, "diagnose_account", {});
  assert.equal(sampleLoads, 1, "operator pool memoised per request context");
  assert.ok(rec.telemetry.every((event) => !event.failed));
});
