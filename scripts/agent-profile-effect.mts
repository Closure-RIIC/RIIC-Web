/**
 * 画像与长期记忆 · 效果测试（确定性，不调 LLM）
 *
 * 目的：验证的不是"函数算得对"，而是"一个真实用户过了 200 天后，助理脑子的状态对不对"。
 * 单测（core.test.ts 32 条）验的是边界条件；这个脚本走一条完整的真实轨迹，验的是：
 *   - 分层归纳是否真的逐级变短（30/60/90 天后还剩多少信息）
 *   - 标签是否真能按俗称检索到（"巫恋组" → combo:龙舌兰组）
 *   - 改口之后旧印象是否真的不再出现（认知偏差以短期为准）
 *   - 计划停滞、约束超期是否会被提示
 *   - 超配额是归档还是删除
 *
 * 运行：
 *   node --experimental-strip-types scripts/agent-profile-effect.mts
 * 需要 AGENT_KB_DIR 指向 RIIC-knowledge（未设置时用同级的默认路径）。
 */

import { existsSync } from "node:fs";
import path from "node:path";

import {
  applyProfileUpdate,
  completePlanStep,
  createProfilePlan,
  describeUserProfile,
  emptyUserProfile,
  factDisplayText,
  factTier,
  factTierWeight,
  findFactsByTag,
  livePlans,
  normalizeProfileTag,
  planStalledDays,
  reconcileProfileWithUserText,
  renderProfileBrief,
  type ProfileTagAliases,
  type UserProfile,
} from "../apps/arknights/src/server/agent/user-profile/core.ts";
import { formatUserProfilePrompt } from "../apps/arknights/src/server/agent/user-profile/prompt.ts";
import { profileTagAliases } from "../apps/arknights/src/server/agent/user-profile/vocab-source.ts";

// 知识库是同级仓库；未配置时按相对路径找，找不到就退化为空别名表（脚本仍可跑）。
const kbFallback = path.resolve(import.meta.dirname, "../../RIIC-knowledge");
if (!process.env.AGENT_KB_DIR && existsSync(kbFallback)) process.env.AGENT_KB_DIR = kbFallback;

const DAY = 86_400_000;
const T0 = Date.parse("2026-01-01T10:00:00.000Z");
/** 第 d 天 10:00（本地时区不重要，全程用同一基准） */
const at = (d: number, hour = 10) => new Date(T0 + d * DAY + (hour - 10) * 3_600_000);

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass += 1;
    console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title: string): void {
  console.log(`\n${"─".repeat(64)}\n${title}\n${"─".repeat(64)}`);
}

const aliases: ProfileTagAliases = profileTagAliases();
const kbSize = Object.keys(aliases.combo).length + Object.keys(aliases.operator).length + Object.keys(aliases.skill).length;

section("准备：知识库与标签别名表");
console.log(`  组合别名 ${Object.keys(aliases.combo).length} / 干员别名 ${Object.keys(aliases.operator).length} / 技能名 ${Object.keys(aliases.skill).length} / 干员名册 ${aliases.operatorNames.length}`);
check("知识库已加载（组合/干员/技能三张表都非空）", Object.keys(aliases.combo).length > 0 && Object.keys(aliases.operator).length > 0 && Object.keys(aliases.skill).length > 0, `共 ${kbSize} 条`);

// ---------------------------------------------------------------- 200 天轨迹

const profile: UserProfile = emptyUserProfile();
const timeline: Array<{ day: number; what: string }> = [];
const say = (day: number, what: string) => timeline.push({ day, what });

section("阶段 1 · 第 0 天：首次对话，说出硬条件");

const r0 = applyProfileUpdate(profile, {
  constraints: { dailyLoginMax: 2, shiftChangeAllowed: false, device: "pc" },
  facts: [{
    text: "不喜欢每天换班，因为上班时间不固定，经常赶不上第一班，宁可少一点产出",
    gist: "不愿每天换班",
    tags: ["换班", "贸易站", "243"],
  }],
  preferences: [{ id: "eff_lowop", evidence: "stated" }],
}, at(0), aliases);
say(0, "硬条件：每天最多 2 次、不换班、PC；偏好低操作；说了一条长事实");

console.log(`  写入结果：saved=${JSON.stringify(r0.saved)} rejected=${JSON.stringify(r0.rejected)}`);
const f0 = profile.facts[0]!;
console.log(`  事实标签：${f0.tags.join(" ")}  topic=${f0.topic}`);
check("硬约束写入 3 条", Object.keys(profile.constraints).length === 3, JSON.stringify(Object.keys(profile.constraints)));
check("长事实写入成功且带 ≥2 个标签", profile.facts.length === 1 && f0.tags.length >= 2, `${f0.tags.length} 个`);
check("主题域归到 base（有贸易站/243）", f0.topic === "base", String(f0.topic));
check("标签里只有一个 topic（主题域唯一）",
  f0.tags.filter((t) => t.startsWith("topic:")).length <= 1,
  f0.tags.filter((t) => t.startsWith("topic:")).join(" "));
check("偏好记为自述（stated）", profile.tags.some((t) => t.id === "eff_lowop" && t.statedHits >= 1));

section("阶段 2 · 第 10 天：提到组合俗称与技能俗写");

applyProfileUpdate(profile, {
  facts: [{
    text: "巫恋组差个裁缝β，值是值但不想换班",
    tags: ["巫恋组", "裁缝 β"],
  }],
}, at(10, 21), aliases);
say(10, "「巫恋组差个裁缝β」——组合与技能都用玩家俗称");
const f1 = profile.facts[1]!;
console.log(`  归一结果：${f1.tags.join(" ")}`);
const badTags = profile.violations.filter((v) => v.reason === "unknown_fact_tag");
check("俗称「巫恋组」归一为组合规范名", f1.tags.includes("combo:龙舌兰组"), f1.tags.join(" "));
check("俗写「裁缝 β」归一为技能规范名", f1.tags.includes("skill:裁缝·β"), f1.tags.join(" "));
check("没有标签被丢弃（unknown_fact_tag = 0）", badTags.length === 0, `${badTags.length} 条被丢弃：${badTags.map((v) => v.detail).join(",") || "无"}`);

section("阶段 3 · 第 12 天：按俗称检索记忆");

const byAlias = findFactsByTag(profile, "巫恋组", at(12), aliases);
const byCanonical = findFactsByTag(profile, "combo:龙舌兰组", at(12), aliases);
const byLayout = findFactsByTag(profile, "243", at(12), aliases);
say(12, "用户问『你还记得我说的那个组合吗』");
console.log(`  搜「巫恋组」→ ${byAlias.length} 条；搜「combo:龙舌兰组」→ ${byCanonical.length} 条；搜「243」→ ${byLayout.length} 条`);
check("用俗称能检索到（不需要知道规范名）", byAlias.length === 1, `${byAlias.length} 条`);
check("俗称与规范名检索到同一条", byAlias[0]?.id === byCanonical[0]?.id);
check("按布局号能检索到相关记忆", byLayout.length >= 1, `${byLayout.length} 条`);

section("阶段 4 · 第 20 天：建一个跨周计划");

const created = createProfilePlan(profile, {
  kind: "base",
  title: "把 243 换成 252",
  goal: "换布局后日产出不低于现在",
  expected: "两班倒、每天上 2 次",
  steps: ["确认 252 的干员够用", "停掉 243 的排班", "切换后观察三天产出"],
}, at(20));
say(20, "建计划「把 243 换成 252」，3 步");
const plan = "plan" in created ? created.plan : null;
check("计划创建成功且有 3 步", plan !== null && plan.steps.length === 3);

const doneStep = plan ? completePlanStep(profile, plan.id, 1, at(22)) : false;
say(22, "第 1 步完成");
check("第 1 步标记完成", doneStep === true);

section("阶段 5 · 第 35 天：第一次跨 30 天阈值");

renderProfileBrief(profile, at(35));
const t35 = factTier(f0, at(35));
const d35 = factDisplayText(f0, at(35));
say(35, "第一次归纳：原文变短");
console.log(`  层 ${t35}（权重 ${factTierWeight(t35)}）→ ${d35.length} 字：${d35}`);
check("第 0 天的事实进入第 2 层", t35 === 2, `层 ${t35}`);
check("显示文本被压缩到 30 字以内", d35.length <= 30, `${d35.length} 字`);
check("原文没有被改写（text 仍是全句）", f0.text.length > d35.length, `原文 ${f0.text.length} 字`);
check("第 2 层权重 = 0.6", factTierWeight(t35) === 0.6);

section("阶段 6 · 第 62 天：用户改口（能接受换班了）");

applyProfileUpdate(profile, {
  facts: [{ text: "现在能接受每天换班了，排班可以灵活些", tags: ["换班", "排班"] }],
}, at(62, 22), aliases);
say(62, "改口：从「不愿换班」变成「能接受换班」");
const brief62 = renderProfileBrief(profile, at(62));
console.log(`  改口后 brief：\n${brief62.text.split("\n").map((l) => `    ${l}`).join("\n")}`);
const oldRetired = Boolean(f0.supersededAt);
check("旧说法被退休或压制（不在 brief 里）",
  !brief62.text.includes("不喜欢每天换班") || oldRetired,
  oldRetired ? "写入时已退休" : "读时压制");
check("新说法进入 brief", brief62.text.includes("能接受每天换班"), "");

section("阶段 7 · 第 66 天：两段注入（近期 / 更早）");

const brief66 = renderProfileBrief(profile, at(66));
say(66, "检查注入结构");
const hasRecent = brief66.text.includes("关于这位用户（近 60 天）：");
const hasEarlier = brief66.text.includes("更早的印象（60 天以上");
console.log(`  近期段=${hasRecent} 更早段=${hasEarlier}`);
check("有「近 60 天」段", hasRecent);
check("有「更早的印象」段（旧记忆没有被丢掉）", hasEarlier);
check("更早段里带「与近期冲突时以近期为准」的声明", /以近期为准/.test(brief66.text));

section("阶段 8 · 第 62/75 天：计划停滞只提醒一次");

const livePlan = livePlans(profile)[0]!;
const stalled = planStalledDays(livePlan, at(75));
const brief75 = renderProfileBrief(profile, at(75));
say(75, "计划 53 天没推进（第 62 天已提醒过一次）");
const firstAsk = brief62.text.split("\n").find((l) => l.includes("没推进")) ?? "（无）";
const secondAsk = brief75.text.split("\n").find((l) => l.includes("没推进")) ?? "（无）";
console.log(`  首次：${firstAsk.trim()}`);
console.log(`  再次：${secondAsk.trim()}（停滞 ${stalled} 天）`);
check("停滞天数 > 14", stalled > 14, `${stalled} 天`);
check("首次提醒带「继续还是归档」的引导", firstAsk.includes("继续还是归档"), firstAsk.trim());
check("第二次只标「已经问过」，不重复追问", secondAsk.includes("不要重复追问"), secondAsk.trim());

section("阶段 9 · 第 75 天：第二次归纳（第 3 层）");

const t75 = factTier(f0, at(75));
const d75 = factDisplayText(f0, at(75));
say(75, "第二次归纳：≤20 字");
console.log(`  层 ${t75}（权重 ${factTierWeight(t75)}）→ ${d75.length} 字：${d75}`);
check("进入第 3 层", t75 === 3, `层 ${t75}`);
check("显示文本 ≤ 20 字", d75.length <= 20, `${d75.length} 字`);
check("第 3 层权重 = 0.35", factTierWeight(t75) === 0.35);

section("阶段 10 · 第 100 天：约束超期会被提示");

const brief100 = renderProfileBrief(profile, at(100));
say(100, "约束已 100 天未确认");
// 按条标注：哪条约束多少天前确认，而不是给全部约束一个整体时间。
const staleLine = brief100.text.split("\n").find((l) => /［\d+ 天前确认］/.test(l));
console.log(`  提示：${staleLine ?? "（无）"}`);
check("约束超 90 天后 brief 带时效提醒（按条标注）", Boolean(staleLine), staleLine ?? "缺失");
check("提醒里要求先确认条件是否还成立", /先问一句是否还成立/.test(staleLine ?? ""));

section("阶段 11 · 第 150 天：第三次归纳（第 4 层）");

const t150 = factTier(f0, at(150));
const d150 = factDisplayText(f0, at(150));
say(150, "第三次归纳：≤12 字");
console.log(`  层 ${t150}（权重 ${factTierWeight(t150)}）→ ${d150.length} 字：${d150}`);
check("进入第 4 层", t150 === 4, `层 ${t150}`);
check("显示文本 ≤ 12 字", d150.length <= 12, `${d150.length} 字`);

section("阶段 12 · 第 200 天：只剩一句概括，但仍在档案里");

const t200 = factTier(f0, at(200));
const d200 = factDisplayText(f0, at(200));
say(200, "第 4 层稳态：一句话，且可回溯原文");
console.log(`  层 ${t200}（权重 ${factTierWeight(t200)}）→ ${d200.length} 字：${d200}`);
check("第 4 层权重 = 0.2，**不为 0**（永不消失）", factTierWeight(t200) === 0.2);
check("原文仍然完好可回溯", f0.text === "不喜欢每天换班，因为上班时间不固定，经常赶不上第一班，宁可少一点产出");
check("记忆仍在 facts 里（未被删除）", profile.facts.some((f) => f.id === f0.id));

section("阶段 13 · 第 201 天：超配额是归档不是删除");

const before = profile.facts.length;
// 这里只测"超配额归档"。不用实体标签（如 resource:合成玉）：只有序号不同、实体相同的记录
// 会被"同一件事换说法"规则正确合并，那就测不到归档了。合并行为另见 core.test.ts。
for (let i = 0; i < 45; i += 1) {
  applyProfileUpdate(profile, {
    facts: [{ text: `第 ${i} 条日常记录：${["刷本顺手清体力", "今天只上线一次", "攒玉等限定", "练了两个精二"][i % 4]}`, tags: [["刷本"], ["习惯"], ["topic:economy"], ["精二"]][i % 4] }],
  }, at(201, 11 + (i % 10)), aliases);
}
const after = profile.facts.length;
const archived = profile.facts.filter((f) => f.archivedAt).length;
console.log(`  加 45 条：facts ${before} → ${after}（归档 ${archived} 条，删除 0 条）`);
check("条目只增不减（归档而非删除）", after >= before + 45, `${before} → ${after}`);
check("确实发生了归档（超 40 条可见上限）", archived > 0, `${archived} 条`);

section("阶段 14 · 标签守卫（本轮效果测试发现的回归）");

const guardCases: Array<[string, string | null]> = [
  ["combo:裁缝·β", null],          // 技能写进组合命名空间 → 必须拒绝，否则造出不存在的组合
  ["combo:随便编一个", null],
  ["combo:龙舌兰组", "combo:龙舌兰组"],  // 真组合照常可用
  ["skill:裁缝·β", "skill:裁缝·β"],
];
for (const [raw, want] of guardCases) {
  const got = normalizeProfileTag(raw, aliases);
  check(`${raw} → ${want ?? "拒绝"}`, got === want, String(got));
}
check("提示词不再教模型把技能写成 combo",
  !formatUserProfilePrompt({ text: "", conflict: null, changed: false, empty: true }).includes("combo:裁缝"),
  "prompt.ts 已改为 skill:裁缝·β");

section("阶段 15 · 最终档案概览");

const desc = describeUserProfile(profile, at(205));
console.log(`  偏好 ${desc.preferences.length} 条 / 事实 ${desc.facts.length} 条 / 计划 ${desc.plans.length} 条`);
console.log(`  标签索引：${(desc.memoryTags ?? []).join(" ")}`);
check("档案概览里带标签索引与主题分布", Array.isArray(desc.memoryTags) && desc.memoryTags.length > 0, `${(desc.memoryTags ?? []).length} 个`);

const finalBrief = renderProfileBrief(profile, at(205));
console.log(`\n  最终注入系统提示词的画像片段（${finalBrief.text.length} 字）：`);
console.log(formatUserProfilePrompt(finalBrief).split("\n").slice(-14).map((l) => `    ${l}`).join("\n"));

section("阶段 16 · 改口、否定与单值档位（本轮新增机制）");

// 16.1 单值档位：同组只能有一个成立
const sv = emptyUserProfile();
applyProfileUpdate(sv, { preferences: [{ id: "login_le2" }] }, at(0), aliases);
const svBefore = sv.tags.map((tag) => tag.id);
applyProfileUpdate(sv, { preferences: [{ id: "login_ge5" }] }, at(0), aliases);
const svAfter = sv.tags.map((tag) => tag.id);
console.log(`  档位组：${svBefore.join(",")} → ${svAfter.join(",")}`);
check("同组档位互斥：写新档位会移除旧档位",
  !sv.tags.some((tag) => tag.id === "login_le2") && sv.tags.some((tag) => tag.id === "login_ge5"),
  `${svBefore.join(",")} → ${svAfter.join(",")}`);

// 16.2 约束 vs 偏好：行为证据不能推翻，用户亲口的可以
const cc = emptyUserProfile();
applyProfileUpdate(cc, { constraints: { thirdPartyToolAllowed: false } }, at(0), aliases);
const byBehavior = applyProfileUpdate(cc, { preferences: [{ id: "tool_ok", evidence: "behavior" }] }, at(0), aliases);
check("行为证据不能推翻硬约束",
  byBehavior.saved.preferences.length === 0 && !cc.tags.some((tag) => tag.id === "tool_ok"),
  byBehavior.rejected[0] ?? "");
const byStated = applyProfileUpdate(cc, { preferences: [{ id: "tool_ok", evidence: "stated" }] }, at(1), aliases);
check("用户亲口改口：旧约束降级为「未确认」，偏好写入",
  byStated.saved.preferences.length === 1 && !("thirdPartyToolAllowed" in cc.constraints),
  byStated.saved.constraints.join(","));

// 16.3 原话否定：模型没调用工具也能校正
const ng = emptyUserProfile();
applyProfileUpdate(ng, { preferences: [{ id: "mainline" }] }, at(0), aliases);
const demoted = reconcileProfileWithUserText(ng, "我现在不推主线了，改打肉鸽", at(1));
console.log(`  否定降权：${demoted.join(",") || "（未触发）"}`);
check("用户说「不推主线了」→ 旧偏好被降权", demoted.length === 1, demoted.join(","));
check("降权后 brief 不再出现该偏好",
  !renderProfileBrief(ng, at(1)).text.includes("主线推进优先"));

const kept = reconcileProfileWithUserText(ng, "不是不想推主线，只是最近没空", at(2));
check("双重否定不误伤", kept.length === 0, kept.join(",") || "未触发");

// 16.4 显式删除
const rm = emptyUserProfile();
applyProfileUpdate(rm, { preferences: [{ id: "eff_max" }] }, at(0), aliases);
const removedOne = applyProfileUpdate(rm, { removePreferences: ["eff_max"] }, at(1), aliases);
check("removePreferences 能真正删掉已有偏好",
  removedOne.saved.removedPreferences.length === 1 && !rm.tags.some((tag) => tag.id === "eff_max"),
  removedOne.saved.removedPreferences.join(","));

section("时间轴回顾");
for (const item of timeline) console.log(`  D${String(item.day).padStart(3, "0")}  ${item.what}`);

console.log(`\n${"=".repeat(64)}`);
console.log(`  效果测试：${pass} 通过 / ${fail} 失败${fail ? `（失败 ${fail}）` : ""}`);
if (fail) {
  console.log("  失败项：");
  for (const name of failures) console.log(`   - ${name}`);
}
console.log(`${"=".repeat(64)}`);
process.exit(fail ? 1 : 0);
