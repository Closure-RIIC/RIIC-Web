import { createHash } from "node:crypto";
import type { UIMessage } from "ai";
import { expect, test, type Page } from "@playwright/test";
import { mockApis } from "./production-readiness.fixture";
import { openAgentHistory } from "./agent-history";

const owner = "cloud-history-user";
const scope = createHash("sha256").update(JSON.stringify([owner, "arknights", "unbound", "unbound"])).digest("hex");
const message = (id: string, text: string, role: UIMessage["role"] = "user"): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
const recent = Array.from({ length: 5 }, (_, index) => ({
  id: "recent-" + index, title: "近期记录 " + index, updatedAt: 100 - index,
  messages: [message("question-" + index, "近期记录 " + index)], cloudVersion: 1,
}));

async function setup(page: Page) {
  await mockApis(page);
  await page.addInitScript(() => localStorage.setItem("riic.agent.appearance.v1", "glow-cloud"));
  await page.route("**/api/auth/get-session", route => route.fulfill({ json: {
    user: { id: owner, name: "博士", email: "history@example.test" }, session: { expiresAt: "2099-01-01T00:00:00Z" },
  } }));
  await page.route("**/api/account/data-consent", route => route.fulfill({ json: { data: { current: true, cloudSyncEnabled: true } } }));
  await page.route("**/api/billing", route => route.fulfill({ json: { data: { wallet: { totalPoints: 1234 } } } }));
  await page.route("**/api/agent/cloud", route => route.fulfill({ json: {
    data: { enabled: true, scope, serverTurns: true, preferences: [], conversations: recent },
  } }));
  const posts: { conversationId: string; cloudVersion: number; messages: UIMessage[] }[] = [];
  await page.route("**/api/agent/chat", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { success: true, data: {
      enabled: true, defaultModel: "deepseek", models: [{ id: "deepseek", label: "DeepSeek Flash", available: true }],
    } } });
    const body = route.request().postDataJSON();
    posts.push(body);
    const chunks = [
      { type: "start", messageId: "fresh-answer" }, { type: "start-step" },
      { type: "text-start", id: "text" }, { type: "text-delta", id: "text", delta: "续聊成功" },
      { type: "text-end", id: "text" }, { type: "finish-step" }, { type: "finish", finishReason: "stop" },
    ];
    return route.fulfill({
      contentType: "text/event-stream",
      headers: { "x-vercel-ai-ui-message-stream": "v1", "X-Agent-Thread-Version": String(body.cloudVersion + 1) },
      body: chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    });
  });
  return posts;
}

async function send(page: Page) {
  await expect(page.getByRole("combobox", { name: "助理模型" })).toContainText("DeepSeek Flash");
  const draft = page.locator("[data-agent-composer] textarea");
  await draft.fill("在原有基础上继续");
  await draft.press("Enter");
  await expect(page.getByText("续聊成功", { exact: true })).toBeVisible();
}

test("an older imported snapshot reopens the authoritative conversation and preserves the local original", async ({ page }) => {
  const posts = await setup(page);
  const id = "legacy-source";
  const threadId = "legacy-" + createHash("sha256").update(id).digest("hex");
  const attachment = "data:text/plain;base64,dGVzdA==";
  const original = [message("original", "旧会话正文")];
  const messages = [...original, message("mid-question", "导入后已经问过的内容"), message("mid-answer", "保留这条中间回答", "assistant")];
  let imports = 0;
  let detailReads = 0;
  await page.route("**/api/agent/threads/import-local", route => {
    const input = route.request().postDataJSON();
    expect(input).toMatchObject({ scope, conversation: { id: threadId, messages: original } });
    imports++;
    return route.fulfill({ json: { data: { id: threadId, version: 4 } } });
  });
  await page.route(url => url.pathname === "/api/agent/threads/" + threadId, route => {
    expect(new URL(route.request().url()).searchParams.get("scope")).toBe(scope);
    detailReads++;
    return route.fulfill({ json: { data: { id: threadId, title: "旧会话正文", updatedAt: 1, modelId: "deepseek", cloudVersion: 4, messages } } });
  });
  await page.goto("/agent");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.evaluate(async ({ owner, id, attachment, original }) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("riic-agent-history-v1", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("accounts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction("accounts", "readwrite");
        transaction.objectStore("accounts").put({ version: 1, activeId: "", expanded: true, conversations: [{
          id, updatedAt: 1, title: "旧会话正文", messages: [{ ...original[0], parts: [
            ...original[0].parts, { type: "file", filename: "原件.txt", mediaType: "text/plain", url: attachment },
          ] }],
        }] }, owner);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    } finally { database.close(); }
  }, { owner, id, attachment, original });
  await page.reload();
  const legacyHistory = page.locator("[data-agent-legacy-history]");
  const toggle = page.locator("[data-agent-history-toggle]");
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await legacyHistory.locator("summary").click();
  await legacyHistory.getByRole("link", { name: "旧会话正文" }).click();
  const legacy = page.locator("[data-agent-legacy-conversation]");
  await expect(legacy.getByRole("link", { name: "原件.txt" })).toHaveAttribute("href", attachment);
  await legacy.getByRole("button", { name: "导入到当前角色" }).click();
  await page.getByRole("dialog", { name: "导入到当前角色" }).getByRole("button", { name: "确认导入" }).click();
  await expect(legacy.getByRole("status")).toContainText("已同步到当前角色");
  expect(imports).toBe(1);
  expect(detailReads).toBe(1);
  await expect(legacy.getByRole("link", { name: "原件.txt" })).toHaveAttribute("href", attachment);
  await legacy.getByRole("button", { name: "打开云端对话" }).click();
  await expect(page.getByText("保留这条中间回答", { exact: true })).toBeVisible();
  await send(page);
  expect(posts[0]).toMatchObject({ conversationId: threadId, cloudVersion: 4 });
  expect(posts[0].messages.map(message => message.id)).toContain("mid-question");
  expect(posts[0].messages.map(message => message.id)).toContain("mid-answer");
});

test("earlier cloud chats load on demand and long thread details keep the first message visible", async ({ page }) => {
  const posts = await setup(page);
  const cursors: (string | null)[] = [];
  const older = { id: "older-long", title: "更早的长对话", updatedAt: 30 };
  const oldest = { id: "oldest", title: "最早的对话", updatedAt: 10 };
  const messages = Array.from({ length: 210 }, (_, index) =>
    message("long-" + index, "长线程原始消息 " + index, index % 2 === 0 ? "user" : "assistant"));
  await page.route(url => url.pathname === "/api/agent/threads", route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("scope")).toBe(scope);
    expect(query.get("limit")).toBe("5");
    const cursor = query.get("cursor");
    cursors.push(cursor);
    const data = cursor === null ? {
      threads: recent.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })), nextCursor: "after-recent",
    } : cursor === "after-recent" ? {
      threads: [older], nextCursor: "after-older",
    } : { threads: [oldest], nextCursor: null };
    return route.fulfill({ json: { data } });
  });
  await page.route(url => url.pathname === "/api/agent/threads/" + older.id, route => {
    expect(new URL(route.request().url()).searchParams.get("scope")).toBe(scope);
    return route.fulfill({ json: { data: { ...older, modelId: "deepseek", cloudVersion: 105, messages } } });
  });
  await page.goto("/agent");
  const history = page.locator("[data-agent-history]");
  const load = history.getByRole("button", { name: "加载更早的对话" });
  await expect(load).toBeVisible();
  await expect(history.getByRole("link")).toHaveCount(5);
  expect(cursors).toEqual([]);
  await load.click();
  await expect(history.getByRole("link", { name: older.title })).toBeVisible();
  expect(cursors).toEqual([null, "after-recent"]);
  await load.click();
  await expect(history.getByRole("link", { name: oldest.title })).toBeVisible();
  await expect(load).toHaveCount(0);
  expect(cursors).toEqual([null, "after-recent", "after-older"]);
  await openAgentHistory(page, older.title);
  await expect(page.getByText("长线程原始消息 0", { exact: true })).toBeVisible();
  const latest = page.getByText("长线程原始消息 209", { exact: true });
  await expect(latest).toBeVisible();
  const avatars = page.locator("[data-agent-avatar]");
  await expect(avatars).toHaveCount(messages.length);
  // Only the current reply stays mounted when its avatar scrolls out of view.
  const firstOrb = avatars.first().locator('[data-slot="fluid-orb"]');
  const previousCloud = avatars.nth(-3).locator("[data-cloud-avatar]");
  const lastCloud = avatars.last().locator("[data-cloud-avatar]");
  await latest.scrollIntoViewIfNeeded();
  await expect(lastCloud).toBeVisible();
  await expect(firstOrb).toHaveCount(0);
  await avatars.first().scrollIntoViewIfNeeded();
  await expect(firstOrb).toBeVisible();
  await expect(previousCloud).toHaveCount(0);
  await expect(lastCloud).toHaveCount(1);
  await latest.scrollIntoViewIfNeeded();
  await expect(previousCloud).toBeVisible();
  await expect(firstOrb).toHaveCount(0);
  await send(page);
  expect(posts[0]).toMatchObject({ conversationId: older.id, cloudVersion: 105 });
  expect(posts[0].messages.length).toBeLessThanOrEqual(200);
  expect(posts[0].messages.at(-1)?.parts).toContainEqual({ type: "text", text: "在原有基础上继续" });
});
