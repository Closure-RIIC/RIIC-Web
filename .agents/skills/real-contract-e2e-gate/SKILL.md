---
name: real-contract-e2e-gate
description: >-
  在改动测试、API 路由契约、移动端响应式弹窗或修复线上 Bug 时，阻止测试剧场并规范真实契约与多端验证。
  在新增或编辑 *.test.* / e2e/*.spec.ts、修改 API 接口报错结构或排查线上回归缺陷时触发；纯文档错字修正不触发。
---

# 反测试剧场与真实契约验收门禁

## 1. 严打三类测试剧场
1. **禁止源码扫描伪测试**：禁止 `readFileSync` 读取业务文件再匹配字符串 `includes/indexOf` 来代替行为验证。
2. **禁止失真 Mock 假绿**：Mock 响应必须遵循真实契约结构（详见 [references/envelope-builders.md](references/envelope-builders.md)），禁止在 `page.route` 里塞纯文本报错或手写缺字段假 JSON 掩盖真实 API 行为。
3. **禁止孤儿测试与放宽门禁**：新增单测必须加入 `package.json` 测试命令；禁止为了绕过失败而往 `ci-change-scope.mjs` 添加豁免规则。

## 2. 最小真实回归闭环
1. **先找 Earliest Owner**：定位最早放行错误状态的模块，禁止下游用 `catch` 吞错、`.filter()` 静默丢数据或回退默认结果掩盖故障。
2. **改前必败、改后必过**：每个修复用例必须包含至少 1 个「合法边界正例」与 1 个「最小非法反例」。
3. **跨仓契约涉真进程**：修改前后端接口或导出逻辑时，除 Mock 单测/E2E 外，必须在本地起真实 `infra-cli http-serve` 验证至少 1 组真实往返请求（含 4xx 负例）。

## 3. 验收汇报格式（强制分栏）
- **Mock 覆盖边界**：列出运行的单测 / Playwright 项目（含 `chromium` / 移动端视口）及 Mock 前提。
- **真实进程实测**：列出本地 `http-serve` / 隔离 PG 测试库的实跑命令与退出码，未跑则如实说明，严禁混为一谈。
