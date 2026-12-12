import assert from "node:assert/strict";
import test from "node:test";
import { pruneSettings, readSettings, resolveFiammettaRule } from "./settings.ts";
import { defaultMoodSettings } from "./types.ts";
test("saved simulation preferences restore only for the associated schedule", () => {
  const settings={...defaultMoodSettings(),cycles:3,idle:{"1:0:阿米娅":{enabled:false}}};
  const raw=JSON.stringify({signature:"one",settings});
  assert.deepEqual(readSettings(raw,"one"),settings);
  assert.deepEqual(readSettings(raw,"another"),defaultMoodSettings());
  assert.deepEqual(readSettings("{broken","one"),defaultMoodSettings());
  assert.deepEqual(readSettings(JSON.stringify({signature:"one",settings:{...settings,cycles:100}}),"one"),defaultMoodSettings());
});
test("removed shifts/operators/dorms cannot retain hidden simulation overrides", () => {
  const settings={...defaultMoodSettings(),cycles:3,
    fiammetta:{0:{enabled:true,mode:"specified" as const,wait:true},4:{enabled:false,mode:"auto" as const,wait:false}},
    idle:{"0:0:阿米娅":{enabled:true,dorm:"deleted"},"0:0:锡兰":{enabled:false},"2:4:阿米娅":{enabled:false}}};
  const next=pruneSettings(settings,2,new Set(["阿米娅"]),new Set(["dorm_1"]));
  assert.deepEqual(Object.keys(next.fiammetta),["0"]);
  assert.deepEqual(next.idle,{"0:0:阿米娅":{enabled:true}});
  assert.equal(settings.idle["0:0:阿米娅"].dorm,"deleted","pruning must not mutate saved state");
});
test("resolveFiammettaRule disables specified mode without named target and readSettings accepts omitted enabled", () => {
  assert.deepEqual(resolveFiammettaRule(undefined, null), { enabled: false, mode: "specified", wait: false });
  assert.deepEqual(resolveFiammettaRule({ enabled: true, mode: "specified", wait: false }, ""), { enabled: false, mode: "specified", wait: false });
  assert.deepEqual(resolveFiammettaRule(undefined, "阿米娅"), { enabled: true, mode: "specified", wait: false });
  assert.deepEqual(resolveFiammettaRule({ mode: "specified", wait: true }, "阿米娅"), { enabled: true, mode: "specified", wait: true });
  assert.deepEqual(resolveFiammettaRule({ enabled: false, mode: "specified", wait: false }, "阿米娅"), { enabled: false, mode: "specified", wait: false });
  assert.deepEqual(resolveFiammettaRule(undefined, null).enabled, false);
  assert.deepEqual(resolveFiammettaRule({ mode: "previous", wait: false }, null), { enabled: false, mode: "previous", wait: false });
  assert.deepEqual(resolveFiammettaRule({ mode: "auto" }, null), { enabled: false, mode: "auto", wait: false });
  assert.deepEqual(resolveFiammettaRule({ enabled: true, mode: "previous" }, null), { enabled: true, mode: "previous", wait: false });

  const omittedEnabled = { ...defaultMoodSettings(), fiammetta: { 0: { mode: "specified" as const, wait: true } } };
  const restored = readSettings(JSON.stringify({ signature: "sig", settings: omittedEnabled }), "sig");
  assert.deepEqual(restored.fiammetta[0], { mode: "specified", wait: true });

  const developLegacy = {
    ...defaultMoodSettings(),
    cycles: 2,
    fiammetta: { 0: { mode: "previous" as const }, 1: { enabled: true, mode: "auto" as const } },
    idle: { "0:0:阿米娅": { enabled: false } },
  };
  const restoredLegacy = readSettings(JSON.stringify({ signature: "sig", settings: developLegacy }), "sig");
  assert.deepEqual(restoredLegacy, developLegacy);
});
