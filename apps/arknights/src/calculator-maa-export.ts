import { hasValidMaaPresetQueues } from "@riic/arknights-domain/maa-safety";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import type { ContractScheduleModel, ScheduleExportRequest } from "@riic/contracts/solver-http";
import { exportSchedule } from "./api.ts";
import { DEFAULT_MANUAL_SHIFT_START_TIME, scheduleModelToExportShifts } from "./manual-schedule.ts";
import type { UserSettings } from "./user-settings.ts";

export type MaaDownloadVariant = "standard" | "preset";

export function canExportMaaPresets(schedule: ContractScheduleModel | undefined): boolean {
  if (schedule?.rotation_mode !== "timed" || schedule.execution_complete === false) return false;
  const { profile_key, shifts } = schedule;
  return (shifts.length === 2 && ["main_backup_12_12", "main_backup_24_24", "generic_main_backup"].includes(profile_key))
    || (shifts.length === 3 && ["abc_12_6_6", "abc_12_12_12", "generic_abc"].includes(profile_key));
}

export async function requestCalculatorMaaDownload(
  schedule: ContractScheduleModel,
  layout: BaseBlueprint,
  settings: Pick<UserSettings, "strictMaaOperatorOrder" | "allowReplacementOperatorSort">,
  variant: MaaDownloadVariant = "standard",
  signal?: AbortSignal,
) {
  const preset = variant === "preset";
  if (preset && !canExportMaaPresets(schedule)) throw new Error("Unsupported MAA preset schedule.");
  const response = await exportSchedule({
    target_format: "maa",
    source_kind: "calculator",
    layout: layout as unknown as ScheduleExportRequest["layout"],
    shifts: scheduleModelToExportShifts(schedule),
    rotation_mode: schedule.rotation_mode,
    execution_complete: schedule.execution_complete,
    ...(schedule.profile_key ? { profile_key: schedule.profile_key } : {}),
    preserve_fresh_candidates: true,
    ...(schedule.schedule_mode ? { schedule_mode: schedule.schedule_mode } : {}),
    start_time: typeof schedule.start_time === "string" && schedule.start_time.trim().length > 0
      ? schedule.start_time.trim()
      : DEFAULT_MANUAL_SHIFT_START_TIME,
    fiammetta_enabled: schedule.shifts.some((shift) => Boolean(shift.events?.fiammetta_applied || shift.events?.fiammetta_target)),
    ...(schedule.dorm_locks?.length ? { dorm_locks: schedule.dorm_locks } : {}),
    options: {
      strict_operator_order: settings.strictMaaOperatorOrder,
      allow_replacement_sort: settings.allowReplacementOperatorSort,
      ...(preset ? { include_preset_queue: true } : {}),
    },
  }, signal);
  // An older API may accept the new option but strip queues from the download.
  if (!response.maa_document || (preset && (
    response.target_format !== "maa" || !hasValidMaaPresetQueues(response.maa_document, schedule.shifts.length)
  ))) {
    throw new Error("Missing or invalid MAA document.");
  }
  return {
    fileName: preset ? "arknights-infra-schedule-maa-preset.json" : "arknights-infra-schedule-maa.json",
    document: response.maa_document,
    notes: response.lossy_notes ?? [],
  };
}
