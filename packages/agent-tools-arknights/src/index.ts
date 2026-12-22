export { expandTerms, operatorSearchTerms } from "./knowledge.ts";
export { definitions } from "./definitions.ts";
import { groupRules } from "./rules.ts";
export { DEFAULT_AGENT_SYSTEM_PROMPT, AGENT_ANSWER_RULES, baseRules } from "./rules.ts";
import type { ToolSet, UIMessage } from "ai";

export const groups = {
  "core-lookup": ["resolve_operator", "query_skills", "load_agent_skill"],
  "knowledge-rag": ["kb_route", "kb_read"],
  calculators: ["calculate_training", "calculate_mastery", "calculate_recruitment"],
  "account-health": [
    "diagnose_account", "analyze_stock_and_training", "analyze_daily_production", "diagnose_account_health",
    "get_gacha_summary", "query_gacha_records",
  ],
  "schedule-workflow": ["preview_solve_defaults", "read_schedule", "solve_schedule"],
} as const;

export type Group = keyof typeof groups;
const hints: [Group, RegExp][] = [
  ["calculators", /[专專][精一二三123]|招募|公招|训练|訓練|养成|養成|培养|培養|精[一二12]|mastery|recruit|training/i],
  ["account-health", /库存|庫存|仓库|倉庫|体检|體檢|账号|帳號|干员池|幹員池|日产|日產|报表|報表|森空[岛島]|inventory|account|production|reports?/i],
  ["schedule-workflow", /排(?:一?[个個]|一下|一套)?\s*(?:班|\d{3}(?!\d))|换班|換班|搓玉|合成玉|纯产钱|純產錢|搞钱|搞錢|布局|佈局|schedule|layout|rotation|shift/i],
  ["knowledge-rag", /机制|機制|技能|攻略|知识|知識|原文|skill|mechanic/i],
];

const gachaHint = /抽[卡到中过過了数數]|[寻尋][访訪]|卡池|[垫墊][了抽]|[几幾]抽|多少抽|保底|歪[了过過卡率]|[欧歐]非|[欧歐]不[欧歐]|十[连連]|出[货貨]|出.{0,6}六星|\b(?:gacha|headhunting|pulls?|pity|banners?|off[- ]banner)\b/i;

function matchingGroups(query: string) {
  const gacha = gachaHint.test(query);
  // An orundum cost in a pull history question does not request a farming schedule.
  const text = gacha ? query.replaceAll("合成玉", "") : query;
  return hints.filter(([group, hint]) => (group === "account-health" && gacha) || hint.test(text))
    .map(([group]) => group);
}

// A yield question can mention a layout or a schedule without asking for
// another solve. Explicit requests to create or revise one take precedence.
function productionIntent(query: string) {
  const yieldTerms = /龙门币|龍門幣|产钱|產錢|日赚|日賺|日产|日產|收益|产量|產量|\bLMD\b|\bdaily (?:income|production|yield)\b/i;
  if (!yieldTerms.test(query)) return;
  const request = /(?:帮我|幫我|给我|給我|请|請)\s*(?:安排|排班|排一|排个|排個|重排)|(?:生成|重排|重新|优化|優化|做).{0,18}(?:排班|方案|换班|換班)|改成|换成|換成|排一套|排一个|排一個/;
  if (request.test(query) || /\b(?:make|create|generate|build|adjust|change)\b.{0,32}\b(?:schedule|shifts?|layout)\b/i.test(query)) return "schedule";
  if (/可行|可能|能否|能不能|能赚|能賺|多少|如何|够不够|夠不夠|能达到|能達到|行不行|[吗嗎?？]|\b(?:can|could|possible|feasible|how much)\b/i.test(query)) return "question";
}

function questionText(message?: UIMessage) {
  return message?.role === "user" ? message.parts.filter(p => p.type === "text").map(p => p.text).join(" ").trim() : "";
}

// Reply intent only affects a previous schedule. It never authorizes a charge.
export function scheduleReply(messages: UIMessage[]) {
  const text = questionText(messages.at(-1)).replace(/[。！!.，,\s]+$/u, "");
  if (productionIntent(text) === "question") return;
  if (/^(?:好[啊的吧]?|行|可以|没问题|沒問題|确[认定]|確[認定]|就[这這][样樣](?:排|算)?|开始|開始|算吧|排吧|go ahead|yes|confirm)$/i.test(text)
    || /^(?:就|直接)?(?:按|照)(?:[这這][个個](?:方案)?|原方案|默认配置|預設配置)(?:来|來|排|算|执行|執行)?[吧啊]?$/.test(text)) return "accept";
  if (/预览|預覽|先看看|只看|(?:先?[别別]|先?不要)(?:计?算|計算|排班?)|\bpreview\b/i.test(text)) return "preview";
  if (/改成|改[为為]|[换換]成|调整|調整|其[余餘]不[变變]|其他照[旧舊]|[两兩三][换換]|菲[亚亞]梅塔|\b(?:change|adjust|switch)\b/i.test(text)) return "edit";
}

// A short reply may inherit a tool group, never an action or a planning budget.
export function requestedGroups(messages: UIMessage[], hasScheduleReference = false) {
  const questions = messages.filter(m => m.role === "user");
  const query = questionText(questions.at(-1));
  const selected = matchingGroups(query);
  const currentLayout = /^(?:请问|請問|帮我看看|幫我看看|查看|查一下)?\s*(?:我(?:的)?)?(?:当前|目前|现在|當前|現在)?的?(?:基建)?(?:布局|佈局)(?:是什么|是什麼|是几几几|是多少)?[？?。！!]*$/;
  if ((currentLayout.test(query) && /我|当前|目前|现在|當前|現在|查|看/.test(query))
    || /^(?:请问|請問)?我(?:的(?:账号|帳號|干员池|幹員池|基建))?(?:现在|現在)?适合搓玉[吗么？?]*$/.test(query)) {
    return { selected: ["account-health" as const], planning: false };
  }
  if (!selected.length && /^那.{1,20}呢[?？]?$|^what about\b/i.test(query)) {
    const previous = questionText(questions.at(-2));
    const matches = matchingGroups(previous);
    if (matches.length === 1) selected.push(matches[0]);
  }
  const production = productionIntent(query);
  const readOnly = production === "question";
  if (readOnly && !hasScheduleReference && !selected.includes("account-health")) selected.push("account-health");
  if ((production === "schedule" || (readOnly && hasScheduleReference)) && !selected.includes("schedule-workflow")) {
    selected.push("schedule-workflow");
  }
  // A short follow-up may omit "schedule" altogether. Keep stock queries on
  // the account tools and avoid reviving a previous task for unrelated turns.
  if (hasScheduleReference && !selected.includes("schedule-workflow") &&
    /赤金|净收支|淨收支|日均收益|无人机产出|無人機產出|\bgold bars?\b|\bnet gold\b|\bdrone production\b/i.test(query) &&
    !/库存|庫存|仓库|倉庫|\binventory\b|\bstockpile\b|\bwarehouse\b|\bdepot\b/i.test(query)) {
    selected.push("schedule-workflow");
  }
  const planning = /综合规划|綜合規劃|多步规划|多步規劃|全面规划|全面規劃|综合分析|綜合分析|comprehensive plan|multi[- ]step/i.test(query) ||
    (selected.length >= 2 && /规划|規劃|对比|對比|比較|比较|搭配|然后|然後|并且|同時|同时|最优|最優|优先级|優先級|顺序|順序|评估|評估|结合|結合|方案|compare|plan|prioriti[sz]e|evaluate|then/i.test(query));
  return { selected, planning, ...(readOnly && { productionQuestion: true }) };
}

export { lookupTools, knowledgeTools, calculatorTools, healthTools, gachaTools, scheduleTools,
  type ToolGuard, type AccountDiagnosis } from "./adapters.ts";

export type ToolFactories = Record<Group, () => ToolSet | Promise<ToolSet>>;
type Execute = NonNullable<ToolSet[string]["execute"]>;
interface ScopeOptions {
  guidance?: () => Promise<string>;
  previousGroups?: readonly string[];
  hasScheduleReference?: boolean;
  previousSchedulePreview?: boolean;
  refreshSchedulePreview?: boolean;
  hasPendingSchedule?: boolean;
  wrap?: (execute: Execute) => Execute;
}

const groupNames = Object.keys(groups) as Group[];

/** Load the current turn's groups once. A model may request more for the next step. */
export async function scopeTools(factories: ToolFactories, messages: UIMessage[], options: ScopeOptions = {}) {
  const { selected, planning, productionQuestion } = requestedGroups(messages, options.hasScheduleReference);
  const reply = scheduleReply(messages);
  const followUp = options.previousSchedulePreview || options.hasPendingSchedule || options.refreshSchedulePreview;
  const proceed = options.previousSchedulePreview && !options.refreshSchedulePreview && reply === "accept";
  const alreadyPending = options.hasPendingSchedule && reply === "accept";
  const previewOnly = options.refreshSchedulePreview || reply === "preview";
  if (followUp && reply && !selected.includes("schedule-workflow")) {
    selected.push("schedule-workflow");
  }
  const tools: ToolSet = {};
  const approvals = new Map<string, Execute>();
  const active = new Set<Group>();
  const loading = new Map<Group, Promise<void>>();
  let exposed = new Set<string>();
  let interruptRequested = false;
  let previewRequested = false;
  let closed = false;

  function rulesFor(group: Group) {
    if (group !== "schedule-workflow") return groupRules[group];
    if (productionQuestion) return "本轮只评估收益。用 read_schedule 读取已有结果，不生成新方案。";
    if (alreadyPending) return "上轮已有待确认排班，请博士点击该方案的确认按钮。不要新建任务或声称已经求解。";
    if (previewOnly) return groupRules[group] + "\n本轮只预览排班。用 preview_solve_defaults 核对配置并汇报，等博士确认。";
    if (proceed) return "上一轮已预览排班。博士明确同意采用时，沿用刚才的配置调用 solve_schedule，不重复预览。点击确认后才执行。仅咨询或已取消时不提交。";
    return groupRules[group];
  }

  function register(name: string, tool: ToolSet[string]) {
    if ((productionQuestion || alreadyPending) && (name === "solve_schedule" || name === "preview_solve_defaults")) return;
    if (previewOnly && name === "solve_schedule") return;
    if (proceed && name === "preview_solve_defaults") return;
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
      return { enabled: enabled(group), instructions: [rulesFor(group), extra].filter(Boolean).join("\n") };
    };
    // Install host moderation for both initial and later groups. Check the
    // exact same step snapshot the SDK sent, including parallel tool calls.
    const run = options.wrap?.(execute) ?? execute;
    const interrupt = name === "solve_schedule" || name === "request_plan_choice";
    const guarded: Execute = async (input, call) => {
      if (!exposed.has(name)) return { error: "此工具尚未启用。请先加载所属工具组。" };
      if (name === "preview_solve_defaults") previewRequested = true;
      if (name === "solve_schedule" && previewRequested) return { deferred: true, error: "请先把预览配置报给博士，等待确认。" };
      if (interrupt && interruptRequested) return { error: "已有待确认的操作。" };
      if (interrupt) interruptRequested = true;
      const output = await run(input, call);
      if (interrupt && (!output || typeof output !== "object"
        || !("confirmationRequired" in output || "choose" in output))) interruptRequested = false;
      return output;
    };
    // The SDK sees the schema but no executor for paid actions. Only the
    // server's approval handler may turn a validated call into a pending card.
    if (interrupt) {
      approvals.set(name, guarded);
      tools[name] = { ...tool, execute: undefined };
    } else tools[name] = { ...tool, execute: guarded };
  }

  const enabled = (group: Group) => groups[group].filter(name =>
    Object.hasOwn(tools, name) && !(previewRequested && name === "solve_schedule"));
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
    tools, approvals, planning, activeGroups, prepareStep,
    addChoice: (tool: ToolSet[string]) => register("request_plan_choice", tool),
    guidance: () => active.has("knowledge-rag") ? options.guidance?.() : undefined,
    rules: [...initial.map(rulesFor), productionQuestion &&
      "本轮只回答最新的产量问题。先说能否达到，说明假设和依据，无个人数据时按通用条件分析，不声称已实测，不发起排班或解释工具限制。"].filter(Boolean).join("\n"),
  };
}
