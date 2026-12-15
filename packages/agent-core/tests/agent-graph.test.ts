import { test } from "node:test";
import assert from "node:assert/strict";
import { MemorySaver, type BaseCheckpointSaver } from "@langchain/langgraph";
import type { ModelMessage, UIMessageChunk } from "ai";
import { createGuardedAgentModel } from "../src/billing-guard/guarded-model.ts";
import { createNoopBillingHooks } from "../src/billing-guard/route-billing.ts";
import { createFilterPipeline } from "../src/safety/filter-pipeline.ts";
import { ToolsetRegistry } from "../src/toolsets/registry.ts";
import { createAgentCheckpointer } from "../src/runtime/checkpointer.ts";
import { AgentRunStateError, getAgentRunState, resumeAgentRun, streamAgentRun, type AgentRunOutcome } from "../src/runtime/agent-run.ts";
import type { AgentGraphDeps } from "../src/runtime/agent-graph.ts";
import { collect, deepseek, filter, registry as models, scriptedModel, textTurn, toolTurn, visibleText } from "./helpers.ts";
import { testContext, testToolsets, type TestToolContext } from "./fixtures.ts";

const USER: ModelMessage[] = [{ role: "user", content: "帮我搓玉排班" }];

function setup(threadId: string, turns: Parameters<typeof scriptedModel>[0], checkpointer: BaseCheckpointSaver, now?: () => number) {
  const script = scriptedModel(turns);
  const billing = createNoopBillingHooks();
  const pipeline = createFilterPipeline({ filter });
  const guarded = createGuardedAgentModel({ model: script.model, selection: deepseek, billing, filter: pipeline, registry: models });
  const ctx = testContext(threadId);
  const deps: AgentGraphDeps<TestToolContext> = {
    registry: new ToolsetRegistry(testToolsets()),
    toolContext: ctx,
    model: guarded.model,
    maxOutputTokens: deepseek.maxOutputTokens,
    checkpointer,
    filter: pipeline,
    ...(now ? { now } : {}),
  };
  const outcomes: AgentRunOutcome[] = [];
  const hooks = { messageMetadata: () => ({ replyModel: guarded.replyModel() }), onFinish: (outcome: AgentRunOutcome) => { outcomes.push(outcome); } };
  return { script, billing, ctx, deps, hooks, outcomes };
}

/** Simulated process restart: a brand-new saver holding only the serialized checkpoint bytes. */
function restartFrom(saver: MemorySaver) {
  const fresh = new MemorySaver();
  fresh.storage = structuredClone(saver.storage);
  fresh.writes = structuredClone(saver.writes);
  return fresh;
}

type Chunk = UIMessageChunk & { data?: unknown; messageMetadata?: Record<string, unknown> };
const finishOf = (chunks: Chunk[]) => chunks.find(chunk => chunk.type === "finish");

test("schedule confirmation: native interrupt() persists across a simulated restart and Command({ resume }) executes the patched call", async () => {
  const saver = new MemorySaver();
  const first = setup("run-1", [toolTurn("solve_schedule", { scene: "orundum" }, "call-s")], saver);
  const chunks = await collect(streamAgentRun(first.deps, { threadId: "run-1", messages: USER }, first.hooks)) as Chunk[];

  const suspended = chunks.find(chunk => chunk.type === "data-task-suspended");
  assert.ok(suspended, "stream carries the data-task-suspended part");
  const payload = suspended.data as Record<string, unknown>;
  assert.equal(payload.taskRunId, "run-1");
  assert.equal(payload.workflowKind, "schedule_confirm");
  assert.equal(payload.toolName, "solve_schedule");
  assert.equal(payload.toolCallId, "call-s");
  assert.deepEqual(payload.editableFields, ["layoutPreset", "rotation", "scene"]);
  assert.equal(finishOf(chunks)?.messageMetadata?.answerStatus, "suspended");
  assert.deepEqual(first.ctx.executed, [], "nothing executes or charges before confirmation");
  assert.equal(first.outcomes[0].status, "suspended");

  // --- process restart: new saver instance, new graph, new model, new tool context ---
  const restored = restartFrom(saver);
  const second = setup("run-1", [textTurn(["排班已生成，", "三班轮换。"])], restored);
  const state = await getAgentRunState(second.deps, "run-1");
  assert.equal(state.status, "suspended");
  assert.equal(state.pending?.toolCallId, "call-s");

  const resumed = await collect(await resumeAgentRun(second.deps, { threadId: "run-1", resume: { idempotencyKey: "resume-0001", decision: "modify", patch: { rotation: "three_shift" } } }, second.hooks)) as Chunk[];
  assert.deepEqual(second.ctx.executed, [{
    name: "solve_schedule",
    input: { scene: "orundum", layoutPreset: "243", rotation: "three_shift", boxSource: "skland" },
  }], "the confirmed configuration (incl. patch) is exactly what executes");
  assert.ok(resumed.some(chunk => chunk.type === "tool-output-available" && (chunk as { toolCallId?: string }).toolCallId === "call-s"));
  assert.equal(visibleText(resumed as never), "排班已生成，三班轮换。");
  assert.equal(finishOf(resumed)?.messageMetadata?.answerStatus, "complete");
  assert.equal(second.outcomes[0].status, "completed");
  // The model's next call sees the real tool result.
  const prompt = JSON.stringify(second.script.calls[0].prompt);
  assert.ok(prompt.includes("tool-result") && prompt.includes("three_shift"));

  // Idempotent: a second resume is refused (host maps to 409).
  await assert.rejects(resumeAgentRun(second.deps, { threadId: "run-1", resume: { idempotencyKey: "resume-0002", decision: "confirm" } }), (error: unknown) => error instanceof AgentRunStateError && error.code === "not_suspended");
});

test("cancel ends the task without a tool charge or another model call", async () => {
  const saver = new MemorySaver();
  const first = setup("run-2", [toolTurn("solve_schedule", {}, "call-c")], saver);
  await collect(streamAgentRun(first.deps, { threadId: "run-2", messages: USER }, first.hooks));
  const second = setup("run-2", [textTurn(["好的，已取消。"])], restartFrom(saver));
  const chunks = await collect(await resumeAgentRun(second.deps, { threadId: "run-2", resume: { idempotencyKey: "cancel-0001", decision: "cancel" } }, second.hooks)) as Chunk[];
  assert.deepEqual(second.ctx.executed, []);
  assert.ok(chunks.some(chunk => chunk.type === "abort"));
  assert.equal(second.outcomes[0].status, "cancelled");
  assert.equal(second.script.calls.length, 0);
});

test("resume validation: missing run, invalid patch and expiry", async () => {
  let clock = Date.parse("2026-12-14T00:00:00Z");
  const saver = new MemorySaver();
  const first = setup("run-3", [toolTurn("solve_schedule", {}, "call-e")], saver, () => clock);
  await collect(streamAgentRun(first.deps, { threadId: "run-3", messages: USER }, first.hooks));

  const missing = setup("nope", [], saver);
  await assert.rejects(resumeAgentRun(missing.deps, { threadId: "nope", resume: { idempotencyKey: "x-00000001", decision: "confirm" } }), (e: unknown) => e instanceof AgentRunStateError && e.code === "not_found");

  const again = setup("run-3", [], saver, () => clock);
  await assert.rejects(resumeAgentRun(again.deps, { threadId: "run-3", resume: { idempotencyKey: "x-00000002", decision: "modify", patch: { boxSource: "maa" } } }), (e: unknown) => e instanceof AgentRunStateError && e.code === "invalid_patch");
  assert.equal((await getAgentRunState(again.deps, "run-3")).status, "suspended", "a rejected resume leaves the task suspended");

  clock += 61_000;
  await assert.rejects(resumeAgentRun(again.deps, { threadId: "run-3", resume: { idempotencyKey: "x-00000003", decision: "confirm" } }), (e: unknown) => e instanceof AgentRunStateError && e.code === "expired");
  assert.deepEqual(again.ctx.executed, []);
});

test("a fully specified call needs no confirmation and executes directly", async () => {
  const run = setup("run-4", [
    toolTurn("solve_schedule", { scene: "money", layoutPreset: "252", rotation: "two_shift", boxSource: "maa" }, "call-d"),
    textTurn(["完成"]),
  ], new MemorySaver());
  const chunks = await collect(streamAgentRun(run.deps, { threadId: "run-4", messages: [{ role: "user", content: "按 252 两班 MAA 排班产钱" }] }, run.hooks)) as Chunk[];
  assert.equal(chunks.some(chunk => chunk.type === "data-task-suspended"), false);
  assert.equal(run.ctx.executed.length, 1);
  assert.equal(run.ctx.describeCalls, 0);
  assert.equal(finishOf(chunks)?.messageMetadata?.answerStatus, "complete");
});

test("dynamic toolsets: core-lookup by default, model widens via activate_toolsets (AI SDK prepareStep)", async () => {
  const run = setup("run-5", [
    toolTurn("activate_toolsets", { toolsets: ["calculators"] }, "call-a"),
    toolTurn("calculate_mastery", { operator: "银灰", target: 3 }, "call-m"),
    textTurn(["专三方案如下"]),
  ], new MemorySaver());
  const chunks = await collect(streamAgentRun(run.deps, { threadId: "run-5", messages: [{ role: "user", content: "你好" }] }, run.hooks)) as Chunk[];
  const toolNames = (index: number) => (run.script.calls[index].tools ?? []).map(t => t.name).sort();
  assert.deepEqual(toolNames(0), ["activate_toolsets", "query_skills", "read_schedule", "resolve_operator"]);
  assert.ok(toolNames(1).includes("calculate_mastery"));
  assert.ok(!toolNames(1).includes("solve_schedule"));
  const system = (index: number) => JSON.stringify(run.script.calls[index].prompt[0]);
  assert.ok(!system(0).includes("目标干员与等级明确时"), "inactive toolset rules are not in the default prompt");
  assert.ok(system(1).includes("目标干员与等级明确时"), "activated toolset rules are injected for later steps");
  assert.deepEqual(run.ctx.executed.map(item => item.name), ["calculate_mastery"]);
  assert.deepEqual(finishOf(chunks)?.messageMetadata?.activeToolsets, ["core-lookup", "calculators"]);
});

test("keyword/page pre-selection activates toolsets before the first model call", async () => {
  const run = setup("run-6", [textTurn(["好的"])], new MemorySaver());
  await collect(streamAgentRun(run.deps, { threadId: "run-6", messages: [{ role: "user", content: "看看我的库存和专精" }] }, run.hooks));
  const names = (run.script.calls[0].tools ?? []).map(t => t.name);
  assert.ok(names.includes("analyze_stock_and_training") && names.includes("calculate_mastery"));
  assert.ok(!names.includes("solve_schedule"));
});

test("length continues under the same filter without tools and bills each physical call", async () => {
  const run = setup("run-7", [textTurn(["很长的回答机密"], { finish: "length" }), textTurn(["代号结束"], { id: "next" })], new MemorySaver());
  const chunks = await collect(streamAgentRun(run.deps, { threadId: "run-7", messages: USER }, run.hooks)) as Chunk[];
  assert.equal(visibleText(chunks), "很长的回答***结束");
  assert.equal(finishOf(chunks)?.messageMetadata?.answerStatus, "complete");
  assert.equal(run.script.calls[1].tools, undefined);
  assert.equal(run.billing.calls.length, 2);
  assert.equal(chunks.filter(c => c.type === "text-start").length, 1);
});

test("no continuation after length with no visible progress", async () => {
  const run = setup("run-7", [textTurn([" "], { finish: "length" })], new MemorySaver());
  const chunks = await collect(streamAgentRun(run.deps, { threadId: "run-7", messages: [{ role: "user", content: "详细解释" }] }, run.hooks)) as Chunk[];
  assert.equal(finishOf(chunks)?.messageMetadata?.answerStatus, "incomplete");
  assert.equal(run.outcomes[0].status, "incomplete");
  assert.equal(run.script.remaining, 0);
});

test("a filtered system prompt fails the run before any model call", async () => {
  const run = setup("run-8", [], new MemorySaver());
  run.deps.dynamicContext = ["页面快照：机密代号"];
  const chunks = await collect(streamAgentRun(run.deps, { threadId: "run-8", messages: USER }, run.hooks)) as Chunk[];
  assert.ok(chunks.some(chunk => chunk.type === "error"));
  assert.equal(run.script.calls.length, 0);
  assert.equal(run.outcomes[0].status, "failed");
});

test("a provider cannot execute a tool during continuation, and its actual usage is still settled", async () => {
  const run = setup("continue-tool", [textTurn(["正文"], { finish: "length" }), toolTurn("solve_schedule", {})], new MemorySaver());
  const chunks = await collect(streamAgentRun(run.deps, { threadId: run.ctx.threadId, messages: USER }, run.hooks));
  assert.equal(run.ctx.executed.length, 0);
  assert.equal(run.billing.calls.length, 2);
  assert.equal(run.billing.calls[1].usage?.outputTokens, 20);
  assert(!chunks.some(chunk => chunk.type === "data-task-suspended"));
  assert.equal(run.outcomes[0].status, "failed");
});

for (const finish of ["error", "content-filter"] as const) {
  test("a continuation ending with " + finish + " is not completed", async () => {
    const run = setup("bad-finish", [textTurn(["正文"], { finish: "length" }), textTurn(["后半段"], { finish })], new MemorySaver());
    const chunks = await collect(streamAgentRun(run.deps, { threadId: run.ctx.threadId, messages: USER }, run.hooks));
    assert(chunks.some(chunk => chunk.type === "error"));
    assert.equal(run.outcomes[0].status, "failed");
    assert.equal(run.billing.calls.length, 2);
  });
}

test("no payable approval is offered on the last available model step", async () => {
  const run = setup("max-steps", [toolTurn("solve_schedule", {})], new MemorySaver());
  run.deps.maxSteps = 1;
  const chunks = await collect(streamAgentRun(run.deps, { threadId: run.ctx.threadId, messages: USER }, run.hooks));
  assert(chunks.some(chunk => chunk.type === "error" && chunk.errorText === "AGENT_STEP_LIMIT"));
  assert(!chunks.some(chunk => chunk.type === "data-task-suspended"));
  assert.equal(run.ctx.executed.length, 0);
  assert.equal(run.script.calls.length, 1);
});

test("three consecutive failed tool results stop a loop before the next model step", async () => {
  const run = setup("count-failures", Array.from({ length: 4 }, (_, i) =>
    toolTurn("read_schedule", {}, "read-" + i)), new MemorySaver());
  run.deps.wrapTools = tools => ({
    ...tools, read_schedule: { ...tools.read_schedule, execute: async () => ({ error: "没有可用排班" }) },
  });
  const chunks = await collect(streamAgentRun(run.deps, { threadId: run.ctx.threadId, messages: USER }, run.hooks));
  assert(chunks.some(chunk => chunk.type === "error" && chunk.errorText === "AGENT_TOOL_FAILURE_LIMIT"));
  assert.equal(run.script.calls.length, 3);
});

test("activating another toolset after a restart keeps the original persona and page context", async () => {
  const saver = new MemorySaver();
  const threadId = "activate-again";
  const first = setup(threadId, [toolTurn("solve_schedule", {})], saver);
  first.deps.persona = "persona-preserved";
  first.deps.dynamicContext = ["context-preserved"];
  await collect(streamAgentRun(first.deps, { threadId, messages: USER }, first.hooks));
  const next = setup(threadId, [toolTurn("activate_toolsets", { toolsets: ["calculators"] }, "activate"), textTurn(["好了"])], restartFrom(saver));
  await collect(await resumeAgentRun(next.deps, { threadId, resume: { decision: "confirm", idempotencyKey: "fresh-context" } }, next.hooks));
  const prompt = JSON.stringify(next.script.calls[1].prompt[0]);
  for (const expected of ["persona-preserved", "context-preserved", "目标干员与等级明确时"]) assert(prompt.includes(expected));
});

const PG_URL = process.env.AGENT_CORE_TEST_DATABASE_URL;
test("PostgresSaver: interrupt → new saver instance → resume", { skip: !PG_URL && "set AGENT_CORE_TEST_DATABASE_URL to run" }, async () => {
  const schema = `agent_core_test_${process.pid}`;
  const saverA = await createAgentCheckpointer({ kind: "postgres", connectionString: PG_URL!, schema });
  const threadId = `pg-${Date.now()}`;
  const first = setup(threadId, [toolTurn("solve_schedule", {}, "call-pg")], saverA);
  await collect(streamAgentRun(first.deps, { threadId, messages: USER }, first.hooks));
  await (saverA as unknown as { end(): Promise<void> }).end();
  const saverB = await createAgentCheckpointer({ kind: "postgres", connectionString: PG_URL!, schema });
  try {
    const second = setup(threadId, [textTurn(["完成"])], saverB);
    assert.equal((await getAgentRunState(second.deps, threadId)).status, "suspended");
    await collect(await resumeAgentRun(second.deps, { threadId, resume: { idempotencyKey: "pg-resume-1", decision: "confirm" } }, second.hooks));
    assert.equal(second.ctx.executed.length, 1);
  } finally {
    await (saverB as unknown as { end(): Promise<void> }).end();
  }
});
