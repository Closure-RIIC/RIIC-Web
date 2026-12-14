import "@tanstack/react-start/server-only";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { createGuardedAgentModel } from "@riic/agent-core/gateway/guarded-model";
import { beginModelCall, finishModelCall, markRunDelivered, recordFilterEvent, settleAgentRun } from "../billing/agent-accounting.ts";
import type { CompiledFilter } from "./filter-policy.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { recordGatewayRoute } from "./gateway-route.ts";
import type { AgentModelSelection } from "./model-policy.ts";
export { agentGatewayEnabled, gatewaySettings } from "./gateway-config.ts";

export function createGatewayRun(input: { runId: string; sessionId: string; requestId: string; userId: string; filterVersion: string; filter: CompiledFilter; selection: AgentModelSelection; directModel?: LanguageModelV4 }) {
  const model = input.directModel ?? (() => {
    const settings = gatewaySettings(input.selection);
    const provider = createOpenAICompatible({ name: "riic-magpie", baseURL: settings.baseURL, apiKey: settings.apiKey,
      transformRequestBody: body => input.selection.protocol === "responses" ? { ...body, reasoning_effort: "medium" } : body,
      headers: { "X-Magpie-Session": input.sessionId, "X-Magpie-Response-Model": "member", "User-Agent": "RIIC-Agent/1" } });
    return provider.chatModel(settings.model);
  })();
  return createGuardedAgentModel({ ...input, model, identity: input.directModel ? "direct" : "gateway" }, {
    beginModelCall, finishModelCall, markRunDelivered, recordFilterEvent, settleAgentRun, recordGatewayRoute,
  });
}
