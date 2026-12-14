import assert from "node:assert/strict";
import test from "node:test";
import { jsonSchema, tool, type UIMessageChunk } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createGatewayAnswerStream } from "../gateway/gateway-answer-stream.ts";
import { planLoop, type Evidence } from "./planner.ts";

const evidence: Evidence = { toolName: "read_data", toolCallId: "one", input: {}, output: { count: 1 } };

test("isolated graph stops on time, abort, total rounds, two consecutive failures and a decision", async () => {
  const controller = new AbortController();
  const request = {
    initial: [], signal: controller.signal, deadline: performance.now() + 5000, maxRounds: 3,
    next: async () => ({ responses: [], evidence: [evidence], failed: false }),
    publish: async () => ({}),
  };
  const steps = await planLoop(request);
  assert.equal(steps.status, "limit");
  assert.equal(steps.steps, 3);
  const errors = await planLoop({ ...request, next: async () => ({ responses: [], evidence: [], failed: true }) });
  assert.equal(errors.status, "errors");
  assert.equal(errors.steps, 2);
  const pause = await planLoop({ ...request, publish: async () => ({ confirmationRequired: true }) });
  assert.equal(pause.status, "waiting");
  assert.equal(pause.steps, 1);
  await assert.rejects(planLoop({ ...request, deadline: performance.now() - 1 }), /timed out/);
  controller.abort();
  await assert.rejects(planLoop(request));
});

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } };
async function run(mode: "answer" | "confirm" | "balance") {
  const prompts: string[] = [];
  const settlements: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: async params => {
      const text = JSON.stringify(params.prompt);
      prompts.push(text);
      if (mode === "balance" && prompts.length === 2) {
        throw Object.assign(new Error("out of credit"), { name: "AgentAccountingError", code: "insufficient_points" });
      }
      const collect = prompts.length === 1;
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "text-start", id: "text" });
        controller.enqueue({ type: "text-delta", id: "text", delta: params.tools?.length ? "private draft" : "final answer" });
        controller.enqueue({ type: "text-end", id: "text" });
        if (collect) controller.enqueue({ type: "tool-call", toolName: "read_data", toolCallId: "one", input: "{}" });
        controller.enqueue({ type: "finish", finishReason: { unified: collect ? "tool-calls" : "stop", raw: "stop" }, usage });
        controller.close();
      } }) };
    },
  });
  const stream = createGatewayAnswerStream({
    signal: new AbortController().signal, model, system: "use evidence",
    messages: [{ role: "user", content: "plan and compare" }],
    tools: { read_data: tool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => ({ result: "verified" }) }) },
    planner: { activeTools: () => ["read_data"], visible: () => true,
      publish: async item => mode === "confirm" ? { confirmationRequired: true } : item.output },
    replyModel: () => ({}), finalize: async state => { settlements.push(state); },
  });
  const chunks: UIMessageChunk[] = [];
  await stream.pipeTo(new WritableStream({ write(chunk) { chunks.push(chunk); } }));
  assert.ok(!JSON.stringify(chunks).includes("private draft"));
  assert.ok(prompts.every(prompt => !prompt.includes("private draft")));
  assert.equal(chunks.filter(c => c.type === "tool-output-available").length, 1);
  return { chunks, prompts, settlements };
}

test("only tool evidence reaches the final AI SDK call, which has no tool budget", async () => {
  const { chunks, prompts, settlements } = await run("answer");
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /verified/);
  assert.match(JSON.stringify(chunks), /final answer/);
  assert.deepEqual(settlements, ["completed"]);
});
test("a planning interrupt stops the model before any follow-up or retry", async () => {
  const { chunks, prompts, settlements } = await run("confirm");
  assert.equal(prompts.length, 1);
  assert.match(JSON.stringify(chunks), /confirmationRequired/);
  assert.deepEqual(settlements, ["completed"]);
});
test("credit failure retains delivered progress and forbids further calls", async () => {
  const { chunks, prompts, settlements } = await run("balance");
  assert.equal(prompts.length, 2);
  assert.equal(chunks.at(-1)?.type, "error");
  assert.deepEqual(settlements, ["failed"]);
});
