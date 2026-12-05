# 游戏静态数据与规则真源锚点

## 1. 明日方舟（Arknights）
- **基建机制与技能数值唯一真源**：上游 `ArkInfraCalc`（对接锁定知识库 `Closure-RIIC/RIIC-knowledge@99048696e8a8abc249c8fc3d858962383ddb5c77` 与 `ArknightsGameResource`）。
- **Web 侧显示与多语言同步脚本**：
  - `scripts/sync-arkntools-assets.mjs`（配 `--check`）
  - `scripts/sync-arknights-i18n-data.mjs`
  - `scripts/generate-mastery-data.mjs`、`scripts/generate-recruitment-data.mjs`、`scripts/generate-training-planner-data.mjs`
- **Web 侧禁止新添规则的遗留冻结文件**：
  - `apps/arknights/src/manual-schedule-evaluator.ts`
  - `apps/arknights/src/manual-schedule-native-evaluator.ts`
  - `apps/arknights/src/lib/infra-eval/client.ts`
  - `apps/arknights/src/mood-simulation/engine.ts`
  - `apps/arknights/src/mood-simulation/catalog-additions.ts`

## 2. 终末地（Endfield）
- **显示数据来源声明**：`packages/endfield-data/sources.json`（锁定上游 `EndfieldData` / `AKEData` / `EndfieldAssets` 提交）。
- **求解器干员锁定说明**：`packages/endfield-solver/README.md`（锁定 `Arr_Solver`）。
- **同步与验证脚本**：
  - `scripts/sync-endfield-display-data.mjs`（含 `--check`）
  - `scripts/sync-endfield-solver-operators.mjs`（含 `--check`）
  - 校验命令：`npm run test:endfield && npm run check:endfield`
