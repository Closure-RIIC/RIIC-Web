import { PROFILE_CONSTRAINT_KEYS, PROFILE_CONSTRAINT_RULES, PROFILE_VOCAB, type ProfileBrief } from "./core.ts";

/** 写入与使用规则：随画像一起注入，保证 gateway 与直连两条路径行为一致。 */
export const USER_PROFILE_RULES = `## 用户画像（长期记忆）

画像跨对话保存，只记博士本人说过或实际选择过的内容。
- 出方案前对照「硬约束」：违反的方案即使收益更高也不能给。「已知偏好」只影响排序，可说明理由后妥协。
- 「尚未确认的约束」只在会改变本次答案时问，一次最多问一两个；知识问答、技能查询、公招等不追问。
- 画像不整段复述，自然体现在方案里。较早的印象可能过时，与近期说法冲突时以近期为准，引用时说"印象里…"。
- 博士的情况或想法变了、要求忘掉某条、回答了待澄清项：**本轮必须调用 update_user_profile**，不能只在回复里说知道了；没调用就不能说"记下了"。
- 不写入：本次临时信息（今天的理智、这次想试的布局）、数值与产出、"随便/都行"。
- 问"你记得我什么"用 read_user_profile；提到以前聊过的事或画像里没有的细节用 search_user_memory，查不到就说没记过。
- 跨周的目标用 update_plan 建计划并跟进；一次性的事不建计划。
- 博士要求清空全部记忆：先说明后果并请他确认，确认后再用 forget_all_user_memory。`;

export function userProfileVocabularyHint(): string {
  return Object.values(PROFILE_VOCAB)
    .map((group) => Object.entries(group).map(([id, text]) => `${id}=${text}`).join(" "))
    .join("；");
}

/** 约束键说明：类型已在参数 schema 里，这里只补含义与取值范围。 */
export function userProfileConstraintHint(): string {
  return PROFILE_CONSTRAINT_KEYS.map((key) => {
    const rule = PROFILE_CONSTRAINT_RULES[key];
    if (rule.kind === "int") return `${key}=${rule.label}(${rule.min}–${rule.max})`;
    if (rule.kind === "enum") return `${key}=${rule.label}`;
    return `${key}=${rule.label}(true 表示${rule.yes})`;
  }).join(" ");
}

/** 把 brief 拼成系统提示词片段。画像为空时也给出规则，模型才知道何时写入。 */
export function formatUserProfilePrompt(brief: ProfileBrief): string {
  const body = brief.empty && !brief.conflict
    ? "（目前还没有记录任何画像。）\n" + brief.text
    : brief.text;
  return `\n\n---\n\n${USER_PROFILE_RULES}\n\n### 当前画像\n${body}`;
}

/** 画像服务不可用时的降级片段：不注入画像，也不让模型以为自己记住了什么。 */
export const USER_PROFILE_UNAVAILABLE_PROMPT = "\n\n---\n\n## 用户画像\n画像服务暂时不可用：本轮不要调用 update_user_profile，也不要声称记住了博士的情况；需要个人条件时直接询问。";
