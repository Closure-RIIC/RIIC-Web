import type { UIMessage } from "ai";

const safeCardTypes = new Set([
  "tool-resolve_operator", "tool-calculate_mastery", "tool-calculate_training", "tool-calculate_recruitment",
  "tool-diagnose_account", "tool-diagnose_account_health", "tool-analyze_stock_and_training",
  "tool-get_gacha_summary", "tool-query_gacha_records",
  "tool-analyze_daily_production", "tool-preview_solve_defaults", "tool-read_schedule",
  "tool-query_skills", "tool-load_agent_skill", "tool-kb_route", "tool-kb_read",
]);

export function taskReference(part: UIMessage["parts"][number]) {
  if (part.type !== "tool-solve_schedule" && part.type !== "tool-request_plan_choice") return;
  const output = "output" in part && part.output;
  if (!output || typeof output !== "object" || !("taskId" in output)) return;
  if (typeof output.taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(output.taskId)) return;
  return output.taskId;
}

// A preview can be handed back to its issuing server. No editable parameters
// or account data from the browser become part of model history.
export function previewReference(part: UIMessage["parts"][number]) {
  if (part.type !== "tool-preview_solve_defaults" || part.state !== "output-available") return;
  const value = part.output;
  if (!value || typeof value !== "object" || "error" in value || !("previewRef" in value)) return;
  const ref = value.previewRef;
  if (typeof ref === "string" && /^sp1\.[A-Za-z0-9_-]{80,2048}$/.test(ref)) return ref;
}

export function hasIncompleteAgentAnswer(message: UIMessage): boolean {
  return message.role === "assistant" && (message.metadata as { answerStatus?: unknown } | null)?.answerStatus === "incomplete";
}

// Preserve only the fixed completion status. Other SDK metadata can contain
// local personas, pending choices and private provider details.
export function answerStatusFields(message: UIMessage) {
  return hasIncompleteAgentAnswer(message) ? { metadata: { answerStatus: "incomplete" as const } } : {};
}

/** Project identically on both sides. A task ID is a placeholder only. The
 * authenticated server re-resolves the actual card against the current scope. */
export function cloudMessages(messages: UIMessage[]): UIMessage[] {
  return messages.flatMap(message => {
    const { id, role, parts } = message;
    if (role !== "user" && role !== "assistant") return [];
    const content = parts.flatMap<UIMessage["parts"][number]>(p => {
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) return [{ type: "text", text: p.text }];
      const taskId = role === "assistant" && taskReference(p);
      if (taskId) return [{ type: p.type === "tool-request_plan_choice" ? "tool-request_plan_choice" : "tool-solve_schedule", toolCallId: taskId, input: {}, state: "output-available", output: { taskId } }];
      if (role !== "assistant" || !safeCardTypes.has(p.type) || !("toolCallId" in p)
        || typeof p.toolCallId !== "string" || !/^[-_a-zA-Z0-9]{1,160}$/.test(p.toolCallId)) return [];
      const base = { type: p.type as `tool-${string}`, toolCallId: p.toolCallId, input: {} };
      if (p.state === "output-available" && !(p.output && typeof p.output === "object" && "error" in p.output)) {
        const previewRef = previewReference(p);
        return [{ ...base, state: "output-available", output: previewRef ? { previewRef } : {} }];
      }
      if (p.state === "output-error" || p.state === "output-available") {
        return [{ ...base, state: "output-error", errorText: "" }];
      }
      return [];
    });
    const status = answerStatusFields(message);
    if (!content.length && !status.metadata) return [];
    return [{ id, role, parts: content, ...status }];
  });
}
