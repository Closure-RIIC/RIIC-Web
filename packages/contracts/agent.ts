/**
 * Shared agent contracts (browser + server safe, zero runtime dependencies).
 *
 * These types are the wire protocol between `@riic/agent-core`, host adapters
 * (`apps/arknights`) and the chat UI. Keep them JSON-serializable.
 */

// ---------------------------------------------------------------------------
// Toolsets
// ---------------------------------------------------------------------------

export const TOOLSET_IDS = ["core-lookup", "knowledge-rag", "calculators", "account-health", "schedule-workflow"] as const;
export type ToolsetId = typeof TOOLSET_IDS[number];
export function isToolsetId(value: unknown): value is ToolsetId {
  return typeof value === "string" && (TOOLSET_IDS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/** Public, stable model ids shipped today. The registry is open for more. */
export const BUILTIN_AGENT_MODEL_IDS = ["deepseek", "glm", "gpt"] as const;
export type BuiltinAgentModelId = typeof BUILTIN_AGENT_MODEL_IDS[number];
/** Any registered model id (builtin ids keep literal completion). */
export type AgentModelId = BuiltinAgentModelId | (string & {});
const MODEL_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export function isAgentModelId(value: unknown): value is AgentModelId {
  return typeof value === "string" && MODEL_ID_PATTERN.test(value);
}
export type AgentModelProtocol = "chat" | "responses" | "anthropic";
export interface AgentModelCapabilities { vision: boolean; reasoning: boolean; longContext: boolean }

/** The model that actually answered (may differ from the selection after a verified fallback). */
export interface AgentReplyModel { id: string; label: string }

// ---------------------------------------------------------------------------
// Chat request
// ---------------------------------------------------------------------------

export type AgentChatMode = "auto" | "deep";
export interface AgentScope { gameId: "arknights" | "endfield"; serverId: string; roleId: string }
export type AgentPersonaSelection =
  | { kind: "builtin"; id: string }
  | { kind: "custom"; id: string }
  | { kind: "default" }
  | { kind: "none" };
export type AgentPageId = "calculator" | "manual" | "account-health" | "training-planner" | (string & {});
export interface AgentPageContext { page: AgentPageId; snapshot?: Record<string, unknown> }

export interface AgentChatRequest<TMessage = unknown> {
  threadId: string;
  idempotencyKey: string;
  modelId?: AgentModelId;
  mode?: AgentChatMode;
  personaSelection?: AgentPersonaSelection;
  scope?: AgentScope;
  messages: TMessage[];
  pageContext?: AgentPageContext | null;
}

// ---------------------------------------------------------------------------
// Human-in-the-loop suspension (LangGraph interrupt payload)
// ---------------------------------------------------------------------------

export type AgentWorkflowKind = "schedule_confirm" | "deep_planning_loop";
export type AgentSuspendReason = "confirm_solve_defaults" | "confirm_high_cost_action" | (string & {});

/** Payload of the `data-task-suspended` UI stream part and of the LangGraph interrupt. */
export interface AgentSuspendedPayload {
  /** LangGraph thread id of the suspended run (the resume handle). */
  taskRunId: string;
  workflowKind: AgentWorkflowKind;
  reason: AgentSuspendReason;
  /** Tool awaiting confirmation and its pending call id. */
  toolName: string;
  toolCallId: string;
  /** Saved with the local UI part after the server accepts a decision. */
  resolvedDecision?: AgentResumeDecision;
  estimatedPoints?: number;
  summary: string;
  previews?: Record<string, string[]>;
  proposedConfig: Record<string, unknown>;
  editableFields: string[];
  /** Fields the server would otherwise have assumed. */
  assumedFields?: string[];
  /** ISO-8601 instant after which the host must reject resume (409). */
  expiresAt: string;
}

export const AGENT_TASK_SUSPENDED_PART = "data-task-suspended" as const;
/** Data part map for `UIMessage<AgentMessageMetadata, AgentUIDataParts>`. */
export type AgentUIDataParts = { "task-suspended": AgentSuspendedPayload };

export type AgentResumeDecision = "confirm" | "modify" | "cancel";
export interface AgentResumeRequest {
  idempotencyKey: string;
  toolCallId?: string;
  decision: AgentResumeDecision;
  patch?: Record<string, unknown>;
}

const RESUME_DECISIONS: readonly AgentResumeDecision[] = ["confirm", "modify", "cancel"];

/** Strict, dependency-free validator usable on both client and server. */
export function parseAgentResumeRequest(value: unknown): AgentResumeRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid resume request");
  const input = value as Record<string, unknown>;
  if (typeof input.idempotencyKey !== "string" || !/^[\w:-]{8,128}$/.test(input.idempotencyKey)) throw new Error("Invalid idempotency key");
  if (!RESUME_DECISIONS.includes(input.decision as AgentResumeDecision)) throw new Error("Invalid resume decision");
  const decision = input.decision as AgentResumeDecision;
  if (input.toolCallId !== undefined && (typeof input.toolCallId !== "string" || !input.toolCallId || input.toolCallId.length > 512)) throw new Error("Invalid approval target");
  let patch: Record<string, unknown> | undefined;
  if (input.patch !== undefined && input.patch !== null) {
    if (typeof input.patch !== "object" || Array.isArray(input.patch)) throw new Error("Invalid resume patch");
    patch = structuredClone(input.patch as Record<string, unknown>);
    if (JSON.stringify(patch).length > 8_192) throw new Error("Resume patch is too large");
  }
  if (decision === "modify" && (!patch || !Object.keys(patch).length)) throw new Error("Modify requires a patch");
  if (decision !== "modify" && patch && Object.keys(patch).length) throw new Error("Only modify accepts a patch");
  return { idempotencyKey: input.idempotencyKey, decision, ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}), ...(decision === "modify" ? { patch } : {}) };
}

// ---------------------------------------------------------------------------
// Message metadata
// ---------------------------------------------------------------------------

export type AgentAnswerStatus = "complete" | "incomplete" | "suspended";
export interface AgentMessageMetadata {
  replyModel?: AgentReplyModel;
  answerStatus?: AgentAnswerStatus;
  activeToolsets?: ToolsetId[];
  taskRunId?: string;
}

// ---------------------------------------------------------------------------
// Threads & L1 memory (P2 surface; types only)
// ---------------------------------------------------------------------------

export interface AgentThreadSummary {
  id: string;
  title: string;
  modelId: AgentModelId;
  updatedAt: string;
  hasSuspendedTask: boolean;
}

export type AgentMemoryScope = "user" | "role";
export type AgentMemorySource = "explicit" | "inferred";
export interface AgentMemoryItem {
  id: string;
  scope: AgentMemoryScope;
  category: string;
  key: string;
  value: string;
  source: AgentMemorySource;
  confidence: number;
  version: number;
  updatedAt: string;
}
