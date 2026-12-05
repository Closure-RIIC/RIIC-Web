import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import test from "node:test";

import { presentRoomEfficiency } from "@riic/arknights-domain/efficiency";
import { shiftToRows } from "./schedule.ts";
import type { ContractRoomEfficiencyDetail, ContractScheduleShift } from "@riic/contracts/solver-http";
import type { BaseBlueprint, TrainingRoomShift } from "@riic/arknights-domain/types";

const layout: BaseBlueprint = {
  template: "243",
  drone_cap: 235,
  scenario: {},
  rooms: [
    { id: "control", kind: "control_center", level: 5 },
    { id: "training_room", kind: "training_room", level: 3 },
  ],
};

function makeShift(
  rooms: ContractScheduleShift["rooms"],
  events: ContractScheduleShift["events"] = {},
): ContractScheduleShift {
  return {
    index: 0,
    duration_hours: 12,
    efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    events,
    rooms,
  };
}

const shiftWithControl = makeShift([
  { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] },
]);

function trainingRow(trainingShift?: TrainingRoomShift) {
  const shift = makeShift(
    [
      ...shiftWithControl.rooms,
      ...(trainingShift
        ? [{
          room_id: "training_room",
          facility: "training_room" as const,
          level: 3,
          slots: [
            { operator: trainingShift.trainee ?? null },
            { operator: trainingShift.trainer ?? null },
          ],
        }]
        : []),
    ],
    trainingShift?.trainer ? { training_assist: trainingShift.trainer } : {},
  );
  const row = shiftToRows(shift, layout).find((candidate) => candidate.group === "training");
  assert.ok(row);
  return row;
}

test("adds two named empty training positions for plans without optional training data", () => {
  const row = trainingRow();
  assert.equal(row.roomId, "training_room");
  assert.equal(row.level, 3);
  assert.equal(row.rule, "训练位与协助位分别排班");
  assert.deepEqual(row.positionSlots, [
    { position: "trainee", positionLabel: "训练位" },
    { position: "trainer", positionLabel: "协助位" },
  ]);
  assert.deepEqual(row.operatorSlots, []);
});

test("keeps each training shift independent and preserves an empty leading position", () => {
  const first = trainingRow({ trainee: "能天使", trainer: "德克萨斯" });
  const second = trainingRow({ trainee: null, trainer: "拉普兰德" });

  assert.deepEqual(first.positionSlots?.map((position) => position.slot?.name ?? null), ["能天使", "德克萨斯"]);
  assert.deepEqual(second.positionSlots?.map((position) => position.slot?.name ?? null), [null, "拉普兰德"]);
  assert.deepEqual(second.operatorSlots.map((slot) => slot.name), ["拉普兰德"]);
  assert.equal(shiftWithControl.rooms.some((room) => room.facility === "training_room"), false);
});

test("also adds the training room while only a layout is available", () => {
  const row = shiftToRows(undefined, layout).find((candidate) => candidate.group === "training");
  assert.deepEqual(row?.positionSlots?.map((position) => position.positionLabel), ["训练位", "协助位"]);
});

test("omits unavailable efficiency and marks Lancet-2 when its power room omits total efficiency", () => {
  const powerLayout: BaseBlueprint = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "power_1", kind: "power_plant", level: 3 },
      { id: "power_2", kind: "power_plant", level: 3 },
    ],
  };
  const shift = makeShift([
    {
      room_id: "power_1",
      facility: "power_plant",
      level: 3,
      slots: [{ operator: "Castle-3" }],
      efficiency: { order_multiplier: 1 } as unknown as ContractRoomEfficiencyDetail,
    },
    {
      room_id: "power_2",
      facility: "power_plant",
      level: 3,
      slots: [{ operator: "Lancet-2" }],
      efficiency: { order_multiplier: 1 } as unknown as ContractRoomEfficiencyDetail,
    },
  ]);

  const rows = shiftToRows(shift, powerLayout);
  const firstPower = rows.find((row) => row.roomId === "power_1");
  const lancetPower = rows.find((row) => row.roomId === "power_2");

  assert.equal(firstPower?.efficiency?.total_efficiency, undefined);
  assert.equal(presentRoomEfficiency("power", firstPower?.efficiency), null);
  assert.equal(firstPower?.operatorSlots[0]?.portraitAlert, undefined);
  assert.equal(lancetPower?.efficiency?.total_efficiency, 0);
  assert.equal(presentRoomEfficiency("power", lancetPower?.efficiency), null);
  assert.equal(lancetPower?.operatorSlots[0]?.portraitAlert, "missing-power-efficiency");
});

test("rows carry the shift's own product label instead of the layout's", () => {
  const productLayout: BaseBlueprint = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "gold" } } },
      { id: "manu_2", kind: "factory", level: 3, product: { factory: { recipe: "gold" } } },
    ],
  };
  const productShift = makeShift([
    { room_id: "trade_1", facility: "trade_post", level: 3, product: { trade: { order: "originium" } }, slots: [] },
    { room_id: "manu_1", facility: "factory", level: 3, product: { factory: { recipe: "battle_record" } }, slots: [] },
    { room_id: "manu_2", facility: "factory", level: 3, product: { factory: { recipe: "originium" } }, slots: [] },
  ]);

  const rows = shiftToRows(productShift, productLayout);
  const labelOf = (roomId: string) => rows.find((row) => row.roomId === roomId)?.product;

  // 贸易站读到的是这一班的开采协力，而不是布局里的龙门商法
  assert.equal(labelOf("trade_1"), "开采协力");
  // 制造站按房间分组解析，不能落空、也不能被当成贸易产物
  assert.equal(labelOf("manu_1"), "作战记录");
  assert.equal(labelOf("manu_2"), "源石碎片");
  assert.deepEqual(rows.find(row => row.roomId === "trade_1")?.roomProduct, { trade: { order: "originium" } });
  assert.deepEqual(rows.find(row => row.roomId === "manu_1")?.roomProduct, { factory: { recipe: "battle_record" } });
  assert.deepEqual(rows.find(row => row.roomId === "manu_2")?.roomProduct, { factory: { recipe: "originium" } });
});

test("shift without product falls back cleanly to layout products while layoutToRows mirrors blueprint products", () => {
  const productLayout: BaseBlueprint = {
    template: "243", drone_cap: 235, scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "gold" } } },
    ],
  };
  const shift = makeShift([
    { room_id: "trade_1", facility: "trade_post", level: 3, slots: [] },
    { room_id: "manu_1", facility: "factory", level: 3, slots: [] },
  ]);
  for (const rows of [shiftToRows(shift, productLayout), shiftToRows(undefined, productLayout)]) {
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.find((row) => row.roomId === "trade_1")?.roomProduct, { trade: { order: "gold" } });
    assert.deepEqual(rows.find((row) => row.roomId === "manu_1")?.roomProduct, { factory: { recipe: "gold" } });
  }
});
