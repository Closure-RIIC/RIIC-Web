import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { ResolvedAgentModel } from "./model-registry.ts";
import { assertLoopbackGateway } from "./route-verification.ts";

export interface GatewayConnection {
  baseURL: string;
  apiKey: string;
  /** Sticky gateway session (route tracing / cache affinity). */
  sessionId?: string;
  headers?: Record<string, string>;
  fetch?: typeof globalThis.fetch;
  /** Require a loopback HTTP gateway (default true). */
  loopbackOnly?: boolean;
}

/**
 * Raw provider model for a resolved registry entry. Never hand this to an orchestrator
 * directly — wrap it with `createGuardedAgentModel`.
 */
export function createGatewayLanguageModel(model: ResolvedAgentModel, connection: GatewayConnection): LanguageModelV4 {
  if (connection.loopbackOnly !== false) assertLoopbackGateway(connection.baseURL);
  if (!connection.apiKey) throw new Error("Agent gateway key is not configured");
  const headers = {
    "User-Agent": "RIIC-Agent/2",
    // Ask the gateway to report the answering member as response model id (route verification).
    "X-Magpie-Response-Model": "member",
    ...(connection.sessionId ? { "X-Magpie-Session": connection.sessionId } : {}),
    ...connection.headers,
  };
  if (model.protocol === "anthropic") {
    const baseURL = /\/v\d+$/.test(connection.baseURL) ? connection.baseURL : `${connection.baseURL.replace(/\/+$/, "")}/v1`;
    return createAnthropic({ baseURL, apiKey: connection.apiKey, headers, fetch: connection.fetch }).languageModel(model.gatewayModel);
  }
  const provider = createOpenAICompatible({
    name: "riic-gateway",
    baseURL: connection.baseURL,
    apiKey: connection.apiKey,
    headers,
    fetch: connection.fetch,
    includeUsage: true,
    transformRequestBody: model.reasoningEffort ? body => ({ ...body, reasoning_effort: model.reasoningEffort }) : undefined,
  });
  return provider.chatModel(model.gatewayModel);
}
