---
trigger: glob
globs: "**/packages/contracts/**, **/packages/platform-server/src/infra.ts, **/packages/platform-server/src/solver-*.ts, **/packages/platform-server/src/public-plan.ts, **/packages/platform-server/src/plan-cache-key.ts, **/packages/platform-server/src/api-contract.ts, **/apps/arknights/src/app/api/**, **/apps/arknights/src/routes/api.*.ts"
description: "HTTP v1 跨仓契约对齐、TS 可选字段隐性擦除防范、缓存键与白名单脱敏强制护栏"
---

# 跨仓契约与白名单投影护栏

1. **禁止手改契约文件**：`packages/contracts/solver-http.ts` 由上游 Rust `ArkInfraCalc` 经 `infra-cli export-contracts` 生成，禁止在 Web 仓手工增删字段或类型。
2. **排查 TS 类型擦除盲区**：
   - TS 可选属性 `?:` 碰上 Rust `#[serde(default)]` 不会触发编译报错，但漏传（如 `rotation_mode`、`execution_complete`、`profile_key`、`export_cycle`）会静默改变后端行为；修改调用方必须对照上游 `contracts.rs` 默认值逐项核对。
   - 严禁在 Web 路由/校验层（`api-contract.ts`、`app/api/**`）比上游 Rust OpenAPI 多加阻断性校验，也严禁吞掉 `warnings`、`lossy_notes` 与周期信息。
3. **投影与脱敏同步**：Rust 返回新字段或扩展结构时，必须同步更新 `packages/platform-server/src/public-plan.ts` 白名单投影与脱敏规则，严禁 `{ ...raw }` 裸透传内部诊断或路径。
4. **缓存键联动**：任何影响求解或评估结果的入参变更，必须同步进 `plan-cache-key.ts`，防止命中跨开关脏缓存。
5. **验收**：必须跑通 `npm run check:types && npm run test:platform && npm run test:api-contract`，涉及前后端联调变更须额外附真实 `http-serve` 往返验证说明。
