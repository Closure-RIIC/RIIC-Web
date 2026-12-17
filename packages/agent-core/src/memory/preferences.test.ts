import test from "node:test";
import assert from "node:assert/strict";
import type { UIMessage } from "ai";
import { compactHistory, rollingSummary } from "./history.ts";
import { explicitPreferences, inferredPreferences, preferenceKeys, preferencePrompt } from "./preferences.ts";
import { cloudMessages } from "./cloud-messages.ts";

test("only unambiguous, explicit preferences in supported languages are actionable", () => {
  for (const text of ["记住我用 243 布局", "以後預設用 243 佈局", "Remember I use layout 243."]) {
    assert.deepEqual(explicitPreferences(text), [{ key: "layout", value: "243" }]);
  }
  assert.deepEqual(explicitPreferences("以后请简短回答，用主备轮换"), [
    { key: "verbosity", value: "concise" }, { key: "rotation", value: "main_backup_12_12" },
  ]);
  assert.deepEqual(explicitPreferences("忘记我的布局偏好"), [{ key: "layout", value: null }, { key: "allow_two_power_plant", value: null }]);
  assert.deepEqual(explicitPreferences("Forget my preferences").length, preferenceKeys.length);
  for (const text of ["我有 243 位精二干员", "记住我的库存有243份材料", "以后不用 243 布局",
    "请比较 243 和 252 布局", "记住我喜欢 243 或者 252 布局", "翻译“记住我用 243 布局”", "Remember I use layout 252?"]) {
    assert.deepEqual(explicitPreferences(text), []);
  }
});

test("scenario D stores both game preferences and distinguishes repeated choices from hard facts", () => {
  assert.deepEqual(explicitPreferences("平时每天最多上线两次，不接受两发电布局"), [
    { key: "daily_login_frequency", value: "2" }, { key: "allow_two_power_plant", value: "no" },
  ]);
  assert.deepEqual(explicitPreferences("例如平时每天最多上线两次，不接受两发电布局"), []);
  assert.deepEqual(explicitPreferences("平时库存有 243 份材料，今天练了两个干员"), []);
  const choose = "我这次想用 243 布局";
  assert.deepEqual(inferredPreferences(choose, [choose]), []);
  assert.deepEqual(inferredPreferences(choose, [choose, "这次我选243佈局"]), [{key: "layout", value: "243"}]);
  assert.deepEqual(inferredPreferences(choose, [choose, choose, "我这次用252"]), []);
  assert.deepEqual(inferredPreferences("我仓库有 243 份材料", [choose, choose]), []);
});

test("cloud stores only allowlisted tool card states and scoped task references", () => {
  const id = "22345678-1234-1234-abcd-123456789012";
  const message: UIMessage = { id: "result", role: "assistant", parts: [
    { type: "tool-read_schedule", toolCallId: "known", input: { box: "secret" }, state: "output-available", output: { inventory: "secret" } },
    { type: "tool-diagnose_account", toolCallId: "failed", input: { key: "secret" }, state: "output-error", errorText: "secret" },
    { type: "tool-get_gacha_summary", toolCallId: "summary", input: { uid: "secret" }, state: "output-available", output: { availableArchives: ["secret"] } },
    { type: "tool-query_gacha_records", toolCallId: "draws", input: { operatorName: "secret" }, state: "output-available", output: { items: ["secret"] } },
    { type: "tool-unknown", toolCallId: "unknown", input: {}, state: "output-available", output: {} },
    { type: "tool-solve_schedule", toolCallId: "task", input: { box: "secret" }, state: "output-available", output: { taskId: id, proposal: { box: "secret" } } },
  ] };
  const [cloud] = cloudMessages([message]);
  assert.deepEqual(cloud.parts, [
    { type: "tool-read_schedule", toolCallId: "known", input: {}, state: "output-available", output: {} },
    { type: "tool-diagnose_account", toolCallId: "failed", input: {}, state: "output-error", errorText: "" },
    { type: "tool-get_gacha_summary", toolCallId: "summary", input: {}, state: "output-available", output: {} },
    { type: "tool-query_gacha_records", toolCallId: "draws", input: {}, state: "output-available", output: {} },
    { type: "tool-solve_schedule", toolCallId: id, input: {}, state: "output-available", output: { taskId: id } },
  ]);
  assert.deepEqual(cloudMessages([cloud]), [cloud]);
});

test("cloud history retains only the incomplete answer flag, even before the first visible token", () => {
  const parts: UIMessage["parts"] = [{ type: "text", text: "partial" }];
  const partial: UIMessage = { id: "partial", role: "assistant", parts,
    metadata: { answerStatus: "incomplete", replyPersona: "private", trace: { raw: "private" } } };
  const projected = cloudMessages([
    partial, { ...partial, role: "user", id: "question" },
    { ...partial, id: "other", metadata: { answerStatus: "untrusted" } },
    { ...partial, id: "empty", parts: [{ type: "reasoning", text: "private" }] },
  ]);
  assert.deepEqual(projected, [
    { id: "partial", role: "assistant", parts, metadata: { answerStatus: "incomplete" } },
    { id: "question", role: "user", parts }, { id: "other", role: "assistant", parts },
    { id: "empty", role: "assistant", parts: [], metadata: { answerStatus: "incomplete" } },
  ]);
  assert.deepEqual(cloudMessages(projected), projected);
});

test("unknown facts, deleted preferences and paused memory never enter the prompt", () => {
  const rows = [{ key: "roster", value: "999", revision: 1 }, { key: "layout", value: null, revision: 2 }];
  assert.equal(preferencePrompt(rows), "");
  rows.push({ key: "rotation", value: "single_24", revision: 1 });
  assert.match(preferencePrompt(rows), /single_24/);
  assert.doesNotMatch(preferencePrompt(rows), /roster|999|layout/);
  rows.push({ key: "memoryMode", value: "off", revision: 2 });
  assert.equal(preferencePrompt(rows), "");
});

test("a long conversation preserves opening goals, recent turns and image billing without replaying preference commands", () => {
  const messages: UIMessage[] = Array.from({length: 310}, (_, i) => ({
    id: String(i), role: "user", parts: [{type:"text", text: i === 0 ? "opening goal" : "question " + i}],
  }));
  messages[2].parts = [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AAA=" }];
  messages[284].parts = [{type: "text", text: "记住我用 252 布局"}];
  messages[282] = { id: "cut", role: "assistant", metadata: { answerStatus: "incomplete" },
    parts: [{ type: "text", text: "truncated result" }] };
  const summary = rollingSummary(messages);
  assert.match(summary, /opening goal/);
  assert.doesNotMatch(summary, /252 布局|truncated result/);
  assert.ok(summary.length < 3000);
  const compact = compactHistory(messages);
  assert.equal(compact.length, 26);
  assert.equal(compact[0].role, "user");
  assert.deepEqual(compact[1].parts, messages[2].parts);
  assert.deepEqual(compact.slice(-24), messages.slice(-24));
});

test("historical preference edits and echoes cannot reactivate a forgotten preference", () => {
  const history: UIMessage[] = [
    { id: "1", role: "user", parts: [{ type: "text", text: "记住我用 252 布局" }] },
    { id: "2", role: "assistant", parts: [{ type: "text", text: "已记住，以后都用 252。" }] },
    { id: "3", role: "user", parts: [{ type: "text", text: "请忘记我的布局" }] },
    { id: "4", role: "assistant", parts: [{ type: "text", text: "已清除 252。" }] },
    { id: "5", role: "user", parts: [{ type: "text", text: "查下排班" }] },
  ];
  assert.deepEqual(compactHistory(history), [history[4]]);
  assert.deepEqual(compactHistory([history[0]]), [history[0]]);
  assert.equal(history.length, 5);
});

test("memory honors negation, ignores alternatives and keeps one preference per key", () => {
  for (const [text, key, value] of [
    ["我平时不允许两发电", "allow_two_power_plant", "no"],
    ["平時不允許使用兩座發電站", "allow_two_power_plant", "no"],
    ["我平时不接受搓玉", "orundum_farming", "no"],
    ["平时允许使用两座发电站", "allow_two_power_plant", "yes"],
    ["I usually log in twice a day.", "daily_login_frequency", "2"],
    ["I prefer convenience", "schedule_focus", "convenience"],
    ["I usually avoid farming orundum", "orundum_farming", "no"],
    ["我平時習慣搓玉", "orundum_farming", "yes"],
    ["平时每天上线两次，每天最多登录两次", "daily_login_frequency", "2"],
  ]) assert.deepEqual(explicitPreferences(text), [{ key, value }], text);
  for (const text of ["平时每天上线两次或者三次", "平时不一定每天上线两次", "我平时不是每天上线两次",
    "记住我不偏好省心", "平时不接受两发电但偶尔允许两发电", "我平时不搓玉，这次接受搓玉",
    "记住我不想用243布局", "以后我不需要详细回答", "我平时可能每天上线三次", "我平时不拒绝搓玉",
    "平时我朋友每天上线两次", "记住我有243个干员用来排班", "以后我用过243次技能"]) {
    assert.deepEqual(explicitPreferences(text), [], text);
  }
});

test("targeted forget commands cover game preferences without removing unrelated settings", () => {
  for (const [text, key] of [
    ["请忘记我的搓玉偏好", "orundum_farming"], ["刪除我的兩發電偏好", "allow_two_power_plant"],
    ["忘记我的上线次数", "daily_login_frequency"], ["忘记我的排班目标", "schedule_focus"],
    ["Forget my login frequency", "daily_login_frequency"], ["Remove my orundum farming preference", "orundum_farming"],
  ]) assert.deepEqual(explicitPreferences(text), [{ key, value: null }], text);
  for (const text of ["忘记我的所有偏好", "清除全部长期偏好", "Forget all my preferences"]) {
    assert.deepEqual(explicitPreferences(text), preferenceKeys.map(key => ({ key, value: null })));
  }
  assert.deepEqual(explicitPreferences("请不要忘记我的搓玉偏好"), []);
});
