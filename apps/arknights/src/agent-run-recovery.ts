import type { UIMessage } from "ai";
import { AGENT_TASK_SUSPENDED_PART, type AgentSuspendedPayload } from "@riic/contracts/agent";
import type { AgentRunStatusSnapshot } from "./agent-chat-transport.ts";
import { isTaskSuspendedPart } from "./agent-response-layout.ts";

type FinalStatus = "completed" | "cancelled" | "failed" | "expired" | "unavailable";
type SavedPayload = AgentSuspendedPayload & { finalStatus?: FinalStatus };

export function confirmationFinalStatus(payload: AgentSuspendedPayload) {
  return (payload as SavedPayload).finalStatus;
}

export function interruptedTaskId(message: UIMessage) {
  const metadata = message.metadata as { taskRunId?: unknown; answerStatus?: string } | undefined;
  if (message.role !== "assistant" || typeof metadata?.taskRunId !== "string"
    || (metadata.answerStatus && metadata.answerStatus !== "suspended")) return;
  return metadata.taskRunId;
}

export function recoverableRuns(messages: UIMessage[]) {
  const runs = new Map<string, string>();
  for (const message of messages) {
    const latest = [...message.parts].reverse().find(isTaskSuspendedPart)?.data;
    if (!latest) {
      // The server can commit the interrupt before its first card reaches the browser.
      const runId = interruptedTaskId(message);
      if (runId) runs.set(runId, message.id);
      continue;
    }
    if (confirmationFinalStatus(latest)) continue;
    const metadata = message.metadata as { answerStatus?: string } | undefined;
    if (latest.resolvedDecision && metadata?.answerStatus === "complete" && message.parts.some(part =>
      "toolCallId" in part && part.toolCallId === latest.toolCallId && "state" in part && part.state === "output-available")) continue;
    runs.set(latest.taskRunId, message.id);
  }
  return runs;
}

export function reconcileAgentRun(message: UIMessage, runId: string, snapshot: AgentRunStatusSnapshot | null): UIMessage {
  const decisions = new Map(snapshot?.decisions.map(item => [item.actionId, item]));
  const cards = new Map(message.parts.filter(isTaskSuspendedPart).filter(part => part.data.taskRunId === runId)
    .map(part => [part.data.toolCallId, part.data]));
  const finalStatus = snapshot === null ? "unavailable" : snapshot.status === "suspended" || snapshot.status === "running" ? undefined : snapshot.status;
  const parts = message.parts.map(part => {
    if (!isTaskSuspendedPart(part) || part.data.taskRunId !== runId) return part;
    const payload = { ...part.data };
    delete payload.resolvedDecision;
    const decision = decisions.get(payload.toolCallId);
    // Older histories may have recorded a decision upon receiving HTTP headers.
    // Refresh the active unresolved card from the server's original configuration.
    const data: SavedPayload = snapshot?.suspended?.toolCallId === payload.toolCallId ? snapshot.suspended : {
      ...payload,
      ...(decision ? { resolvedDecision: decision.decision, proposedConfig: { ...payload.proposedConfig, ...decision.patch } } : {}),
      ...(finalStatus ? { finalStatus } : {}),
    };
    return { ...part, data };
  });
  for (const { toolCallId, output } of snapshot?.outputs ?? []) {
    const index = parts.findIndex(part => "toolCallId" in part && part.toolCallId === toolCallId);
    if (index >= 0) {
      if ("output" in parts[index] && parts[index].output) continue;
      parts[index] = { ...parts[index], state: "output-available", output } as UIMessage["parts"][number];
    } else {
      const card = cards.get(toolCallId);
      if (!card) continue;
      parts.push({ type: `tool-${card.toolName}`, toolCallId, state: "output-available", input: card.proposedConfig, output });
    }
  }
  if (snapshot?.suspended && !cards.has(snapshot.suspended.toolCallId)) {
    parts.push({ type: AGENT_TASK_SUSPENDED_PART, id: snapshot.suspended.toolCallId, data: snapshot.suspended });
  }
  const metadata = message.metadata as Record<string, unknown> | undefined;
  return { ...message, parts, metadata: { ...metadata, taskRunId: runId,
    answerStatus: snapshot?.suspended ? "suspended" : finalStatus === "completed" ? "complete" : "incomplete" } };
}
