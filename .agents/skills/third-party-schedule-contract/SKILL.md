---
name: third-party-schedule-contract
description: >-
  规范 MAA（JSON/autofill/多周期）与 Mower（plan1）排班导入导出、手排页面导出边界与海报数据投影。
  在修改 api/schedule/{import,export}、MaaImportDialog、manual-schedule.ts、manual-plan-result.ts、
  maa-safety.ts、mower-plan.ts 或相关导出/告警 UI 时触发；纯样式或账号计费不触发。
---

# 第三方排班生态契约（MAA / Mower / 海报）

## 1. 单一解析导出真源
- MAA 与 Mower 的导入解析和导出生成唯一真源在**上游 Rust**（`ArkInfraCalc/crates/infra-core/src/export/{maa,mower}.rs`）。
- Web 侧一律经 `POST /api/schedule/import` 与 `POST /api/schedule/export`（强类型同构契约 `ContractScheduleModel`，`contract_version = 2`）与上游交互，**严禁在前端重新实现解析、重排、效率重算或房间默认补全**。
- 遗留 `apps/arknights/src/mower-plan.ts` 仅作兼容冻结引用，禁止往里扩写导出转换逻辑。

## 2. 必须守住的 5 项结构语义
1. **单班合法（`single_24`）**：`shifts.length === 1` 合法，禁止拦截或强行扩成多班；`operbox` 为空数组时也允许导入并走后端投影。
2. **宿舍 `autofill: Option<bool>` 四分支**：未改候选房省略、显式关闭传 `false`、启用并改槽位保留 `autofill_slots`、5 床满锁宿舍强制 `false`——严禁前端统一覆盖。
3. **多周期与 `dorm_locks` 透传**：保留 `cycles`、`export_cycle`、`maa_documents_by_cycle` 与 `"<shift>:<op>"` / `"<cycle>:<shift>:<op>"` 锁格式；`auto_rotation` 需准确透传 `rotation_mode`、`execution_complete`、`profile_key` 与 `preserve_fresh_candidates`。
4. **告警与降级提示零丢弃**：上游返回的 `warnings`、`lossy_notes`、缺位提示必须在 UI 清晰展示，严禁过滤吞掉。
5. **入站出站脱敏**：经 `maa-safety.ts` 与 `public-plan.ts` 白名单过滤，严禁 `{ ...raw }` 透传服务器路径或未知诊断字段；清空 `maa_groups` 时显式传 `[]`，排查 TS 可选 `?:` 与 Rust `#[serde(default)]` 的隐性差异。

## 3. 验收门禁与真实契约核验
- 基础门禁：`npm run check:public-repository && npm run check:frozen-legacy && npm run check:types && npm run test:maa-export`。
- 涉及 HTTP v1 契约、求解器消费链路或导出字段变动时：
  - 使用待发布候选求解器二进制运行 `REQUIRE_HTTP_CONTRACT_SMOKE=1 node scripts/http-contract-smoke.mjs --report <path>` 并通过 `node scripts/check-required-results.mjs --report <path> --candidate-sha <sha>` 校验，经 `SolverHttpClient` 验证合法正例与最小非法 4xx 拒绝（无副作用）。
  - 编写 Mock 时必须使用真实 `PublicApiError` 与 `ContractScheduleModel`（`contractVersion: 2`）信封，见 [references/envelope-builders.md](references/envelope-builders.md)；汇报须分栏列出静态/Mock 与真实 `http-serve` 实测结果。
