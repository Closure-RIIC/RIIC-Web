import type { UIMessage } from "ai";
import { createInlineThinkingFilter, INTERNAL_ANSWER_MARKERS, isThinkingBoundaryPart } from "../../agent-answer.ts";
import { MAX_AGENT_ATTACHMENTS } from "../../agent-attachments.ts";
import {
  AgentAttachmentError,
  MAX_TOTAL_ATTACHMENT_TEXT_CHARS,
  processInboundAttachment,
} from "./attachments.ts";

export class AgentHistoryError extends Error {}

/** Prepare untrusted browser history for the model, never execute historical tools. */
export async function prepareAgentHistory(messages: UIMessage[], check: (text: string, stage: string) => Promise<void>) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 200
    || Buffer.byteLength(JSON.stringify(messages)) > 16_000_000) {
    throw new AgentHistoryError("对话过长，请新建对话或缩小附件。");
  }
  const prepared: UIMessage[] = [];
  let attachments = 0;
  let totalAttachmentTextChars = 0;
  for (const message of messages) {
    if (!message || !["user", "assistant"].includes(message.role) || !Array.isArray(message.parts)) {
      throw new AgentHistoryError("对话格式无效。");
    }
    const parts: UIMessage["parts"] = [];
    let stripThinking = createInlineThinkingFilter();
    // Preserve only the final answer after the last historical tool, not narration.
    const lastTool = message.role === "assistant"
      ? message.parts.reduce((last, part, index) => (
        part && typeof part.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool") ? index : last
      ), -1)
      : -1;
    for (const [index, part] of message.parts.entries()) {
      if (!part || typeof part.type !== "string") throw new AgentHistoryError("对话格式无效。");
      if (isThinkingBoundaryPart(part)) stripThinking = createInlineThinkingFilter();
      if (part.type === "text") {
        if (typeof part.text !== "string") throw new AgentHistoryError("对话格式无效。");
        if (message.role === "assistant" && index <= lastTool) continue;
        const text = message.role === "assistant" ? stripThinking(part.text) : part.text;
        if (message.role === "assistant" && (!text.trim() || INTERNAL_ANSWER_MARKERS.test(text))) continue;
        await check(text, "input");
        parts.push({ type: "text", text });
      } else if (part.type === "file" && message.role === "user") {
        attachments++;
        if (attachments > MAX_AGENT_ATTACHMENTS) {
          throw new AgentHistoryError(`一次最多发送 ${MAX_AGENT_ATTACHMENTS} 个附件。`);
        }
        let processed;
        try {
          processed = await processInboundAttachment(part);
        } catch (error) {
          if (error instanceof AgentAttachmentError) throw new AgentHistoryError(error.message);
          throw error;
        }
        if (processed.kind === "text") {
          totalAttachmentTextChars += processed.text.length;
          if (totalAttachmentTextChars > MAX_TOTAL_ATTACHMENT_TEXT_CHARS) {
            throw new AgentHistoryError(`文档附件总字数超过 ${MAX_TOTAL_ATTACHMENT_TEXT_CHARS} 字符上限，请精简后重试。`);
          }
          await check(processed.text, "attachment");
          parts.push({ type: "text", text: processed.text });
        } else {
          parts.push({
            type: "file",
            url: processed.url,
            mediaType: processed.mediaType,
            ...(typeof part.filename === "string" && part.filename ? { filename: part.filename } : {}),
          });
        }
      }
      // Browser tool results, reasoning, metadata and executable states are discarded.
    }
    if (parts.length) prepared.push({ id: message.id, role: message.role, parts });
  }
  if (!prepared.length || prepared.at(-1)?.role !== "user") throw new AgentHistoryError("请发送新的问题后重试。");
  return prepared;
}
