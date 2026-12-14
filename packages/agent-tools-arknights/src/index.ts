export { expandTerms } from "./knowledge.ts";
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
  ["calculators", /专精|專精|招募|公招|训练|訓練|养成|養成|培养|培養|精[一二12]|mastery|recruit|training|training order/i],
  ["account-health", /库存|庫存|仓库|倉庫|体检|體檢|账号|帳號|干员池|幹員池|日产|日產|报表|報表|inventory|account|production|reports?/i],
  ["schedule-workflow", /排班|换班|換班|搓玉|布局|佈局|schedule|layout|rotation|shift/i],
  ["knowledge-rag", /机制|機制|技能|攻略|知识|知識|原文|skill|mechanic/i],
];

// The last user turn determines the route. A previous complex task cannot
// silently raise the cost of a later lookup in the same conversation.
export function requestedGroups(messages: UIMessage[]) {
  const last = [...messages].reverse().find(m => m.role === "user");
  const query = last?.parts.filter(p => p.type === "text").map(p => p.text).join(" ") ?? "";
  const selected = hints.filter(([, hint]) => hint.test(query)).map(([group]) => group);
  const planning = /综合规划|綜合規劃|多步规划|多步規劃|全面规划|全面規劃|综合分析|綜合分析|comprehensive plan|multi[- ]step/i.test(query) ||
    (selected.length >= 2 && /规划|規劃|对比|對比|比較|比较|搭配|然后|然後|并且|同時|同时|最优|最優|优先级|優先級|顺序|順序|评估|評估|结合|結合|方案|compare|plan|prioriti[sz]e|evaluate|then/i.test(query));
  return { selected, planning };
}

/** One closure per request. A model can expand the shortlist even when the initial hint misses. */
export function scopeTools(tools: ToolSet, messages: UIMessage[], rules: Partial<Record<Group, string>> = groupRules,
  guidance?: () => Promise<string>, previousGroups: readonly string[] = []) {
  const { selected, planning } = requestedGroups(messages);
  const active = new Set<Group>(["core-lookup", ...selected]);
  for (const key of Object.keys(groups) as Group[]) if (previousGroups.includes(key)) active.add(key);
  const loader = tools.load_agent_skill;
  const execute = loader?.execute;
  if (execute) {
    loader.description = "加载任务指引，或传入 id=group:calculators（养成/专精/公招）、group:account-health（账号/产出）、group:schedule-workflow（排班）、group:knowledge-rag（知识库）启用对应工具。";
    loader.execute = async (input, options) => {
        const group = (Object.keys(groups) as Group[]).find(k => input.id === "group:" + k);
        if (!group) return execute(input, options);
        const extra = group === "knowledge-rag" ? await guidance?.() : undefined;
        active.add(group);
        return { enabled: groups[group].filter(name => Object.hasOwn(tools, name)), instructions: [rules[group], extra].filter(Boolean).join("\n") };
    };
  }
  const names = () => [...active].flatMap(group => [...groups[group]]).filter(name => Object.hasOwn(tools, name));
  // AI SDK's activeTools limits the schemas sent to the provider. Enforce
  // the exact same list again at execution, including malformed parallel calls.
  let exposed = new Set<string>(names());
  let interruptRequested = false;
  function protect(name: string) {
    const tool = tools[name];
    const execute = tool?.execute;
    if (!execute) return;
    tool.execute = async (input, options) => {
      if (!exposed.has(name)) return { error: "此工具尚未启用。请先加载所属工具组。" };
      if (name === "solve_schedule" || name === "request_plan_choice") {
        if (interruptRequested) return { error: "已有待确认的操作。" };
        interruptRequested = true;
      }
      const output = await execute(input, options);
      if (name === "solve_schedule" && (!output || typeof output !== "object" || !("confirmationRequired" in output))) {
        interruptRequested = false;
      }
      return output;
    };
  }
  for (const name of Object.keys(tools)) protect(name);
  return {
    planning,
    activeGroups: () => [...active],
    addChoice(tool: ToolSet[string]) {
      tools.request_plan_choice = tool;
      protect("request_plan_choice");
    },
    guidance: () => active.has("knowledge-rag") ? guidance?.() : undefined,
    rules: [...active].map(group => rules[group]).filter(Boolean).join("\n"),
    prepareStep: () => {
      const activeTools: string[] = names();
      if (tools.request_plan_choice) activeTools.push("request_plan_choice");
      exposed = new Set(activeTools);
      return { activeTools };
    },
  };
}
