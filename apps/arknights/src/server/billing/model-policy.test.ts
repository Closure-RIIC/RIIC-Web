import assert from "node:assert/strict";
import test from "node:test";
import {
  adminModelDirectory,
  configuredAgentChoices,
  defaultModelPolicy,
  parseModelPolicy,
  reservedInputTokens,
  canAcceptImages,
  selectAgentModel,
} from "./model-policy.ts";
import { defaultRatePolicy } from "./rate-policy.ts";

test("model policies preserve per-image reservations and normalize historical shared limits", () => {
  const policy = defaultModelPolicy();
  assert.equal(policy.defaultModel, "deepseek");
  assert.deepEqual(policy.models.map(m => m.id), ["deepseek", "glm", "gpt"]);
  assert.equal(policy.models.find(m => m.id === "gpt")?.enabled, false);
  assert.equal(policy.models.find(m => m.id === "deepseek")?.maxImages, 0);
  assert.ok((policy.models.find(m => m.id === "gpt")?.maxImages ?? 0) > 0);

  // Legacy DB rows with imageTokensPerImage / imageBudgetMode normalize cleanly on read
  const legacySnapshot = structuredClone(policy) as Record<string, unknown>;
  (legacySnapshot.models as Array<Record<string, unknown>>)[2].imageTokensPerImage = 12000;
  (legacySnapshot.models as Array<Record<string, unknown>>)[2].imageBudgetMode = "per-image";
  const parsed = parseModelPolicy(legacySnapshot);
  assert.equal(parsed.models[2].imageTokensPerImage, 12000);
  assert.equal(reservedInputTokens(parsed.models[2], 100, 2), 100 + 8192 + 24000);
  (legacySnapshot.models as Array<Record<string, unknown>>)[2].imageBudgetMode = "shared-input-limit";
  assert.equal(parseModelPolicy(legacySnapshot).models[2].imageTokensPerImage, 8192);
  assert.equal(reservedInputTokens(policy.models[2], 100, 2), 100 + 8192 * 3);
  for (const disabled of [{ maxImages: 0 }, { imageTokensPerImage: 0 }]) {
    const entry = { ...policy.models[2], ...disabled };
    assert.equal(canAcceptImages(entry), false);
    assert.throws(() => reservedInputTokens(entry, 0, 1));
    assert.equal(reservedInputTokens(entry, 1, 0), 8193);
  }
  assert.equal("imageBudgetMode" in parsed.models[2], false);
  assert.equal(parsed.models[2].maxOutputTokens, 16384);

  // Custom maxOutputTokens validated
  const custom = structuredClone(policy);
  custom.models[0].maxOutputTokens = 32768;
  assert.equal(parseModelPolicy(custom).models[0].maxOutputTokens, 32768);
  custom.models[0].maxOutputTokens = 100;
  assert.throws(() => parseModelPolicy(custom), /Invalid maxOutputTokens/);

  // Text models cannot accept images; default model must remain enabled
  const badVision = structuredClone(policy);
  badVision.models[0].maxImages = 1;
  assert.throws(() => parseModelPolicy(badVision), /Text model cannot accept images/);

  const disabledDefault = structuredClone(policy);
  disabledDefault.models[0].enabled = false;
  assert.throws(() => parseModelPolicy(disabledDefault), /Default model must be enabled/);
});

test("configuredAgentChoices and selectAgentModel enforce route and rate availability without image_budget_missing", () => {
  const prevModels = process.env.AGENT_GATEWAY_MODELS;
  try {
    process.env.AGENT_GATEWAY_MODELS = "deepseek,glm,gpt";
    const rates = defaultRatePolicy("1.2");
    const policy = defaultModelPolicy();
    policy.models[2].enabled = true;

    // GPT enabled + route configured, but rate missing
    const withoutGptRate = configuredAgentChoices(policy, rates);
    assert.equal(withoutGptRate.find(c => c.id === "deepseek")?.available, true);
    assert.equal(withoutGptRate.find(c => c.id === "glm")?.available, true);
    assert.equal(withoutGptRate.find(c => c.id === "gpt")?.available, false);
    assert.equal(withoutGptRate.find(c => c.id === "gpt")?.reason, "rate_missing");

    // Add GPT rate -> available immediately
    const fullRates = {
      ...rates,
      models: [
        ...rates.models,
        { provider: "riic-gpt", model: "gpt-6.1-sol", currency: "USD" as const, exchangeRate: "7", input: "5", cachedInput: "1", output: "15" },
      ],
    };
    const withGptRate = configuredAgentChoices(policy, fullRates);
    assert.equal(withGptRate.find(c => c.id === "gpt")?.available, true);

    const selected = selectAgentModel("gpt", { id: "models:2", policy }, fullRates);
    assert.equal(selected.id, "gpt");
    assert.equal(selected.provider, "riic-gpt");
    assert.equal(selected.protocol, "responses");
    assert.equal(selected.maxOutputTokens, 16384);
    assert.equal(selected.gatewayModel, "riic-gpt/gpt-6.1-sol");

    const dir = adminModelDirectory([{ kind: "rates", status: "active", payload: fullRates }]);
    assert.equal(dir.length, 4);
    assert.ok(dir.every(entry => entry.rateConfigured));
  } finally {
    if (prevModels === undefined) delete process.env.AGENT_GATEWAY_MODELS;
    else process.env.AGENT_GATEWAY_MODELS = prevModels;
  }
});
