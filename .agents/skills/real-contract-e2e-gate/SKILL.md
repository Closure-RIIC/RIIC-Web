---
name: real-contract-e2e-gate
description: >-
  校验生产组装、真实 HTTP 契约消费端、Worker、隔离数据库和必测场景结果。
  在新增或修改测试、API 契约、求解器消费链路或修复线上缺陷时触发。
---

# 真实入口验收与必跑门禁

1. **先写清业务终态与反例**
   - 写清预期发生的业务效果、最小非法输入以及失败后不得发生的副作用。
   - 资金与持久化写入以账本或落库状态为证据；队列与求解以实际执行终态为证据，禁止只靠日志文案或源码字符串匹配充数。

2. **真实组装、必跑不跳过**
   - 用待发布候选制品和真实启动/消费入口验证：`scripts/http-contract-smoke.mjs` 默认 **fail-closed**，找不到二进制、协议不兼容或启动失败直接返回非零退出码（`--allow-skip-missing-binary` 仅限无二进制纯本地开发，CI 强制设置 `REQUIRE_HTTP_CONTRACT_SMOKE=1`）。
   - 必须经过 Web 自己的消费端封装（`SolverHttpClient` / 服务端路由 / Worker）跑通至少 1 条合法请求与 1 条最小非法 4xx 拒绝（并验证拒绝后无副作用）；直接 `fetch` 求解器仅作故障定位补充。
   - 启用功能缺少必要适配器、数据库或兼容能力时，须在启动期、readiness 或实际入口明确报错，并实测该失败路径。

3. **必测报告核对与反测试剧场**
   - 发布与 CI 检查必须调用 `scripts/check-required-results.mjs` 核对结构化测试报告：报告不存在、为空、必测场景未执行/跳过/失败、或 `candidate_sha` 不匹配一律 fail-closed。
   - 仅允许按既定变更范围跳过无关非必测场景并说明原因；禁止 `readFileSync + includes` 源码扫描伪测试、禁止孤儿测试（新增单测须接入 `package.json`）、Mock 响应必须使用 [references/envelope-builders.md](references/envelope-builders.md) 真实契约信封。
   - 汇报必须分栏列出「Mock/单测覆盖边界」与「真实进程/隔离 PG 实测结果及退出码」，严禁混为一谈。
