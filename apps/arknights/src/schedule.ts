import type { BuildingSkillPresentation } from "./operatorPortraits";
import { maaRoomAutofill } from "./schedule-autofill.ts";
import type {
  ContractFacilityKind,
  ContractRoomEfficiencyDetail,
  ContractRoomProduct,
  ContractScheduleShift,
  ContractShiftRoom,
  ContractShiftSlotAssignment,
} from "@riic/contracts/solver-http";
import type { BaseBlueprint, BlueprintRoom, RoomEfficiency, RoomKind, RoomProduct } from "@riic/arknights-domain/types";

export type RoomGroup =
  | "control"
  | "trading"
  | "manufacture"
  | "power"
  | "dormitory"
  | "meeting"
  | "hire"
  | "processing"
  | "training"
  | "recycle";

export interface RoomRow {
  key: string;
  group: RoomGroup;
  groupLabel: string;
  index: number;
  roomId: string;
  title: string;
  level?: number;
  product?: string;
  /** 当前班次的产物，用于图标和编辑控件，不从布局默认值补齐。 */
  roomProduct?: RoomProduct;
  operators: string[];
  operatorSlots: RoomOperatorSlot[];
  /** Fixed-position slots used by editors; unlike operatorSlots, empty gaps are preserved. */
  slotAssignments?: Array<RoomOperatorSlot | undefined>;
  unavailableSlotIndices?: number[];
  lockedSlotIndices?: number[];
  /** Slots explicitly marked as automatic in a manual assignment. */
  autofillSlotIndices?: number[];
  positionSlots?: RoomPositionSlot[];
  autofill: boolean;
  efficiency?: RoomEfficiency;
  /** Manual per-shift paper skill efficiency in percentage points. */
  manualSkillEfficiencyPct?: number;
  efficiencyLabel?: string;
  rule: string;
  suspicious: boolean;
}

export interface RoomOperatorSlot {
  name: string;
  label: string;
  skill?: number;
  profession?: number;
  portrait?: string;
  buildingSkill?: BuildingSkillPresentation;
  portraitAlert?: "missing-power-efficiency";
}

export interface RoomPositionSlot {
  position: "trainee" | "trainer";
  positionLabel: "训练位" | "协助位";
  slot?: RoomOperatorSlot;
}

const GROUP_LABELS: Record<RoomGroup, string> = {
  trading: "贸易站",
  manufacture: "制造站",
  power: "发电站",
  control: "控制中枢",
  dormitory: "宿舍",
  meeting: "会客室",
  hire: "办公室",
  processing: "加工站",
  training: "训练室",
  recycle: "回收站",
};

const GROUP_ORDER: RoomGroup[] = [
  "control",
  "trading",
  "manufacture",
  "power",
  "dormitory",
  "hire",
  "processing",
  "meeting",
  "training",
  "recycle",
];

const FACILITY_GROUP: Record<ContractFacilityKind, RoomGroup> = {
  control_center: "control",
  trade_post: "trading",
  factory: "manufacture",
  power_plant: "power",
  dormitory: "dormitory",
  office: "hire",
  meeting_room: "meeting",
  workshop: "processing",
  training_room: "training",
  recycle: "recycle",
};

const BLUEPRINT_GROUP: Partial<Record<RoomKind, RoomGroup>> = FACILITY_GROUP;

const PRODUCT_LABELS: Record<string, string> = {
  all: "由求解器选择",
  LMD: "龙门商法",
  "Pure Gold": "贵金属",
  "Battle Record": "作战记录",
  "Originium Shard": "源石碎片",
  gold: "贵金属",
  battle_record: "作战记录",
  originium: "源石碎片",
};

const TRADE_PRODUCT_LABELS: Record<string, string> = {
  LMD: "龙门商法",
  gold: "龙门商法",
  Orundum: "开采协力",
  "Originium Shard": "开采协力",
  originium: "开采协力",
};

const FACTORY_PRODUCT_LABELS: Record<string, string> = {
  all: "由求解器选择",
  "Pure Gold": "贵金属",
  gold: "贵金属",
  "Battle Record": "作战记录",
  battle_record: "作战记录",
  "Originium Shard": "源石碎片",
  originium: "源石碎片",
};

function productLabel(value: unknown, group?: RoomGroup): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (group === "trading") return TRADE_PRODUCT_LABELS[value] ?? PRODUCT_LABELS[value] ?? value;
  if (group === "manufacture") return FACTORY_PRODUCT_LABELS[value] ?? PRODUCT_LABELS[value] ?? value;
  return PRODUCT_LABELS[value] ?? value;
}

function contractProductKey(product: ContractRoomProduct | null | undefined): string | undefined {
  if (!product) return undefined;
  if ("trade" in product) return product.trade.order;
  if ("factory" in product) return product.factory.recipe;
  return undefined;
}

function contractProductFor(
  roomProduct: ContractRoomProduct | null | undefined,
  blueprintRoom: BlueprintRoom | undefined,
  group: RoomGroup,
): RoomProduct | undefined {
  const candidate = roomProduct ?? blueprintRoom?.product;
  if (!candidate) return undefined;
  if (group === "trading" && "trade" in candidate) {
    return { trade: { order: candidate.trade.order === "originium" ? "originium" : "gold" } };
  }
  if (group === "manufacture" && "factory" in candidate) {
    const recipe = candidate.factory.recipe;
    return { factory: { recipe: recipe === "battle_record" || recipe === "originium" || recipe === "all" ? recipe : "gold" } };
  }
  return undefined;
}

function slotLabel(slot: ContractShiftSlotAssignment): RoomOperatorSlot | null {
  const name = typeof slot.operator === "string" ? slot.operator.trim() : "";
  if (!name) return null;
  const skill = typeof slot.skill_index === "number" && Number.isInteger(slot.skill_index) && slot.skill_index > 0
    ? slot.skill_index
    : undefined;
  return {
    name,
    label: skill ? `${name} S${skill}` : name,
    ...(skill !== undefined ? { skill } : {}),
  };
}

function includesAny(operators: string[], names: string[]): boolean {
  return names.some((name) => operators.some((operator) => operator.includes(name)));
}

function ruleFor(group: RoomGroup, operators: string[]): string {
  if (group === "trading") {
    if (includesAny(operators, ["但书"])) return "但书优先贸易 meta";
    if (includesAny(operators, ["可露希尔"])) return "可露希尔贸易 meta";
    if (includesAny(operators, ["龙舌兰", "巫恋"])) return "龙舌兰/巫恋订单体系";
    return "贸易散件工具人";
  }

  if (group === "manufacture") {
    if (includesAny(operators, ["安哲拉", "斯卡蒂", "歌蕾蒂娅", "幽灵鲨", "乌尔比安"])) {
      return "深海猎人制造体系";
    }
    if (includesAny(operators, ["帕拉斯", "石棉", "火神"])) return "标准化制造组";
    if (includesAny(operators, ["芬", "泡普卡", "斑点"])) return "急性子/慢性子回退池";
    return "制造工具人池";
  }

  if (group === "control") return "中枢全局注入";
  if (group === "power") return "发电效率";
  if (group === "training") return "训练位与协助位分别排班";
  return "辅助设施";
}

function titleFor(group: RoomGroup, index: number): string {
  const label = GROUP_LABELS[group];
  if (["control", "meeting", "processing", "hire", "training", "recycle"].includes(group)) return label;
  return `${label} ${index + 1}`;
}

function formatNumber(value: number, digits = 1): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(digits);
}

export function contractEfficiencyToRoomEfficiency(
  detail: ContractRoomEfficiencyDetail | null | undefined,
  roomId = "",
  group?: RoomGroup,
): RoomEfficiency | undefined {
  void roomId;
  if (!detail) return undefined;
  const hasSkill = typeof detail.skill_efficiency === "number" && Number.isFinite(detail.skill_efficiency);
  const skillPct = hasSkill ? detail.skill_efficiency * 100 : undefined;
  const hasFinal = typeof detail.final_efficiency === "number" && Number.isFinite(detail.final_efficiency);
  const hasTotal = typeof detail.total_efficiency === "number" && Number.isFinite(detail.total_efficiency);
  return {
    base_efficiency: detail.base_efficiency,
    equivalent_efficiency: detail.skill_efficiency,
    global_efficiency: detail.global_efficiency,
    total_efficiency: detail.total_efficiency,
    final_efficiency: detail.final_efficiency,
    order_multiplier: detail.order_multiplier,
    ...(detail.trade_equivalent_efficiency !== null && detail.trade_equivalent_efficiency !== undefined
      ? { trade_equivalent_efficiency: detail.trade_equivalent_efficiency }
      : {}),
    ...(group === "trading" ? {
      ...(skillPct !== undefined ? { trade_skill_pct: skillPct } : {}),
      ...(hasFinal ? { trade_score: detail.final_efficiency } : {}),
    } : {}),
    ...(group === "manufacture" ? {
      ...(skillPct !== undefined ? { manu_prod_skill: skillPct } : {}),
      ...(hasFinal ? { manu_score: detail.final_efficiency * 100 } : {}),
    } : {}),
    ...(group === "power" ? {
      ...(skillPct !== undefined ? { power_skill_pct: skillPct } : {}),
      ...(hasTotal ? { power_score: detail.total_efficiency * 100 } : {}),
    } : {}),
  };
}

function efficiencyLabel(group: RoomGroup, efficiency: RoomEfficiency | undefined): string | undefined {
  if (!efficiency) return undefined;
  if (group === "trading" && typeof efficiency.trade_skill_pct === "number") {
    return `纯技能效率 ${formatNumber(efficiency.trade_skill_pct)}%`;
  }
  if (group === "manufacture" && typeof efficiency.manu_prod_skill === "number") {
    return `纯技能效率 ${formatNumber(efficiency.manu_prod_skill)}%`;
  }
  if (group === "power") {
    const score = efficiency.power_skill_pct
      ?? (typeof efficiency.power_score === "number" ? Math.max(0, efficiency.power_score - 100) : undefined);
    if (typeof score === "number") {
      return `纯技能效率 ${formatNumber(score)}%`;
    }
  }
  return undefined;
}

function roomMapFor(layout: BaseBlueprint | undefined): Map<string, BlueprintRoom> {
  const map = new Map<string, BlueprintRoom>();
  for (const room of layout?.rooms ?? []) {
    map.set(room.id, room);
  }
  return map;
}

function blueprintProductLabel(room: BlueprintRoom): string | undefined {
  if (!room.product) return undefined;
  if ("factory" in room.product) return productLabel(room.product.factory.recipe, "manufacture");
  if ("trade" in room.product) return productLabel(room.product.trade.order, "trading");
  return undefined;
}

function trainingPositionSlots(trainee: string | null | undefined, trainer: string | null | undefined): RoomPositionSlot[] {
  const traineeName = trainee?.trim() || "";
  const trainerName = trainer?.trim() || "";
  return [
    {
      position: "trainee",
      positionLabel: "训练位",
      ...(traineeName ? { slot: { name: traineeName, label: traineeName } } : {}),
    },
    {
      position: "trainer",
      positionLabel: "协助位",
      ...(trainerName ? { slot: { name: trainerName, label: trainerName } } : {}),
    },
  ];
}

function layoutToRows(layout: BaseBlueprint | undefined): RoomRow[] {
  if (!layout) return [];
  const rows: RoomRow[] = [];
  const groupCounts = new Map<RoomGroup, number>();
  const sortedRooms = [...layout.rooms].sort((left, right) => {
    const leftGroup = BLUEPRINT_GROUP[left.kind];
    const rightGroup = BLUEPRINT_GROUP[right.kind];
    return (leftGroup ? GROUP_ORDER.indexOf(leftGroup) : Number.MAX_SAFE_INTEGER)
      - (rightGroup ? GROUP_ORDER.indexOf(rightGroup) : Number.MAX_SAFE_INTEGER);
  });

  for (const room of sortedRooms) {
    const group = BLUEPRINT_GROUP[room.kind];
    if (!group) continue;
    const index = groupCounts.get(group) ?? 0;
    groupCounts.set(group, index + 1);
    const positionSlots = group === "training" ? trainingPositionSlots(null, null) : undefined;
    const operatorSlots = positionSlots
      ? positionSlots.flatMap((positionSlot) => (positionSlot.slot ? [positionSlot.slot] : []))
      : [];
    rows.push({
      key: `${group}-${room.id}`,
      group,
      groupLabel: GROUP_LABELS[group],
      index,
      roomId: room.id,
      title: titleFor(group, index),
      level: room.level,
      product: blueprintProductLabel(room),
      ...(room.product ? { roomProduct: room.product } : {}),
      operators: operatorSlots.map((slot) => slot.name),
      operatorSlots,
      ...(positionSlots ? { positionSlots } : {}),
      autofill: false,
      rule: ruleFor(group, []),
      suspicious: false,
    });
  }

  return rows;
}

export function shiftToRows(
  shift: ContractScheduleShift | undefined,
  layout?: BaseBlueprint,
): RoomRow[] {
  if (!shift) return layoutToRows(layout);

  const rows: RoomRow[] = [];
  const layoutRoomMap = roomMapFor(layout);
  const roomsByGroup = new Map<RoomGroup, ContractShiftRoom[]>();
  for (const room of shift.rooms) {
    const group = FACILITY_GROUP[room.facility];
    if (!group) continue;
    const list = roomsByGroup.get(group) ?? [];
    list.push(room);
    roomsByGroup.set(group, list);
  }

  for (const group of GROUP_ORDER) {
    if (group === "training") {
      const trainingShiftRoom = roomsByGroup.get("training")?.[0];
      const layoutRoom = layout?.rooms.find((room) => room.kind === "training_room");
      if (!trainingShiftRoom && !layoutRoom) continue;
      const trainee = trainingShiftRoom?.slots?.[0]?.operator ?? null;
      const trainer = trainingShiftRoom?.slots?.[1]?.operator ?? shift.events?.training_assist ?? null;
      const positionSlots = trainingPositionSlots(trainee, trainer);
      const operatorSlots = positionSlots.flatMap((positionSlot) => (positionSlot.slot ? [positionSlot.slot] : []));
      rows.push({
        key: `training-${trainingShiftRoom?.room_id ?? layoutRoom?.id ?? "training_room"}`,
        group,
        groupLabel: GROUP_LABELS[group],
        index: 0,
        roomId: trainingShiftRoom?.room_id ?? layoutRoom?.id ?? "training_room",
        title: titleFor(group, 0),
        level: trainingShiftRoom?.level ?? layoutRoom?.level,
        operators: operatorSlots.map((slot) => slot.name),
        operatorSlots,
        positionSlots,
        autofill: false,
        rule: ruleFor(group, []),
        suspicious: false,
      });
      continue;
    }

    const groupRooms = roomsByGroup.get(group) ?? [];
    groupRooms.forEach((room, index) => {
      const layoutRoom = layoutRoomMap.get(room.room_id);
      const rawSlots = Array.isArray(room.slots) ? room.slots : [];
      const sourceOperatorSlots = rawSlots.map(slotLabel).filter((slot): slot is RoomOperatorSlot => Boolean(slot));
      const operators = sourceOperatorSlots.map((slot) => slot.label);
      const plainNames = sourceOperatorSlots.map((slot) => slot.name);
      const sourceEfficiency = contractEfficiencyToRoomEfficiency(room.efficiency, room.room_id, group);
      const missingLancetPowerEfficiency = group === "power"
        && sourceOperatorSlots.some((slot) => slot.name === "Lancet-2")
        && sourceEfficiency?.order_multiplier === 1
        && sourceEfficiency.total_efficiency === undefined
        && sourceEfficiency.final_efficiency === undefined;
      const operatorSlots = missingLancetPowerEfficiency
        ? sourceOperatorSlots.map((slot) => (
          slot.name === "Lancet-2" ? { ...slot, portraitAlert: "missing-power-efficiency" as const } : slot
        ))
        : sourceOperatorSlots;
      const efficiency = missingLancetPowerEfficiency
        ? { ...sourceEfficiency, total_efficiency: 0 }
        : sourceEfficiency;
      const resolvedProduct = contractProductFor(room.product, layoutRoom, group);
      const resolvedProductKey = contractProductKey(room.product ?? layoutRoom?.product);
      const usedManualOverride = room.efficiency?.used_manual_skill_override;

      rows.push({
        key: `${group}-${index}`,
        group,
        groupLabel: GROUP_LABELS[group],
        index,
        roomId: room.room_id,
        title: titleFor(group, index),
        level: room.level ?? layoutRoom?.level,
        product: productLabel(resolvedProductKey, group),
        ...(resolvedProduct ? { roomProduct: resolvedProduct } : {}),
        operators,
        operatorSlots,
        ...(room.autofill_slots?.length ? { autofillSlotIndices: [...room.autofill_slots] } : {}),
        autofill: maaRoomAutofill(room.autofill, {
          group,
          skip: room.skip,
          candidates: room.candidates,
          occupiedSlots: operatorSlots.length,
          capacity: layoutRoom?.dorm_beds ?? 5,
        }),
        efficiency,
        ...(typeof usedManualOverride === "number" && Number.isFinite(usedManualOverride)
          ? { manualSkillEfficiencyPct: usedManualOverride }
          : {}),
        efficiencyLabel: efficiencyLabel(group, efficiency),
        rule: ruleFor(group, plainNames),
        suspicious: operators.length === 0 && group !== "dormitory",
      });
    });
  }

  return rows;
}
