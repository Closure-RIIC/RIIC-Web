import type { AppLocale } from "@riic/contracts/locale";
import type { ContractRotationPreset, ContractSolveRotationInput } from "@riic/contracts/solver-http";
import { localize as rotationText } from "./i18n/helpers/RotationLabels.ts";
import { localize as localize_rotation_settings } from "./i18n/helpers/rotation_settings.ts";
import type { RotationProfile, RotationTiming, RotationTopology } from "./types";

export type RotationOption = {
  profile: RotationProfile;
  label: string;
  durations: number[];
};

export const DEFAULT_ROTATION_PROFILE: RotationProfile = "abc_12_6_6";

export const ROTATION_OPTIONS: RotationOption[] = [
  { profile: "abc_12_6_6", label: "一天三换三班倒", durations: [12, 6, 6] },
  { profile: "main_backup_12_12", label: "主备轮换", durations: [12, 12] },
  { profile: "abc_12_12_12", label: "一天两换三班倒", durations: [12, 12, 12] },
  { profile: "main_backup_24_24", label: "主备两班轮换", durations: [24, 24] },
  { profile: "single_24", label: "单班 24h", durations: [24] },
  { profile: "fiammetta_8_8_4_4", label: "菲亚梅塔轮换", durations: [8, 8, 4, 4] },
  { profile: "abyssal_7_5_7_5", label: "深海猎人轮换", durations: [7, 5, 7, 5] },
];

/** 计算页面的选项顺序；其余预设仍保留用于读取历史排班和复现请求。 */
export const SELECTABLE_ROTATION_OPTIONS: RotationOption[] = [
  "abc_12_12_12",
  "abc_12_6_6",
  "main_backup_24_24",
].map((profile) => ROTATION_OPTIONS.find((option) => option.profile === profile)!);

/** 旧会话里可能还保存着这些 profile，仍然要能读出来并正常展示。 */
export const LEGACY_ROTATION_PROFILES: RotationProfile[] = [
  "fiammetta_8_8_4_4",
  "abyssal_7_5_7_5",
];

const OUTPUT_ONLY_ROTATION_OPTIONS: Record<string, RotationOption> = {
  fiammetta_witch_12_12: { profile: "fiammetta_witch_12_12", label: "菲亚梅塔灵知 12/12", durations: [12, 12] },
};

/**
 * 求解器对“自定义时长”的归一化名字。它们只说明班次数，
 * 具体时长由 `schedule.shifts[].duration_hours` 提供。
 */
export const GENERIC_ROTATION_PROFILES: RotationProfile[] = [
  "generic_single",
  "generic_main_backup",
  "generic_abc",
];

const AUTO_ROTATION_OPTION: RotationOption = {
  profile: "auto",
  label: "一键自动轮换",
  durations: [24, 24],
};

/** generic_* → 班次数；不是 generic 时返回 null。 */
export function genericShiftCount(profile: RotationProfile): number | null {
  if (profile === "generic_single") return 1;
  if (profile === "generic_main_backup") return 2;
  if (profile === "generic_abc") return 3;
  return null;
}

const SUBMITTABLE_ROTATION_PROFILES: ContractRotationPreset[] = [
  ...ROTATION_OPTIONS.map(({ profile }) => profile as ContractRotationPreset),
  "auto",
];

const SUPPORTED_ROTATION_PROFILES: RotationProfile[] = [
  ...SUBMITTABLE_ROTATION_PROFILES,
  ...GENERIC_ROTATION_PROFILES,
  "fiammetta_witch_12_12",
];

export function isSubmittableRotationProfile(value: unknown): value is ContractRotationPreset {
  return typeof value === "string" && SUBMITTABLE_ROTATION_PROFILES.includes(value as ContractRotationPreset);
}

export function isRotationProfile(value: unknown): value is RotationProfile {
  return typeof value === "string" && SUPPORTED_ROTATION_PROFILES.includes(value as RotationProfile);
}

export function normalizeRotationProfile(value: unknown): RotationProfile {
  return isRotationProfile(value) ? value : DEFAULT_ROTATION_PROFILE;
}

const GENERIC_ROTATION_OPTIONS: Record<string, RotationOption> = {
  generic_single: { profile: "generic_single", label: "自定义", durations: [] },
  generic_main_backup: { profile: "generic_main_backup", label: "自定义", durations: [] },
  generic_abc: { profile: "generic_abc", label: "自定义", durations: [] },
};

/**
 * 取预设项。generic_* 没有固定时长，`durations` 返回空数组——
 * 调用方必须回到 `schedule.shifts[].duration_hours` 取真实班时。
 */
export function rotationOption(profile: RotationProfile): RotationOption {
  if (profile === "auto") return AUTO_ROTATION_OPTION;
  return ROTATION_OPTIONS.find((option) => option.profile === profile)
    ?? GENERIC_ROTATION_OPTIONS[profile]
    ?? OUTPUT_ONLY_ROTATION_OPTIONS[profile]
    ?? ROTATION_OPTIONS[0];
}

/** 固定时长；generic_* 返回空数组，表示“时长未知，看 shifts”。 */
export function rotationDurations(profile: RotationProfile): number[] {
  return [...rotationOption(profile).durations];
}

const EXTRA_ROTATION_LABELS: Partial<Record<RotationProfile, Record<AppLocale, string>>> = {
  single_24: { "zh-CN": "单班不换", "zh-TW": "單班不換", en: "Single shift" },
  fiammetta_witch_12_12: { "zh-CN": "菲亚梅塔灵知轮换", "zh-TW": "菲亞梅塔靈知輪換", en: "Fiammetta Gnosis" },
};

function rotationLabelText(profile: RotationProfile, en: AppLocale): string {
  if (profile === "generic_single") return rotationText.text(en, "generic_main_backup");
  const extra = EXTRA_ROTATION_LABELS[profile];
  if (extra) return extra[en];
  return rotationText.text(en, profile as Exclude<RotationProfile, "single_24" | "generic_single" | "fiammetta_witch_12_12">);
}

export function rotationDescription(profile: RotationProfile, en: AppLocale = "zh-CN"): string {
  const hours = localize_rotation_settings.text(en, "hours");
  const durations = rotationDurations(profile);
  // generic_* 的时长取决于本次结果，这里只给名字。
  if (!durations.length) return rotationLabelText(profile, en);
  return `${rotationLabelText(profile, en)} · ${durations.join("/")} ${hours}`;
}

export function rotationTimingDescription(timing: RotationTiming, locale: AppLocale = "zh-CN"): string {
  if (typeof timing === "string") return rotationDescription(timing, locale);
  const profiles = {
    auto: "auto",
    single: "single_24",
    main_backup: "main_backup_24_24",
    abc: "abc_12_6_6",
  } as const;
  const label = rotationLabelText(profiles[timing.topology], locale);
  const hours = localize_rotation_settings.text(locale, "hours");
  return `${label} · ${timing.shift_hours.join("/")} ${hours}`;
}

/** 班次数：generic_* 由名字决定，其余看固定时长。 */
export function rotationShiftCount(profile: RotationProfile): number {
  return genericShiftCount(profile) ?? rotationDurations(profile).length;
}

export function rotationShiftCountForTiming(timing: RotationTiming): number {
  return typeof timing === "string" ? rotationShiftCount(timing) : timing.shift_hours.length;
}

/* ------------------------------------------------------------------ *
 * 自定义时长（求解器 v7 `{ topology, shift_hours }`）
 * ------------------------------------------------------------------ */

/** 界面里“自定义”项的值；和 named profile 一起放进下拉框。 */
export const CUSTOM_ROTATION = "custom" as const;

export type RotationSelection = RotationProfile | typeof CUSTOM_ROTATION;

export type CustomRotation = {
  topology: RotationTopology;
  /** 整数小时，长度由 topology 决定（二班 2 个、三班 3 个）。 */
  hours: number[];
};

/**
 * 求解器只校验数值安全，周期组合由调用方决定。
 * 这里维护唯一一份业务规则：二/三班普通周期只允许 24 / 36 / 48 小时。
 */
export const ALLOWED_CYCLE_HOURS = [24, 36, 48] as const;

export const ROTATION_TOPOLOGY_SHIFTS: Record<RotationTopology, number> = {
  single: 1,
  main_backup: 2,
  abc: 3,
};

export const DEFAULT_CUSTOM_ROTATION: CustomRotation = { topology: "main_backup", hours: [12, 12] };

/** 自定义时长的默认值：按拓扑给出一个合法组合。 */
export function defaultCustomRotation(topology: RotationTopology): CustomRotation {
  if (topology === "single") return { topology, hours: [24] };
  return { topology, hours: topology === "main_backup" ? [12, 12] : [12, 6, 6] };
}

export type CustomRotationProblem =
  | { kind: "shift-count"; expected: number; actual: number }
  | { kind: "hour-range"; index: number }
  | { kind: "cycle-total"; total: number; allowed: readonly number[] };

/** 校验自定义时长；合法返回 null。 */
export function validateCustomRotation(value: CustomRotation): CustomRotationProblem | null {
  const expected = ROTATION_TOPOLOGY_SHIFTS[value.topology];
  if (value.hours.length !== expected) {
    return { kind: "shift-count", expected, actual: value.hours.length };
  }
  const invalidIndex = value.hours.findIndex((hour) => !Number.isInteger(hour) || hour < 1);
  if (invalidIndex >= 0) return { kind: "hour-range", index: invalidIndex };
  const total = value.hours.reduce((sum, hour) => sum + hour, 0);
  if (!ALLOWED_CYCLE_HOURS.includes(total as (typeof ALLOWED_CYCLE_HOURS)[number])) {
    return { kind: "cycle-total", total, allowed: ALLOWED_CYCLE_HOURS };
  }
  return null;
}

export const MIN_ENCODABLE_SHIFT_HOURS = 1e-6;
export const MIN_SUBMITTABLE_SHIFT_MINUTES = 1;
export const MAX_SUBMITTABLE_SHIFT_HOURS = 1e6;

function formatShiftHour(hour: number): string {
  const text = String(hour);
  if (/^\d+(?:\.\d+)?$/.test(text)) return text;
  return hour.toFixed(20).replace(/\.?0+$/, "");
}

/**
 * 校验通用可编码的 `options.rotation` 形状（named profile，不含仅用于输出的 `generic_*`，
 * 或 `{ topology, shift_hours }` 含 `auto`）。不包含 Rust 求解器 1 分钟下界。
 */
export function isRotationTiming(value: unknown): value is ContractSolveRotationInput {
  if (typeof value === "string") return isSubmittableRotationProfile(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as { topology?: unknown; shift_hours?: unknown };
  const expected = record.topology === "single"
    ? 1
    : record.topology === "main_backup" || record.topology === "auto"
      ? 2
      : record.topology === "abc"
        ? 3
        : null;
  if (expected === null) return false;
  if (!Array.isArray(record.shift_hours) || record.shift_hours.length !== expected) return false;
  return record.shift_hours.every((hour) =>
    typeof hour === "number"
    && Number.isFinite(hour)
    && hour >= MIN_ENCODABLE_SHIFT_HOURS
    && hour <= MAX_SUBMITTABLE_SHIFT_HOURS
    && /^\d+(?:\.\d+)?$/.test(formatShiftHour(hour)),
  );
}

/**
 * 校验可提交给 Rust 求解器的 `options.rotation`：除满足通用可编码形状外，
 * 显式 `shift_hours` 每班换算并四舍五入后必须至少 1 分钟（对齐 `rotation_types.rs:165`）。
 */
export function isSubmittableRotationTiming(value: unknown): value is ContractSolveRotationInput {
  if (!isRotationTiming(value)) return false;
  if (typeof value === "string") return true;
  return value.shift_hours.every((hour) => Math.round(hour * 60) >= MIN_SUBMITTABLE_SHIFT_MINUTES);
}

/** 自定义设置 → `plan.compute` 的 `options.rotation`。 */
export function toRotationTiming(value: CustomRotation): RotationTiming {
  if (value.topology === "single") {
    return { topology: "single", shift_hours: [value.hours[0]!] };
  }
  if (value.topology === "main_backup") {
    return { topology: "main_backup", shift_hours: [value.hours[0]!, value.hours[1]!] };
  }
  return { topology: "abc", shift_hours: [value.hours[0]!, value.hours[1]!, value.hours[2]!] };
}

/** 下拉框的选中值 → 请求字段；自定义且不合法时返回 null。 */
export function resolveRotationTiming(
  selection: RotationSelection,
  custom: CustomRotation,
): RotationTiming | null {
  if (selection !== CUSTOM_ROTATION) return selection;
  return validateCustomRotation(custom) ? null : toRotationTiming(custom);
}

/** 选中值 → 时长数组，用于班次数量与展示（自定义不合法时退回默认两班）。 */
export function selectionDurations(selection: RotationSelection, custom: CustomRotation): number[] {
  if (selection !== CUSTOM_ROTATION) return rotationDurations(selection);
  return [...custom.hours];
}

/** 选中值是否指向自定义时长。 */
export function isCustomRotation(selection: RotationSelection): selection is typeof CUSTOM_ROTATION {
  return selection === CUSTOM_ROTATION;
}

/* ------------------------------------------------------------------ *
 * 换班方式的字符串编码（缓存键、私有记录、日志都用这一份）
 * ------------------------------------------------------------------ */

/** 自动轮换带时长的字符串前缀。 */
export const AUTO_ROTATION_PREFIX = "auto_";

/** 自定义换班方式的字符串前缀。 */
export const CUSTOM_ROTATION_PREFIX = "custom_";

/** 拓扑在字符串里的简称：主备用 zb，ABC 用 abc。 */
const TOPOLOGY_KEYS: Record<RotationTopology, string> = {
  single: "single",
  main_backup: "zb",
  abc: "abc",
};
const KEY_TOPOLOGIES: Record<string, RotationTopology> = {
  single: "single",
  zb: "main_backup",
  abc: "abc",
};

/**
 * 把换班方式压成一个字符串：
 *   named profile 原样返回（`abc_12_6_6` / `auto`）；
 *   显式自动轮换编码为 `auto_{H1}_{H2}`；
 *   自定义编码为 `custom_{zb|abc}_{H1}_{H2}[_{H3}]`，例如 `custom_zb_16_8`。
 * 服务端记录与缓存键只接受字符串，这个格式可以无损还原。
 */
export function encodeRotationKey(timing: RotationTiming): string {
  if (typeof timing === "string") return timing;
  const formattedHours = timing.shift_hours.map(formatShiftHour);
  if (timing.topology === "auto") return `${AUTO_ROTATION_PREFIX}${formattedHours.join("_")}`;
  return `${CUSTOM_ROTATION_PREFIX}${TOPOLOGY_KEYS[timing.topology]}_${formattedHours.join("_")}`;
}

/**
 * 解析换班方式字符串，只做**形状**解析，不做周期校验。
 *
 * `custom_zb_10_10` 是合法形状（10 小时不是合法周期，那是业务校验的事），
 * 这样 UI 可以把用户正在编辑的中间态也存成 key。形状非法才返回 null。
 */
export function decodeRotationKey(key: string): RotationTiming | null {
  if (isRotationProfile(key)) return key;
  const auto = autoRotationFromKey(key);
  if (auto) return auto;
  const custom = customRotationFromKey(key);
  return custom ? toRotationTiming(custom) : null;
}

/** 解码并校验可提交给求解器的换班键（拒绝 `generic_*` 与小于 1 分钟的班次）。 */
export function decodeSubmittableRotationKey(key: string): ContractSolveRotationInput | null {
  const decoded = decodeRotationKey(key);
  return decoded && isSubmittableRotationTiming(decoded) ? decoded : null;
}

/** 把 `auto_{h1}_{h2}` 解析成自动轮换拓扑与时长；形状非法返回 null。 */
function autoRotationFromKey(key: string): { topology: "auto"; shift_hours: [number, number] } | null {
  if (!key.startsWith(AUTO_ROTATION_PREFIX)) return null;
  const parts = key.slice(AUTO_ROTATION_PREFIX.length).split("_");
  if (parts.length !== 2) return null;
  const hours = parts.map((part) => (/^\d+(?:\.\d+)?$/.test(part) ? Number(part) : Number.NaN));
  if (!hours.every((hour) => Number.isFinite(hour) && hour > 0)) return null;
  return { topology: "auto", shift_hours: [hours[0]!, hours[1]!] };
}

/** 把 `custom_{zb|abc}_{h...}` 解析成拓扑与时长；形状非法返回 null。 */
export function customRotationFromKey(key: string): CustomRotation | null {
  if (!key.startsWith(CUSTOM_ROTATION_PREFIX)) return null;
  const parts = key.slice(CUSTOM_ROTATION_PREFIX.length).split("_");
  const topology = KEY_TOPOLOGIES[parts[0] ?? ""];
  if (!topology) return null;
  const hours = parts.slice(1).map((part) => (/^\d+(?:\.\d+)?$/.test(part) ? Number(part) : Number.NaN));
  if (hours.length !== ROTATION_TOPOLOGY_SHIFTS[topology]) return null;
  if (!hours.every((hour) => Number.isFinite(hour) && hour > 0)) return null;
  return { topology, hours };
}

/** key 是否为自定义形状（`custom_` 开头）。 */
export function isCustomRotationKey(key: string): boolean {
  return key.startsWith(CUSTOM_ROTATION_PREFIX);
}

/** 从字符串推断班次数；无法识别返回 null。 */
export function rotationShiftCountFromKey(key: string): number | null {
  const timing = decodeRotationKey(key);
  if (!timing) return null;
  return typeof timing === "string" ? rotationShiftCount(timing) : timing.shift_hours.length;
}

function isPositiveAutoShiftPair(value: readonly number[] | null | undefined): value is readonly [number, number] {
  return (
    Array.isArray(value)
    && value.length === 2
    && value.every((hour) => typeof hour === "number" && Number.isFinite(hour) && hour > 0)
  );
}

/**
 * 恢复云端工作区或已保存排班时的换班键解析（严格保真）：
 * - 已验证的 profile（含 "auto"、"auto_24_24"、"auto_12_12"、custom_* 等）原样保留；
 * - 绝不把 "auto_24_24" 改写为 "auto"，也不把 "auto" 覆写为 "auto_H1_H2"；
 * - 仅当 profile 无法解码时，才回退到 auto_metadata 时长或默认 profile。
 */
export function resolveRestoredRotationKey(
  profile: string | null | undefined,
  autoShiftHours?: readonly number[] | null,
): string {
  if (typeof profile === "string" && decodeRotationKey(profile) !== null) {
    return profile;
  }
  if (isPositiveAutoShiftPair(autoShiftHours)) {
    return encodeRotationKey({ topology: "auto", shift_hours: [autoShiftHours[0], autoShiftHours[1]] });
  }
  return normalizeRotationProfile(profile);
}

/**
 * 排班任务完成后的换班键收敛：
 * - 优先使用提交任务时捕获的 submittedRotationKey（忽略排队期间下拉框的切换）；
 * - 若缺少提交态（如旧版刷新恢复），对已有的 "auto" / "auto_*" 原样保真，不互写。
 */
export function resolveCompletedPlanRotationKey(input: {
  submittedRotationKey?: string | null;
  currentRotationKey: string;
  autoShiftHours?: readonly number[] | null;
}): string {
  if (typeof input.submittedRotationKey === "string" && decodeRotationKey(input.submittedRotationKey) !== null) {
    return input.submittedRotationKey;
  }
  if (isPositiveAutoShiftPair(input.autoShiftHours)) {
    if (input.currentRotationKey === "auto") return input.currentRotationKey;
    const decodedCurrent = decodeRotationKey(input.currentRotationKey);
    if (decodedCurrent !== null && typeof decodedCurrent !== "string" && decodedCurrent.topology === "auto") {
      return input.currentRotationKey;
    }
    return encodeRotationKey({
      topology: "auto",
      shift_hours: [input.autoShiftHours[0], input.autoShiftHours[1]],
    });
  }
  return input.currentRotationKey;
}
