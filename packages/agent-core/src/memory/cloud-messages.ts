import type { UIMessage } from "ai";

export function taskReference(part: UIMessage["parts"][number]) {
  if (part.type !== "tool-solve_schedule" && part.type !== "tool-request_plan_choice") return;
  const output = "output" in part && part.output;
  if (!output || typeof output !== "object" || !("taskId" in output)) return;
  if (typeof output.taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(output.taskId)) return;
  return output.taskId;
}

/** Project identically on both sides. A task ID is a placeholder only. The
 * authenticated server re-resolves the actual card against the current scope. */
export function cloudMessages(messages: UIMessage[]): UIMessage[] {
  return messages.flatMap(({ id, role, parts }) => {
    if (role !== "user" && role !== "assistant") return [];
    const content = parts.flatMap<UIMessage["parts"][number]>(p => {
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) return [{ type: "text", text: p.text }];
      const taskId = role === "assistant" && taskReference(p);
      if (!taskId) return [];
      return [{ type: p.type === "tool-request_plan_choice" ? "tool-request_plan_choice" : "tool-solve_schedule", toolCallId: taskId, input: {}, state: "output-available", output: { taskId } }];
    });
    return content.length ? [{ id, role, parts: content }] : [];
  });
}
