/**
 * 用户画像 + 长期记忆的纯逻辑层（无 IO、无领域数值）。
 *
 * 设计来源：arknights-user-memory skill（references/01-profile-schema.md）。三条不可破坏的规则：
 * 1. 硬约束与偏好结构分离：约束决定方案可行性，偏好只影响排序；约束只认用户明说。
 * 2. 自述（statedHits）与行为（inferredHits）分开计数，互斥标签并存时生成待澄清冲突。
 * 3. 事实退休而非删除（supersededAt）；任何效率/成本/收益数字都不进画像。
 */

export const PROFILE_SCHEMA_VERSION = 3;

export const PROFILE_VOCAB = {
  goals: {
    mainline: "主线推进优先",
    event_clear: "活动全勤",
    contingency: "危机合约冲层",
    base_output: "基建产能优先",
    collection: "满练收藏",
    rogue: "集成战略（肉鸽）",
    idle_farm: "低操作收菜",
    social_borrow: "借干员/社交",
  },
  commitment: {
    login_le2: "每天登录 ≤2 次",
    login_3_4: "每天登录 3–4 次",
    login_ge5: "每天登录 ≥5 次",
    no_shift_change: "不接受频繁换班",
    shift_ok: "接受按班换班",
    tool_ok: "接受 MAA 等第三方工具",
    official_only: "只用官方客户端",
    afk_ok: "接受挂机/自动",
    manual_only: "必须手动",
  },
  base: {
    layout_243: "偏好 243 布局",
    layout_252: "偏好 252 布局",
    layout_153: "偏好 153 布局",
    layout_333: "偏好 333 布局",
    layout_342: "偏好 342 布局",
    prod_lmd: "产物取向：龙门币",
    prod_exp: "产物取向：经验",
    prod_orundum: "产物取向：合成玉",
    prod_mixed: "产物混合",
    eff_max: "追求极限产能",
    eff_balanced: "产能与操作平衡",
    eff_lowop: "低操作优先",
    drone_active: "无人机积极加速",
    drone_hoard: "无人机攒着",
    mood_strict: "严格不掉心情",
    train_room_on: "使用训练室",
  },
  roster: {
    raise_meta: "强度优先",
    raise_xp: "XP（喜好）优先",
    raise_collect: "满练收藏",
    raise_base_tool: "只练基建工具人",
    mastery_core: "优先专三核心干员",
    mastery_base: "只专基建相关",
    module_chase: "追模组",
    module_min: "只开必需模组",
    e2_wide: "广精二铺开",
    e2_deep: "深练少数",
  },
  economy: {
    pay_none: "无氪",
    pay_monthly: "月卡",
    pay_big: "大月卡",
    pay_whale: "稳定氪金",
    orundum_gacha: "合成玉用于抽卡",
    orundum_annihilation: "合成玉用于剿灭",
    orundum_hoard: "合成玉囤积",
    potion_daily: "理智药日常使用",
    potion_save: "理智药只在关键节点用",
    originite_use: "接受碎石",
    originite_keep: "绝不碎石",
  },
  interaction: {
    answer_first: "先给结论再给理由",
    data_detail: "要数据与推导",
    explain_why: "要解释为什么这么配",
    push_daily: "接受每日提醒",
    push_weekly: "只要每周复盘",
    passive_only: "只在被问时回答",
    style_brief: "简洁",
    style_verbose: "详细",
  },
} as const;

export type ProfileGroup = keyof typeof PROFILE_VOCAB;
/** 词表里全部偏好 id 的联合类型：给依赖词表的映射表做编译期完整性检查。 */
export type ProfileTagId = { [G in ProfileGroup]: keyof (typeof PROFILE_VOCAB)[G] }[ProfileGroup];
export const PROFILE_GROUPS = Object.keys(PROFILE_VOCAB) as ProfileGroup[];

const TAG_INDEX = new Map<string, { group: ProfileGroup; text: string }>();
for (const group of PROFILE_GROUPS) {
  for (const [id, text] of Object.entries(PROFILE_VOCAB[group])) TAG_INDEX.set(id, { group, text });
}
export const PROFILE_TAG_IDS = [...TAG_INDEX.keys()];
export function profileTagText(id: string): string | null {
  return TAG_INDEX.get(id)?.text ?? null;
}

/** 互斥对：允许共存，但一侧有自述、另一侧行为证据 ≥3 时必须生成冲突记录。每对都在同一组内。 */
export const PROFILE_EXCLUSIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["eff_max", "eff_lowop"],
  ["shift_ok", "no_shift_change"],
  ["raise_meta", "raise_xp"],
  ["orundum_gacha", "orundum_hoard"],
  ["tool_ok", "official_only"],
  ["login_le2", "login_ge5"],
  ["afk_ok", "manual_only"],
  ["drone_active", "drone_hoard"],
  ["e2_wide", "e2_deep"],
  ["module_chase", "module_min"],
  ["pay_none", "pay_whale"],
  ["originite_use", "originite_keep"],
  ["potion_daily", "potion_save"],
  ["style_brief", "style_verbose"],
];

/**
 * 单值档位组（数值/档位差异）：同组只能有一个成立。用户自述其中一个时，其余直接移除而不是降权——
 * "每天 ≤2 次" 和 "每天 ≥5 次" 不存在折中，旧值留着只会让画像自相矛盾。
 */
export const PROFILE_SINGLE_VALUE_GROUPS: ReadonlyArray<readonly string[]> = [
  ["login_le2", "login_3_4", "login_ge5"],
  ["layout_243", "layout_252", "layout_153", "layout_333", "layout_342"],
  ["pay_none", "pay_monthly", "pay_big", "pay_whale"],
];

/**
 * 约束"只认明说"的服务端兜底：写某条约束时，博士本轮原话里必须出现与它相关的说法。
 * 例："我一般只在晚上上线"不能被写成"每天最多登录 1 次"——次数是模型推断的。
 * 回答助理追问时常常只回一个数字（"两次""2"），所以登录次数也接受纯数字的短回答。
 */
const CONSTRAINT_EVIDENCE: Record<ProfileConstraintKey, RegExp> = {
  dailyLoginMax: /[0-9一二两三四五六七八九十]+\s*(次|回|趟)|^\s*[0-9一二两三四五六七八九十]+\s*[。.!！]?\s*$/,
  sessionMinutes: /分钟|小时|钟头|\d+\s*min/i,
  shiftChangeAllowed: /换班|换人|轮换|排班/,
  thirdPartyToolAllowed: /maa|mower|脚本|工具|第三方|官方|挂机|手动/i,
  device: /手机|电脑|pc|模拟器|平板|ipad|安卓|苹果/i,
  sanityPotionAllowed: /理智药|药/,
  droneAllowed: /无人机/,
  mustKeepMood: /心情/,
};

export function constraintStatedIn(key: ProfileConstraintKey, userText: string): boolean {
  return CONSTRAINT_EVIDENCE[key].test(userText);
}

/** 意思基本相同、分属不同组的偏好：注入时只显示一条，免得模型以为是两件事。 */
export const PROFILE_OVERLAPPING_TAGS: ReadonlyArray<readonly [ProfileTagId, ProfileTagId]> = [
  ["collection", "raise_collect"],
  ["idle_farm", "eff_lowop"],
];

/** 已被硬约束完整表达的偏好：注入时跳过（"每天最多登录 2 次" 已经说清，不必再显示"每天登录 ≤2 次"）。 */
function preferencesCoveredByConstraints(constraints: UserProfile["constraints"]): Set<string> {
  const out = new Set<string>();
  if (constraints.dailyLoginMax !== undefined) for (const id of ["login_le2", "login_3_4", "login_ge5"]) out.add(id);
  if (constraints.shiftChangeAllowed !== undefined) for (const id of ["shift_ok", "no_shift_change"]) out.add(id);
  if (constraints.thirdPartyToolAllowed !== undefined) for (const id of ["tool_ok", "official_only"]) out.add(id);
  if (constraints.mustKeepMood === true) out.add("mood_strict");
  return out;
}

/** 约束写入后，语义相反的偏好必须同步移除（约束是用户明说的硬条件，偏好不能和它打架）。 */
function preferencesContradictingConstraint(key: ProfileConstraintKey, value: ProfileConstraintValue): string[] {
  switch (key) {
    case "dailyLoginMax": {
      const n = value as number;
      if (n <= 2) return ["login_3_4", "login_ge5"];
      if (n <= 4) return ["login_le2", "login_ge5"];
      return ["login_le2", "login_3_4"];
    }
    case "shiftChangeAllowed": return value ? ["no_shift_change"] : ["shift_ok"];
    case "thirdPartyToolAllowed": return value ? ["official_only"] : ["tool_ok"];
    case "sanityPotionAllowed": return value ? [] : ["potion_daily"];
    case "droneAllowed": return value ? [] : ["drone_active"];
    case "mustKeepMood": return value ? [] : ["mood_strict"];
    default: return [];
  }
}

type ConstraintRule =
  | { kind: "int"; min: number; max: number; label: string }
  | { kind: "bool"; label: string; yes: string; no: string }
  | { kind: "enum"; values: readonly string[]; label: string };

export const PROFILE_CONSTRAINT_RULES = {
  dailyLoginMax: { kind: "int", min: 1, max: 10, label: "每天最多登录次数" },
  sessionMinutes: { kind: "int", min: 5, max: 120, label: "单次可用分钟数" },
  shiftChangeAllowed: { kind: "bool", label: "换班", yes: "接受换班", no: "不接受换班" },
  thirdPartyToolAllowed: { kind: "bool", label: "第三方工具", yes: "可以使用 MAA 等第三方工具", no: "不使用任何第三方工具" },
  device: { kind: "enum", values: ["pc", "mobile", "both"], label: "设备" },
  sanityPotionAllowed: { kind: "bool", label: "理智药", yes: "可以使用理智药", no: "不使用理智药" },
  droneAllowed: { kind: "bool", label: "无人机", yes: "可以使用无人机加速", no: "不使用无人机加速" },
  mustKeepMood: { kind: "bool", label: "心情", yes: "必须保证不掉心情", no: "允许掉心情" },
} as const satisfies Record<string, ConstraintRule>;

export type ProfileConstraintKey = keyof typeof PROFILE_CONSTRAINT_RULES;
export const PROFILE_CONSTRAINT_KEYS = Object.keys(PROFILE_CONSTRAINT_RULES) as ProfileConstraintKey[];
export type ProfileConstraintValue = number | boolean | string;

export type ProfileEvidence = "stated" | "behavior";

export interface ProfileTag {
  id: string;
  score: number;
  hits: number;
  statedHits: number;
  inferredHits: number;
  at: string;
}

export interface ProfileFact {
  id: string;
  /** 原文，写入时的事实（≤60 字）。永不改写。 */
  text: string;
  /** 归纳后的短句：随层级推进越来越短，由 consolidateProfileFacts 生成。 */
  gist: string | null;
  /** 已经归纳到第几层（1–4）。到阈值才推进，避免重复压缩。 */
  consolidatedTier: number;
  consolidatedAt: string | null;
  /** 归档：不进 brief，但仍在档案里可查（"永不消失"的存储实现）。 */
  archivedAt: string | null;
  /** 主题域：用于把记忆拆开（base/roster/farm/economy/account/habit）。 */
  topic: ProfileFactTopic | null;
  /** 结构化标签（命名空间:值），用于拆分与检索；由写入方提供并自动补全。 */
  tags: string[];
  hits: number;
  statedHits: number;
  inferredHits: number;
  at: string;
  lastAt: string;
  supersededAt: string | null;
  supersededBy: string | null;
}

export interface ProfileConflict {
  id: string;
  group: ProfileGroup;
  stated: string;
  behavior: string;
  detectedAt: string;
  askedAt: string | null;
  /** stated/behavior：用户选了哪一侧；removed：其中一侧偏好被移除，冲突不再成立。 */
  resolution: ProfileEvidence | "removed" | null;
  resolvedAt?: string;
}

export const PROFILE_FACT_TOPICS = ["base", "roster", "farm", "economy", "account", "habit"] as const;
export type ProfileFactTopic = (typeof PROFILE_FACT_TOPICS)[number];

/**
 * 标签命名空间的**唯一来源**。
 * 曾经这里只有类型联合 + 另一处手写的正则；加 `skill` 时改了类型忘了改正则，
 * 结果 `skill:xxx` 被整条静默丢弃（效果测试才抓出来）。所以清单只留这一份，正则由它生成。
 */
export const PROFILE_TAG_NAMESPACES = [
  "topic", "layout", "facility", "resource", "combo", "operator", "skill", "pref",
] as const;

export type ProfileTagNamespace = (typeof PROFILE_TAG_NAMESPACES)[number];

/**
 * 知识库派生的别名表与标准名清单。加载失败时为空，内置词表仍然生效。
 * - 别名：俗称 → 规范名（巫恋组 → 龙舌兰组）
 * - comboCanonicals / operatorNames / skillNames：标准名清单，用来**校验**标签是否真实存在
 *   （组合没有独立的名册文件，只能从别名表的值里反推，所以在加载时就摊平成 Set）
 */
export interface ProfileTagAliases {
  combo: Record<string, string>;
  operator: Record<string, string>;
  skill: Record<string, string>;
  normalize: Record<string, string>;
  comboCanonicals: ReadonlySet<string>;
  operatorNames: readonly string[];
  skillNames: readonly string[];
}

export const EMPTY_TAG_ALIASES: ProfileTagAliases = {
  combo: {}, operator: {}, skill: {}, normalize: {},
  comboCanonicals: new Set<string>(), operatorNames: [], skillNames: [],
};

export type ProfilePlanKind = "base" | "roster" | "farm" | "economy";
export type ProfilePlanStatus = "active" | "paused" | "done" | "abandoned";

export interface ProfilePlanStep {
  id: string;
  text: string;
  done: boolean;
}

/**
 * 跨会话的"承诺"。与 fact 的区别：fact 是"他是什么样的人"（一句话、禁数字、可退休），
 * plan 是"我们约定了要做什么"（分步、有进度、数值是当时的约定）。
 */
export interface ProfilePlan {
  id: string;
  kind: ProfilePlanKind;
  title: string;
  goal: string;
  /** 当时约定的目标，可含数字；引用时必须说明口径来自当时，可能已过时。 */
  expected: string;
  status: ProfilePlanStatus;
  steps: ProfilePlanStep[];
  createdAt: string;
  updatedAt: string;
  /** 最近一次推进（完成某一步 / 状态变更），用于停滞判定。 */
  lastProgressAt: string;
  /** 已经因停滞问过一次的时间，避免每轮都追问。 */
  stalledAskedAt: string | null;
}

export interface ProfileViolation {
  at: string;
  reason: string;
  detail: string;
}

export interface UserProfile {
  schemaVersion: number;
  constraints: Partial<Record<ProfileConstraintKey, ProfileConstraintValue>>;
  /** 最近一次改动任意约束的时间（保留给旧数据与审计用）。 */
  constraintsUpdatedAt: string | null;
  /** 每条约束各自最后一次被确认的时间：过期提醒按条判断，改一条不会刷新其它条。 */
  constraintsConfirmedAt: Partial<Record<ProfileConstraintKey, string>>;
  tags: ProfileTag[];
  facts: ProfileFact[];
  conflicts: ProfileConflict[];
  plans: ProfilePlan[];
  violations: ProfileViolation[];
  factSeq: number;
  conflictSeq: number;
  planSeq: number;
}

export const PROFILE_LIMITS = {
  groupCap: 6,
  globalCap: 24,
  factCap: 40,
  factMaxLength: 60,
  violationCap: 20,
  decayPerWeek: 0.85,
  evictBelowScore: 1,
  evictAfterDays: 60,
  /** 注入门槛低于淘汰门槛：说过一次的偏好应进 brief，再靠每周衰减自然淡出（约 4 周）。 */
  briefMinScore: 0.5,
  conflictBehaviorHits: 3,
  /** 自述略高于行为：每次命中的加分。 */
  statedHitScore: 1,
  behaviorHitScore: 0.8,
  /** 新自述与旧偏好互斥时，旧的一条大幅降权到原有效分的这个比例。 */
  contradictionDemote: 0.2,
  conflictAskDays: 14,
  briefTags: 10,
  briefTagsPerGroup: 2,
  briefFacts: 6,
  /** 计划：活跃（active/paused）上限与总上限。超了要求先归档，而不是静默丢。 */
  planActiveCap: 3,
  planTotalCap: 8,
  planStepsCap: 5,
  planTitleLength: 24,
  planGoalLength: 60,
  planExpectedLength: 40,
  planStepLength: 30,
  briefPlans: 3,
  /** 计划超过这个天数没推进，就在 brief 里提示问一句。 */
  planStallDays: 14,
  /** 硬约束确认超过这个天数，brief 里提醒复核（不当铁律用）。 */
  constraintStaleDays: 90,
  /** 事实排序的时间衰减：越久没被提及，权重越低。 */
  factRankDecayPerWeek: 0.9,
  /**
   * 记忆分层（按最后一次提及距今的天数）：
   * 0–30 天 第 1 层（原文）→ 30–60 第 2 层 → 60–90 第 3 层 → 90+ 第 4 层（一句关键）。
   * 只降详细度与权重，**不删除**。
   */
  factTierDays: [30, 60, 90] as const,
  /** 各层展示的最大字数：逐级递减，第 4 层只留一句关键。 */
  factTierMaxLength: [60, 30, 20, 12] as const,
  /** 各层在输出中的权重：逐级降低，但永不归零。 */
  factTierWeight: [1, 0.6, 0.35, 0.2] as const,
  /** 超过这个条数后，最弱的有效事实转入归档（仍在档案里，只是不再注入）。 */
  briefFactSections: { recent: 4, earlier: 3 },
  /** 存储兜底：jsonb 不能无界增长。只在这条线上才真正丢弃最早归档的条目并记违规。 */
  factHardCap: 1000,
  /** 每条事实最多挂几个标签、单个标签多长。 */
  factTagCap: 6,
  factTagMaxLength: 16,
} as const;

const DAY_MS = 86_400_000;
const CONFLICT_ANSWER_WINDOW_MS = 2 * 60 * 60 * 1000;

export function emptyUserProfile(): UserProfile {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    constraints: {},
    constraintsUpdatedAt: null,
    constraintsConfirmedAt: {},
    tags: [],
    facts: [],
    conflicts: [],
    plans: [],
    violations: [],
    factSeq: 0,
    conflictSeq: 0,
    planSeq: 0,
  };
}

const PLAN_KINDS: readonly ProfilePlanKind[] = ["base", "roster", "farm", "economy"];
const PLAN_STATUSES: readonly ProfilePlanStatus[] = ["active", "paused", "done", "abandoned"];

function normalizeFact(value: ProfileFact): ProfileFact {
  // 老数据没有分层字段：补默认值即可，不改变任何已有内容。
  return {
    ...value,
    gist: typeof value.gist === "string" && value.gist ? value.gist : null,
    consolidatedTier: Number.isInteger(value.consolidatedTier) ? value.consolidatedTier : 1,
    consolidatedAt: typeof value.consolidatedAt === "string" ? value.consolidatedAt : null,
    archivedAt: typeof value.archivedAt === "string" ? value.archivedAt : null,
    topic: (PROFILE_FACT_TOPICS as readonly string[]).includes(value.topic as string)
      ? (value.topic as ProfileFactTopic)
      : null,
    tags: Array.isArray(value.tags)
      ? value.tags.filter((tag): tag is string => typeof tag === "string" && !!tag).slice(0, PROFILE_LIMITS.factTagCap)
      : [],
  };
}

function normalizePlan(value: unknown): ProfilePlan | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<ProfilePlan>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (!PLAN_KINDS.includes(raw.kind as ProfilePlanKind)) return null;
  if (!PLAN_STATUSES.includes(raw.status as ProfilePlanStatus)) return null;
  if (typeof raw.title !== "string" || !raw.title.trim()) return null;
  const steps: ProfilePlanStep[] = Array.isArray(raw.steps)
    ? raw.steps
      .filter((step): step is ProfilePlanStep => !!step && typeof step.text === "string")
      .slice(0, PROFILE_LIMITS.planStepsCap)
      .map((step, index) => ({ id: typeof step.id === "string" && step.id ? step.id : `s${index + 1}`, text: step.text, done: step.done === true }))
    : [];
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString();
  return {
    id: raw.id,
    kind: raw.kind as ProfilePlanKind,
    title: raw.title.trim(),
    goal: typeof raw.goal === "string" ? raw.goal : "",
    expected: typeof raw.expected === "string" ? raw.expected : "",
    status: raw.status as ProfilePlanStatus,
    steps,
    createdAt,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt,
    lastProgressAt: typeof raw.lastProgressAt === "string" ? raw.lastProgressAt : createdAt,
    stalledAskedAt: typeof raw.stalledAskedAt === "string" ? raw.stalledAskedAt : null,
  };
}

/**
 * 读库后的防御性归一化。
 *
 * 版本策略（重要）：**旧版本要迁移、不能丢**。曾经的实现是"版本不匹配就返回空"，
 * 那意味着每升一次 schema 就把全体用户的记忆静默清空——不可接受。
 * 现在只对「比当前版本更新」（看不懂未来结构）和「完全没有版本号」退回空。
 */
export function normalizeUserProfile(value: unknown): UserProfile {
  if (!value || typeof value !== "object") return emptyUserProfile();
  const raw = value as Partial<UserProfile>;
  const version = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 0;
  if (version > PROFILE_SCHEMA_VERSION) {
    // 未来版本：字段含义未知，宁可不注入，也不要按旧结构瞎猜。
    return emptyUserProfile();
  }
  if (version < 1) return emptyUserProfile();
  // v1 → v2：只补 plans/planSeq（下面默认值已覆盖），已有标签与事实原样保留。

  const base = emptyUserProfile();
  const constraints: UserProfile["constraints"] = {};
  if (raw.constraints && typeof raw.constraints === "object") {
    for (const key of PROFILE_CONSTRAINT_KEYS) {
      const candidate = (raw.constraints as Record<string, unknown>)[key];
      if (isValidConstraintValue(key, candidate)) constraints[key] = candidate;
    }
  }
  // 旧数据只有一个整体时间：每条约束都按它算（偏保守，宁可早提醒复核）。
  const confirmedAt: UserProfile["constraintsConfirmedAt"] = {};
  const legacyAt = typeof raw.constraintsUpdatedAt === "string" ? raw.constraintsUpdatedAt : null;
  const storedAt = raw.constraintsConfirmedAt && typeof raw.constraintsConfirmedAt === "object"
    ? raw.constraintsConfirmedAt as Record<string, unknown>
    : {};
  for (const key of PROFILE_CONSTRAINT_KEYS) {
    if (!(key in constraints)) continue;
    const at = typeof storedAt[key] === "string" ? storedAt[key] as string : legacyAt;
    if (at) confirmedAt[key] = at;
  }
  const contradicted = new Set<string>();
  for (const key of PROFILE_CONSTRAINT_KEYS) {
    const value = constraints[key];
    if (value !== undefined) for (const id of preferencesContradictingConstraint(key, value)) contradicted.add(id);
  }
  const plans = Array.isArray(raw.plans)
    ? raw.plans.map(normalizePlan).filter((plan): plan is ProfilePlan => plan !== null).slice(-PROFILE_LIMITS.planTotalCap)
    : [];
  return {
    ...base,
    constraints,
    constraintsUpdatedAt: typeof raw.constraintsUpdatedAt === "string" ? raw.constraintsUpdatedAt : null,
    constraintsConfirmedAt: confirmedAt,
    // 旧数据自愈：与已确认约束语义相反的偏好不再保留（写入路径已保证，这里兜住历史档案）。
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((tag) => tag && TAG_INDEX.has(tag.id) && Number.isFinite(tag.score) && !contradicted.has(tag.id))
      : [],
    facts: Array.isArray(raw.facts)
      ? raw.facts
        .filter((fact) => fact && typeof fact.text === "string" && typeof fact.id === "string")
        .map(normalizeFact)
      : [],
    conflicts: Array.isArray(raw.conflicts) ? raw.conflicts.filter((item) => item && TAG_INDEX.has(item.stated) && TAG_INDEX.has(item.behavior)) : [],
    plans,
    violations: Array.isArray(raw.violations) ? raw.violations.slice(-PROFILE_LIMITS.violationCap) : [],
    factSeq: Number.isInteger(raw.factSeq) ? raw.factSeq as number : 0,
    conflictSeq: Number.isInteger(raw.conflictSeq) ? raw.conflictSeq as number : 0,
    planSeq: Number.isInteger(raw.planSeq) ? raw.planSeq as number : plans.length,
  };
}

function iso(now: Date): string {
  return now.toISOString();
}

function recordViolation(profile: UserProfile, now: Date, reason: string, detail: string): void {
  profile.violations.push({ at: iso(now), reason, detail: detail.slice(0, 40) });
  if (profile.violations.length > PROFILE_LIMITS.violationCap) {
    profile.violations.splice(0, profile.violations.length - PROFILE_LIMITS.violationCap);
  }
}

// ---------------------------------------------------------------- 约束

export function isValidConstraintValue(key: ProfileConstraintKey, value: unknown): value is ProfileConstraintValue {
  const rule: ConstraintRule = PROFILE_CONSTRAINT_RULES[key];
  if (rule.kind === "bool") return typeof value === "boolean";
  if (rule.kind === "int") return typeof value === "number" && Number.isInteger(value) && value >= rule.min && value <= rule.max;
  return typeof value === "string" && rule.values.includes(value);
}

/** 约束只在用户明说时写入；取值不合法直接拒绝。调用方负责保证"用户明说"这一前提。 */
export function setProfileConstraint(profile: UserProfile, key: string, value: unknown, now: Date): boolean {
  if (!PROFILE_CONSTRAINT_KEYS.includes(key as ProfileConstraintKey)) {
    recordViolation(profile, now, "unknown_constraint", key);
    return false;
  }
  const typed = key as ProfileConstraintKey;
  if (!isValidConstraintValue(typed, value)) {
    recordViolation(profile, now, "invalid_constraint_value", `${key}=${String(value)}`);
    return false;
  }
  profile.constraints[typed] = value;
  profile.constraintsUpdatedAt = iso(now);
  profile.constraintsConfirmedAt[typed] = iso(now);
  for (const id of preferencesContradictingConstraint(typed, value)) removeProfileTag(profile, id, now);
  return true;
}

export function clearProfileConstraint(profile: UserProfile, key: string, now: Date): boolean {
  if (!PROFILE_CONSTRAINT_KEYS.includes(key as ProfileConstraintKey) || !(key in profile.constraints)) return false;
  delete profile.constraints[key as ProfileConstraintKey];
  delete profile.constraintsConfirmedAt[key as ProfileConstraintKey];
  profile.constraintsUpdatedAt = iso(now);
  return true;
}

// ---------------------------------------------------------------- 标签

export function effectiveTagScore(tag: ProfileTag, now: Date): number {
  const weeks = Math.max(0, (now.getTime() - Date.parse(tag.at)) / (7 * DAY_MS));
  return tag.score * PROFILE_LIMITS.decayPerWeek ** weeks;
}

function tagGroup(id: string): ProfileGroup | null {
  return TAG_INDEX.get(id)?.group ?? null;
}

function evictTags(profile: UserProfile, now: Date): void {
  // 先淘汰长期无命中且分数过低的，再按有效分执行组内与全局配额（绝不按插入顺序）。
  profile.tags = profile.tags.filter((tag) => !(
    effectiveTagScore(tag, now) < PROFILE_LIMITS.evictBelowScore
    && now.getTime() - Date.parse(tag.at) > PROFILE_LIMITS.evictAfterDays * DAY_MS
  ));
  const ranked = [...profile.tags].sort((a, b) => effectiveTagScore(b, now) - effectiveTagScore(a, now));
  const perGroup = new Map<ProfileGroup, number>();
  const keep = new Set<string>();
  for (const tag of ranked) {
    const group = tagGroup(tag.id);
    if (!group) continue;
    const used = perGroup.get(group) ?? 0;
    if (used >= PROFILE_LIMITS.groupCap || keep.size >= PROFILE_LIMITS.globalCap) continue;
    perGroup.set(group, used + 1);
    keep.add(tag.id);
  }
  profile.tags = profile.tags.filter((tag) => keep.has(tag.id));
  // 被淘汰的标签可能是某个待澄清冲突的一侧：冲突随之失效，否则会一直挂在"待澄清"里。
  const present = new Set(profile.tags.map((tag) => tag.id));
  for (const conflict of profile.conflicts) {
    if (conflict.resolution || (present.has(conflict.stated) && present.has(conflict.behavior))) continue;
    conflict.resolution = "removed";
    conflict.resolvedAt = iso(now);
  }
}

/** 同一标签重复命中只加计数，不新增条目；词表之外的 id 丢弃并记录。 */
export function hitProfileTag(profile: UserProfile, id: string, evidence: ProfileEvidence, now: Date, weight = 1): ProfileTag | null {
  if (!TAG_INDEX.has(id)) {
    recordViolation(profile, now, "unknown_tag", id);
    return null;
  }
  let tag = profile.tags.find((item) => item.id === id);
  if (!tag) {
    tag = { id, score: 0, hits: 0, statedHits: 0, inferredHits: 0, at: iso(now) };
    profile.tags.push(tag);
  } else {
    tag.score = effectiveTagScore(tag, now); // 先结算衰减，再累加
  }
  // 自述略高于行为：计数照常 +weight，分数按证据类型折算。
  tag.score += weight * (evidence === "behavior" ? PROFILE_LIMITS.behaviorHitScore : PROFILE_LIMITS.statedHitScore);
  tag.hits += weight;
  if (evidence === "behavior") tag.inferredHits += weight;
  else tag.statedHits += weight;
  tag.at = iso(now);
  // 以最新自述为准。行为证据不触发：互斥的"说"与"做"要并存，冲突检测才能发现。
  if (evidence === "stated") applyStatedContradictions(profile, id, now);
  evictTags(profile, now);
  return profile.tags.find((item) => item.id === id) ?? null;
}

/**
 * 偏好 id → 用户口语里指代它的说法。只收不易误伤的词：宁可漏判（留给模型处理），不能错降。
 * 用途只有一个：从用户原话里识别"他否定了哪条已有偏好"，不用于写入新偏好。
 *
 * 类型是 Record<ProfileTagId, …>：词表每加一个偏好，这里**必须**同步给出说法，否则编译不过。
 * 空数组 = 有意不做原话识别（档位类有约束同步处理；其余是口语里没有不易误伤的说法）。
 */
export const PROFILE_TAG_KEYWORDS: Readonly<Record<ProfileTagId, readonly string[]>> = {
  // goals
  mainline: ["推主线", "主线"],
  event_clear: ["活动全勤", "清活动", "搬空商店"],
  contingency: ["危机合约", "冲合约"],
  base_output: ["基建产能", "基建收益"],
  collection: ["满练", "全图鉴"],
  rogue: ["肉鸽", "集成战略"],
  idle_farm: ["收菜", "摆烂"],
  social_borrow: ["借干员"],
  // commitment：登录档位、换班、工具由硬约束同步处理，不靠原话
  login_le2: [], login_3_4: [], login_ge5: [],
  no_shift_change: [], shift_ok: [],
  tool_ok: [], official_only: [],
  afk_ok: ["挂机"],
  manual_only: ["纯手动", "全手动"],
  // base：布局是单值档位组，新布局会替换旧布局
  layout_243: [], layout_252: [], layout_153: [], layout_333: [], layout_342: [],
  prod_lmd: ["产龙门币", "产钱"],
  prod_exp: ["产经验", "产书"],
  prod_orundum: ["搓玉"],
  prod_mixed: [],
  eff_max: ["极限产能", "追极限", "产能拉满"],
  eff_balanced: [],
  eff_lowop: ["低操作"],
  drone_active: ["无人机加速"],
  drone_hoard: ["攒无人机"],
  mood_strict: ["不掉心情"],
  train_room_on: ["训练室"],
  // roster
  raise_meta: ["强度优先", "看强度"],
  raise_xp: ["XP", "xp"],
  raise_collect: ["满练"],
  raise_base_tool: ["基建工具人"],
  mastery_core: [], // "专三"会误伤"不打算给他专三"这类针对单个干员的话
  mastery_base: [],
  module_chase: ["追模组"],
  module_min: [],
  e2_wide: ["广精二", "全员精二"],
  e2_deep: [],
  // economy：氪金是单值档位组
  pay_none: [], pay_monthly: [], pay_big: [], pay_whale: [],
  orundum_gacha: ["抽卡"],
  orundum_annihilation: ["打剿灭"],
  orundum_hoard: ["攒玉", "囤玉", "存玉", "囤合成玉", "攒合成玉"],
  potion_daily: ["吃理智药", "用理智药"],
  potion_save: [],
  originite_use: ["碎石", "吃石头"],
  originite_keep: [],
  // interaction
  answer_first: [],
  data_detail: [],
  explain_why: [],
  push_daily: ["每天提醒", "每日提醒"],
  push_weekly: ["每周复盘"],
  passive_only: [],
  style_brief: [],
  style_verbose: [],
};

const QUESTION_HINTS = ["吗", "？", "?", "如果", "要是", "假如", "是不是", "能不能", "要不要", "会怎样", "怎么样", "还是说", "值不值", "该不该"];
const POST_NEGATION = /^[^，,。；;！!]{0,6}?(不再|不[^，,。；;！!]{0,3}了|放弃|弃了|戒了|停了|没在)/;

/** 句子里 keyword 是否被否定（"不推主线了" / "主线我已经不推了"）。双重否定与疑问、假设句不算。 */
function keywordNegatedIn(sentence: string, keyword: string): boolean {
  const index = sentence.indexOf(keyword);
  if (index < 0) return false;
  let before = sentence.slice(Math.max(0, index - 8), index);
  const cut = Math.max(before.lastIndexOf("，"), before.lastIndexOf(","), before.lastIndexOf("、"));
  before = before.slice(cut + 1);
  for (const word of NEGATION_SAFE_WORDS) before = before.replaceAll(word, "");
  const marks = NEGATION_MARKS.reduce((sum, mark) => sum + before.split(mark).length - 1, 0);
  if (marks >= 2) return false; // "不是不想推主线"
  if (marks === 1 && negatedAt(sentence, index)) return true;
  if (marks === 0 && POST_NEGATION.test(sentence.slice(index + keyword.length))) return true;
  // "以前很喜欢打肉鸽，但最近完全没时间打了"：过去时 + 后面的分句里转为否定。
  if (marks === 0 && PAST_MARKERS.some((word) => sentence.slice(0, index).includes(word))) {
    const rest = sentence.slice(index + keyword.length);
    const nextClause = rest.split(/[，,；;]/).slice(1).join("，");
    return /(现在|最近|如今|目前|这阵子)?[^，,；;]{0,8}?(没时间|没空|不再|不怎么|不玩|不打|很少|基本不|停了|弃了|放弃)/.test(nextClause);
  }
  return false;
}

const PAST_MARKERS = ["以前", "之前", "曾经", "原来", "过去"];

/** 用户这句原话否定了哪些偏好 id（不看画像里有没有）。 */
export function negatedPreferencesInText(text: string): string[] {
  const out = new Set<string>();
  for (const sentence of text.split(/(?<=[。！!？?\n；;])/)) {
    if (!sentence.trim() || QUESTION_HINTS.some((hint) => sentence.includes(hint))) continue;
    for (const [id, keywords] of Object.entries(PROFILE_TAG_KEYWORDS) as Array<[string, readonly string[]]>) {
      if (keywords.some((keyword) => keywordNegatedIn(sentence, keyword))) out.add(id);
    }
  }
  return [...out];
}

/**
 * 每轮对话开始前，用博士的原话校正画像：他否定了某条已有偏好，就把它降到注入门槛以下。
 * 不依赖模型调用工具——模型常常只在回复里说"知道了"。用降权而不是移除：这是文本启发式，
 * 判错时条目还在，之后的自述或行为能把它拉回来。返回本次被降权的偏好文本。
 */
export function reconcileProfileWithUserText(profile: UserProfile, text: string, now: Date): string[] {
  const demoted: string[] = [];
  const floor = PROFILE_LIMITS.briefMinScore * 0.8;
  for (const id of negatedPreferencesInText(text)) {
    const tag = profile.tags.find((item) => item.id === id);
    if (!tag || effectiveTagScore(tag, now) <= floor) continue;
    tag.score = Math.min(effectiveTagScore(tag, now) * PROFILE_LIMITS.contradictionDemote, floor);
    tag.at = iso(now);
    demoted.push(TAG_INDEX.get(id)!.text);
  }
  return demoted;
}

/** 移除一个偏好标签，并关闭因此不再成立的待澄清冲突。返回是否真的移除了。 */
export function removeProfileTag(profile: UserProfile, id: string, now: Date): boolean {
  const before = profile.tags.length;
  profile.tags = profile.tags.filter((tag) => tag.id !== id);
  if (profile.tags.length === before) return false;
  for (const conflict of profile.conflicts) {
    if (conflict.resolution || (conflict.stated !== id && conflict.behavior !== id)) continue;
    conflict.resolution = "removed";
    conflict.resolvedAt = iso(now);
  }
  return true;
}

/**
 * 新自述 id 生效后处理旧偏好：
 * - 同一单值档位组的其它值 → 直接移除（数值差异没有折中）
 * - 互斥对的另一侧 → 大幅降权并退出注入（保留条目：之后的行为还能把它翻回来，也能被冲突检测看到）
 */
function applyStatedContradictions(profile: UserProfile, id: string, now: Date): void {
  for (const group of PROFILE_SINGLE_VALUE_GROUPS) {
    if (!group.includes(id)) continue;
    for (const other of group) if (other !== id) removeProfileTag(profile, other, now);
  }
  for (const [a, b] of PROFILE_EXCLUSIVE_PAIRS) {
    const other = a === id ? b : b === id ? a : null;
    if (!other) continue;
    const loser = profile.tags.find((tag) => tag.id === other);
    if (!loser) continue;
    // 降到注入门槛以下：旧说法无论攒过多少证据，都不再和最新说法一起出现在画像里。
    loser.score = Math.min(effectiveTagScore(loser, now) * PROFILE_LIMITS.contradictionDemote, PROFILE_LIMITS.briefMinScore * 0.8);
    loser.at = iso(now);
  }
}

// ---------------------------------------------------------------- 事实

const NEGATION_MARKS = ["不", "没", "别", "勿", "拒绝"];
const NEGATION_SAFE_WORDS = ["特别", "区别", "别的", "差不多", "不仅", "不但", "不光", "不只", "不过", "不如"];
const CLAUSE_BREAKS = "，。；、！？,.;!? 但而却就才也还又";
const NEGATION_WINDOW = 4;
const MIN_MERGE_LENGTH = 4;
const MERGE_RATIO = 0.5;

function negatedAt(text: string, index: number): boolean {
  let window = text.slice(Math.max(0, index - NEGATION_WINDOW), index);
  let cut = -1;
  for (const mark of CLAUSE_BREAKS) cut = Math.max(cut, window.lastIndexOf(mark));
  window = window.slice(cut + 1);
  for (const word of NEGATION_SAFE_WORDS) window = window.replaceAll(word, "");
  return NEGATION_MARKS.some((mark) => window.includes(mark));
}

/** same：同一件事（只加证据）；opposite：只差一个否定（视为改口）；null：无关。 */
export function profileFactRelation(a: string, b: string): "same" | "opposite" | null {
  if (a === b) return "same";
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const index = long.indexOf(short);
  if (index < 0) return null;
  if (short.length >= 3 && negatedAt(long, index)) return "opposite";
  if (short.length >= MIN_MERGE_LENGTH && short.length / long.length >= MERGE_RATIO) return "same";
  return null;
}

export function liveProfileFacts(profile: UserProfile): ProfileFact[] {
  return profile.facts.filter((fact) => !fact.supersededAt);
}

// ---------------------------------------------------------------- 记忆分层（30 / 60 / 90 天）

/** 按最后一次提及距今的天数分层：1→0-30 天，2→30-60，3→60-90，4→90+。 */
export function factTier(fact: ProfileFact, now: Date): 1 | 2 | 3 | 4 {
  const days = Math.max(0, (now.getTime() - Date.parse(fact.lastAt)) / DAY_MS);
  const [first, second, third] = PROFILE_LIMITS.factTierDays;
  if (days <= first) return 1;
  if (days <= second) return 2;
  if (days <= third) return 3;
  return 4;
}

/** 层级权重：逐级降低，但永不归零——长期记忆不该被彻底忘掉，只该被降权。 */
export function factTierWeight(tier: number): number {
  const index = Math.min(Math.max(Math.trunc(tier), 1), 4) - 1;
  return PROFILE_LIMITS.factTierWeight[index]!;
}

/** 一旦被截掉就可能把意思说反的词：转折、否定、时间变化。 */
const MEANING_TURNS = ["但", "可是", "不过", "却", "然而", "现在", "已经", "以前", "曾经", "后来", "不再", "改", "换成", "除了", "只是"];

function carriesTurn(text: string): boolean {
  let probe = text;
  for (const word of NEGATION_SAFE_WORDS) probe = probe.replaceAll(word, "");
  return NEGATION_MARKS.some((mark) => probe.includes(mark)) || MEANING_TURNS.some((word) => probe.includes(word));
}

/**
 * 安全压缩：只在分句边界整句舍弃，而且被舍弃的部分不能含否定或转折
 * （"以前喜欢肉鸽，现在完全不玩了" 截成 "以前喜欢肉鸽" 就把意思说反了）。
 * 压不下去就返回 null，由调用方保留原文——长一点没关系，说反了才是事故。
 */
export function safeShorten(text: string, max: number): string | null {
  const clean = text.trim().replace(/[，。；、,.!！?？\s]+$/, "");
  if (clean.length <= max) return clean;
  const clauses = clean.split(/(?<=[，。；、,;])/);
  let kept = "";
  for (let index = 0; index < clauses.length; index += 1) {
    const next = kept + clauses[index]!;
    if (next.replace(/[，。；、,;]$/, "").length > max) {
      const dropped = clauses.slice(index).join("");
      if (!kept || carriesTurn(dropped)) return null;
      return kept.replace(/[，。；、,;]$/, "");
    }
    kept = next;
  }
  return kept.replace(/[，。；、,;]$/, "");
}

/** 写入方给的概括只有在不丢否定/转折时才采用，否则当作没给。 */
export function acceptableGist(text: string, gist: string | null | undefined): string | null {
  const value = gist?.trim().replace(/\s+/g, " ") ?? "";
  if (!value || value.length > 16 || value.length >= text.length) return null;
  const negations = (s: string) => {
    let probe = s;
    for (const word of NEGATION_SAFE_WORDS) probe = probe.replaceAll(word, "");
    return NEGATION_MARKS.reduce((sum, mark) => sum + probe.split(mark).length - 1, 0);
  };
  // 原文有否定、概括却没有：多半把意思说反了。反方向（原文用"搁置"这类词，概括写成"不玩"）是在保留原意，允许。
  if (negations(text) > 0 && negations(value) === 0) return null;
  return value;
}

/**
 * 该条目现在该显示成什么样：第 1 层原文；之后依次尝试
 * ① 写入时给的概括（已校验不丢否定）② 按整句安全压缩 ③ 保留原文。
 * 不会再出现截在半句话、带省略号的形式。
 */
export function factDisplayText(fact: ProfileFact, now: Date): string {
  const tier = factTier(fact, now);
  if (tier === 1) return fact.text;
  const max = PROFILE_LIMITS.factTierMaxLength[tier - 1]!;
  if (fact.gist && fact.gist.length <= max) return fact.gist;
  return safeShorten(fact.text, max) ?? fact.gist ?? fact.text;
}

/**
 * 跨层级时只记录"到了第几层"，不再改写 gist：
 * 以前每次跨层都把 gist 再截一遍，层层叠加，越截越短也越容易截错。显示时按层现算即可。
 * 返回本次推进了多少条（0 表示没有变化，调用方不必落库）。
 */
export function consolidateProfileFacts(profile: UserProfile, now: Date): number {
  let changed = 0;
  for (const fact of profile.facts) {
    if (fact.supersededAt || fact.archivedAt) continue;
    const target = factTier(fact, now);
    if (target === fact.consolidatedTier) continue;
    fact.consolidatedTier = target;
    fact.consolidatedAt = iso(now);
    changed += 1;
  }
  return changed;
}

/** 实体标签：真正指明"说的是哪件事"的标签（主题域与偏好太宽，不算）。 */
function entityTags(tags: readonly string[]): string[] {
  return tags.filter((tag) => !tag.startsWith("topic:") && !tag.startsWith("pref:")).sort();
}

/** 字符重合度：共有字数 / 较短一句的字数（忽略空白与标点）。 */
function charOverlap(a: string, b: string): number {
  const strip = (s: string) => [...new Set(s.replace(/[\s，。；、,.!！?？]/g, ""))];
  const [x, y] = [strip(a), strip(b)];
  if (!x.length || !y.length) return 0;
  const set = new Set(y);
  return x.filter((ch) => set.has(ch)).length / Math.min(x.length, y.length);
}

/**
 * 同一件事的不同说法："基建已拆成 252 布局" 与 "基建布局为 252"。
 * 条件：实体标签完全相同且非空 + 字面高度重合 + 否定状态一致（否定不一致是改口，走 opposite）。
 * 宁可漏判：误合并会把两件事并成一件，比留两条更糟。
 */
export function sameSubjectFacts(a: { text: string; tags: readonly string[] }, b: { text: string; tags: readonly string[] }): boolean {
  const ea = entityTags(a.tags), eb = entityTags(b.tags);
  if (!ea.length || ea.join("|") !== eb.join("|")) return false;
  if (carriesTurn(a.text) !== carriesTurn(b.text)) return false;
  return charOverlap(a.text, b.text) >= 0.7;
}

/** 渲染时兜底历史数据：同一件事的多种说法只显示最新那条。 */
function dedupeSameSubject(facts: ProfileFact[]): ProfileFact[] {
  const newestFirst = [...facts].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  const kept: ProfileFact[] = [];
  for (const fact of newestFirst) if (!kept.some((seen) => sameSubjectFacts(seen, fact))) kept.push(fact);
  return facts.filter((fact) => kept.includes(fact));
}

/** 有效且未被归档的事实（"永不消失"指的是仍在 facts 里，归档只是不再注入）。 */
export function visibleFacts(profile: UserProfile): ProfileFact[] {
  return profile.facts.filter((fact) => !fact.supersededAt && !fact.archivedAt);
}

/**
 * 出现认知偏差时以短期记忆为准：同一主题下，较新的条目压制较旧的（即使旧的没被标记退休）。
 * 用于兜底历史数据与导入数据——它们可能同时留下了一对矛盾事实。
 */
export function suppressContradictedFacts(facts: ProfileFact[], now: Date): ProfileFact[] {
  const newerFirst = [...facts].sort(
    (a, b) => factTier(a, now) - factTier(b, now) || b.lastAt.localeCompare(a.lastAt),
  );
  const kept: ProfileFact[] = [];
  for (const fact of newerFirst) {
    const contradicted = kept.some((seen) => profileFactRelation(seen.text, fact.text) === "opposite");
    if (!contradicted) kept.push(fact);
  }
  return kept;
}

/**
 * 输出排序权重：层级权重 × 证据次数 × 时间衰减。
 * 层级权重保证"越久远越靠后"，衰减保证"同样久远但不常提的更靠后"。
 */
function factRankOf(fact: ProfileFact, now: Date): number {
  const weeks = Math.max(0, (now.getTime() - Date.parse(fact.lastAt)) / (7 * DAY_MS));
  return factTierWeight(factTier(fact, now)) * fact.hits * PROFILE_LIMITS.factRankDecayPerWeek ** weeks;
}

/**
 * 超配额时**归档而不是删除**：条目仍留在 facts 里可查，只是不再进入 brief。
 * 这是"永不消失"的落法——记忆不会丢，只是不再占用每轮的注意力预算。
 */
function archiveOverflowFacts(profile: UserProfile, now: Date, keepId: string): void {
  const live = profile.facts.filter((fact) => !fact.supersededAt && !fact.archivedAt);
  if (live.length <= PROFILE_LIMITS.factCap) return;
  const candidates = live
    .filter((fact) => fact.id !== keepId)
    .sort((a, b) => factRankOf(a, now) - factRankOf(b, now));
  let overflow = live.length - PROFILE_LIMITS.factCap;
  for (const fact of candidates) {
    if (overflow <= 0) break;
    fact.archivedAt = iso(now);
    overflow -= 1;
  }
  // 硬上限只保护 jsonb 大小：到这条线才真正丢弃最早归档的条目，并留下违规记录。
  if (profile.facts.length > PROFILE_LIMITS.factHardCap) {
    const archived = profile.facts
      .filter((fact) => fact.archivedAt)
      .sort((a, b) => a.archivedAt!.localeCompare(b.archivedAt!));
    const excess = profile.facts.length - PROFILE_LIMITS.factHardCap;
    const dropped = new Set(archived.slice(0, excess).map((fact) => fact.id));
    if (dropped.size) {
      profile.facts = profile.facts.filter((fact) => !dropped.has(fact.id));
      recordViolation(profile, now, "fact_hard_cap", `硬上限触发，丢弃 ${dropped.size} 条最早归档的记忆`);
    }
  }
}

// ---------------------------------------------------------------- 事实标签（拆分 / 检索 / 防误解）

const FACT_LAYOUTS = ["243", "252", "153", "333", "342"] as const;
const FACT_FACILITIES = ["控制中枢", "贸易站", "制造站", "发电站", "宿舍", "会客室", "办公室", "训练室", "加工站", "活动室", "回收站"];
const FACT_RESOURCES = ["龙门币", "合成玉", "源石碎片", "固原岩", "至纯源石", "理智药", "理智", "无人机", "作战记录", "赤金", "技巧概要", "芯片", "模组"];

/** 主题词表：既是"自动补标签"的依据，也是推断 topic 的依据。 */
const FACT_TOPIC_WORDS: Record<ProfileFactTopic, string[]> = {
  base: ["基建", "布局", "排班", "换班", "中枢", "无人机", "设施"],
  roster: ["精二", "精一", "专精", "干员", "潜能", "模组", "练度", "强度"],
  farm: ["刷本", "理智", "关卡", "活动", "剿灭", "肉鸽", "主线", "刷"],
  economy: ["合成玉", "龙门币", "抽卡", "月卡", "首充", "碎石", "囤", "氪"],
  account: ["账号", "绑定", "森空岛", "maa", "容器"],
  habit: ["习惯", "每天", "晚上", "睡前", "上班", "时间", "上线"],
};

const TAG_NS = new RegExp(`^(${PROFILE_TAG_NAMESPACES.join("|")}):`);

function tagValue(tag: string): string {
  const index = tag.indexOf(":");
  return index >= 0 ? tag.slice(index + 1) : tag;
}

/**
 * 把任意写法归一成 `命名空间:值`。
 *
 * 归一是"减少标签误解"的关键：玩家俗称（巫恋组）、带空格写法（裁缝 β）、
 * 裸数字（243）如果各存各的，同一条记忆就会被拆成好几个互不相认的标签。
 * 别名来自知识库的 `index/消歧字典.json`；没有知识库时退化为内置词表。
 */
export function normalizeProfileTag(raw: unknown, aliases: ProfileTagAliases = EMPTY_TAG_ALIASES): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/[\s\u3000]+/g, "");
  if (!trimmed) return null;
  const match = TAG_NS.exec(trimmed);
  const namespace = match?.[1] as ProfileTagNamespace | undefined;
  const rawValue = match ? trimmed.slice(match[0].length) : trimmed;
  const value = aliases.normalize[rawValue] ?? rawValue;
  if (!value) return null;

  const layouts = FACT_LAYOUTS as readonly string[];
  const topics = PROFILE_FACT_TOPICS as readonly string[];

  if (namespace === "layout") return layouts.includes(value) ? `layout:${value}` : null;
  if (namespace === "topic") return topics.includes(value) ? `topic:${value}` : null;
  if (namespace === "pref") return TAG_INDEX.has(value) ? `pref:${value}` : null;
  if (namespace === "facility") return FACT_FACILITIES.includes(value) ? `facility:${value}` : null;
  if (namespace === "resource") return FACT_RESOURCES.includes(value) ? `resource:${value}` : null;
  if (namespace === "combo") {
    const canonical = aliases.combo[value] ?? value;
    if (canonical.length > PROFILE_LIMITS.factTagMaxLength) return null;
    // 有知识库时以组合表为准：否则"combo:裁缝·β"这种写错命名空间的标签会被照单全收，
    // 静默造出一个不存在的组合，之后按组合检索就会多出一条假索引（比拒绝更糟）。
    // 与 operator/skill 一致：没有别名表（离线）时不校验，因为那时无从判断。
    if (aliases.comboCanonicals.size && !aliases.comboCanonicals.has(canonical)) return null;
    return `combo:${canonical}`;
  }
  if (namespace === "operator") {
    const canonical = aliases.operator[value] ?? value;
    if (canonical.length > PROFILE_LIMITS.factTagMaxLength) return null;
    // 有标准名册时以名册为准：不在册的名字宁可不认，避免"自造干员"污染标签。
    if (aliases.operatorNames.length && !aliases.operatorNames.includes(canonical)) return null;
    return `operator:${canonical}`;
  }
  if (namespace === "skill") {
    const canonical = aliases.skill[value] ?? value;
    if (canonical.length > PROFILE_LIMITS.factTagMaxLength) return null;
    if (aliases.skillNames.length && !aliases.skillNames.includes(canonical)) return null;
    return `skill:${canonical}`;
  }

  // 没写命名空间：按"最具体 → 最抽象"的顺序推断
  if (layouts.includes(value)) return `layout:${value}`;
  if (FACT_FACILITIES.includes(value)) return `facility:${value}`;
  if (FACT_RESOURCES.includes(value)) return `resource:${value}`;
  if (aliases.combo[value]) return `combo:${aliases.combo[value]}`;
  if (Object.values(aliases.combo).includes(value)) return `combo:${value}`;
  if (aliases.operator[value]) return `operator:${aliases.operator[value]}`;
  if (Object.values(aliases.operator).includes(value)) return `operator:${value}`;
  if (aliases.operatorNames.includes(value)) return `operator:${value}`;
  if (aliases.skill[value]) return `skill:${aliases.skill[value]}`;
  if (aliases.skillNames.includes(value)) return `skill:${value}`;
  if (TAG_INDEX.has(value)) return `pref:${value}`;
  for (const [topic, words] of Object.entries(FACT_TOPIC_WORDS)) {
    if (words.some((word) => value.includes(word) || word.includes(value))) return `topic:${topic}`;
  }
  return null;
}

/** 从原文自动补标签：模型没写全时兜底，保证"尽可能多打"。 */
export function autoProfileTags(text: string, aliases: ProfileTagAliases = EMPTY_TAG_ALIASES): string[] {
  const set = new Set<string>();
  for (const layout of FACT_LAYOUTS) {
    if (new RegExp(`(^|\\D)${layout}(\\D|$)`).test(text)) set.add(`layout:${layout}`);
  }
  for (const facility of FACT_FACILITIES) if (text.includes(facility)) set.add(`facility:${facility}`);
  for (const resource of FACT_RESOURCES) if (text.includes(resource)) set.add(`resource:${resource}`);
  for (const [alias, canonical] of Object.entries(aliases.combo)) if (text.includes(alias)) set.add(`combo:${canonical}`);
  for (const [alias, canonical] of Object.entries(aliases.operator)) if (text.includes(alias)) set.add(`operator:${canonical}`);
  // 干员与技能标准名只认 2 字以上：单字名（W、红）在普通句子里误命中率太高。
  for (const name of aliases.operatorNames) if (name.length >= 2 && text.includes(name)) set.add(`operator:${name}`);
  for (const name of aliases.skillNames) if (name.length >= 2 && text.includes(name)) set.add(`skill:${name}`);
  for (const [topic, words] of Object.entries(FACT_TOPIC_WORDS)) {
    if (words.some((word) => text.includes(word))) set.add(`topic:${topic}`);
  }
  const out = [...set];
  // 主题域必须唯一：`fact.topic` 是单值，标签里挂两个 topic 会让同一条记忆同时出现在两个主题下，
  // 按 label 检索和"同域比新旧"都会算错。优先级：实体标签推出的主题 > 原文关键词命中的主题。
  const entityTopic = topicFromTags(out.filter((tag) => !tag.startsWith("topic:")));
  const keywordTopics = out.filter((tag) => tag.startsWith("topic:"));
  for (const tag of keywordTopics) set.delete(tag);
  const single = entityTopic ?? keywordTopics[0]?.slice("topic:".length) ?? null;
  if (single) set.add(`topic:${single}`);
  return [...set];
}

/** 由标签本身推断主题：布局/设施 → 基建，干员 → 养成，资源 → 经济，偏好 → 对应分组。 */
function topicFromTags(tags: string[]): ProfileFactTopic | null {
  const explicit = tags.find((tag) => tag.startsWith("topic:"))?.slice("topic:".length);
  if (explicit && (PROFILE_FACT_TOPICS as readonly string[]).includes(explicit)) return explicit as ProfileFactTopic;
  if (tags.some((tag) => tag.startsWith("layout:") || tag.startsWith("facility:"))) return "base";
  if (tags.some((tag) => tag.startsWith("operator:"))) return "roster";
  const pref = tags.find((tag) => tag.startsWith("pref:"))?.slice("pref:".length);
  if (pref) {
    const group = TAG_INDEX.get(pref)?.group;
    if (group === "base" || group === "roster" || group === "economy") return group;
  }
  if (tags.some((tag) => tag.startsWith("resource:"))) return "economy";
  return null;
}

/**
 * 合并"写入方给的"和"从原文抽的"标签：归一、去重、限量。
 * 无法归一的标签**丢弃并回调**（记违规），但不阻止这条事实写入——标签少一个，事实还在。
 */
export function resolveProfileTags(
  rawTags: unknown,
  text: string,
  aliases: ProfileTagAliases = EMPTY_TAG_ALIASES,
  onReject?: (raw: string) => void,
): string[] {
  const given = Array.isArray(rawTags) ? rawTags : [];
  const out: string[] = [];
  for (const raw of [...given, ...autoProfileTags(text, aliases)]) {
    const tag = normalizeProfileTag(raw, aliases);
    if (!tag) {
      if (typeof raw === "string" && raw.trim()) onReject?.(raw);
      continue;
    }
    if (tagValue(tag).length > PROFILE_LIMITS.factTagMaxLength) continue;
    if (!out.includes(tag)) out.push(tag);
    if (out.length >= PROFILE_LIMITS.factTagCap) break;
  }
  // topic 唯一：写入方显式的排在前面（`given` 先入），保留它，丢掉自动补的。
  const topics = out.filter((tag) => tag.startsWith("topic:"));
  for (const extra of topics.slice(1)) out.splice(out.indexOf(extra), 1);
  return out;
}

/** 主题域优先看显式标签，其次按原文关键词推断。 */
export function inferFactTopic(tags: string[], text: string): ProfileFactTopic | null {
  const fromTags = topicFromTags(tags);
  if (fromTags) return fromTags;
  for (const [topic, words] of Object.entries(FACT_TOPIC_WORDS)) {
    if (words.some((word) => text.includes(word))) return topic as ProfileFactTopic;
  }
  return null;
}

/** 按标签取记忆（供"你还记得我关于 X 的事吗"这类检索）。 */
export interface ProfileMemoryQuery {
  /** 关键词：在原文、概括、标签里做包含匹配；空格分隔的多个词任一命中即可。 */
  query?: string;
  /** 标签（可写俗称，会归一）；命中越多排越前。 */
  tags?: string[];
  topic?: ProfileFactTopic;
  /** 是否包含已退休（被改口替代）的旧说法。默认不含。 */
  includeRetired?: boolean;
  limit?: number;
}

export interface ProfileMemoryHit {
  id: string;
  text: string;
  status: "近期" | "较早" | "已归档" | "已退休";
  lastMentioned: string;
  tags: string[];
  replacedBy?: string;
}

/**
 * 检索全部记忆（含归档；可选含已退休），返回原文。
 * 这是"长期记忆永不消失"的读取面：归档只是不再每轮注入，需要时随时查得到。
 */
export function searchProfileFacts(
  profile: UserProfile,
  query: ProfileMemoryQuery,
  now: Date,
  aliases: ProfileTagAliases = EMPTY_TAG_ALIASES,
): ProfileMemoryHit[] {
  const words = (query.query ?? "").split(/[\s,，、]+/).map((word) => word.trim()).filter(Boolean);
  const wanted = (query.tags ?? []).map((tag) => normalizeProfileTag(tag, aliases)).filter((tag): tag is string => !!tag);
  // 关键词本身也可能是一个可归一的实体（"巫恋组" → combo:龙舌兰组）。
  for (const word of words) {
    const tag = normalizeProfileTag(word, aliases);
    if (tag && !tag.startsWith("topic:") && !wanted.includes(tag)) wanted.push(tag);
  }
  const limit = Math.min(Math.max(query.limit ?? 8, 1), 20);
  const pool = profile.facts.filter((fact) => query.includeRetired || !fact.supersededAt);
  const scored = pool.map((fact) => {
    const haystack = `${fact.text} ${fact.gist ?? ""} ${fact.tags.join(" ")}`;
    const wordHits = words.filter((word) => haystack.includes(word)).length;
    const tagHits = wanted.filter((tag) => fact.tags.includes(tag)).length;
    const topicOk = !query.topic || fact.topic === query.topic;
    return { fact, score: (wordHits * 2 + tagHits * 3) * (topicOk ? 1 : 0), topicOk };
  });
  const unfiltered = words.length === 0 && wanted.length === 0;
  return scored
    .filter((item) => (unfiltered ? item.topicOk : item.score > 0))
    .sort((a, b) => b.score - a.score || factRankOf(b.fact, now) - factRankOf(a.fact, now))
    .slice(0, limit)
    .map(({ fact }) => ({
      id: fact.id,
      text: fact.text,
      status: fact.supersededAt ? "已退休" : fact.archivedAt ? "已归档" : factTier(fact, now) <= 2 ? "近期" : "较早",
      lastMentioned: fact.lastAt.slice(0, 10),
      tags: fact.tags,
      ...(fact.supersededBy ? { replacedBy: fact.supersededBy } : {}),
    }));
}

export function findFactsByTag(
  profile: UserProfile,
  tag: string,
  now: Date,
  aliases: ProfileTagAliases = EMPTY_TAG_ALIASES,
): ProfileFact[] {
  const needle = normalizeProfileTag(tag, aliases);
  if (!needle) return [];
  return visibleFacts(profile)
    .filter((fact) => fact.tags.includes(needle))
    .sort((a, b) => factRankOf(b, now) - factRankOf(a, now));
}

export function addProfileFact(
  profile: UserProfile,
  rawText: string,
  evidence: ProfileEvidence,
  now: Date,
  gist: string | null = null,
  rawTags: unknown = null,
  aliases: ProfileTagAliases = EMPTY_TAG_ALIASES,
): ProfileFact | null {
  const text = rawText.trim().replace(/\s+/g, " ");
  if (!text) return null;
  if (text.length > PROFILE_LIMITS.factMaxLength) {
    recordViolation(profile, now, "fact_too_long", text);
    return null;
  }
  // 布局代号（243/252/153/333/342）是名字不是数量，先剔掉再判数值，
  // 否则"把 243 换成 252"这种最该记住的事实会被当成数字拒收。
  const numericProbe = FACT_LAYOUTS.reduce((acc, layout) => acc.replaceAll(layout, "布局"), text);
  // 数值属于知识库与求解器，画像里不存副本（版本更新后会全部失真）。
  if (/\d{3,}|\d+(\.\d+)?\s*%/.test(numericProbe)) {
    recordViolation(profile, now, "numeric_fact", text);
    return null;
  }
  const counter = evidence === "behavior" ? "inferredHits" : "statedHits";
  const tags = resolveProfileTags(rawTags, text, aliases, (raw) => {
    recordViolation(profile, now, "unknown_fact_tag", raw);
  });
  const acceptedGist = acceptableGist(text, gist);
  const opposite: ProfileFact[] = [];
  for (const fact of liveProfileFacts(profile)) {
    const relation = profileFactRelation(fact.text, text);
    const reworded = relation === null && sameSubjectFacts(fact, { text, tags });
    if (relation === "same" || reworded) {
      fact.hits += 1;
      fact[counter] += 1;
      fact.lastAt = iso(now);
      // 再次被提起：从归档里捞回来，重新从第 1 层开始（以前会一直留在归档里看不见）。
      fact.archivedAt = null;
      fact.consolidatedTier = 1;
      fact.consolidatedAt = null;
      // 同一件事换了说法：以最新的说法为准。
      if (reworded) {
        fact.text = text;
        fact.gist = acceptedGist;
      } else if (acceptedGist && !fact.gist) {
        fact.gist = acceptedGist;
      }
      // 同一件事再次被提及时，把新标签并进去：标签只会越攒越全，不会丢。
      for (const tag of tags) {
        if (fact.tags.length >= PROFILE_LIMITS.factTagCap) break;
        if (!fact.tags.includes(tag)) fact.tags.push(tag);
      }
      if (!fact.topic) fact.topic = inferFactTopic(fact.tags, fact.text);
      return fact;
    }
    if (relation === "opposite") opposite.push(fact);
  }
  profile.factSeq += 1;
  const created: ProfileFact = {
    id: `f_${String(profile.factSeq).padStart(3, "0")}`,
    text,
    gist: acceptedGist,
    consolidatedTier: 1,
    consolidatedAt: null,
    archivedAt: null,
    topic: inferFactTopic(tags, text),
    tags,
    hits: 1,
    statedHits: evidence === "stated" ? 1 : 0,
    inferredHits: evidence === "behavior" ? 1 : 0,
    at: iso(now),
    lastAt: iso(now),
    supersededAt: null,
    supersededBy: null,
  };
  profile.facts.push(created);
  for (const old of opposite) {
    // 用户改口：旧条目退休并指向新条目，不能给它加证据。
    old.supersededAt = iso(now);
    old.supersededBy = created.id;
  }
  archiveOverflowFacts(profile, now, created.id);
  return created;
}

/** 退休而非删除：留档以便回答"为什么改了结论"，但不再进入 brief。 */
export function retireProfileFact(profile: UserProfile, textOrId: string, now: Date): number {
  const needle = textOrId.trim();
  if (!needle) return 0;
  let retired = 0;
  for (const fact of liveProfileFacts(profile)) {
    if (fact.id === needle || profileFactRelation(fact.text, needle) === "same") {
      fact.supersededAt = iso(now);
      fact.supersededBy = "user";
      retired += 1;
    }
  }
  return retired;
}

// ---------------------------------------------------------------- 冲突

function openConflict(profile: UserProfile, stated: string, behavior: string): ProfileConflict | undefined {
  return profile.conflicts.find((item) => !item.resolution && item.stated === stated && item.behavior === behavior);
}

export function detectProfileConflicts(profile: UserProfile, now: Date): ProfileConflict[] {
  const byId = new Map(profile.tags.map((tag) => [tag.id, tag]));
  const found: ProfileConflict[] = [];
  for (const [a, b] of PROFILE_EXCLUSIVE_PAIRS) {
    const left = byId.get(a);
    const right = byId.get(b);
    if (!left || !right) continue;
    let stated: ProfileTag;
    let behavior: ProfileTag;
    const threshold = PROFILE_LIMITS.conflictBehaviorHits;
    if (left.statedHits >= 1 && right.inferredHits >= threshold && left.inferredHits <= right.inferredHits) [stated, behavior] = [left, right];
    else if (right.statedHits >= 1 && left.inferredHits >= threshold && right.inferredHits <= left.inferredHits) [stated, behavior] = [right, left];
    else continue;
    if (openConflict(profile, stated.id, behavior.id)) continue;
    const group = tagGroup(stated.id);
    if (!group) continue;
    profile.conflictSeq += 1;
    const conflict: ProfileConflict = {
      id: `c_${String(profile.conflictSeq).padStart(3, "0")}`,
      group,
      stated: stated.id,
      behavior: behavior.id,
      detectedAt: iso(now),
      askedAt: null,
      resolution: null,
    };
    profile.conflicts.push(conflict);
    found.push(conflict);
  }
  return found;
}

export interface ProfileConflictPrompt {
  conflict: ProfileConflict;
  /** ask：本轮应主动问；awaiting：刚问过，只在用户作答时记录，不重复追问。 */
  mode: "ask" | "awaiting";
}

/**
 * 14 天内最多主动问一次。刚问过的冲突在 CONFLICT_ANSWER_WINDOW 内继续出现在 brief 里（mode=awaiting），
 * 否则用户下一轮回答时模型已经看不到冲突 id，无法记录。
 */
export function takeProfileConflictToAsk(profile: UserProfile, now: Date): ProfileConflictPrompt | null {
  let awaiting: ProfileConflict | null = null;
  for (const conflict of profile.conflicts) {
    if (conflict.resolution) continue;
    if (!profile.tags.some((tag) => tag.id === conflict.stated) || !profile.tags.some((tag) => tag.id === conflict.behavior)) continue;
    const asked = conflict.askedAt ? Date.parse(conflict.askedAt) : null;
    if (asked === null || now.getTime() - asked >= PROFILE_LIMITS.conflictAskDays * DAY_MS) {
      conflict.askedAt = iso(now);
      return { conflict, mode: "ask" };
    }
    if (!awaiting && now.getTime() - asked < CONFLICT_ANSWER_WINDOW_MS) awaiting = conflict;
  }
  return awaiting ? { conflict: awaiting, mode: "awaiting" } : null;
}

/**
 * 用户对待澄清项作答：keep 是要保留的那个偏好 id（必须是冲突两侧之一）。
 * 用户已经明确二选一，所以另一侧直接移除——留着它的计数会让同一个冲突立刻被重新检出。
 * conflictId 可省略：按 keep 找到包含它的未决冲突。
 */
export function resolveProfileConflict(profile: UserProfile, conflictId: string | null, keep: string, now: Date): boolean {
  const conflict = profile.conflicts.find((item) => !item.resolution
    && (conflictId ? item.id === conflictId : true)
    && (item.stated === keep || item.behavior === keep));
  if (!conflict) return false;
  const choice: ProfileEvidence = conflict.stated === keep ? "stated" : "behavior";
  const other = choice === "stated" ? conflict.behavior : conflict.stated;
  conflict.resolution = choice;
  conflict.resolvedAt = iso(now);
  removeProfileTag(profile, other, now);
  const kept = profile.tags.find((tag) => tag.id === keep);
  if (kept) {
    kept.score = effectiveTagScore(kept, now) + 2 * PROFILE_LIMITS.statedHitScore;
    kept.hits += 1;
    kept.statedHits += 1;
    kept.at = iso(now);
  }
  return true;
}

// ---------------------------------------------------------------- 注入 brief

// ---------------------------------------------------------------- 计划（L5）

/** 活跃 = 还需要被记住的（active + paused）。done/abandoned 只留档，不占活跃名额。 */
export function livePlans(profile: UserProfile): ProfilePlan[] {
  return profile.plans.filter((plan) => plan.status === "active" || plan.status === "paused");
}

function planId(profile: UserProfile): string {
  profile.planSeq += 1;
  return `p_${String(profile.planSeq).padStart(3, "0")}`;
}

function cleanPlanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/\s+/g, " ");
  if (!text || text.length > max) return null;
  return text;
}

export interface PlanCreateInput {
  kind: unknown;
  title: unknown;
  goal: unknown;
  expected?: unknown;
  steps?: unknown;
}

export function createProfilePlan(profile: UserProfile, input: PlanCreateInput, now: Date): { plan: ProfilePlan } | { error: string } {
  if (!PLAN_KINDS.includes(input.kind as ProfilePlanKind)) {
    recordViolation(profile, now, "unknown_plan_kind", String(input.kind));
    return { error: `计划类型只能是 ${PLAN_KINDS.join("/")}` };
  }
  const title = cleanPlanText(input.title, PROFILE_LIMITS.planTitleLength);
  if (!title) return { error: `计划标题为空或超过 ${PROFILE_LIMITS.planTitleLength} 字` };
  const goal = cleanPlanText(input.goal, PROFILE_LIMITS.planGoalLength);
  if (!goal) return { error: `计划目标为空或超过 ${PROFILE_LIMITS.planGoalLength} 字` };
  const expected = cleanPlanText(input.expected, PROFILE_LIMITS.planExpectedLength) ?? "";

  // 活跃满了不静默丢，要求先归档——上限的作用就是逼着做取舍。
  if (livePlans(profile).length >= PROFILE_LIMITS.planActiveCap) {
    return { error: `已有 ${PROFILE_LIMITS.planActiveCap} 个进行中的计划，先归档一个（update_plan 的 abandon）再建新的` };
  }
  // 总数满了先淘汰最久没动的已结束计划（历史留档价值最低的那批）。
  if (profile.plans.length >= PROFILE_LIMITS.planTotalCap) {
    const finished = profile.plans
      .filter((plan) => plan.status === "done" || plan.status === "abandoned")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const drop = finished[0];
    if (!drop) return { error: "计划数量已达上限，先归档或删除一个" };
    profile.plans = profile.plans.filter((plan) => plan.id !== drop.id);
  }

  const rawSteps = Array.isArray(input.steps) ? input.steps : [];
  const steps: ProfilePlanStep[] = rawSteps
    .map((text) => cleanPlanText(text, PROFILE_LIMITS.planStepLength))
    .filter((text): text is string => text !== null)
    .slice(0, PROFILE_LIMITS.planStepsCap)
    .map((text, index) => ({ id: `s${index + 1}`, text, done: false }));

  const stamp = iso(now);
  const plan: ProfilePlan = {
    id: planId(profile),
    kind: input.kind as ProfilePlanKind,
    title,
    goal,
    expected,
    status: "active",
    steps,
    createdAt: stamp,
    updatedAt: stamp,
    lastProgressAt: stamp,
    stalledAskedAt: null,
  };
  profile.plans.push(plan);
  return { plan };
}

/** stepNumber 为 1 起的序号（与工具口吻一致），不是数组下标。 */
export function completePlanStep(profile: UserProfile, planRef: string, stepNumber: number, now: Date): boolean {
  const plan = profile.plans.find((item) => item.id === planRef);
  if (!plan) return false;
  const step = plan.steps[stepNumber - 1];
  if (!step) return false;
  step.done = true;
  plan.updatedAt = iso(now);
  plan.lastProgressAt = iso(now);
  plan.stalledAskedAt = null;
  // 全部完成自动结项：省掉一次"还要不要标记完成"的追问。
  if (plan.steps.length && plan.steps.every((item) => item.done)) plan.status = "done";
  return true;
}

export function setPlanStatus(profile: UserProfile, planRef: string, status: ProfilePlanStatus, now: Date): boolean {
  const plan = profile.plans.find((item) => item.id === planRef);
  if (!plan || !PLAN_STATUSES.includes(status)) return false;
  // 把已归档的计划重新激活也占活跃名额：不能绕过"最多 3 个进行中"的上限。
  const live = (value: ProfilePlanStatus) => value === "active" || value === "paused";
  if (live(status) && !live(plan.status)
    && profile.plans.filter((item) => live(item.status)).length >= PROFILE_LIMITS.planActiveCap) return false;
  plan.status = status;
  plan.updatedAt = iso(now);
  plan.lastProgressAt = iso(now);
  plan.stalledAskedAt = null;
  return true;
}

/** 停滞天数；已结束的计划不参与判定。 */
export function planStalledDays(plan: ProfilePlan, now: Date): number {
  if (plan.status !== "active") return 0;
  return Math.max(0, Math.floor((now.getTime() - Date.parse(plan.lastProgressAt)) / DAY_MS));
}

function constraintLine(key: ProfileConstraintKey, value: ProfileConstraintValue): string {
  const rule: ConstraintRule = PROFILE_CONSTRAINT_RULES[key];
  if (rule.kind === "bool") return value ? rule.yes : rule.no;
  if (rule.kind === "enum") return `${rule.label}：${value === "pc" ? "电脑" : value === "mobile" ? "手机" : "电脑和手机都用"}`;
  return `${rule.label}：${value}`;
}

export interface ProfileBrief {
  text: string;
  /** 本轮涉及的待澄清冲突；changed=true 时调用方需要保存画像（记录了询问时间）。 */
  conflict: ProfileConflictPrompt | null;
  changed: boolean;
  empty: boolean;
}

/**
 * 生成注入系统提示词的画像摘要。内部字段（score/hits/来源/退休事实/时间戳）一律不出现。
 * 会修改 profile（记录冲突询问时间），调用方需要保存。
 */
const PLAN_KIND_LABEL: Record<ProfilePlanKind, string> = { base: "基建", roster: "养成", farm: "刷本", economy: "资源" };

export function renderProfileBrief(profile: UserProfile, now: Date): ProfileBrief {
  // 每次渲染都推进一次分层归纳（没有定时任务，靠"读"触发；到阈值才动，天然幂等）。
  const consolidated = consolidateProfileFacts(profile, now);
  const lines: string[] = [];
  const known = PROFILE_CONSTRAINT_KEYS.filter((key) => key in profile.constraints);
  const unknown = PROFILE_CONSTRAINT_KEYS.filter((key) => !(key in profile.constraints));
  if (known.length) {
    // 约束会过期：一年前"每天只能上两次"可能早就变了，别让一条老约束悄悄毙掉所有方案。按条判断。
    const ageOf = (key: ProfileConstraintKey) => {
      const at = profile.constraintsConfirmedAt[key];
      const parsed = at ? Date.parse(at) : Number.NaN;
      return Number.isFinite(parsed) ? Math.floor((now.getTime() - parsed) / DAY_MS) : null;
    };
    const items = known.map((key) => {
      const age = ageOf(key);
      const text = constraintLine(key, profile.constraints[key]!);
      return age !== null && age > PROFILE_LIMITS.constraintStaleDays ? `${text}［${age} 天前确认］` : text;
    });
    const stale = known.some((key) => (ageOf(key) ?? 0) > PROFILE_LIMITS.constraintStaleDays);
    lines.push(`硬约束（用户明确说过，必须满足）：${items.join("；")}` + (stale
      ? "（带「天前确认」的条件可能已变：如果本次方案因它被排除，先问一句是否还成立）"
      : ""));
  }
  if (unknown.length) lines.push(`尚未确认的约束：${unknown.map((key) => PROFILE_CONSTRAINT_RULES[key].label).join("、")}`);

  // 计划排在偏好之前：承诺比倾向更具体、更该被优先履行。
  const planLines: string[] = [];
  let stalledAsked = false;
  const plans = livePlans(profile)
    .sort((a, b) => b.lastProgressAt.localeCompare(a.lastProgressAt))
    .slice(0, PROFILE_LIMITS.briefPlans);
  for (const plan of plans) {
    const doneSteps = plan.steps.filter((step) => step.done).length;
    const progress = plan.steps.length ? `（${doneSteps}/${plan.steps.length} 步）` : "";
    const paused = plan.status === "paused" ? "［已暂停］" : "";
    planLines.push(`- ${plan.id}［${PLAN_KIND_LABEL[plan.kind]}］${plan.title}${progress}${paused}`);
    const next = plan.steps.find((step) => !step.done);
    if (next) planLines.push(`  下一步：${next.text}`);
    if (plan.expected) planLines.push(`  当时约定的目标：${plan.expected}（口径以当时为准，可能已过时）`);

    const stalled = planStalledDays(plan, now);
    if (stalled >= PROFILE_LIMITS.planStallDays) {
      const sinceAsk = plan.stalledAskedAt ? (now.getTime() - Date.parse(plan.stalledAskedAt)) / DAY_MS : Number.POSITIVE_INFINITY;
      // 每段停滞只提醒一次，避免每轮都追问同一件事。
      if (sinceAsk >= PROFILE_LIMITS.planStallDays) {
        plan.stalledAskedAt = iso(now);
        stalledAsked = true;
        planLines.push(`  ⚠ 已 ${stalled} 天没推进：本轮合适时问一句「继续还是归档」，不要假设已完成`);
      } else {
        planLines.push(`  ⚠ 已 ${stalled} 天没推进（已经问过一次，不要重复追问）`);
      }
    }
  }
  if (planLines.length) lines.push("进行中的计划：", ...planLines);

  const ranked = profile.tags
    .map((tag) => ({ tag, score: effectiveTagScore(tag, now) }))
    .filter((item) => item.score >= PROFILE_LIMITS.briefMinScore)
    .sort((a, b) => b.score - a.score);
  const perGroup = new Map<ProfileGroup, number>();
  const picked: string[] = [];
  const pickedIds = new Set<string>();
  const covered = preferencesCoveredByConstraints(profile.constraints);
  for (const { tag } of ranked) {
    const group = tagGroup(tag.id);
    if (!group || picked.length >= PROFILE_LIMITS.briefTags) continue;
    // 约束已经说清楚的，偏好里不再重复；意思重叠的两条只显示分数高的那条。
    if (covered.has(tag.id)) continue;
    if (PROFILE_OVERLAPPING_TAGS.some(([a, b]) => (tag.id === a && pickedIds.has(b)) || (tag.id === b && pickedIds.has(a)))) continue;
    pickedIds.add(tag.id);
    const used = perGroup.get(group) ?? 0;
    if (used >= PROFILE_LIMITS.briefTagsPerGroup) continue;
    perGroup.set(group, used + 1);
    picked.push(TAG_INDEX.get(tag.id)!.text);
  }
  if (picked.length) lines.push(`已知偏好（只影响方案排序，可以妥协）：${picked.join("；")}`);

  // 近期（1–2 层）与更早（3–4 层）分段注入：详细度与权重都逐级递减，但长期记忆永不消失。
  const candidates = dedupeSameSubject(suppressContradictedFacts(visibleFacts(profile), now))
    .sort((a, b) => factRankOf(b, now) - factRankOf(a, now));
  const recent = candidates.filter((fact) => factTier(fact, now) <= 2).slice(0, PROFILE_LIMITS.briefFactSections.recent);
  const earlier = candidates.filter((fact) => factTier(fact, now) >= 3).slice(0, PROFILE_LIMITS.briefFactSections.earlier);
  if (recent.length) lines.push(`关于这位用户（近 60 天）：${recent.map((fact) => factDisplayText(fact, now)).join("；")}`);
  if (earlier.length) lines.push(`更早的印象（60 天以上，权重低、可能已过时；与近期冲突时以近期为准）：${earlier.map((fact) => factDisplayText(fact, now)).join("；")}`);

  const conflict = takeProfileConflictToAsk(profile, now);
  if (conflict) {
    const stated = TAG_INDEX.get(conflict.conflict.stated)!.text;
    const behavior = TAG_INDEX.get(conflict.conflict.behavior)!.text;
    lines.push(conflict.mode === "ask"
      ? `待澄清（id=${conflict.conflict.id}）：用户说过「${stated}」（${conflict.conflict.stated}），但实际选择多次体现「${behavior}」（${conflict.conflict.behavior}）。在本轮合适的时机用一个具体的二选一问清以后按哪个来；得到回答后调用 update_user_profile，resolveConflict.keep 填用户选的那个偏好 id。`
      : `待澄清（id=${conflict.conflict.id}，已经问过，不要重复追问）：「${stated}」（${conflict.conflict.stated}）还是「${behavior}」（${conflict.conflict.behavior}）。如果用户本轮给出了选择，调用 update_user_profile，resolveConflict.keep 填用户选的那个偏好 id。`);
  }
  const empty = known.length === 0 && picked.length === 0 && recent.length === 0 && earlier.length === 0 && planLines.length === 0;
  return { text: lines.join("\n"), conflict, changed: conflict?.mode === "ask" || stalledAsked || consolidated > 0, empty };
}

// ---------------------------------------------------------------- 批量写入（供工具调用）

export interface ProfileUpdateInput {
  constraints?: Partial<Record<string, unknown>>;
  clearConstraints?: string[];
  preferences?: Array<{ id: string; evidence?: ProfileEvidence }>;
  /** 用户明确改口或要求删除的偏好 id：直接移除。 */
  removePreferences?: string[];
  facts?: Array<{ text: string; evidence?: ProfileEvidence; gist?: string; tags?: string[]; topic?: ProfileFactTopic }>;
  retireFacts?: string[];
  resolveConflict?: { id?: string; keep: string };
}

export interface ProfileUpdateResult {
  saved: { constraints: string[]; preferences: string[]; removedPreferences: string[]; facts: string[]; retiredFacts: number; conflictResolved: boolean };
  rejected: string[];
  newConflicts: Array<{ id: string; stated: string; behavior: string }>;
  changed: boolean;
}

export function applyProfileUpdate(
  profile: UserProfile,
  input: ProfileUpdateInput,
  now: Date,
  aliases: ProfileTagAliases = EMPTY_TAG_ALIASES,
  /** 博士本轮的原话。给了就用来拦截"他刚否定、模型却又写进来"的偏好。 */
  userText = "",
): ProfileUpdateResult {
  const negatedThisTurn = new Set(userText ? negatedPreferencesInText(userText) : []);
  const result: ProfileUpdateResult = {
    saved: { constraints: [], preferences: [], removedPreferences: [], facts: [], retiredFacts: 0, conflictResolved: false },
    rejected: [],
    newConflicts: [],
    changed: false,
  };
  for (const [key, value] of Object.entries(input.constraints ?? {})) {
    if (value === undefined || value === null) continue;
    const typed = key as ProfileConstraintKey;
    if (userText && PROFILE_CONSTRAINT_KEYS.includes(typed) && !constraintStatedIn(typed, userText)) {
      result.rejected.push(`博士本轮原话里没有提到「${PROFILE_CONSTRAINT_RULES[typed].label}」，约束不能推断，未写入；需要的话先问清楚`);
      continue;
    }
    if (setProfileConstraint(profile, key, value, now)) result.saved.constraints.push(key);
    else result.rejected.push(`约束 ${key}=${String(value)} 不合法，未写入`);
  }
  for (const key of input.clearConstraints ?? []) {
    if (clearProfileConstraint(profile, key, now)) result.saved.constraints.push(`${key}（已清除）`);
  }
  // 先删后写：同一次调用里"删 A、写 B"是改口的常见形态，顺序反了会把刚写的又连带处理掉。
  const removed = new Set<string>();
  for (const id of input.removePreferences ?? []) {
    const text = profileTagText(id);
    if (!text) result.rejected.push(`偏好标签 ${id} 不在词表内，无法删除`);
    else if (removeProfileTag(profile, id, now)) { result.saved.removedPreferences.push(text); removed.add(id); }
    else result.rejected.push(`画像里没有偏好「${text}」，无需删除`);
  }
  for (const item of input.preferences ?? []) {
    if (removed.has(item.id)) {
      result.rejected.push(`偏好 ${item.id} 在同一次调用里既删除又写入，已按删除处理`);
      continue;
    }
    const evidence = item.evidence ?? "stated";
    const text = profileTagText(item.id);
    const blockedBy = text ? PROFILE_CONSTRAINT_KEYS.find((key) => {
      const value = profile.constraints[key];
      return value !== undefined && preferencesContradictingConstraint(key, value).includes(item.id);
    }) : undefined;
    if (text && blockedBy) {
      // 行为证据不能推翻博士明说的硬约束：那不是他说的，只是助理的推断。
      if (evidence !== "stated") {
        result.rejected.push(`偏好「${text}」与已确认的硬约束「${constraintLine(blockedBy, profile.constraints[blockedBy]!)}」相反，未写入；如果博士的条件变了，请改写该约束`);
        continue;
      }
      // 但博士**本轮亲口说**的话优先级最高，而约束本身会过期（D3 的时效问题）。
      // 这时不硬顶：把旧约束降级回"未确认"，让偏好写进去；模型下一轮就能看到该条件待确认。
      if (clearProfileConstraint(profile, blockedBy, now)) result.saved.constraints.push(`${blockedBy}（已清除）`);
    }
    if (text && negatedThisTurn.has(item.id)) {
      result.rejected.push(`博士本轮原话否定了「${text}」，未写入（如确实要记，请先向博士确认）`);
      continue;
    }
    // 用户自述了待澄清冲突里的一侧，就是在回答那个二选一：直接结案，不依赖模型另传 resolveConflict。
    if (text && evidence === "stated" && resolveProfileConflict(profile, null, item.id, now)) {
      result.saved.preferences.push(text);
      result.saved.conflictResolved = true;
      continue;
    }
    const tag = hitProfileTag(profile, item.id, evidence, now);
    if (text && tag) result.saved.preferences.push(text);
    else if (text) result.saved.preferences.push(text); // 命中后因配额被淘汰：证据已计入，不视为拒绝
    else result.rejected.push(`偏好标签 ${item.id} 不在词表内，未写入`);
  }
  for (const text of input.retireFacts ?? []) result.saved.retiredFacts += retireProfileFact(profile, text, now);
  for (const item of input.facts ?? []) {
    // topic 显式给出时优先（转成 topic: 标签参与归一），否则由标签与原文推断。
    const rawTags = item.topic ? [...(item.tags ?? []), `topic:${item.topic}`] : item.tags;
    const fact = addProfileFact(profile, item.text, item.evidence ?? "stated", now, item.gist ?? null, rawTags, aliases);
    if (fact) result.saved.facts.push(fact.text);
    else result.rejected.push(`事实「${item.text.slice(0, 20)}」未写入（超过 ${PROFILE_LIMITS.factMaxLength} 字或包含具体数值；数值不进画像）`);
  }
  if (input.resolveConflict && !result.saved.conflictResolved) {
    const { id, keep } = input.resolveConflict;
    result.saved.conflictResolved = resolveProfileConflict(profile, id ?? null, keep, now);
    if (!result.saved.conflictResolved) {
      const open = profile.conflicts.filter((item) => !item.resolution).map((item) => `${item.id}: ${item.stated} / ${item.behavior}`);
      result.rejected.push(open.length
        ? `未能记录澄清：keep 必须是待澄清项两侧的偏好 id 之一（${open.join("；")}）`
        : "没有待澄清的冲突");
    }
  }
  result.newConflicts = detectProfileConflicts(profile, now).map((conflict) => ({
    id: conflict.id,
    stated: TAG_INDEX.get(conflict.stated)!.text,
    behavior: TAG_INDEX.get(conflict.behavior)!.text,
  }));
  result.changed = result.saved.constraints.length > 0 || result.saved.preferences.length > 0 || result.saved.removedPreferences.length > 0 || result.saved.facts.length > 0
    || result.saved.retiredFacts > 0 || result.saved.conflictResolved || result.newConflicts.length > 0 || result.rejected.length > 0;
  return result;
}

/** 给用户看的画像视图（"你记得我什么"）：只含可读文本，不含内部计数。 */
export function describeUserProfile(profile: UserProfile, now: Date) {
  return {
    constraints: PROFILE_CONSTRAINT_KEYS.filter((key) => key in profile.constraints).map((key) => constraintLine(key, profile.constraints[key]!)),
    preferences: profile.tags
      .map((tag) => ({ tag, score: effectiveTagScore(tag, now) }))
      .filter((item) => item.score >= PROFILE_LIMITS.briefMinScore)
      .sort((a, b) => b.score - a.score)
      .map(({ tag }) => TAG_INDEX.get(tag.id)!.text),
    facts: visibleFacts(profile).map((fact) => factDisplayText(fact, now)),
    plans: profile.plans
      .filter((plan) => plan.status === "active" || plan.status === "paused")
      .map((plan) => ({
        id: plan.id,
        kind: PLAN_KIND_LABEL[plan.kind],
        title: plan.title,
        goal: plan.goal,
        expected: plan.expected || null,
        status: plan.status,
        progress: `${plan.steps.filter((step) => step.done).length}/${plan.steps.length}`,
        nextStep: plan.steps.find((step) => !step.done)?.text ?? null,
        stalledDays: planStalledDays(plan, now),
      })),
    /** 已积累的记忆标签（去重后），用于回答"你都记得哪些方面"以及按标签检索。 */
    memoryTags: [...new Set(visibleFacts(profile).flatMap((fact) => fact.tags))].slice(0, 12),
    topics: PROFILE_FACT_TOPICS
      .map((topic) => [topic, visibleFacts(profile).filter((fact) => fact.topic === topic).length] as const)
      .filter(([, count]) => count > 0)
      .map(([topic, count]) => ({ topic, count })),
    pendingConflicts: profile.conflicts.filter((item) => !item.resolution).map((item) => ({
      id: item.id,
      stated: TAG_INDEX.get(item.stated)!.text,
      behavior: TAG_INDEX.get(item.behavior)!.text,
    })),
  };
}

// ---------------------------------------------------------------- 用户自己查看与删除（给接口 / 页面用）

export type ProfileItemKind = "constraint" | "preference" | "fact" | "plan";

export interface ProfileItemView {
  kind: ProfileItemKind;
  ref: string;
  text: string;
}

/** 当前画像里用户能看到、能逐条删除的全部条目（不含冷存储，冷存储只给总数）。 */
export function listProfileItems(profile: UserProfile, now: Date): ProfileItemView[] {
  const items: ProfileItemView[] = [];
  for (const key of PROFILE_CONSTRAINT_KEYS) {
    const value = profile.constraints[key];
    if (value !== undefined) items.push({ kind: "constraint", ref: key, text: constraintLine(key, value) });
  }
  for (const tag of [...profile.tags].sort((a, b) => effectiveTagScore(b, now) - effectiveTagScore(a, now))) {
    if (effectiveTagScore(tag, now) >= PROFILE_LIMITS.briefMinScore) items.push({ kind: "preference", ref: tag.id, text: TAG_INDEX.get(tag.id)!.text });
  }
  for (const fact of visibleFacts(profile)) items.push({ kind: "fact", ref: fact.id, text: fact.text });
  for (const plan of livePlans(profile)) items.push({ kind: "plan", ref: plan.id, text: plan.title });
  return items;
}

/**
 * 用户主动删除一条：与"改口退休"不同，这里是**真删**（隐私诉求），事实不留退休档。
 * 冷存储里的同 id 条目由存储层一并删除。返回是否删到了东西。
 */
export function deleteProfileItem(profile: UserProfile, kind: ProfileItemKind, ref: string, now: Date): boolean {
  if (kind === "constraint") return clearProfileConstraint(profile, ref, now);
  if (kind === "preference") return removeProfileTag(profile, ref, now);
  if (kind === "plan") {
    const before = profile.plans.length;
    profile.plans = profile.plans.filter((plan) => plan.id !== ref);
    return profile.plans.length < before;
  }
  const before = profile.facts.length;
  profile.facts = profile.facts.filter((fact) => fact.id !== ref);
  return profile.facts.length < before;
}
