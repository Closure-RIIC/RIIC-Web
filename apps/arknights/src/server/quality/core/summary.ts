import type { ContractScheduleModel, ContractScheduleShift } from "@riic/contracts/solver-http";
import type { CaseSummaryV1, RotationProfileName, ShiftSummary, RoomLineSummary } from "./types.ts";

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function extractSummaryFromSchedule(schedule: ContractScheduleModel): CaseSummaryV1 {
  const warnings = Array.isArray(schedule.warnings)
    ? schedule.warnings.map((warning) => warning.message).filter((msg) => typeof msg === "string" && msg.length > 0)
    : [];
  const shifts: ShiftSummary[] = schedule.shifts.map((shift, index): ShiftSummary => ({
    index: Number.isInteger(shift.index) ? shift.index : index,
    duration_hours: finiteNumber(shift.duration_hours) ?? 12,
    active_teams: Array.isArray(shift.active_teams) ? [...shift.active_teams] : [],
    resting_team: typeof shift.resting_team === "string" ? shift.resting_team : "",
    trade: finiteNumber(shift.efficiencies.trade_efficiency),
    manu: finiteNumber(shift.efficiencies.manufacture_efficiency) !== null
      ? shift.efficiencies.manufacture_efficiency * 100
      : null,
    power: finiteNumber(shift.efficiencies.power_efficiency) !== null
      ? shift.efficiencies.power_efficiency * 100
      : null,
    room_lines: shift.rooms.map((room): RoomLineSummary => {
      const operatorCount = room.slots.filter((slot) => typeof slot.operator === "string" && slot.operator.trim().length > 0).length;
      const eff = room.efficiency;
      return {
        room_id: room.room_id,
        operator_count: operatorCount,
        trade: room.facility === "trade_post" ? finiteNumber(eff?.final_efficiency) : null,
        manu: room.facility === "factory" ? finiteNumber(eff?.final_efficiency) : null,
        power: room.facility === "power_plant" ? finiteNumber(eff?.final_efficiency) : null,
      };
    }),
  }));

  return {
    schema_version: 1,
    daily: {
      trade: finiteNumber(schedule.daily?.trade),
      manu: finiteNumber(schedule.daily?.manufacture),
      power: finiteNumber(schedule.daily?.power),
    },
    warnings,
    shifts,
  };
}

export function extractShiftRoomOperators(shift: ContractScheduleShift): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const room of shift.rooms) {
    result[room.room_id] = room.slots
      .map((slot) => slot.operator)
      .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
  }
  return result;
}

export function rotationProfileName(value: unknown): RotationProfileName {
  return value === "main_backup_12_12" || value === "fiammetta_8_8_4_4" || value === "abyssal_7_5_7_5"
    ? (value as RotationProfileName)
    : "abc_12_6_6";
}

export function describeSummaryDelta(a: CaseSummaryV1 | null, b: CaseSummaryV1 | null) {
  return {
    trade: delta(a?.daily.trade ?? null, b?.daily.trade ?? null),
    manu: delta(a?.daily.manu ?? null, b?.daily.manu ?? null),
    power: delta(a?.daily.power ?? null, b?.daily.power ?? null),
  };
}

function delta(left: number | null, right: number | null): number | null {
  if (left === null || right === null) return null;
  return Math.round((right - left) * 1000) / 1000;
}
