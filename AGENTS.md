# RIIC-Web Agent 协作指南

本文件为 `RIIC-Web` 与所有工作树共享的公开工程总纲；本机私有扩展（如 `AGENTS.local.md`）按需叠加且不得违背本纲领，严禁写入本机绝对路径、服务器 IP、私网主机名或凭据。

## 核心工程红线

1. **尊重已有工作**：按授权的工作树与写入范围推进，保留其他维护者和用户已有改动，不做未授权破坏性 Git 操作。
2. **公开仓脱敏**：提交前通过 `npm run check:public-repository`；严禁提交凭据、真实用户数据、私有部署文档、服务器 helper 或求解器二进制。
3. **薄壳与工作区隔离**：本仓只负责 UI、账号、云同步、森空岛和计费；严禁 `apps/arknights` 与 `apps/endfield` 互导，严禁浏览器包引入 `@riic/platform-server`；冻结遗留清单以 `scripts/check-frozen-legacy.mjs` 为唯一真源，禁止向冻结文件扩写新机制。
4. **上游契约单一真源**：方舟基建机制、排班、心情与 MAA/Mower 语义由上游 `ArkInfraCalc` 独占；[solver-http.ts](packages/contracts/solver-http.ts) 仅由上游 `infra-cli export-contracts` 生成同步，禁止手改，须联动核对 TS `?:` / Rust `#[serde(default)]`、缓存键（`plan-cache-key.ts`）与白名单投影（`public-plan.ts`），严禁吞掉 `warnings` / `lossy_notes`。
5. **玩家资产零丢失**：升级 `persistence.ts`、`manual-schedule.ts` 或云同步时必须无损兼容所有历史版本玩家资产；旧计算结果失效只允许剥离 `result` 并显式提示重算；云同步严格校验 `revision` 与 `cloudWorkspaceFingerprint`。
6. **数据库迁移与高风险变更**：`drizzle/` 迁移须经 `scripts/migrate-db.mts` 账本前缀/hash 校验（禁止改写已提交迁移或时间倒挂）；表结构、计费、鉴权、公共契约与发布门禁变更须经独立复核并实测合法正例与最小非法 4xx 拒绝（失败无副作用）。
7. **反虚假验证**：禁止源码字符串扫描冒充测试，禁止删弱有效保护测试，启用能力缺依赖时须 fail-closed 报错；汇报必须区分「静态/Mock」与「真实进程/隔离 PG 实测」。
8. **受信发布**：通过现有双分支 PR 与受信发布流程推进，核对候选 SHA、健康检查与实际生效版本，如实报告已完成、失败与未验证项。

## 按需入口

- 领域 Skills：
  - `game-truth-source-gate`（游戏静态数据、译名、预设布局与 `sync-*` 资源核验）
  - `player-asset-zero-loss`（本地存储、手排草稿、云同步、森空岛恢复与 DB 迁移）
  - `third-party-schedule-contract`（MAA/Mower 导入导出、海报投影与 HTTP v1 真实契约冒烟）
- 核心参考文档：[贡献指南](CONTRIBUTING.md) · [双应用工作区](docs/WORKSPACES.md) · [支付链路](docs/PAYMENT_CHAIN.md) · [发布指南](docs/PR_RELEASE_GUIDE.md) · [仓库管理清单](docs/REPOSITORY_ADMIN_CHECKLIST.md)
