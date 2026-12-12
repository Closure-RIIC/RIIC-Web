---
trigger: glob
globs: "**/persistence.ts, **/manual-schedule.ts, **/cloud/**, **/useAccountCloudWorkspace.tsx, **/skland-restore-guard.ts, **/packages/platform-server/src/workspace.ts, **/drizzle/**"
description: "玩家本地存储、手排草稿、云端工作区同步与数据库迁移零丢失红线"
---

# 玩家资产零丢失护栏

1. **全版本向后兼容（禁清档）**：升级 `persistence.ts`、`manual-schedule.ts` 或 `drizzle/` Schema 时，必须保证对**当前 `SESSION_VERSION` 及所有更早历史版本**无损兼容；严禁以提升版本号为由清空、覆盖或删除玩家旧版 `layout`、`operbox`、`localLayoutBackup`、手排草稿或历史收藏。
2. **旧结果剥离保留资产**：旧计算结果格式不兼容时，只允许剥离 `result` 并亮出显式重算状态（`legacyResultRejected` / `legacy_recalculation_required`），其余核心资产原样保留。
3. **云同步并发防覆盖**：上传/恢复必须校验 `revision` 与 `cloudWorkspaceFingerprint`（冲突返回 `AIC-DATA-8005` 交用户确认），严禁空状态覆盖云端或跳过 `SklandRestoreGuard` 世代校验。
4. **禁删保护测试**：严禁删除或改弱历史快照读入、无损迁移、隐私脱敏与计费回归测试。
5. **验收**：必须运行 `npm test`（覆盖持久化/云同步/恢复守卫）与 `npm run test:auth-integration`（仅连隔离测试库）。
