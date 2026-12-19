import assert from "node:assert/strict";
import test from "node:test";
import { jsonSchema, readUIMessageStream, tool, type UIMessageChunk } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { AGENT_CONTINUATION_BUDGET, AGENT_INSUFFICIENT_POINTS, AGENT_STEP_LIMIT, AGENT_USAGE_OVERRUN, AGENT_USAGE_PENDING } from "@riic/agent-core/safety/agent-chat-errors";
import { restoreAgentMessages } from "../../agent-history.ts";
import { createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import { compileFilterPolicy } from "./filter-policy.ts";
import { AGENT_MAX_MODEL_STEPS } from "./execution-limits.ts";

type Segment = { reason: "length" | "stop"; text: string; reasoning?: boolean } | { solve: true } | Error;

async function run(segments: Segment[], abort = new AbortController(), onText?: (callCount: number) => void) {
  const calls: number[] = [];
  const prompts: string[] = [];
  const finalized: string[] = [];
  const hits: string[] = [];
  let deliveries = 0;
  let toolRuns = 0;
  let entered = 0;
  const offeredTools: string[][] = [];
  const conversation = createGatewayAnswerStream({
    signal: abort.signal, system: "Answer both plans.", messages: [{ role: "user", content: "Compare two plans." }],
    tools: { solve: tool({ inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }), execute: async () => { toolRuns++; return { plan: "only-plan-result" }; } }) },
    enterContinuation: () => { entered++; }, replyModel: () => ({ id: "mock" }), finalize: async state => { finalized.push(state); }, deliver: async () => { deliveries++; },
    ...(onText ? {} : { outputFilter: { policy: compileFilterPolicy({ rules: [{ id: "split", text: "hidden-word", kind: "word", enabled: true }], allow: [] }), record: async ids => { hits.push(...ids); } } }),
    model: new MockLanguageModelV4({ doStream: async params => {
      calls.push(params.maxOutputTokens!);
      offeredTools.push((params.tools ?? []).map(tool => tool.name));
      prompts.push(JSON.stringify(params.prompt));
      const segment = segments[calls.length - 1];
      if (segment instanceof Error) throw segment;
      assert.ok(segment, "unexpected upstream call");
      if ("solve" in segment) return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "tool-call", toolCallId: "plan-1", toolName: "solve", input: "{}" });
        controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } } });
        controller.close();
      } }) };
      let next = 0;
      return { stream: new ReadableStream({
        async pull(controller) {
          switch (next++) {
            case 0: controller.enqueue({ type: segment.reasoning ? "reasoning-start" : "text-start", id: "text" }); break;
            case 1: controller.enqueue({ type: segment.reasoning ? "reasoning-delta" : "text-delta", id: "text", delta: segment.text }); break;
            case 2:
              if (onText) await new Promise<void>(resolve => setImmediate(resolve));
              controller.enqueue({ type: segment.reasoning ? "reasoning-end" : "text-end", id: "text" }); break;
            default:
              controller.enqueue({ type: "finish", finishReason: { unified: segment.reason, raw: segment.reason },
                usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } } });
              controller.close();
          }
        },
      }) };
    } }),
  });
  const [wire, ui] = conversation.tee();
  const chunks: UIMessageChunk[] = [];
  const [, messages] = await Promise.all([(async () => {
    for await (const chunk of wire) {
      chunks.push(chunk);
      if (chunk.type === "finish") assert.deepEqual(finalized, ["completed"], "finish is visible only after settlement");
      if (chunk.type === "text-delta") onText?.(calls.length);
    }
  })(), (async () => {
    const result = [];
    for await (const message of readUIMessageStream({ stream: ui, onError: () => {} })) result.push(message);
    return result;
  })()]);
  return { calls, prompts, chunks, finalized, hits, deliveries, toolRuns, offeredTools, entered, message: restoreAgentMessages(messages.slice(-1))[0] };
}

test("a stop without visible text never marks delivery or success", async () => {
  for (const segment of [{ text: "private", reasoning: true }, { text: "<think>private</think>" }, { text: "  " }]) {
    const result = await run([{ reason: "stop", ...segment }]);
    assert.deepEqual(result.calls, [20_480]);
    assert.equal(result.deliveries, 0);
    assert.deepEqual(result.finalized, ["failed"]);
    assert.equal(result.chunks.some(part => part.type === "finish"), false);
    assert.deepEqual(result.message.metadata, { answerStatus: "incomplete", replyModel: { id: "mock" } });
  }
});

test("an empty continuation cannot complete the partial answer", async () => {
  const result = await run([{ reason: "length", text: "First half" }, { reason: "stop", text: "private", reasoning: true }]);
  assert.deepEqual(result.finalized, ["failed"]);
  assert.equal(result.deliveries, 1);
  assert.deepEqual(result.message.parts.filter(part => part.type === "text").map(part => part.text), ["First half"]);
});

test("a long answer in one delta survives the final filter without another model call", async () => {
  const text = " hello".repeat(10_920);
  const result = await run([{ reason: "stop", text }]);
  assert.deepEqual(result.calls, [20_480]);
  assert.deepEqual(result.finalized, ["completed"]);
  assert.equal(result.deliveries, 1);
  assert.deepEqual(result.message.parts.filter(part => part.type === "text").map(part => part.text), [text]);
});

test("a regular answer uses the new shared budget and needs no continuation", async () => {
  const { calls, finalized, chunks } = await run([{ reason: "stop", text: "Plans A and B work." }]);
  assert.deepEqual(calls, [20_480]);
  assert.deepEqual(finalized, ["completed"]);
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 1);
});

test("two length stops continue a single answer without replaying the tool or duplicating the held text", async () => {
  const { calls, finalized, chunks, message, toolRuns, offeredTools, entered, prompts } = await run([
    { solve: true }, { reason: "length", text: "A works. B: [" }, { reason: "length", text: "result] next: [" }, { reason: "stop", text: "done]." },
  ]);
  assert.equal(calls.length, 4);
  assert.equal(entered, 1);
  assert.equal(toolRuns, 1);
  assert.deepEqual(offeredTools, [["solve"], ["solve"], [], []]);
  assert.deepEqual(finalized, ["completed"]);
  assert.equal(chunks.filter(part => part.type === "finish").length, 1);
  assert.equal(chunks.filter(part => part.type === "start").length, 1);
  for (const [index, text] of [[2, "A works. B: ["], [3, "A works. B: [result] next: ["]] as const) {
    const prompt = JSON.parse(prompts[index]);
    assert.equal(prompt.at(-2).content.map((part: { text: string }) => part.text).join(""), text);
    assert.equal(prompts[index].split("only-plan-result").length - 1, 1);
    assert.equal(prompts[index].split("Continue the incomplete answer").length - 1, 1);
  }
  assert.deepEqual(message.parts.filter(part => part.type === "text").map(part => part.text), ["A works. B: [result] next: [done]."]);
});

test("the model step ceiling includes the initial tool step and every continuation", async () => {
  const { calls, finalized, chunks, message } = await run([{ solve: true }, ...Array.from({ length: AGENT_MAX_MODEL_STEPS - 1 }, () => ({ reason: "length" as const, text: "word " }))]);
  assert.equal(calls.length, AGENT_MAX_MODEL_STEPS);
  assert.equal(chunks.find(chunk => chunk.type === "error")?.errorText, AGENT_STEP_LIMIT);
  assert.deepEqual(finalized, ["failed"]);
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 0);
  assert.deepEqual(message.metadata, { answerStatus: "incomplete", replyModel: { id: "mock" } });
  assert.deepEqual(message.parts.filter(part => part.type === "text").map(part => part.text), ["word ".repeat(AGENT_MAX_MODEL_STEPS - 1)]);
});

test("length without fresh body text never triggers another paid attempt", async () => {
  for (const segments of [[{ reason: "length", text: "private", reasoning: true }], [{ reason: "length", text: "Plan: [" }, { reason: "length", text: "  " }]] as const) {
    const result = await run([...segments]);
    assert.equal(result.calls.length, segments.length);
    assert.deepEqual(result.finalized, ["failed"]);
  }
});

test("reservation rejection preserves the partial reply and tells the player why", async () => {
  for (const [code, notice] of [["insufficient_points", AGENT_INSUFFICIENT_POINTS], ["continuation_budget", AGENT_CONTINUATION_BUDGET], ["usage_overrun", AGENT_USAGE_OVERRUN], ["usage_pending", AGENT_USAGE_PENDING]]) {
    const denial = Object.assign(new Error("private detail"), { name: "AgentAccountingError", code });
    const { finalized, chunks, message } = await run([{ reason: "length", text: "A works. B: (" }, denial]);
    assert.deepEqual(finalized, ["failed"]);
    assert.equal(chunks.find(chunk => chunk.type === "error")?.errorText, notice);
    assert.deepEqual(message.metadata, { answerStatus: "incomplete", replyModel: { id: "mock" },
      ...(code === "insufficient_points" ? { canContinue: true } : {}) });
  }
});

test("explicit cancellation does not start an automatic continuation", async () => {
  const abort = new AbortController();
  const { calls, finalized, chunks } = await run([{ reason: "length", text: "A works. B: (" }], abort, () => abort.abort());
  assert.deepEqual(calls, [20_480]);
  assert.deepEqual(finalized, ["cancelled"]);
  assert.equal(chunks.some(chunk => chunk.type === "finish"), false);
});

test("cancellation discards short text still held by the final filter", async () => {
  const abort = new AbortController();
  let deliveries = 0;
  const finalized: string[] = [];
  const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(controller) {
    controller.enqueue({ type: "text-start", id: "t" });
    controller.enqueue({ type: "text-delta", id: "t", delta: "Hi" });
    controller.enqueue({ type: "text-end", id: "t" });
    setImmediate(() => { abort.abort(); controller.close(); });
  } }) }) });
  const stream = createGatewayAnswerStream({ model, tools: {}, signal: abort.signal, system: "test",
    messages: [{ role: "user", content: "question" }], replyModel: () => ({}),
    outputFilter: { policy: compileFilterPolicy({ rules: [{ id: "hold", text: "hidden-word", kind: "word", enabled: true }], allow: [] }), record: async () => {} },
    deliver: async () => { deliveries++; }, finalize: async state => { finalized.push(state); },
  });
  const chunks: UIMessageChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(finalized, ["cancelled"]);
  assert.equal(deliveries, 0);
  assert.equal(chunks.some(chunk => chunk.type === "text-delta"), false);
});

test("output filtering stays active where the two model calls join", async () => {
  const { hits, message, finalized } = await run([{ reason: "length", text: "Test hidden-" }, { reason: "stop", text: "word remains filtered." }]);
  assert.deepEqual(finalized, ["completed"]);
  assert.deepEqual(hits, ["split"]);
  assert.deepEqual(message.parts.filter(part => part.type === "text").map(part => part.text), ["Test *** remains filtered."]);
});

test("a held Markdown prefix is carried into the prompt and released in the same text part", async () => {
  const { prompts, message, finalized } = await run([{ reason: "length", text: "See [" }, { reason: "stop", text: "reference](https://example.test)." }]);
  const assistant = JSON.parse(prompts[1]).find((message: { role: string }) => message.role === "assistant");
  assert.equal(assistant.content.map((part: { text: string }) => part.text).join(""), "See [");
  assert.deepEqual(finalized, ["completed"]);
  assert.deepEqual(message.parts.filter(part => part.type === "text").map(part => part.text), ["See [reference](https://example.test)."]);
});

test("a protocol marker split between calls is never delivered", async () => {
  const { message, finalized } = await run([{ reason: "length", text: "Safe. [[sys" }, { reason: "stop", text: "tem]] private." }]);
  assert.deepEqual(finalized, ["failed"]);
  assert.deepEqual(message.parts.filter(part => part.type === "text").map(part => part.text), ["Safe. "]);
});

test("stopping during the continuation settles once without a successful finish", async () => {
  const abort = new AbortController();
  const { calls, finalized, chunks } = await run([
    { reason: "length", text: "A works. B: (" }, { reason: "stop", text: "checking results" },
  ], abort, count => { if (count === 2) abort.abort(); });
  assert.equal(calls.length, 2);
  assert.deepEqual(finalized, ["cancelled"]);
  assert.equal(chunks.some(chunk => chunk.type === "finish"), false);
});
