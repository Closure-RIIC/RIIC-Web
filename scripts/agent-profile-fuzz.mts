/**
 * 画像核心 · 随机压力测试（确定性，不调 LLM）
 *
 * 300 份画像 × 400 步随机操作（写约束/偏好/事实、删除、澄清、原话校正、计划、渲染、序列化往返），
 * 每一步之后检查不变量：配额、计数自洽、偏好不与硬约束相反、待澄清项不引用已消失的偏好、
 * 计划上限、normalize 幂等、brief 不泄漏内部字段。
 *
 * 运行：node --experimental-strip-types scripts/agent-profile-fuzz.mts
 * 可选：SEED=7 PROFILES=300 OPS=400
 */
import assert from "node:assert/strict";
import {
  PROFILE_CONSTRAINT_KEYS, PROFILE_EXCLUSIVE_PAIRS, PROFILE_LIMITS, PROFILE_SINGLE_VALUE_GROUPS, PROFILE_TAG_IDS, PROFILE_VOCAB,
  applyProfileUpdate, completePlanStep, createProfilePlan, describeUserProfile, effectiveTagScore, emptyUserProfile,
  normalizeUserProfile, reconcileProfileWithUserText, renderProfileBrief, setPlanStatus, type UserProfile,
} from "../apps/arknights/src/server/agent/user-profile/core.ts";

let seed = Number(process.env.SEED ?? 20261113);
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const DAY = 86_400_000;
const TEXTS = ["我现在不推主线了", "不怎么玩肉鸽了", "我不碎石了", "主线我已经不推了", "不再攒玉", "我主要推主线", "不是不想推主线", "低操作我不要了", "极限产能不追了", "今天天气不错", "肉鸽我放弃了，收菜也不干了"];
const FACTS = ["主要玩肉鸽，基建随缘", "不喜欢每天换班", "喜欢每天换班", "只用手机玩", "巫恋组还差裁缝β", "日产 42000 龙门币", "很".repeat(70), "喜欢凌晨上线收菜", "不喜欢凌晨上线收菜", "最近在练银灰", "贸易站一直凑不齐人", "偏爱 243 布局的节奏", "想把基建盘活", "x"];
const VALUES: Record<string, unknown[]> = {
  dailyLoginMax: [1, 2, 3, 4, 5, 8, 10, 0, 999, "2", true], sessionMinutes: [5, 10, 30, 120, 1, 500], shiftChangeAllowed: [true, false, "maybe"],
  thirdPartyToolAllowed: [true, false], device: ["pc", "mobile", "both", "toaster"], sanityPotionAllowed: [true, false], droneAllowed: [true, false], mustKeepMood: [true, false],
};
const groupOf = (id: string) => Object.entries(PROFILE_VOCAB).find(([, v]) => id in v)![0];
const contradicts = (c: UserProfile["constraints"]): string[] => {
  const out: string[] = [];
  const n = c.dailyLoginMax as number | undefined;
  if (n !== undefined) out.push(...(n <= 2 ? ["login_3_4", "login_ge5"] : n <= 4 ? ["login_le2", "login_ge5"] : ["login_le2", "login_3_4"]));
  if (c.shiftChangeAllowed !== undefined) out.push(c.shiftChangeAllowed ? "no_shift_change" : "shift_ok");
  if (c.thirdPartyToolAllowed !== undefined) out.push(c.thirdPartyToolAllowed ? "official_only" : "tool_ok");
  if (c.sanityPotionAllowed === false) out.push("potion_daily");
  if (c.droneAllowed === false) out.push("drone_active");
  if (c.mustKeepMood === false) out.push("mood_strict");
  return out;
};

const PROFILES = Number(process.env.PROFILES ?? 300), OPS = Number(process.env.OPS ?? 400);
const stats = { ops: 0, saved: 0, rejected: 0, conflicts: 0, resolved: 0, maxJson: 0, maxBrief: 0, maxTags: 0, maxFacts: 0, plans: 0, demotedByText: 0 };
const started = Date.now();
let last = "";
try {
  for (let p = 0; p < PROFILES; p += 1) {
    let profile = emptyUserProfile();
    let now = new Date("2026-01-01T00:00:00Z");
    for (let i = 0; i < OPS; i += 1) {
      now = new Date(now.getTime() + Math.floor(rnd() * rnd() * 20 * DAY));
      const kind = rnd();
      last = `profile ${p} op ${i} `;
      if (kind < 0.55) {
        const input: Parameters<typeof applyProfileUpdate>[1] = {};
        if (rnd() < 0.35) { const key = rnd() < 0.05 ? "bogus" : pick(PROFILE_CONSTRAINT_KEYS); input.constraints = { [key]: pick(VALUES[key] ?? [1]) }; }
        if (rnd() < 0.1) input.clearConstraints = [pick(PROFILE_CONSTRAINT_KEYS)];
        if (rnd() < 0.7) input.preferences = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => ({ id: rnd() < 0.03 ? "made_up" : pick(PROFILE_TAG_IDS), evidence: rnd() < 0.45 ? "behavior" as const : "stated" as const }));
        if (rnd() < 0.15) input.removePreferences = [pick(PROFILE_TAG_IDS)];
        if (rnd() < 0.3) input.facts = [{ text: pick(FACTS), tags: rnd() < 0.5 ? ["243", "贸易站", "瞎编的", "pref:eff_lowop"] : undefined }];
        if (rnd() < 0.08) input.retireFacts = [pick(FACTS)];
        const open = profile.conflicts.find((c) => !c.resolution);
        if (open && rnd() < 0.4) input.resolveConflict = { id: rnd() < 0.5 ? open.id : undefined, keep: rnd() < 0.8 ? pick([open.stated, open.behavior]) : pick(PROFILE_TAG_IDS) };
        const userText = rnd() < 0.3 ? pick(TEXTS) : "";
        last += JSON.stringify(input);
        const statedIds = (input.preferences ?? []).filter((x) => x.evidence === "stated").map((x) => x.id);
        const r = applyProfileUpdate(profile, input, now, undefined, userText);
        stats.saved += r.saved.preferences.length + r.saved.constraints.length + r.saved.facts.length + r.saved.removedPreferences.length;
        stats.rejected += r.rejected.length; stats.conflicts += r.newConflicts.length; if (r.saved.conflictResolved) stats.resolved += 1;
        // 最后一个生效的自述：同档位组不并存、互斥侧退出注入
        const lastStated = [...statedIds].reverse().find((id) => profile.tags.some((t) => t.id === id) && !(input.removePreferences ?? []).includes(id));
        if (lastStated && statedIds.filter((id) => PROFILE_SINGLE_VALUE_GROUPS.some((g) => g.includes(id) && g.includes(lastStated))).at(-1) === lastStated) {
          for (const g of PROFILE_SINGLE_VALUE_GROUPS) if (g.includes(lastStated)) for (const o of g) if (o !== lastStated && !(input.preferences ?? []).some((x) => x.id === o)) assert.ok(!profile.tags.some((t) => t.id === o), `single-value group keeps ${o} next to ${lastStated}`);
        }
      } else if (kind < 0.7) {
        const text = pick(TEXTS); last += "reconcile " + text;
        stats.demotedByText += reconcileProfileWithUserText(profile, text, now).length;
      } else if (kind < 0.8) {
        last += "plan";
        const created = createProfilePlan(profile, { kind: pick(["base", "roster", "farm", "economy", "bad"]) as never, title: pick(["换 252", "", "练两个精二", "很".repeat(40)]), goal: pick(["月底前完成", ""]), steps: pick([["拆 243", "建 252"], [], ["a", "b", "c", "d", "e", "f", "g"]]) }, now);
        if ("plan" in created) stats.plans += 1;
        if (profile.plans.length && rnd() < 0.6) completePlanStep(profile, pick(profile.plans).id, 1 + Math.floor(rnd() * 6), now);
        if (profile.plans.length && rnd() < 0.3) setPlanStatus(profile, pick(profile.plans).id, pick(["active", "paused", "done", "abandoned"]), now);
      } else if (kind < 0.9) {
        last += "brief"; const b = renderProfileBrief(profile, now);
        stats.maxBrief = Math.max(stats.maxBrief, b.text.length);
        assert.doesNotMatch(b.text, /statedHits|inferredHits|"score"|supersed|undefined|NaN|\[object/);
        describeUserProfile(profile, now);
      } else {
        last += "roundtrip";
        const stored = JSON.parse(JSON.stringify(profile));
        const once = normalizeUserProfile(stored);
        assert.deepEqual(normalizeUserProfile(JSON.parse(JSON.stringify(once))), once, "normalize must be idempotent");
        profile = once;
      }
      stats.ops += 1;
      // ---- 每步都成立的不变量
      assert.ok(profile.tags.length <= PROFILE_LIMITS.globalCap, "global tag cap");
      const per = new Map<string, number>();
      for (const t of profile.tags) { per.set(groupOf(t.id), (per.get(groupOf(t.id)) ?? 0) + 1); assert.ok(Number.isFinite(t.score) && t.score >= 0 && Number.isInteger(t.hits) && t.statedHits + t.inferredHits === t.hits, `tag counters ${JSON.stringify(t)}`); }
      for (const [g, n] of per) assert.ok(n <= PROFILE_LIMITS.groupCap, `group cap ${g}`);
      assert.equal(new Set(profile.tags.map((t) => t.id)).size, profile.tags.length, "duplicate tag");
      for (const id of contradicts(profile.constraints)) assert.ok(!profile.tags.some((t) => t.id === id), `tag ${id} contradicts constraints ${JSON.stringify(profile.constraints)}`);
      for (const c of profile.conflicts) if (!c.resolution) assert.ok(profile.tags.some((t) => t.id === c.stated) && profile.tags.some((t) => t.id === c.behavior), `open conflict ${c.id} references a missing tag`);
      for (const key of Object.keys(profile.constraints)) assert.ok((PROFILE_CONSTRAINT_KEYS as string[]).includes(key));
      assert.ok(profile.plans.filter((x) => x.status === "active" || x.status === "paused").length <= PROFILE_LIMITS.planActiveCap, "active plan cap");
      assert.ok(profile.plans.length <= PROFILE_LIMITS.planTotalCap, "plan total cap");
      assert.ok(profile.violations.length <= PROFILE_LIMITS.violationCap);
      for (const f of profile.facts) assert.ok(f.text.length <= PROFILE_LIMITS.factMaxLength && !/\d{3,}/.test(f.text.replace(/(?<!\d)(243|252|153|333|342)(?!\d)/g, "")), `bad fact ${f.text}`);
      stats.maxTags = Math.max(stats.maxTags, profile.tags.length); stats.maxFacts = Math.max(stats.maxFacts, profile.facts.length);
      if (i % 50 === 0) stats.maxJson = Math.max(stats.maxJson, JSON.stringify(profile).length);
    }
    const final = renderProfileBrief(profile, now);
    // 注入的偏好里，互斥对不同时以"自述为主"出现的检查留给冲突机制；这里只验可渲染
    assert.ok(final.text.length > 0);
    void effectiveTagScore; void PROFILE_EXCLUSIVE_PAIRS;
  }
  const ms = Date.now() - started;
  console.log("FUZZ OK", JSON.stringify({ ...stats, ms, opsPerSec: Math.round(stats.ops / (ms / 1000)) }));
} catch (error) {
  console.log("FUZZ FAIL at", last.slice(0, 600)); console.log(String((error as Error).message).slice(0, 600)); process.exitCode = 1;
}
