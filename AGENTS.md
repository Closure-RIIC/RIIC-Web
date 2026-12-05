# RIIC-Web Agent 协作宪法（公开通用版）

本文件为 `RIIC-Web` 与所有工作树（worktree）共享的工程总图。如本机存在未入库的 `AGENTS.local.md` 或私有扩展 Skill，可按需叠加使用，但不得违背本文件红线；本文件严禁写入任何本机绝对路径、服务器 IP、私网主机名或凭据。

## 1. 首屏五条铁律（最高优先级）

1. **薄壳边界**：本仓只负责 UI、账号/云同步、森空岛接入与计费。**一切基建排班求解、效率公式、心情模拟与 MAA/Mower 解析导出规则的唯一真源在上游 Rust 仓库 `ArkInfraCalc`**；严禁在 Web 代码或 `scripts/` 中新增力学公式、正则技能编译器或第二套调度/导出逻辑。
2. **玩家资产零丢失**：升级本地存储或数据库 Schema 时，必须保证对**当前 `SESSION_VERSION` 及所有历史版本**无损兼容；若旧计算结果不兼容，仅允许剥离 `result` 并亮出显式重算提示（如 `legacyResultRejected` / `legacy_recalculation_required`），**严禁删除或覆写玩家 `layout`、`operbox`、`localLayoutBackup`、手排草稿或历史收藏**。
3. **契约与脱敏铁律**：禁止手改生成契约 [solver-http.ts](packages/contracts/solver-http.ts)（只能由上游 `infra-cli export-contracts` 生成并同步）；排查 TS 可选字段 `?:` 与 Rust `#[serde(default)]` 的隐性差异，禁止比上游多加前置拒收校验；禁止吞掉或隐藏 `warnings` / `lossy_notes`；出站 DTO 必须经 `packages/platform-server/src/public-plan.ts` 白名单与脱敏。
4. **工作区隔离与反测试剧场**：`apps/arknights` 与 `apps/endfield` 严禁互相导入；浏览器共享包严禁引入 `@riic/platform-server`；本仓**必须编写并运行**真实行为级 `node:test` 与 Playwright E2E（严禁 `readFileSync + includes` 伪测试、严禁孤儿测试、严禁擅自删除安全/迁移/隐私测试；Mock 响应必须贴合真实 `PublicApiError` / Contract 信封）。
5. **游戏机制不确定的直接停手问**：找不到锁定外部真源（方舟 `RIIC-knowledge` / 终末地 `packages/endfield-data/sources.json`）依据的数值、解锁门槛与设施等级，立刻标为 `knowledge-gap` 停下来确认，严禁凭记忆瞎编。

## 2. 四层真源顺序

`1. 用户当前明确裁决` > `2. 上游 Rust 契约与核心文档` > `3. 当前源码与生成类型` > `4. 历史归档与旧 fixture`（两份核心说明冲突时停下来交用户裁决）。

## 3. 遗留冻结诱饵清单（禁止往里扩写新机制）

下列历史过渡文件仍在仓内保留用于兼容或逐步清退，**严禁把它们当成新功能入口往里补技能、公式或规则**：
- `apps/arknights/src/manual-schedule-evaluator.ts`
- `apps/arknights/src/manual-schedule-native-evaluator.ts`
- `apps/arknights/src/lib/infra-eval/client.ts`
- `apps/arknights/src/mood-simulation/engine.ts`、`apps/arknights/src/mood-simulation/catalog-additions.ts`
- `apps/arknights/src/mower-plan.ts`

## 4. 一页纸日常路由表（按需打开对应 Skill）

| 需求类型 | 先看目录 / 入口 | 必激活路径规则 / Skill | 最低验收命令（Node >= 22.12） |
|---|---|---|---|
| **UI / 样式 / 三语文案** | `apps/*/src/components`、`apps/arknights/messages/` | `02-thin-shell-and-frozen-legacy.md` | `npm run check:public-repository && npm run test:workspace && npm run check:types`（方舟加 `check:i18n`；终末地加 `test:endfield`） |
| **新干员 / 游戏数据 / 译名** | `ArkInfraCalc/data/`（方舟）；`packages/endfield-*`、`scripts/sync-*` | `game-truth-source-gate` | `npm run assets:check && npm run check:i18n && npm run check:types` |
| **排班页 / 海报 / MAA·Mower** | `api/schedule/{import,export}`、`manual-schedule.ts` | `third-party-schedule-contract` + `01-contract-and-projection.md` | `npm run test:api-contract && npm test && npm run check:types` |
| **跨端 HTTP 契约变更** | `packages/contracts/solver-http.ts`、`platform-server/src/{infra,solver-http-client,public-plan,plan-cache-key}.ts` | `01-contract-and-projection.md`（联动上游 `riic-cross-repo-sync`） | 上游 `export-contracts` + `http-serve` 实测；下游 `check:types && test:platform && test:api-contract && build:all` |
| **本地缓存 / 云同步 / 账号 / 计费** | `persistence.ts`、`workspace.ts`、`cloud-sync.ts`、`server/billing/*`、`drizzle/*` | `player-asset-zero-loss` + `03-asset-zero-loss.md` | `npm test && npm run test:auth-integration`（仅隔离测试库） |
| **测试 / E2E / 线上 Bug 回归** | `*.test.*`、`e2e/*.spec.ts` | `real-contract-e2e-gate` + `04-anti-test-theater.md` | 合法+非法双边界复现 + `check:public-repository && test:api-contract && check:types` |

- 同事防许愿发令模板清单见 [`.agents/PROMPT_TEMPLATES.md`](.agents/PROMPT_TEMPLATES.md)。
- 文档总览参考：[工作区边界](docs/WORKSPACES.md)｜[支付链路](docs/PAYMENT_CHAIN.md)｜[发布指南](docs/PR_RELEASE_GUIDE.md)｜[贡献指南](CONTRIBUTING.md)。
