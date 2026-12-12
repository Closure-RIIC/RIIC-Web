import type { ContractFacilityKind, ContractScheduleModel } from "@riic/contracts/solver-http";
import type { SklandInfrastructureGroup, SklandScheduleInfrastructure, ShiftComparison } from "@riic/arknights-domain/types";

const SKLAND_TO_COMPARE_GROUP: Partial<Record<SklandInfrastructureGroup, string>> = {
  control: "control",
  trading: "trading",
  manufacture: "manufacture",
  power: "power",
  meeting: "meeting",
  hire: "hire",
};

const FACILITY_TO_COMPARE_GROUP: Partial<Record<ContractFacilityKind, string>> = {
  control_center: "control",
  trade_post: "trading",
  factory: "manufacture",
  power_plant: "power",
  meeting_room: "meeting",
  office: "hire",
};

/**
 * 不参与当前班次比较的设施（见 docs/SKLAND_DATA_CAPABILITIES.md 与 skland-kit Building 类型）：
 * - 宿舍不计入非宿舍匹配率；
 * - 训练室、加工站按既定口径从精简排班快照中过滤，不参与匹配率/调整数/设施比较；
 * - 森空岛 PlayerInfo.building 不上报回收站（recycle），计划侧跳过以避免误判为「需换入」并拉低匹配率。
 */
const INCOMPARABLE_FACILITIES = new Set<ContractFacilityKind>(["dormitory", "training_room", "workshop", "recycle"]);

const PLACEMENT_ADJUSTMENT_ISSUES = new Set<ShiftComparison["adjustments"][number]["issues"][number]>([
  "missing",
  "unexpected",
  "misplaced",
]);

function locationKey(group: string, index: number): string {
  return `${group}:${index}`;
}

function sameFacilityType(left: string, right: string): boolean {
  return left.split(":", 1)[0] === right.split(":", 1)[0];
}

export function compareShifts(
  schedule: Pick<ContractScheduleModel, "shifts"> | undefined,
  infrastructure: SklandScheduleInfrastructure | undefined,
): ShiftComparison[] {
  if (!schedule?.shifts?.length || !infrastructure) return [];
  const tired = new Set(infrastructure.tiredOperators);
  const actualLocationByOperator = new Map<string, string>();

  for (const room of infrastructure.rooms) {
    const group = SKLAND_TO_COMPARE_GROUP[room.group];
    if (!group) continue;
    const key = locationKey(group, room.index);
    const names = new Set(room.operators.map((operator) => operator.name));
    for (const name of names) actualLocationByOperator.set(name, key);
  }

  return schedule.shifts.map((shift, planIndex) => {
    const plannedLocationByOperator = new Map<string, string>();
    const groupIndex = new Map<string, number>();
    for (const room of shift.rooms) {
      if (INCOMPARABLE_FACILITIES.has(room.facility)) continue;
      const group = FACILITY_TO_COMPARE_GROUP[room.facility];
      if (!group) continue;
      const index = groupIndex.get(group) ?? 0;
      groupIndex.set(group, index + 1);
      for (const slot of room.slots) {
        const name = typeof slot.operator === "string" ? slot.operator.trim() : "";
        if (name) plannedLocationByOperator.set(name, locationKey(group, index));
      }
    }

    const matched: string[] = [];
    const missing: string[] = [];
    const misplaced: string[] = [];
    for (const [name, expectedLocation] of plannedLocationByOperator) {
      const actualLocation = actualLocationByOperator.get(name);
      if (actualLocation && sameFacilityType(actualLocation, expectedLocation)) matched.push(name);
      else if (actualLocation) misplaced.push(name);
      else missing.push(name);
    }

    const unexpected = [...actualLocationByOperator.keys()].filter((name) => !plannedLocationByOperator.has(name));
    const tiredScheduled = [...plannedLocationByOperator.keys()].filter((name) => tired.has(name));
    const adjustments = [...new Set([...plannedLocationByOperator.keys(), ...actualLocationByOperator.keys()])]
      .flatMap((name) => {
        const currentRoomKey = actualLocationByOperator.get(name) ?? null;
        const targetRoomKey = plannedLocationByOperator.get(name) ?? null;
        const issues = [] as ShiftComparison["adjustments"][number]["issues"];
        if (!currentRoomKey && targetRoomKey) issues.push("missing");
        if (currentRoomKey && !targetRoomKey) issues.push("unexpected");
        if (currentRoomKey && targetRoomKey && !sameFacilityType(currentRoomKey, targetRoomKey)) issues.push("misplaced");
        if (targetRoomKey && tired.has(name)) issues.push("tired");
        return issues.length ? [{ operator: name, currentRoomKey, targetRoomKey, issues }] : [];
      })
      .sort((left, right) => left.operator.localeCompare(right.operator, "zh-CN"));
    const denominator = new Set([...plannedLocationByOperator.keys(), ...actualLocationByOperator.keys()]).size || 1;
    return {
      planIndex,
      score: Math.round((matched.length / denominator) * 100),
      matched: matched.sort(),
      missing: missing.sort(),
      unexpected: unexpected.sort(),
      misplaced: misplaced.sort(),
      tiredScheduled: tiredScheduled.sort(),
      adjustments,
    };
  });
}

export function closestShift(comparisons: ShiftComparison[]): ShiftComparison | null {
  return comparisons.reduce<ShiftComparison | null>((best, item) => (!best || item.score > best.score ? item : best), null);
}

export function countShiftPlacementAdjustments(comparison: ShiftComparison | null | undefined): number {
  return comparison?.adjustments.filter((adjustment) => (
    adjustment.issues.some((issue) => PLACEMENT_ADJUSTMENT_ISSUES.has(issue))
  )).length ?? 0;
}
