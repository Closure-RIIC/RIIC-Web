import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { buildMoodCoverage } from "./mood-coverage.mjs";
import { collectMoodSlots } from "./mood-source-slots.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const ref = (id, elite = 0, level = 1) => ({id,elite,level});
const op = (id, name, ...buildingSkills) => ({id,name,buildingSkills});
const skill = descriptionRich => ({ name: "skill", descriptionRich });
const review = { inheritedOperatorIds:["alpha"], neutral: { flat: hash("neutral effect") }, operators: {
  alpha: { name:"alpha", bindings: { rule: [0,1,hash("v1")], flat: [0,1,hash("neutral effect")] } },
} };
const skills = {rule:skill("v1"),flat:skill("neutral effect")};
const status = (operators, source = skills) => buildMoodCoverage(operators,source,review).pending.map(
  ({operatorId,skillId,elite,level,reason}) => [operatorId,skillId,elite,level,reason]);

test("existing behavior and explicitly neutral unchanged effects survive a resource refresh", () => {
  assert.deepEqual(status([op("alpha","alpha",ref("flat"),ref("rule")),op("beta","beta",ref("flat"))]),[]);
  assert.deepEqual(status([op("beta","beta",ref("rule"))]),[["beta","rule",0,1,"new-binding"]]);
  assert.deepEqual(status([op("beta","beta",ref("flat"))],{flat:skill("new effect")}),[["beta","flat",0,1,"new-binding"]]);
});

test("original text and binding changes require review independently of skill count", () => {
  assert.deepEqual(status([op("alpha","alpha",ref("rule"))],{rule:skill("v2")}),[["alpha","rule",0,1,"changed-description"]]);
  assert.deepEqual(status([op("alpha","alpha",ref("rule",2,1))]),[["alpha","rule",2,1,"changed-unlock"]]);
  assert.deepEqual(status([op("alpha","renamed",ref("rule"))]),[["alpha","rule",0,1,"renamed-operator"]]);
  assert.deepEqual(status([op("alpha","alpha")],{}),[["alpha","rule",0,1,"removed-binding"]]);
  assert.deepEqual(status([op("alpha","alpha",ref("rule",2,1),ref("rule",1,1))]),[["alpha","rule",1,1,"ambiguous-binding"]]);
});

test("compile a real same-slot upgrade only when the two sources agree", () => {
  const zima = op("char_115_headbr","凛冬",ref("dorm_rec_all_020",2),ref("dorm_rec_all_013"));
  const defs = Object.fromEntries([["013","0.15"],["020","0.2"]].map(([key,number]) => {
    const id = `dorm_rec_all_${key}`;
    return [id,{id,name:key,descriptionRich:`进驻宿舍时，该宿舍内所有干员的心情每小时恢复<@cc.vup>+${number}</>（同种效果取最高）`}];
  }));
  const buffs = Object.fromEntries(Object.entries(defs).map(([id,s])=>[id.replace(/_(\d+)$/,"[$1]"),{description:s.descriptionRich,roomType:"DORMITORY"}]));
  const low = {buffId:"dorm_rec_all[013]",cond:{phase:"PHASE_0",level:1}};
  const high = {buffId:"dorm_rec_all[020]",cond:{phase:"PHASE_2",level:1}};
  const compile = (...slots) => {
    const game = {buffs,chars:{[zima.id]:{buffChar:slots.map(buffData=>({buffData}))}}};
    return buildMoodCoverage([zima],defs,review,collectMoodSlots([zima],game,review));
  };
  const correct = compile([low,high]);
  assert.deepEqual(correct.pending,[]);
  assert.deepEqual(correct.generated.map(r=>[r.kind,r.slot,r.elite,r.value]),[["dorm_group",1,0,"0.15"],["dorm_group",1,2,"0.2"]]);
  assert.deepEqual(compile([low],[high]).generated.map(r=>r.slot),[1,2]);
  const manualLow = {inheritedOperatorIds:[zima.id],neutral:{},operators:{[zima.id]:{name:zima.name,bindings:{dorm_rec_all_013:[0,1,hash(defs.dorm_rec_all_013.descriptionRich)]}}}};
  const mixed = layout => {
    const game = {buffs,chars:{[zima.id]:{buffChar:layout.map(buffData=>({buffData}))}}};
    return buildMoodCoverage([zima],defs,manualLow,collectMoodSlots([zima],game,manualLow));
  };
  assert.deepEqual(mixed([[low],[high]]).generated.map(r=>r.skillId),["dorm_rec_all_020"]);
  assert.deepEqual(mixed([[low,high]]).pending.map(r=>r.skillId),["dorm_rec_all_020"]);
  // A newly recorded fingerprint must never turn a working compiled effect into zero.
  const recorded = {neutral:{},operators:{[zima.id]:{name:zima.name,bindings:Object.fromEntries(zima.buildingSkills.map(r=>[r.id,[r.elite,r.level,hash(defs[r.id].descriptionRich)]]))}}};
  const game = {buffs,chars:{[zima.id]:{buffChar:[{buffData:[low,high]}]}}};
  assert.deepEqual(buildMoodCoverage([zima],defs,recorded,collectMoodSlots([zima],game,recorded)),correct);
  assert.deepEqual(compile([low]).generated,[]); // one source has not received the upgrade yet
  assert.deepEqual(compile([low,{...high,cond:low.cond}]).generated,[]);
  buffs[low.buffId].description += "另有特殊条件";
  assert.deepEqual(compile([low,high]).pending.map(r=>r.reason),["source-disagreement"]);
  buffs[high.buffId].roomType = "CONTROL";
  assert.equal(compile([low,high]).generated.filter(r=>r.kind !== "pending").length,0);
});
