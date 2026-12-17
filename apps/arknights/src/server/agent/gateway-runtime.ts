import "@tanstack/react-start/server-only";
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
    const provider = createOpenAICompatible({ name: "riic-magpie", baseURL: settings.baseURL, apiKey: settings.apiKey,
      headers: { "X-Magpie-Session": input.sessionId, "X-Magpie-Response-Model": "member", "User-Agent": "RIIC-Agent/1" } });
    const chat = provider.chatModel(settings.model);
    if (input.selection.upstreamProtocol !== "responses") return chat;
    return wrapLanguageModel({
      model: chat,
      middleware: defaultSettingsMiddleware({ settings: {
        providerOptions: { openaiCompatible: { reasoningEffort: "medium" } },
      } }),
    });
  })();
  return createGuardedAgentModel({ ...input, model, identity: input.directModel ? "direct" : "gateway" }, {
    beginModelCall, finishModelCall, recordFilterEvent, recordGatewayRoute,
    markRunDelivered: billing?.markRunDelivered ?? markRunDelivered,
    settleAgentRun: billing?.settleAgentRun ?? ((id, state) => settleAgentRun(id, state)),
  });
}
