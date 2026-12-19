import type { BaseBlueprint, PresetDef } from "@riic/arknights-domain/types";

export type LayoutSource = "skland_layout" | "explicit_preset" | "saved_plan" | "fallback";

export const LAYOUT_SOURCE_LABELS: Record<LayoutSource, string> = {
  skland_layout: "来自当前游戏内基建布局（含实际房间等级与产物）",
  explicit_preset: "用户明确指定的标准预设模板",
  saved_plan: "来自最近一次保存排班所用的预设模板（非当前游戏内布局）",
  fallback: "未读取到当前游戏内布局，使用默认 243 标准模板（非当前实际布局）",
};

export interface SklandLayoutCandidate {
  layoutLabel: PresetDef["label"] | null;
  layoutSuggestion: BaseBlueprint | null;
  layoutWarning: string | null;
}

export interface ResolveLayoutInput {
  /** Explicit solve_schedule(input.layoutPreset), if the caller supplied one. */
  requestedPreset?: string;
  skland: SklandLayoutCandidate | null;
  sklandError?: string | null;
  /** Most-recent-first preset labels from saved plans; labels do not carry real room levels. */
  savedPlanPresetLabels?: readonly (string | null | undefined)[];
  presets: readonly PresetDef[];
  buildBlueprint: (preset: PresetDef) => BaseBlueprint;
  fallbackLabel?: string;
}

export interface ResolvedScheduleLayout {
  preset: PresetDef;
  layout: BaseBlueprint;
  layoutSource: LayoutSource;
  layoutWarning: string | null;
  /** True only when the solver input is the detailed layout read from the game account. */
  usesActualLayout: boolean;
}

export function layoutRoomLevels(layout: BaseBlueprint) {
  return {
    tradePosts: layout.rooms.filter((room) => room.kind === "trade_post").map((room) => room.level),
    factories: layout.rooms.filter((room) => room.kind === "factory").map((room) => room.level),
  };
}

/**
 * Select the layout handed to the solver.
 *
 * A layout label such as "243" only describes room counts. The current-game
 * candidate additionally contains the actual room levels and products read
 * from Skland, so selecting it must not replace it with `buildBlueprint(preset)`.
 * An explicitly requested preset with a different label remains a deliberate
 * standard-template request.
 */
export function resolveScheduleLayout(input: ResolveLayoutInput): ResolvedScheduleLayout {
  const findPreset = (label: string | null | undefined) =>
    label ? input.presets.find((preset) => preset.label === label) : undefined;

  const skland = input.skland;
  const sklandSuggestion = skland?.layoutSuggestion ?? null;
  const sklandPreset = sklandSuggestion ? findPreset(skland?.layoutLabel) : undefined;
  const actual = sklandPreset && sklandSuggestion
    ? {
        preset: sklandPreset,
        layout: structuredClone(sklandSuggestion),
        layoutSource: "skland_layout" as const,
        layoutWarning: skland?.layoutWarning ?? null,
        usesActualLayout: true,
      }
    : null;

  if (input.requestedPreset !== undefined) {
    const requested = findPreset(input.requestedPreset);
    if (!requested) throw new Error(`未知布局预设：${input.requestedPreset}`);
    // The model commonly repeats the label returned by preview_solve_defaults
    // after the user confirms it. Keep the real levels whenever the requested
    // type is the current layout type.
    if (actual && requested.label === actual.preset.label) return actual;
    const otherActual = actual ? `当前游戏内布局为 ${actual.preset.label}；` : "";
    return {
      preset: requested,
      layout: input.buildBlueprint(requested),
      layoutSource: "explicit_preset",
      layoutWarning: `${otherActual}本次按明确指定的 ${requested.label} 标准预设模板计算，不使用也不改写游戏内实际房间等级与产物。`,
      usesActualLayout: false,
    };
  }

  if (actual) return actual;

  const actualProblem = skland?.layoutWarning
    ?? (input.sklandError ? `森空岛当前布局不可用：${input.sklandError}` : !skland ? "森空岛当前布局不可用。" : "森空岛没有返回可用的当前布局。");
  const savedLabel = input.savedPlanPresetLabels?.find((label) => Boolean(findPreset(label)));
  const saved = findPreset(savedLabel);
  if (saved) {
    return {
      preset: saved,
      layout: input.buildBlueprint(saved),
      layoutSource: "saved_plan",
      layoutWarning: `${actualProblem} 现回退为最近保存排班记录的 ${saved.label} 标准预设模板；它不代表当前游戏内房间等级、配方或订单。`,
      usesActualLayout: false,
    };
  }

  const fallback = findPreset(input.fallbackLabel ?? "243") ?? input.presets[0];
  if (!fallback) throw new Error("没有可用的布局预设。");
  return {
    preset: fallback,
    layout: input.buildBlueprint(fallback),
    layoutSource: "fallback",
    layoutWarning: `${actualProblem} 现回退为默认 ${fallback.label} 标准模板；它不代表当前游戏内实际布局。`,
    usesActualLayout: false,
  };
}
