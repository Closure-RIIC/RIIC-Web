import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";
import { schedulePreview } from "@riic/agent-tools-arknights/schedule";
import type { TaskKey } from "./tasks.ts";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, context, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, context);
} });

test("schedule output filtering records the frozen policy and keeps failed audits recoverable", async t => {
  let auditFails = false;
  const audits: unknown[] = [];
  const calls: Array<Record<string, unknown>> = [];
  await t.mock.module("@riic/platform-server/infra", { namedExports: { runPlan: async (_: unknown, options: Record<string, unknown>) => {
    calls.push(options);
    return { text: "RIIC_FILTER_BLOCK_TEST" };
  } } });
  await t.mock.module("@riic/platform-server/public-plan", { namedExports: { toPublicPlanData: (result: unknown) => result } });
  await t.mock.module("@riic/platform-server/db", { namedExports: { getDatabasePool: () => { throw new Error("No database in unit test"); } } });
  await t.mock.module(new URL("./plan-artifact.ts", import.meta.url), { namedExports: {
    projectPlanResult: () => {}, saveAgentPlanArtifact: async () => {},
  } });
  await t.mock.module(new URL("../billing/agent-accounting.ts", import.meta.url), { namedExports: {
    activeAgentPolicies: async () => {}, beginAgentRun: async () => {}, beginToolCharge: async () => {},
    finishToolCharge: async () => {}, settleAgentRun: async () => {},
    recordFilterEvent: async (input: unknown) => {
      if (auditFails) throw new Error("audit database unavailable");
      audits.push(input);
    },
  } });
  const { scheduleRunner } = await import("./schedule-runner.ts");
  const { AgentFilterError } = await import("./filter-policy.ts");
  const { TaskRetryError } = await import("./tasks.ts");
  const runner = scheduleRunner(async () => { throw new Error("No preparation in unit test"); });
  const execution = {
    input: { ...schedulePreview({ layoutPreset: "243" }), boxSource: "sample" as const, boxSourceNote: "fixture",
      sourceName: "fixture", dataOwnerTag: null, operbox: [], rotation: "single_24" as const, fiammettaEnable: false },
    points: 10, runId: "run-test", chargeId: "charge-test", filterVersion: "filter:frozen",
    filter: { rules: [{ id: "probe", text: "RIIC_FILTER_BLOCK_TEST", kind: "word" as const, enabled: true }], allow: [] },
  };
  const key: TaskKey = { scope: ["user-test", "arknights", "test", "role"], id: "task-test", thread: "thread-test" };
  const signal = new AbortController().signal;
  const withCancellation = async () => {};
  const beforeSubmit = async () => {};
  const run = () => runner.run(execution, key, signal, async () => {}, withCancellation, beforeSubmit);
  await assert.rejects(run(), AgentFilterError);
  assert.deepEqual(audits, [{ requestId: "run-test", userId: "user-test", version: "filter:frozen", stage: "tool_output", ruleIds: ["probe"] }]);
  assert.equal(calls[0].signal, signal);
  assert.equal(calls[0].clientJobKey, "task:task-test:attempt:1");
  assert.equal(calls[0].withCancellation, withCancellation);
  assert.equal(calls[0].beforeSubmit, beforeSubmit);
  assert.equal(calls[0].resumeJobId, undefined);
  auditFails = true;
  await assert.rejects(runner.run({ ...execution, jobId: "job-abcdef01-1" }, key, signal, async () => {}, withCancellation, beforeSubmit), TaskRetryError);
  assert.equal(calls[1].resumeJobId, "job-abcdef01-1");
  assert.equal(audits.length, 1);
});
