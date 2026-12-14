export { definitions } from "./definitions.ts";
import { groupRules } from "./rules.ts";
export { DEFAULT_AGENT_SYSTEM_PROMPT, baseRules } from "./rules.ts";
import type { ToolSet, UIMessage } from "ai";

export const groups = {
  "core-lookup": ["resolve_operator", "query_skills", "load_agent_skill"],
  "knowledge-rag": ["kb_route", "kb_read"],
  calculators: ["calculate_training", "calculate_mastery", "calculate_recruitment"],
  "account-health": ["diagnose_account", "analyze_stock_and_training", "analyze_daily_production", "diagnose_account_health"],
  "schedule-workflow": ["preview_solve_defaults", "read_schedule", "solve_schedule"],
} as const;

export type Group = keyof typeof groups;
const hints: [Group, RegExp][] = [
  ["calculators", /专精|專精|招募|公招|训练|訓練|养成|養成|精[一二12]|mastery|recruit|training/i],
  ["account-health", /库存|庫存|仓库|倉庫|体检|體檢|账号|帳號|干员池|幹員池|日产|日產|inventory|account|production/i],
  ["schedule-workflow", /排班|换班|換班|搓玉|方案|布局|佈局|schedule|rotation|shift/i],
  ["knowledge-rag", /机制|機制|技能|攻略|知识|知識|原文|skill|mechanic/i],
];

/** One closure per request. A model can expand the shortlist even when the initial hint misses. */
export function scopeTools(tools: ToolSet, messages: UIMessage[], rules: Partial<Record<Group, string>> = groupRules) {
  const active = new Set<Group>(["core-lookup"]);
  const last = [...messages].reverse().find(m => m.role === "user");
  const query = last?.parts.filter(p => p.type === "text").map(p => p.text).join(" ") ?? "";
  for (const [name, hint] of hints) if (hint.test(query)) active.add(name);
  const loader = tools.load_agent_skill;
  const execute = loader?.execute;
  if (execute) {
    loader.description = "加载任务指引，或传入 id=group:calculators（养成/专精/公招）、group:account-health（账号/产出）、group:schedule-workflow（排班）、group:knowledge-rag（知识库）启用对应工具。";
    loader.execute = async (input, options) => {
        const group = (Object.keys(groups) as Group[]).find(k => input.id === "group:" + k);
        if (!group) return execute(input, options);
        active.add(group);
        return { enabled: groups[group].filter(name => Object.hasOwn(tools, name)), instructions: rules[group] ?? "" };
    };
  }
  const names = () => [...active].flatMap(group => [...groups[group]]).filter(name => Object.hasOwn(tools, name));
  return {
    rules: [...active].map(group => rules[group]).filter(Boolean).join("\n"),
    prepareStep: () => ({ activeTools: names() }),
  };
}
