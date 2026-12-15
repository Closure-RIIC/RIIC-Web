import assert from "node:assert/strict";
import test from "node:test";
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from "ai";
import { AGENT_TASK_SUSPENDED_PART } from "@riic/contracts/agent";
import { agentChatFetch, agentRequestMessages, prepareAgentRequest, resumeAgentTaskStream } from "./agent-chat-transport.ts";
import { AGENT_UNAVAILABLE_ERROR } from "./agent-chat-errors.ts";

const PLAN_ID = "11111111-1111-4111-8111-111111111111";

test("agentRequestMessages strips pre-tool narration, inline think tags, and optional images", async () => {
  const messages: UIMessage[] = [
    {
      id: "u1",
      role: "user",
      parts: [
        { type: "text", text: "帮我看看截图" },
        { type: "file", mediaType: "image/png", url: "data:image/png;base64,AAAA", filename: "shot.png" },
        { type: "file", mediaType: "text/plain", url: "data:text/plain;base64,aGk=", filename: "note.txt" },
      ],
    },
    {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "text", text: "让我先查一下" },
        { type: "tool-solve_schedule", toolCallId: "c1", state: "output-available", input: {}, output: { solved: true, artifactId: PLAN_ID } } as never,
        { type: "text", text: "<think>hidden</think>最终结论：243 方案最优。" },
      ],
    },
  ];
  const withImages = agentRequestMessages(messages, false);
  assert.equal(withImages.length, 2);
  assert.equal(withImages[0].parts.length, 3);
  assert.deepEqual(withImages[1].parts, [{ type: "text", text: "最终结论：243 方案最优。" }]);

  const textOnly = agentRequestMessages(messages, true);
  assert.equal(textOnly[0].parts.length, 2);
  assert.ok(textOnly[0].parts.every(part => part.type !== "file" || part.mediaType === "text/plain"));

  const prepared = await prepareAgentRequest({
    id: "conv-1",
    messages,
    body: { images: "exclude" },
    trigger: "submit-message",
    messageId: undefined,
    requestMetadata: undefined,
    headers: undefined,
    credentials: undefined,
    api: "/api/agent/chat",
  });
  const body = prepared.body as { planArtifactIds: string[]; messages: UIMessage[] };
  assert.deepEqual(body.planArtifactIds, [PLAN_ID]);
  assert.equal(body.messages[0].parts.length, 2);
});

test("agentChatFetch formats structured PublicApiError envelopes and masks raw proxy failures", async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { code: "AIC-PLAN-3005", message: "确认已过期", requestId: "22222222-2222-4222-8222-222222222222" },
    }), { status: 409, headers: { "content-type": "application/json" } });
    await assert.rejects(() => agentChatFetch("/api/agent/chat"), /确认已过期 \(22222222-2222-4222-8222-222222222222\)/);

    globalThis.fetch = async () => new Response("<html>502 Bad Gateway</html>", { status: 502 });
    await assert.rejects(() => agentChatFetch("/api/agent/chat"), new RegExp(AGENT_UNAVAILABLE_ERROR));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("resumeAgentTaskStream decodes AI SDK 7 UIMessage stream from resume endpoint", async () => {
  const origFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedBody = "";
  try {
    globalThis.fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? "");
      const stream = createUIMessageStream({
        execute: ({ writer }) => {
          writer.write({ type: "start", messageMetadata: { replyModel: { id: "deepseek", label: "DeepSeek Flash" }, taskRunId: "run-42" } });
          writer.write({ type: "text-start", id: "t1" });
          writer.write({ type: "text-delta", id: "t1", delta: "已按 243 布局完成求解。" });
          writer.write({ type: "text-end", id: "t1" });
          writer.write({ type: "finish", finishReason: "stop" });
        },
      });
      return createUIMessageStreamResponse({ stream });
    };

    const snapshots: UIMessage[] = [];
    for await (const msg of resumeAgentTaskStream({
      runId: "run-42",
      request: { idempotencyKey: "resume-key-0001", decision: "confirm" },
    })) {
      snapshots.push(msg);
    }
    assert.equal(capturedUrl, "/api/agent/runs/run-42/resume");
    assert.deepEqual(JSON.parse(capturedBody), { idempotencyKey: "resume-key-0001", decision: "confirm" });
    assert.ok(snapshots.length > 0);
    const final = snapshots.at(-1)!;
    assert.deepEqual(final.parts.filter(p => p.type === "text").map(p => p.text), ["已按 243 布局完成求解。"]);
    assert.deepEqual((final.metadata as { replyModel?: unknown })?.replyModel, { id: "deepseek", label: "DeepSeek Flash" });
    assert.equal(AGENT_TASK_SUSPENDED_PART, "data-task-suspended");
  } finally {
    globalThis.fetch = origFetch;
  }
});
