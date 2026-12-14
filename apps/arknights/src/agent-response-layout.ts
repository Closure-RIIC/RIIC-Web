import type { UIMessage } from "ai";
import { AGENT_TASK_SUSPENDED_PART, type AgentReplyModel, type AgentSuspendedPayload } from "@riic/contracts/agent";
import type { AgentPersona, BuiltinAgentPersona } from "./agent-personas.ts";
import { parsePersonaAvatar } from "./agent-persona-avatar.ts";

export type AgentReplyPersona = { mode?: "pure"; name?: string; avatarUrl?: string; mascot?: BuiltinAgentPersona["avatar"] };

/** Save presentation with the question, independently of the browser's next selection. */
export function snapshotAgentReplyPersona(persona: AgentPersona | null, mode?: "pure"): AgentReplyPersona {
  if (mode === "pure") return { mode };
  return persona ? {
    name: persona.name,
    ...(persona.kind === "builtin" ? { mascot: persona.avatar } : { avatarUrl: persona.avatarUrl }),
  } : {};
}

export function readAgentReplyPersona(metadata: unknown): AgentReplyPersona {
  const raw = (metadata as { replyPersona?: AgentReplyPersona } | null)?.replyPersona;
  if (!raw || typeof raw !== "object") return {};
  if (raw.mode === "pure") return { mode: "pure" };
  return {
    name: typeof raw.name === "string" ? raw.name.slice(0, 40) : undefined,
    avatarUrl: parsePersonaAvatar(raw.avatarUrl),
    mascot: ["silverash", "exusiai", "saileach", "mountain"].includes(raw.mascot ?? "") ? raw.mascot : undefined,
  };
}

export function readAgentReplyModel(metadata: unknown): AgentReplyModel | undefined {
  const raw = (metadata as { replyModel?: unknown } | null)?.replyModel;
  if (!raw || typeof raw !== "object") return undefined;
  const { id, label } = raw as { id?: unknown; label?: unknown };
  if (typeof id !== "string" || !id.trim() || typeof label !== "string" || !label.trim()) return undefined;
  return { id: id.slice(0, 64), label: label.slice(0, 80) };
}

export function isTaskSuspendedPart(part: unknown): part is { type: typeof AGENT_TASK_SUSPENDED_PART; id?: string; data: AgentSuspendedPayload } {
  if (!part || typeof part !== "object") return false;
  const candidate = part as { type?: unknown; data?: unknown };
  if (candidate.type !== AGENT_TASK_SUSPENDED_PART || !candidate.data || typeof candidate.data !== "object") return false;
  const data = candidate.data as Partial<AgentSuspendedPayload>;
  return typeof data.taskRunId === "string" && typeof data.toolCallId === "string" && typeof data.summary === "string";
}

export type AgentDisplayTurn =
  | { kind: "user"; key: string; message: UIMessage }
  | { kind: "response"; key: string; messages: UIMessage[]; pending: boolean; persona: AgentReplyPersona };

export function hasIncompleteAgentAnswer(message: UIMessage): boolean {
  return message.role === "assistant" && (message.metadata as { answerStatus?: unknown } | null)?.answerStatus === "incomplete";
}

export function hasVisibleAgentPart(part: UIMessage["parts"][number], active: boolean): boolean {
  if (part.type === "text") return Boolean(part.text.trim());
  if (part.type === "reasoning") return Boolean(part.text.trim()) || (active && part.state === "streaming");
  if (isTaskSuspendedPart(part)) return true;
  if (part.type === "tool-activate_toolsets") return false;
  return part.type.startsWith("tool-");
}

export function hasActiveAgentContent(message: UIMessage | undefined): boolean {
  return Boolean(message?.parts.some((part) => {
    if (part.type === "text") return part.state === "streaming" && Boolean(part.text.trim());
    if (part.type === "reasoning") return part.state === "streaming";
    if (isTaskSuspendedPart(part)) return true;
    if (part.type === "tool-activate_toolsets") return false;
    return part.type.startsWith("tool-") && "state" in part && (part.state === "input-streaming" || part.state === "input-available");
  }));
}

/** A response keeps the user's stable key before and after the SDK assigns an assistant ID. */
export function buildAgentDisplayTurns(messages: UIMessage[], busy: boolean): AgentDisplayTurn[] {
  const turns: AgentDisplayTurn[] = [];
  let response: Extract<AgentDisplayTurn, { kind: "response" }> | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      turns.push({ kind: "user", key: message.id, message });
      response = { kind: "response", key: `response:${message.id}`, messages: [], pending: false, persona: readAgentReplyPersona(message.metadata) };
      turns.push(response);
    } else if (message.role === "assistant") {
      if (!response) {
        response = { kind: "response", key: `response:${message.id}`, messages: [], pending: false, persona: readAgentReplyPersona(message.metadata) };
        turns.push(response);
      }
      response.messages.push(message);
    }
  }
  if (busy && response) response.pending = true;
  return turns.filter((turn) => turn.kind === "user" || turn.pending || turn.messages.some((message) => hasIncompleteAgentAnswer(message) || message.parts.some((part) => hasVisibleAgentPart(part, false))));
}
