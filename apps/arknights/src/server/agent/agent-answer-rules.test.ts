import assert from "node:assert/strict";
import test from "node:test";

import { AGENT_ANSWER_RULES } from "./persona.ts";

test("shared answer rules require a successful receipt before claiming completion", () => {
  assert.match(AGENT_ANSWER_RULES, /只有本轮工具调用真实成功并拿到对应结果回执/);
  assert.match(AGENT_ANSWER_RULES, /未调用工具、调用失败或超时、参数被拒、结果为空或只有计划时/);
  assert.match(AGENT_ANSWER_RULES, /不得用“已处理”“正在后台处理”“稍后再看”等说法代替实际结果/);
});

test("shared answer rules forbid invented process, artifacts, and stale claims", () => {
  assert.match(AGENT_ANSWER_RULES, /不得编造过程或产物/);
  assert.match(AGENT_ANSWER_RULES, /不得虚构工具调用、查询、测试、数据来源、版本、页码、数值、耗时、进度、任务编号、产物 ID、卡片、链接或文件/);
  assert.match(AGENT_ANSWER_RULES, /不得把上一轮的回答或仅有意图当作已执行/);
  assert.match(AGENT_ANSWER_RULES, /不得为了维持前文或人设重复错误结论/);
});

test("shared answer rules distinguish evidence from defaults and keep persona subordinate", () => {
  assert.match(AGENT_ANSWER_RULES, /工具未返回的字段就是未知，不得补造/);
  assert.match(AGENT_ANSWER_RULES, /示例 Box、默认值、理论模板、历史排班必须如实标明/);
  assert.match(AGENT_ANSWER_RULES, /不能只报编号就当完整布局/);
  assert.match(AGENT_ANSWER_RULES, /人格决定口吻，不改变语言规范、权限、计费、工具能力和事实优先级/);
});
