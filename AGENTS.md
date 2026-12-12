# RIIC-Web Agent 协作指南

本文件为 `RIIC-Web` 与所有工作树共享的公开工程总纲；本机私有扩展（如 `AGENTS.local.md`）按需叠加且不得违背本纲领，严禁写入本机绝对路径、服务器 IP、私网主机名或凭据。

## 1. 授权与保存

- 按授权的工作树、写入范围和产线推进，每条产线单一 writer，保留他人改动，保留可恢复检查点。
- 开工前写清用户可见结果、实际入口与失败时的业务后果；既有授权覆盖的工作直接推进，越权或需裁决的产品语义变更暂停依赖部分。
- 提交公开配置前执行 `npm run check:public-repository`；私有运维资料、本机路径、凭据和用户数据仅留在授权私有来源。

## 2. Web 薄壳与数据边界

- **薄壳边界**：本仓只负责 UI、账号、云同步、森空岛和计费；方舟机制、排班、心情与 MAA/Mower 语义由上游 `ArkInfraCalc` 独占。严禁 `apps/arknights` 与 `apps/endfield` 互导，严禁浏览器包引入 `@riic/platform-server`；冻结遗留清单由 `scripts/check-frozen-legacy.mjs` 统一维护，禁止在冻结文件扩写新机制。
- **契约与脱敏**：[solver-http.ts](packages/contracts/solver-http.ts) 仅由上游 `infra-cli export-contracts` 生成并同步，禁止手改；核对 TS `?:` 与 Rust `#[serde(default)]` 语义、缓存键（`plan-cache-key.ts`）、白名单投影（`public-plan.ts`）与 `warnings` / `lossy_notes` 透传。真源冲突按用户当前裁决处理，缺游戏真源依据标 `knowledge-gap` 停手确认。
- **玩家资产零丢失与迁移账本**：升级本地存储或 DB Schema 必须保住所有历史版本玩家资产，旧计算结果失效仅剥离 `result` 并亮显式重算提示；数据库迁移经 `scripts/migrate-db.mts` 只读账本预检核对 `(created_at, hash)` 前缀，拦截时间倒挂静默跳过与未知 hash 孤儿漂移。

## 3. 验收、风险分级与发布

- 表结构、资金/计费、鉴权、提示词/模型、公共契约与发布门禁按高风险处理：先审受影响契约，候选完成后独立复审，两轮内收口，未解阻断项继续阻断合并与发布。
- 使用候选制品经 Web 真实入口（含 `SolverHttpClient` 与 Worker）验证预期成功、最小非法 4xx 拒绝与失败无副作用；启用功能缺必要依赖时必须 fail-closed 报错，严禁默认跳过或静默兜底。
- 真实场景与反测试剧场规则见 `real-contract-e2e-gate`；必测报告经 `scripts/check-required-results.mjs` 核对，缺报告、零执行、跳过或候选 SHA 不匹配一律不得标为通过。保留行为、迁移、资金与隐私回归测试。
- 跨仓或跨线变更按 `riic-cross-repo-sync` 核对配对制品、迁移与回滚矩阵，通过受信发布入口激活并核对生效 SHA、健康检查与关键业务终态。

## 4. 按需入口

- 路径规则：`.agents/rules/01-contract-and-projection.md` · `02-thin-shell-and-frozen-legacy.md` · `03-asset-zero-loss.md` · `04-anti-test-theater.md`
- 按需 Skills：`game-truth-source-gate` · `player-asset-zero-loss` · `third-party-schedule-contract` · `real-contract-e2e-gate`
- 任务简报模板与文档：[任务简报](.agents/PROMPT_TEMPLATES.md) · [工作区边界](docs/WORKSPACES.md) · [支付链路](docs/PAYMENT_CHAIN.md) · [发布指南](docs/PR_RELEASE_GUIDE.md) · [贡献指南](CONTRIBUTING.md)
