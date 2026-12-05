import assert from "node:assert/strict";
import test from "node:test";

import type { ContractScheduleModel, ContractScheduleShift } from "@riic/contracts/solver-http";
import type { PlayerInfo } from "skland-kit";
import { scheduleSnapshotFromPlayerInfo } from "@riic/platform-server/skland/normalize";
import { compareShifts, countShiftPlacementAdjustments } from "./skland.ts";
import type { SklandScheduleInfrastructure } from "@riic/arknights-domain/types";

function makeShift(index: number, rooms: ContractScheduleShift["rooms"]): ContractScheduleShift {
  return {
    index,
    duration_hours: 12,
    efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    events: {},
    rooms,
  };
}

const infrastructure: SklandScheduleInfrastructure = {
  storeTs: null, layoutLabel: "243", layoutSuggestion: null, layoutWarning: null,
  tiredOperators: ["能天使", "推进之王"],
  rooms: [
    { key: "control:0", group: "control", index: 0, level: 5, operators: [{ id: "a", name: "阿米娅", morale: 20 }] },
    { key: "trading:0", group: "trading", index: 0, level: 3, operators: [{ id: "b", name: "能天使", morale: 0 }], product: "gold" },
    { key: "manufacture:0", group: "manufacture", index: 0, level: 3, operators: [{ id: "c", name: "推进之王", morale: 0 }], product: "gold" },
    { key: "training:0", group: "training" as never, index: 0, level: 3, operators: [{ id: "x", name: "忽略干员", morale: 20 }] },
  ],
};
const schedule: Pick<ContractScheduleModel, "shifts"> = {
  shifts: [
    makeShift(0, [
      { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] },
      { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "推进之王" }, { operator: "德克萨斯" }] },
    ]),
    makeShift(1, [
      { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] },
      { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "能天使" }] },
      { room_id: "manu_1", facility: "factory", level: 3, slots: [{ operator: "推进之王" }] },
    ]),
  ],
};

test("compareShifts builds unique room-level adjustments and merges fatigue", () => {
  const first = compareShifts(schedule, infrastructure)[0]!;
  assert.equal(first.score, 25);
  assert.deepEqual(first.matched, ["阿米娅"]);
  assert.deepEqual(first.misplaced, ["推进之王"]);
  assert.equal(first.adjustments.length, 3);
  assert.deepEqual(first.adjustments.find((item) => item.operator === "推进之王"), { operator: "推进之王", currentRoomKey: "manufacture:0", targetRoomKey: "trading:0", issues: ["misplaced", "tired"] });
  assert.deepEqual(first.adjustments.find((item) => item.operator === "德克萨斯")?.issues, ["missing"]);
  assert.deepEqual(first.adjustments.find((item) => item.operator === "能天使")?.issues, ["unexpected"]);
  assert.equal(countShiftPlacementAdjustments(first), 3);
});

test("compareShifts supports multiple shifts and exact room matches", () => {
  const second = compareShifts(schedule, infrastructure)[1]!;
  assert.equal(second.score, 100);
  assert.equal(second.adjustments.length, 2);
  assert.ok(second.adjustments.every((item) => item.issues.length === 1 && item.issues[0] === "tired"));
  assert.equal(countShiftPlacementAdjustments(second), 0);
});

test("compareShifts reports a fully matching shift with no adjustments", () => {
  const second = compareShifts(schedule, { ...infrastructure, tiredOperators: [] })[1]!;
  assert.equal(second.score, 100);
  assert.deepEqual(second.adjustments, []);
});

test("compareShifts treats rooms of the same facility type as matches", () => {
  const comparison = compareShifts(
    {
      shifts: [makeShift(0, [
        { room_id: "trade_1", facility: "trade_post", level: 3, slots: [] },
        { room_id: "trade_2", facility: "trade_post", level: 3, slots: [{ operator: "Texas" }] },
      ])],
    },
    {
      storeTs: null,
      layoutLabel: "243",
      layoutSuggestion: null,
      layoutWarning: null,
      tiredOperators: [],
      rooms: [{
        key: "trading:0",
        group: "trading",
        index: 0,
        level: 3,
        operators: [{ id: "texas", name: "Texas", morale: 20 }],
        product: "gold",
      }],
    },
  )[0]!;

  assert.equal(comparison.score, 100);
  assert.deepEqual(comparison.matched, ["Texas"]);
  assert.deepEqual(comparison.misplaced, []);
  assert.deepEqual(comparison.adjustments, []);
  assert.equal(countShiftPlacementAdjustments(comparison), 0);
});

test("compareShifts keeps fatigue warnings for same-facility matches", () => {
  const comparison = compareShifts(
    {
      shifts: [makeShift(0, [
        { room_id: "trade_1", facility: "trade_post", level: 3, slots: [] },
        { room_id: "trade_2", facility: "trade_post", level: 3, slots: [{ operator: "Texas" }] },
      ])],
    },
    {
      storeTs: null,
      layoutLabel: "243",
      layoutSuggestion: null,
      layoutWarning: null,
      tiredOperators: ["Texas"],
      rooms: [{
        key: "trading:0",
        group: "trading",
        index: 0,
        level: 3,
        operators: [{ id: "texas", name: "Texas", morale: 0 }],
        product: "gold",
      }],
    },
  )[0]!;

  assert.equal(comparison.score, 100);
  assert.deepEqual(comparison.matched, ["Texas"]);
  assert.deepEqual(comparison.misplaced, []);
  assert.deepEqual(comparison.tiredScheduled, ["Texas"]);
  assert.deepEqual(comparison.adjustments, [{
    operator: "Texas",
    currentRoomKey: "trading:0",
    targetRoomKey: "trading:1",
    issues: ["tired"],
  }]);
  assert.equal(countShiftPlacementAdjustments(comparison), 0);
});

test("compareShifts excludes dormitories before calculating the match rate", () => {
  const comparison = compareShifts(
    {
      shifts: [makeShift(0, [
        { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] },
        { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "德克萨斯" }] },
        { room_id: "dorm_1", facility: "dormitory", level: 5, slots: [{ operator: "计划宿舍干员" }] },
      ])],
    },
    {
      storeTs: null,
      layoutLabel: "243",
      layoutSuggestion: null,
      layoutWarning: null,
      tiredOperators: ["计划宿舍干员"],
      rooms: [
        { key: "control:0", group: "control", index: 0, level: 5, operators: [{ id: "a", name: "阿米娅", morale: 20 }] },
        { key: "trading:0", group: "trading", index: 0, level: 3, operators: [{ id: "b", name: "能天使", morale: 20 }], product: "gold" },
        { key: "dormitory:0", group: "dormitory", index: 0, level: 5, operators: [{ id: "d", name: "当前宿舍干员", morale: 10 }] },
      ],
    },
  )[0]!;

  assert.equal(comparison.score, 33);
  assert.deepEqual(comparison.matched, ["阿米娅"]);
  assert.deepEqual(comparison.missing, ["德克萨斯"]);
  assert.deepEqual(comparison.unexpected, ["能天使"]);
  assert.deepEqual(comparison.tiredScheduled, []);
  assert.ok(comparison.adjustments.every((item) => !item.operator.includes("宿舍")));
});

test("compareShifts returns no comparisons without required input", () => {
  assert.deepEqual(compareShifts(undefined, infrastructure), []);
  assert.deepEqual(compareShifts(schedule, undefined), []);
});

test("compareShifts handles raw Skland PlayerInfo end-to-end when MAA includes recycle, training, processing, and dormitory", () => {
  const resident = (charId: string) => ({
    charId,
    ap: 7_200_000,
    lastApAddTime: 1_700_000_050,
    index: 0,
    workTime: 7_200,
    bubble: { normal: { add: 1, ts: 1_700_000_010 }, assist: { add: 0, ts: 1_700_000_020 } },
  });
  const baseChar = (charId: string, name: string, rarity = 5) => ({
    charInfo: {
      id: charId,
      name,
      nationId: "rhodes",
      groupId: "rhodes",
      displayNumber: "001",
      profession: "CASTER",
      subProfessionId: "core",
      subProfessionName: "中坚术师",
      appellation: name,
      sortId: 1,
      rarity,
    },
    char: {
      charId,
      skinId: "skin_1",
      level: 80,
      evolvePhase: 2 as const,
      potentialRank: 0,
      skills: [{ id: "skill_1", specializeLevel: 0 }],
      mainSkillLvl: 7,
      equip: [],
      favorPercent: 200,
      defaultSkillId: "skill_1",
      gainTime: 1_650_000_000,
      sortId: 1,
      exp: 0,
      gold: 0,
      rarity,
    },
  });
  const roster = [
    baseChar("char_002_amiya", "阿米娅", 4),
    baseChar("char_103_angel", "能天使", 5),
    baseChar("char_112_siege", "推进之王", 5),
    baseChar("char_190_clour", "红云", 3),
    baseChar("char_336_folivo", "稀音", 4),
    baseChar("char_102_texas", "德克萨斯", 4),
    baseChar("char_141_nights", "夜烟", 3),
  ];
  const rawInfo = {
    showConfig: { charSwitch: true, skinSwitch: true, standingsSwitch: true },
    currentTs: 1_700_000_100,
    status: {
      uid: "123456789",
      name: "博士",
      level: 120,
      avatar: { type: "ICON", id: "avatar", url: "https://example.com/avatar.png" },
      registerTs: 1_600_000_000,
      mainStageProgress: "14-21",
      secretary: { charId: "char_002_amiya", skinId: "skin_1" },
      resume: "",
      subscriptionEnd: 1_800_000_000,
      ap: { current: 100, max: 135, lastApAddTime: 1_700_000_000, completeRecoveryTime: 1_700_010_000 },
      storeTs: 1_700_000_090,
      lastOnlineTs: 1_700_000_080,
      charCnt: roster.length,
      furnitureCnt: 200,
      skinCnt: 1,
    },
    assistChars: [],
    chars: roster.map((item) => item.char),
    recruit: [],
    charInfoMap: Object.fromEntries(roster.map((item) => [item.char.charId, item.charInfo])),
    building: {
      control: { slotId: "control", chars: [resident("char_002_amiya")], level: 5 },
      powers: [{ slotId: "power_1", chars: [], level: 3 }],
      manufactures: [{
        slotId: "factory_1",
        chars: [resident("char_112_siege")],
        level: 3,
        speed: 1,
        complete: 1,
        capacity: 10,
        weight: 10,
        formulaId: 1,
        remain: 99,
        completeWorkTime: 1_700_001_000,
        lastUpdateTime: 1_700_000_000,
      }],
      tradings: [{
        slotId: "trade_1",
        chars: [resident("char_103_angel")],
        level: 3,
        stock: [],
        stockLimit: 10,
        strategy: "O_GOLD",
        completeWorkTime: 1_700_001_200,
        lastUpdateTime: 1_700_000_000,
      }],
      dormitories: [{ slotId: "dorm_1", chars: [resident("char_141_nights")], level: 5, comfort: 5_000 }],
      hire: null,
      meeting: null,
      training: {
        slotId: "training_1",
        level: 3,
        trainee: { charId: "char_102_texas", ap: 7_200_000, lastApAddTime: 1_700_000_050, targetSkill: -1 },
        trainer: null,
        remainPoint: 0,
        speed: 1,
        lastUpdateTime: 1_700_000_000,
        remainSecs: 0,
      },
      labor: { value: 200, maxValue: 200, remainSecs: 300, lastUpdateTime: 1_700_000_000 },
      elevators: [],
      corridors: [],
      furniture: { total: 200 },
      tiredChars: [],
    },
    skins: [],
    skinInfoMap: {},
    campaign: { records: [], reward: { current: 0, total: 0 } },
    campaignInfoMap: {},
    campaignZoneInfoMap: {},
    equipmentInfoMap: {},
    tower: { records: [], reward: { higherItem: { current: 0, total: 0 }, lowerItem: { current: 0, total: 0 }, termTs: 0 } },
    towerInfoMap: {},
    rogue: { records: [] },
    rogueInfoMap: {},
    routine: { daily: { current: 0, total: 10 }, weekly: { current: 0, total: 100 } },
    activity: [],
    activityInfoMap: {},
    stageInfoMap: {},
    manufactureFormulaInfoMap: { 1: { id: "1", itemId: "3003", count: 1, weight: 1, costPoint: 1 } },
    charAssets: [],
    skinAssets: [],
    activityBannerList: { list: [] },
    bossRush: [],
  } as unknown as PlayerInfo;

  const snapshot = scheduleSnapshotFromPlayerInfo(
    rawInfo,
    [{ uid: "123456789", nickname: "博士", channelName: "官服", isDefault: true }],
    { layoutLabel: "243", layoutSuggestion: null, layoutWarning: null },
  );
  const planWithRecycle: Pick<ContractScheduleModel, "shifts"> = {
    shifts: [makeShift(0, [
      { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] },
      { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "能天使" }] },
      { room_id: "manu_1", facility: "factory", level: 3, slots: [{ operator: "推进之王" }] },
      { room_id: "dorm_1", facility: "dormitory", level: 5, slots: [{ operator: "夜烟" }] },
      { room_id: "training_room", facility: "training_room", level: 3, slots: [{ operator: "德克萨斯" }] },
      { room_id: "workshop", facility: "workshop", level: 3, slots: [{ operator: "德克萨斯" }] },
      { room_id: "recycle", facility: "recycle", level: 3, slots: [{ operator: "红云" }, { operator: "稀音" }] },
    ])],
  };

  // Skland PlayerInfo.building does not report recycle (and filters training/processing),
  // so operators scheduled into recycle must not be falsely flagged as missing.
  const matched = compareShifts(planWithRecycle, snapshot.infrastructure)[0];
  assert.equal(matched.score, 100);
  assert.deepEqual(matched.matched, ["推进之王", "能天使", "阿米娅"]);
  assert.deepEqual(matched.missing, []);
  assert.deepEqual(matched.adjustments, []);
  assert.equal(countShiftPlacementAdjustments(matched), 0);

  // If an operator scheduled for recycle is currently occupying a comparable Skland room, flag unexpected.
  rawInfo.building.tradings[0]!.chars.push(resident("char_190_clour"));
  const misplacedInTrading = scheduleSnapshotFromPlayerInfo(
    rawInfo,
    [{ uid: "123456789", nickname: "博士", channelName: "官服", isDefault: true }],
    { layoutLabel: "243", layoutSuggestion: null, layoutWarning: null },
  );
  const adjusted = compareShifts(planWithRecycle, misplacedInTrading.infrastructure)[0];
  assert.deepEqual(adjusted.unexpected, ["红云"]);
  assert.deepEqual(adjusted.adjustments, [{
    operator: "红云",
    currentRoomKey: "trading:0",
    targetRoomKey: null,
    issues: ["unexpected"],
  }]);
  assert.equal(countShiftPlacementAdjustments(adjusted), 1);
});
