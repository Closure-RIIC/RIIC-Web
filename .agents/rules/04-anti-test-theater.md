---
trigger: glob
globs: "**/*.test.*, **/*.integration.test.*, **/e2e/*.spec.ts, **/e2e/*.fixture.ts"
description: "禁止测试剧场（源码字符串扫描、失真 Mock、孤儿测试与删除有效保护测试）"
---

# 反测试剧场护栏

1. **禁止源码扫描伪测试**：严禁用 `readFileSync` 读取业务源码再做 `indexOf` / `includes` / 正则匹配来冒充测试。
2. **Mock 必须遵循真实契约**：在单测或 Playwright `page.route` 中模拟后端响应时，响应体必须严格对齐 `contracts/solver-http.ts` 与 `PublicApiError` 标准信封（`{ success, data / error: { code, message, retryable }, requestId }`）；禁止手写纯文本、随意简化 JSON 或使用 `as never` 绕过契约。
3. **禁止删改测试迎合坏代码**：严禁为了跑绿 CI 而删除或弱化既有安全、隐私脱敏、无损迁移、计费或有效业务回归测试；若旧测试确实被新架构语义取代，先与用户确认并登记替代验收覆盖。
4. **禁止孤儿测试**：新增单测文件必须注册进 `package.json` 对应测试脚本。
5. **汇报拆分**：涉及 Mock 的验收结论必须显式分开标注「Mock 覆盖范围」与「真实 `http-serve` / 隔离 PG 实测覆盖」。
