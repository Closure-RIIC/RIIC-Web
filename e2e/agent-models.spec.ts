import { expect, test, type Page } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { SOLVER_HTTP_CONTRACT_VERSION, type ContractScheduleModel } from "@riic/contracts/solver-http";
import { PRESETS } from "@riic/arknights-domain/blueprint";
import { SESSION_KEY_V5 as sessionStorageKey } from "@riic/arknights-domain/persistence";
import { mockAgentHost } from "./agent-fixture";
import { createAgentDailyProduction } from "../apps/arknights/src/agent-plan-production.ts";
import { openAgent, openAgentHistory } from "./agent-history";

const scope = createHash("sha256").update(JSON.stringify(["model-user","arknights","unbound","unbound"])).digest("hex");
const choices = [
  { id: "deepseek", label: "DeepSeek Flash", vision: false, available: true },
  { id: "glm", label: "GLM-5.3 Flash", vision: false, available: true },
  { id: "gpt", label: "GPT-6.1 Sol", vision: true, available: true, rates: { inputPointsPerMillion: "100", cachedInputPointsPerMillion: "10", outputPointsPerMillion: "400" } },
];
type RequestBody = { conversationId: string; cloudVersion?: number; continueAnswer?: { id: string; text: string }; model: string; images: string; messages: Array<{ parts: Array<{ type: string; mediaType?: string; url?: string }> }> };
async function setup(page: Page, unavailableGpt = false, imageLimits = { maxImages: 4, maxImageBytes: 8 * 1024 * 1024, maxImagePixels: 16_000_000 }, plush = false) {
  await mockAgentHost(page, { userId: "model-user", cloud: false });
  await page.route("**/api/agent/cloud", route => route.fulfill({json:{data:{enabled:false,localScope:scope}}}));
  if (!plush) await page.addInitScript(() => localStorage.setItem("riic.agent.appearance.v1", "glow-cloud"));
  const requests: RequestBody[] = [];
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { success: true, data: {
      enabled: true, automatic: true, defaultModel: "deepseek", models: choices.map(choice => choice.id === "gpt" ? { ...choice, imageLimits, ...(unavailableGpt ? { available: false, reason: "image_budget_missing" } : {}) } : choice),
    } } });
    const body = route.request().postDataJSON() as RequestBody;
    requests.push(body);
    const index = requests.length;
    const model = choices.find(choice => choice.id === body.model)!;
    const chunks = body.continueAnswer ? [
      { type: "start", messageId: body.continueAnswer.id, messageMetadata: { continued: true } },
      { type: "text-start", id: "more" }, { type: "text-delta", id: "more", delta: "，还可以继续。" },
      { type: "text-end", id: "more" },
      { type: "finish", finishReason: "stop", messageMetadata: { answerStatus: "complete", canContinue: false } },
    ] : [
      { type: "start", messageId: `answer-${index}`, messageMetadata: { replyModel: { id: model.id, label: model.label } } },
      { type: "start-step" }, { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: `回答 ${index}` }, { type: "text-end", id: "text" },
      { type: "finish-step" }, { type: "finish", finishReason: "stop" },
    ];
    const headers: Record<string, string> = { "x-vercel-ai-ui-message-stream": "v1" };
    if (body.cloudVersion !== undefined) headers["X-Agent-Thread-Version"] = String(body.cloudVersion + 1);
    return route.fulfill({ contentType: "text/event-stream", headers, body: chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });
  return requests;
}

for (const width of [1440, 390, 320]) {
  test(`model selection preserves images locally and explicitly excludes them for text models at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const requests = await setup(page);
    await openAgent(page);
    const selector = page.getByRole("combobox", { name: "助理模型" });
    await expect(selector).toContainText("DeepSeek Flash");
    const input = page.locator("[data-agent-composer] textarea");
    await page.getByLabel("上传附件", { exact: true }).setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=", "base64") });
    await input.fill("识别图片");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "切换到识图模型" }).click();
    await expect(selector).toContainText("GPT-6.1 Sol");
    await expect(page.locator("[data-agent-model-rates]")).toHaveCount(0);
    await expect(page.locator("[data-agent-image-billing]")).toHaveText("图片随上下文重新送入模型时会再次计入输入 Token。");
    await input.press("Enter");
    await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
    expect(requests[0].model).toBe("gpt");
    expect(requests[0].images).toBe("include");
    expect(requests[0].messages.some(message => message.parts.some(part => part.mediaType === "image/png"))).toBe(true);
    await expect(page.locator("[data-agent-reply-model]")).toHaveCount(0);
    await expect(page.locator("[data-agent-assistant-turn]")).not.toContainText("GPT-6.1 Sol");
    await selector.click();
    await page.getByRole("option", { name: "GLM-5.3 Flash", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "仅携带文字继续？" });
    await expect(dialog).toBeVisible();
    await dialog.evaluate(async element => {
      await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
    });
    const layout = await dialog.evaluate(element => {
      const box = (node: Element) => {
        const { left, right, top, bottom } = node.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      return {
        dialog: box(element), radius: getComputedStyle(element).borderTopLeftRadius,
        title: box(element.querySelector('[data-slot="dialog-title"] > span:last-child')!),
        description: box(element.querySelector('[data-slot="dialog-description"]')!),
        close: box(element.querySelector('[data-slot="dialog-close"]')!),
        buttons: [...element.querySelectorAll('[data-slot="dialog-footer"] button')].map(box),
        overflow: element.scrollWidth - element.clientWidth,
      };
    });
    expect(layout.radius).toBe("16px");
    expect(Math.abs(layout.title.left - layout.description.left)).toBeLessThanOrEqual(1);
    expect(layout.title.left - layout.dialog.left).toBeGreaterThanOrEqual(19);
    expect(layout.title.right).toBeLessThanOrEqual(layout.close.left - 4);
    expect(layout.dialog.right - layout.description.right).toBeGreaterThanOrEqual(19);
    expect(layout.dialog.left).toBeGreaterThanOrEqual(15);
    expect(layout.dialog.right).toBeLessThanOrEqual(width - 15);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    expect(layout.buttons).toHaveLength(2);
    for (const button of layout.buttons) {
      expect(button.left - layout.dialog.left).toBeGreaterThanOrEqual(19);
      expect(layout.dialog.right - button.right).toBeGreaterThanOrEqual(19);
      expect(button.top - layout.description.bottom).toBeGreaterThanOrEqual(12);
      expect(layout.dialog.bottom - button.bottom).toBeGreaterThanOrEqual(19);
    }
    await dialog.screenshot({ path: testInfo.outputPath("model-switch-dialog.png") });
    await page.getByRole("button", { name: "仅携带文字继续", exact: true }).click();
    await expect(selector).toContainText("GLM-5.3 Flash");
    await expect(page.locator("[data-agent-image-billing]")).toHaveCount(0);
    await input.fill("根据文字继续");
    await input.press("Enter");
    await expect(page.getByText("回答 2", { exact: true })).toBeVisible();
    expect(requests[1].model).toBe("glm");
    expect(requests[1].images).toBe("exclude");
    expect(requests[1].messages.some(message => message.parts.some(part => part.mediaType?.startsWith("image/")))).toBe(false);
    await expect(page.getByAltText("pixel.png")).toBeVisible();
    await openAgent(page, "reload");
    await openAgentHistory(page, "识别图片");
    await expect(selector).toContainText("GLM-5.3 Flash");
    await expect(page.getByText("本轮仅携带文字上下文；历史原图仍保留在本地，切换到识图模型可再次使用。")).toBeVisible();
    await expect(page.getByAltText("pixel.png")).toBeVisible();
    await selector.click();
    await page.getByRole("option", { name: /GPT-6.1 Sol/ }).click();
    await input.fill("再看原图");
    await input.press("Enter");
    await expect(page.getByText("回答 3", { exact: true })).toBeVisible();
    expect(requests[2].images).toBe("include");
    expect(requests[2].messages.some(message => message.parts.some(part => part.mediaType === "image/png"))).toBe(true);
  });
}

test("unavailable models explain their state and Markdown uploads preserve MIME and content", async ({ page }) => {
  const requests = await setup(page, true);
  await openAgent(page);
  const selector = page.getByRole("combobox", { name: "助理模型" });
  await selector.click();
  const option = page.getByRole("option", { name: /GPT-6.1 Sol/ });
  await expect(option).toHaveAttribute("aria-disabled", "true");
  await expect(option).toContainText("图片计量尚未配置");
  await page.keyboard.press("Escape");
  const upload = page.getByLabel("上传附件", { exact: true });
  await upload.setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("unsupported") });
  await expect(page.getByRole("alert")).toContainText("notes.pdf 格式不支持或超过 8 MiB。可上传 PNG、JPEG、WebP 图片和 TXT、Markdown、JSON、CSV 文本文件。");
  expect(requests).toHaveLength(0);
  await upload.setInputFiles({ name: "notes.md", mimeType: "", buffer: Buffer.from("# 笔记") });
  await page.locator("[data-agent-composer] textarea").fill("读笔记");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  const file = requests[0].messages.flatMap(message => message.parts).find(part => part.type === "file");
  expect(file?.mediaType).toBe("text/markdown");
  expect(file?.url).toBe("data:text/markdown;base64," + Buffer.from("# 笔记").toString("base64"));
});

test("floating assistant exposes the same model choices", async ({ page }) => {
  await setup(page);
  await page.goto("/mastery");
  await page.locator("[data-agent-floating-trigger]").click();
  const panel = page.locator("[data-agent-floating-panel]");
  const selector = panel.getByRole("combobox", { name: "助理模型" });
  await expect(selector).toBeVisible();
  await selector.click();
  await page.getByRole("option", { name: /GPT-6.1 Sol/ }).click();
  await expect(selector).toContainText("GPT-6.1 Sol");
});

test("restoring a disabled preference selects an available model without showing old reply model labels", async ({ page }) => {
  const requests = await setup(page);
  await openAgent(page);
  const selector = page.getByRole("combobox", { name: "助理模型" });
  await selector.click();
  await page.getByRole("option", { name: /GPT-6.1 Sol/ }).click();
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("保存模型偏好");
  await input.press("Enter");
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(key => new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open("riic-agent-history-v1", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const store = open.result.transaction("accounts").objectStore("accounts");
      const record = store.get(key);
      record.onerror = () => reject(record.error);
      record.onsuccess = () => {
        const conversation = record.result?.conversations?.[0];
        resolve(conversation?.selectedModel === "gpt" && conversation?.messages?.at(-1)?.role === "assistant");
      };
      open.result.close();
    };
  }), JSON.stringify(["model-user", scope]))).toBe(true);
  await page.route("**/api/agent/chat", route => route.request().method() !== "GET" ? route.fallback() : route.fulfill({ json: { success: true, data: {
    enabled: true, defaultModel: "deepseek", models: choices.map(choice => choice.id === "gpt" ? { ...choice, available: false, reason: "disabled" } : choice),
  } } }));
  await openAgent(page, "reload");
  await openAgentHistory(page, "保存模型偏好");
  await expect(selector).toContainText("DeepSeek Flash");
  await expect(page.locator("[data-agent-reply-model]")).toHaveCount(0);
  await expect(page.locator("[data-agent-assistant-turn]")).not.toContainText("GPT-6.1 Sol");
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await page.route("**/api/agent/chat", async route => {
    if (route.request().method() === "POST") await pending;
    await route.fallback();
  });
  await input.fill("继续回答");
  await input.press("Enter");
  try { await expect(selector).toBeDisabled(); }
  finally { finish(); }
  await expect(page.getByText("回答 2", { exact: true })).toBeVisible();
  expect(requests[1].model).toBe("deepseek");
});


test("admin image limits allow more than four images and more than eight MiB without lifting text limits", async ({ page }) => {
  const requests = await setup(page, false, { maxImages: 8, maxImageBytes: 10 * 1024 * 1024, maxImagePixels: 32_000_000 });
  await openAgent(page);
  const selector = page.getByRole("combobox", { name: "助理模型" });
  await expect(selector).toContainText("DeepSeek Flash");
  await selector.click();
  await page.getByRole("option", { name: /GPT-6.1 Sol/ }).click();
  const upload = page.getByLabel("上传附件", { exact: true });
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=", "base64");
  await upload.setInputFiles({ name: "too-large.png", mimeType: "image/png", buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await expect(page.getByRole("alert")).toContainText("超过 10 MiB");
  // Hold one real FileReader so the upload cannot finish before the user sends.
  await page.evaluate(() => {
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (blob) {
      if (!(blob instanceof File) || blob.name !== "picture-0.png") return read.call(this, blob);
      FileReader.prototype.readAsDataURL = read;
      window.addEventListener("finish-test-read", () => read.call(this, blob), { once: true });
    };
  });
  // A padded 1px PNG shrinks to a few bytes when WebKit re-encodes it.
  // Keep the real browser compression path and exceed 16 MiB on the wire.
  const { default: sharp } = await import("sharp");
  const photo = sharp(randomBytes(2048 * 2048 * 3), { raw: { width: 2048, height: 2048, channels: 3 } });
  const large = await photo.clone().jpeg({ quality: 96, chromaSubsampling: "4:4:4" }).toBuffer();
  const regular = await photo.jpeg({ quality: 86 }).toBuffer();
  expect(large.length).toBeGreaterThan(8 * 1024 * 1024);
  expect(large.length).toBeLessThan(10 * 1024 * 1024);
  await upload.setInputFiles([
    ...Array.from({ length: 5 }, (_, index) => ({ name: `picture-${index}.jpg`, mimeType: "image/jpeg", buffer: index < 2 ? large : regular })),
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("test notes") },
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("读取五张图片和笔记");
  const send = page.getByRole("button", { name: "发送", exact: true });
  await expect(send).toBeDisabled();
  await expect(page.getByText("正在读取附件…", { exact: true })).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("读取五张图片和笔记");
  expect(requests).toHaveLength(0);
  await page.evaluate(() => window.dispatchEvent(new Event("finish-test-read")));
  await send.click();
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  const files = requests[0].messages.flatMap(message => message.parts).filter(part => part.type === "file");
  expect(files.filter(part => part.mediaType === "image/jpeg")).toHaveLength(5);
  expect(files.filter(part => part.mediaType === "text/plain")).toHaveLength(1);
  expect(Buffer.byteLength(JSON.stringify(requests[0]))).toBeGreaterThan(16 * 1024 * 1024);
  await upload.setInputFiles({ name: "large-notes.txt", mimeType: "text/plain", buffer: Buffer.alloc(8 * 1024 * 1024 + 1) });
  await expect(page.getByRole("alert")).toContainText("超过 8 MiB");
  await upload.setInputFiles(Array.from({ length: 4 }, (_, index) => ({ name: `next-${index}.png`, mimeType: "image/png", buffer: pixel })));
  await input.fill("继续识图");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("本轮最多发送 8 张图片（含历史图片）");
  expect(requests).toHaveLength(1);
});

test("removing a blocked image clears its warning even after pressing Enter", async ({ page }) => {
  const requests = await setup(page);
  await openAgent(page);
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("一天赚六万龙门币可行吗");
  await page.getByLabel("上传附件", { exact: true }).setInputFiles({ name: "sample.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=", "base64") });
  const warning = page.getByText(/新上传的图片需要识图模型/);
  await expect(warning).toBeVisible();
  await input.press("Enter");
  expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "移除 sample.png" }).first().click();
  await expect(warning).toHaveCount(0);
  await input.press("Enter");
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  await expect(warning).toHaveCount(0);
});

test("schedule preview keeps the model's Markdown and only the follow-up offers a paid action", async ({ page }) => {
  await setup(page);
  let previewed = false;
  const previewRef = "sp1." + "x".repeat(96);
  let confirmations = 0;
  await page.route("**/api/agent/confirm", route => {
    confirmations++;
    return route.fulfill({ json: { data: { state: "cancelled" } } });
  });
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() !== "POST") return route.fallback();
    if (previewed) {
      const body = route.request().postDataJSON();
      expect(body.previousSchedulePreview).toBe(true);
      expect(body.previewRef).toBe(previewRef);
      expect(JSON.stringify(body.messages)).not.toMatch(/factoryRecipes|toolCallId|preview_solve_defaults|previewRef|sp1\./);
      return route.fulfill(toolReply("solve_schedule", { taskId, confirmationRequired: true, proposal: {
        layoutPreset: "243", scene: "orundum", rotation: "abc_12_6_6", boxSource: "sample", points: 1,
      } }));
    }
    previewed = true;
    const chunks = [
      { type: "start", messageId: "read-defaults" }, { type: "start-step" },
      { type: "tool-input-available", toolName: "preview_solve_defaults", toolCallId: "preview", input: { scene: "orundum" } },
      { type: "tool-output-available", toolCallId: "preview", output: { layoutPreset: "243", factoryRecipes: ["gold"], previewRef } },
      { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "博士，您先过一眼——\n\n| 项目 | 将采用的配置 | 来源 |\n| --- | --- | --- |\n" },
      { type: "text-delta", id: "answer", delta: "| 基建布局 | 243 | 默认 |\n| [干员:菲亚梅塔] | 关闭 | 默认 |\n\n要调整换班节奏吗？" },
      { type: "text-end", id: "answer" }, { type: "finish-step" }, { type: "finish", finishReason: "stop" },
    ];
    return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
      body: chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n" });
  });
  await openAgent(page);
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("我要243搓玉，给我安排一个");
  await input.press("Enter");
  const turn = page.locator("[data-agent-assistant-turn]").first();
  await expect(turn).toContainText("博士，您先过一眼——");
  await expect(turn.getByRole("columnheader")).toHaveText(["项目", "将采用的配置", "来源"]);
  await expect(turn.locator("table [data-agent-operator]")).toHaveText("菲亚梅塔");
  await expect(turn).toContainText("要调整换班节奏吗？");
  await expect(turn).not.toContainText(previewRef);
  await expect(turn.getByRole("group", { name: "确认排班配置" })).toHaveCount(0);
  await input.fill("改成一天三换，其他照旧，就这样排吧");
  await input.press("Enter");
  const plan = page.getByRole("group", { name: "确认排班配置" });
  await expect(plan).toContainText("243 搓玉");
  await expect(plan).toContainText("12/6/6");
  await expect(plan).toContainText("计算成功扣 1 积分");
  expect(confirmations).toBe(0);
});

test("editing in chat retires the superseded card and only the new task can be confirmed", async ({ page }) => {
  await setup(page);
  const revisedId = "14fa78e6-6209-4b31-9fc4-bf3ec771f9f4";
  const decisions: { taskId: string; patch?: unknown }[] = [];
  let submitted = false;
  const proposal = { layoutPreset: "333", scene: "orundum", rotation: "abc_12_6_6", fiammettaEnable: true, boxSource: "sample", points: 1 };
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() !== "POST") return route.fallback();
    if (submitted) {
      expect(route.request().postDataJSON().previousScheduleId).toBe(taskId);
      return route.fulfill(toolReply("solve_schedule", { taskId: revisedId, replacesTaskId: taskId,
        confirmationRequired: true, proposal: { ...proposal, rotation: "abc_12_12_12" } }, "edited"));
    }
    submitted = true;
    return route.fulfill(toolReply("solve_schedule", { taskId, confirmationRequired: true, proposal }));
  });
  await page.route("**/api/agent/confirm", route => {
    const body = route.request().postDataJSON();
    if ("patch" in body) decisions.push(body);
    return route.fulfill({ json: { success: true, data: { state: "cancelled" } } });
  });
  await openAgent(page);
  const input = page.locator("[data-agent-composer] textarea");
  const card = page.getByRole("group", { name: "确认排班配置" });
  await input.fill("我要 333 搓玉，一天三换，启用菲亚梅塔");
  await input.press("Enter");
  await expect(card).toContainText("12/6/6");
  await input.fill("改为一天两换，其余不变");
  await input.press("Enter");
  await expect(page.getByText("已换用新方案。", { exact: true })).toBeVisible();
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("12/12/12");
  await expect(card).toContainText("启用菲亚梅塔");
  await expect(card).toContainText("333 搓玉");
  expect(decisions).toHaveLength(0);
  await card.getByRole("button", { name: "取消" }).click();
  await expect(page.getByText("排班已取消。", { exact: true })).toBeVisible();
  await expect(page.getByText("已换用新方案。", { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  expect(decisions).toMatchObject([{ taskId: revisedId, patch: null }]);
});

test("an older incomplete orundum card can be cancelled but cannot spend points", async ({ page }) => {
  await setup(page);
  const patches: unknown[] = [];
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill(toolReply("solve_schedule", {
      taskId, confirmationRequired: true, proposal: { layoutPreset: "153", scene: "orundum", boxSource: "sample", points: 1 },
    }));
  });
  await page.route("**/api/agent/confirm", route => {
    patches.push(route.request().postDataJSON().patch);
    return route.fulfill({ json: { success: true, data: { state: "cancelled" } } });
  });
  await openAgent(page);
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("153 搓玉排班");
  await input.press("Enter");
  const card = page.getByRole("group", { name: "确认排班配置" });
  await expect(card).toContainText("这个方案无法搓玉");
  await expect(card.getByRole("button", { name: "确认并计算" })).toHaveCount(0);
  await card.getByRole("button", { name: "取消" }).click();
  await expect(page.getByText("排班已取消。", { exact: true })).toBeVisible();
  expect(patches).toEqual([null]);
});

test("cancel is a normal decision, not a failed solve or an internal tool log", async ({ page }) => {
  await setup(page);
  const calls: unknown[] = [];
  const taskId = "853c7c98-928a-4d8c-ab16-fb821aab9971";
  let followUp: Record<string, unknown> | undefined;
  await page.route("**/api/agent/confirm", async route => {
    calls.push(route.request().postDataJSON().patch);
    await route.fulfill({ json: { success: true, data: { state: "cancelled" } } });
  });
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() !== "POST") return route.fallback();
    if (calls.length) {
      followUp = route.request().postDataJSON();
      return route.fallback();
    }
    const chunks = [
      { type: "start", messageId: "proposal" }, { type: "start-step" },
      ...["account-health", "schedule-workflow"].flatMap(group => [
        { type: "tool-input-available", toolName: "load_agent_skill", toolCallId: group, input: { id: "group:" + group } },
        { type: "tool-output-available", toolCallId: group, output: { enabled: [] } },
      ]),
      { type: "tool-input-available", toolName: "solve_schedule", toolCallId: "schedule", input: {} },
      { type: "tool-output-available", toolCallId: "schedule", output: { confirmationRequired: true, taskId,
        proposal: { layoutPreset: "243", scene: "money", points: 1 } } },
      { type: "finish-step" }, { type: "finish", finishReason: "stop" },
    ];
    return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
      body: chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n" });
  });
  await openAgent(page);
  await page.locator("[data-agent-composer] textarea").fill("帮我安排一个产钱方案");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const plan = page.getByRole("group", { name: "确认排班配置" });
  await expect(plan).toContainText("243 产钱");
  await expect(plan).not.toContainText(/solveProposal|solveAsk/);
  await plan.getByRole("button", { name: "取消" }).click();
  await expect(page.getByText("排班已取消。", { exact: true })).toBeVisible();
  await expect(page.getByText(/排班求解 出错|任务指引加载 完成/)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("一天赚六万龙门币可行吗");
  await input.press("Enter");
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  expect(followUp?.previousScheduleId).toBe(taskId);
  expect(JSON.stringify(followUp)).not.toMatch(/layoutPreset|tool-load_agent_skill/);
  expect(calls).toEqual([null]);
});

for (const choice of choices) {
  test("schedule proposal requires an explicit click for " + choice.id, async ({page}) => {
    await setup(page);
    const updates: unknown[] = [];
    await page.route("**/api/agent/cloud", route => route.fulfill({json:{data:{enabled:false,localScope:scope}}}));
    await page.route("**/api/agent/confirm", route => {
      updates.push(route.request().postDataJSON());
      return route.fulfill({json:{data:{state:"cancelled"}}});
    });
    await page.route("**/api/agent/chat", route => {
      if (route.request().method() !== "POST") return route.fallback();
      expect(route.request().postDataJSON().model).toBe(choice.id);
      const output = {confirmationRequired:true,taskId:"test-task",proposal:{
        layoutPreset:"243",rotation:"single_24",boxSource:"sample",scene:"orundum",points:1,fiammettaEnable:true,
      }};
      const chunks = [{type:"start",messageId:"proposal"},{type:"start-step"},
        {type:"tool-input-available",toolName:"solve_schedule",toolCallId:"solve",input:{}},
        {type:"tool-output-available",toolCallId:"solve",output},{type:"finish-step"},{type:"finish",finishReason:"stop"}];
      return route.fulfill({contentType:"text/event-stream",headers:{"x-vercel-ai-ui-message-stream":"v1"},
        body:chunks.map(chunk=>"data: "+JSON.stringify(chunk)+"\n\n").join("")+"data: [DONE]\n\n"});
    });
    await openAgent(page);
    const selector = page.getByRole("combobox",{name:"助理模型"});
    await expect(selector).toContainText("DeepSeek Flash");
    if (choice.id !== "deepseek") {
      await selector.click();
      await page.getByRole("option",{name:new RegExp(choice.label)}).click();
    }
    await page.locator("[data-agent-composer] textarea").fill("帮我排班");
    await page.getByRole("button",{name:"发送",exact:true}).click();
    const card = page.getByRole("group",{name:"确认排班配置"});
    await expect(card).toBeVisible();
    expect(updates).toHaveLength(0);
    await expect(card.locator("select, input, details")).toHaveCount(0);
    await expect(card).toContainText("243 搓玉");
    await expect(card).toContainText("赤金 × 2 · 作战记录 · 源石碎片");
    await expect(card).toContainText("龙门商法 · 开采协力");
    await expect(card).toContainText("24 小时");
    await expect(card).toContainText("计算成功扣 1 积分");
    await expect(card).toContainText("启用菲亚梅塔");
    await card.getByRole("button",{name:"确认并计算"}).click();
    await expect.poll(()=>updates.length).toBe(1);
    expect(updates[0]).toMatchObject({taskId:"test-task",patch:{rotation:"single_24",fiammettaEnable:true,
      tradeOrders:["gold","originium"], manufactureRecipes:["gold","gold","battle_record","originium"]}});
    await expect(card).not.toBeVisible();
  });
}

for (const [locale, label, roster, charge] of [
  ["zh-TW", "確認排班設定", "範例幹員池", "計算成功扣 1 點數"],
  ["en", "Review schedule", "Sample roster", "costs 1 credit."],
] as const) {
  test("schedule text and price are translated on mobile in " + locale, async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.context().addCookies([{ name: "riic-locale", value: locale, url: baseURL! }]);
    await setup(page);
    await page.route("**/api/agent/chat", route => route.request().method() === "GET" ? route.fallback()
      : route.fulfill(toolReply("solve_schedule", { confirmationRequired: true, taskId: "test-schedule",
          proposal: { layoutPreset: "243", scene: "orundum", boxSource: "sample", points: 1 } })));
    await openAgent(page);
    const input = page.locator("[data-agent-composer] textarea");
    await input.fill("243");
    await input.press("Enter");
    const plan = page.getByRole("group", { name: label });
    await expect(plan).toContainText(roster);
    await expect(plan).toContainText(charge);
    await expect(plan).not.toContainText(/solveAsk|solveProposal|undefined/);
    expect(await plan.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(2);
  });
}

test("a fresh browser restores scoped text and can remove a preference", async ({browser,page}) => {
  let conversation: RequestBody | undefined;
  let deleted = false;
  async function connect(client: Page) {
    const requests = await setup(client);
    await client.route("**/api/agent/cloud", route => {
      if (route.request().method() === "GET") {
        conversation = requests.at(-1) ?? conversation;
        return route.fulfill({json:{data:{
        enabled:true,serverTurns:true,scope,conversations:conversation ? [{
          id:conversation.conversationId,title:"跨设备测试",updatedAt:Date.now(),cloudVersion:1,
          messages:[...conversation.messages,{id:"answer-1",role:"assistant",parts:[{type:"text",text:"回答 1"}]}],
        }] : [],
        preferences:[{key:"layout",value:deleted ? null : "243",revision:deleted ? 2 : 1}],
        }}});
      }
      const data = route.request().postDataJSON();
      expect(data.scope).toBe(scope);
      expect(data.action).toBe("memory");
      if (data.action === "memory") {
        expect(data).toMatchObject({key:"layout",revision:1,value:null});
        deleted = true;
      }
      return route.fulfill({json:{data:{saved:true,revision:2}}});
    });
    await openAgent(client);
  }
  await connect(page);
  await expect(page.getByRole("combobox",{name:"助理模型"})).toContainText("DeepSeek Flash");
  await page.locator("[data-agent-composer] textarea").fill("跨设备测试");
  await page.getByRole("button",{name:"发送",exact:true}).click();
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  await expect.poll(()=>conversation?.cloudVersion).toBe(0);
  const other = await browser.newPage({locale:"zh-CN"});
  try {
    await connect(other);
    await openAgentHistory(other,"跨设备测试");
    await expect(other.getByText("回答 1",{exact:true}).first()).toBeVisible();
    await other.getByText("长期偏好",{exact:true}).click();
    const layout=other.locator("[data-agent-history]").getByRole("combobox", { name: "布局", exact: true });
    await expect(layout).toHaveValue("243");
    await layout.selectOption("");
    await expect.poll(()=>deleted).toBe(true);
    await expect(layout).toHaveValue("");
  } finally { await other.close(); }
});

test("restoring a schedule on mobile polls status without authorizing a solve", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await setup(page);
  const checks: unknown[] = [];
  const taskId = "a8a1fc9d-8f51-4cbc-bc76-e9896f70ea13";
  const thread = "recovered";
  const proposal = {layoutPreset:"243", rotation:"single_24", boxSource:"sample", scene:"money", points:1};
  const messages = [
    {role:"user",id:"question",parts:[{type:"text",text:"恢复排班"}]},
    {role:"assistant",id:"reply",parts:[{
      type:"tool-solve_schedule", toolCallId:taskId, input:{},state:"output-available",
      output:{taskId, confirmationRequired:true, restore:true, proposal},
    }]},
  ];
  await page.route("**/api/agent/cloud", route => route.fulfill({json:{success:true,data:{
    enabled:true,scope,preferences:[],
    conversations:[{id:thread,title:"恢复排班",updatedAt:Date.now(),messages}],
  }}}));
  await page.route("**/api/agent/confirm", route => {
    checks.push(route.request().postDataJSON());
    return route.fulfill({json:{success:true,data:{state:checks.length===1?"running":"pending"}}});
  });
  await openAgent(page);
  await openAgentHistory(page,"恢复排班");
  const card=page.getByRole("group",{name:"确认排班配置"});
  await expect(card).toBeVisible();
  await expect(card.getByRole("button",{name:"确认并计算"})).toBeEnabled({timeout: 10_000});
  expect(checks.length).toBeGreaterThanOrEqual(2);
  for(const check of checks) expect(check).toEqual({thread, taskId});
  expect(await card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(2);
});

for (const [locale, summary, records] of [
  ["zh-CN", "抽卡统计 完成", "寻访记录查询 完成"],
  ["zh-TW", "抽卡統計 完成", "尋訪紀錄查詢 完成"],
  ["en", "Headhunting summary completed", "Headhunting history completed"],
] as const) {
  test("gacha tool progress uses localized labels without raw archive details in " + locale, async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: "riic-locale", value: locale, url: baseURL! }]);
    await setup(page);
    const chunks = [
      { type: "start", messageId: "gacha-answer" }, { type: "start-step" },
      { type: "tool-input-available", toolCallId: "stats", toolName: "get_gacha_summary", input: {} },
      { type: "tool-output-available", toolCallId: "stats", output: {
        hasArchive: true, uid: "87700001", overview: { totalDraws: 1 }, availableArchives: [{ uid: "87700001", nickname: "fixture-archive" }],
      } },
      { type: "tool-input-available", toolCallId: "pulls", toolName: "query_gacha_records", input: { onlyOffBanner: true } },
      { type: "tool-output-available", toolCallId: "pulls", output: {
        hasArchive: true, uid: "87700001", groupBy: "six_star_pulls", items: [], totalMatched: 0, returnedCount: 0, nextOffset: null,
      } },
      { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "已保存 1 抽，未查到歪卡记录。" }, { type: "text-end", id: "answer" },
      { type: "finish-step" }, { type: "finish", finishReason: "stop" },
    ];
    await page.route("**/api/agent/chat", route => route.request().method() !== "POST" ? route.fallback()
      : route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
        body: chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n" }));
    await openAgent(page);
    const input = page.locator("[data-agent-composer] textarea");
    await input.fill("我有多少抽，歪过谁？");
    await input.press("Enter");
    const turn = page.locator("[data-agent-assistant-turn]").first();
    await expect(turn).toContainText("未查到歪卡记录");
    await expect(turn).toContainText(summary);
    await expect(turn).toContainText(records);
    await expect(turn).not.toContainText(/get_gacha_summary|query_gacha_records|87700001|fixture-archive/);
  });
}

function toolReply(toolName: string, output: unknown, messageId = "proposal") {
  const chunks = [
    { type: "start", messageId }, { type: "start-step" },
    { type: "text-start", id: "intro" },
    { type: "text-delta", id: "intro", delta: "建议优先安排 [干员:阿米娅]。" },
    { type: "text-end", id: "intro" },
    { type: "tool-input-available", toolName, toolCallId: "pause", input: {} },
    { type: "tool-output-available", toolCallId: "pause", output },
    { type: "finish-step" }, { type: "finish", finishReason: "stop" },
  ];
  return {
    contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
    body: chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
  };
}

const taskId = "909464f1-8dc4-43a4-b60e-6ca26318d020";

test("a planning choice expires while the chat stays open", async ({ page }) => {
  await page.clock.install();
  await setup(page);
  let calls = 0;
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() !== "POST") return route.fallback();
    calls++;
    return route.fulfill(toolReply("request_plan_choice", {
      taskId, confirmationRequired: true, question: "优先哪个目标？", options: ["龙门币", "经验"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }));
  });
  await openAgent(page);
  await page.locator("[data-agent-composer] textarea").fill("规划收益");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("group", { name: "优先哪个目标？" });
  const choice = card.getByRole("button", { name: "经验" });
  await expect(choice).toBeEnabled();
  await page.clock.fastForward(125_000);
  await expect(choice).toBeDisabled();
  await expect(card).toContainText("已过期");
  expect(calls).toBe(1);
});

test("deep planning accepts a single structured choice and returns to normal chat", async ({ page }) => {
  await setup(page);
  const posts: Record<string, unknown>[] = [];
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() !== "POST") return route.fallback();
    posts.push(route.request().postDataJSON());
    return posts.length > 1 ? route.fallback() : route.fulfill(toolReply("request_plan_choice", {
      taskId, confirmationRequired: true, question: "优先哪个目标？", options: ["龙门币", "经验"],
    }));
  });
  await openAgent(page);
  await page.setViewportSize({ width: 320, height: 640 });
  const deep = page.getByRole("button", { name: "深度规划" });
  const attachment = page.locator("[data-agent-composer] button[aria-expanded]").first();
  await expect(attachment).toBeVisible();
  const tools = await attachment.boundingBox();
  const plan = await deep.boundingBox();
  expect(tools!.x + tools!.width).toBeLessThanOrEqual(plan!.x);
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  await deep.click();
  await expect(deep).toHaveAttribute("aria-pressed", "true");
  await page.locator("[data-agent-composer] textarea").fill("规划收益");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("group", { name: "优先哪个目标？" });
  await expect(card).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].deepPlan).toBe(true);
  const answer = card.getByRole("button", { name: "经验" });
  await answer.click();
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  expect(posts[1]).toMatchObject({ conversationId: posts[0].conversationId, planChoice: { taskId, option: 1 } });
  await expect(answer).toBeDisabled();
  await expect(answer).toHaveAttribute("aria-pressed", "true");
  await expect(deep).toHaveAttribute("aria-pressed", "false");
  await page.locator("[data-agent-composer] textarea").fill("谢谢");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => posts.length).toBe(3);
  expect(posts[2].planChoice).toBeUndefined();
  expect(posts[2].deepPlan).toBeUndefined();
});

test("preferences are refreshed from the server after a turn and pausing stops learning", async ({ page }) => {
  const requests = await setup(page);
  const writes: unknown[] = [];
  await page.route("**/api/agent/cloud", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { data: {
      enabled: true, scope, serverTurns: true, conversations: [],
      preferences: [
        ...(requests.length ? [{ key: "layout", value: "252", revision: 1, source: "explicit", confidence: 1 }] : []),
        ...(writes.length ? [{ key: "memoryMode", value: "off", revision: 1 }] : []),
      ],
    } } });
    const data = route.request().postDataJSON();
    if (data.action === "memory") writes.push(data);
    return route.fulfill({ json: { data: { saved: true, version: 1, revision: 1 } } });
  });
  await openAgent(page);
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  const input = page.locator("[data-agent-composer] textarea");
  await input.fill("记住我用 252 布局");
  await input.press("Enter");
  await expect(page.getByText("回答 1", { exact: true })).toBeVisible();
  expect(writes).toHaveLength(0);
  expect(requests[0]).toMatchObject({ expectedScope: scope, cloudScope: scope, cloudVersion: 0 });
  const toggle = page.locator("[data-agent-history-toggle]");
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  const history = page.locator("[data-agent-history]");
  await history.getByText("长期偏好", { exact: true }).click();
  const layout = history.getByRole("combobox", { name: "布局", exact: true });
  await expect(layout).toHaveValue("252");
  await history.getByRole("checkbox", { name: "使用偏好记忆" }).uncheck();
  await expect(layout).toBeDisabled();
  await input.fill("记住我用 243 布局");
  await input.press("Enter");
  await expect(page.getByText("回答 2", { exact: true })).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ key: "memoryMode", value: "off", revision: 0, modeRevision: 0 });
  await expect(layout).toHaveValue("252");
});

function completedSchedule() {
  const layout243 = PRESETS.find(preset => preset.label === "243")!.layout;
  const diagnosticId = "22222222-2222-4222-8222-222222222222";
  const profile = {
    schema_version: 4, rotation_profile: "single_24", layout_label: "243", operbox_label: "示例",
    baseline_label: "产品推荐基准", domains: [], rotation: {}, baseline_rotation: {},
    summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, manufacture_pool_ready: 1 },
    actions: [], flags: [], narration_hints: [],
  };
  const schedule: ContractScheduleModel = {
    rotation_mode: "timed", profile_key: "single_24", daily_is_estimate: false, execution_complete: true,
    drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
    daily: { trade: 0, manufacture: 0, power: 0, production: {
      battle_records: 0, lmd: 52000, pure_gold: 48025, equivalent_gold: 1500, originium_shards: 0, orundum: 0,
    }, drone_production: { battle_records: 0, lmd: 1000, pure_gold: 500 } },
    shifts: [{ index: 0, name: "交接测试班次", duration_hours: 24, events: {},
      rooms: [{ facility: "workshop", level: 3, room_id: "workshop", slots: [{ operator: "阿米娅" }] }],
      efficiencies: { manufacture_efficiency: 0, power_efficiency: 0, trade_efficiency: 0, weighted_manufacture: 0, weighted_power: 0, weighted_trade: 0 },
    }],
  };
  return {
    taskId, operatorCount: 1,
    plan: { layoutLabel: "243", operboxLabel: "示例", diagnosticId,
      summary: profile.summary,
      dailyProduction: createAgentDailyProduction({ layout: layout243, schedule }),
      plans: [{ shift: 1, name: "交接测试班次", rooms: [{ room: "workshop", operators: ["阿米娅"] }] }] },
    workbenchSession: {
      presetLabel: "243", layout: layout243, operbox: [], sourceName: "示例", boxSource: "sample",
      rotationProfile: "single_24", activeShift: 0, fiammettaEnabled: false,
      result: { contractVersion: SOLVER_HTTP_CONTRACT_VERSION, profile, schedule, durationMs: 12, diagnosticId },
    },
  };
}

test("operator tag, plush avatar, schedule card and calculator handoff survive confirmation", async ({ page }) => {
  await setup(page, false, undefined, true);
  await page.route("**/api/agent/chat", route => route.request().method() === "GET" ? route.fallback()
    : route.fulfill(toolReply("solve_schedule", {
      taskId, confirmationRequired: true,
      proposal: { layoutPreset: "243", rotation: "single_24", boxSource: "sample", scene: "balanced", points: 1 },
    })));
  await page.route("**/api/agent/confirm", route => route.fulfill({ json: { data: { state: "completed", result: completedSchedule() } } }));
  await openAgent(page);
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  await page.locator("[data-agent-composer] textarea").fill("交接示例排班");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator('[data-agent-operator="char_002_amiya"]')).toHaveText("阿米娅");
  const avatar = page.locator("[data-agent-assistant-turn] [data-fur-avatar]").first();
  await expect(avatar).toBeVisible();
  await expect(avatar.locator("canvas, [data-fur-fallback]").first()).toBeAttached();
  await page.getByRole("button", { name: "确认并计算" }).click();
  const balance = page.locator("[data-agent-gold-balance]");
  await expect(balance).toContainText("仅排班 -5.95");
  await expect(balance).toContainText("含日常 10 枚 +4.05");
  await expect(page.locator('[data-agent-production-product="gold"]')).toContainText("110");
  await page.locator("[data-agent-assistant-turn] details summary").last().click();
  await expect(page.locator("[data-agent-assistant-turn] details")).toContainText("阿米娅");
  await page.getByRole("button", { name: "在基建计算器打开" }).click();
  await expect(page.locator("[data-agent-artifact-applied-banner]")).toContainText("243", { timeout: 20000 });
  await expect(page.locator("[data-app-scroll-area=calculator]")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("riic-agent-artifact-handoff"))).toBeNull();
  const savedOperator = () => page.evaluate(key => {
    const session = JSON.parse(localStorage.getItem(key) || "{}");
    return session.result?.schedule?.shifts?.[0]?.rooms?.[0]?.slots?.[0]?.operator;
  }, sessionStorageKey);
  await expect.poll(savedOperator).toBe("阿米娅");
  await page.reload();
  await expect(page.locator("[data-app-scroll-area=calculator]")).toBeVisible();
  await expect(page.locator("[data-agent-artifact-applied-banner]")).toHaveCount(0);
  await expect.poll(savedOperator).toBe("阿米娅");
});

test("manual continuation leaves images out unless requested and preserves the next question's image setting", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const continuations = await setup(page);
  const questions: RequestBody[] = [];
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() === "GET") return route.fallback();
    const body = route.request().postDataJSON() as RequestBody;
    if (body.continueAnswer) return route.fallback();
    questions.push(body);
    const chunks = [
      { type: "start", messageId: `partial-${questions.length}` },
      { type: "text-start", id: "body" }, { type: "text-delta", id: "body", delta: `第 ${questions.length} 段` },
      { type: "text-end", id: "body" },
      { type: "message-metadata", messageMetadata: { answerStatus: "incomplete", canContinue: true } },
      { type: "error", errorText: "AGENT_INSUFFICIENT_POINTS" },
    ];
    return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" },
      body: chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });
  await openAgent(page);
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  const attach = (name: string) => page.getByLabel("上传附件", { exact: true }).setInputFiles({ name, mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=", "base64") });
  await attach("first.png");
  await page.getByRole("button", { name: "切换到识图模型" }).click();
  const input = page.locator("[data-agent-composer] textarea");
  const photos = (request: RequestBody) => request.messages.flatMap(m => m.parts).filter(p => p.mediaType === "image/png");
  for (const [i, action] of ["继续生成", "带图继续"].entries()) {
    if (i) await attach("second.png");
    await input.fill(i ? "再看原图" : "看图排班");
    await expect(page.locator("[data-agent-image-billing]")).toBeVisible();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText(/默认不重发图片/)).toContainText(`${i + 1} 张历史图片`);
    await expect(page.locator("[data-agent-image-billing]")).toHaveCount(0);
    expect(photos(questions[i])).toHaveLength(i + 1);
    expect(continuations).toHaveLength(i);
    await page.getByRole("button", { name: action, exact: true }).click();
    await expect(page.getByText(`第 ${i + 1} 段，还可以继续。`, { exact: true })).toBeVisible();
    expect(continuations).toHaveLength(i + 1);
    expect(continuations[i]).toMatchObject({ images: i ? "include" : "exclude", continueAnswer: { id: `partial-${i + 1}` } });
    expect(photos(continuations[i])).toEqual(i ? photos(questions[i]) : []);
  }
});

test("a new device resumes only the latest balance-limited answer on an explicit click", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await setup(page);
  let empty = true;
  await page.route("**/api/agent/chat", route => empty && route.request().method() === "GET"
    ? route.fulfill({ status: 402, json: { error: { code: "AIC-BILLING-4101" } } }) : route.fallback());
  await page.route("**/api/agent/cloud", route => route.fulfill({ json: { data: {
    enabled: true, serverTurns: true, scope, preferences: [],
    conversations: [{
      id: "partial-cloud", title: "未完成的云端问答", updatedAt: Date.now(), cloudVersion: 2, selectedModel: "gpt",
      messages: [
        { id: "q0", role: "user", parts: [{ type: "text", text: "如何接单？" }] },
        { id: "a0", role: "assistant", parts: [], metadata: { answerStatus: "incomplete" } },
        { id: "q1", role: "user", parts: [{ type: "text", text: "如何交付订单？" }] },
        { id: "a1", role: "assistant", parts: [{ type: "text", text: "订单收取到一半" }],
          metadata: { answerStatus: "incomplete", canContinue: true } },
      ],
    }],
  } } }));
  await openAgent(page);
  await openAgentHistory(page, "未完成的云端问答");
  await expect(page.getByText("订单收取到一半", { exact: true })).toBeVisible();
  const notices = page.getByRole("status").filter({ hasText: "回答未完成。" });
  await expect(notices).toHaveCount(2);
  await expect(notices.first()).toBeVisible();
  await expect(notices.last()).toBeVisible();
  const resume = page.getByRole("button", { name: "继续生成" });
  await expect(resume).toBeVisible();
  await expect(page.getByRole("button", { name: "带图继续" })).toHaveCount(0);
  await expect(page.getByText("请充值后重试。", { exact: true })).toBeVisible();
  expect(requests).toHaveLength(0);
  // Payment on another device need not trigger a local storage event.
  empty = false;
  await resume.click();
  await expect(page.getByText("订单收取到一半，还可以继续。", { exact: true })).toBeVisible();
  await expect(resume).toHaveCount(0);
  await expect(notices).toHaveCount(1);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ model: "gpt", cloudVersion: 2, continueAnswer: { id: "a1", text: "订单收取到一半" } });
  expect(requests[0].messages.at(-1)).toMatchObject({ id: "q1", role: "user" });
});

test("server admission advances the version and a reload recovers the full reply", async ({ page }) => {
  const requests = await setup(page);
  let writes = 0;
  await page.route("**/api/agent/cloud", route => {
    if (route.request().method() === "POST") writes++;
    const last = requests.at(-1);
    return route.fulfill({ json: { data: {
      enabled: true, serverTurns: true, scope, preferences: [],
      conversations: !last ? [] : [{
        id: last.conversationId, title: "云端提问", updatedAt: Date.now(), cloudVersion: 2,
        messages: [...last.messages, { id: "answer-2", role: "assistant", parts: [{ type: "text", text: "回答 2 补全" }] }],
      }],
    } } });
  });
  await openAgent(page);
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  const input = page.locator("[data-agent-composer] textarea");
  for (const [index, text] of ["云端提问", "新问题"].entries()) {
    await input.fill(text);
    await input.press("Enter");
    await expect(page.getByText("回答 " + (index + 1), { exact: true })).toBeVisible();
  }
  expect(requests.map(r => r.cloudVersion)).toEqual([0, 1]);
  await openAgent(page, "reload");
  await openAgentHistory(page, "云端提问");
  await expect(page.getByText("回答 2 补全", { exact: true })).toBeVisible();
  expect(writes).toBe(0);
});
