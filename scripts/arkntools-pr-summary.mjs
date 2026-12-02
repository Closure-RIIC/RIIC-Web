#!/usr/bin/env node
/* global console */

import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";
import { changeLines, compareById, dataText, namedId, operatorMap, recordMap, renderCatalogImpact, section } from "./arkntools-impact.mjs";

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--before-operators") options.beforeOperators = argv[++index];
    else if (argument === "--before-skills") options.beforeSkills = argv[++index];
    else if (argument === "--before-gacha-up") options.beforeGachaUp = argv[++index];
    else if (argument === "--before-training-planner") options.beforeTrainingPlanner = argv[++index];
    else if (argument === "--before-recruitment") options.beforeRecruitment = argv[++index];
    else throw new Error(`未知参数：${argument}`);
  }
  return options;
}

async function json(filePath, fallback) {
  if (!filePath) return fallback;
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return fallback;
    throw error;
  }
}

function delta(value, previous) {
  const difference = value - previous;
  return difference === 0 ? "±0" : difference > 0 ? `+${difference}` : String(difference);
}

const options = parseArguments(process.argv.slice(2));
const root = process.cwd();
const generatedRoot = path.join(root, "packages/arknights-domain/src/generated/arkntools");
const [beforeOperators, beforeSkills, operators, skills, source, moodCoverage, beforeTrainingPlanner, trainingPlanner,
  beforeGachaUp, gachaUp, beforeRecruitment, recruitment] = await Promise.all([
  json(options.beforeOperators, []),
  json(options.beforeSkills, {}),
  json(path.join(generatedRoot, "operator-catalog.json"), []),
  json(path.join(generatedRoot, "building-skill-catalog.json"), {}),
  json(path.join(generatedRoot, "source.json"), null),
  json(path.join(generatedRoot, "mood-coverage.json")),
  json(options.beforeTrainingPlanner, { operators: {} }),
  json(path.join(root, "apps/arknights/src/generated/training-planner-data.json"), null),
  json(options.beforeGachaUp, {}),
  json(path.join(root, "packages/arknights-domain/src/generated/gacha-up.json"), {}),
  json(options.beforeRecruitment, { operators: [] }),
  json(path.join(root, "apps/arknights/src/generated/recruitment-data.json"), null),
]);

if (moodCoverage !== undefined && !Array.isArray(moodCoverage?.pending)) throw new Error("心情覆盖报告缺少待适配列表。");

// Managed image paths are fixed, not taken from upstream data. Compare before the workflow stages its patch.
const publicRoot = "apps/arknights/public";
const changedImages = new Set(execFileSync("git", ["--no-optional-locks", "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", "HEAD", "--",
  `${publicRoot}/images/operator-portraits`, `${publicRoot}/images/building-skills`, `${publicRoot}/images/products`,
], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }).split("\0").filter(Boolean).map((file) => file.slice(publicRoot.length)));

const previousNames = operatorMap(beforeOperators);
const currentNames = operatorMap(operators);
const operatorName = (id) => namedId((currentNames.get(id) ?? previousNames.get(id))?.name, id);
const pastCosts = recordMap(beforeTrainingPlanner.operators ?? {});
const costs = recordMap(trainingPlanner.operators);
const costChanges = compareById(pastCosts, costs);
const items = compareById(recordMap(beforeTrainingPlanner.items ?? {}), recordMap(trainingPlanner.items ?? {}));
const productChanges = [...changedImages].filter((file) => file.startsWith("/images/products/")).sort();
const previousRecruitment = operatorMap(beforeRecruitment.operators);
const currentRecruitment = operatorMap(recruitment.operators);
const recruitmentChanges = compareById(previousRecruitment, currentRecruitment);
const recruitmentName = (id) => namedId((currentRecruitment.get(id) ?? previousRecruitment.get(id)).name, id);
const pools = compareById(recordMap(beforeGachaUp), recordMap(gachaUp));

function sourceLabel(provenance) {
  return `${dataText(provenance?.repository)}（${dataText(provenance?.commit)}）`;
}

console.log([
  "## arkntools 自动资源同步｜公共数据功能摘要", "",
  `- 数据上游：${sourceLabel(source.source)}；头像上游：${sourceLabel(source.portraitsSource)}`,
  `- 公共目录：${operators.length} 名干员（${delta(operators.length, beforeOperators.length)}），${Object.keys(skills).length} 个基建技能（${delta(Object.keys(skills).length, Object.keys(beforeSkills).length)}）`,
  `- 资源数量：干员头像 ${dataText(source.counts.portraits)}，去重后的基建技能图标 ${dataText(source.counts.buildingSkillIcons)}，产物图标 ${dataText(source.counts.productIcons)}`, "",
  ...renderCatalogImpact({ beforeOperators, operators, beforeSkills, skills, changedImages, moodCoverage }),
  ...section("养成规划｜成本计算数据", [
    ...changeLines("新增成本覆盖", costChanges.added.map(operatorName)),
    ...changeLines("移除成本覆盖", costChanges.removed.map(operatorName)),
    ...changeLines("干员成本记录变更", costChanges.changed.map(operatorName)),
    ...changeLines("素材数据记录变更（含增删）", [...items.added, ...items.removed, ...items.changed].sort().map(dataText)),
  ], `覆盖 ${costs.size} 名干员（${delta(costs.size, pastCosts.size)}）；来源：${sourceLabel(trainingPlanner.source)}。`),
  ...section("公开招募｜组合计算与名称展示", [
    ...changeLines("新增公招干员", recruitmentChanges.added.map(recruitmentName)),
    ...changeLines("移除公招干员", recruitmentChanges.removed.map(recruitmentName)),
    ...changeLines("同 ID 公招记录变更", recruitmentChanges.changed.map((id) => {
      const before = previousRecruitment.get(id), after = currentRecruitment.get(id);
      const fields = [];
      if (before.name !== after.name) fields.push(`名称展示：${dataText(before.name)} → ${dataText(after.name)}`);
      if (before.rarity !== after.rarity) fields.push("计算输入：星级");
      if (!isDeepStrictEqual(before.tags, after.tags)) fields.push("计算输入：招募标签");
      return `${recruitmentName(id)}；${fields.join("；") || "其他记录字段"}`;
    })),
    ...(!isDeepStrictEqual(beforeRecruitment.tags, recruitment.tags) ? ["- 公招标签字典变更。"] : []),
  ], `国服公招池 ${currentRecruitment.size} 名干员（${delta(currentRecruitment.size, previousRecruitment.size)}）；来源：${sourceLabel(recruitment.source)}。`),
  ...section("抽卡记录与统计｜卡池数据", [
    ...changeLines("新增卡池 UP", pools.added.map(dataText)),
    ...changeLines("调整卡池 UP 或开放信息", pools.changed.map(dataText)),
    ...changeLines("移除卡池 UP", pools.removed.map(dataText)),
  ], `共 ${Object.keys(gachaUp).length} 条（${delta(Object.keys(gachaUp).length, Object.keys(beforeGachaUp).length)}）；UP 名单来源：\`weedy.prts.wiki/gacha_table.json\`，开放日期来源：\`Kengxxiao/ArknightsGameData\`（国服）。`),
  ...(productChanges.length ? section("产出与排班海报｜图标展示", changeLines("产物图标文件变更", productChanges.map((file) => dataText(path.posix.basename(file))))) : []),
  "本摘要仅报告受管数据变化。验证与发布状态以各自工作流为准；本 PR 不会向上游仓库写入内容。",
].join("\n"));
