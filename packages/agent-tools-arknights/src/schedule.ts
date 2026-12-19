import { PRESETS, buildBlueprint, factoryRecipeFor, tradeOrderFor, updateFactoryRecipe, updateRoomLevel, updateTradeOrder } from "@riic/arknights-domain/blueprint";
import type { FactoryRecipe } from "@riic/arknights-domain/factory-recipes";
import type { TradeOrder } from "@riic/arknights-domain/blueprint";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import type { definitions } from "./definitions.ts";
import type { z } from "zod";

type SolveScenario = "balanced" | "orundum" | "money";

/** 搓玉场景默认配方（按布局预设）。153/252 没有搓玉默认配置。 */
const ORUNDUM_SCENARIOS: Partial<Record<string, { tradeOrders: TradeOrder[]; manufactureRecipes: FactoryRecipe[]; roomLevelOverrides?: Record<string, number> }>> = {
  "243": {
    tradeOrders: ["gold", "originium"],
    manufactureRecipes: ["gold", "gold", "battle_record", "originium"],
  },
  "333": {
    tradeOrders: ["gold", "gold", "originium"],
    manufactureRecipes: ["gold", "gold", "originium"],
  },
  "342": {
    tradeOrders: ["gold", "gold", "originium"],
    manufactureRecipes: ["gold", "gold", "gold", "originium"],
    roomLevelOverrides: { manu_1: 2, manu_2: 2, manu_4: 3, trade_3: 3 },
  },
};

/** 按场景把配方/订单应用到布局；返回应用后的说明。搓玉会做必要的房间等级修正。 */
function applyScenario(
  layout: BaseBlueprint,
  presetLabel: string,
  scenario: SolveScenario
): { layout: BaseBlueprint; scenarioNote: string } {
  if (scenario === "orundum") {
    const config = ORUNDUM_SCENARIOS[presetLabel];
    if (!config) {
      return { layout, scenarioNote: `${presetLabel} 布局当前没有标准搓玉默认配置，已沿用布局默认配方；如需使用内置搓玉配置请换 243/333/342 布局。` };
    }
    let next = layout;
    for (const [roomId, level] of Object.entries(config.roomLevelOverrides ?? {})) {
      next = updateRoomLevel(next, roomId, level);
    }
    const factoryRooms = next.rooms.filter((room) => room.kind === "factory");
    for (const [index, recipe] of config.manufactureRecipes.entries()) {
      const room = factoryRooms[index];
      if (room) next = updateFactoryRecipe(next, room.id, recipe);
    }
    const tradeRooms = next.rooms.filter((room) => room.kind === "trade_post");
    for (const [index, order] of config.tradeOrders.entries()) {
      const room = tradeRooms[index];
      if (room) next = updateTradeOrder(next, room.id, order);
    }
    return { layout: next, scenarioNote: "搓玉默认配置已应用（贸易线 + 碎片线两条都配齐）。" };
  }
  if (scenario === "money") {
    let next = layout;
    const factoryRooms = next.rooms.filter((room) => room.kind === "factory");
    for (const room of factoryRooms) next = updateFactoryRecipe(next, room.id, "gold");
    const tradeRooms = next.rooms.filter((room) => room.kind === "trade_post");
    for (const room of tradeRooms) next = updateTradeOrder(next, room.id, "gold");
    return { layout: next, scenarioNote: "产钱配置已应用：全部贸易站交龙门商法、全部制造站产赤金。" };
  }
  return { layout, scenarioNote: "沿用布局默认配方。" };
}

export type ScheduleInput = z.infer<typeof definitions.solve_schedule.inputSchema>;

/** Layout and scene own the preset products. Other edits keep any custom
 * room assignments, including their order. Never mutate the earlier card. */
export function reviseSchedule(previous: ScheduleInput, changes: ScheduleInput): ScheduleInput {
  const reset = (changes.layoutPreset !== undefined && changes.layoutPreset !== previous.layoutPreset)
    || (changes.scene !== undefined && changes.scene !== previous.scene);
  const next = { ...previous };
  if (reset) {
    delete next.manufactureRecipes;
    delete next.tradeOrders;
  }
  return { ...next, ...changes };
}

/** The card and the solver use the very same level corrections and room order. */
export function schedulePreview(input: ScheduleInput) {
  const presetLabel = input.layoutPreset ?? "243";
  const preset = PRESETS.find((candidate) => candidate.label === presetLabel);
  if (!preset) throw new Error("Invalid layout");
  let layout: BaseBlueprint = buildBlueprint(preset);
  const scenario = input.scene ?? "balanced";
  const applied = applyScenario(layout, presetLabel, scenario);
  layout = applied.layout;
  if (input.manufactureRecipes?.length) {
    const factoryRooms = layout.rooms.filter((room) => room.kind === "factory");
    for (const [index, recipe] of input.manufactureRecipes.entries()) {
      const room = factoryRooms[index];
      if (room) layout = updateFactoryRecipe(layout, room.id, recipe as FactoryRecipe);
    }
  }
  if (input.tradeOrders?.length) {
    const tradeRooms = layout.rooms.filter((room) => room.kind === "trade_post");
    for (const [index, order] of input.tradeOrders.entries()) {
      const room = tradeRooms[index];
      if (room) layout = updateTradeOrder(layout, room.id, order as TradeOrder);
    }
  }
  const recipes = layout.rooms
    .filter((room) => room.kind === "factory")
    .map((room) => factoryRecipeFor(room));
  const tradeOrders = layout.rooms
    .filter((room) => room.kind === "trade_post")
    .map((room) => tradeOrderFor(room));
  // A room-level correction can reject an order. Check the effective rooms,
  // including explicit overrides, before offering a paid solve.
  const missingOrundum = scenario === "orundum" && (!recipes.includes("originium") || !tradeOrders.includes("originium"));
  const scenarioNote = missingOrundum
    ? "当前方案无法搓玉。请同时配置源石碎片和开采协力订单，或换用 243、333、342 的搓玉默认配置。"
    : input.manufactureRecipes?.length || input.tradeOrders?.length
      ? "已按指定配方或订单调整，以实际制造产物和贸易订单为准。" : applied.scenarioNote;
  return { layout, presetLabel, scenario, scenarioNote, missingOrundum, recipes, tradeOrders };
}
