import "@tanstack/react-start/server-only";

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { wrapLanguageModel } from "ai";
import { agentModelTimeoutMiddleware } from "@riic/agent-core/billing-guard";

import { agentLlmSettings, type AgentLlmSettings } from "./config.ts";

// Direct-LLM development helper (used only when AGENT_GATEWAY_ENABLED !== "1" and by scripts/agent-llm-smoke.mts).
export function getAgentModel(settings: AgentLlmSettings = agentLlmSettings()) {
  if (!settings.configured) {
    throw new Error("AGENT_LLM_API_KEY 未配置，agent 聊天不可用。");
  }
  const isAnthropic = /\/anthropic(\/|$)/.test(settings.baseURL);
  const raw = isAnthropic
    ? createAnthropic({
        baseURL: /\/v\d+$/.test(settings.baseURL) ? settings.baseURL : `${settings.baseURL.replace(/\/+$/, "")}/v1`,
        apiKey: settings.apiKey,
      })(settings.model)
    : createOpenAICompatible({
        name: `riic-agent-${settings.provider}`,
        baseURL: settings.baseURL,
        apiKey: settings.apiKey,
        includeUsage: true,
      }).chatModel(settings.model);
  return wrapLanguageModel({ model: raw, middleware: agentModelTimeoutMiddleware() });
}
