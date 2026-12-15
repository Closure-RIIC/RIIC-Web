import test from "node:test";
import assert from "node:assert/strict";
import { reviseSchedule, schedulePreview, type ScheduleInput } from "./schedule.ts";
import { definitions } from "./definitions.ts";

test("all fifteen layout/scene cards round-trip into the exact solver layout", () => {
  for (const layoutPreset of ["243", "153", "252", "333", "342"] as const) {
    for (const scene of ["balanced", "money", "orundum"] as const) {
      const proposed: ScheduleInput = { layoutPreset, scene };
      const card = schedulePreview(proposed);
      const confirmed = definitions.solve_schedule.inputSchema.strict().parse({
        ...proposed, manufactureRecipes: card.recipes, tradeOrders: card.tradeOrders,
      });
      assert.deepEqual(schedulePreview(confirmed).layout, card.layout, `${layoutPreset}/${scene}`);
      assert.equal(card.recipes.length, Number(layoutPreset[1]));
      assert.equal(card.tradeOrders.length, Number(layoutPreset[0]));
    }
  }
});

test("342 orundum preview includes the actual facility corrections and effective products", () => {
  const preview = schedulePreview({ layoutPreset: "342", scene: "orundum" });
  const level = (id: string) => preview.layout.rooms.find(room => room.id === id)?.level;
  assert.equal(level("manu_1"), 2);
  assert.equal(level("manu_2"), 2);
  assert.equal(level("manu_4"), 3);
  assert.equal(level("trade_3"), 3);
  assert.deepEqual(preview.tradeOrders, ["gold", "gold", "originium"]);
  assert.deepEqual(preview.recipes, ["gold", "gold", "gold", "originium"]);
});

test("153 accepts explicit orundum production without a separate layout prohibition", () => {
  const preview = schedulePreview({ layoutPreset: "153", scene: "orundum",
    manufactureRecipes: ["gold", "gold", "gold", "gold", "originium"], tradeOrders: ["originium"] });
  assert.ok(preview.recipes.includes("originium"));
  assert.deepEqual(preview.tradeOrders, ["originium"]);
  assert.equal(preview.missingOrundum, false);
  assert.doesNotMatch(preview.scenarioNote, /没有标准|默认配方/);
});

test("the effective products, not a layout name, determine whether the requested orundum line works", () => {
  for (const layoutPreset of ["153", "252"] as const) {
    assert.equal(schedulePreview({ layoutPreset, scene: "orundum" }).missingOrundum, true);
    assert.equal(schedulePreview({ layoutPreset, scene: "money" }).missingOrundum, false);
    assert.equal(schedulePreview({ layoutPreset, scene: "orundum",
      manufactureRecipes: ["originium", "originium", "originium", "originium", "originium"],
      tradeOrders: ["originium"] }).missingOrundum, false);
  }
  const base = { layoutPreset: "243", scene: "orundum" } as const;
  assert.equal(schedulePreview(base).missingOrundum, false);
  assert.equal(schedulePreview({ ...base, tradeOrders: ["gold", "gold"] }).missingOrundum, true);
  assert.equal(schedulePreview({ ...base, manufactureRecipes: ["gold", "gold", "gold", "gold"] }).missingOrundum, true);
});

test("confirmation rejects billing, gateway, and arbitrary layout overrides", () => {
  const schema = definitions.solve_schedule.inputSchema.strict();
  for (const extra of [{ points: 0 }, { gateway: false }, { layout: { rooms: [] } }]) {
    assert.equal(schema.safeParse({ layoutPreset: "243", ...extra }).success, false);
  }
});

test("single-field revisions preserve room order but a new scene or layout rebuilds its defaults", () => {
  const previous: ScheduleInput = { layoutPreset: "333", scene: "orundum", fiammettaEnable: true,
    boxSource: "maa", rotation: "abc_12_6_6", manufactureRecipes: ["originium", "gold", "gold"],
    tradeOrders: ["originium", "gold", "gold"] };
  const change = reviseSchedule(previous, { layoutPreset: "333", rotation: "single_24", fiammettaEnable: false });
  assert.deepEqual(change, { ...previous, rotation: "single_24", fiammettaEnable: false });
  const newLayout = reviseSchedule(previous, { layoutPreset: "243" });
  assert.deepEqual(schedulePreview(newLayout).recipes, ["gold", "gold", "battle_record", "originium"]);
  assert.deepEqual(schedulePreview(newLayout).tradeOrders, ["gold", "originium"]);
  const newScene = reviseSchedule(previous, { scene: "money", manufactureRecipes: ["battle_record"] });
  assert.deepEqual(schedulePreview(newScene).recipes, ["battle_record", "gold", "gold"]);
  assert.deepEqual(schedulePreview(newScene).tradeOrders, ["gold", "gold", "gold"]);
  assert.equal(previous.manufactureRecipes?.[0], "originium");
});
