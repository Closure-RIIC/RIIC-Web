import test from "node:test";
import assert from "node:assert/strict";
import type { UIMessage } from "ai";
import { compactHistory, rollingSummary } from "./history.ts";
import { explicitPreferences, preferencePrompt } from "./preferences.ts";

test("only unambiguous, explicit preferences in supported languages are actionable", () => {
  for (const text of ["记住我用 243 布局", "以後預設用 243 佈局", "Remember I use layout 243."]) {
    assert.deepEqual(explicitPreferences(text), [{ key: "layout", value: "243" }]);
  }
  assert.deepEqual(explicitPreferences("以后请简短回答，用主备轮换"), [
    { key: "verbosity", value: "concise" }, { key: "rotation", value: "main_backup_12_12" },
  ]);
  assert.deepEqual(explicitPreferences("忘记我的布局偏好"), [{ key: "layout", value: null }]);
  assert.deepEqual(explicitPreferences("Forget my preferences").length, 3);
  for (const text of ["我有 243 位精二干员", "记住我的库存有243份材料", "以后不用 243 布局",
    "请比较 243 和 252 布局", "记住我喜欢 243 或者 252 布局", "翻译“记住我用 243 布局”", "Remember I use layout 252?"]) {
    assert.deepEqual(explicitPreferences(text), []);
  }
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
  const summary = rollingSummary(messages);
  assert.match(summary, /opening goal/);
  assert.doesNotMatch(summary, /252 布局/);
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
