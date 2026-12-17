import { wrapLanguageModel, type UIMessage } from "ai";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { findModelRate, type MeasuredUsage, type ModelCallBudget, type RatePolicy } from "../billing-guard/rate-policy.ts";
import { modelCallBudget } from "../billing-guard/model-budget.ts";
import { readRuntimeCacheWriteTokens, readRuntimeImageTokens } from "../billing-guard/gateway-usage.ts";
import { sumAgentCacheWriteTokens } from "../billing-guard/pricing.ts";
import { AgentFilterError, createFilteredTextBuffer, type CompiledFilter } from "../safety/filter-policy.ts";
import { withAgentModelTimeout } from "../safety/stream-policy.ts";

export type GuardedModelSelection = Parameters<typeof modelCallBudget>[0] & { id: string; label: string };
export interface GuardedAgentModelPorts {
  beginModelCall(runId: string, step: number, budget: ModelCallBudget, options: { continuation: boolean }): Promise<{ id: string; policy: RatePolicy; outputTokenOverride?: number }>;
  finishModelCall(input: { id: string; provider?: string; model?: string; gatewayRequestId?: string; usage?: MeasuredUsage; error?: string }): Promise<unknown>;
  markRunDelivered(runId: string): Promise<unknown>;
  settleAgentRun(runId: string, state: "completed" | "failed" | "cancelled" | "blocked", reply?: UIMessage): Promise<unknown>;
  recordFilterEvent(input: { requestId: string; userId: string; version: string; stage: string; ruleIds: string[] }): Promise<unknown>;
  recordGatewayRoute(input: { callId: string; runId: string; sessionId: string; startedAt: number; model?: string }): Promise<unknown>;
}

/** Host adapters supply persistence and provider credentials, never a bypass around admission. */
export function createGuardedAgentModel(input: {
  runId: string; sessionId: string; requestId: string; userId: string; filterVersion: string;
  filter: CompiledFilter; selection: GuardedModelSelection; model: LanguageModelV4; identity: "direct" | "gateway";
}, ports: GuardedAgentModelPorts) {
  const { beginModelCall, finishModelCall, markRunDelivered, recordFilterEvent, settleAgentRun, recordGatewayRoute } = ports;
  const routes = (input.identity === "direct" ? [{ provider: input.selection.provider, model: input.selection.model }] : input.selection.routes ?? [{ provider: input.selection.provider, model: input.selection.model }]).map(route => ({ ...route }));
  const selection = { ...input.selection, routes: input.identity === "direct" || input.selection.routes ? routes : undefined };
  let replyModel = { id: input.selection.id as string, label: input.selection.label };
  let step = 0; let delivery: Promise<unknown> | undefined; let terminal: Promise<void> | undefined;
  let continuation = false;
  const active = new Set<Promise<void>>();
  async function finalize(state: "completed" | "failed" | "cancelled" | "blocked", reply?: UIMessage) {
    terminal ??= (async () => { await Promise.all([...active]); await settleAgentRun(input.runId, state, reply); })();
    return terminal;
  }
  const upstreamModel = withAgentModelTimeout(input.model);
  const model = wrapLanguageModel({ model: upstreamModel, middleware: {
    specificationVersion: "v4",
    wrapGenerate: async () => { throw new Error("Guarded agent models require streaming"); },
    wrapStream: async ({ model: upstream, params }) => {
      if (terminal) throw new Error("Agent run is already closing");
      let done!: () => void;
      const completion = new Promise<void>(resolve => { done = resolve; }); active.add(completion);
      let call: Awaited<ReturnType<typeof beginModelCall>> | undefined;
      let providerId: string | undefined; let actualModel: string | undefined; let gatewayRequestId: string | undefined;
      let finished = false; let responseStarted = false; let identityFailed = false;
      const acceptIdentity = (member: string | undefined) => {
        const matches = routes.filter(route => (input.identity === "direct" ? route.model : route.provider + "/" + route.model) === member);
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
        if (input.identity === "direct" || traced || !call) return; traced = true;
        await recordGatewayRoute({ callId: call.id, runId: input.runId, sessionId: input.sessionId, startedAt, model: providerId && actualModel ? `${providerId}/${actualModel}` : undefined });
      };
      const end = () => { done(); active.delete(completion); };
      try {
        const budget = modelCallBudget(selection, params);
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
                try { input.filter.assert(value.input); }
                catch (error) {
                  if (error instanceof AgentFilterError) await recordFilterEvent({ ...input, version: input.filterVersion, stage: "tool_input", ruleIds: error.ruleIds });
                  throw error;
                }
                for (const part of toolParts.get(value.toolCallId) ?? []) controller.enqueue(part);
                toolParts.delete(value.toolCallId);
              }
              if (value.type === "finish") {
                let measured = value.usage.inputTokens.total !== undefined && value.usage.outputTokens.total !== undefined;
                let cacheWriteTokens: number | undefined;
                let imageTokens: number | undefined;
                let usageError: string | undefined;
                if (measured) {
                  try {
                    cacheWriteTokens = readRuntimeCacheWriteTokens(value.usage);
                    if (input.identity === "direct") {
                      // Anthropic may synthesize a zero when raw creation usage is absent.
                      // Preserve the legacy direct adapter's explicit-measurement requirement.
                      cacheWriteTokens = sumAgentCacheWriteTokens([{
                        inputTokens: value.usage.inputTokens.total,
                        inputTokenDetails: { cacheReadTokens: value.usage.inputTokens.cacheRead, cacheWriteTokens: cacheWriteTokens },
                        raw: value.usage.raw,
                      }]);
                    }
                  }
                  catch { measured = false; usageError = "invalid_cache_write_usage"; }
                }
                if (measured && selection.vision) {
                  try { imageTokens = readRuntimeImageTokens(value.usage); }
                  catch { measured = false; usageError = "invalid_image_usage"; }
                }
                await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId,
                  ...(usageError ? { error: usageError } : {}),
                  usage: measured ? { inputTokens: value.usage.inputTokens.total!, outputTokens: value.usage.outputTokens.total!, cachedInputTokens: value.usage.inputTokens.cacheRead ?? 0,
                    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
                    ...(imageTokens === undefined ? {} : { imageTokens }),
                    ...(value.usage.outputTokens.reasoning === undefined ? {} : { reasoningTokens: value.usage.outputTokens.reasoning }) } : undefined });
                finished = true;
              }
              if (value.type === "error") throw new Error("Upstream stream failed");
              controller.enqueue(value);
              return;
              }
            } catch {
              try { await reader.cancel(); if (!finished) await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId, error: identityFailed ? "identity_failed" : "stream_failed" }); await event(); await trace(); }
              finally { end(); controller.error(new Error("本次回复中断，已保留可核验用量，请稍后重试。")); }
            }
          },
          async cancel(reason) {
            try { await reader.cancel(reason); if (!finished) await finishModelCall({ id: call!.id, provider: providerId, model: actualModel, gatewayRequestId, error: "cancelled" }); await event(); await trace(); }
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
    delivery ??= markRunDelivered(input.runId);
    await delivery;
  } };
}
