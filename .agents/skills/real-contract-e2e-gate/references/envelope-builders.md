# 标准契约与错误信封 Mock 规范

在编写 Playwright `page.route` 或节点测试 Mock 时，禁止手写纯文本响应或随意省略必填字段，必须对齐真实服务端出站契约：

1. **错误信封（`PublicApiError` 标准格式）**：
   ```json
   {
     "success": false,
     "error": {
       "code": "AIC-PLAN-3004",
       "message": "可读的错误说明",
       "retryable": false
     },
     "requestId": "req-test-001"
   }
   ```
2. **成功排班载荷（`ContractScheduleModel` / `PublicPlanData`）**：
   - 必须从 `packages/contracts/solver-http.ts` 与 `packages/platform-server/src/public-plan.ts` 导出类型校验（禁止 `as never` / `as any` 强转掩盖缺字段）。
   - 必须使用 `contractVersion: 2`（`schedule.shifts[]` 同构模型，含 `rotation_mode`、`execution_complete`、`profile_key`、`warnings`、`lossy_notes` 等完整骨架），严禁继续使用已退役的 `{ maa, rotation }` 双轨结构作为现行成功夹具。
