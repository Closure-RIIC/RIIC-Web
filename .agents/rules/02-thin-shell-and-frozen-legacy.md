---
trigger: glob
globs: "**/apps/arknights/src/**, **/apps/endfield/src/**, **/scripts/**"
description: "Web 薄壳红线、双游戏工作区边界、遗留冻结文件防扩写护栏"
---

# 薄壳红线与遗留冻结护栏

1. **禁写力学与正则解析器**：所有方舟排班算法、效率公式、心情模拟与 MAA/Mower 解析导出规则唯一真源在上游 `ArkInfraCalc`。严禁在 `apps/arknights` 或 `scripts/` 中新增干员技能正则解析器、魔法常数表或效率重算函数。
2. **遗留冻结诱饵禁改**：以下历史残留文件仅作渐进清退与局部兼容，**禁止往里扩写新干员机制或规则补丁**：
   - `apps/arknights/src/manual-schedule-evaluator.ts`
   - `apps/arknights/src/manual-schedule-native-evaluator.ts`
   - `apps/arknights/src/lib/infra-eval/client.ts`
   - `apps/arknights/src/mood-simulation/engine.ts`、`mood-simulation/catalog-additions.ts`
   - `apps/arknights/src/mower-plan.ts`
3. **工作区物理隔离**：严禁 `apps/arknights` 与 `apps/endfield` 互相导入，严禁浏览器包引入 `@riic/platform-server`。共享组件只能放入 `packages/ui-primitives`、`packages/shell` 或 `packages/platform`。
4. **文档规范**：改完后必须运行 `npm run check:public-repository && npm run test:workspace && npm run check:types`。
