import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { continuationFor } from "./agent-response-layout.ts";
import { agentRequestMessages } from "./agent-chat-transport.ts";
import { agentHistoryScopeId, agentHistoryScopeKey, emptyAgentHistory, mergeAgentHistories, parseAgentHistory, parseAgentThreadDetail, parseAgentThreadPage, projectLegacyAgentConversation, restoreAgentMessages, restoreCloudHistory, updateAgentConversation, updateAgentConversationPreferences } from "./agent-history.ts";

const question = (text: string): UIMessage[] => [{ id: "user", role: "user", parts: [{ type: "text", text }] }];

test("keeps the latest five nonempty conversations, updating a resumed chat in place", () => {
  let history = emptyAgentHistory();
  assert.equal(updateAgentConversation(history, "empty", []), history);
  for (let i = 1; i <= 6; i++) history = updateAgentConversation(history, `chat-${i}`, question(`问题 ${i}`), i);
  assert.deepEqual(history.conversations.map((entry) => entry.id), [6, 5, 4, 3, 2].map((i) => `chat-${i}`));
  history = updateAgentConversation(history, "chat-2", [...question("问题 2"), { id: "answer", role: "assistant", parts: [{ type: "text", text: "继续回答" }] }], 7);
  assert.equal(history.conversations.length, 5);
  assert.equal(history.conversations[0].id, "chat-2");
  assert.equal(history.conversations[0].title, "问题 2");
  assert.equal(history.conversations[0].messages.length, 2);
});

test("checkpoints own their messages and retain attachment payloads", () => {
  const messages: UIMessage[] = [{ id: "file", role: "user", parts: [{ type: "file", filename: "说明.txt", mediaType: "text/plain", url: "data:text/plain;base64,dGVzdA==" }] }];
  const saved = updateAgentConversation(emptyAgentHistory(), "file-chat", messages);
  messages[0].parts.length = 0;
  assert.equal(saved.conversations[0].title, "说明.txt");
  assert.equal(saved.conversations[0].messages[0].parts.length, 1);
});

test("restoring an interrupted stream resolves incomplete tool calls without changing saved data", () => {
  const messages: UIMessage[] = [{ id: "answer", role: "assistant", parts: [
    { type: "text", text: "已生成内容", state: "streaming" },
    { type: "tool-kb_route", toolCallId: "partial", state: "input-streaming", input: undefined },
    { type: "tool-kb_read", toolCallId: "waiting", state: "input-available", input: { path: "docs/a.md" } },
    { type: "tool-query_skills", toolCallId: "finished", state: "output-available", input: { query: "孑" }, output: { skills: [] } },
  ] }];
  const restored = restoreAgentMessages(messages);
  assert.equal(restored[0].parts.length, 3);
  assert.equal((restored[0].parts[0] as { state: string }).state, "done");
  assert.equal((restored[0].parts[1] as { state: string }).state, "output-error");
  assert.equal((restored[0].parts[2] as { state: string }).state, "output-available");
  assert.equal(messages[0].parts.length, 4);
  assert.equal((messages[0].parts[0] as { state: string }).state, "streaming");
});

test("restoring a saved reply hides thinking split across text parts", () => {
  const prompt = question("<think>这是什么标签？</think>");
  const messages: UIMessage[] = [...prompt, { id: "answer", role: "assistant", parts: [
    { type: "text", text: "<thi" },
    { type: "text", text: "nk>隐藏内容</think>这是回答。" },
  ] }];
  assert.deepEqual(restoreAgentMessages(messages).map(message => message.parts), [
    [{ type: "text", text: "<think>这是什么标签？</think>", state: "done" }],
    [{ type: "text", text: "这是回答。", state: "done" }],
  ]);
});

test("restoring a saved reply confines unclosed thinking to its model step", () => {
  const tool: UIMessage["parts"][number] = { type: "tool-kb_read", toolCallId: "read", state: "output-available", input: {}, output: {} };
  const dynamic: UIMessage["parts"][number] = { type: "dynamic-tool", toolName: "kb_read", toolCallId: "read", state: "output-available", input: {}, output: {} };
  for (const boundary of [[{ type: "step-start" }], [tool], [dynamic], [tool, { type: "step-start" }]] satisfies UIMessage["parts"][]) {
    const messages: UIMessage[] = [{ id: "answer", role: "assistant", parts: [
      { type: "text", text: "<think>先查知识库" }, ...boundary,
      { type: "text", text: "<thi" },
      { type: "text", text: "nk>新一轮思考</think>制造站生产力提升30%。" },
    ] }];
    const saved = structuredClone(messages);
    const restored = restoreAgentMessages(messages);
    assert.deepEqual(restored[0].parts.filter(part => part.type === "text"), [
      { type: "text", text: "制造站生产力提升30%。", state: "done" },
    ]);
    assert.deepEqual(messages, saved);
  }
});

test("parsing rejects unsupported and malformed records and retains collapse preference", () => {
  assert.deepEqual(parseAgentHistory(null), emptyAgentHistory());
  assert.deepEqual(parseAgentHistory({ version: 99, conversations: [] }), emptyAgentHistory());
  const valid = updateAgentConversation(emptyAgentHistory(), "saved", question("保留这条"), 10).conversations[0];
  const parsed = parseAgentHistory({ version: 1, activeId: "saved", expanded: false, conversations: [null, valid, valid, { ...valid, id: "broken", messages: [{ id: "bad", role: "user", parts: [{ type: "text" }] }] }] });
  assert.equal(parsed.conversations.length, 1);
  assert.equal(parsed.activeId, "saved");
  assert.equal(parsed.expanded, false);
});

test("merging concurrent saves preserves other chats and never rolls a newer answer back", () => {
  const stored = updateAgentConversation(updateAgentConversation(emptyAgentHistory(), "other-tab", question("另一个标签页"), 1), "shared", question("新回复"), 3);
  const incoming = updateAgentConversation(updateAgentConversation(emptyAgentHistory(), "shared", question("旧回复"), 2), "unsaved", question("上次存储失败的对话"), 4);
  const merged = mergeAgentHistories(stored, incoming);
  assert.deepEqual(merged.conversations.map((entry) => entry.id), ["unsaved", "shared", "other-tab"]);
  assert.equal(merged.conversations[1].title, "新回复");
});

test("model and image preferences survive checkpoints and history restoration", () => {
  let history = updateAgentConversation(emptyAgentHistory(), "vision", question("看图"), 1, { selectedModel: "gpt", imageMode: "include" });
  history = updateAgentConversationPreferences(history, "vision", { selectedModel: "glm", imageMode: "exclude" }, 2);
  history = updateAgentConversation(history, "vision", [...question("看图"), { id: "reply", role: "assistant", parts: [{ type: "text", text: "已经识别" }], metadata: { replyModel: { id: "gpt", label: "GPT-6.1 Sol" } } }], 3);
  const restored = parseAgentHistory(JSON.parse(JSON.stringify(history))).conversations[0];
  assert.equal(restored.selectedModel, "glm");
  assert.equal(restored.imageMode, "exclude");
  assert.equal(restored.messages.length, 2);
  assert.deepEqual(restored.messages[1].metadata, { replyModel: { id: "gpt", label: "GPT-6.1 Sol" } });
  assert.equal(updateAgentConversationPreferences(history, "missing", { selectedModel: "gpt" }), history);
});

test("malformed stored model preferences cannot replace valid conversation messages", () => {
  const history = updateAgentConversation(emptyAgentHistory(), "saved", question("保留内容"));
  const raw = { ...history, conversations: [{ ...history.conversations[0], selectedModel: "arbitrary-upstream", imageMode: "invalid" }] };
  const restored = parseAgentHistory(raw).conversations[0];
  assert.equal(restored.selectedModel, undefined);
  assert.equal(restored.imageMode, "include");
  assert.equal(restored.messages[0].parts[0].type, "text");
});

test("a preference change from another tab does not overwrite newer messages", () => {
  const original = updateAgentConversation(emptyAgentHistory(), "shared", question("原问题"), 1, { selectedModel: "gpt", imageMode: "include" });
  const newAnswer = updateAgentConversation(original, "shared", [...question("原问题"), { id: "answer", role: "assistant", parts: [{ type: "text", text: "新回答" }] }], 3);
  const changedModel = updateAgentConversationPreferences(original, "shared", { selectedModel: "glm", imageMode: "exclude" }, 4);
  for (const merged of [mergeAgentHistories(newAnswer, changedModel), mergeAgentHistories(changedModel, newAnswer)]) {
    assert.equal(merged.conversations[0].messages.length, 2);
    assert.equal(merged.conversations[0].selectedModel, "glm");
    assert.equal(merged.conversations[0].imageMode, "exclude");
    assert.equal(merged.conversations[0].updatedAt, 3);
    const checkpoint = updateAgentConversation(merged, "shared", newAnswer.conversations[0].messages, 5, { selectedModel: "gpt", imageMode: "include" }, 1);
    assert.equal(checkpoint.conversations[0].selectedModel, "glm");
    assert.equal(checkpoint.conversations[0].preferencesUpdatedAt, 4);
  }
});

test("the server can complete the same version after closing the tab, without losing files", () => {
  const messages = question("读取附件");
  messages[0].parts.push({ type: "file", mediaType: "text/plain", url: "data:text/plain;base64,dGVzdA==" });
  const reply = (text: string): UIMessage => ({ id: "a", role: "assistant", parts: [{ type: "text", text }] });
  const history = (rows: UIMessage[]) => {
    const result = updateAgentConversation(emptyAgentHistory(), "chat", rows);
    result.conversations[0].cloudVersion = 1;
    return result;
  };
  const remote = history([...question("读取附件"), reply("完整回答")]);
  const partial = { ...reply("完整"), metadata: { answerStatus: "incomplete", canContinue: true } };
  const paused = restoreCloudHistory(history([...messages, reply("完整")]), history([...messages, partial]), () => "unexpected-fork");
  assert.deepEqual(continuationFor(paused.conversations[0].messages), { id: "a", text: "完整" });
  const finished = restoreCloudHistory(paused, remote, () => "unexpected-fork");
  assert.equal(continuationFor(finished.conversations[0].messages), undefined);
  assert.deepEqual(finished.conversations[0].messages[1].parts, reply("完整回答").parts);
  for (const local of [messages, [...messages, reply("完整")]]) {
    const saved = restoreCloudHistory(history(local), remote, () => "unexpected-fork");
    assert.equal(saved.conversations.length, 1);
    assert.deepEqual(saved.conversations[0].messages, [...messages, reply("完整回答")]);
  }
});

test("advancing the remote window keeps older local history without creating a conflict", () => {
  const messages = Array.from({ length: 210 }, (_, i) => ({ ...question(String(i))[0], id: String(i) }));
  const local = updateAgentConversation(emptyAgentHistory(), "chat", messages.slice(0, 209));
  const remote = updateAgentConversation(emptyAgentHistory(), "chat", messages.slice(-200));
  remote.conversations[0].cloudVersion = 2;
  const merged = restoreCloudHistory(local, remote, () => "unexpected-fork");
  assert.equal(merged.conversations.length, 1);
  assert.deepEqual(merged.conversations[0].messages, messages);
});

test("the complete cloud thread fills a same-version window while retaining full local card and file content", () => {
  const file = { type: "file" as const, mediaType: "text/plain", url: "data:text/plain;base64,dGVzdA==" };
  const projected = Array.from({ length: 206 }, (_, index) => ({ ...question(String(index))[0], id: String(index) }));
  const detail = parseAgentThreadDetail({ id: "long", title: "完整记录", updatedAt: 5, cloudVersion: 33,
    modelId: "glm", messages: projected });
  assert.ok(detail);
  assert.equal(detail.selectedModel, "glm");
  const tail = projected.slice(-200);
  tail[0] = { ...tail[0], parts: [...tail[0].parts, file] };
  const local = { ...detail, messages: tail };
  const merged = restoreCloudHistory({ ...emptyAgentHistory(), conversations: [local] },
    { ...emptyAgentHistory(), conversations: [detail] }, () => "unexpected-fork", true);
  const transcript = merged.conversations[0].messages;
  assert.deepEqual(transcript.map(message => message.id), projected.map(message => message.id));
  assert.deepEqual(transcript[6].parts[1], file);
  const request = agentRequestMessages([...transcript, { ...question("续聊")[0], id: "new-question" }]);
  assert.ok(request.length <= 200);
  assert.equal(request.at(-1)?.id, "new-question");
});

test("an older cloud version cannot replace newer messages even with a later local timestamp", () => {
  const original = { ...updateAgentConversation(emptyAgentHistory(), "cloud", question("原始快照"), 9).conversations[0], cloudVersion: 1 };
  const continued = { ...original, messages: [...original.messages, { ...question("续聊")[0], id: "continued" }], updatedAt: 5, cloudVersion: 2 };
  const asHistory = (entry: typeof original) => ({ ...emptyAgentHistory(), conversations: [entry] });
  assert.deepEqual(mergeAgentHistories(asHistory(continued), asHistory(original)).conversations, [continued]);
  assert.deepEqual(restoreCloudHistory(asHistory(continued), asHistory(original), () => "unexpected-fork", true).conversations, [continued]);
});

test("thread pages retain the opaque cursor and expose summaries without message bodies", () => {
  const thread = { id: "older", title: "更早的记录", updatedAt: 5 };
  assert.deepEqual(parseAgentThreadPage({ threads: [{ ...thread, hasSuspendedTask: false, messages: question("正文") }], nextCursor: "cursor" }),
    { threads: [thread], nextCursor: "cursor" });
  assert.throws(() => parseAgentThreadPage({ threads: [thread] }), /invalid thread page/);
});

test("browser scope fingerprints match the server tuple and distinguish both owners and roles", async () => {
  const owner = "owner";
  const role = { channelName: "官服", uid: "123" };
  const scope = await agentHistoryScopeId(agentHistoryScopeKey(owner, role));
  const expected = createHash("sha256").update(JSON.stringify([owner, "arknights", role.channelName, role.uid])).digest("hex");
  assert.equal(scope, expected);
  assert.notEqual(await agentHistoryScopeId(agentHistoryScopeKey("other", role)), scope);
  assert.notEqual(await agentHistoryScopeId(agentHistoryScopeKey(owner, { ...role, uid: "321" })), scope);
  assert.notEqual(await agentHistoryScopeId(agentHistoryScopeKey(owner)), scope);
});

test("legacy import sends a stable copy with text and safe card summaries only", async () => {
  const messages = question("保留问题");
  messages[0].parts.push({ type: "file", mediaType: "text/plain", url: "data:text/plain;base64,dGVzdA==" });
  const taskId = "00000000-0000-0000-0000-000000000000";
  const solve: UIMessage["parts"][number] = { type: "tool-solve_schedule", toolCallId: taskId, input: {}, state: "output-available", output: { taskId, workbenchSession: { private: true } } };
  messages.push({ id: "a", role: "assistant", metadata: { private: true }, parts: [
    { type: "text", text: "<think>internal</think>公开回复" },
    { type: "reasoning", text: "private notes" },
    { type: "tool-query_skills", toolCallId: "skills", state: "output-available", input: { private: true }, output: { private: true } },
    solve,
  ] });
  const entry = updateAgentConversation(emptyAgentHistory(), "legacy-thread", messages, 1).conversations[0];
  const original = structuredClone(entry);
  const imported = await projectLegacyAgentConversation(entry);
  assert.ok(imported);
  assert.match(imported.id, /^legacy-[0-9a-f]{64}$/);
  assert.deepEqual(imported.messages, [
    ...question("保留问题"),
    { id: "a", role: "assistant", parts: [
      { type: "text", text: "公开回复" },
      { type: "tool-query_skills", toolCallId: "skills", state: "output-available", input: {}, output: {} },
    ] },
  ]);
  assert.deepEqual(await projectLegacyAgentConversation(entry), imported);
  assert.deepEqual(entry, original);
  assert.equal(await projectLegacyAgentConversation({ ...entry, messages: [{ id: "a", role: "assistant", parts: [solve] }] }), undefined);
});

test("cloud task status replaces a stale local choice at the same thread version", () => {
  const taskId = "00000000-0000-0000-0000-000000000000";
  const choice = (output: object): UIMessage => ({ id: "a", role: "assistant", parts: [
    { type: "tool-request_plan_choice", toolCallId: taskId, input: {}, state: "output-available", output: { taskId, ...output } },
  ] });
  const history = (reply: UIMessage) => {
    const result = updateAgentConversation(emptyAgentHistory(), "chat", [...question("排班"), reply]);
    result.conversations[0].cloudVersion = 1;
    return result;
  };
  const local = history(choice({ confirmationRequired: true }));
  const finished = choice({ taskState: "completed", selected: 0, basis: "账号快照" });
  const merged = restoreCloudHistory(local, history(finished), () => "unexpected-fork");
  assert.deepEqual(merged.conversations[0].messages[1], finished);
});
