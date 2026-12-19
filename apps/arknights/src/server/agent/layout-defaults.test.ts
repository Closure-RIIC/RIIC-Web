import assert from "node:assert/strict";
import test from "node:test";

import type { BaseBlueprint, PresetDef } from "@riic/arknights-domain/types";
import { layoutRoomLevels, resolveScheduleLayout } from "./layout-defaults.ts";

function layout(
  template: string,
  tradeLevels: number[],
  factoryLevels: number[],
  tradeOrders: Array<"gold" | "originium">,
  recipes: Array<"gold" | "battle_record" | "originium">,
): BaseBlueprint {
  return {
    template,
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      ...tradeLevels.map((level, index) => ({
        id: `trade_${index + 1}`,
        kind: "trade_post" as const,
        level,
        product: { trade: { order: tradeOrders[index] ?? "gold" } },
      })),
      ...factoryLevels.map((level, index) => ({
        id: `manu_${index + 1}`,
        kind: "factory" as const,
        level,
        product: { factory: { recipe: recipes[index] ?? "gold" } },
      })),
    ],
  };
}

const presets: PresetDef[] = [
  { label: "243", trading: 2, manufacture: 4, power: 3, layout: layout("243", [3, 3], [3, 3, 3, 3], ["gold", "gold"], ["gold", "gold", "battle_record", "battle_record"]) },
  { label: "153", trading: 1, manufacture: 5, power: 3, layout: layout("153", [3], [3, 3, 3, 3, 3], ["gold"], ["gold", "gold", "gold", "battle_record", "battle_record"]) },
];
const buildBlueprint = (preset: PresetDef) => structuredClone(preset.layout);

// Same room counts as 243, but very different actual levels and products.
const actual243 = layout("243", [3, 2], [3, 2, 2, 1], ["originium", "gold"], ["originium", "battle_record", "gold", "gold"]);

test("uses the detailed Skland layout instead of rebuilding the 243 preset", () => {
  const resolved = resolveScheduleLayout({
    skland: { layoutLabel: "243", layoutSuggestion: actual243, layoutWarning: null },
    presets,
    buildBlueprint,
  });
  assert.equal(resolved.layoutSource, "skland_layout");
  assert.equal(resolved.usesActualLayout, true);
  assert.equal(resolved.layoutWarning, null);
  assert.deepEqual(resolved.layout, actual243);
  assert.deepEqual(layoutRoomLevels(resolved.layout), { tradePosts: [3, 2], factories: [3, 2, 2, 1] });
  // The canonical template really is different; this guards the fixture itself.
  const canonical = buildBlueprint(presets[0]);
  assert.deepEqual(canonical.rooms.filter((room) => room.kind === "trade_post").map((room) => room.level), [3, 3]);
  assert.notDeepEqual(resolved.layout, canonical);
});

test("confirming the preview label keeps actual room levels", () => {
  const resolved = resolveScheduleLayout({
    requestedPreset: "243",
    skland: { layoutLabel: "243", layoutSuggestion: actual243, layoutWarning: null },
    presets,
    buildBlueprint,
  });
  assert.equal(resolved.usesActualLayout, true);
  assert.equal(resolved.layoutSource, "skland_layout");
  assert.deepEqual(layoutRoomLevels(resolved.layout), { tradePosts: [3, 2], factories: [3, 2, 2, 1] });
});

test("explicitly requesting another preset uses that canonical template and says so", () => {
  const resolved = resolveScheduleLayout({
    requestedPreset: "153",
    skland: { layoutLabel: "243", layoutSuggestion: actual243, layoutWarning: null },
    presets,
    buildBlueprint,
  });
  assert.equal(resolved.preset.label, "153");
  assert.equal(resolved.layoutSource, "explicit_preset");
  assert.equal(resolved.usesActualLayout, false);
  assert.deepEqual(resolved.layout, buildBlueprint(presets[1]));
  assert.match(resolved.layoutWarning ?? "", /当前游戏内布局为 243/);
  assert.match(resolved.layoutWarning ?? "", /标准预设模板/);
});

test("saved-plan fallback only supplies a template and carries a warning", () => {
  const resolved = resolveScheduleLayout({
    skland: null,
    sklandError: "当前浏览器没有可用的森空岛登录态",
    savedPlanPresetLabels: [null, "243"],
    presets,
    buildBlueprint,
  });
  assert.equal(resolved.layoutSource, "saved_plan");
  assert.equal(resolved.usesActualLayout, false);
  assert.deepEqual(resolved.layout, buildBlueprint(presets[0]));
  assert.deepEqual(layoutRoomLevels(resolved.layout), { tradePosts: [3, 3], factories: [3, 3, 3, 3] });
  assert.match(resolved.layoutWarning ?? "", /不代表当前游戏内房间等级、配方或订单/);
  assert.match(resolved.layoutWarning ?? "", /森空岛登录态/);
});

test("no actual layout and no saved plan clearly reports the 243 fallback", () => {
  const resolved = resolveScheduleLayout({
    skland: { layoutLabel: null, layoutSuggestion: null, layoutWarning: "森空岛布局为 3 贸易 / 4 制造 / 2 发电，当前预设暂不支持。" },
    presets,
    buildBlueprint,
    fallbackLabel: "243",
  });
  assert.equal(resolved.layoutSource, "fallback");
  assert.equal(resolved.usesActualLayout, false);
  assert.deepEqual(resolved.layout, buildBlueprint(presets[0]));
  assert.match(resolved.layoutWarning ?? "", /当前预设暂不支持/);
  assert.match(resolved.layoutWarning ?? "", /不代表当前游戏内实际布局/);
});

test("a label without the detailed suggestion is not treated as the actual layout", () => {
  const resolved = resolveScheduleLayout({
    skland: { layoutLabel: "243", layoutSuggestion: null, layoutWarning: null },
    presets,
    buildBlueprint,
  });
  assert.equal(resolved.layoutSource, "fallback");
  assert.equal(resolved.usesActualLayout, false);
  assert.deepEqual(resolved.layout, buildBlueprint(presets[0]));
  assert.match(resolved.layoutWarning ?? "", /不再代表|不代表|没有返回可用的当前布局/);
});
