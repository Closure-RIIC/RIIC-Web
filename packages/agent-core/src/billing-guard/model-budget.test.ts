import assert from "node:assert/strict";
import test from "node:test";
import { modelCallBudget } from "./model-budget.ts";

const route = { provider: "mock", model: "vision", maxImages: 2, vision: true, imageTokensPerImage: 1024 };
function request(bytes: number, count = 2, mediaType = "image/png") {
  const content = Array.from({ length: count }, () => ({ type: "file" as const, mediaType, data: { type: "data" as const, data: new Uint8Array(bytes) } }));
  return { prompt: [{ role: "user" as const, content }], maxOutputTokens: 800 };
}

test("each image reserves its configured cost independently of transport size", () => {
  const budget = modelCallBudget(route, request(10));
  assert.deepEqual(modelCallBudget(route, request(100000)), budget);
  const higher = modelCallBudget({ ...route, imageTokensPerImage: 2048 }, request(10));
  assert.equal(higher.inputTokens - budget.inputTokens, 2048);
  assert.equal(budget.maxOutputTokens, 800);
  assert.equal(budget.imageCount, 2);
  assert.equal(budget.imageTokensPerImage, 1024);
  assert.equal(modelCallBudget(route, request(1, 0)).imageCount, undefined);
});

test("reject unsupported files, excessive images and invalid image policies", () => {
  assert.throws(() => modelCallBudget(route, request(1, 1, "application/pdf")));
  assert.throws(() => modelCallBudget(route, request(1, 3)));
  for (const changes of [{ vision: false }, { maxImages: NaN }, { imageTokensPerImage: 0 },
    { imageTokensPerImage: 1.5 }, { imageTokensPerImage: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => modelCallBudget({ ...route, ...changes }, request(1)));
  }
});

test("file-shaped JSON in a tool schema still contributes to text budget", () => {
  const budget = (size: number) => modelCallBudget(route, {
    prompt: [],
    tools: [{ type: "function", name: "inspect", inputSchema: { type: "object",
      examples: [{ type: "file", data: "x".repeat(size) }] } }],
  });
  assert.equal(budget(101).inputTokens - budget(1).inputTokens, 100);
});
