export { expandTerms, operatorSearchTerms } from "./knowledge.ts";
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
export function requestedGroups(messages: UIMessage[], hasScheduleReference = false) {
  const last = [...messages].reverse().find(m => m.role === "user");
  const query = last?.parts.filter(p => p.type === "text").map(p => p.text).join(" ") ?? "";
  const selected = hints.filter(([, hint]) => hint.test(query)).map(([group]) => group);
  // A short follow-up may omit "schedule" altogether. Keep stock queries on
  // the account tools and avoid reviving a previous task for unrelated turns.
  if (hasScheduleReference && !selected.includes("schedule-workflow") &&
    /赤金|净收支|淨收支|日均收益|无人机产出|無人機產出|\bgold bars?\b|\bnet gold\b|\bdrone production\b/i.test(query) &&
    !/库存|庫存|仓库|倉庫|\binventory\b|\bstockpile\b|\bwarehouse\b|\bdepot\b/i.test(query)) {
    selected.push("schedule-workflow");
  }
  const planning = /综合规划|綜合規劃|多步规划|多步規劃|全面规划|全面規劃|综合分析|綜合分析|comprehensive plan|multi[- ]step/i.test(query) ||
    (selected.length >= 2 && /规划|規劃|对比|對比|比較|比较|搭配|然后|然後|并且|同時|同时|最优|最優|优先级|優先級|顺序|順序|评估|評估|结合|結合|方案|compare|plan|prioriti[sz]e|evaluate|then/i.test(query));
  return { selected, planning };
}

export { lookupTools, knowledgeTools, calculatorTools, healthTools, scheduleTools,
  type ToolGuard, type AccountDiagnosis } from "./adapters.ts";

export type ToolFactories = Record<Group, () => ToolSet | Promise<ToolSet>>;
type Execute = NonNullable<ToolSet[string]["execute"]>;
interface ScopeOptions {
  guidance?: () => Promise<string>;
  previousGroups?: readonly string[];
  hasScheduleReference?: boolean;
  wrap?: (execute: Execute) => Execute;
}

const groupNames = Object.keys(groups) as Group[];

/** Load the current turn's groups once. A model may request more for the next step. */
export async function scopeTools(factories: ToolFactories, messages: UIMessage[], options: ScopeOptions = {}) {
  const { selected, planning } = requestedGroups(messages, options.hasScheduleReference);
  const tools: ToolSet = {};
  const active = new Set<Group>();
  const loading = new Map<Group, Promise<void>>();
  let exposed = new Set<string>();
  let interruptRequested = false;
  let closed = false;

  function register(name: string, tool: ToolSet[string]) {
    const original = tool.execute;
    if (!original) {
      tools[name] = { ...tool };
      return;
    }
    const execute: Execute = name !== "load_agent_skill" ? original : async (input, call) => {
      const group = groupNames.find(key => input.id === "group:" + key);
      if (!group) return original(input, call);
      const extra = group === "knowledge-rag" ? await options.guidance?.() : undefined;
      await activate(group);
      return { enabled: enabled(group), instructions: [groupRules[group], extra].filter(Boolean).join("\n") };
    };
    // Install host moderation for both initial and later groups. Check the
    // exact same step snapshot the SDK sent, including parallel tool calls.
    const run = options.wrap?.(execute) ?? execute;
    tools[name] = { ...tool, execute: async (input, call) => {
      if (!exposed.has(name)) return { error: "此工具尚未启用。请先加载所属工具组。" };
      const interrupt = name === "solve_schedule" || name === "request_plan_choice";
      if (interrupt && interruptRequested) return { error: "已有待确认的操作。" };
      if (interrupt) interruptRequested = true;
      const output = await run(input, call);
      if (interrupt && (!output || typeof output !== "object"
        || !("confirmationRequired" in output || "choose" in output))) interruptRequested = false;
      return output;
    } };
  }

  const enabled = (group: Group) => groups[group].filter(name => Object.hasOwn(tools, name));
  function activate(group: Group) {
    let pending = loading.get(group);
    if (!pending) {
      pending = Promise.resolve().then(() => factories[group]()).then(loaded => {
        for (const name of groups[group]) if (loaded[name]) register(name, loaded[name]);
        active.add(group);
      });
      loading.set(group, pending);
    }
    return pending;
  }

  const initial = groupNames.filter(g =>
    g === "core-lookup" || selected.includes(g) || options.previousGroups?.includes(g));
  await Promise.all(initial.map(activate));
  const activeGroups = () => groupNames.filter(g => active.has(g));
  function prepareStep({ allowTools = true } = {}) {
    closed ||= !allowTools;
    const activeTools: string[] = closed ? [] : activeGroups().flatMap(enabled);
    if (!closed && tools.request_plan_choice) activeTools.push("request_plan_choice");
    exposed = new Set(activeTools);
    return { activeTools };
  }
  prepareStep();
  return {
    tools, planning, activeGroups, prepareStep,
    addChoice: (tool: ToolSet[string]) => register("request_plan_choice", tool),
    guidance: () => active.has("knowledge-rag") ? options.guidance?.() : undefined,
    rules: initial.map(group => groupRules[group]).filter(Boolean).join("\n"),
  };
}
