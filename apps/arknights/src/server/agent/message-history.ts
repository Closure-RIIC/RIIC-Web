import { answerStatusFields, continuationFor } from "@riic/agent-core/memory/cloud-messages";
import { compactHistory } from "@riic/agent-core/runtime/steps";
import type { UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { createInlineThinkingFilter, INTERNAL_ANSWER_MARKERS, isThinkingBoundaryPart } from "../../agent-answer.ts";
import { hasAgentImageBudget, type AgentModelSelection } from "./model-policy.ts";
import { AgentAttachmentError, MAX_TOTAL_ATTACHMENT_TEXT_CHARS, processInboundAttachment } from "./attachments.ts";
import { AGENT_TEXT_ATTACHMENT_COUNT, AGENT_TEXT_PAYLOAD_BYTES, agentTextPayloadBytes } from "../../agent-image-limits.ts";

export class AgentHistoryError extends Error {}

// Cloud replies are authoritative. A local-only chat can supply visible text,
// never a tool result, plan, task reference or provider metadata.
export function resolveAnswerContinuation(value: unknown, question: UIMessage, history?: UIMessage[]) {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || !("id" in value) || !("text" in value)
      || typeof value.id !== "string" || !value.id || value.id.length > 200 || value.id === question?.id
      || typeof value.text !== "string" || value.text.length > 512_000 || question?.role !== "user") {
    throw new AgentHistoryError("续写内容无效，请刷新后重试。");
  }
  const messages = history ?? [question, {
    id: value.id, role: "assistant", parts: [{ type: "text", text: value.text }],
    metadata: { answerStatus: "incomplete", canContinue: true },
  } satisfies UIMessage];
  const current = continuationFor(messages);
  if (messages.at(-2)?.id !== question.id || !current || current.id !== value.id || current.text !== value.text) {
    throw new PublicApiError("AIC-DATA-8005", { message: "对话已更新，请刷新后继续。" });
  }
  return { message: messages.at(-1)!, text: current.text };
}

// Cloud text and order are authoritative. Files exist only on the sending
// device, including files retained from before the rolling history window.
function withCloudHistory(messages: UIMessage[], history: UIMessage[]) {
  const question = messages.at(-1)!;
  const files = new Map<string, UIMessage["parts"]>();
  for (const message of messages.slice(0, -1)) {
    if (message.role !== "user" || message.id === question.id) continue;
    const parts = message.parts.filter(part => part.type === "file");
    if (parts.length) files.set(message.id, parts);
  }
  const recent: UIMessage[] = [];
  for (const message of history) {
    // Regenerate from the original question without replaying its old answer.
    if (message.role === "user" && message.id === question.id) break;
    const attachments = message.role === "user" && files.get(message.id);
    if (!attachments) { recent.push(message); continue; }
    files.delete(message.id);
    const [first] = message.parts;
    const placeholder = message.parts.length === 1 && first.type === "text" && first.text === "📎";
    recent.push({ ...message, parts: placeholder ? attachments : [...message.parts, ...attachments] });
  }
  return [...Array.from(files, ([id, parts]): UIMessage => ({ id, role: "user", parts })), ...recent, question];
}

/** Prepare untrusted browser history for the model, never execute historical tools. */
export async function prepareAgentHistory(messages: UIMessage[], check: (text: string, stage: string) => Promise<void>, options?: { selection?: AgentModelSelection; images?: unknown; history?: UIMessage[] }) {
  if (options?.images !== undefined && options.images !== "include" && options.images !== "exclude") throw new AgentHistoryError("图片上下文选项无效。");
  if (!Array.isArray(messages) || !messages.length || messages.length > 200) throw new AgentHistoryError("对话过长，请新建对话或缩小附件。");
  let imageCount = 0;
  for (const message of messages) {
    if (!message || !["user", "assistant"].includes(message.role) || !Array.isArray(message.parts)) throw new AgentHistoryError("对话格式无效。");
    for (const part of message.parts) {
      if (!part || typeof part.type !== "string") throw new AgentHistoryError("对话格式无效。");
      if (part.type === "file" && typeof part.mediaType !== "string") throw new AgentHistoryError("附件格式无效。");
      if (message.role === "user" && part.type === "file" && part.mediaType.startsWith("image/") && options?.images !== "exclude") imageCount++;
    }
  }
  const selection = options?.selection;
  if (imageCount && (!selection?.vision || !hasAgentImageBudget(selection))) throw new AgentHistoryError("当前模型不支持图片，请选择已配置的识图模型，或仅携带文字继续。");
  // Count the whole conversation before any image decoding or filtering work.
  if (imageCount > (selection?.maxImages ?? 0)) throw new AgentHistoryError("本轮图片超过模型限制，请减少图片或新建对话。");
  if (agentTextPayloadBytes(messages) > AGENT_TEXT_PAYLOAD_BYTES) throw new AgentHistoryError("对话过长，请新建对话或缩小文本附件。");
  if (options?.history) {
    messages = withCloudHistory(messages, options.history);
    if (agentTextPayloadBytes(messages) > AGENT_TEXT_PAYLOAD_BYTES) throw new AgentHistoryError("对话过长，请新建对话或缩小文本附件。");
  }
  const prepared: UIMessage[] = [];
  let textAttachments = 0;
  let totalAttachmentTextChars = 0;
  for (const message of messages) {
    if (!message || !["user", "assistant"].includes(message.role) || !Array.isArray(message.parts)) throw new AgentHistoryError("对话格式无效。");
    const parts: UIMessage["parts"] = [];
    let stripThinking = createInlineThinkingFilter();
    // Preserve only the final answer after the last historical tool, not narration.
    const lastTool = message.role === "assistant" ? message.parts.reduce((last, part, index) => part && typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool") ? index : last, -1) : -1;
    for (const [index, part] of message.parts.entries()) {
      if (!part || typeof part.type !== "string") throw new AgentHistoryError("对话格式无效。");
      if (isThinkingBoundaryPart(part)) {
        stripThinking = createInlineThinkingFilter();
      }
      if (part.type === "text") {
        if (typeof part.text !== "string") throw new AgentHistoryError("对话格式无效。");
        if (message.role === "assistant" && index <= lastTool) continue;
        const text = message.role === "assistant" ? stripThinking(part.text) : part.text;
        if (message.role === "assistant" && (!text.trim() || INTERNAL_ANSWER_MARKERS.test(text))) continue;
        await check(text, "input");
        parts.push({ type: "text", text });
      } else if (part.type === "file" && message.role === "user") {
        const image = part.mediaType.startsWith("image/");
        if (image && options?.images === "exclude") continue;
        if (image && (!selection?.vision || !hasAgentImageBudget(selection))) {
          throw new AgentHistoryError("当前模型不支持图片，请选择已配置的识图模型，或仅携带文字继续。");
        }
        if (!image && ++textAttachments > AGENT_TEXT_ATTACHMENT_COUNT) {
          throw new AgentHistoryError("文本附件过多，请减少附件后重试。");
        }
        let attachment;
        try {
          attachment = await processInboundAttachment(part, selection);
        } catch (error) {
          if (error instanceof AgentAttachmentError) throw new AgentHistoryError(error.message);
          throw error;
        }
        if (attachment.kind === "text") {
          totalAttachmentTextChars += attachment.text.length;
          if (totalAttachmentTextChars > MAX_TOTAL_ATTACHMENT_TEXT_CHARS) {
            throw new AgentHistoryError("文档附件总字数超过限制，请精简后重试。");
          }
          await check(attachment.text, "attachment");
          parts.push({ type: "text", text: attachment.text });
        } else {
          parts.push({ type: "file", mediaType: attachment.mediaType, url: attachment.url });
        }
      }
      // Ignore browser tool results, reasoning and executable states.
    }
    if (parts.length) prepared.push({ id: message.id, role: message.role, parts, ...answerStatusFields(message) });
    else if (message === messages.at(-1)) throw new AgentHistoryError("请发送新的问题后重试。");
  }
  if (!prepared.length || prepared.at(-1)?.role !== "user") throw new AgentHistoryError("请发送新的问题后重试。");
  return compactHistory(prepared);
}
