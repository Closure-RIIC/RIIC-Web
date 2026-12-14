import test from "node:test";
import assert from "node:assert/strict";
import { schedulePreview, type ScheduleInput } from "./schedule.ts";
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
});

test("confirmation rejects billing, gateway, and arbitrary layout overrides", () => {
  const schema = definitions.solve_schedule.inputSchema.strict();
  for (const extra of [{ points: 0 }, { gateway: false }, { layout: { rooms: [] } }]) {
    assert.equal(schema.safeParse({ layoutPreset: "243", ...extra }).success, false);
  }
});
