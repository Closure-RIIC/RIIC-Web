import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";

export const operatorMap = (operators) => new Map(operators.map((operator) => [operator.id, operator]));
export const recordMap = (records) => new Map(Object.entries(records));

export function compareById(before, after, equal = isDeepStrictEqual) {
  const added = [], removed = [], changed = [];
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (!before.has(id)) added.push(id);
    else if (!after.has(id)) removed.push(id);
    else if (!equal(before.get(id), after.get(id))) changed.push(id);
  }
  return { added, removed, changed };
}

// Each input is an inert code span, with no delimiters, newlines, or actual @ mentions.
export function dataText(value) {
  const normalized = String(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, " ").trim()
    .replaceAll("`", "｀").replaceAll("@", "＠");
  const characters = Array.from(normalized);
  const visible = characters.length > 96 ? `${characters.slice(0, 95).join("")}…` : normalized;
  return visible ? `\`${visible}\`` : "未提供";
}

export function namedId(name, id) {
  return name && name !== id ? `${dataText(name)}（${dataText(id)}）` : dataText(id);
}

export function changeLines(label, entries) {
  if (!entries.length) return [];
  const shown = [];
  let size = 0;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(entry, "utf8") + 4;
    if (shown.length >= 20 || size + bytes > 2400) break;
    shown.push(`  - ${entry}`);
    size += bytes;
  }
  return [`- **${label}（${entries.length}）**${shown.length === entries.length ? "" : `；另 ${entries.length - shown.length} 项见文件差异`}`, ...shown];
}

export function section(title, lines, note, empty = "本次未检测到相关变化。") {
  return [`### ${title}`, "", ...(note ? [note, ""] : []), ...(lines.length ? lines : [empty]), ""];
}

function imageChanged(path, changedImages) {
  return typeof path === "string" && changedImages.has(path.split("?", 1)[0]);
}

function refsById(operator) {
  const grouped = new Map();
  for (const { id, index, elite, level } of operator?.buildingSkills ?? []) {
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push({ index, elite, level });
  }
  for (const refs of grouped.values()) refs.sort((a, b) => a.index - b.index);
  return grouped;
}

function unlock({ elite, level }) {
  return `精英 ${dataText(elite)} / 等级 ${dataText(level)}`;
}

function slot(ref) {
  return `第 ${dataText(ref.index)} 位，${unlock(ref)}`;
}

function skillOperators(operators) {
  const owners = new Map();
  for (const operator of operators.values()) {
    for (const ref of operator.buildingSkills ?? []) {
      if (!owners.has(ref.id)) owners.set(ref.id, new Set());
      owners.get(ref.id).add(operator.id);
    }
  }
  return owners;
}

function skillBindingChanges(oldOperators, newOperators, operatorName, skillName) {
  const bindings = [], masteryBindings = [], controlBindings = [];
  for (const id of [...new Set([...oldOperators.keys(), ...newOperators.keys()])].sort()) {
    const oldRefs = refsById(oldOperators.get(id));
    const newRefs = refsById(newOperators.get(id));
    for (const skillId of [...new Set([...oldRefs.keys(), ...newRefs.keys()])].sort()) {
      const previous = oldRefs.get(skillId) ?? [];
      const current = newRefs.get(skillId) ?? [];
      for (let offset = 0; offset < Math.max(previous.length, current.length); offset += 1) {
        const before = previous[offset], after = current[offset];
        const fields = [];
        if (!before) fields.push(`新增绑定（${slot(after)}）`);
        else if (!after) fields.push(`移除绑定（原${slot(before)}）`);
        else {
          if (before.index !== after.index) fields.push(`顺序 ${dataText(before.index)} → ${dataText(after.index)}`);
          if (before.elite !== after.elite || before.level !== after.level) fields.push(`解锁 ${unlock(before)} → ${unlock(after)}`);
        }
        if (!fields.length) continue;
        const line = `${operatorName(id)} / ${skillName(skillId, Boolean(after))}：${fields.join("；")}`;
        bindings.push(line);
        if (skillId.startsWith("train_")) masteryBindings.push(line);
        // The Agent's mastery environment checks these specific control-center skill IDs.
        if (/^control_train_spd_01[012]$/.test(skillId)
          && (!before || !after || before.elite !== after.elite || before.level !== after.level)) controlBindings.push(line);
      }
    }
  }
  return { bindings, masteryBindings, controlBindings };
}

export function renderCatalogImpact({ beforeOperators, operators, beforeSkills, skills, changedImages, moodCoverage }) {
  const oldOperators = operatorMap(beforeOperators);
  const newOperators = operatorMap(operators);
  const oldSkills = recordMap(beforeSkills);
  const newSkills = recordMap(skills);
  const operatorName = (id) => namedId((newOperators.get(id) ?? oldOperators.get(id))?.name, id);
  const skillName = (id, current) => namedId(((current ? newSkills : oldSkills).get(id) ?? newSkills.get(id) ?? oldSkills.get(id))?.name, id);

  const operatorChanges = compareById(oldOperators, newOperators);
  const renames = [], portraits = [];
  for (const id of operatorChanges.changed) {
    const before = oldOperators.get(id), after = newOperators.get(id);
    if (before.name !== after.name) renames.push(`${dataText(id)}：${dataText(before.name)} → ${dataText(after.name)}`);
  }
  for (const id of [...newOperators.keys()].sort()) {
    const before = oldOperators.get(id), after = newOperators.get(id);
    if (before && (before.portrait !== after.portrait || imageChanged(after.portrait, changedImages))) portraits.push(operatorName(id));
  }

  const { bindings, masteryBindings, controlBindings } = skillBindingChanges(oldOperators, newOperators, operatorName, skillName);
  const oldOwners = skillOperators(oldOperators);
  const newOwners = skillOperators(newOperators);
  function skillEntry(id, current) {
    const ids = [...new Set([...(oldOwners.get(id) ?? []), ...(newOwners.get(id) ?? [])])].sort();
    const owners = ids.slice(0, 4).map(operatorName).join("、");
    const extra = ids.length > 4 ? ` 等 ${ids.length} 人` : "";
    return `${skillName(id, current)}；关联干员（同步前后）：${owners ? owners + extra : "无"}`;
  }

  const skillChanges = compareById(oldSkills, newSkills);
  const changedDefinitions = [], masteryDefinitions = [];
  for (const id of [...newSkills.keys()].sort()) {
    const before = oldSkills.get(id), after = newSkills.get(id);
    if (!before) continue;
    const details = [];
    const textChanged = before.descriptionRich !== after.descriptionRich;
    if (before.name !== after.name) details.push(`改名 ${dataText(before.name)} → ${dataText(after.name)}`);
    if (textChanged) details.push("技能原文变更");
    if (before.icon !== after.icon) details.push("图标路径变更");
    else if (imageChanged(after.icon, changedImages)) details.push("同路径图标文件变更");
    if (!isDeepStrictEqual([...(before.tags ?? [])].sort(), [...(after.tags ?? [])].sort())) details.push("查询标签变更");
    if (details.length) changedDefinitions.push(`${skillEntry(id, true)}；${details.join("；")}`);
    if (textChanged && id.startsWith("train_")) masteryDefinitions.push(`${skillEntry(id, true)}；原文变更，需核对数值规则`);
  }
  for (const id of skillChanges.added.filter((id) => id.startsWith("train_"))) {
    masteryDefinitions.push(`${skillEntry(id, true)}；新增定义，需核对数值规则`);
  }
  for (const id of skillChanges.removed.filter((id) => id.startsWith("train_"))) {
    masteryDefinitions.push(`${skillEntry(id, false)}；删除定义，需核对数值规则`);
  }

  const pending = moodCoverage?.pending;
  const pendingEntries = (pending ?? []).map((entry) => `${namedId(entry.name, entry.operatorId)} / ${namedId(entry.skillName, entry.skillId)}（${unlock(entry)}）：${dataText(entry.reason)}`).sort();
  const compiledEntries = (moodCoverage?.generated ?? []).filter(r => r.kind !== "pending").map(r =>
    `${namedId(r.name,r.operatorId)} / ${namedId(r.skillName,r.skillId)}（槽 ${dataText(r.slot)}，${unlock(r)}）：${dataText(r.kind)}${r.kind === "neutral" ? "" : ` ${dataText(r.value)}`}`).sort();

  return [
    ...section("干员池与头像｜目录和展示", [
      ...changeLines("新增干员", operatorChanges.added.map(operatorName)),
      ...changeLines("移除干员", operatorChanges.removed.map(operatorName)),
      ...changeLines("同 ID 干员改名", renames),
      ...changeLines("已有干员头像变更", portraits),
    ], "干员池的选人和名称查找，以及排班、森空岛状态和抽卡记录中的干员展示使用该公共目录。"),
    ...section("基建技能查询与排班｜展示和筛选", [
      ...changeLines("干员技能绑定、顺序与解锁", bindings),
      ...changeLines("新增技能定义", skillChanges.added.map((id) => skillEntry(id, true))),
      ...changeLines("同 ID 技能定义变更", changedDefinitions),
      ...changeLines("删除技能定义", skillChanges.removed.map((id) => skillEntry(id, false))),
    ], "技能查询、Agent 技能查询、排班技能卡片及手动排班的房间人选筛选会消费对应数据；这不代表排班求解或心情模拟已支持这些技能。"),
    ...section("专精计时｜计算输入与规则复核", [
      ...changeLines("训练技能绑定、顺序与解锁输入", masteryBindings),
      ...changeLines("Agent 专精中枢加成的绑定或解锁输入", controlBindings),
      ...changeLines("需核对独立数值规则的训练技能", masteryDefinitions),
    ], "教官技能的可用性按训练技能绑定、顺序和解锁判断；描述与图标不会直接生成数值规则。"),
    ...section("心情模拟｜计算待适配", [...changeLines("已自动解析", compiledEntries), ...changeLines("同步后待适配", pendingEntries)],
      "此处列出同步后覆盖报告中的待适配项（不是本次增量）；公共目录可展示不代表引擎支持。",
      pending === undefined ? "未取得待适配覆盖报告，无法判断覆盖状态。" : "覆盖报告未列出待适配项；不据此判定引擎支持。"),
  ];
}
