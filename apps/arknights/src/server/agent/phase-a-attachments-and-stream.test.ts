import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { tool, type UIMessage, type UIMessageChunk } from "ai";
import { z } from "zod";
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";

import {
  MAX_AGENT_ATTACHMENT_BYTES,
  resolveAttachmentMediaType,
} from "../../agent-attachments.ts";
import {
  createInlineThinkingFilter,
  sanitizeAssistantTextParts,
} from "../../agent-answer.ts";
import {
  AGENT_BUDGET_LIMIT,
  AGENT_CONTINUATION_BUDGET,
  AGENT_INCOMPLETE_ANSWER,
  AGENT_INSUFFICIENT_POINTS,
  AGENT_STEP_LIMIT,
  AGENT_USAGE_PENDING,
} from "../../agent-chat-errors.ts";
import { agentRequestMessages } from "../../agent-chat-transport.ts";
import { restoreAgentMessages } from "../../agent-history.ts";
import { buildAgentDisplayTurns, hasIncompleteAgentAnswer } from "../../agent-response-layout.ts";
import {
  AgentAttachmentError,
  decodeCanonicalBase64,
  extractPlainTextAttachment,
  normalizeImageAttachment,
  processInboundAttachment,
} from "./attachments.ts";
import { AgentHistoryError, prepareAgentHistory } from "./message-history.ts";
import { DEFAULT_AGENT_SYSTEM_PROMPT } from "./persona.ts";
import { createContinuableAgentAnswerBoundary } from "./answer-boundary.ts";
import { compileFilterPolicy, createFilteredTextBuffer } from "./filter-policy.ts";
import { createAgentStreamPolicy } from "./stream-policy.ts";
import { AGENT_MAX_OUTPUT_TOKENS } from "@riic/agent-core/gateway/execution-limits";
import { modelCallBudget } from "@riic/agent-core/billing-guard/model-budget";
import { DEFAULT_IMAGE_TOKEN_RESERVATION } from "../../agent-image-limits.ts";
import { defaultModelPolicy, type AgentModelSelection } from "./model-policy.ts";
import { createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import {
  budgetPoints,
  defaultRatePolicy,
  fitModelCallBudget,
  validateMeasuredUsage,
} from "../billing/rate-policy.ts";

const selection: AgentModelSelection = {
  ...defaultModelPolicy().models[2], enabled: true, vision: true, policyVersion: "models:1",
  provider: "riic-gpt", model: "gpt-6.1-sol", protocol: "chat", upstreamProtocol: "responses",
};

function makeMockLanguageModel(
  responder: (options: LanguageModelV4CallOptions, callIndex: number) => LanguageModelV4StreamPart[],
): LanguageModelV4 {
  let callIndex = 0;
  return {
    specificationVersion: "v4",
    provider: "mock-provider",
    modelId: "mock-model",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("not used");
    },
    async doStream(options) {
      const parts = responder(options, callIndex++);
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}

function usageFinish(reason: "stop" | "length" | "tool-calls"): LanguageModelV4StreamPart {
  return {
    type: "finish",
    finishReason: { unified: reason, raw: reason },
    usage: {
      inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 50, text: 50, reasoning: 0 },
    },
  };
}

async function readAllChunks(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const chunks: UIMessageChunk[] = [];
  const reader = stream.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

test("agent-attachments allows supported images and text files only", () => {
  assert.equal(resolveAttachmentMediaType("shot.PNG", ""), "image/png");
  assert.equal(resolveAttachmentMediaType("photo.jpg", "image/jpg"), "image/jpeg");
  assert.equal(resolveAttachmentMediaType("clip.webp", "application/octet-stream"), "image/webp");
  assert.equal(resolveAttachmentMediaType("notes.md", ""), "text/markdown");
  assert.equal(resolveAttachmentMediaType("plan.json", "application/json"), "application/json");
  assert.equal(resolveAttachmentMediaType("table.csv", "application/vnd.ms-excel"), "text/csv");
  assert.equal(resolveAttachmentMediaType("report.docx", ""), null);
  assert.equal(resolveAttachmentMediaType(undefined, "image/png"), "image/png");

  assert.equal(resolveAttachmentMediaType("old.doc", "application/msword"), null);
  assert.equal(resolveAttachmentMediaType("sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"), null);
  assert.equal(resolveAttachmentMediaType("doc.pdf", "application/pdf"), null);
});

test("Base64 stays canonical at the attachment size limit", () => {
  const limit = MAX_AGENT_ATTACHMENT_BYTES;
  const exact = Buffer.alloc(limit, 0xfb);
  assert.deepEqual(decodeCanonicalBase64(exact.toString("base64"), limit), exact);
  assert.throws(() => decodeCanonicalBase64(Buffer.alloc(limit + 1).toString("base64"), limit), /附件过大/);
  // Node's decoder accepts whitespace, missing padding, URL-safe characters and nonzero pad bits.
  for (const invalid of ["QQ= =", "QQ", "QQ===", "-_8=", "QR==", "QQ==\n"]) {
    assert.throws(() => decodeCanonicalBase64(invalid, limit), AgentAttachmentError);
  }
});

test("normalizeImageAttachment resizes oversized PNG, strips EXIF, and rejects spoofed/animated/pixel-bomb images", async () => {
  const bigPng = await sharp({
    create: { width: 3000, height: 1500, channels: 3, background: { r: 30, g: 120, b: 200 } },
  })
    .withMetadata({ exif: { IFD0: { ImageDescription: "secret-exif-note" } } })
    .png()
    .toBuffer();

  const normalized = await normalizeImageAttachment(bigPng, "image/png");
  assert.equal(normalized.mediaType, "image/png");
  const outBuf = Buffer.from(normalized.url.slice("data:image/png;base64,".length), "base64");
  const outMeta = await sharp(outBuf).metadata();
  assert.equal(outMeta.width, 2048);
  assert.equal(outMeta.height, 1024);
  assert.equal(outMeta.exif, undefined);

  // Format spoofing: JPEG payload declared as image/png
  const realJpeg = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 0, b: 0 } },
  }).jpeg().toBuffer();
  await assert.rejects(normalizeImageAttachment(realJpeg, "image/png"), AgentAttachmentError);

  // Animated WebP (2 pages) must be rejected
  const frame1 = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  const frame2 = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } } }).png().toBuffer();
  const animatedWebp = await sharp([frame1, frame2], { join: { animated: true } }).webp().toBuffer();
  await assert.rejects(normalizeImageAttachment(animatedWebp, "image/webp"), AgentAttachmentError);

  // Pixel bomb (> 16 MP): 5000 x 4000 = 20 MP
  const pixelBomb = await sharp({
    create: { width: 5000, height: 4000, channels: 3, background: { r: 0, g: 0, b: 0 } },
  }).png({ compressionLevel: 9 }).toBuffer();
  await assert.rejects(normalizeImageAttachment(pixelBomb, "image/png"), AgentAttachmentError);
});

test("extractPlainTextAttachment decodes UTF-8 and rejects NUL and invalid bytes", () => {
  assert.equal(extractPlainTextAttachment(Buffer.from("\uFEFF你好基建\n第二行", "utf8")), "你好基建\n第二行");
  assert.throws(() => extractPlainTextAttachment(Buffer.from([0x61, 0x00, 0x62])), AgentAttachmentError);
  assert.throws(() => extractPlainTextAttachment(Buffer.from([0xff, 0xfe, 0xfd])), AgentAttachmentError);
});

test("prepareAgentHistory filters text in a mixed upload, rejects a fifth file, and strips thinking", async () => {
  const png = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 20, b: 30 } },
  }).png().toBuffer();
  const checkedStages: Array<{ stage: string; text: string }> = [];
  const check = async (text: string, stage: string) => {
    checkedStages.push({ stage, text });
    if (text.includes("BLOCKED_WORD")) throw new Error("blocked");
  };

  const messages: UIMessage[] = [
    {
      id: "u1",
      role: "user",
      parts: [
        { type: "text", text: "请看这几个附件" },
        { type: "file", mediaType: "image/png", filename: "a.png", url: `data:image/png;base64,${png.toString("base64")}` },
        { type: "file", mediaType: "text/markdown", filename: "b.md", url: `data:text/markdown;base64,${Buffer.from("# 标题", "utf8").toString("base64")}` },
        { type: "file", mediaType: "text/plain", filename: "c.txt", url: `data:text/plain;base64,${Buffer.from("基建排班备忘录").toString("base64")}` },
        { type: "file", mediaType: "text/csv", filename: "d.csv", url: `data:text/csv;base64,${Buffer.from("a,b\n1,2", "utf8").toString("base64")}` },
      ],
    },
    {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "text", text: "<think>hidden</think>可见答复" },
      ],
    },
    {
      id: "u2",
      role: "user",
      parts: [{ type: "text", text: "继续分析" }],
    },
  ];

  const prepared = await prepareAgentHistory(messages, check, { selection });
  assert.equal(prepared.length, 3);
  assert.equal(prepared[0].parts.filter(p => p.type === "file").length, 1);
  const extractedTexts = prepared[0].parts.filter(p => p.type === "text").map(p => p.text);
  assert.ok(extractedTexts.some(t => t.includes("[附件: c.txt]\n基建排班备忘录")));
  assert.ok(checkedStages.some(item => item.stage === "attachment" && item.text.includes("基建排班备忘录")));
  assert.equal((prepared[1].parts[0] as { text: string }).text, "可见答复");

  // 5th attachment rejected
  const fiveFiles: UIMessage[] = [{
    id: "u5",
    role: "user",
    parts: Array.from({ length: 5 }, (_, idx) => ({
      type: "file" as const,
      mediaType: "text/plain",
      filename: `${idx}.txt`,
      url: `data:text/plain;base64,${Buffer.from("hi").toString("base64")}`,
    })),
  }];
  await assert.rejects(prepareAgentHistory(fiveFiles, check), AgentHistoryError);

  await assert.rejects(
    prepareAgentHistory([{
      id: "ub",
      role: "user",
      parts: [{ type: "file", mediaType: "text/plain", filename: "bad.txt", url: `data:text/plain;base64,${Buffer.from("BLOCKED_WORD").toString("base64")}` }],
    }], check),
    /blocked/,
  );

  // The data URL must match an allowed MIME type exactly, with canonical Base64.
  for (const [mediaType, url] of [
    ["text/plain", "data:text/plain;base64,QQ= ="],
    ["text/plain", "data:text/csv;base64,QQ=="],
    ["text/plain", "data:text/plain;charset=utf-8;base64,QQ=="],
    ["application/pdf", "data:application/pdf;base64,QQ=="],
  ]) {
    await assert.rejects(processInboundAttachment({ mediaType, url }), AgentAttachmentError);
  }

  // Persona prompt allows reading screenshots
  assert.doesNotMatch(DEFAULT_AGENT_SYSTEM_PROMPT, /当前没有识别工具/);
  assert.match(DEFAULT_AGENT_SYSTEM_PROMPT, /直接阅读用户随消息上传的图片/);
});

test("rate-policy decouples image base64 from text byte limit, preserves tool JSON weight, and fits continuation budgets", () => {
  const policy = defaultRatePolicy("1.2");
  policy.models.push({ ...policy.models[1], provider: selection.provider, model: selection.model });
  const largeBase64Image = "A".repeat(1_500_000);
  const budget = modelCallBudget(selection, {
    prompt: [
      {
        role: "user",
        content: [
          { type: "text", text: "看看这张公招截图" },
          { type: "file", mediaType: "image/png", data: { type: "data", data: largeBase64Image } },
        ],
      },
    ],
    tools: [],
    maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS,
  });

  // 1.5 MB image did NOT trip 512 KB text limit and added 8192 image tokens rather than 1.5M
  assert.ok(budget.inputTokens < 20_000, `expected decoupled inputTokens < 20000, got ${budget.inputTokens}`);
  assert.ok(budget.inputTokens >= 8_192 + DEFAULT_IMAGE_TOKEN_RESERVATION);
  assert.equal(budget.maxOutputTokens, AGENT_MAX_OUTPUT_TOKENS);

  const pts = budgetPoints(policy, budget);
  assert.ok(pts > 0 && pts < 5, `reasonable reservation points, got ${pts}`);

  // Tool output JSON containing { type: "file", data: ... } is NOT redacted
  assert.throws(() => modelCallBudget(selection, {
    prompt: [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "read",
            output: { type: "json", value: { type: "file", mediaType: "image/png", data: "B".repeat(600_000) } },
          },
        ],
      },
    ],
  }), /budget limits/);

  // fitModelCallBudget trims output tokens monotonically to fit remaining continuation budget
  const fullPts = budgetPoints(policy, { ...budget, inputTokens: 10_000 });
  const halfCap = Number((fullPts / 2).toFixed(4));
  const fitted = fitModelCallBudget(policy, { ...budget, inputTokens: 10_000 }, halfCap);
  assert.ok(fitted);
  assert.ok(fitted.maxOutputTokens > 0 && fitted.maxOutputTokens < AGENT_MAX_OUTPUT_TOKENS);
  assert.ok(fitted.points <= halfCap);
  assert.equal(fitModelCallBudget(policy, { ...budget, inputTokens: 10_000 }, 0), undefined);

  // validateMeasuredUsage guards int4 & cache bounds
  assert.throws(() => validateMeasuredUsage({ inputTokens: 2_147_483_648, outputTokens: 1, cachedInputTokens: 0 }));
  assert.throws(() => validateMeasuredUsage({ inputTokens: 100, outputTokens: 1, cachedInputTokens: 101 }));
});

test("inline thinking filter, history restore, layout, and transport preserve incomplete answers without resending them", () => {
  const filter = createInlineThinkingFilter();
  assert.equal(filter("前文<thi"), "前文");
  assert.equal(filter("nk>内部思考</thi"), "");
  assert.equal(filter("nk>正文"), "正文");

  const sanitized = sanitizeAssistantTextParts([
    { type: "text", text: "<think>未闭合" },
    { type: "step-start" },
    { type: "text", text: "新步骤正文" },
  ]);
  assert.deepEqual(sanitized, ["", null, "新步骤正文"]);

  const incompleteMsg: UIMessage = {
    id: "a-empty",
    role: "assistant",
    metadata: { answerStatus: "incomplete" },
    parts: [{ type: "text", text: "<think>only thinking</think>", state: "streaming" }],
  };
  const restored = restoreAgentMessages([
    { id: "u1", role: "user", parts: [{ type: "text", text: "你好" }] },
    incompleteMsg,
  ]);
  assert.equal(restored.length, 2);
  assert.equal(hasIncompleteAgentAnswer(restored[1]), true);
  assert.equal(restored[1].parts.length, 0);

  const turns = buildAgentDisplayTurns(restored, false);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].kind, "response");

  // Follow-up request omits the incomplete empty assistant message
  const outbound = agentRequestMessages(restored);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].role, "user");
});

test("answer-boundary supports >64k single-path output and filter-policy sliding window handles cross-chunk redaction & allowPrefix", async () => {
  const longText = "中".repeat(70_000);
  const { model } = createContinuableAgentAnswerBoundary(makeMockLanguageModel(() => [
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: longText },
    { type: "text-end", id: "t1" },
    usageFinish("stop"),
  ]));
  const result = await model.doStream({ prompt: [] } as LanguageModelV4CallOptions);
  const reader = result.stream.getReader();
  let collected = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.type === "text-delta") collected += value.delta;
  }
  assert.equal(collected.length, 70_000);

  // Only release a potential internal marker once the next segment disambiguates it.
  const boundary = createContinuableAgentAnswerBoundary(makeMockLanguageModel((_, idx) => (
    idx === 0
      ? [
          { type: "text-start", id: "c1" },
          { type: "text-delta", id: "c1", delta: "正常前文[sys" },
          { type: "text-end", id: "c1" },
          usageFinish("length"),
        ]
      : [
          { type: "text-start", id: "c2" },
          { type: "text-delta", id: "c2", delta: "tem_note]安全续写" },
          { type: "text-end", id: "c2" },
          usageFinish("stop"),
        ]
  )));
  let seg1 = "";
  const r1 = (await boundary.model.doStream({ prompt: [] } as LanguageModelV4CallOptions)).stream.getReader();
  while (true) {
    const { value, done } = await r1.read();
    if (done) break;
    if (value.type === "text-delta") seg1 += value.delta;
  }
  assert.equal(seg1, "正常前文");
  assert.equal(boundary.continueFromTail(), "[sys");
  let seg2 = "";
  const r2 = (await boundary.model.doStream({ prompt: [] } as LanguageModelV4CallOptions)).stream.getReader();
  while (true) {
    const { value, done } = await r2.read();
    if (done) break;
    if (value.type === "text-delta") seg2 += value.delta;
  }
  assert.equal(seg2, "[system_note]安全续写");
  assert.equal(seg1 + seg2, "正常前文[system_note]安全续写");

  // Sliding window with allowPrefix lookbehind
  const compiled = compileFilterPolicy({
    rules: [{ id: "r1", text: "badword", kind: "word", enabled: true }],
    allow: ["goodbadword"],
  });
  const hits: string[] = [];
  const buf = createFilteredTextBuffer(compiled, ids => hits.push(...ids));
  const p1 = buf.push("a".repeat(2500) + "good");
  const p2 = buf.push("badword and bad");
  const p3 = buf.push("word!", true);
  const full = p1 + p2 + p3;
  assert.ok(full.includes("goodbadword"), "allow phrase spanning chunk boundary preserved");
  assert.ok(full.includes("and ***!"), "disallowed word spanning chunk boundary redacted");
  assert.deepEqual(hits, ["r1"]);

  // Stream policy error mapping
  const sp = createAgentStreamPolicy(new AbortController().signal);
  const accErr = (code: string) => Object.assign(new Error("err"), { name: "AgentAccountingError", code });
  assert.equal(sp.errorText(accErr("insufficient_points")), AGENT_INSUFFICIENT_POINTS);
  assert.equal(sp.errorText(accErr("continuation_budget")), AGENT_CONTINUATION_BUDGET);
  assert.equal(sp.errorText(accErr("usage_pending")), AGENT_USAGE_PENDING);
  assert.equal(sp.errorText(accErr("budget_limit")), AGENT_BUDGET_LIMIT);
});

test("createGatewayAnswerStream performs multi-segment auto-continuation, single-shot tools, cross-segment filter, and empty-reply incomplete metadata", async () => {
  const filter = compileFilterPolicy({
    rules: [{ id: "probe", text: "SECRET_TOKEN", kind: "word", enabled: true }],
    allow: [],
  });
  let toolRuns = 0;
  const tools = {
    ping: tool({
      description: "ping",
      inputSchema: z.object({}),
      execute: async () => {
        toolRuns++;
        return { ok: true, value: 42 };
      },
    }),
  };

  let enteredContinuation = 0;
  const deliveredCalls: Array<string | undefined> = [];
  const finalizedStates: string[] = [];
  const filterHits: string[] = [];
  const seenToolCounts: number[] = [];

  const mockModel = makeMockLanguageModel((options, callIndex) => {
    seenToolCounts.push(options.tools?.length ?? 0);
    if (callIndex === 0) {
      return [
        { type: "tool-call", toolCallId: "tc-1", toolName: "ping", input: "{}" },
        usageFinish("tool-calls"),
      ];
    }
    if (callIndex === 1) {
      return [
        { type: "text-start", id: "txt-1" },
        { type: "text-delta", id: "txt-1", delta: "<think>hidden</think>前半段 SECRET_" },
        { type: "text-end", id: "txt-1" },
        usageFinish("length"),
      ];
    }
    return [
      { type: "text-start", id: "txt-2" },
      { type: "text-delta", id: "txt-2", delta: "TOKEN 后半段完成。" },
      { type: "text-end", id: "txt-2" },
      usageFinish("stop"),
    ];
  });

  const stream = createGatewayAnswerStream({
    replyModel: () => ({ id: selection.id, label: selection.label }),
    signal: new AbortController().signal,
    model: mockModel,
    system: "sys",
    messages: [{ role: "user", content: "test" }],
    tools,
    enterContinuation: () => { enteredContinuation++; },
    deliver: async (toolCallId) => { deliveredCalls.push(toolCallId); },
    finalize: async (state) => { finalizedStates.push(state); },
    outputFilter: { policy: filter, record: async (ids) => { filterHits.push(...ids); } },
  });

  const chunks = await readAllChunks(stream);
  const textDeltas = chunks.filter((c): c is Extract<UIMessageChunk, { type: "text-delta" }> => c.type === "text-delta");
  const distinctTextIds = new Set(textDeltas.map(c => c.id));
  const combined = textDeltas.map(c => c.delta).join("");

  assert.equal(toolRuns, 1, "tool executes only once across continuation");
  assert.equal(enteredContinuation, 1, "enterContinuation triggered once");
  assert.deepEqual(seenToolCounts, [1, 1, 0], "continuation segment passes no tools");
  assert.equal(distinctTextIds.size, 1, "continuation shares single UI text part id");
  assert.equal(combined, "前半段 *** 后半段完成。", "cross-segment filter redacted split token and stripped think");
  assert.deepEqual(filterHits, ["probe"]);
  assert.deepEqual(finalizedStates, ["completed"]);
  assert.ok(deliveredCalls.includes("tc-1"), "tool delivery confirmed");
  assert.ok(chunks.some(c => c.type === "finish" && c.finishReason === "stop"));

  // Empty / think-only reply: never marks delivered, emits incomplete metadata, finalizes failed
  let emptyDelivered = 0;
  let emptyFinal = "";
  const emptyStream = createGatewayAnswerStream({
    replyModel: () => ({ id: selection.id, label: selection.label }),
    signal: new AbortController().signal,
    model: makeMockLanguageModel(() => [
      { type: "text-start", id: "t-empty" },
      { type: "text-delta", id: "t-empty", delta: "<think>only hidden thoughts</think>" },
      { type: "text-end", id: "t-empty" },
      usageFinish("stop"),
    ]),
    system: "sys",
    messages: [{ role: "user", content: "empty" }],
    tools: {},
    deliver: async () => { emptyDelivered++; },
    finalize: async (state) => { emptyFinal = state; },
  });
  const emptyChunks = await readAllChunks(emptyStream);
  assert.equal(emptyDelivered, 0);
  assert.equal(emptyFinal, "failed");
  const incompleteMetaIndex = emptyChunks.findIndex(c => c.type === "message-metadata" && (c.messageMetadata as { answerStatus?: string })?.answerStatus === "incomplete");
  const incompleteErrorIndex = emptyChunks.findIndex(c => c.type === "error" && c.errorText === AGENT_INCOMPLETE_ANSWER);
  assert.ok(incompleteMetaIndex >= 0, "empty reply emits incomplete message-metadata");
  assert.ok(incompleteErrorIndex > incompleteMetaIndex, "empty reply emits AGENT_INCOMPLETE_ANSWER error after metadata");

  // Step-limit reached on continuous length stops with AGENT_STEP_LIMIT
  const limitStream = createGatewayAnswerStream({
    replyModel: () => ({ id: selection.id, label: selection.label }),
    signal: new AbortController().signal,
    model: makeMockLanguageModel((_, i) => [
      { type: "text-start", id: `t-${i}` },
      { type: "text-delta", id: `t-${i}`, delta: `seg-${i} ` },
      { type: "text-end", id: `t-${i}` },
      usageFinish("length"),
    ]),
    system: "sys",
    messages: [{ role: "user", content: "long" }],
    tools: {},
    finalize: async () => {},
  });
  const limitChunks = await readAllChunks(limitStream);
  assert.ok(limitChunks.some(c => c.type === "error" && c.errorText === AGENT_STEP_LIMIT));

  // Single output filter: hidden <think> does not trip filter, cross-segment allow phrase is preserved,
  // redacted cross-segment words are not echoed back to Call 3, and empty-stop continuation succeeds.
  const allowFilter = compileFilterPolicy({
    rules: [{ id: "r-bad", text: "bad", kind: "word", enabled: true }],
    allow: ["badminton"],
  });
  const allowHits: string[] = [];
  let allowFinal = "";
  const allowStream = createGatewayAnswerStream({
    replyModel: () => ({ id: selection.id, label: selection.label }),
    signal: new AbortController().signal,
    model: makeMockLanguageModel((_, i) => (
      i === 0
        ? [
            { type: "text-start", id: "a1" },
            { type: "text-delta", id: "a1", delta: "<think>bad</think>I play bad" },
            { type: "text-end", id: "a1" },
            usageFinish("length"),
          ]
        : i === 1
          ? [
              { type: "text-start", id: "a2" },
              { type: "text-delta", id: "a2", delta: "minton." },
              { type: "text-end", id: "a2" },
              usageFinish("length"),
            ]
          : [
              { type: "text-start", id: "a3" },
              { type: "text-end", id: "a3" },
              usageFinish("stop"),
            ]
    )),
    system: "sys",
    messages: [{ role: "user", content: "sport" }],
    tools: {},
    finalize: async (state) => { allowFinal = state; },
    outputFilter: { policy: allowFilter, record: async (ids) => { allowHits.push(...ids); } },
  });
  const allowChunks = await readAllChunks(allowStream);
  assert.equal(allowChunks.filter((c): c is Extract<UIMessageChunk, { type: "text-delta" }> => c.type === "text-delta").map(c => c.delta).join(""), "I play badminton.");
  assert.deepEqual(allowHits, [], "hidden <think> and cross-segment allow phrase must not record hits");
  assert.equal(allowFinal, "completed", "empty stop on continuation after delivered text completes cleanly");

  const seenContinuationPrompts: unknown[] = [];
  const redactStream = createGatewayAnswerStream({
    replyModel: () => ({ id: selection.id, label: selection.label }),
    signal: new AbortController().signal,
    model: makeMockLanguageModel((options, i) => {
      seenContinuationPrompts.push(options.prompt);
      if (i === 0) return [{ type: "text-start", id: "r1" }, { type: "text-delta", id: "r1", delta: "x SECRET_" }, { type: "text-end", id: "r1" }, usageFinish("length")];
      if (i === 1) return [{ type: "text-start", id: "r2" }, { type: "text-delta", id: "r2", delta: "TOKEN y" }, { type: "text-end", id: "r2" }, usageFinish("length")];
      return [{ type: "text-start", id: "r3" }, { type: "text-delta", id: "r3", delta: " end" }, { type: "text-end", id: "r3" }, usageFinish("stop")];
    }),
    system: "sys",
    messages: [{ role: "user", content: "redact" }],
    tools: {},
    finalize: async () => {},
    outputFilter: { policy: filter, record: async () => {} },
  });
  const redactChunks = await readAllChunks(redactStream);
  assert.equal(redactChunks.filter((c): c is Extract<UIMessageChunk, { type: "text-delta" }> => c.type === "text-delta").map(c => c.delta).join(""), "x *** y end");
  assert.doesNotMatch(JSON.stringify(seenContinuationPrompts[2]), /SECRET_TOKEN/, "redacted cross-segment hit is not sent back to Call 3");
});
