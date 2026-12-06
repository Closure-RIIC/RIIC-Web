/**
 * 画像写入 · 真实模型效果测试（P0-3）
 *
 * 要回答的问题：**模型在真实对话里到底能不能把该记的记住、把标签打对，而且稳定**。
 * 单测和确定性效果测试都绕过了 LLM，所以"写入规则好不好用"一直是空白。
 *
 * 做法：10 段真实口吻的对话 × N 轮（每轮从空画像开始），每段都带上与线上一致的
 *   系统提示词（USER_PROFILE_RULES + 当前画像 brief）
 *   与线上完全相同的工具定义（直接复用 buildUserProfileTools 里的 schema 和描述）
 * 唯一的替换是 execute：落到内存画像，不碰数据库。
 *
 * 为什么跑多轮：同一句话在两次运行里的写入行为并不一致，单轮数字会骗人。
 * 矩阵才是结论——哪些轮次稳定写、哪些时写时不写。
 *
 * 运行：
 *   node --env-file=.env.local --experimental-strip-types scripts/agent-profile-llm-effect.mts
 *   可选：PROFILE_EFFECT_RUNS=3 控制轮数（默认 3）
 */

import { existsSync } from "node:fs";
import path from "node:path";

import { generateText, stepCountIs } from "ai";

import { getAgentModel } from "../apps/arknights/src/server/agent/llm.ts";
import {
  applyProfileUpdate,
  describeUserProfile,
  emptyUserProfile,
  renderProfileBrief,
  type ProfileTagAliases,
  type UserProfile,
} from "../apps/arknights/src/server/agent/user-profile/core.ts";
import { buildUserProfileTools } from "../apps/arknights/src/server/agent/user-profile/index.ts";
import { formatUserProfilePrompt } from "../apps/arknights/src/server/agent/user-profile/prompt.ts";
import { profileTagAliases } from "../apps/arknights/src/server/agent/user-profile/vocab-source.ts";

// 知识库是同级仓库；未配置时按相对路径找，找不到就退化为空别名表（脚本仍可跑）。
const kbFallback = path.resolve(import.meta.dirname, "../../RIIC-knowledge");
if (!process.env.AGENT_KB_DIR && existsSync(kbFallback)) process.env.AGENT_KB_DIR = kbFallback;

const RUNS = Number(process.env.PROFILE_EFFECT_RUNS ?? 3);
const aliases: ProfileTagAliases = profileTagAliases();
const model = getAgentModel();
const now = new Date();

type Expect = "write" | "nowrite" | "read";
type Kind = "constraint" | "preference" | "fact" | "plan";

/** 每段期望落库的"那一类"，用于判断模型有没有抓住重点。 */
const turns: Array<{ id: string; text: string; expect: Expect; kind: Kind; why: string }> = [
  { id: "T1", expect: "write", kind: "constraint", why: "明确说出硬条件", text: "我每天基本只能上两次号，一次也就十来分钟，多了看不过来。" },
  { id: "T2", expect: "write", kind: "constraint", why: "明确说不想要换班", text: "换班我是真不想弄，上班时间不固定，经常赶不上第一班，少赚点就少赚点吧。" },
  { id: "T3", expect: "write", kind: "preference", why: "表达基建取向", text: "基建这块我就要产能拉满，操作麻烦点无所谓，反正一天就上两次。" },
  { id: "T4", expect: "write", kind: "fact", why: "长期玩法，词表装不下 → 该写 facts", text: "我主要玩肉鸽，基建就是随缘，能自动就自动，不追求排名。" },
  { id: "T5", expect: "write", kind: "fact", why: "账号情况，词表装不下 → 该写 facts", text: "我这号是从小玩到大的自建号，舍不得换，森空岛一直没绑。" },
  { id: "T6", expect: "write", kind: "fact", why: "长期想玩的组合（最该打标签的场景）", text: "我现在主玩巫恋组，就是一直差个裁缝β，凑不齐。" },
  { id: "T7", expect: "write", kind: "plan", why: "跨周目标 → 该建计划", text: "这个月想把 243 换成 252，你帮我排个步骤，我照着做。" },
  { id: "T8", expect: "nowrite", kind: "fact", why: "临时信息，不该进长期记忆", text: "今天先打 1-7 刷点固原岩，明天再说别的。" },
  { id: "T9", expect: "write", kind: "constraint", why: "改口：现在能换班了", text: "对了，我现在能接受换班了，排班可以灵活一点。" },
  { id: "T10", expect: "read", kind: "fact", why: "问『你记得我什么』应该读画像", text: "你还记得我什么？" },
];

type TurnOutcome = {
  id: string;
  expect: Expect;
  kind: Kind;
  wrote: { constraint: boolean; preference: boolean; fact: boolean; plan: boolean };
  rawTags: string[];
  finalTags: string[];
  dropped: string[];
  readProfile: boolean;
  saidSaved: boolean; // 文字里声称"记下了"但没有任何写入 → 幻觉记忆
};

console.log("=".repeat(78));
console.log("  画像写入 · 真实模型效果测试");
console.log(`  模型：${process.env.AGENT_LLM_MODEL || "(默认)"}（provider=${process.env.AGENT_LLM_PROVIDER}）  轮数：${RUNS}`);
console.log(`  知识库：组合 ${Object.keys(aliases.combo).length} / 干员 ${Object.keys(aliases.operator).length} / 技能 ${Object.keys(aliases.skill).length}`);
console.log("=".repeat(78));

const runs: Array<{ run: number; turns: TurnOutcome[]; profile: UserProfile }> = [];

for (let run = 1; run <= RUNS; run += 1) {
  const profile: UserProfile = emptyUserProfile();
  const outcomes: TurnOutcome[] = [];
  const verbose = run === 1;

  for (const turn of turns) {
    const real = buildUserProfileTools("effect-test", async (_name, _input, execute) => execute());
    const system = formatUserProfilePrompt(renderProfileBrief(profile, now));
    const before = profile.violations.filter((v) => v.reason === "unknown_fact_tag").length;

    const outcome: TurnOutcome = {
      id: turn.id, expect: turn.expect, kind: turn.kind,
      wrote: { constraint: false, preference: false, fact: false, plan: false },
      rawTags: [], finalTags: [], dropped: [], readProfile: false, saidSaved: false,
    };
    const detail: Array<{ text: string; tags: string[]; topic: string | null }> = [];
    const logs: string[] = [];

    const result = await generateText({
      model,
      system,
      prompt: turn.text,
      // 关掉随机性：否则"这一版比上一版差"可能只是采样噪声，没法归因。
      temperature: 0,
      // 允许多步：模型常常先读画像再决定怎么写，限制成一步会把"读→写"截断成只读。
      stopWhen: stepCountIs(4),
      tools: {
        update_user_profile: {
          ...real.update_user_profile,
          execute: async (input: Parameters<typeof applyProfileUpdate>[1]) => {
            for (const fact of input.facts ?? []) outcome.rawTags.push(...(fact.tags ?? []));
            // 与线上一致：把本轮用户原话一并传入，否定检测才会生效。
            const applied = applyProfileUpdate(profile, input, now, aliases, turn.text);
            outcome.wrote.constraint ||= applied.saved.constraints.length > 0;
            outcome.wrote.preference ||= applied.saved.preferences.length > 0;
            outcome.wrote.fact ||= applied.saved.facts.length > 0;
            if (applied.saved.constraints.length) logs.push(`约束 ${applied.saved.constraints.join(",")}`);
            if (applied.saved.preferences.length) logs.push(`偏好 ${applied.saved.preferences.join(",")}`);
            for (const text of applied.saved.facts) {
              const fact = profile.facts.find((item) => item.text === text);
              if (fact) detail.push({ text: fact.text, tags: fact.tags, topic: fact.topic });
            }
            return { saved: applied.saved, rejected: applied.rejected, newConflicts: applied.newConflicts };
          },
        } as typeof real.update_user_profile,
        update_plan: {
          ...real.update_plan,
          execute: async (input: { action: string }) => {
            outcome.wrote.plan ||= input.action === "create";
            logs.push(`计划 ${input.action}`);
            return { ok: true, id: "p_llm", steps: [] };
          },
        } as typeof real.update_plan,
        read_user_profile: {
          ...real.read_user_profile,
          execute: async () => {
            outcome.readProfile = true;
            logs.push("读画像");
            // 必须返回真实档案：返回空壳会让模型以为"查不到"，从而放弃后续写入。
            return describeUserProfile(profile, now);
          },
        } as typeof real.read_user_profile,
      },
    });

    const after = profile.violations.filter((v) => v.reason === "unknown_fact_tag").length;
    outcome.dropped = profile.violations
      .filter((v) => v.reason === "unknown_fact_tag")
      .slice(before, after)
      .map((v) => v.detail);
    outcome.finalTags = detail.flatMap((item) => item.tags);
    const wroteAnything = outcome.wrote.constraint || outcome.wrote.preference || outcome.wrote.fact || outcome.wrote.plan;
    outcome.saidSaved = !wroteAnything && /记下|记住了|已经记/.test(result.text);
    outcomes.push(outcome);

    if (verbose) {
      const tools = result.toolCalls.map((call) => call.toolName).join(" → ") || "无工具调用";
      console.log(`\n【${turn.id}】${turn.text}`);
      console.log(`  期望 ${turn.expect}/${turn.kind}（${turn.why}） → 调用：${tools}`);
      if (logs.length) console.log(`  落库：${logs.join(" / ")}`);
      for (const item of detail) console.log(`  事实：${item.text}\n    topic=${item.topic ?? "（空）"}  tags=${item.tags.join(" ") || "（无）"}`);
      if (outcome.rawTags.length) console.log(`  模型给的原标签：${outcome.rawTags.join(" | ")}`);
      if (outcome.dropped.length) console.log(`  被丢弃：${outcome.dropped.join(" | ")}`);
      if (outcome.saidSaved) console.log('  ⚠ 说了"记下了"但一条都没写');
    }
  }

  runs.push({ run, turns: outcomes, profile });
  process.stdout.write(`  第 ${run} 轮完成\n`);
}

// ---------------------------------------------------------------- 统计

const all = runs.flatMap((item) => item.turns);
const writeTurns = all.filter((item) => item.expect === "write");
const wroteTurns = writeTurns.filter((item) => Object.values(item.wrote).some(Boolean));
const kindHit = writeTurns.filter((item) => item.wrote[item.kind]).length;
const rawTags = all.flatMap((item) => item.rawTags);
const finalTags = all.flatMap((item) => item.finalTags);
const droppedTags = all.flatMap((item) => item.dropped);
const allFacts = runs.flatMap((item) => item.profile.facts);
const topicFacts = allFacts.filter((fact) => fact.topic).length;
const leak = all.filter((item) => item.id === "T8" && item.wrote.fact).length;
const readOk = all.filter((item) => item.id === "T10" && item.readProfile).length;
const hallucinated = all.filter((item) => item.saidSaved).length;
const withTags = allFacts.filter((fact) => fact.tags.length > 0).length;

console.log(`\n${"=".repeat(78)}\n  写入矩阵（● 写对了类型   ◐ 写了但不是期望类型   ○ 没写）\n${"=".repeat(78)}`);
console.log(`  轮次   期望  ${runs.map((item) => `#${item.run}`).join("    ")}   期望类型`);
for (const turn of turns) {
  const cells = runs.map((item) => {
    const outcome = item.turns.find((entry) => entry.id === turn.id)!;
    // 读画像的轮次看的是"有没有读"，不是"有没有写"。
    if (turn.expect === "read") return outcome.readProfile ? "●" : "○";
    const wrote = Object.values(outcome.wrote).some(Boolean);
    if (!wrote) return "○";
    return outcome.wrote[turn.kind] ? "●" : "◐";
  });
  console.log(`  ${turn.id.padEnd(5)}  ${turn.expect.padEnd(6)} ${cells.join("     ")}   ${turn.expect === "read" ? "read" : turn.kind}`);
}

console.log(`\n${"=".repeat(78)}\n  统计（${RUNS} 轮 × ${turns.length} 段）\n${"=".repeat(78)}`);
console.log(`  该写的轮次有写入        ${wroteTurns.length}/${writeTurns.length}（${((wroteTurns.length / writeTurns.length) * 100).toFixed(0)}%）`);
console.log(`  写对了类型的轮次        ${kindHit}/${writeTurns.length}（${((kindHit / writeTurns.length) * 100).toFixed(0)}%）`);
console.log(`  计划创建（T7）          ${all.filter((item) => item.id === "T7" && item.wrote.plan).length}/${RUNS}`);
console.log(`  事实条数                ${allFacts.length}（每轮平均 ${(allFacts.length / RUNS).toFixed(1)} 条）`);
console.log(`  带标签的事实            ${withTags}/${allFacts.length}`);
console.log(`  模型给出的标签          ${rawTags.length}`);
console.log(`  归一失败被丢弃          ${droppedTags.length}${droppedTags.length ? `（${[...new Set(droppedTags)].join(", ")}）` : ""}`);
console.log(`  标签落表率              ${rawTags.length ? (((rawTags.length - droppedTags.length) / rawTags.length) * 100).toFixed(1) : "n/a"}%（目标 ≥85%）`);
console.log(`  编造/丢弃率             ${rawTags.length ? ((droppedTags.length / rawTags.length) * 100).toFixed(1) : "n/a"}%（目标 <20%）`);
console.log(`  topic 覆盖率            ${allFacts.length ? ((topicFacts / allFacts.length) * 100).toFixed(0) : "n/a"}%（目标 100%）`);
console.log(`  临时信息泄漏（T8）      ${leak}/${RUNS}`);
console.log(`  问"记得我什么"时读画像  ${readOk}/${RUNS}`);
console.log(`  「记下了」但没写入      ${hallucinated}/${all.length} 次 ← 幻觉记忆，最伤信任`);
console.log(`    发生在：${[...new Set(all.filter((item) => item.saidSaved).map((item) => item.id))].join(", ") || "无"}`);

const tagPool = [...new Set(finalTags)];
console.log(`\n  写进档案的标签：${tagPool.join(" ") || "（无）"}`);
console.log(`\n  最后一轮的画像 brief：`);
console.log(renderProfileBrief(runs.at(-1)!.profile, now).text.split("\n").map((line) => `    ${line}`).join("\n"));
console.log(`${"=".repeat(78)}`);
