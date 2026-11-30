import assert from "node:assert/strict";
import test from "node:test";
import { readUIMessageStream, type UIMessageChunk } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { AGENT_INSUFFICIENT_POINTS } from "../../agent-chat-errors.ts";
import { restoreAgentMessages } from "../../agent-history.ts";
import { createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import { compileFilterPolicy } from "./filter-policy.ts";

type Segment = { reason: "length" | "stop"; text: string; reasoning?: boolean } | Error;

async function run(segments: Segment[], abort = new AbortController(), onText?: (callCount: number) => void) {
  const calls: number[] = [];
  const prompts: string[] = [];
  const finalized: string[] = [];
  const hits: string[] = [];
  let deliveries = 0;
  const conversation = createGatewayAnswerStream({
    signal: abort.signal, system: "Answer both plans.", messages: [{ role: "user", content: "Compare two plans." }],
    tools: {}, replyModel: () => ({ id: "mock" }), finalize: async state => { finalized.push(state); }, deliver: async () => { deliveries++; },
    ...(onText ? {} : { outputFilter: { policy: compileFilterPolicy({ rules: [{ id: "split", text: "hidden-word", kind: "word", enabled: true }], allow: [] }), record: async ids => { hits.push(...ids); } } }),
    model: new MockLanguageModelV4({ doStream: async params => {
      calls.push(params.maxOutputTokens!);
      prompts.push(JSON.stringify(params.prompt));
      const segment = segments[calls.length - 1];
      if (segment instanceof Error) throw segment;
      assert.ok(segment, "unexpected upstream call");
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
      if (chunk.type === "text-delta") onText?.(calls.length);
    }
  })(), (async () => {
    const result = [];
    for await (const message of readUIMessageStream({ stream: ui, onError: () => {} })) result.push(message);
    return result;
  })()]);
  return { calls, prompts, chunks, finalized, hits, deliveries, message: restoreAgentMessages(messages.slice(-1))[0] };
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

test("a second length limit preserves one incomplete reply and does not try a third call", async () => {
  const { calls, finalized, chunks, message } = await run([
    { reason: "length", text: "A works. B: (" }, { reason: "length", text: "still evaluating" },
  ]);
  assert.deepEqual(calls, [20_480, 20_480]);
  assert.deepEqual(finalized, ["failed"]);
  assert.equal(chunks.filter(chunk => chunk.type === "finish").length, 0);
  assert.deepEqual(message.metadata, { answerStatus: "incomplete", replyModel: { id: "mock" } });
  assert.deepEqual(message.parts.filter(part => part.type === "text").map(part => part.text), ["A works. B: (still evaluating"]);
});

test("reservation rejection preserves the partial reply and tells the player why", async () => {
  const denial = Object.assign(new Error("private detail"), { name: "AgentAccountingError", code: "insufficient_points" });
  const { finalized, chunks, message } = await run([{ reason: "length", text: "A works. B: (" }, denial]);
  assert.deepEqual(finalized, ["failed"]);
  assert.equal(chunks.find(chunk => chunk.type === "error")?.errorText, AGENT_INSUFFICIENT_POINTS);
  assert.deepEqual(message.metadata, { answerStatus: "incomplete", replyModel: { id: "mock" } });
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
