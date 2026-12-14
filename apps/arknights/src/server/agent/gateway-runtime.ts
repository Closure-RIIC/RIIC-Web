import "@tanstack/react-start/server-only";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { wrapLanguageModel } from "ai";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { beginModelCall, finishModelCall, markRunDelivered, recordFilterEvent, settleAgentRun } from "../billing/agent-accounting.ts";
import { findModelRate } from "../billing/rate-policy.ts";
import { createFilteredTextBuffer, type CompiledFilter } from "./filter-policy.ts";
import { withAgentModelTimeout } from "./stream-policy.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { recordGatewayRoute } from "./gateway-route.ts";
import type { AgentModelSelection } from "./model-policy.ts";
import { modelCallBudget } from "./model-budget.ts";
import { readRuntimeCacheWriteTokens } from "./gateway-usage.ts";
export { agentGatewayEnabled, gatewaySettings } from "./gateway-config.ts";
export function createGatewayRun(input: { runId: string; sessionId: string; requestId: string; userId: string; filterVersion: string; filter: CompiledFilter; selection: AgentModelSelection; directModel?: LanguageModelV4 }) {
  const routes = (input.selection.routes ?? [{ provider: input.selection.provider, model: input.selection.model }]).map(route => ({ ...route }));
  let replyModel = { id: input.selection.id as string, label: input.selection.label };
  let step = 0; let delivered = false; let terminal: Promise<void> | undefined;
  let continuation = false;
  const active = new Set<Promise<void>>();
  async function finalize(state: "completed" | "failed" | "cancelled" | "blocked") {
    terminal ??= (async () => { await Promise.all([...active]); await settleAgentRun(input.runId, state); })();
    return terminal;
  }
  const upstreamModel = input.directModel ?? (() => {
    const settings = gatewaySettings(input.selection);
    const provider = createOpenAICompatible({ name: "riic-magpie", baseURL: settings.baseURL, apiKey: settings.apiKey,
      transformRequestBody: body => input.selection.protocol === "responses" ? { ...body, reasoning_effort: "medium" } : body,
      headers: { "X-Magpie-Session": input.sessionId, "X-Magpie-Response-Model": "member", "User-Agent": "RIIC-Agent/1" } });
    return withAgentModelTimeout(provider.chatModel(settings.model));
  })();
  const model = wrapLanguageModel({ model: upstreamModel, middleware: {
    specificationVersion: "v4",
    wrapStream: async ({ model: upstream, params }) => {
      if (terminal) throw new Error("Agent run is already closing");
      let done!: () => void;
      const completion = new Promise<void>(resolve => { done = resolve; }); active.add(completion);
      let call: Awaited<ReturnType<typeof beginModelCall>> | undefined;
      let providerId: string | undefined; let actualModel: string | undefined; let gatewayRequestId: string | undefined;
      let finished = false; let responseStarted = false; let identityFailed = false;
      const acceptIdentity = (member: string | undefined) => {
        const matches = routes.filter(route => (input.directModel ? route.model : route.provider + "/" + route.model) === member);
        try {
          if (matches.length !== 1) throw new Error("Gateway actual model identity missing or ambiguous");
          const actual = matches[0];
          findModelRate(call!.policy, actual.provider, actual.model);
          if (providerId && (providerId !== actual.provider || actualModel !== actual.model)) throw new Error("Gateway actual model identity changed");
          providerId = actual.provider; actualModel = actual.model;
          replyModel = { id: providerId === input.selection.provider ? input.selection.id : providerId, label: providerId === input.selection.provider ? input.selection.label : actualModel };
        } catch (error) {
          identityFailed = true; providerId = undefined; actualModel = undefined;
          throw error;
        }
      };
      const startedAt = Date.now(); let traced = false;
      const trace = async () => {
        if (input.directModel || traced || !call) return; traced = true;
        await recordGatewayRoute({ callId: call.id, runId: input.runId, sessionId: input.sessionId, startedAt, model: providerId && actualModel ? `${providerId}/${actualModel}` : undefined });
      };
      const end = () => { done(); active.delete(completion); };
      try {
        const budget = modelCallBudget(input.selection, params);
        call = await beginModelCall(input.runId, step++, budget, { continuation });
        const response = await upstream.doStream({ ...params, maxOutputTokens: call.outputTokenOverride ?? budget.maxOutputTokens });
        responseStarted = true;
        const headers = response.response?.headers ?? {};
        gatewayRequestId = headers["x-request-id"] ?? headers["x-magpie-request-id"];
        // Held-stream keepalives can commit HTTP headers before Magpie falls back.
        // Only the member identity in the first SDK response metadata identifies
        // the answering route; never price a call using those early headers.
        const reader = response.stream.getReader();
        const buffers = new Map<string, ReturnType<typeof createFilteredTextBuffer>>();
        const hits = new Set<string>();
        const toolParts = new Map<string, LanguageModelV4StreamPart[]>();
        let bufferedToolBytes = 0;
        const event = async () => {
          if (hits.size) await recordFilterEvent({ ...input, version: input.filterVersion, stage: "output", ruleIds: [...hits] });
        };
        return { ...response, stream: new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            try {
              while (true) {
              const { value, done: eof } = await reader.read();
              if (eof) {
                if (!finished) await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId, error: providerId ? "missing_finish" : "identity_failed" });
                await event(); await trace(); end(); controller.close(); return;
              }
              if (value.type === "response-metadata") {
                if (value.id) gatewayRequestId = value.id;
                acceptIdentity(value.modelId);
              } else if (value.type !== "stream-start" && value.type !== "error" && !providerId) {
                // Content, tools and usage require a verified identity first.
                acceptIdentity(undefined);
              }
              if (value.type === "text-start" || value.type === "reasoning-start") buffers.set(`${value.type.split("-")[0]}:${value.id}`, createFilteredTextBuffer(input.filter, ids => ids.forEach(id => hits.add(id))));
              if (value.type === "text-delta" || value.type === "reasoning-delta") {
                const buffer = buffers.get(`${value.type.split("-")[0]}:${value.id}`);
                if (!buffer) throw new Error("Unexpected text stream sequence");
                const delta = buffer.push(value.delta);
                if (delta) {
                  controller.enqueue({ ...value, delta });
                }
                if (delta) return;
                continue;
              }
              if (value.type === "text-end" || value.type === "reasoning-end") {
                const prefix = value.type.split("-")[0]; const key = `${prefix}:${value.id}`;
                const delta = buffers.get(key)?.push("", true) ?? "";
                if (delta) {
                  controller.enqueue({ type: prefix === "text" ? "text-delta" : "reasoning-delta", id: value.id, delta });
                }
                buffers.delete(key);
              }
              if (value.type === "tool-input-start") { toolParts.set(value.id, [value]); continue; }
              if (value.type === "tool-input-delta" || value.type === "tool-input-end") {
                if (value.type === "tool-input-delta") bufferedToolBytes += value.delta.length;
                if (bufferedToolBytes > 64_000) throw new Error("Tool argument limit exceeded");
                const list = toolParts.get(value.id); if (!list) throw new Error("Unexpected tool stream sequence"); list.push(value); continue;
              }
              if (value.type === "tool-call") {
                input.filter.assert(value.input);
                for (const part of toolParts.get(value.toolCallId) ?? []) controller.enqueue(part);
                toolParts.delete(value.toolCallId);
              }
              if (value.type === "finish") {
                let measured = value.usage.inputTokens.total !== undefined && value.usage.outputTokens.total !== undefined;
                let cacheWriteTokens: number | undefined; let usageError: string | undefined;
                if (measured) {
                  try { cacheWriteTokens = readRuntimeCacheWriteTokens(value.usage); }
                  catch { measured = false; usageError = "invalid_cache_write_usage"; }
                }
                await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId,
                  ...(usageError ? { error: usageError } : {}),
                  usage: measured ? { inputTokens: value.usage.inputTokens.total!, outputTokens: value.usage.outputTokens.total!, cachedInputTokens: value.usage.inputTokens.cacheRead ?? 0,
                    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
                    ...(value.usage.outputTokens.reasoning === undefined ? {} : { reasoningTokens: value.usage.outputTokens.reasoning }) } : undefined });
                finished = true;
              }
              if (value.type === "error") throw new Error("Upstream stream failed");
              controller.enqueue(value);
              return;
              }
            } catch {
              try { await reader.cancel(); await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId, error: identityFailed ? "identity_failed" : "stream_failed" }); await event(); await trace(); }
              finally { end(); controller.error(new Error("本次回复中断，已保留可核验用量，请稍后重试。")); }
            }
          },
          async cancel(reason) {
            try { await reader.cancel(reason); await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId, error: "cancelled" }); await event(); await trace(); }
            finally { end(); }
          },
        }) };
      } catch (error) {
        try { if (call) await finishModelCall({ id: call.id, provider: providerId, model: actualModel, gatewayRequestId, error: responseStarted ? "identity_failed" : "setup_failed" }); }
        finally { try { await trace(); } finally { end(); } }
        throw error;
      }
    },
  } });
  return { model, finalize, replyModel: () => replyModel, enterContinuation() { continuation = true; }, async deliver() {
    if (!delivered) { await markRunDelivered(input.runId); delivered = true; }
  } };
}
