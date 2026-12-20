import "@tanstack/react-start/server-only";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { createGuardedAgentModel, type GuardedAgentModelPorts } from "@riic/agent-core/gateway/guarded-model";
import { beginModelCall, finishModelCall, markRunDelivered, recordFilterEvent, settleAgentRun } from "../billing/agent-accounting.ts";
import type { CompiledFilter } from "./filter-policy.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { recordGatewayRoute } from "./gateway-route.ts";
import type { AgentModelSelection } from "./model-policy.ts";
export { agentGatewayEnabled, gatewaySettings } from "./gateway-config.ts";

export function createGatewayRun(input: { runId: string; sessionId: string; requestId: string; userId: string; filterVersion: string; filter: CompiledFilter; selection: AgentModelSelection; directModel?: LanguageModelV4 },
  billing?: Pick<GuardedAgentModelPorts, "markRunDelivered" | "settleAgentRun">) {
  const model = input.directModel ?? (() => {
    const settings = gatewaySettings(input.selection);
    const options = { baseURL: settings.baseURL, apiKey: settings.apiKey,
      headers: { "X-Magpie-Session": input.sessionId, "X-Magpie-Response-Model": "member", "User-Agent": "RIIC-Agent/1" } };
    if (input.selection.protocol === "responses") {
      // A Chat conversion loses the original total, image details and the
      // distinction between a missing cache-write counter and an explicit zero.
      const native = createOpenAI(options).responses(settings.model);
      return wrapLanguageModel({
        model: native,
        middleware: defaultSettingsMiddleware({ settings: {
          providerOptions: { openai: { store: false, forceReasoning: true, reasoningEffort: "medium" } },
        } }),
      });
    }
    return createOpenAICompatible({ ...options, name: "riic-magpie", includeUsage: true }).chatModel(settings.model);
  })();
  return createGuardedAgentModel({ ...input, model, identity: input.directModel ? "direct" : "gateway" }, {
    beginModelCall, recordFilterEvent, recordGatewayRoute,
    finishModelCall: receipt => finishModelCall({ ...receipt, source: input.directModel ? "direct" : "gateway" }),
    markRunDelivered: billing?.markRunDelivered ?? markRunDelivered,
    settleAgentRun: billing?.settleAgentRun ?? ((id, state) => settleAgentRun(id, state)),
  });
}
