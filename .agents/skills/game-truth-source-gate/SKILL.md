---
name: game-truth-source-gate
description: >-
  核验明日方舟与终末地的游戏静态数据、干员技能解锁、预设布局数值及多语言资源真源。
  在接入新干员、修改预设布局 JSON（153/243）、更新游戏译名、运行 sync-* 资源脚本，
  或核对技能数值与解锁条件时触发；纯 UI 样式或计费改动不触发。
---

# 游戏数值与解包真源核验

## 1. 真源查询责任分工（给同事降维）
- 人类同事只需提供「干员名称、布局名称或游戏内技能原文/截图」；**由 Agent 自行查阅仓库锁定的真源并输出核对清单**，禁止反过来要求同事背诵代码路径或提交哈希。
- 各游戏锁定真源清单与禁改文件见 [references/source-anchors.md](references/source-anchors.md)。

## 2. 执行与停手规则（Stop if Unverified）
1. **先查再填**：修改或新增任何干员数值、精英化解锁阶段（注意区分运行时 `tier_0` / `tier_up` 与游戏真实精0/精1/精2 解锁门槛）、建筑等级（如 153 中枢等级）或产出公式前，必须回溯锁定真源原文验证。
2. **缺源立即停手**：在锁定真源中找不到某干员或机制依据时，必须输出 `knowledge-gap: <缺失条目>` 并停止改动等待人工提供材料，**严禁凭模型训练记忆或未核实的百科猜测数值**。
3. **守住薄壳边界**：
   - 明日方舟基建机制/效率/心情规则唯一真源在上游 `ArkInfraCalc`（`data/*.json` + `crates/infra-core`）。
   - **严禁**在 `RIIC-Web` 代码或 `scripts/` 中新增正则技能解析器、魔法常数表，或往冻结遗留文件（唯一清单见 `scripts/check-frozen-legacy.mjs`）补规则。
4. **优先同步脚本**：显示资源、多语言与终末地干员列表更新必须使用仓库既有 `scripts/sync-*.mjs` / `generate-*.mjs` 并通过 `--check` 验证，禁止手改生成产物。

## 3. 常见坑（Gotchas）
- **历史翻车 1**：预设布局 `153.json` 曾把中枢默认等级错填为 `3`（实际为 `5`）；上游也曾把制造站 1–3 级仓容错写为 `10/15/20`（真源为 `24/36/54`）。所有基础常数一律查真源。
- **历史翻车 2**：曾通过脚本用正则解析游戏富文本生成前端心情模板，导致机制漂移被紧急回滚。只要需求涉及新基建机制效果，先改上游 Rust 求解器。

## 4. 验收门禁
- 若改动下游显示/静态资源/i18n：`npm run check:public-repository && npm run check:frozen-legacy && npm run assets:check && npm run check:i18n && npm run check:types`（终末地可单独跑 `npm run check:endfield`）。
- 若涉及上游 Rust 机制与数据：`cargo build --release -p infra-cli`、`infra-cli verify --all` 与 `python3 scripts/audit_building_skill_unlocks.py`。
