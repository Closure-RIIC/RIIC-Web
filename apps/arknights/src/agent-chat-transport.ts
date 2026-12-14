import { DefaultChatTransport, readUIMessageStream, type PrepareSendMessagesRequest, type UIMessage } from "ai";
import type { AgentResumeDecision, AgentResumeRequest, AgentSuspendedPayload } from "@riic/contracts/agent";
import { agentPlanReferences } from "./agent-plan-reference.ts";
import { createInlineThinkingFilter, INTERNAL_ANSWER_MARKERS } from "./agent-answer.ts";
import { AGENT_UNAVAILABLE_ERROR } from "./agent-chat-errors.ts";

/** Mirror the server's history allowlist before serialization; never mutate the local chat. */
export function agentRequestMessages(messages: readonly UIMessage[], excludeImages = false): UIMessage[] {
  return messages.flatMap(message => {
    const lastTool = message.role === "assistant" ? message.parts.reduce((last, part, index) =>
      part.type.startsWith("tool-") || part.type === "dynamic-tool" ? index : last, -1) : -1;
    const parts: UIMessage["parts"] = [];
    let stripThinking = createInlineThinkingFilter();
    for (const [index, part] of message.parts.entries()) {
      if (part.type === "step-start" || part.type.startsWith("tool-") || part.type === "dynamic-tool") stripThinking = createInlineThinkingFilter();
      if (part.type === "text") {
        if (message.role === "assistant" && index <= lastTool) continue;
        const text = message.role === "assistant" ? stripThinking(part.text) : part.text;
        if (message.role === "assistant" && (!text.trim() || INTERNAL_ANSWER_MARKERS.test(text))) continue;
        parts.push({ type: "text", text });
      } else if (message.role === "user" && part.type === "file") {
        if (excludeImages && part.mediaType.startsWith("image/")) continue;
        parts.push({ type: "file", mediaType: part.mediaType, url: part.url, ...(part.filename ? { filename: part.filename } : {}) });
      }
    }
    return parts.length ? [{ id: message.id, role: message.role, parts }] : [];
  });
}

export const prepareAgentRequest: PrepareSendMessagesRequest<UIMessage> = ({ id, messages, body, trigger, messageId }) => ({
  body: { ...body, id, trigger, messageId, messages: agentRequestMessages(messages, body?.images === "exclude"), planArtifactIds: agentPlanReferences(messages) },
});

/** Public API envelopes are structured errors, not text to print verbatim in chat. */
export class AgentChatHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export async function agentChatFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.ok) return response;
  let message = AGENT_UNAVAILABLE_ERROR;
  try {
    const envelope: unknown = await response.json();
    if (envelope && typeof envelope === "object" && "error" in envelope && envelope.error && typeof envelope.error === "object") {
      const error = envelope.error as Record<string, unknown>;
      if (typeof error.code === "string" && /^AIC-[A-Z]+-\d{4}$/.test(error.code) && typeof error.message === "string" && error.message.length <= 1000) {
        message = error.message;
        const id = error.requestId;
        if (typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) message += ` (${id})`;
      }
    }
  } catch { /* HTML proxy failures and malformed bodies retain the safe generic message. */ }
  throw new AgentChatHttpError(message, response.status);
}

export function createAgentChatTransport() {
  return new DefaultChatTransport({ api: "/api/agent/chat", prepareSendMessagesRequest: prepareAgentRequest, fetch: agentChatFetch });
}

export interface AgentRunStatusSnapshot {
  status: "suspended" | "running" | "completed" | "cancelled" | "failed" | "expired";
  actionId: string;
  decisions: { actionId: string; decision: AgentResumeDecision; patch?: Record<string, unknown> }[];
  outputs: { toolCallId: string; output: Record<string, unknown> }[];
  suspended?: AgentSuspendedPayload;
}

export async function readAgentRunStatus(runId: string, signal: AbortSignal): Promise<AgentRunStatusSnapshot> {
  const response = await agentChatFetch(`/api/agent/runs/${encodeURIComponent(runId)}`, { signal, cache: "no-store" });
  const body = await response.json();
  const snapshot = body?.success === true ? body.data : body;
  if (!snapshot || !["suspended", "running", "completed", "cancelled", "failed", "expired"].includes(snapshot.status)
    || typeof snapshot.actionId !== "string" || !Array.isArray(snapshot.decisions) || !Array.isArray(snapshot.outputs)
    || (snapshot.status === "suspended" && (snapshot.suspended?.toolCallId !== snapshot.actionId || snapshot.suspended?.taskRunId !== runId))) {
    throw new Error(AGENT_UNAVAILABLE_ERROR);
  }
  return snapshot;
}

/**
 * Resume a suspended LangGraph run via `POST /api/agent/runs/:runId/resume`, decoding the
 * native AI SDK 7 UI message stream without any hand-rolled SSE parser.
 */
export async function* resumeAgentTaskStream(input: {
  runId: string;
  request: AgentResumeRequest;
  message?: UIMessage;
  signal?: AbortSignal;
}): AsyncIterable<UIMessage> {
  const transport = new DefaultChatTransport({
    api: `/api/agent/runs/${encodeURIComponent(input.runId)}/resume`,
    fetch: agentChatFetch,
    prepareSendMessagesRequest: () => ({ body: input.request }),
  });
  const chunkStream = await transport.sendMessages({
    trigger: "submit-message",
    chatId: input.runId,
    messageId: undefined,
    messages: [],
    abortSignal: input.signal,
  });
  // The server uses the run ID for resumed messages. Seed under the same ID to preserve prior parts.
  const seed = input.message && { ...input.message, id: input.runId };
  for await (const message of readUIMessageStream({ message: seed, stream: chunkStream, terminateOnError: true })) {
    yield message;
  }
}
