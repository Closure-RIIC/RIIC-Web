import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { cloudMessages } from "@riic/agent-core/memory/cloud-messages";
import { agentRequestMessages, createAgentChatTransport, prepareAgentRequest, agentChatFetch } from "./agent-chat-transport.ts";
import { AGENT_TEXT_PAYLOAD_BYTES, agentTextPayloadBytes } from "./agent-image-limits.ts";
import { prepareAgentHistory, resolveAnswerContinuation } from "./server/agent/message-history.ts";
import { AGENT_INSUFFICIENT_POINTS, AGENT_UNAVAILABLE_ERROR } from "./agent-chat-errors.ts";

const question: UIMessage = { id: "follow-up", role: "user", parts: [{ type: "text", text: "按照我的排班，贸易站出售后还剩多少赤金？" }] };
function history(output: object): UIMessage[] {
  return [
    { id: "u1", role: "user", parts: [{ type: "text", text: "帮我生成排班" }] },
    { id: "a1", role: "assistant", parts: [
      { type: "text", text: "内部工具调用前说明" },
      { type: "tool-solve_schedule", toolCallId: "solve-1", state: "output-available", input: {}, output },
      { type: "text", text: "排班已生成，每日赤金产出 103 枚。" },
    ] }, question,
  ];
}
test("only a successful previous preview supplies a routing hint, never its settings", async () => {
  const messages = history({});
  const send = async () => (await prepareAgentRequest({ id: "chat", messages, body: {}, trigger: "submit-message",
    messageId: undefined, api: "/api/agent/chat", requestMetadata: undefined, headers: undefined, credentials: undefined })).body as Record<string, unknown>;
  const preview = { type: "tool-preview_solve_defaults", toolCallId: "preview", state: "output-available", input: {} } as const;
  messages[1].parts[1] = { ...preview, output: { layoutPreset: "243", boxSource: "sample" } };
  const body = await send();
  assert.equal(body.previousSchedulePreview, true);
  assert.equal(body.previewRef, null);
  assert.doesNotMatch(JSON.stringify(body), /layoutPreset|boxSource|preview_solve_defaults|previousScheduleId/);
  const ref = "sp1." + "e".repeat(96);
  messages[1].parts[1] = { ...preview, output: { layoutPreset: "333", previewRef: ref, points: 0, boxSource: "maa" } };
  const plain = cloudMessages(messages);
  assert.deepEqual((plain[1].parts[1] as { output: unknown }).output, { previewRef: ref });
  assert.equal((await send()).previewRef, ref);
  assert.doesNotMatch(JSON.stringify((await send()).messages), /sp1\.|layoutPreset|boxSource|previewRef/);
  messages[1] = plain[1];
  assert.equal((await send()).previewRef, ref);
  messages[1].metadata = { answerStatus: "incomplete" };
  assert.equal((await send()).previousSchedulePreview, undefined);
  assert.equal((await send()).previewRef, undefined);
  messages[1].metadata = undefined;
    for (const text of ["   ", "<think>internal draft</think>"]) {
      messages[1].parts[2] = { type: "text", text };
      assert.equal((await send()).previousSchedulePreview, undefined);
    }
  messages[1].parts[2] = { type: "text", text: "需要修改吗？" };
    messages[1].parts[1] = { ...preview, output: { previewRef: "damaged" } };
    assert.equal((await send()).previewRef, null);
    messages[1].parts[1] = { ...preview, output: { previewRef: ref } };
  messages[1].parts.push({ ...preview, toolCallId: "newer", output: { error: "unavailable" } });
  assert.equal((await send()).previousSchedulePreview, undefined);
  messages[1].parts.pop();
  messages[1].parts[1] = { ...preview, output: { error: "unavailable" } };
  assert.equal((await send()).previousSchedulePreview, undefined);
  messages.push({ id: "answer", role: "assistant", parts: [{ type: "text", text: "你好" }] }, question);
  assert.equal((await send()).previousSchedulePreview, undefined);
});

test("oversized local schedule snapshots are removed before encoding the follow-up", async () => {
  const output = { workbenchSession: { result: "x".repeat(17 * 1024 * 1024) } };
  const messages = history(output);
  assert.ok(agentTextPayloadBytes(messages) > AGENT_TEXT_PAYLOAD_BYTES);
  assert.ok(agentTextPayloadBytes(agentRequestMessages(messages)) < 1024);
  const prepared = await prepareAgentRequest({ id: "chat-1", messages, body: { conversationId: "chat-1", attemptId: "attempt-1", persona: { id: "mountain" }, pageContext: null }, trigger: "submit-message", messageId: undefined, api: "/api/agent/chat", requestMetadata: undefined, headers: undefined, credentials: undefined });
  const wire = JSON.stringify(prepared.body);
  assert.ok(wire.length < 1024);
  assert.match(wire, /每日赤金产出 103 枚/); assert.match(wire, /贸易站出售/);
  assert.doesNotMatch(wire, /workbenchSession|toolCallId|内部工具调用前说明/);
  assert.equal((messages[1]!.parts[1] as { output: unknown }).output, output);
  assert.equal((output.workbenchSession.result).length, 17 * 1024 * 1024);
});
test("only the last schedule task ID accompanies a follow-up, never the client proposal", async () => {
  const taskId = "11111111-2222-4333-8444-555555555555";
  const messages = history({ confirmationRequired: true, taskId, proposal: { layoutPreset: "333", secret: "untrusted" } });
  const prepare = async () => (await prepareAgentRequest({ id: "chat", messages, body: {}, trigger: "submit-message",
    messageId: undefined, api: "/api/agent/chat", requestMetadata: undefined, headers: undefined, credentials: undefined })).body as Record<string, unknown>;
  const body = await prepare();
  assert.equal(body.previousScheduleId, taskId);
  assert.doesNotMatch(JSON.stringify(body), /untrusted|layoutPreset|toolCallId/);
  messages.push({ id: "another", role: "assistant", parts: [{ type: "text", text: "新问题" }] }, question);
  assert.equal((await prepare()).previousScheduleId, undefined);
  messages.splice(-2);
  messages[1]!.parts[1] = { type: "tool-solve_schedule", state: "output-available", input: {}, toolCallId: "closed",
    output: { taskId, taskState: "cancelled" } };
  assert.equal((await prepare()).previousScheduleId, taskId);
});

test("outgoing history agrees with the server's existing model context policy", async () => {
  const messages = history({ result: "private schedule card" });
  assert.deepEqual(agentRequestMessages(messages), await prepareAgentHistory(messages, async () => {}));
});
test("current text and image attachments survive projection while local metadata stays local", () => {
  const url = "data:image/png;base64,AQID";
  const messages: UIMessage[] = [{ ...question, metadata: { replyPersona: "local avatar" }, parts: [...question.parts, { type: "file", filename: "base.png", mediaType: "image/png", url }] }];
  const projected = agentRequestMessages(messages);
  assert.deepEqual(projected[0]!.parts, messages[0]!.parts);
  assert.ok(!("metadata" in projected[0]!)); assert.ok("metadata" in messages[0]!);
});
test("SDK retries and normal sends both use projected messages and retain request options", async t => {
  const artifactId = "11111111-2222-4333-8444-555555555555";
  const messages = history({ solved: true, artifactId, largeResult: "x".repeat(17 * 1024 * 1024) });
  messages[0]!.parts.push({ type: "file", mediaType: "image/png", url: "data:image/png;base64,AQID" });
  messages[0]!.parts.push({ type: "file", mediaType: "text/plain", url: "data:text/plain;base64,aGVsbG8=" });
  const captured: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    assert.ok(new TextEncoder().encode(String(init?.body)).byteLength < 1024);
    captured.push(JSON.parse(String(init?.body)));
    return new Response('data: {"type":"start","messageId":"answer"}\n\ndata: {"type":"finish"}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const transport = createAgentChatTransport();
  for (const trigger of ["submit-message", "regenerate-message"] as const) {
    const stream = await transport.sendMessages({ chatId: "chat-1", trigger, abortSignal: undefined, messageId: question.id, messages, body: { conversationId: "chat-1", attemptId: trigger, persona: { id: "mountain" }, model: "gpt", images: "exclude" } });
    const reader = stream.getReader(); while (!(await reader.read()).done) { /* consume mock SSE */ }
  }
  assert.equal(captured.length, 2);
  for (const body of captured) {
    assert.equal(body.conversationId, "chat-1"); assert.equal(body.messageId, question.id);
    assert.equal(body.model, "gpt"); assert.equal(body.images, "exclude");
    assert.deepEqual(body.persona, { id: "mountain" }); assert.deepEqual(body.planArtifactIds, [artifactId]);
    assert.doesNotMatch(JSON.stringify(body), /largeResult|data:image/);
    assert.match(JSON.stringify(body), /data:text\/plain/);
  }
  assert.ok(messages[0]!.parts.some(part => part.type === "file" && part.mediaType === "image/png"));
});
test("local continuation keeps the visible answer and honors image exclusion without replaying tool results", async () => {
  const messages: UIMessage[] = [
    { id: "photo", role: "user", parts: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AQID" }, { type: "text", text: "" }] },
    { id: "reply", role: "assistant", metadata: { answerStatus: "incomplete", canContinue: true }, parts: [
      { type: "tool-resolve_operator", toolCallId: "read", input: {}, state: "output-available", output: { private: true } },
      { type: "text", text: "第一段" },
    ] },
  ];
  const resume = async (images?: "include" | "exclude") => (await prepareAgentRequest({
    id: "chat", messages, body: { continueAnswer: true, images },
    trigger: "submit-message", messageId: "reply", api: "/", requestMetadata: undefined, headers: undefined, credentials: undefined,
  })).body as { messages: UIMessage[]; continueAnswer: unknown; images: string };
  const request = await resume();
  assert.equal(request.images, "exclude");
  assert.deepEqual(await resume("exclude"), request);
  assert.deepEqual(request.messages, [{ id: "photo", role: "user", parts: [{ type: "text", text: "📎" }] }]);
  assert.deepEqual(request.continueAnswer, { id: "reply", text: "第一段" });
  assert.deepEqual(resolveAnswerContinuation(request.continueAnswer, request.messages[0])?.message.parts, [{ type: "text", text: "第一段" }]);
  assert.throws(() => resolveAnswerContinuation({ id: "reply", text: "<think>隐藏</think>" }, request.messages[0]));
  assert.deepEqual((await resume("include")).messages, [messages[0]]);
  // Older uploads may only have a usable file extension. Dropping the image
  // must not turn the previous question into the target of the continuation.
  messages.unshift({ id: "older", role: "user", parts: [{ type: "text", text: "旧问题" }] });
  messages[1].parts = [{ type: "file", mediaType: "application/octet-stream", filename: "old.png", url: "data:application/octet-stream;base64,AQID" }];
  assert.deepEqual((await resume()).messages, [messages[0], ...request.messages]);
  assert.equal((await resume("include")).messages.at(-1)?.parts[0].type, "file");
});
test("only a rejected new question is resubmitted on retry, never an admitted answer", async t => {
  const triggers: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    triggers.push(JSON.parse(String(init.body)).trigger);
    if (triggers.length !== 2) {
      return Response.json({ error: { code: "AIC-BILLING-4101", message: "积分不足" } }, { status: 402 });
    }
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const transport = createAgentChatTransport();
  const send = (trigger: "submit-message" | "regenerate-message") => transport.sendMessages({
    chatId: "chat", trigger, messages: [question], messageId: question.id, abortSignal: undefined,
  });
  await assert.rejects(send("submit-message"), { message: AGENT_INSUFFICIENT_POINTS });
  await (await send("regenerate-message")).getReader().read();
  await assert.rejects(send("regenerate-message"), { message: AGENT_INSUFFICIENT_POINTS });
  await assert.rejects(send("regenerate-message"), { message: AGENT_INSUFFICIENT_POINTS });
  assert.deepEqual(triggers, ["submit-message", "submit-message", "regenerate-message", "regenerate-message"]);
});
test("413 envelopes display the public message and request reference instead of JSON", async t => {
  const requestId = "11111111-2222-4333-8444-555555555555";
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: false, error: { code: "AIC-REQ-1002", message: "提交的数据过大，请精简后重试。", requestId, retryable: false } }, { status: 413 }));
  await assert.rejects(agentChatFetch("/api/agent/chat"), error => {
    assert.equal((error as Error).message, `提交的数据过大，请精简后重试。 (${requestId})`);
    assert.doesNotMatch((error as Error).message, /"success"|retryable/); return true;
  });
});
test("unstructured proxy failures do not expose response bodies", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response("<html>private backend token</html>", { status: 502 }));
  await assert.rejects(agentChatFetch("/api/agent/chat"), { message: AGENT_UNAVAILABLE_ERROR });
});
