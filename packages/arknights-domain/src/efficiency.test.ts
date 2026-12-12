import assert from "node:assert/strict";
import test from "node:test";
import messages from "../messages/zh-CN/efficiency.json" with { type: "json" };
import { registerMessages } from "./i18n/localize.ts";

import { normalizeServeRoomEfficiency, presentRoomEfficiency } from "./efficiency.ts";
registerMessages("zh-CN", { efficiency: messages });

test("normalizes backend total efficiency to the shared final_efficiency field", () => {
  assert.deepEqual(normalizeServeRoomEfficiency({
    room_id: "trade_1",
    trade_efficiency: 3.337,
    trade_skill_efficiency: 1.32,
  }), {
    room_id: "trade_1",
    final_efficiency: 3.337,
    trade_score: 3.337,
    trade_skill_pct: 132,
  });
  assert.equal(normalizeServeRoomEfficiency({
    room_id: "manu_1",
    final_efficiency: 2.5,
    manufacture_efficiency: 2.36,
  }).final_efficiency, 2.5);
});

test("trade formula uses base + equivalent + global and marks the equivalent multiplier", () => {
  const result = presentRoomEfficiency("trading", {
    base_efficiency: 1.03,
    equivalent_efficiency: 0.72,
    global_efficiency: 0.17,
    trade_equivalent_efficiency: 1.78,
  });
  assert.equal(result?.primaryValue, "192%");
  assert.deepEqual(result?.details, [
    { label: "", value: "103%", operator: "=" },
    { label: "技能效率", value: "72%", operator: "+" },
    { label: "跨设施", value: "17%", operator: "+", kind: "cross-station" },
    { label: "", value: "等效 178% 技能效率" },
  ]);
});

test("manufacture formula uses base + equivalent + global without a multiplier", () => {
  const result = presentRoomEfficiency("manufacture", {
    base_efficiency: 1.02,
    equivalent_efficiency: 1.3,
    global_efficiency: 0.06,
  });
  assert.equal(result?.primaryValue, "238%");
  assert.deepEqual(result?.details, [
    { label: "", value: "102%", operator: "=" },
    { label: "技能效率", value: "130%", operator: "+" },
    { label: "跨设施", value: "6%", operator: "+", kind: "cross-station" },
  ]);
});

test("manufacture formula still uses new fields when global is absent (zero skipped)", () => {
  const result = presentRoomEfficiency("manufacture", {
    base_efficiency: 1.02,
    equivalent_efficiency: 1.3,
  });
  assert.equal(result?.primaryValue, "232%");
  assert.deepEqual(result?.details, [
    { label: "", value: "102%", operator: "=" },
    { label: "技能效率", value: "130%", operator: "+" },
  ]);
});

test("manufacture formula puts the final result before proven additive terms", () => {
  const result = presentRoomEfficiency("manufacture", {
    manu_score: 236,
    manu_prod_skill: 130,
    manu_display_pct: 136,
  });

  assert.equal(result?.primaryValue, "236%");
  assert.equal(result?.primaryLabel, undefined);
  assert.deepEqual(result?.details, [
    { label: "", value: "100%", operator: "=" },
    { label: "纯技能", value: "130%", operator: "+" },
    { label: "跨设施", value: "6%", operator: "+", kind: "cross-station" },
  ]);
});

test("legacy manufacture bonus keeps an unsplit resident and global remainder", () => {
  const result = presentRoomEfficiency("manufacture", {
    manu_prod_total: 111,
    manu_prod_skill: 105,
  });
  assert.equal(result?.primaryValue, "211%");
  assert.deepEqual(result?.details.slice(0, 3), [
    { label: "", value: "100%", operator: "=" },
    { label: "纯技能", value: "105%", operator: "+" },
    { label: "综合加成", value: "6%", operator: "+" },
  ]);
});

test("trade formula combines resident and global efficiency and separates its mechanic multiplier", () => {
  const result = presentRoomEfficiency("trading", {
    final_efficiency: 3.337,
    trade_score: 3.337,
    trade_pct: 135,
    trade_skill_pct: 132,
    trade_gold_pct: 42,
  });
  assert.equal(result?.primaryValue, "333.7%");
  assert.deepEqual(result?.details, [
    { label: "", value: "100%", operator: "=" },
    { label: "综合加成", value: "135%", operator: "+" },
    { label: "订单机制", value: "1.42", operator: "×" },
  ]);
});

test("HTTP DTO real shapes select efficiency strictly by facility and preserve truly-zero rooms", () => {
  const manuRoom = normalizeServeRoomEfficiency({
    room_id: "manu_1",
    operator_count: 3,
    trade_efficiency: 0,
    trade_skill_efficiency: 0,
    manufacture_efficiency: 1.8,
    manufacture_skill_efficiency: 0.72,
    power_efficiency: 0,
    power_skill_efficiency: 0,
    total_efficiency: 1.8,
    base_efficiency: 1.03,
    global_efficiency: 0.05,
    equivalent_efficiency: 0.72,
    order_multiplier: 1,
  }, "factory");
  assert.equal(manuRoom.final_efficiency, 1.8);
  assert.equal(manuRoom.manu_score, 180);
  assert.equal(manuRoom.manu_prod_skill, 72);
  assert.equal("trade_score" in manuRoom, false);
  assert.equal("power_score" in manuRoom, false);

  const powerRoom = normalizeServeRoomEfficiency({
    room_id: "power_1",
    operator_count: 1,
    trade_efficiency: 0,
    trade_skill_efficiency: 0,
    manufacture_efficiency: 0,
    manufacture_skill_efficiency: 0,
    power_efficiency: 1.35,
    power_skill_efficiency: 0.3,
    total_efficiency: 1.35,
    equivalent_efficiency: 0.3,
    order_multiplier: 1,
  }, "power_plant");
  assert.equal(powerRoom.final_efficiency, 1.35);
  assert.equal(powerRoom.power_score, 135);
  assert.equal(powerRoom.power_skill_pct, 30);
  assert.equal("trade_score" in powerRoom, false);
  assert.equal("manu_score" in powerRoom, false);

  const zeroTradeRoom = normalizeServeRoomEfficiency({
    room_id: "trade_empty",
    operator_count: 0,
    trade_efficiency: 0,
    trade_skill_efficiency: 0,
    manufacture_efficiency: 0,
    manufacture_skill_efficiency: 0,
    power_efficiency: 0,
    power_skill_efficiency: 0,
    total_efficiency: 0,
    order_multiplier: 1,
  }, "trade_post");
  assert.equal(zeroTradeRoom.final_efficiency, 0);
  assert.equal(zeroTradeRoom.trade_score, 0);

  const zeroManuRoom = normalizeServeRoomEfficiency({
    room_id: "manu_empty",
    operator_count: 0,
    trade_efficiency: 0,
    manufacture_efficiency: 0,
    power_efficiency: 0,
    total_efficiency: 0,
    order_multiplier: 1,
  }, "factory");
  assert.equal(zeroManuRoom.final_efficiency, 0);
  assert.equal(zeroManuRoom.manu_score, 0);

  const zeroPowerRoom = normalizeServeRoomEfficiency({
    room_id: "power_empty",
    operator_count: 0,
    trade_efficiency: 0,
    manufacture_efficiency: 0,
    power_efficiency: 0,
    total_efficiency: 0,
    order_multiplier: 1,
  }, "power_plant");
  assert.equal(zeroPowerRoom.final_efficiency, 0);
  assert.equal(zeroPowerRoom.power_score, 0);
});

test("local Rust serve omitted-zero efficiency shapes emit final_efficiency: 0 for trade, factory, and power_plant", () => {
  const omittedZeroTrade = normalizeServeRoomEfficiency({
    room_id: "trade_empty",
    operator_count: 0,
    order_multiplier: 1,
  }, "trade_post");
  assert.equal(omittedZeroTrade.final_efficiency, 0);

  const omittedZeroFactory = normalizeServeRoomEfficiency({
    room_id: "manu_empty",
    operator_count: 0,
    order_multiplier: 1,
  }, "factory");
  assert.equal(omittedZeroFactory.final_efficiency, 0);

  const omittedZeroPower = normalizeServeRoomEfficiency({
    room_id: "power_empty",
    operator_count: 0,
    order_multiplier: 1,
  }, "power_plant");
  assert.equal(omittedZeroPower.final_efficiency, 0);

  const nonProductionRoom = normalizeServeRoomEfficiency({
    room_id: "control_1",
    operator_count: 0,
    order_multiplier: 1,
  }, "control_center");
  assert.equal("final_efficiency" in nonProductionRoom, false);
});
