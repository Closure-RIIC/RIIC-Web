import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { buildMoodCoverage } from "./mood-coverage.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const ref = (id, elite = 0, level = 1) => ({id,elite,level});
const op = (id, name, ...buildingSkills) => ({id,name,buildingSkills});
const skill = descriptionRich => ({ name: "skill", descriptionRich });
const review = { neutral: { flat: hash("neutral effect") }, operators: {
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
