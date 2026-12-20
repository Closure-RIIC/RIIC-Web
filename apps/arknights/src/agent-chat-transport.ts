import { continuationFor, hasIncompleteAgentAnswer, previewReference, taskReference } from "@riic/agent-core/memory/cloud-messages";
import { compactHistory } from "@riic/agent-core/memory/history";
import { DefaultChatTransport, type PrepareSendMessagesRequest, type UIMessage } from "ai";
import { agentPlanReferences } from "./agent-plan-reference.ts";
import { createInlineThinkingFilter, INTERNAL_ANSWER_MARKERS, isThinkingBoundaryPart } from "./agent-answer.ts";
import { isAllowedAttachmentMediaType, isImagePart, resolveAttachmentMediaType } from "./agent-attachments.ts";
import { AGENT_INSUFFICIENT_POINTS, AGENT_UNAVAILABLE_ERROR } from "./agent-chat-errors.ts";

/** Mirror the server's history allowlist before serialization; never mutate the local chat. */
export function agentRequestMessages(messages: readonly UIMessage[], excludeImages = false): UIMessage[] {
  return compactHistory(messages.flatMap(message => {
    const lastTool = message.role === "assistant" ? message.parts.reduce((last, part, index) =>
      part.type.startsWith("tool-") || part.type === "dynamic-tool" ? index : last, -1) : -1;
    const parts: UIMessage["parts"] = [];
    let stripThinking = createInlineThinkingFilter();
    for (const [index, part] of message.parts.entries()) {
      if (isThinkingBoundaryPart(part)) stripThinking = createInlineThinkingFilter();
      if (part.type === "text") {
        if (message.role === "assistant" && index <= lastTool) continue;
        const text = message.role === "assistant" ? stripThinking(part.text) : part.text;
        if (message.role === "assistant" && (!text.trim() || INTERNAL_ANSWER_MARKERS.test(text))) continue;
        parts.push({ type: "text", text });
      } else if (message.role === "user" && part.type === "file") {
        // Older chats stored the browser's MIME verbatim. Keep the actual MIME of re-encoded images.
        let { mediaType, url } = part;
        const resolved = resolveAttachmentMediaType(part.filename, mediaType);
        if (!resolved && message !== messages.at(-1)) continue;
        if (resolved && !isAllowedAttachmentMediaType(mediaType)) {
          mediaType = resolved;
          const payload = url.indexOf(";base64,");
          if (url.startsWith("data:") && payload >= 5) url = `data:${mediaType}${url.slice(payload)}`;
        }
        if (excludeImages && mediaType.startsWith("image/")) continue;
        parts.push({ type: "file", mediaType, url, ...(part.filename ? { filename: part.filename } : {}) });
      }
    }
    return parts.length ? [{ id: message.id, role: message.role, parts }] : [];
  }));
}

// Only an opaque reference survives projection. Never send an editable
// proposal or replay historical tool calls as model messages.
function previousScheduleId(messages: readonly UIMessage[]) {
  const previous = messages.at(-2);
  if (previous?.role !== "assistant") return;
  for (const part of previous.parts) {
    if (part.type !== "tool-solve_schedule" || part.state !== "output-available") continue;
    const output = part.output as { confirmationRequired?: boolean; taskState?: string } | null;
    if (output?.confirmationRequired || output?.taskState === "cancelled") return taskReference(part);
  }
}

// Only hand off a preview that was followed by a complete, visible answer.
// The opaque reference never authorizes execution.
function previousPreview(messages: readonly UIMessage[], history: readonly UIMessage[]) {
  const previous = messages.at(-2);
  const visible = history.at(-2);
  if (previous?.role !== "assistant" || hasIncompleteAgentAnswer(previous)
      || visible?.role !== "assistant" || visible.id !== previous.id) return;
  for (let i = previous.parts.length - 1; i >= 0; i--) {
    const part = previous.parts[i];
    if (part.type === "tool-preview_solve_defaults") {
      if (part.state !== "output-available" || !part.output || typeof part.output !== "object" || "error" in part.output) return;
      // Legacy previews have no signed reference. Refresh those as well as
      // damaged previews before allowing the model to propose a schedule.
      return { ref: previewReference(part) ?? null };
    }
  }
}

export const prepareAgentRequest: PrepareSendMessagesRequest<UIMessage> = ({ id, messages, body, trigger, messageId }) => {
  if (body?.continueAnswer === true) {
    const answer = continuationFor(messages);
    const source = messages.slice(0, -1);
    const question = source.at(-1);
    if (!answer || answer.id !== messageId || !question) throw new Error(AGENT_UNAVAILABLE_ERROR);
    const images = body.images === "include" ? "include" : "exclude";
    // Keep the question ID even when every attachment was omitted. This is
    // the same placeholder the cloud stores for an image-only question.
    if (images === "exclude" && question.parts.some(isImagePart) && question.parts.every(part =>
      part.type === "text" ? !part.text.trim() : isImagePart(part))) {
      source[source.length - 1] = { id: question.id, role: "user", parts: [{ type: "text", text: "📎" }] };
    }
    const history = agentRequestMessages(source, images === "exclude");
    return { body: { ...body, id, trigger, messageId, images, messages: history, continueAnswer: answer } };
  }
  const history = agentRequestMessages(messages, body?.images === "exclude");
  const preview = previousPreview(messages, history);
  return { body: { ...body, id, trigger, messageId, messages: history,
    previousSchedulePreview: preview ? true : undefined, previewRef: preview?.ref,
    planArtifactIds: agentPlanReferences(messages), previousScheduleId: previousScheduleId(messages) } };
};

/** Public API envelopes are structured errors, not text to print verbatim in chat. */
export async function agentChatFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.ok) return response;
  let message = AGENT_UNAVAILABLE_ERROR;
  try {
    const envelope: unknown = await response.json();
    if (envelope && typeof envelope === "object" && "error" in envelope && envelope.error && typeof envelope.error === "object") {
      const error = envelope.error as Record<string, unknown>;
      if (response.status === 402 && error.code === "AIC-BILLING-4101") {
        message = AGENT_INSUFFICIENT_POINTS;
      } else if (typeof error.code === "string" && /^AIC-[A-Z]+-\d{4}$/.test(error.code) && typeof error.message === "string" && error.message.length <= 1000) {
        message = error.message;
        const id = error.requestId;
        if (typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) message += ` (${id})`;
      }
    }
  } catch { /* HTML proxy failures and malformed bodies retain the safe generic message. */ }
  throw new Error(message);
}

class AgentChatTransport extends DefaultChatTransport<UIMessage> {
  private refusedQuestionId?: string;

  override async sendMessages(options: Parameters<DefaultChatTransport<UIMessage>["sendMessages"]>[0]) {
    const last = options.messages.at(-1);
    // A 402 rolls back the new cloud question. Retrying it as an existing
    // answer would conflict with the last accepted turn in this conversation.
    const submit = options.trigger === "submit-message" || (last?.role === "user" && last.id === this.refusedQuestionId);
    this.refusedQuestionId = undefined;
    try {
      return await super.sendMessages(submit ? { ...options, trigger: "submit-message" } : options);
    } catch (error) {
      if (submit && last?.role === "user" && error instanceof Error && error.message === AGENT_INSUFFICIENT_POINTS) {
        this.refusedQuestionId = last.id;
      }
      throw error;
    }
  }
}

export function createAgentChatTransport(onAdmission?: (version: number) => void, localCheckpoint?: () => Promise<void>) {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await agentChatFetch(input, init);
    const header = response.headers.get("X-Agent-Thread-Version");
    if (header && /^\d+$/.test(header)) onAdmission?.(Number(header));
    else await localCheckpoint?.();
    return response;
  };
  return new AgentChatTransport({ api: "/api/agent/chat", prepareSendMessagesRequest: prepareAgentRequest, fetch });
}
