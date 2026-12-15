/** Stable error codes surfaced in the UI stream (`errorText`); the client localizes them. */
export const AGENT_TIMEOUT_ERROR = "AGENT_RESPONSE_TIMEOUT";
export const AGENT_UNAVAILABLE_ERROR = "AGENT_SERVICE_UNAVAILABLE";
export const AGENT_INTERRUPTED_ERROR = "AGENT_RESPONSE_INTERRUPTED";
export const AGENT_INCOMPLETE_ANSWER = "AGENT_INCOMPLETE_ANSWER";
export const AGENT_INSUFFICIENT_POINTS = "AGENT_INSUFFICIENT_POINTS";
export const AGENT_USAGE_PENDING = "AGENT_USAGE_PENDING";
export const AGENT_STEP_LIMIT = "AGENT_STEP_LIMIT";
export const AGENT_TOOL_FAILURE_LIMIT = "AGENT_TOOL_FAILURE_LIMIT";
export const AGENT_CONTENT_REJECTED = "AGENT_CONTENT_REJECTED";

/** Host billing failures: throw `new AgentBillingError(code)` from billing hooks. */
export type AgentBillingErrorCode = "insufficient_points" | "usage_pending" | "run_closed" | "rate_missing";
export class AgentBillingError extends Error {
  readonly code: AgentBillingErrorCode;
  constructor(code: AgentBillingErrorCode, message: string = code) { super(message); this.name = "AgentBillingError"; this.code = code; }
}

export function isTimeoutError(error: unknown): boolean {
  for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
    if (error.name === "TimeoutError") return true;
    error = error.cause;
  }
  return false;
}

function findCause(error: unknown, test: (value: Error) => boolean): Error | undefined {
  for (let depth = 0; depth < 6 && error instanceof Error; depth++) {
    if (test(error)) return error;
    error = error.cause;
  }
  return undefined;
}

/** Map any runtime failure to a non-leaking UI error code. */
export function agentErrorText(error: unknown): string {
  if (findCause(error, e => e.message === AGENT_STEP_LIMIT)) return AGENT_STEP_LIMIT;
  if (isTimeoutError(error)) return AGENT_TIMEOUT_ERROR;
  if (findCause(error, e => e.message === AGENT_INTERRUPTED_ERROR)) return AGENT_INTERRUPTED_ERROR;
  if (findCause(error, e => e.name === "AgentFilterError" || e.name === "AgentAnswerRejectedError")) return AGENT_CONTENT_REJECTED;
  const billing = findCause(error, e => (e.name === "AgentBillingError" || e.name === "AgentAccountingError") && "code" in e) as (Error & { code?: string }) | undefined;
  if (billing?.code === "insufficient_points") return AGENT_INSUFFICIENT_POINTS;
  if (billing?.code === "continuation_budget") return AGENT_INCOMPLETE_ANSWER;
  if (billing?.code === "usage_pending") return AGENT_USAGE_PENDING;
  return AGENT_UNAVAILABLE_ERROR;
}
