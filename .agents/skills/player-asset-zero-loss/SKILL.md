---
name: player-asset-zero-loss
description: >-
  保护玩家本地 localStorage 会话、手排草稿、海报草稿、云端工作区同步、森空岛绑定恢复与数据库迁移。
  在修改 persistence.ts、manual-schedule.ts 存储版本逻辑、cloud-sync.ts、useAccountCloudWorkspace.tsx、
  skland-restore-guard.ts、workspace.ts 或 drizzle/ 迁移脚本时触发。
---

# 玩家资产零丢失与平滑升级红线

## 1. 核心保护原则（面向全部历史版本）
1. **升级禁清档**：`persistence.ts`（覆盖 **当前 `SESSION_VERSION` 及所有更早历史版本**）与 `manual-schedule.ts` 升级存储格式时，必须先无损读取并迁移核心资产：
   - 玩家已配置好的 `layout`、`operbox`、`localLayoutBackup`、干员池来源标记（含 `!CLIENT_SKLAND_ENABLED` 场景）与历史收藏，**任何版本升级都绝对不能顺手删除或覆写重置**。
   - 若旧版本排班计算结果（`result`）因协议升级而失效，只允许剥离 `result` 并亮出显式状态（`legacyResultRejected` / `legacy_recalculation_required`），其余资产原样保留；旧版手排草稿受 `legacy_incompatible` 保护，避免静默裁剪未识别干员后写回覆盖。
2. **云端并发与回跳防护**：
   - 上传/恢复云工作区必须校验 `revision` 与 `cloudWorkspaceFingerprint`（冲突抛 `AIC-DATA-8005` 交用户裁决），严禁未登录态或空本地状态自动覆盖云端。
   - 森空岛异步全量/增量恢复必须经 `SklandRestoreGuard` 世代校验，过期响应丢弃；禁止把完整敏感凭据或长响应原样写入长期持久化。
3. **数据库无损迁移**：`drizzle/` 迁移脚本须向后兼容，新增字段带安全默认值或允许可空过渡，大表变更考虑锁等待与可回滚。
4. **计费 fail-closed**：先验证权限并锁行记账，再写入或输出流，时间判定使用数据库一致时钟。
5. **严禁删改历史快照测试**：禁止为迁就迁移代码而篡改旧版本 JSON 快照或删除既有迁移/隐私/计费测试。

## 2. 常见坑（Gotchas）
- **历史翻车**：曾出现升到新 `SESSION_VERSION` 时在代码里写“不匹配不迁移直接删键”，随后又在 E2E seed 改种新版数据来掩盖清档失败。**动版本号前先想旧用户怎么无损读，再动代码。**

## 3. 验收门禁
- 基础门禁：`npm run check:public-repository && npm run check:types && npm run lint && npm run build:ci:arknights`。
- 涉及持久化、云同步或恢复守卫时，构造历史版本快照与并发冲突反例实跑验证（隔离执行，不改动用户生产数据）。
- 涉及数据库迁移或计费落库时，连隔离 PostgreSQL 实例运行 `npm run db:migrate`（`scripts/migrate-db.mts` 账本前缀/hash 校验）并验证真实 SQL 读写终态，严禁连生产库。
