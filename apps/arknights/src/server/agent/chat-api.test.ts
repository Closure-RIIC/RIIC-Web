import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";
import { defaultRatePolicy } from "../billing/rate-policy.ts";
import { defaultModelPolicy } from "./model-policy.ts";
import { agentRequestBodyLimit } from "../../agent-image-limits.ts";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(specifier, context, next) {
  return specifier === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(specifier, context);
} });

test("chat API validates model selection while preserving the authenticated gateway boundary", async t => {
  const originalEnv = { ...process.env };
  t.after(() => { process.env = originalEnv; });
  for (const key of Object.keys(process.env)) if (key.startsWith("AGENT_LLM_")) delete process.env[key];
  let automatic = true;
  let allowed = true;
  let sameOrigin = true;
  let balance = 1;
  let configuredRates = true;
  const models = { id: "models:1", policy: defaultModelPolicy() };
  let bodyReadLimit = 0;
  let policyReads = 0;
  let rates = { id: "rates:test-1", policy: defaultRatePolicy("1.5") };
  const admissions: Array<{ body: Record<string, unknown>; rates: typeof rates; direct: { model: string; selection: Record<string, unknown> } | undefined }> = [];
  const calls: string[] = [];
  class PublicApiError extends Error {
    code: string;
    constructor(code: string, options?: { message?: string }) {
      super(options?.message ?? code);
      this.code = code;
    }
  }
  const mocks: Array<[string | URL, Record<string, unknown>]> = [
    [new URL("./cloud.ts", import.meta.url), { agentScope: async () => ["user", "arknights", "official", "role"] }],
    [new URL("./cloud-store.ts", import.meta.url), { scopeId: () => "current-scope" }],
    ["node:fs/promises", { appendFile: async () => {} }],
    [new URL("../../../../../packages/platform-server/src/api-contract.ts", import.meta.url), {
      PublicApiError,
      createRequestId: () => "chat-model-test",
      assertSameOrigin: () => { if (!sameOrigin) throw new PublicApiError("AIC-AUTH-2002"); },
      enforceRateLimit: () => { calls.push("rate"); },
      readJsonBody: (request: Request, limit: number) => { bodyReadLimit = limit; return request.json(); },
      successResponse: (data: unknown) => Response.json({ success: true, data }),
      failureResponse: (error: Error) => Response.json({
        success: false,
        error: { code: error instanceof PublicApiError ? error.code : "AIC-SYS-5000", message: error.message },
      }, { status: error instanceof PublicApiError
        ? error.code === "AIC-BILLING-4101" ? 402 : error.code.startsWith("AIC-AUTH-") ? 403 : 400
        : 500 }),
    }],
    [new URL("../auth/feature-access.ts", import.meta.url), {
      requireFeatureSession: async () => {
        if (!allowed) throw new PublicApiError("AIC-AUTH-2009");
        return { user: { id: "test-admin" } };
      },
    }],
    [new URL("../billing/service.ts", import.meta.url), {
      getWallet: async () => ({ totalPoints: balance }),
    }],
    [new URL("./gateway-runtime.ts", import.meta.url), {
      agentGatewayEnabled: () => automatic,
      gatewaySettings: () => ({ model: "group/riic-agent" }),
    }],
    [new URL("./model-catalog.ts", import.meta.url), {
      configuredAgentChoices: () => [{id:"deepseek",label:"DeepSeek Flash",vision:false,available:true},{id:"glm",label:"GLM-5.3 Flash",vision:false,available:true},{id:"gpt",label:"GPT-6.1 Sol",vision:true,available:false,reason:"disabled"}],
    }],
    [new URL("./gateway-chat.ts", import.meta.url), {
      gatewayChat: async (_request: Request, userId: string, ...args: unknown[]) => {
        assert.equal(userId, "test-admin");
        assert.equal((args[4] as { models: unknown }).models, models, "admission passes its policy snapshot through to the gateway");
        const direct = args[5] as (typeof admissions)[number]["direct"];
        admissions.push({ body: args[1] as Record<string, unknown>, rates: (args[4] as { rates: typeof rates }).rates, direct });
        calls.push(direct ? `direct:${direct.model}` : "gateway");
        return Response.json({ mode: direct ? "direct" : "gateway" });
      },
    }],
    [new URL("./llm.ts", import.meta.url), { getAgentModel: (settings: { provider: string }) => settings.provider }],
    [new URL("./stream-policy.ts", import.meta.url), {
      createAgentStreamPolicy: () => ({ options: {}, transform: new TransformStream() }),
    }],
    [new URL("./persona.ts", import.meta.url), { buildAgentSystemPrompt: async () => "test" }],
    [new URL("./persona-catalog.ts", import.meta.url), {
      listBuiltinAgentPersonas: async () => [], resolveAgentPersonaContent: async () => undefined,
    }],
    [new URL("./plan-artifact.ts", import.meta.url), { getAgentPlanArtifact: async () => { throw new Error("Unexpected schedule lookup"); } }],
    [new URL("./tools.ts", import.meta.url), { buildAgentTools: () => ({ "core-lookup": () => ({}) }) }],
    [new URL("../billing/agent-accounting.ts", import.meta.url), {
      AgentAccountingError: class extends Error {},
      activeAgentPolicies: async () => { policyReads++; if (!configuredRates) throw new Error("Pricing not configured"); return { rates: structuredClone(rates), models }; },
    }],
    [new URL("./filter-policy.ts", import.meta.url), { AgentFilterError: class extends Error {} }],
    [new URL("./message-history.ts", import.meta.url), {
      AgentHistoryError: class extends Error {}, prepareAgentHistory: async (messages: unknown) => messages,
    }],
    [new URL("./answer-boundary.ts", import.meta.url), { withAgentAnswerBoundary: (model: unknown) => model }],
    [new URL("./resources.ts", import.meta.url), { activeAgentResources: async () => null }],
    [new URL("../../agent-page-context.ts", import.meta.url), {
      agentPageContextPrompt: () => "", normalizeAgentPageContext: () => null,
    }],
  ];
  for (const [specifier, namedExports] of mocks) await t.mock.module(specifier, { namedExports });
  const { GET, POST } = await import("../../app/api/agent/chat/route.ts");
  const post = (model?: unknown, extra: Record<string, unknown> = {}) => POST(new Request("https://riic.test/api/agent/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, conversationId: "test-conversation", attemptId: "test-attempt-0001",
      messages: [{ id: "question", role: "user", parts: [{ type: "text", text: "hello" }] }],
      ...extra,
    }),
  }));

  await t.test("gateway exposes choices and accepts the legacy omitted selection", async () => {
    const metadata = await (await GET(new Request("https://riic.test/api/agent/chat"))).json();
    assert.equal(metadata.data.enabled, true);
    assert.equal(metadata.data.automatic, false);
    assert.equal(metadata.data.defaultModel, "deepseek");
    assert.equal(metadata.data.provider, null);
    assert.equal(metadata.data.models.length, 3);
    assert.equal(metadata.data.models[2].available, false);
    calls.length = 0;
    const response = await post(metadata.data.provider);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { mode: "gateway" });
    assert.deepEqual(calls, ["rate", "gateway"]);
  });

  await t.test("gateway validates stable model IDs, including retries", async () => {
    for (const model of [undefined, "deepseek", "glm", "gpt"]) {
      calls.length = 0;
      const response = await post(model, { attemptId: "test-retry-attempt-0002" });
      assert.equal(response.status, 200);
      assert.deepEqual(calls, ["rate", "gateway"]);
    }
  });

  await t.test("transport allowance uses the enabled admin limits and one policy read", async () => {
    const gpt = models.policy.models[2];
    const original = { ...gpt };
    try {
      Object.assign(gpt, { enabled: true, maxImages: 8, maxImageBytes: 10 * 1024 * 1024, maxImagePixels: 32_000_000 });
      policyReads = 0;
      assert.equal((await post("gpt")).status, 200);
      assert.equal(policyReads, 1);
      assert.equal(bodyReadLimit, agentRequestBodyLimit(gpt));
      assert.ok(bodyReadLimit > 8 * 10 * 1024 * 1024 * 4 / 3);
      gpt.enabled = false;
      assert.equal((await post("deepseek")).status, 200);
      assert.equal(bodyReadLimit, agentRequestBodyLimit());
    } finally { Object.assign(gpt, original); }
  });

  await t.test("gateway rejects arbitrary models and image modes before routing", async () => {
    for (const model of ["group/riic-agent", "stale-model", {}, 42]) assert.equal((await post(model)).status,400);
    assert.equal((await post("deepseek", {images:"forged"})).status,400);
  });

  await t.test("local and cloud clients cannot submit a stale account or role to the model", async () => {
    calls.length = 0;
    assert.equal((await post("deepseek", { expectedScope: "old-scope" })).status, 400);
    assert.equal((await post("deepseek", { scope: { gameId: "arknights", serverId: "official", roleId: "other" } })).status, 400);
    assert.ok(!calls.includes("gateway"));
    assert.equal((await post("deepseek", { expectedScope: "current-scope" })).status, 200);
  });

  await t.test("the public thread, model, attempt and deep mode map to the same gateway admission", async () => {
    const response = await post(undefined, {
      conversationId: undefined, attemptId: undefined, threadId: "contract-thread",
      idempotencyKey: "contract-attempt-0001", modelId: "glm", mode: "deep",
    });
    assert.equal(response.status, 200);
    const { body } = admissions.at(-1)!;
    assert.equal(body.conversationId, "contract-thread");
    assert.equal(body.attemptId, "contract-attempt-0001");
    assert.equal(body.model, "glm");
    assert.equal(body.deepPlan, true);
    assert.equal((await post("deepseek", { mode: "unknown" })).status, 400);
  });

  await t.test("gateway requests still require access, credit, origin and valid messages", async () => {
    calls.length = 0;
    allowed = false;
    assert.equal((await post(null)).status, 403);
    allowed = true;
    balance = 0;
    assert.equal((await post(null)).status, 402);
    balance = 1;
    sameOrigin = false;
    assert.equal((await post(null)).status, 403);
    sameOrigin = true;
    assert.equal((await post(null, { messages: [] })).status, 400);
    assert.equal((await post(null, { pageContext: { invalid: true } })).status, 400);
    assert.ok(!calls.includes("gateway"));
  });

  await t.test("direct mode rejects unsupported model selections", async () => {
    automatic = false;
    for (const model of [null, "group/riic-agent", "stale-model", 42, {}]) {
      calls.length = 0;
      const response = await post(model);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "AIC-REQ-1001");
      assert.deepEqual(calls, ["rate"]);
    }
  });

  await t.test("direct mode still requires credentials and selects the configured provider", async () => {
    assert.equal((await post("deepseek")).status, 503);
    process.env.AGENT_LLM_PROVIDER = "deepseek";
    process.env.AGENT_LLM_DEEPSEEK_API_KEY = "test-deepseek-key";
    process.env.AGENT_LLM_GLM_API_KEY = "test-glm-key";
    process.env.AGENT_LLM_DEEPSEEK_MODEL = "deepseek-v4.1-flash";
    process.env.AGENT_LLM_GLM_MODEL = "glm-5.3-flash";
    for (const model of [undefined, "deepseek", "glm"]) {
      calls.length = 0;
      const response = await post(model);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { mode: "direct" });
      assert.deepEqual(calls, ["rate", `direct:${model ?? "deepseek"}`]);
    }
  });

  await t.test("legacy direct chat needs no conversation ID unless it sends a plan reference", async () => {
    calls.length = 0;
    for (const planArtifactIds of [undefined, []]) {
      assert.equal((await post("deepseek", { conversationId: undefined, planArtifactIds })).status, 200);
    }
    assert.deepEqual(calls, ["rate", "direct:deepseek", "rate", "direct:deepseek"]);
    calls.length = 0;
    const response = await post("deepseek", { conversationId: undefined, planArtifactIds: ["11111111-2222-4333-8444-555555555555"] });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "AIC-REQ-1001");
    assert.deepEqual(calls, ["rate"]);
  });

  await t.test("direct admission freezes the published rates before provider execution", async () => {
    const first = rates;
    assert.equal((await post("deepseek")).status, 200);
    const admitted = admissions.at(-1)!;
    rates = { id: "rates:test-2", policy: { ...rates.policy, markup: "2" } };
    assert.equal(admitted.rates.id, first.id);
    assert.equal(admitted.rates.policy.markup, "1.5");
    assert.equal((await post("deepseek")).status, 200);
    assert.equal(admissions.at(-1)!.rates.id, rates.id);
    assert.equal(admissions.at(-1)!.rates.policy.markup, "2");
  });

  await t.test("direct ordinary, cloud and planning requests share the guarded gateway", async () => {
    for (const extra of [{}, { cloudVersion: 0 }, { deepPlan: true }, { planChoice: "choice:test" }]) {
      assert.equal((await post("glm", extra)).status, 200);
      const { body, direct } = admissions.at(-1)!;
      assert.equal(body.conversationId, "test-conversation");
      assert.equal(body.attemptId, "test-attempt-0001");
      assert.equal(direct!.model, "glm");
      assert.equal(direct!.selection.model, "glm-5.3-flash");
      assert.equal(direct!.selection.provider, "riic-glm");
      assert.equal(direct!.selection.vision, false);
      assert.equal(direct!.selection.maxImages, 0);
      for (const [key, value] of Object.entries(extra)) assert.equal(body[key], value);
    }
  });

  await t.test("legacy direct admission synthesizes only missing request identifiers", async () => {
    assert.equal((await post("deepseek", { conversationId: undefined, attemptId: undefined })).status, 200);
    assert.equal(admissions.at(-1)!.body.conversationId, "chat-model-test");
    assert.equal(admissions.at(-1)!.body.attemptId, "chat-model-test");
    assert.equal((await post("deepseek", { conversationId: undefined, id: "old-conversation" })).status, 200);
    assert.equal(admissions.at(-1)!.body.conversationId, "old-conversation");
    assert.equal(admissions.at(-1)!.body.attemptId, "test-attempt-0001");
  });

  await t.test("missing policy and an unpriced model stop before the upstream request", async () => {
    calls.length = 0;
    configuredRates = false;
    assert.notEqual((await post("deepseek")).status, 200);
    configuredRates = true;
    process.env.AGENT_LLM_DEEPSEEK_MODEL = "deepseek-unpriced";
    assert.notEqual((await post("deepseek")).status, 200);
    process.env.AGENT_LLM_DEEPSEEK_MODEL = "deepseek-v4.1-flash";
    assert.ok(!calls.some(call => call.startsWith("direct:")));
  });
});
