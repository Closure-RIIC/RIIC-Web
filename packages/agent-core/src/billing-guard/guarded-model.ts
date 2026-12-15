import { wrapLanguageModel } from "ai";
import type { LanguageModelV4, LanguageModelV4Middleware } from "@ai-sdk/provider";
import type { AgentReplyModel } from "@riic/contracts/agent";
import { replyModelForRoute, type ModelRegistry, type ModelRouteRef, type ResolvedAgentModel } from "../gateway/model-registry.ts";
import { agentAnswerBoundaryMiddleware, type AnswerBoundaryOptions } from "../safety/answer-boundary.ts";
import { agentFilterMiddleware, type FilterEventRecorder } from "../safety/filter-pipeline.ts";
import type { CompiledFilter } from "../safety/filter-policy.ts";
import { createGatewayRouteAndBilling, type AgentBillingHooks } from "./route-billing.ts";
import { agentModelTimeoutMiddleware, type AgentModelTimeouts } from "./timeout.ts";
import { continuationMiddleware } from "./continuation.ts";

/** Single-layer wrappers (contract names); prefer `createGuardedAgentModel` which composes all four. */
export function withGatewayRouteAndBilling(model: LanguageModelV4, options: Parameters<typeof createGatewayRouteAndBilling>[0]) {
  const guard = createGatewayRouteAndBilling(options);
  return { ...guard, model: wrapLanguageModel({ model, middleware: guard.middleware }) };
}
export function withAgentFilterPipeline(model: LanguageModelV4, options: { filter: CompiledFilter; onHit?: FilterEventRecorder }) {
  return wrapLanguageModel({ model, middleware: agentFilterMiddleware(options) });
}
export function withAgentAnswerBoundary(model: LanguageModelV4, options?: AnswerBoundaryOptions) {
  return wrapLanguageModel({ model, middleware: agentAnswerBoundaryMiddleware(options) });
}

export interface GuardedAgentModelOptions {
  /** Raw provider model (e.g. from `createGatewayLanguageModel`). */
  model: LanguageModelV4;
  selection: ResolvedAgentModel;
  billing: AgentBillingHooks;
  filter: { filter: CompiledFilter; record?: FilterEventRecorder };
  onDelivered?: () => void | Promise<void>;
  timeouts?: Pick<AgentModelTimeouts, "firstChunkMs" | "chunkMs">;
  answerBoundary?: Omit<AnswerBoundaryOptions, "onDelivered">;
  /** Used to label a verified fallback route in `replyModel`. */
  registry?: ModelRegistry;
  /** Remaining physical calls in this turn, including continuations. */
  maxSteps?: number;
}

export interface GuardedAgentModel {
  model: LanguageModelV4;
  /** Model that actually answered (updated after route verification). */
  replyModel(): AgentReplyModel;
  settled(): Promise<void>;
  close(): Promise<void>;
}

/**
 * The only sanctioned way for an orchestrator to obtain a model. Composes, outermost first:
 * 1. answer boundary (protocol-marker hold/reject, delivery mark)
 * 2. seven-stage filter `output` stage (streaming masking, tool-call input check)
 * 3. gateway route verification + billing settlement (fail-closed)
 * 4. per-stream first-chunk / idle timeouts
 */
export function createGuardedAgentModel(options: GuardedAgentModelOptions): GuardedAgentModel {
  let reply: AgentReplyModel = { id: options.selection.id, label: options.selection.label };
  const billing = createGatewayRouteAndBilling({
    model: options.selection,
    billing: options.billing,
    onRoute: (route: ModelRouteRef) => { reply = replyModelForRoute(options.selection, route, options.registry); },
  });
  const middleware: LanguageModelV4Middleware[] = [
    agentAnswerBoundaryMiddleware({ ...options.answerBoundary, onDelivered: options.onDelivered }),
    agentFilterMiddleware({ filter: options.filter.filter, onHit: options.filter.record }),
    continuationMiddleware(options.filter.filter, options.maxSteps ?? 12),
    billing.middleware,
    agentModelTimeoutMiddleware(options.timeouts),
  ];
  return {
    model: wrapLanguageModel({ model: options.model, middleware }),
    replyModel: () => ({ ...reply }),
    settled: billing.settled,
    close: billing.close,
  };
}
