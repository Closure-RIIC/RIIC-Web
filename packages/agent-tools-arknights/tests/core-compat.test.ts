import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolsetRegistry, type ToolsetDefinition } from "@riic/agent-core/toolsets";

import { createArknightsToolsets } from "../src/index.ts";
import { baseCtx, createFakes } from "./helpers.ts";

test("the five toolsets are accepted by @riic/agent-core's real ToolsetRegistry (type- and run-time)", async () => {
  const { deps } = createFakes({ savedPlanLabel: "342" });
  // Compile-time: our definitions must be assignable to the core's ToolsetDefinition.
  const definitions: ToolsetDefinition[] = createArknightsToolsets(deps);
  const registry = new ToolsetRegistry(definitions);
  assert.deepEqual(registry.ids(), ["core-lookup", "knowledge-rag", "calculators", "account-health", "schedule-workflow"]);

  assert.deepEqual(registry.select({ text: "帮我搓玉排个班" }), ["core-lookup", "schedule-workflow"]);
  assert.deepEqual(registry.select({ text: "银灰专三要多久" }), ["core-lookup", "calculators"]);
  assert.deepEqual(registry.select({ mode: "deep" }), registry.ids());

  const ctx = { ...baseCtx(), threadId: "thread-1" };
  const built = registry.build(ctx);
  assert.equal(built.owners.size, 15, "15 domain tools owned by exactly one toolset each");
  assert.equal(built.owners.get("solve_schedule"), "schedule-workflow");

  // Native approval wiring: assumption-bearing calls require approval, explicit ones do not.
  const approval = registry.toolApproval(ctx) as unknown as Record<string, (input: unknown) => Promise<string>>;
  assert.equal(await approval.solve_schedule!({}), "user-approval");
  assert.equal(await approval.solve_schedule!({ layoutPreset: "243", boxSource: "sample", rotation: "abc_12_12_12", scene: "balanced" }), "not-applicable");
  const spec = registry.confirmationFor("solve_schedule")!;
  const description = await spec.describe({ scene: "orundum" }, ctx);
  assert.equal(description.proposedConfig.layout, "342");
});
