import { pruneMessages, type ModelMessage, type StepResult, type ToolApprovalConfiguration, type ToolSet } from "ai";

export type ApprovalHandlers = ReadonlyMap<string, NonNullable<ToolSet[string]["execute"]>>;

// Resolve the current registry on every call so a tool enabled mid-turn is
// subject to the same native SDK approval as an initially selected tool.
export function approvalPolicy(handlers?: ApprovalHandlers): ToolApprovalConfiguration<ToolSet, unknown> {
  return ({ toolCall }) => handlers?.has(toolCall.toolName) ? "user-approval" : undefined;
}

// Wait for the whole step, including parallel read-only tools and moderation.
// A native approval can only create a proposal. Approval responses from the
// browser are never sent back to the model or used to run a paid action.
export async function approvalForStep(step: StepResult<ToolSet>, handlers: ApprovalHandlers | undefined,
  messages: ModelMessage[], signal: AbortSignal) {
  // At most one decision can be presented in a turn. Discard duplicate
  // requests before they reach either the UI or the task store.
  const part = step.content.find(p => p.type === "tool-approval-request" && !p.isAutomatic);
  if (!part || part.type !== "tool-approval-request") return { responses: step.response.messages };
  signal.throwIfAborted();
  const { toolName, toolCallId, input, providerExecuted } = part.toolCall;
  const propose = handlers?.get(toolName);
  if (!handlers || !propose || providerExecuted) throw new Error("Unexpected action approval");
  const output = await propose(input, { messages, toolCallId, abortSignal: signal, context: {} });
  // Only matching read-only call/result pairs may reach a subsequent step.
  const responses = pruneMessages({ messages: step.response.messages, toolCalls: [{ type: "all", tools: [...handlers.keys()] }] });
  if (step.toolResults.length && output && typeof output === "object" && "deferred" in output && output.deferred === true) {
    return { responses, deferred: true };
  }
  return { responses, action: { toolName, toolCallId, input, output } };
}

export type Proposal = Record<string, unknown>;
export type Checkpoint = { taskId: string; proposal: Proposal } &
  ({ version: 1; snapshot: string } | { version: 2 });

export function approvalCheckpoint(taskId: string, proposal: Proposal): Checkpoint {
  return { version: 2, taskId, proposal };
}

// V1 stored the exact same server-side proposal beside a serialized graph
// whose sole operation was a shallow merge. Never deserialize the duplicate
// graph. Authorization, ownership and expiry are checked on the task row.
export function readApproval(checkpoint: Checkpoint, taskId: string): Proposal {
  if (checkpoint?.taskId !== taskId || (checkpoint.version !== 1 && checkpoint.version !== 2)
    || !checkpoint.proposal || typeof checkpoint.proposal !== "object" || Array.isArray(checkpoint.proposal)) {
    throw new Error("Invalid approval checkpoint");
  }
  return checkpoint.proposal;
}
