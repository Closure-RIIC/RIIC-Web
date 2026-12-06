import assert from "node:assert/strict";
import test from "node:test";

import {
  EMPTY_TAG_ALIASES,
  PROFILE_TAG_NAMESPACES,
  PROFILE_EXCLUSIVE_PAIRS,
  PROFILE_LIMITS,
  PROFILE_SCHEMA_VERSION,
  PROFILE_TAG_IDS,
  PROFILE_TAG_KEYWORDS,
  PROFILE_VOCAB,
  acceptableGist,
  addProfileFact,
  applyProfileUpdate,
  deleteProfileItem,
  listProfileItems,
  clearProfileConstraint,
  completePlanStep,
  consolidateProfileFacts,
  createProfilePlan,
  describeUserProfile,
  detectProfileConflicts,
  effectiveTagScore,
  emptyUserProfile,
  autoProfileTags,
  factDisplayText,
  factTier,
  factTierWeight,
  findFactsByTag,
  normalizeProfileTag,
  resolveProfileTags,
  hitProfileTag,
  livePlans,
  liveProfileFacts,
  negatedPreferencesInText,
  normalizeUserProfile,
  reconcileProfileWithUserText,
  sameSubjectFacts,
  searchProfileFacts,
  profileFactRelation,
  renderProfileBrief,
  resolveProfileConflict,
  setPlanStatus,
  setProfileConstraint,
  suppressContradictedFacts,
  visibleFacts,
  type ProfileFact,
} from "./core.ts";
import { USER_PROFILE_RULES, formatUserProfilePrompt } from "./prompt.ts";

const T0 = new Date("2026-11-11T08:00:00Z");
const days = (n: number) => new Date(T0.getTime() + n * 86_400_000);

test("constraints accept only documented values and record rejections", () => {
  const profile = emptyUserProfile();
  for (const [key, value] of [["dailyLoginMax", 999], ["dailyLoginMax", true], ["sessionMinutes", 1], ["device", "toaster"], ["shiftChangeAllowed", "maybe"], ["unknownKey", 1]] as const) {
    assert.equal(setProfileConstraint(profile, key, value, T0), false, `${key}=${String(value)}`);
  }
  assert.deepEqual(profile.constraints, {});
  assert.equal(profile.violations.length, 6);
  assert.equal(setProfileConstraint(profile, "dailyLoginMax", 2, T0), true);
  assert.equal(setProfileConstraint(profile, "device", "pc", T0), true);
  assert.deepEqual(profile.constraints, { dailyLoginMax: 2, device: "pc" });
});

test("repeated tag hits add evidence instead of new entries, and unknown ids are dropped", () => {
  const profile = emptyUserProfile();
  for (let i = 0; i < 3; i += 1) hitProfileTag(profile, "no_shift_change", "stated", T0);
  assert.equal(profile.tags.length, 1);
  assert.equal(profile.tags[0].hits, 3);
  assert.equal(hitProfileTag(profile, "not_a_real_tag", "stated", T0), null);
  assert.equal(profile.tags.length, 1);
  assert.equal(profile.violations.at(-1)?.reason, "unknown_tag");
});

test("tag scores decay weekly and eviction keeps the strongest tags within caps", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "mainline", "stated", T0);
  assert.ok(Math.abs(effectiveTagScore(profile.tags[0], days(7)) - PROFILE_LIMITS.decayPerWeek) < 1e-9);
  // 行为证据：不触发"自述互斥"的移除与降权，这里只验配额。
  for (const id of PROFILE_TAG_IDS) hitProfileTag(profile, id, "behavior", T0);
  assert.ok(profile.tags.length <= PROFILE_LIMITS.globalCap, `${profile.tags.length} tags`);
  for (const [group, vocab] of Object.entries(PROFILE_VOCAB)) {
    const count = profile.tags.filter((tag) => tag.id in vocab).length;
    assert.ok(count <= PROFILE_LIMITS.groupCap, `${group} has ${count}`);
  }
  // mainline was hit twice, so it outranks single-hit tags and must survive eviction.
  assert.ok(profile.tags.some((tag) => tag.id === "mainline"));
});

test("a preference stated once stays in the brief until it decays (not filtered at birth)", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "originite_keep", "stated", T0);
  assert.match(renderProfileBrief(profile, new Date(T0.getTime() + 60_000)).text, /绝不碎石/);
  assert.doesNotMatch(renderProfileBrief(profile, days(7 * 5)).text, /绝不碎石/);
});

test("facts: same thing adds evidence, a negated restatement retires the old fact", () => {
  const profile = emptyUserProfile();
  const a = addProfileFact(profile, "不喜欢每天换班，觉得麻烦", "stated", T0)!;
  const b = addProfileFact(profile, "不喜欢每天换班", "stated", T0)!;
  assert.equal(a, b);
  assert.equal(a.hits, 2);

  const old = addProfileFact(profile, "不喜欢肉鸽", "stated", T0)!;
  const fresh = addProfileFact(profile, "喜欢肉鸽", "stated", days(1))!;
  assert.equal(old.hits, 1, "the opposite statement must not add evidence to the old fact");
  assert.equal(old.supersededBy, fresh.id);
  assert.ok(liveProfileFacts(profile).includes(fresh));
  assert.ok(profile.facts.includes(old), "retired facts stay on file");

  addProfileFact(profile, "玩", "stated", T0);
  addProfileFact(profile, "只玩肉鸽", "stated", T0);
  const live = liveProfileFacts(profile).map((fact) => fact.text);
  assert.ok(live.includes("玩") && live.includes("只玩肉鸽"), "short facts must not swallow others");
  assert.equal(profileFactRelation("特别想推主线", "想推主线"), "same");
});

test("facts reject numbers and over-long text", () => {
  const profile = emptyUserProfile();
  assert.equal(addProfileFact(profile, "日产出 42000 龙门币", "stated", T0), null);
  assert.equal(addProfileFact(profile, "贸易站效率 35%", "stated", T0), null);
  assert.equal(addProfileFact(profile, "很".repeat(61), "stated", T0), null);
  assert.deepEqual(profile.violations.map((item) => item.reason), ["numeric_fact", "numeric_fact", "fact_too_long"]);
});

test("stated vs behavior conflicts are detected once, asked once per window, and resolved by keeping one side", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "eff_max", "stated", T0);
  for (let i = 0; i < 3; i += 1) hitProfileTag(profile, "eff_lowop", "behavior", T0);
  const found = detectProfileConflicts(profile, T0);
  assert.equal(found.length, 1);
  assert.equal(detectProfileConflicts(profile, days(1)).length, 0, "no duplicate open conflict");

  const first = renderProfileBrief(profile, T0);
  assert.equal(first.conflict?.mode, "ask");
  assert.equal(first.changed, true);
  const followUp = renderProfileBrief(profile, new Date(T0.getTime() + 10 * 60_000));
  assert.equal(followUp.conflict?.mode, "awaiting", "the next turn still sees the id so the answer can be recorded");
  assert.equal(followUp.changed, false);
  assert.equal(renderProfileBrief(profile, days(3)).conflict, null, "not re-asked within 14 days");
  assert.equal(renderProfileBrief(profile, days(15)).conflict?.mode, "ask");

  const now = days(15);
  assert.equal(resolveProfileConflict(profile, found[0].id, "mainline", now), false, "keep must be one side of the conflict");
  assert.equal(resolveProfileConflict(profile, found[0].id, "eff_lowop", now), true);
  assert.ok(profile.tags.some((tag) => tag.id === "eff_lowop"));
  assert.ok(!profile.tags.some((tag) => tag.id === "eff_max"), "the side the user rejected is removed");
  assert.equal(profile.conflicts[0].resolution, "behavior");
  assert.equal(detectProfileConflicts(profile, now).length, 0, "a resolved conflict is not re-detected");
  assert.equal(resolveProfileConflict(profile, found[0].id, "eff_lowop", now), false);
});

test("stated evidence scores slightly higher than behavior evidence", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "mainline", "stated", T0);
  hitProfileTag(profile, "rogue", "behavior", T0);
  const score = (id: string) => effectiveTagScore(profile.tags.find((tag) => tag.id === id)!, T0);
  assert.equal(score("mainline"), PROFILE_LIMITS.statedHitScore);
  assert.equal(score("rogue"), PROFILE_LIMITS.behaviorHitScore);
  assert.ok(score("mainline") > score("rogue") && score("rogue") >= 0.7 * score("mainline"), "only slightly higher");
  assert.equal(profile.tags.find((tag) => tag.id === "rogue")!.inferredHits, 1, "evidence counts stay whole");
});

test("a new statement demotes its exclusive opposite and replaces other values of a single-value group", () => {
  const profile = emptyUserProfile();
  for (let i = 0; i < 3; i += 1) hitProfileTag(profile, "originite_keep", "stated", T0);
  hitProfileTag(profile, "originite_use", "stated", days(1));
  const score = (id: string) => effectiveTagScore(profile.tags.find((tag) => tag.id === id)!, days(1));
  assert.ok(score("originite_use") > score("originite_keep"), "the latest statement wins even against three older ones");
  assert.ok(score("originite_keep") < PROFILE_LIMITS.briefMinScore);
  assert.ok(profile.tags.some((tag) => tag.id === "originite_keep"), "demoted, still on file");
  assert.doesNotMatch(renderProfileBrief(profile, days(1)).text, /绝不碎石/);

  hitProfileTag(profile, "login_le2", "stated", T0);
  hitProfileTag(profile, "layout_243", "stated", T0);
  hitProfileTag(profile, "login_3_4", "stated", days(1));
  hitProfileTag(profile, "layout_252", "stated", days(1));
  const ids = profile.tags.map((tag) => tag.id);
  assert.ok(ids.includes("login_3_4") && !ids.includes("login_le2"), "numeric tiers are replaced, not kept side by side");
  assert.ok(ids.includes("layout_252") && !ids.includes("layout_243"));

  // 行为证据不移除也不降权：说与做要并存才能被冲突检测发现。
  hitProfileTag(profile, "login_ge5", "behavior", days(2));
  assert.ok(profile.tags.some((tag) => tag.id === "login_3_4"));
});

test("changing a constraint removes preferences that say the opposite", () => {
  const profile = emptyUserProfile();
  for (const id of ["login_le2", "no_shift_change", "official_only", "potion_daily"]) hitProfileTag(profile, id, "stated", T0);
  applyProfileUpdate(profile, { constraints: { dailyLoginMax: 5, shiftChangeAllowed: true, thirdPartyToolAllowed: true, sanityPotionAllowed: false } }, days(1));
  assert.deepEqual(profile.tags.map((tag) => tag.id), []);
  hitProfileTag(profile, "login_ge5", "stated", days(1));
  applyProfileUpdate(profile, { constraints: { dailyLoginMax: 5 } }, days(2));
  assert.ok(profile.tags.some((tag) => tag.id === "login_ge5"), "a preference that agrees with the constraint stays");
});

test("loading an old profile drops preferences that contradict its confirmed constraints", () => {
  const stored = emptyUserProfile();
  stored.constraints = { shiftChangeAllowed: true, dailyLoginMax: 2 };
  const at = T0.toISOString();
  stored.tags = ["no_shift_change", "shift_ok", "login_3_4", "login_le2"].map((id) => ({ id, score: 1, hits: 1, statedHits: 1, inferredHits: 0, at }));
  assert.deepEqual(normalizeUserProfile(stored).tags.map((tag) => tag.id), ["shift_ok", "login_le2"]);
});

test("removePreferences deletes a preference and reports what was and was not removed", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "orundum_hoard", "stated", T0);
  hitProfileTag(profile, "eff_max", "stated", T0);
  for (let i = 0; i < 3; i += 1) hitProfileTag(profile, "eff_lowop", "behavior", T0);
  detectProfileConflicts(profile, T0);
  const result = applyProfileUpdate(profile, { removePreferences: ["orundum_hoard", "pay_whale", "bogus", "eff_max"] }, T0);
  assert.deepEqual(result.saved.removedPreferences, ["合成玉囤积", "追求极限产能"]);
  assert.equal(result.rejected.length, 2);
  assert.equal(result.changed, true);
  assert.doesNotMatch(JSON.stringify(describeUserProfile(profile, T0)), /合成玉囤积|追求极限产能/);
  assert.equal(profile.conflicts[0].resolution, "removed", "a conflict whose side was removed is closed");
  assert.equal(describeUserProfile(profile, T0).pendingConflicts.length, 0);

  const swap = applyProfileUpdate(profile, { removePreferences: ["mainline"], preferences: [{ id: "rogue" }] }, T0);
  assert.deepEqual(swap.saved.preferences, ["集成战略（肉鸽）"]);
});

test("answering a pending conflict closes it, by keep id or by simply restating one side", () => {
  const build = () => {
    const profile = emptyUserProfile();
    hitProfileTag(profile, "eff_max", "stated", T0);
    for (let i = 0; i < 3; i += 1) hitProfileTag(profile, "eff_lowop", "behavior", T0);
    detectProfileConflicts(profile, T0);
    return profile;
  };
  const byKeep = build();
  const bad = applyProfileUpdate(byKeep, { resolveConflict: { keep: "mainline" } }, T0);
  assert.equal(bad.saved.conflictResolved, false);
  assert.match(bad.rejected[0], /eff_max \/ eff_lowop/);
  const ok = applyProfileUpdate(byKeep, { resolveConflict: { keep: "eff_lowop" } }, T0);
  assert.equal(ok.saved.conflictResolved, true);
  assert.deepEqual(ok.newConflicts, []);
  assert.deepEqual(byKeep.tags.map((tag) => tag.id), ["eff_lowop"]);

  const byRestating = build();
  const restated = applyProfileUpdate(byRestating, { preferences: [{ id: "eff_lowop", evidence: "stated" }] }, T0);
  assert.equal(restated.saved.conflictResolved, true);
  assert.deepEqual(restated.newConflicts, []);
  assert.deepEqual(byRestating.tags.map((tag) => tag.id), ["eff_lowop"]);
  assert.equal(describeUserProfile(byRestating, T0).pendingConflicts.length, 0);
});

test("every exclusive pair sits inside one vocabulary group", () => {
  const groupOf = (id: string) => Object.entries(PROFILE_VOCAB).find(([, vocab]) => id in vocab)?.[0];
  for (const [a, b] of PROFILE_EXCLUSIVE_PAIRS) {
    assert.ok(groupOf(a), `${a} is not in the vocabulary`);
    assert.equal(groupOf(a), groupOf(b), `${a}/${b}`);
  }
  assert.equal(PROFILE_EXCLUSIVE_PAIRS.length, 14);
});

test("brief orders constraints first and never leaks internal fields", () => {
  const profile = emptyUserProfile();
  setProfileConstraint(profile, "dailyLoginMax", 2, T0);
  setProfileConstraint(profile, "shiftChangeAllowed", false, T0);
  hitProfileTag(profile, "no_shift_change", "stated", T0);
  addProfileFact(profile, "主要玩肉鸽，基建随缘", "stated", T0);
  const retired = addProfileFact(profile, "不喜欢肉鸽", "stated", T0)!;
  addProfileFact(profile, "喜欢肉鸽", "stated", T0);
  const brief = renderProfileBrief(profile, T0);
  const lines = brief.text.split("\n");
  assert.match(lines[0], /^硬约束.*每天最多登录次数：2.*不接受换班/);
  assert.match(brief.text, /尚未确认的约束：.*单次可用分钟数/);
  // 约束已说清"不接受换班"，偏好里不再重复同一件事
  assert.doesNotMatch(brief.text, /已知偏好.*不接受频繁换班/);
  assert.doesNotMatch(brief.text, new RegExp(retired.text));
  assert.doesNotMatch(brief.text, /hits|score|statedHits|inferredHits|supersed|f_00/);
  assert.equal(brief.empty, false);
});

test("applyProfileUpdate reports saved and rejected items without throwing", () => {
  const profile = emptyUserProfile();
  const result = applyProfileUpdate(profile, {
    constraints: { dailyLoginMax: 2, sessionMinutes: 999 },
    preferences: [{ id: "originite_keep" }, { id: "made_up" }],
    facts: [{ text: "主要在电脑上玩" }, { text: "每天产 30000 龙门币" }],
  }, T0);
  assert.deepEqual(result.saved.constraints, ["dailyLoginMax"]);
  assert.deepEqual(result.saved.preferences, ["绝不碎石"]);
  assert.deepEqual(result.saved.facts, ["主要在电脑上玩"]);
  assert.equal(result.rejected.length, 3);
  assert.equal(result.changed, true);
  const view = describeUserProfile(profile, T0);
  assert.deepEqual(view.constraints, ["每天最多登录次数：2"]);
  assert.deepEqual(view.preferences, ["绝不碎石"]);
  assert.deepEqual(view.facts, ["主要在电脑上玩"]);
});

test("normalize drops unknown versions and invalid stored values instead of injecting them", () => {
  assert.deepEqual(normalizeUserProfile({ schemaVersion: 99, constraints: { dailyLoginMax: 2 } }), emptyUserProfile());
  assert.deepEqual(normalizeUserProfile(null), emptyUserProfile());
  const restored = normalizeUserProfile({
    ...emptyUserProfile(),
    constraints: { dailyLoginMax: 999, device: "pc" },
    tags: [{ id: "bogus", score: 1, hits: 1, statedHits: 1, inferredHits: 0, at: T0.toISOString() }],
  });
  assert.deepEqual(restored.constraints, { device: "pc" });
  assert.deepEqual(restored.tags, []);
});

test("the injected prompt always carries the rules, even for an empty profile", () => {
  const prompt = formatUserProfilePrompt(renderProfileBrief(emptyUserProfile(), T0));
  assert.ok(prompt.includes(USER_PROFILE_RULES));
  assert.match(prompt, /目前还没有记录任何画像/);
  assert.match(prompt, /update_user_profile/);
});

// ---------------------------------------------------------------- 计划层（L5）与记忆增强

test("v1 profiles migrate to v2 without losing tags, facts or constraints", () => {
  const legacy = {
    schemaVersion: 1,
    constraints: { dailyLoginMax: 2, shiftChangeAllowed: false },
    constraintsUpdatedAt: T0.toISOString(),
    tags: [{ id: "eff_lowop", score: 3, hits: 3, statedHits: 1, inferredHits: 2, at: T0.toISOString() }],
    facts: [{ id: "f_001", text: "不想每天换班", hits: 2, statedHits: 2, inferredHits: 0, at: T0.toISOString(), lastAt: T0.toISOString(), supersededAt: null, supersededBy: null }],
    conflicts: [],
    violations: [],
    factSeq: 1,
    conflictSeq: 0,
  };
  const migrated = normalizeUserProfile(legacy);
  assert.equal(migrated.schemaVersion, PROFILE_SCHEMA_VERSION);
  assert.equal(migrated.tags.length, 1, "标签必须保留");
  assert.equal(migrated.facts.length, 1, "事实必须保留");
  assert.equal(migrated.constraints.dailyLoginMax, 2);
  assert.deepEqual(migrated.plans, []);
  assert.equal(migrated.planSeq, 0);
});

test("a schema version newer than this build is not guessed at", () => {
  const future = { schemaVersion: PROFILE_SCHEMA_VERSION + 1, tags: [{ id: "eff_lowop", score: 9, hits: 9, statedHits: 9, inferredHits: 0, at: T0.toISOString() }] };
  assert.equal(normalizeUserProfile(future).tags.length, 0);
});

test("plans: create, step through, auto-complete and cap active plans", () => {
  const profile = emptyUserProfile();
  const created = createProfilePlan(profile, {
    kind: "base",
    title: "把日产出拉起来",
    goal: "不换班前提下日产出明显提升",
    expected: "按当时口径提升约一成",
    steps: ["把 243 换成 252", "练出三个制造站工具人"],
  }, T0);
  assert.ok("plan" in created);
  assert.equal(profile.plans.length, 1);
  assert.equal(profile.plans[0].id, "p_001");
  assert.equal(profile.plans[0].steps.length, 2);

  assert.equal(completePlanStep(profile, "p_001", 1, days(3)), true);
  assert.equal(profile.plans[0].steps[0]!.done, true);
  assert.equal(profile.plans[0].status, "active", "还有未完成的步骤时不应结项");

  assert.equal(completePlanStep(profile, "p_001", 2, days(5)), true);
  assert.equal(profile.plans[0].status, "done", "全部步骤完成后自动结项");
  assert.equal(completePlanStep(profile, "p_001", 9, days(6)), false, "越界步骤应被拒绝");

  // 活跃上限：done 不占名额，可以继续建
  for (const [index, title] of ["养成一", "刷本一", "资源一"].entries()) {
    const result = createProfilePlan(profile, { kind: "roster", title, goal: "目标", steps: ["一步"] }, days(10 + index));
    assert.ok("plan" in result, `第 ${index + 1} 个活跃计划应创建成功`);
  }
  assert.equal(livePlans(profile).length, PROFILE_LIMITS.planActiveCap);
  const overflow = createProfilePlan(profile, { kind: "farm", title: "第四个", goal: "目标", steps: ["一步"] }, days(20));
  assert.ok("error" in overflow, "超过活跃上限必须拒绝而不是静默丢弃");
});

test("a stalled plan is flagged once, then stops nagging", () => {
  const profile = emptyUserProfile();
  createProfilePlan(profile, { kind: "roster", title: "练两个精二", goal: "两个月内练出两个精二", steps: ["精二第一个"] }, T0);

  const first = renderProfileBrief(profile, days(PROFILE_LIMITS.planStallDays + 6));
  assert.match(first.text, /进行中的计划/);
  assert.match(first.text, /天没推进/);
  assert.match(first.text, /继续还是归档/);
  assert.equal(first.changed, true, "提示后需要落库，避免下一轮重复问");

  const second = renderProfileBrief(profile, days(PROFILE_LIMITS.planStallDays + 7));
  assert.match(second.text, /已经问过一次/);
  assert.equal(second.changed, false);

  const resumed = completePlanStep(profile, "p_001", 1, days(PROFILE_LIMITS.planStallDays + 8));
  assert.equal(resumed, true);
  assert.equal(profile.plans[0]!.stalledAskedAt, null, "一旦推进就清掉催促状态");
});

test("stale constraints are flagged instead of being treated as eternal", () => {
  const profile = emptyUserProfile();
  setProfileConstraint(profile, "dailyLoginMax", 2, T0);
  assert.doesNotMatch(renderProfileBrief(profile, days(10)).text, /天前确认/);
  const old = renderProfileBrief(profile, days(PROFILE_LIMITS.constraintStaleDays + 30));
  assert.match(old.text, /每天最多登录次数：2［\d+ 天前确认］/);
  assert.match(old.text, /先问一句是否还成立/);
});

test("each constraint keeps its own confirmation time", () => {
  const profile = emptyUserProfile();
  setProfileConstraint(profile, "dailyLoginMax", 2, T0);
  // 120 天后只改了设备：登录次数仍是 120 天前确认的，不能被一起"刷新"
  setProfileConstraint(profile, "device", "mobile", days(120));
  const brief = renderProfileBrief(profile, days(121)).text;
  assert.match(brief, /每天最多登录次数：2［121 天前确认］/);
  assert.doesNotMatch(brief, /设备：[^；］]*［/);
  clearProfileConstraint(profile, "dailyLoginMax", days(121));
  assert.equal(profile.constraintsConfirmedAt.dailyLoginMax, undefined);
  // 旧数据只有整体时间：每条都按它算
  const legacy = normalizeUserProfile({ ...emptyUserProfile(), constraints: { dailyLoginMax: 2 }, constraintsUpdatedAt: T0.toISOString(), constraintsConfirmedAt: undefined });
  assert.equal(legacy.constraintsConfirmedAt.dailyLoginMax, T0.toISOString());
});

test("the brief does not repeat what a constraint already says, and overlapping preferences show once", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "login_le2", "stated", T0);
  hitProfileTag(profile, "tool_ok", "stated", T0);
  setProfileConstraint(profile, "dailyLoginMax", 2, T0);
  setProfileConstraint(profile, "thirdPartyToolAllowed", true, T0);
  hitProfileTag(profile, "eff_lowop", "stated", T0);
  hitProfileTag(profile, "eff_lowop", "stated", T0);
  hitProfileTag(profile, "idle_farm", "stated", T0);
  hitProfileTag(profile, "collection", "stated", T0);
  hitProfileTag(profile, "raise_collect", "stated", T0);
  const brief = renderProfileBrief(profile, T0).text;
  const prefs = brief.split("\n").find((line) => line.startsWith("已知偏好")) ?? "";
  assert.doesNotMatch(prefs, /每天登录|第三方工具/);
  assert.match(prefs, /低操作优先/);
  assert.doesNotMatch(prefs, /低操作收菜/, "the weaker of two overlapping preferences is hidden");
  assert.equal(prefs.split("满练收藏").length - 1, 1, "identical texts from two groups show once");
  // 只是不注入，条目仍在，读取工具照常列出
  assert.ok(describeUserProfile(profile, T0).preferences.includes("低操作收菜"));
});

test("every preference in the vocabulary has an entry in the keyword table", () => {
  for (const id of PROFILE_TAG_IDS) assert.ok(Array.isArray((PROFILE_TAG_KEYWORDS as Record<string, unknown>)[id]), id);
  for (const id of Object.keys(PROFILE_TAG_KEYWORDS)) assert.ok(PROFILE_TAG_IDS.includes(id), `keyword table has unknown id ${id}`);
  // 不能误伤针对单个干员的话
  assert.deepEqual(negatedPreferencesInText("喜欢银灰，但不打算给他专三"), []);
});

test("recent facts outrank old ones that were repeated more often", () => {
  const profile = emptyUserProfile();
  for (let index = 0; index < 6; index += 1) addProfileFact(profile, "不喜欢每天换班", "stated", days(index));
  addProfileFact(profile, "最近主要玩肉鸽", "stated", days(200));
  const brief = renderProfileBrief(profile, days(201));
  const recent = brief.text.indexOf("最近主要玩肉鸽");
  const old = brief.text.indexOf("不喜欢每天换班");
  assert.ok(recent >= 0 && old >= 0);
  assert.ok(recent < old, "刚发生的事实应排在反复提过的旧事实之前");
});

test("plans are injected ahead of preferences because commitments come first", () => {
  const profile = emptyUserProfile();
  hitProfileTag(profile, "eff_lowop", "stated", T0);
  createProfilePlan(profile, { kind: "base", title: "把日产出拉起来", goal: "目标", steps: ["换布局"] }, T0);
  const text = renderProfileBrief(profile, days(1)).text;
  assert.ok(text.indexOf("进行中的计划") < text.indexOf("已知偏好"));
});

// ---------------------------------------------------------------- 记忆分层（30 / 60 / 90 天）

function makeFact(id: string, text: string, at: Date, extra: Partial<ProfileFact> = {}): ProfileFact {
  return {
    id,
    text,
    gist: null,
    consolidatedTier: 1,
    consolidatedAt: null,
    archivedAt: null,
    topic: null,
    tags: [],
    hits: 1,
    statedHits: 1,
    inferredHits: 0,
    at: at.toISOString(),
    lastAt: at.toISOString(),
    supersededAt: null,
    supersededBy: null,
    ...extra,
  };
}

test("memory tiers follow the 30 / 60 / 90 day boundaries", () => {
  const fact = makeFact("f_001", "习惯睡前收一次菜", T0);
  assert.equal(factTier(fact, days(29)), 1);
  assert.equal(factTier(fact, days(30)), 1, "第 30 天仍在第 1 层");
  assert.equal(factTier(fact, days(31)), 2);
  assert.equal(factTier(fact, days(61)), 3);
  assert.equal(factTier(fact, days(91)), 4);
  assert.equal(factTier(fact, days(400)), 4, "再久也只到第 4 层，不会继续降级");
});

test("older tiers shorten only when it is safe, and never flip the meaning", () => {
  const at = (text: string, gist: string | null, d: number) => {
    const profile = emptyUserProfile();
    const fact = addProfileFact(profile, text, "stated", T0, gist)!;
    consolidateProfileFacts(profile, days(d));
    return { fact, shown: factDisplayText(fact, days(d)) };
  };
  // 有合格概括：第 2 层起用概括，第 4 层也 ≤12 字
  const withGist = at("不喜欢每天换班因为上班时间不固定经常赶不上第一班所以宁可少一点产出", "不喜欢每天换班", 120);
  assert.equal(withGist.shown, "不喜欢每天换班");
  assert.ok(withGist.shown.length <= PROFILE_LIMITS.factTierMaxLength[3]);
  assert.equal(withGist.fact.text.length > 20, true, "原文永不改写");
  // 丢了否定的概括会被拒收（否则 90 天后显示成相反的意思）
  assert.equal(at("以前喜欢肉鸽，现在完全不玩了", "喜欢肉鸽", 1).fact.gist, null);
  // 没有概括：只在整句边界舍弃，且舍弃部分不含否定/转折
  assert.equal(at("主要用手机玩，周末偶尔开电脑模拟器", null, 120).shown, "主要用手机玩");
  for (const text of ["以前喜欢肉鸽，现在完全不玩了", "喜欢银灰，但不打算给他专三", "现在主要玩肉鸽，不再推进主线，基建随缘挂着自动运转"]) {
    const shown = at(text, null, 120).shown;
    assert.ok(!shown.endsWith("…"), `不再截半句：${shown}`);
    assert.equal(shown, text, `舍弃部分带否定或转折时保留原文：${shown}`);
  }
  // 跨层不再层层改写 gist
  const kept = at("不喜欢每天换班因为上班时间不固定经常赶不上第一班所以宁可少一点产出", "不喜欢每天换班", 45);
  assert.equal(kept.fact.gist, "不喜欢每天换班");
  assert.equal(kept.fact.consolidatedTier, 2);
});

test("old memories are archived, never deleted", () => {
  const profile = emptyUserProfile();
  const texts = Array.from({ length: PROFILE_LIMITS.factCap + 5 }, (_, index) => `习惯${String.fromCharCode(0x4e00 + index)}`);
  for (const text of texts) addProfileFact(profile, text, "stated", T0);

  assert.equal(profile.facts.length, texts.length, "全部条目都要留在档案里");
  assert.ok(visibleFacts(profile).length <= PROFILE_LIMITS.factCap, "进 brief 的条目受配额限制");
  const archived = profile.facts.filter((fact) => fact.archivedAt);
  assert.ok(archived.length >= 5, `应有条目被归档而不是删除，实际 ${archived.length}`);
});

test("tier weight decreases monotonically but never reaches zero", () => {
  assert.ok(factTierWeight(1) > factTierWeight(2));
  assert.ok(factTierWeight(2) > factTierWeight(3));
  assert.ok(factTierWeight(3) > factTierWeight(4));
  assert.ok(factTierWeight(4) > 0, "长期记忆有权重，只是低");
});

test("a recent fact outranks an older one with the same evidence", () => {
  const profile = emptyUserProfile();
  profile.facts.push(makeFact("f_001", "以前喜欢冲危机合约", days(0)));
  profile.facts.push(makeFact("f_002", "最近主要在打肉鸽", days(199)));
  const text = renderProfileBrief(profile, days(200)).text;
  const recent = text.indexOf("最近主要在打肉鸽");
  const older = text.indexOf("以前喜欢冲危机合约");
  assert.ok(recent >= 0 && older >= 0);
  assert.ok(recent < older, "长期记忆权重更低，应排在后面");
});

test("on contradiction the short-term memory wins, even without an explicit retirement", () => {
  const profile = emptyUserProfile();
  const older = makeFact("f_001", "不想换班", days(0));
  const recent = makeFact("f_002", "想换班", days(199));
  profile.facts.push(older, recent);

  const visible = suppressContradictedFacts(visibleFacts(profile), days(200));
  assert.equal(visible.length, 1, "互相矛盾的两条只应留下新的那条");
  assert.equal(visible[0]!.id, "f_002");

  const text = renderProfileBrief(profile, days(200)).text;
  assert.match(text, /想换班/);
  assert.doesNotMatch(text, /不想换班/, "矛盾时以短期记忆为准");
});

test("brief splits recent and older memories into two sections", () => {
  const profile = emptyUserProfile();
  profile.facts.push(makeFact("f_001", "最近在攒玉", days(0)));
  profile.facts.push(makeFact("f_002", "以前很在意基建排名", days(150)));
  const text = renderProfileBrief(profile, days(151)).text;
  assert.match(text, /关于这位用户（近 60 天）/);
  assert.match(text, /更早的印象/);
  assert.match(text, /以近期为准/);
});

// ---------------------------------------------------------------- 记忆标签（拆分 / 归一）

const ALIASES = {
  combo: { 巫恋组: "龙舌兰组", 裁缝组: "龙舌兰组" },
  operator: { 狗妈: "迷迭香" },
  skill: { "裁缝·β": "裁缝·β" },
  normalize: { "裁缝β": "裁缝·β" },
  comboCanonicals: new Set(["龙舌兰组"]),
  operatorNames: ["迷迭香", "可露希尔", "但书", "巫恋"],
  skillNames: ["裁缝·β", "开采协力"],
};

test("tags normalize into namespaces so the same thing never splits into two labels", () => {
  assert.equal(normalizeProfileTag("243"), "layout:243");
  assert.equal(normalizeProfileTag("贸易站"), "facility:贸易站");
  assert.equal(normalizeProfileTag("固原岩"), "resource:固原岩");
  assert.equal(normalizeProfileTag("eff_lowop"), "pref:eff_lowop");
  assert.equal(normalizeProfileTag("topic:base"), "topic:base");
  assert.equal(normalizeProfileTag("layout:243"), "layout:243");
  assert.equal(normalizeProfileTag("layout:999"), null, "非法布局必须拒绝");
});

test("player slang is normalized to the knowledge-base canonical name", () => {
  assert.equal(normalizeProfileTag("巫恋组", ALIASES), "combo:龙舌兰组");
  assert.equal(normalizeProfileTag("裁缝组", ALIASES), "combo:龙舌兰组", "两个俗称收敛到同一个规范名");
  assert.equal(normalizeProfileTag("combo:巫恋组", ALIASES), "combo:龙舌兰组");
  assert.equal(normalizeProfileTag("狗妈", ALIASES), "operator:迷迭香");
  assert.equal(normalizeProfileTag("裁缝 β", ALIASES), "skill:裁缝·β", "带空格的技能名归一到同一标签");
  assert.equal(normalizeProfileTag("可露希尔", ALIASES), "operator:可露希尔", "名册里的标准名直接认");
  assert.equal(normalizeProfileTag("operator:杰西卡alter", ALIASES), null, "不在名册里的干员名要拒绝");
});

test("every namespace can be addressed explicitly, and combo is validated", () => {
  // 回归：TAG_NS 里漏过 skill，导致"skill:裁缝·β"被当成无名标签整条丢掉，
  // 而提示词正是教模型这么写的——线上表现是技能标签永远存不进去，且不报错。
  // 遍历"唯一来源"，以后再加命名空间不会再漏掉这条回归。
  for (const namespace of PROFILE_TAG_NAMESPACES) {
    assert.equal(normalizeProfileTag(`${namespace}:${namespace === "skill" ? "裁缝·β" : namespace === "operator" ? "巫恋" : namespace === "combo" ? "龙舌兰组" : namespace === "layout" ? "243" : namespace === "facility" ? "贸易站" : namespace === "resource" ? "固原岩" : namespace === "topic" ? "base" : "eff_lowop"}`, ALIASES)?.startsWith(`${namespace}:`), true, `${namespace} 命名空间必须认得出来`);
  }
  // 回归：combo 曾不校验，把"裁缝·β"这种写错命名空间的标签照单全收，静默造出不存在的组合。
  assert.equal(normalizeProfileTag("combo:裁缝·β", ALIASES), null, "不存在的组合要拒绝，不能造出假索引");
  assert.equal(normalizeProfileTag("combo:龙舌兰组", ALIASES), "combo:龙舌兰组", "真实组合照常可用");
  // 没有知识库（空别名表）时不校验，否则离线环境所有组合标签都会被拒。
  assert.equal(normalizeProfileTag("combo:任意组合", EMPTY_TAG_ALIASES), "combo:任意组合");
});

test("tags are auto-extracted from the text so nothing goes untagged", () => {  const tags = autoProfileTags("把 243 换成 252，贸易站多一间，赤金不太够", ALIASES);
  assert.ok(tags.includes("layout:243"));
  assert.ok(tags.includes("layout:252"));
  assert.ok(tags.includes("facility:贸易站"));
  assert.ok(tags.includes("resource:赤金"));
  assert.ok(tags.includes("topic:base"));
});

test("tag merging dedupes, caps at 6, and drops unknown names without blocking the fact", () => {
  const rejected: string[] = [];
  const tags = resolveProfileTags(
    ["贸易站", "贸易站", "完全不存在的名字", "243"],
    "贸易站产出不够",
    ALIASES,
    (raw) => rejected.push(raw),
  );
  assert.ok(tags.includes("facility:贸易站"));
  assert.ok(tags.includes("layout:243"));
  assert.equal(new Set(tags).size, tags.length, "不能有重复标签");
  assert.ok(tags.length <= PROFILE_LIMITS.factTagCap);
  assert.deepEqual(rejected, ["完全不存在的名字"]);

  const profile = emptyUserProfile();
  const fact = addProfileFact(profile, "贸易站产出不够", "stated", T0, null, ["不存在的名字"], ALIASES);
  assert.ok(fact, "标签被拒不应阻止事实写入");
  assert.ok(profile.violations.some((item) => item.reason === "unknown_fact_tag"));
});

test("facts carry topic and tags, and repeated mentions merge new tags in", () => {
  const profile = emptyUserProfile();
  const first = addProfileFact(profile, "把 243 换成 252 之后贸易站压力大了", "stated", T0, null, null, ALIASES);
  assert.ok(first);
  assert.equal(first.topic, "base");
  assert.ok(first.tags.includes("layout:243"));
  assert.ok(first.tags.includes("layout:252"));

  const before = profile.facts.length;
  const again = addProfileFact(profile, "把 243 换成 252 之后贸易站压力大了", "stated", days(1), null, ["赤金"], ALIASES);
  assert.equal(profile.facts.length, before, "同一件事不新增条目");
  assert.equal(again!.id, first.id);
  assert.ok(again!.tags.includes("resource:赤金"), "再次提及时补进来的标签要并进原条目");
});

test("facts can be looked up by tag", () => {
  const profile = emptyUserProfile();
  addProfileFact(profile, "不喜欢 333 布局，龙门币太多", "stated", T0, null, null, ALIASES);
  addProfileFact(profile, "主要玩肉鸽", "stated", T0, null, null, ALIASES);
  const hits = findFactsByTag(profile, "333", days(1));
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.text, /333/);
  assert.equal(findFactsByTag(profile, "不存在的标签", days(1)).length, 0);
});

test("the user's own words negate existing preferences without relying on the model", () => {
  const negated = (text: string) => negatedPreferencesInText(text).sort();
  assert.deepEqual(negated("我现在不推主线了，又回去天天打肉鸽。"), ["mainline"]);
  assert.deepEqual(negated("主线我已经不推了，别再按主线优先给我建议。"), ["mainline"]);
  assert.deepEqual(negated("最近不怎么玩肉鸽了"), ["rogue"]);
  assert.deepEqual(negated("我不碎石了，也不再攒玉。"), ["originite_use", "orundum_hoard"]);
  assert.deepEqual(negated("肉鸽我放弃了"), ["rogue"]);
  // 不能误伤：肯定句、双重否定、疑问与假设、程度副词
  for (const text of ["我主要推主线", "我不是不想推主线", "不推主线会怎样？", "如果我不玩肉鸽了呢", "特别想推主线", "不只推主线，也打肉鸽", "要不要碎石"]) {
    assert.deepEqual(negated(text), [], text);
  }
});

test("reconciling with the user's words demotes the negated preference out of the brief and blocks re-adding it", () => {
  const profile = emptyUserProfile();
  for (let i = 0; i < 4; i += 1) hitProfileTag(profile, "mainline", "stated", T0);
  hitProfileTag(profile, "rogue", "stated", T0);
  assert.deepEqual(reconcileProfileWithUserText(profile, "我现在不推主线了，又回去天天打肉鸽。", days(1)), ["主线推进优先"]);
  const brief = renderProfileBrief(profile, days(1)).text;
  assert.doesNotMatch(brief, /主线推进优先/);
  assert.match(brief, /肉鸽/);
  assert.ok(profile.tags.some((tag) => tag.id === "mainline"), "demoted, not deleted: a wrong guess stays recoverable");
  assert.deepEqual(reconcileProfileWithUserText(profile, "我现在不推主线了", days(1)), [], "idempotent");

  const blocked = applyProfileUpdate(profile, { preferences: [{ id: "mainline" }, { id: "rogue" }] }, days(1), undefined, "我现在不推主线了，又回去天天打肉鸽。");
  assert.deepEqual(blocked.saved.preferences, ["集成战略（肉鸽）"]);
  assert.match(blocked.rejected[0], /主线推进优先/);
  // 之后博士又明确说要推主线：能拉回来
  applyProfileUpdate(profile, { preferences: [{ id: "mainline" }] }, days(2), undefined, "我又开始推主线了");
  assert.match(renderProfileBrief(profile, days(2)).text, /主线推进优先/);
});

test("invariants found by the stress test: constraint-contradicting writes, plan cap on reactivation, evicted conflict sides", () => {
  const profile = emptyUserProfile();
  applyProfileUpdate(profile, { constraints: { thirdPartyToolAllowed: false } }, T0);
  const blocked = applyProfileUpdate(profile, { preferences: [{ id: "tool_ok", evidence: "behavior" }] }, T0);
  assert.deepEqual(blocked.saved.preferences, []);
  assert.match(blocked.rejected[0], /硬约束/);
  assert.ok(!profile.tags.some((tag) => tag.id === "tool_ok"));
  // 自述则以最新为准：过期约束被清除（变回未确认），偏好写入。
  const stated = applyProfileUpdate(profile, { preferences: [{ id: "tool_ok", evidence: "stated" }] }, days(1));
  assert.equal(stated.saved.preferences.length, 1);
  assert.ok(profile.tags.some((tag) => tag.id === "tool_ok"));
  assert.ok(!("thirdPartyToolAllowed" in profile.constraints));
  assert.match(stated.saved.constraints[0], /已清除/);

  const plans = emptyUserProfile();
  const make = (title: string) => createProfilePlan(plans, { kind: "base", title, goal: "达成", steps: ["一", "二"] }, T0);
  const first = make("计划一");
  assert.ok("plan" in first);
  setPlanStatus(plans, first.plan.id, "abandoned", T0);
  for (const title of ["计划二", "计划三", "计划四"]) assert.ok("plan" in make(title));
  assert.equal(setPlanStatus(plans, first.plan.id, "active", T0), false, "reactivating must respect the active cap");
  assert.equal(plans.plans.filter((plan) => plan.status === "active").length, PROFILE_LIMITS.planActiveCap);

  const conflicted = emptyUserProfile();
  hitProfileTag(conflicted, "eff_max", "stated", T0);
  for (let i = 0; i < 3; i += 1) hitProfileTag(conflicted, "eff_lowop", "behavior", T0);
  detectProfileConflicts(conflicted, T0);
  // 一年后两条都衰减到淘汰线以下：再有任何写入触发淘汰时，冲突必须随之关闭。
  hitProfileTag(conflicted, "mainline", "stated", days(400));
  assert.deepEqual(conflicted.tags.map((tag) => tag.id), ["mainline"]);
  assert.equal(describeUserProfile(conflicted, days(400)).pendingConflicts.length, 0);
});

test("the same thing said differently is merged into one fact, newest wording wins", () => {
  const profile = emptyUserProfile();
  const first = addProfileFact(profile, "基建布局为 252", "stated", T0)!;
  const second = addProfileFact(profile, "基建已拆成 252 布局", "stated", days(1))!;
  assert.equal(first, second, "merged into the existing fact");
  assert.equal(liveProfileFacts(profile).length, 1);
  assert.equal(first.text, "基建已拆成 252 布局");
  assert.equal(first.hits, 2);
  // 不能误合并：实体不同、只是同一干员的两件事、否定状态不同
  assert.equal(sameSubjectFacts({ text: "基建布局为 252", tags: ["layout:252"] }, { text: "基建布局为 243", tags: ["layout:243"] }), false);
  assert.equal(sameSubjectFacts({ text: "喜欢银灰", tags: ["operator:银灰"] }, { text: "银灰已经专三了", tags: ["operator:银灰"] }), false);
  assert.equal(sameSubjectFacts({ text: "贸易站用巫恋组", tags: ["facility:贸易站"] }, { text: "贸易站不用巫恋组", tags: ["facility:贸易站"] }), false);
  assert.equal(sameSubjectFacts({ text: "喜欢凌晨上线", tags: [] }, { text: "喜欢凌晨上线收菜", tags: [] }), false, "no entity tags: never merged by this rule");
});

test("legacy duplicates are shown once in the brief", () => {
  const profile = emptyUserProfile();
  const at = T0.toISOString();
  const later = days(1).toISOString();
  const base = { gist: null, consolidatedTier: 1, consolidatedAt: null, archivedAt: null, topic: "base" as const, hits: 1, statedHits: 1, inferredHits: 0, supersededAt: null, supersededBy: null };
  profile.facts.push(
    { ...base, id: "f_001", text: "基建布局为 252", tags: ["layout:252", "topic:base"], at, lastAt: at },
    { ...base, id: "f_002", text: "基建已拆成 252 布局", tags: ["layout:252", "topic:base"], at: later, lastAt: later },
  );
  const brief = renderProfileBrief(profile, days(2)).text;
  assert.match(brief, /基建已拆成 252 布局/);
  assert.doesNotMatch(brief, /基建布局为 252；|；基建布局为 252/);
});

test("archived memories stay searchable, and mentioning one again brings it back", () => {
  const profile = emptyUserProfile();
  addProfileFact(profile, "巫恋组还差裁缝β", "stated", T0, null, ["combo:龙舌兰组", "facility:贸易站"]);
  for (let index = 0; index < PROFILE_LIMITS.factCap + 3; index += 1) {
    addProfileFact(profile, `习惯${String.fromCharCode(0x4e00 + index)}`, "stated", days(30 + index));
  }
  const old = profile.facts[0]!;
  assert.ok(old.archivedAt, "the oldest fact was archived");
  assert.ok(!visibleFacts(profile).includes(old));

  const byWord = searchProfileFacts(profile, { query: "裁缝" }, days(80));
  assert.equal(byWord[0]?.text, "巫恋组还差裁缝β");
  assert.equal(byWord[0]?.status, "已归档");
  const byTag = searchProfileFacts(profile, { tags: ["贸易站"] }, days(80));
  assert.equal(byTag[0]?.id, old.id);
  assert.deepEqual(searchProfileFacts(profile, { query: "完全无关的词" }, days(80)), []);

  // 退休的旧说法默认不出现，显式要时才给
  const retiredProfile = emptyUserProfile();
  addProfileFact(retiredProfile, "不喜欢肉鸽", "stated", T0);
  addProfileFact(retiredProfile, "喜欢肉鸽", "stated", days(1));
  assert.deepEqual(searchProfileFacts(retiredProfile, { query: "肉鸽" }, days(2)).map((hit) => hit.text), ["喜欢肉鸽"]);
  const withRetired = searchProfileFacts(retiredProfile, { query: "肉鸽", includeRetired: true }, days(2));
  assert.equal(withRetired.find((hit) => hit.text === "不喜欢肉鸽")?.status, "已退休");

  // 再次提起：从归档捞回
  addProfileFact(profile, "巫恋组还差裁缝β", "stated", days(90));
  assert.equal(old.archivedAt, null);
  assert.ok(visibleFacts(profile).includes(old));
});

test("users can list and hard-delete single items of their profile", () => {
  const profile = emptyUserProfile();
  setProfileConstraint(profile, "dailyLoginMax", 2, T0);
  hitProfileTag(profile, "rogue", "stated", T0);
  const fact = addProfileFact(profile, "主要用手机玩", "stated", T0)!;
  const created = createProfilePlan(profile, { kind: "base", title: "换 252", goal: "月底前完成", steps: ["拆", "建"] }, T0);
  assert.ok("plan" in created);
  const items = listProfileItems(profile, T0);
  assert.deepEqual(items.map((item) => item.kind), ["constraint", "preference", "fact", "plan"]);
  for (const item of items) assert.equal(deleteProfileItem(profile, item.kind, item.ref, T0), true, item.kind);
  assert.deepEqual(listProfileItems(profile, T0), []);
  assert.ok(!profile.facts.some((item) => item.id === fact.id), "user deletion is a hard delete, not a retirement");
  assert.equal(deleteProfileItem(profile, "fact", fact.id, T0), false);
  assert.equal(deleteProfileItem(profile, "constraint", "bogus", T0), false);
});

test("real-model findings: past-tense negation across clauses, and gists that make an implicit negation explicit", () => {
  assert.deepEqual(negatedPreferencesInText("我以前很喜欢打肉鸽，但最近工作忙完全没时间打了，现在基本只上线收菜。"), ["rogue"]);
  assert.deepEqual(negatedPreferencesInText("我以前很喜欢打肉鸽，现在也一直在打。"), []);
  assert.deepEqual(negatedPreferencesInText("以前推主线，现在还在推"), []);
  // 原文没有否定词但意思是"搁置"，概括写成"现已不玩"是保留原意，应当接受
  assert.equal(acceptableGist("以前常打集成战略，最近工作忙基本搁置，现在只上线收菜", "以前爱肉鸽，现已不玩"), "以前爱肉鸽，现已不玩");
  // 危险方向仍然拒绝：原文有否定、概括丢了
  assert.equal(acceptableGist("以前喜欢肉鸽，现在完全不玩了", "喜欢肉鸽"), null);
});

test("constraints are only written when the user's own words mention them", () => {
  const profile = emptyUserProfile();
  const inferred = applyProfileUpdate(profile, { constraints: { dailyLoginMax: 1 } }, T0, undefined, "我一般只在晚上上线，白天上班没空。");
  assert.deepEqual(inferred.saved.constraints, []);
  assert.match(inferred.rejected[0]!, /没有提到「每天最多登录次数」/);
  for (const [text, key, value] of [
    ["我每天只能上两次号", "dailyLoginMax", 2], ["两次", "dailyLoginMax", 2], ["2", "dailyLoginMax", 2],
    ["每次就十分钟", "sessionMinutes", 10], ["不想换班", "shiftChangeAllowed", false], ["我不用 MAA", "thirdPartyToolAllowed", false],
    ["只用手机玩", "device", "mobile"], ["别用理智药", "sanityPotionAllowed", false],
  ] as const) {
    const result = applyProfileUpdate(emptyUserProfile(), { constraints: { [key]: value } }, T0, undefined, text);
    assert.deepEqual(result.saved.constraints, [key], text);
  }
  // 没有原话（内部调用、测试）时不做这层检查
  assert.deepEqual(applyProfileUpdate(emptyUserProfile(), { constraints: { dailyLoginMax: 2 } }, T0).saved.constraints, ["dailyLoginMax"]);
});
