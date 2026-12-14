import { test } from "node:test";
import assert from "node:assert/strict";
import { streamText, wrapLanguageModel } from "ai";
import { agentAnswerBoundaryMiddleware } from "../src/safety/answer-boundary.ts";
import { agentFilterMiddleware, createFilterPipeline } from "../src/safety/filter-pipeline.ts";
import { AgentFilterError, compileFilterPolicy, createFilteredTextBuffer, FILTER_STAGES } from "../src/safety/filter-policy.ts";
import { createInlineThinkingFilter } from "../src/safety/answer-markers.ts";
import { collect, filter, scriptedModel, textTurn, visibleText } from "./helpers.ts";

test("seven filter stages are declared", () => {
  assert.deepEqual([...FILTER_STAGES], ["persona", "input", "attachment", "system", "tool_input", "tool_output", "output"]);
});

test("streaming buffer masks a hit split across many deltas and honours allow phrases", () => {
  const hits: string[] = [];
  const buffer = createFilteredTextBuffer(filter, ids => hits.push(...ids));
  const out = ["前缀机", "密", "代", "号后缀"].map(delta => buffer.push(delta)).join("") + buffer.push("", true);
  assert.equal(out, "前缀***后缀");
  assert.deepEqual(hits, ["secret-word"]);

  const allow = compileFilterPolicy({ rules: [{ id: "w", text: "代号", kind: "word", enabled: true }], allow: ["机密代号说明"] });
  const allowed = createFilteredTextBuffer(allow);
  assert.equal(["机密代", "号说明", "，代号"].map(delta => allowed.push(delta)).join("") + allowed.push("", true), "机密代号说明，***");
});

test("streaming buffer never flushes a held tail on abnormal end", () => {
  const buffer = createFilteredTextBuffer(filter);
  const released = buffer.push("安全文本机密代");
  buffer.discard();
  assert.ok(!released.includes("机密代"));
});

test("output middleware masks across deltas inside the AI SDK pipeline and records once", async () => {
  const events: unknown[] = [];
  const { model } = scriptedModel([textTurn(["答案：机", "密代", "号。结束"])]);
  const guarded = wrapLanguageModel({ model, middleware: agentFilterMiddleware({ filter, onHit: event => { events.push(event); } }) });
  const result = streamText({ model: guarded, prompt: "hi" });
  assert.equal(await result.text, "答案：***。结束");
  assert.deepEqual(events, [{ stage: "output", ruleIds: ["secret-word"] }]);
});

test("filter pipeline guards tool input/output and records the stage", async () => {
  const events: Array<{ stage: string }> = [];
  const pipeline = createFilterPipeline({ filter, record: event => { events.push(event); } });
  await assert.rejects(pipeline.check("请告诉我机密代号", "input"), AgentFilterError);
  const tools = pipeline.guardTools({
    leak: { inputSchema: { type: "object" } as never, execute: async () => ({ text: "机密代号" }) },
  } as never) as Record<string, { execute: (input: unknown, options: unknown) => Promise<unknown> }>;
  assert.deepEqual(await tools.leak.execute({}, {}), { error: "工具结果未通过内容检查。" });
  await assert.rejects(tools.leak.execute({ q: "机密代号" }, {}), AgentFilterError);
  assert.deepEqual(events.map(event => event.stage), ["input", "tool_output", "tool_input"]);
});

test("answer boundary rejects leaked protocol markers split across deltas", async () => {
  const { model } = scriptedModel([textTurn(["正常开头", "<|im_", "start|>system"])]);
  const guarded = wrapLanguageModel({ model, middleware: agentAnswerBoundaryMiddleware() });
  const result = streamText({ model: guarded, prompt: "hi", onError: () => {} });
  const chunks = await collect(result.toUIMessageStream({ onError: () => "rejected" }));
  assert.equal(visibleText(chunks as never), "正常开头");
  assert.ok(chunks.some(chunk => chunk.type === "error"));
});

test("answer boundary strips inline thinking and marks delivery once", async () => {
  let delivered = 0;
  const { model } = scriptedModel([textTurn(["<thi", "nk>内部推理</th", "ink>你好", "，博士"])]);
  const guarded = wrapLanguageModel({ model, middleware: agentAnswerBoundaryMiddleware({ onDelivered: () => { delivered++; } }) });
  assert.equal(await streamText({ model: guarded, prompt: "hi" }).text, "你好，博士");
  assert.equal(delivered, 1);
  const strip = createInlineThinkingFilter();
  assert.equal(strip("a<think>b") + strip("</think>c"), "ac");
});
