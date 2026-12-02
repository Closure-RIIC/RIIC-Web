import { ROTATION_TOPOLOGY_SHIFTS, rotationShiftCount } from "@riic/arknights-domain/rotation-settings";
import type { RotationProfile, RotationTiming } from "@riic/arknights-domain/types";

const record=(value: unknown): value is Record<string,unknown> => value!==null && typeof value==="object" && !Array.isArray(value);

function isAutoRequested(requested: RotationTiming): boolean {
  return requested === "auto" || (typeof requested === "object" && requested.topology === "auto");
}

function isAutoRotationOutput(rotation: Record<string, unknown>, topLevelMode: unknown): boolean {
  const topMode = typeof topLevelMode === "string" ? topLevelMode : null;
  const fieldMode = typeof rotation.rotation_mode === "string" ? rotation.rotation_mode : null;
  if (topMode !== null && fieldMode !== null && topMode !== fieldMode) return false;
  const rotationMode = fieldMode ?? topMode;
  const autoMetaMode = record(rotation.auto_rotation) && typeof rotation.auto_rotation.mode === "string"
    ? rotation.auto_rotation.mode
    : null;
  if (rotationMode !== null && rotationMode !== "auto_rotation") return false;
  if (autoMetaMode !== null && autoMetaMode !== "auto_rotation") return false;
  return rotationMode === "auto_rotation" || autoMetaMode === "auto_rotation";
}

function hasTimedModeConflict(rotation: Record<string, unknown>, topLevelMode: unknown): boolean {
  if (typeof topLevelMode === "string" && topLevelMode !== "timed") return true;
  if (typeof rotation.rotation_mode === "string" && rotation.rotation_mode !== "timed") return true;
  if (record(rotation.auto_rotation) && rotation.auto_rotation.mode === "auto_rotation") return true;
  if (rotation.auto_rotation !== undefined && rotation.auto_rotation !== null) return true;
  if (rotation.profile === "auto") return true;
  return false;
}

function shiftHoursMatch(actual: unknown, expected: readonly number[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((hour, index) => {
    const candidate = actual[index];
    return typeof candidate === "number" && Number.isFinite(candidate) && Math.abs(candidate - hour) <= 1e-6;
  });
}

/** Reject partial successful responses before accepting an engine as the winner. */
export function assertCompleteSolverOutput(payload: {
  profile: Record<string,unknown>; rotation: Record<string,unknown>; maa: Record<string,unknown>; rotation_mode?: unknown;
}, requested: RotationTiming): void {
  // 自定义时长与自动轮换各自按契约语义校验，不将 auto 误判为定时 main_backup_24_24。
  const autoRequested = isAutoRequested(requested);
  const custom = typeof requested === "string" ? null : requested;
  const count = custom
    ? (custom.topology === "auto" ? custom.shift_hours.length : ROTATION_TOPOLOGY_SHIFTS[custom.topology])
    : rotationShiftCount(requested as RotationProfile);
  const expectedProfile = custom || autoRequested ? null : (requested as RotationProfile);
  const expectedShiftHours = custom
    ? custom.shift_hours
    : requested === "auto"
      ? [24, 24]
      : null;
  const {maa,rotation}=payload;
  if (payload.profile.schema_version!==4 || !Array.isArray(payload.profile.domains) || payload.profile.domains.length===0
    || !record(payload.profile.summary) || typeof payload.profile.summary.owned!=="number" || payload.profile.summary.owned<=0) {
    throw new Error("Solver returned an incomplete account profile.");
  }
  const modeValid = autoRequested
    ? isAutoRotationOutput(rotation, payload.rotation_mode)
    : !hasTimedModeConflict(rotation, payload.rotation_mode);
  if (!modeValid
    || (expectedProfile !== null && rotation.profile !== expectedProfile)
    || !Array.isArray(rotation.shifts) || rotation.shifts.length!==count || !rotation.shifts.every(record)) {
    throw new Error("Solver returned an incomplete or mismatched rotation.");
  }
  if (expectedShiftHours) {
    const autoTiming = record(rotation.auto_rotation) && record(rotation.auto_rotation.timing)
      ? rotation.auto_rotation.timing.shift_hours
      : undefined;
    if (autoTiming !== undefined && !shiftHoursMatch(autoTiming, expectedShiftHours)) {
      throw new Error("Solver returned an incomplete or mismatched rotation.");
    }
    const shiftDurations = rotation.shifts.map((shift) => shift.duration_hours);
    if (shiftDurations.some((duration) => typeof duration === "number")
      && !shiftHoursMatch(shiftDurations, expectedShiftHours)) {
      throw new Error("Solver returned an incomplete or mismatched rotation.");
    }
  }
  if (typeof maa.title!=="string" || !maa.title.trim() || typeof maa.description!=="string"
    || (typeof maa.planTimes!=="string" && typeof maa.planTimes!=="number")
    || !Array.isArray(maa.plans) || maa.plans.length!==count) {
    throw new Error("Solver returned incomplete MAA plans.");
  }
  for (const plan of maa.plans) {
    if(!record(plan) || typeof plan.name!=="string" || !plan.name.trim() || !record(plan.rooms) || Object.keys(plan.rooms).length===0) {
      throw new Error("Solver returned an incomplete MAA plan.");
    }
    for(const rooms of Object.values(plan.rooms)) {
      if(!Array.isArray(rooms) || !rooms.every(room=>record(room) && Array.isArray(room.operators))) {
        throw new Error("Solver returned invalid MAA rooms.");
      }
    }
  }
}
