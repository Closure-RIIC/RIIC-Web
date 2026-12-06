import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { localizedOperationError } from "./operation-error-presentation.ts";

test("known task failures follow the display locale without changing task state", () => {
  const message = "任务已经开始计算，暂时无法取消；完成后仍会保留结果。";
  assert.equal(localizedOperationError(message, "zh-CN"), message);
  assert.match(localizedOperationError(message, "zh-TW"), /任務已開始/);
  assert.match(localizedOperationError(message, "en"), /cannot be cancelled/);
});
test("poster validation preserves identifiers and multiline diagnostics", () => {
  assert.equal(localizedOperationError("第 2 班的 阿米娅 重复入驻。\ntrade_1 的 AUTO 槽位重复。", "en"),
    "Shift 2 assigns 阿米娅 more than once.\ntrade_1 has duplicate AUTO slots.");
  assert.equal(localizedOperationError("upstream: custom diagnostic", "zh-TW"), "upstream: custom diagnostic");
});
test("poster 4xx server errors translate across zh-CN, zh-TW, and en", () => {
  const cases = [
    ["本地作业库已满，请使用文件分享。", "本地作業庫已滿", /library is full/],
    ["作业码应为 12 位字母数字。", "12 位英數字元", /12 alphanumeric/],
    ["未找到作业。请确认作业码和网站地址；本地作业码只在生成它的服务中有效。", "找不到作業", /Schedule not found/],
    ["请在本站生成作业码。", "請於本站產生作業碼", /on this site/],
  ] as const;
  for (const [source, twExpected, enPattern] of cases) {
    assert.equal(localizedOperationError(source, "zh-CN"), source);
    assert.ok(localizedOperationError(source, "zh-TW").includes(twExpected));
    assert.match(localizedOperationError(source, "en"), enPattern);
  }
});
