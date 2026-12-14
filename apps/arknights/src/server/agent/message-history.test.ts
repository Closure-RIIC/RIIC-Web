import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { AgentHistoryError, prepareAgentHistory } from "./message-history.ts";

const visionSelection = {
  vision: true,
  maxImages: 4,
  maxImageBytes: 8 * 1024 * 1024,
  maxImagePixels: 16_000_000,
};

const textSelection = {
  vision: false,
  maxImages: 0,
  maxImageBytes: 0,
  maxImagePixels: 0,
};

// 1x1 transparent PNG
const ONE_PX_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("prepareAgentHistory rejects images on non-vision models unless images=exclude", async () => {
  const messages: UIMessage[] = [
    {
      id: "u1",
      role: "user",
      parts: [
        { type: "text", text: "看图" },
        { type: "file", mediaType: "image/png", url: ONE_PX_PNG },
      ],
    },
  ];
  await assert.rejects(() => prepareAgentHistory(messages, async () => {}, { selection: textSelection, images: "include" }), AgentHistoryError);

  const excluded = await prepareAgentHistory(messages, async () => {}, { selection: textSelection, images: "exclude" });
  assert.deepEqual(excluded[0].parts, [{ type: "text", text: "看图" }]);
});

test("prepareAgentHistory normalizes valid PNG images for vision models and decodes text attachments", async () => {
  const checked: Array<{ text: string; stage: string }> = [];
  const messages: UIMessage[] = [
    {
      id: "u1",
      role: "user",
      parts: [
        { type: "text", text: "分析这张图和附件" },
        { type: "file", mediaType: "image/png", url: ONE_PX_PNG },
        { type: "file", mediaType: "text/plain", url: `data:text/plain;base64,${Buffer.from("赤金余量 500").toString("base64")}` },
      ],
    },
  ];
  const prepared = await prepareAgentHistory(messages, async (text, stage) => { checked.push({ text, stage }); }, {
    selection: visionSelection,
    images: "include",
  });
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].parts.length, 3);
  assert.equal(prepared[0].parts[1].type, "file");
  assert.equal(prepared[0].parts[2].type, "text");
  assert.deepEqual(checked, [
    { text: "分析这张图和附件", stage: "input" },
    { text: "赤金余量 500", stage: "attachment" },
  ]);
});

test("prepareAgentHistory strips assistant tool history, inline thinking, and protocol markers", async () => {
  const messages: UIMessage[] = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "银灰专三要多久" }] },
    {
      id: "a1",
      role: "assistant",
      parts: [
        { type: "text", text: "正在计算" },
        { type: "tool-calculate_mastery", toolCallId: "t1", state: "output-available", input: {}, output: {} } as never,
        { type: "text", text: "<think>scratchpad</think>需要 24 小时。" },
      ],
    },
    { id: "u2", role: "user", parts: [{ type: "text", text: "谢谢" }] },
  ];
  const prepared = await prepareAgentHistory(messages, async () => {}, { selection: textSelection });
  assert.equal(prepared.length, 3);
  assert.deepEqual(prepared[1].parts, [{ type: "text", text: "需要 24 小时。" }]);
});
