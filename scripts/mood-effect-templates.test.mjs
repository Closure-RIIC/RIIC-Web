import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {URL} from "node:url";
import {compileMoodEffect} from "./mood-effect-templates.mjs";

const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const skills = readJson("../packages/arknights-domain/src/generated/arkntools/building-skill-catalog.json");
const catalog = readJson("../apps/arknights/src/mood-simulation/catalog.json");
const compile = descriptionRich => compileMoodEffect({descriptionRich});

test("compiles distinct dorm recovery targets and values from real rich descriptions", () => {
  for (const [id, kind, value] of [
    ["dorm_rec_all_000", "dorm_group", "0.1"],
    ["dorm_rec_all_010", "dorm_group", "0.15"],
    ["dorm_rec_single_000", "dorm_single", "0.65"],
    ["dorm_rec_single_020", "dorm_single", "0.75"],
    ["dorm_rec_oneself_000", "dorm_self", "0.7"],
    ["dorm_rec_oneself_020", "dorm_self", "1"],
  ]) assert.deepEqual(compileMoodEffect(skills[id]), {kind, value}, id);
});

test("keeps facility scope and signed consumption deltas, not the production modifiers", () => {
  for (const [id, value, facility] of [
    ["power_rec_spd&cost_000", "-0.52", "power"],
    ["power_rec_spd&cost_010", "-0.3", "power"],
    ["hire_spd_cost_110", "-0.25", "office"],
    ["hire_spd_cost_200", "2", "office"],
    ["hire_spd_cost_210", "0.5", "office"],
    ["manu_prod_limit&cost_000", "-0.25", "manufacturing"],
    ["manu_prod_spd&limit&cost_000", "-0.15", "manufacturing"],
    ["manu_prod_spd&limit&cost_010", "0.25", "manufacturing"],
    ["manu_prod_spd&limit&cost_100", "0.25", "manufacturing"],
    ["trade_ord_limit&cost_000", "-0.25", "trading"],
    ["trade_ord_spd&cost_000", "-0.25", "trading"],
  ]) assert.deepEqual(compileMoodEffect(skills[id]), {kind: "self_consume", value, facility}, id);
});

test("accepts complete production/training-only descriptions as neutral", () => {
  for (const id of [
    "manu_prod_spd_000", "manu_formula_spd_100", "trade_ord_spd&limit_000", "power_rec_spd_000",
    "hire_spd_000", "meet_spd_000", "recycle_spd&cost_000", "train_spd_000", "train_spd&profession_020",
    "workshop_formula_probability_110", "workshop_formula_device_080",
  ]) assert.deepEqual(compileMoodEffect(skills[id]), {kind: "neutral", value: "0"}, id);
});

test("accepts only missing-clue bias and read-only dream-to-order efficiency", () => {
  const neutral = {kind: "neutral", value: "0"};
  for (const suffix of ["000", "001", "002", "003", "004", "005"]) {
    assert.deepEqual(compileMoodEffect(skills[`meet_spd_notOwned_${suffix}`]), neutral);
  }
  const dream = skills["trade_ord_spd&limit&bd_002"].descriptionRich;
  assert.deepEqual(compile(dream), neutral);
  assert.deepEqual(compile(dream.replace("+3%", "+4.5%")), neutral);
  for (const text of [skills["meet_spd&bd_010"].descriptionRich, skills["control_clue_cost&faction_990"].descriptionRich,
    skills.dorm_rec_bd_n1_n2_000.descriptionRich, dream.replace("每有", "每消耗"),
    dream.replace("梦境", "无声共鸣"), dream.replace("bd_a1_a2", "bd_a1"),
    `${dream}，自身心情每小时消耗<@cc.vdown>+1</>`,
  ]) assert.equal(compile(text), null, text);
});

test("does not infer from IDs or names and preserves decimal text without rounding", () => {
  const skill = skills.dorm_rec_all_000;
  const descriptionRich = skill.descriptionRich.replace("+0.1", "+0.1234567890123456789");
  assert.deepEqual(compileMoodEffect({id: "unrelated", name: "无关", descriptionRich}),
    {kind: "dorm_group", value: "0.1234567890123456789"});
  assert.equal(compileMoodEffect({...skill, descriptionRich: "生产力与心情"}), null);
  assert.equal(compileMoodEffect(), null);
  assert.equal(compileMoodEffect(null), null);
  assert.equal(compile(1), null);
});

test("rejects real special effects, including text without a literal mood clause", () => {
  for (const id of [
    "control_dorm_rec_000", // Same recovery phrasing, but cross-room.
    "dorm_powToRecAll_000", "dorm_hireToRecAll_000", "dorm_rec_all&lv_100",
    "dorm_rec_all&tag_000", "dorm_rec_all&oneself_011", "dorm_rec_single_P_000", "dorm_rec_single_P_002",
    "dorm_rec_single&oneself_000", "dorm_recExcludeOther_000", "dorm_rec_bd_n1_n2_000",
    "control_clue_cost&faction_990", "control_mp_cost&bd2_010", "control_meeting_bd_000", "trade_cost_000",
    "hire_spd_cost&char_001", "manu_formula_spd&limit&cost_000", "train_spd_doubleProf3_100",
    "recycle_spd&cost_100", "workshop_formula_rub_000", "control_meeting_spd&bd_000",
    "dorm_rec_bd_n1_000", "dorm_rec_toone_000", "trade_ord_spd_bd_n2_000",
  ]) {
    assert.ok(skills[id], id);
    assert.equal(compileMoodEffect(skills[id]), null, id);
  }
});

test("requires canonical markup and a full match, even for neutral-looking text", () => {
  const group = skills.dorm_rec_all_010.descriptionRich;
  const single = skills.dorm_rec_single_000.descriptionRich;
  const factory = skills.manu_prod_spd_000.descriptionRich;
  const power = skills["power_rec_spd&cost_000"].descriptionRich;
  for (const description of [
    "", ` ${group}`, `${group}\n`, `${group}。`, `当条件满足时，${group}`, `${group}；额外收益提升`,
    group.replace("所有干员的", "所有干员"), group.replace("（同种效果取最高）", ""),
    group.replace("<@cc.vup>", "<@ccXvup>"), group.replace("<@cc.vup>+0.15</>", "+0.15"),
    group.replace("+0.15", "+0.15%"), group.replace("+0.15", "+1e-2"), group.replace("+0.15", "+0x15"),
    single.replace("除自身以外", ""), single.replace("心情未满的", ""),
    power.replace("<@cc.vup>", "<@cc.vdown>"), power.replace("-0.52", "+0.52"),
    power.replace("进驻发电站时", "进驻回收站时"), `${power}；特殊情况下不生效`,
    `${factory}，同时工作效率提升`, `${factory}；<$cc.bd_B><@cc.rem>无声共鸣</></><@cc.vup>+1</>`,
    factory.replace("+15%", "每层<@cc.kw>无声共鸣</>为+15%"),
    skills["manu_formula_spd_100"].descriptionRich.replace("贵金属", "无声共鸣"),
  ]) assert.equal(compile(description), null, description);
});

test("does not emit overflow or underflow values into the manifest", () => {
  const dorm = skills.dorm_rec_oneself_000.descriptionRich;
  const power = skills["power_rec_spd&cost_000"].descriptionRich;
  for (const value of ["9".repeat(309), `0.${"0".repeat(324)}1`]) {
    assert.equal(compile(dorm.replace("0.7", value)), null);
    assert.equal(compile(power.replace("0.52", value)), null);
  }
  assert.deepEqual(compile(dorm.replace("0.7", "0.0")), {kind: "dorm_self", value: "0.0"});
});

test("matches existing manual effect values and never absorbs a known variable producer", () => {
  const byId = Object.groupBy(Object.values(catalog.skills), rule => rule.id.split("#")[0]);
  const producerIds = new Set(catalog.producers.map(([id]) => id));
  for (const skill of Object.values(skills)) {
    const effect = compileMoodEffect(skill);
    if (!effect) continue;
    assert.match(effect.value, /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u, skill.id);
    assert.ok(Number.isFinite(Number(effect.value)), skill.id);
    assert.equal(producerIds.has(skill.id), false, skill.id);
    const manual = byId[skill.id];
    if (!manual) continue;
    assert.equal(manual.length, 1, skill.id);
    const [rule] = manual;
    assert.equal(effect.kind, rule.kind, skill.id);
    assert.equal(effect.value, rule.value, skill.id);
    assert.deepEqual(rule.facility_types, effect.facility ? [effect.facility] : [], skill.id);
    // M09 manual entries carry partial_mode: apply, not an extra runtime condition.
    assert.ok(!rule.condition && !rule.target_faction && !rule.count_faction && !rule.var_name && !rule.basis &&
      !rule.pool && !rule.exclusive && !rule.self_only && rule.partial_mode !== "hold", skill.id);
  }
});
