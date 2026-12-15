import type { LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { AgentBillingError } from "../errors.ts";
import { estimateModelCall, type ModelCallEstimate } from "../gateway/call-estimate.ts";
import { normalizeModelUsage, type NormalizedModelUsage } from "../gateway/gateway-usage.ts";
import type { ModelRouteRef, ResolvedAgentModel } from "../gateway/model-registry.ts";
import { createRouteVerifier } from "../gateway/route-verification.ts";
import { continuationCall } from "./continuation.ts";

export type ModelCallFailure = "setup_failed" | "identity_failed" | "stream_failed" | "missing_finish" | "cancelled" | "invalid_usage";

export interface ModelCallStart { step: number; model: ResolvedAgentModel; estimate: ModelCallEstimate; continuation: boolean }
export interface ModelCallTicket {
  callId: string;
  /** Host may lower the output cap to what the user's balance can cover. */
  maxOutputTokens?: number;
}
export interface ModelCallSettlement {
  callId: string;
  route?: ModelRouteRef;
  gatewayRequestId?: string;
  usage?: NormalizedModelUsage;
  finishReason?: string;
  error?: ModelCallFailure;
  startedAt: number;
}

/**
 * Host-implemented accounting port. The core guarantees: `beginCall` precedes any upstream
 * request; `finishCall` is called exactly once per started call (success, failure or
 * cancellation) and before the `finish` part reaches downstream consumers.
 */
export interface AgentBillingHooks {
  beginCall(input: ModelCallStart): Promise<ModelCallTicket>;
  /** Throw to reject a verified but unbillable route (e.g. no published rate). */
  acceptRoute?(route: ModelRouteRef): void;
  finishCall(settlement: ModelCallSettlement): Promise<void>;
}

/** Billing hooks that record nothing (tests / local development without accounting). */
export function createNoopBillingHooks(): AgentBillingHooks & { calls: ModelCallSettlement[] } {
  const calls: ModelCallSettlement[] = [];
  let next = 0;
  return {
    calls,
    async beginCall() { return { callId: `call-${next++}` }; },
    async finishCall(settlement) { calls.push(settlement); },
  };
}

/**
 * Route verification + accounting (`LanguageModelV4` middleware). Every stream part other
 * than `stream-start`/`raw`/`error` requires a verified answering route first; any identity
 * problem fails the call closed and is settled as `identity_failed`.
 */
export function createGatewayRouteAndBilling(options: {
  model: ResolvedAgentModel;
  billing: AgentBillingHooks;
  onRoute?: (route: ModelRouteRef) => void;
  now?: () => number;
}) {
  const { model, billing } = options;
  const now = options.now ?? Date.now;
  const active = new Set<Promise<void>>();
  let step = 0;
  let closed = false;

  const middleware: LanguageModelV4Middleware = {
    specificationVersion: "v4",
    wrapGenerate: async () => { throw new Error("Agent models are stream-only"); },
    wrapStream: async ({ model: upstream, params }) => {
      if (closed) throw new AgentBillingError("run_closed", "Agent run is already closing");
      const estimate = estimateModelCall(model, params);
      const continuation = continuationCall in params && params[continuationCall] === true;
      const ticket = await billing.beginCall({ step: step++, model, estimate, continuation });
      const startedAt = now();
      let release!: () => void;
      const completion = new Promise<void>(resolve => { release = resolve; });
      active.add(completion);
      let settled = false;
      let gatewayRequestId: string | undefined;
      const verifier = createRouteVerifier(model.routes, { accept: billing.acceptRoute });
      const settle = async (result: Omit<ModelCallSettlement, "callId" | "startedAt" | "route" | "gatewayRequestId">) => {
        if (settled) return;
        settled = true;
        try {
          await billing.finishCall({ callId: ticket.callId, startedAt, gatewayRequestId, ...(verifier.route ? { route: verifier.route } : {}), ...result });
        } finally { active.delete(completion); release(); }
      };

      let response: Awaited<ReturnType<typeof upstream.doStream>>;
      try {
        const maxOutputTokens = Math.min(ticket.maxOutputTokens ?? estimate.maxOutputTokens, estimate.maxOutputTokens);
        const upstreamParams = { ...params, maxOutputTokens };
        if (continuationCall in upstreamParams) delete upstreamParams[continuationCall];
        response = await upstream.doStream(upstreamParams);
      } catch (error) {
        await settle({ error: "setup_failed" });
        throw error;
      }
      const headers = response.response?.headers ?? {};
      gatewayRequestId = headers["x-request-id"] ?? headers["x-magpie-request-id"];
      const reader = response.stream.getReader();

      return {
        ...response,
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) {
                  await settle({ error: verifier.route ? "missing_finish" : "identity_failed" });
                  controller.close();
                  return;
                }
                if (value.type === "response-metadata") {
                  if (value.id) gatewayRequestId = value.id;
                  const first = !verifier.route;
                  const route = verifier.accept(value.modelId);
                  if (first) options.onRoute?.(route);
                } else if (value.type === "error") {
                  await settle({ error: "stream_failed" });
                  controller.enqueue(value);
                  await reader.cancel().catch(() => {});
                  controller.close();
                  return;
                } else if (value.type !== "stream-start" && value.type !== "raw") {
                  // Content, tool calls and usage require a verified identity first.
                  verifier.require();
                }
                if (value.type === "finish") {
                  let usage: NormalizedModelUsage | undefined;
                  let invalid = false;
                  try { usage = normalizeModelUsage(value.usage); } catch { invalid = true; }
                  await settle({ usage, finishReason: value.finishReason.unified, ...(invalid ? { error: "invalid_usage" as const } : {}) });
                }
                controller.enqueue(value);
                return;
              }
            } catch (error) {
              await reader.cancel(error).catch(() => {});
              await settle({ error: error instanceof Error && error.name === "GatewayRouteError" ? "identity_failed" : "stream_failed" });
              controller.enqueue({ type: "error", error });
              controller.close();
            }
          },
          async cancel(reason) {
            try { await reader.cancel(reason); }
            finally { await settle({ error: "cancelled" }); }
          },
        }),
      };
    },
  };

  return {
    middleware,
    /** Resolves when every started call has been settled. */
    async settled() { while (active.size) await Promise.all([...active]); },
    /** Reject new calls (run is finalizing) and wait for in-flight settlements. */
    async close() { closed = true; while (active.size) await Promise.all([...active]); },
  };
}
