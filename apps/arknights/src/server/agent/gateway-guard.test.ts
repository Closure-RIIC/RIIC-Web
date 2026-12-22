import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";
import { tool, jsonSchema, type UIMessage } from "ai";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { defaultRatePolicy } from "../billing/rate-policy.ts";
import { defaultModelPolicy } from "./model-policy.ts";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(specifier, context, next) {
  return specifier === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(specifier, context);
} });

test("direct requests preserve all seven gateway filter stages before delivery or tool execution", async t => {
  const events: Array<{ stage: string }> = [];
  let system = "Safe system";
  let summary = "";
  let toolOutput = "safe result";
  let executed = 0;
  let admitted = 0;
  let called = 0;
  const scripts: LanguageModelV4StreamPart[][] = [];
  const rates = { id: "rates:test", policy: defaultRatePolicy("1.2") };
  const models = { id: "models:test", policy: defaultModelPolicy() };
  const policies = { rates, models, filter: { id: "filter:test", policy: { rules: [{ id: "blocked", text: "BLOCKED_WORD", kind: "word" as const, enabled: true }], allow: [] } } };
  const modelId = "deepseek-v4.1-flash";
  const finish: LanguageModelV4StreamPart = { type: "finish", finishReason: { unified: "stop", raw: "stop" },
    usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined }, outputTokens: { total: 10, text: 10, reasoning: undefined } } };
  const reply = (text: string): LanguageModelV4StreamPart[] => [
    { type: "response-metadata", modelId }, { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: text }, { type: "text-end", id: "text" }, finish,
  ];
  const callTool = (text: string): LanguageModelV4StreamPart[] => [
    { type: "response-metadata", modelId },
    { type: "tool-call", toolCallId: "tool", toolName: "resolve_operator", input: JSON.stringify({ text }) },
    { ...finish, finishReason: { unified: "tool-calls", raw: "tool_calls" } },
  ];
  const directModel: LanguageModelV4 = {
    specificationVersion: "v4", provider: "test", modelId, supportedUrls: {},
    async doGenerate() { throw new Error("Unexpected generate"); },
    async doStream() {
      called++;
      const parts = scripts.shift();
      assert.ok(parts, "every provider invocation must be scripted");
      return { stream: new ReadableStream<LanguageModelV4StreamPart>({ start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      } }) };
    },
  };
  const mocks: Array<[URL, Record<string, unknown>]> = [
    [new URL("../../../../../packages/platform-server/src/db/index.ts", import.meta.url), { getDatabasePool: () => ({}) }],
    [new URL("../../../../../packages/platform-server/src/data-consent.ts", import.meta.url), { accountConsentGeneration: async () => "test" }],
    [new URL("../../../../../packages/platform-server/src/api-contract.ts", import.meta.url), { PublicApiError: class extends Error {} }],
    [new URL("./persona.ts", import.meta.url), { buildAgentSystemPrompt: async () => system }],
    [new URL("./tools.ts", import.meta.url), { buildAgentTools: () => ({ "core-lookup": () => ({
      resolve_operator: tool({ inputSchema: jsonSchema<{ text: string }>({ type: "object", properties: { text: { type: "string" } }, required: ["text"] }),
        execute: async () => { executed++; return { result: toolOutput }; } }),
    }) }) }],
    [new URL("./plan-artifact.ts", import.meta.url), { getAgentPlanArtifact: async () => { throw new Error("Unexpected plan lookup"); } }],
    [new URL("./cloud.ts", import.meta.url), { prepareCloudTurn: async () => ({ summary }) }],
    [new URL("../billing/agent-accounting.ts", import.meta.url), {
      activeAgentPolicies: async () => policies,
      agentSessionId: () => "session:test",
      billingTransaction: async (fn: () => Promise<unknown>) => fn(),
      reserveFirstReply: async () => {},
      beginAgentRun: async () => { admitted++; return "run:test"; },
      beginModelCall: async () => ({ id: "call:test", policy: rates.policy }),
      finishModelCall: async () => {}, markRunDelivered: async () => {}, settleAgentRun: async () => {},
      recordFilterEvent: async (event: { stage: string }) => { events.push(event); },
    }],
  ];
  for (const [name, namedExports] of mocks) await t.mock.module(name, { namedExports });
  const { gatewayChat } = await import("./gateway-chat.ts");
  const direct = { model: directModel, selection: { ...models.policy.models[0], provider: "riic-deepseek", model: modelId,
    policyVersion: models.id, protocol: "chat" as const, vision: false } };
  const message = (text: string): UIMessage => ({ id: "question", role: "user", parts: [{ type: "text", text }] });
  const send = (messages = [message("hello")], persona?: string, cloudVersion?: number) =>
    gatewayChat(new Request("https://riic.test/api/agent/chat"), "user:test", "request:test",
      { conversationId: "conversation:test", attemptId: "attempt-filter-test", messages, cloudVersion }, persona, undefined, policies, direct);

  for (const stage of ["persona", "input", "attachment", "system", "history"]) {
    await t.test(stage, async () => {
      const before = admitted;
      system = stage === "system" ? "BLOCKED_WORD" : "Safe system";
      summary = stage === "history" ? "BLOCKED_WORD" : "";
      const messages = stage === "attachment" ? [{
        id: "question", role: "user" as const, parts: [{ type: "file" as const, mediaType: "text/plain", url: "data:text/plain;base64," + Buffer.from("BLOCKED_WORD").toString("base64") }],
      }] : [message(stage === "input" ? "BLOCKED_WORD" : "hello")];
      await assert.rejects(send(messages, stage === "persona" ? "BLOCKED_WORD" : undefined, stage === "history" ? 0 : undefined), /不允许/);
      assert.equal(events.at(-1)!.stage, stage);
      assert.equal(admitted, before);
      assert.equal(called, 0);
    });
  }
  system = "Safe system"; summary = "";
  await t.test("tool_input", async () => {
    scripts.push(callTool("BLOCKED_WORD"));
    const response = await send();
    const stream = await response.text();
    assert.equal(events.at(-1)!.stage, "tool_input");
    assert.equal(executed, 0);
    assert.ok(!stream.includes("BLOCKED_WORD"));
    assert.match(stream, /"type":"error"/);
  });
  await t.test("tool_output", async () => {
    toolOutput = "BLOCKED_WORD";
    scripts.push(callTool("safe"), reply("Safe answer"));
    const response = await send();
    const stream = await response.text();
    assert.ok(events.some(event => event.stage === "tool_output"));
    assert.equal(executed, 1);
    assert.ok(!stream.includes("BLOCKED_WORD"));
    assert.match(stream, /工具结果未通过内容检查/);
  });
  await t.test("output", async () => {
    scripts.push(reply("BLOCKED_WORD"));
    const stream = await (await send()).text();
    assert.ok(events.some(event => event.stage === "output"));
    assert.ok(!stream.includes("BLOCKED_WORD"));
    assert.match(stream, /\*\*\*/);
  });
  assert.equal(scripts.length, 0);
});
