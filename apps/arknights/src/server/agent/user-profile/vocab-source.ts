import "@tanstack/react-start/server-only";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agentKnowledgeDir } from "../config.ts";
import { EMPTY_TAG_ALIASES, type ProfileTagAliases } from "./core.ts";

let cache: { dir: string; value: ProfileTagAliases } | null = null;

/**
 * 从知识库取"标签归一"所需的全部材料：
 * - `index/消歧字典.json`：组合/干员/技能的俗称 → 规范名，以及字面归一（裁缝 β → 裁缝·β）
 * - `docs/2-干员技能/名册.md`：438 名干员标准名，用来校验标签是否真实存在
 *
 * 为什么放在这一层而不是 core：core 是纯函数、要在 node 测试里直接跑，不能碰 fs；
 * 知识库又是可选依赖（AGENT_KB_DIR 没配就没有），失败必须能降级。
 * 读不到时返回空表：内置词表（设施/资源/布局/偏好）仍然生效，只是少了俗称归一与名册校验。
 */
export function profileTagAliases(): ProfileTagAliases {
  const dir = agentKnowledgeDir();
  if (!dir) return EMPTY_TAG_ALIASES;
  if (cache?.dir === dir) return cache.value;
  try {
    const value = load(dir);
    cache = { dir, value };
    return value;
  } catch {
    // 不缓存失败：知识库可能稍后才可用，下次调用继续尝试。
    return EMPTY_TAG_ALIASES;
  }
}

function load(dir: string): ProfileTagAliases {
  const dict = JSON.parse(readFileSync(join(dir, "index", "消歧字典.json"), "utf8")) as Record<string, unknown>;
  const combo: Record<string, string> = {};
  const operator: Record<string, string> = {};
  const normalize: Record<string, string> = {};

  collect(dict.combination_aliases, combo);
  collect(dict.operator_aliases, operator);
  collect(dict.normalized_keys, normalize);

  // 技能等价组：键是技能标准名。既当别名（自身→自身，用于认名），也当标准名清单。
  const skillNames = Object.keys((dict.skill_equivalence ?? {}) as Record<string, unknown>);
  const skill: Record<string, string> = {};
  for (const name of skillNames) skill[name] = name;

  const operatorNames = readOperatorRoster(dir);
  // 组合没有名册文件：标准名只能从别名表的值里反推（俗称→规范名，值才是规范名）。
  const comboCanonicals = new Set<string>(Object.values(combo));
  return { combo, operator, skill, normalize, comboCanonicals, operatorNames, skillNames };
}

/** 别名值可能是字符串、`{ canonical }` 或 `{ targets: [...] }`（干员用第三种）。 */
function canonicalOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  const record = value as { canonical?: unknown; targets?: unknown };
  if (typeof record.canonical === "string") return record.canonical;
  if (Array.isArray(record.targets)) {
    const first = record.targets.find((item): item is string => typeof item === "string");
    if (first) return first;
  }
  return null;
}

function collect(source: unknown, into: Record<string, string>): void {
  if (!source || typeof source !== "object") return;
  for (const [alias, value] of Object.entries(source as Record<string, unknown>)) {
    const canonical = canonicalOf(value);
    if (!alias || !canonical || alias === canonical) continue;
    into[alias] = canonical;
  }
}

/** 名册每行形如 `- Mon3tr | ☆6 | 医疗 | 控制中枢`；表头与其他行一律忽略。 */
function readOperatorRoster(dir: string): string[] {
  try {
    const text = readFileSync(join(dir, "docs", "2-干员技能", "名册.md"), "utf8");
    const names: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("- ")) continue;
      const name = line.slice(2).split("|")[0]?.trim();
      if (name && !name.includes(" ") && name.length <= 16) names.push(name);
    }
    return [...new Set(names)];
  } catch {
    return [];
  }
}
