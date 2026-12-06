import type { AppLocale } from "@riic/contracts/locale";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type Messages from "../messages/zh-CN/RotationPresentation.json";
const text = createLocalizer<typeof Messages>("RotationPresentation");
import { localize as rotationText } from "@riic/arknights-domain/i18n/helpers/RotationLabels";
import type { RotationProfile } from "@riic/arknights-domain/types";

export function formatPlanDuration(durationMs: number, locale: AppLocale = "zh-CN"): string {
  const safeDurationMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  if (safeDurationMs < 1000) return `${Math.round(safeDurationMs)} ms`;
  return text.text(locale, "seconds", { seconds: (safeDurationMs / 1000).toFixed(1) });
}

export type RotationMetricKind = "trade" | "manu" | "power";

function compactNumber(value: number, digits = 1): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(digits).replace(/\.?0+$/, "");
}

const EXTRA_ROTATION_LABELS: Partial<Record<string, Record<AppLocale, string>>> = {
  single_24: { "zh-CN": "单班不换", "zh-TW": "單班不換", en: "Single shift" },
  fiammetta_witch_12_12: { "zh-CN": "菲亚梅塔灵知轮换", "zh-TW": "菲亞梅塔靈知輪換", en: "Fiammetta Gnosis" },
};

export function rotationDisplayLabel(profile: RotationProfile | string, locale: AppLocale = "zh-CN"): string {
  if (profile === "generic_single") return rotationText.text(locale, "generic_main_backup");
  const extra = EXTRA_ROTATION_LABELS[profile];
  if (extra) return extra[locale];
  return rotationText.text(locale, profile as Exclude<RotationProfile, "single_24" | "generic_single" | "fiammetta_witch_12_12">);
}

export function rotationTeamLabel(profile: RotationProfile | string, team: string, locale: AppLocale = "zh-CN"): string {
  const normalized = team.trim().toLowerCase();
  const usesMainBackup = profile === "main_backup_12_12";
  if (normalized === "alpha") return usesMainBackup ? text.text(locale, "main") : "α";
  if (normalized === "beta") return usesMainBackup ? text.text(locale, "backup") : "β";
  if (normalized === "gamma") return "γ";
  return team;
}

export function isAutoRotationProfile(profile?: string | null): boolean {
  if (!profile) return false;
  return profile === "auto"
    || profile === "auto_rotation"
    || /^auto_\d+(?:\.\d+)?_\d+(?:\.\d+)?$/.test(profile);
}

export function shiftTabLabel(
  shift: { duration_hours: number } | undefined,
  index: number,
  locale: AppLocale = "zh-CN",
  options?: { hideDuration?: boolean },
): string {
  if (!shift || options?.hideDuration) return text.text(locale, "shift", { index: index + 1 });
  return text.text(locale, "shiftDuration", { index: index + 1, hours: compactNumber(shift.duration_hours) });
}

export function shiftTeamSummary(
  shift: { active_teams?: string[]; resting_team?: string | null } | undefined,
  profile: RotationProfile | string,
  locale: AppLocale = "zh-CN",
): string | null {
  if (!shift) return null;
  const active = (shift.active_teams ?? []).map((team) => rotationTeamLabel(profile, team, locale)).filter(Boolean);
  const resting = shift.resting_team ? rotationTeamLabel(profile, shift.resting_team, locale) : "";
  if (active.length === 0 && !resting) return null;
  if (active.length === 0) return text.text(locale, "resting", { team: resting });
  if (!resting) return text.text(locale, "working", { team: active.join("+") });
  return text.text(locale, "teams", { active: active.join("+"), resting });
}

export function rotationMetricValue(kind: RotationMetricKind, value: number): number {
  return kind === "trade" ? value : value * 100;
}

export function relativeMetricDelta(current: number, baseline: number): number | undefined {
  if (!Number.isFinite(current) || !Number.isFinite(baseline) || baseline === 0) return undefined;
  return ((current - baseline) / Math.abs(baseline)) * 100;
}
