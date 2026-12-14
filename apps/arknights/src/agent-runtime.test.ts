import assert from "node:assert/strict";
import test from "node:test";
import { Chat } from "@ai-sdk/react";
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from "ai";
import { AGENT_TASK_SUSPENDED_PART, type AgentSuspendedPayload } from "@riic/contracts/agent";
import { AgentRuntime, type AgentConfirmSubmit } from "./agent-runtime.ts";
import { isTaskSuspendedPart } from "./agent-response-layout.ts";
import { confirmationFinalStatus } from "./agent-run-recovery.ts";
import { restoreAgentMessages } from "./agent-history.ts";

const runId = "run-fixture";
const actionId = "call-1";
const payload: AgentSuspendedPayload = {
  taskRunId: runId, toolCallId: actionId, toolName: "solve_schedule", workflowKind: "schedule_confirm",
  reason: "confirm_solve_defaults", summary: "test", proposedConfig: { layout: "243" }, editableFields: ["layout"],
  expiresAt: "2100-01-01T00:00:00.000Z",
};
const submission: AgentConfirmSubmit = { runId, toolCallId: actionId, decision: "confirm", idempotencyKey: "resume-test-key" };

function createConversation(runtime: AgentRuntime, card = payload, owner = "owner-a") {
  const messages: UIMessage[] = [
    { id: "question", role: "user", parts: [{ type: "text", text: "test" }] },
    { id: "assistant-local-id", role: "assistant", metadata: { taskRunId: runId, answerStatus: "suspended" }, parts: [
      { type: "text", text: "original reply" }, { type: AGENT_TASK_SUSPENDED_PART, id: card.toolCallId, data: card },
    ] },
  ];
  let saved = messages;
  const conversation = runtime.getConversation(owner, "conversation", messages, (_, entries) => { saved = structuredClone(entries); },
    () => new Chat({ id: "conversation", messages }));
  return { conversation, messages, saved: () => saved };
}

function response(status: string, extra: Record<string, unknown> = {}) {
  return Response.json({ status, actionId, decisions: [], outputs: [], ...extra });
}

function awaitRequestSignal() {
  let resolve!: (signal: AbortSignal) => void;
  const promise = new Promise<AbortSignal>(capture => { resolve = capture; });
  return { promise, resolve };
}

test("a disconnect before the first approval card recovers from the run ID alone", async t => {
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, "/api/agent/runs/" + runId);
    assert.equal(init?.method ?? "GET", "GET");
    checks++;
    return response("suspended", { suspended: payload });
  });
  const runtime = new AgentRuntime(undefined, [0]);
  const { conversation } = createConversation(runtime);
  const partial: UIMessage = { id: runId, role: "assistant", metadata: { taskRunId: runId }, parts: [] };
  conversation.chat.messages = restoreAgentMessages([partial]);
  await runtime.recover(conversation);
  assert.deepEqual(conversation.chat.messages[0].parts.find(isTaskSuspendedPart)?.data, payload);
  await runtime.send(conversation, async () => { conversation.chat.messages = [partial]; });
  assert.deepEqual(conversation.chat.messages[0].parts.find(isTaskSuspendedPart)?.data, payload);
  assert.equal(checks, 2);
});

test("a background stream preserves the original message and a disconnect recovers without replaying POST", async t => {
  const requests: string[] = [];
  const decisions = [{ actionId, decision: "confirm" }];
  const outputs = [{ toolCallId: actionId, output: { artifactId: "test-artifact" } }];
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (init?.method === "POST") return createUIMessageStreamResponse({ stream: createUIMessageStream({ execute: ({ writer }) => {
      writer.write({ type: "start", messageId: runId, messageMetadata: { taskRunId: runId } });
      writer.write({ type: "text-start", id: "continued" });
      writer.write({ type: "text-delta", id: "continued", delta: "continued reply" });
      writer.write({ type: "text-end", id: "continued" });
    } }) });
    return ++checks === 1 ? response("running") : response("completed", { decisions, outputs });
  });
  const runtime = new AgentRuntime(undefined, [0, 0]);
  const { conversation, messages, saved } = createConversation(runtime);
  const pending = runtime.resume(conversation, submission);
  assert.deepEqual(runtime.runningConversationIds("owner-a"), ["conversation"]);
  runtime.getConversation("owner-a", "different", [], () => {}, () => new Chat({ id: "different" }));
  assert.equal(runtime.getConversation("owner-a", "conversation", messages, conversation.save, () => assert.fail("recreated live chat")), conversation);
  await pending;
  assert.deepEqual(requests, [`POST /api/agent/runs/${runId}/resume`, `GET /api/agent/runs/${runId}`, `GET /api/agent/runs/${runId}`]);
  assert.deepEqual(runtime.runningConversationIds("owner-a"), []);
  const [reply] = restoreAgentMessages(saved()).slice(1);
  assert.equal(reply.id, "assistant-local-id");
  assert.deepEqual(reply.parts.filter(part => part.type === "text").map(part => part.text), ["original reply", "continued reply"]);
  const restoredCard = reply.parts.find(isTaskSuspendedPart)!.data;
  assert.equal(restoredCard.resolvedDecision, "confirm");
  assert.equal(confirmationFinalStatus(restoredCard), "completed");
  assert.deepEqual(reply.parts.find(part => "output" in part && part.type === "tool-solve_schedule"), {
    type: "tool-solve_schedule", toolCallId: actionId, state: "output-available", input: { layout: "243" }, output: outputs[0].output,
  });
  const reloaded = new AgentRuntime();
  const persisted = restoreAgentMessages(saved());
  await reloaded.recover(reloaded.getConversation("owner-a", "conversation", persisted, () => {}, () => new Chat({ messages: persisted })));
  assert.equal(requests.length, 3);
});

test("insufficient points and an unavailable status preserve the card until a read-only check permits manual retry", async t => {
  let posts = 0;
  let statusUnavailable = true;
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts++;
      return Response.json({ error: { code: "AIC-PLAN-3005", message: "insufficient points" } }, { status: 402 });
    }
    if (statusUnavailable) throw new Error("network disconnected");
    return response("suspended", { suspended: payload });
  });
  const runtime = new AgentRuntime();
  const { conversation } = createConversation(runtime);
  await runtime.resume(conversation, submission);
  assert.equal(conversation.unverifiedRuns.has(runId), true);
  await runtime.resume(conversation, submission);
  assert.equal(posts, 1);
  statusUnavailable = false;
  await runtime.recover(conversation, runId);
  assert.equal(conversation.unverifiedRuns.has(runId), false);
  await runtime.resume(conversation, submission);
  assert.equal(posts, 2);
  assert.equal(conversation.confirmationErrors.get(runId), "insufficient points");
  assert.equal(conversation.chat.messages[1].parts.find(isTaskSuspendedPart)?.data.resolvedDecision, undefined);
});

test("reload restores a modified decision and a later action, and closes expired or missing runs", async t => {
  const next = { ...payload, toolCallId: "call-2" };
  const decisions = [{ actionId, decision: "modify", patch: { layout: "153" } }];
  let current = response("suspended", { actionId: next.toolCallId, decisions, suspended: next });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => current);
  const runtime = new AgentRuntime();
  const { conversation, saved } = createConversation(runtime, { ...payload, resolvedDecision: "cancel" });
  await runtime.recover(conversation);
  const first = saved()[1].parts.filter(isTaskSuspendedPart);
  assert.equal(first[0].data.resolvedDecision, "modify");
  assert.equal(first[0].data.proposedConfig.layout, "153");
  assert.deepEqual(first[1].data, next);
  current = response("expired", { actionId: next.toolCallId, decisions });
  await runtime.recover(conversation);
  assert.equal(confirmationFinalStatus(saved()[1].parts.filter(isTaskSuspendedPart)[1].data), "expired");
  await runtime.recover(conversation);
  assert.equal(fetchMock.mock.callCount(), 2);

  current = new Response(null, { status: 404 });
  const missingRuntime = new AgentRuntime();
  const missing = createConversation(missingRuntime);
  await missingRuntime.recover(missing.conversation);
  await missingRuntime.resume(missing.conversation, submission);
  assert.equal(confirmationFinalStatus(missing.saved()[1].parts.find(isTaskSuspendedPart)!.data), "unavailable");
  assert.equal(fetchMock.mock.callCount(), 3);
});

test("stop reconciles the same run, while switching accounts aborts without cross-account reads or late writes", async t => {
  let entered = awaitRequestSignal();
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method !== "POST") { reads++; return response("cancelled"); }
    const signal = init.signal!;
    entered.resolve(signal);
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const runtime = new AgentRuntime();
  const first = createConversation(runtime);
  const pending = runtime.resume(first.conversation, submission);
  const firstSignal = await entered.promise;
  runtime.stop(first.conversation);
  await pending;
  assert.equal(firstSignal.aborted, true);
  assert.equal(confirmationFinalStatus(first.saved()[1].parts.find(isTaskSuspendedPart)!.data), "cancelled");
  assert.equal(reads, 1);

  entered = awaitRequestSignal();
  const second = createConversation(runtime, payload, "owner-b");
  const background = runtime.resume(second.conversation, submission);
  const secondSignal = await entered.promise;
  runtime.activateOwner("owner-c");
  await background;
  assert.equal(secondSignal.aborted, true);
  assert.equal(second.saved(), second.messages);
  assert.equal(reads, 1);
});

test("a stored result is silent and the same new artifact is broadcast once across background conversations", async t => {
  const events: unknown[] = [];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: class {
    postMessage(value: unknown) { events.push(value); }
    close() {}
  } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  });
  const makeMessages = (artifactId: string): UIMessage[] => [{ id: artifactId, role: "assistant", parts: [{
    type: "tool-solve_schedule", toolCallId: "call-id", input: {}, state: "output-available", output: {
      artifactId, workbenchSession: { presetLabel: "243", layout: { rooms: [] }, operbox: [], result: { schedule: { shifts: [] } } },
    },
  }] }];
  const runtime = new AgentRuntime();
  const original = makeMessages("stored-artifact");
  const first = runtime.getConversation("owner", "first", original, () => {}, () => new Chat({ id: "first", messages: original }));
  const second = runtime.getConversation("owner", "second", [], () => {}, () => new Chat({ id: "second" }));
  await runtime.run(first, async () => { first.chat.messages = [...first.chat.messages, ...makeMessages("new-artifact")]; });
  await runtime.run(second, async () => { second.chat.messages = makeMessages("new-artifact"); });
  assert.equal(events.length, 1);
});
