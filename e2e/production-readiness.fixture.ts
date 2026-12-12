import { expect, type Locator, type Page } from "@playwright/test";
import type {
  ContractFacilityKind,
  ContractRoomEfficiencyDetail,
  ContractScheduleShift,
  ContractShiftRoom,
  ContractShiftSlotAssignment,
  ManualEvaluateRequest,
  MoodSimulateRequest,
  ScheduleExportRequest,
  ScheduleImportRequest,
} from "@riic/contracts/solver-http";
import type { MoodRateLedgerV2, MoodSimulateV2Response, MoodTrackPieceV2 } from "@riic/arknights-domain/mood-v2-contract";
import type { PublicPlanData } from "@riic/arknights-domain/types";
import { droneTargetShiftIndex } from "@riic/arknights-domain/drone-plan-mapping";
import { installMockSessionRefresh } from "./mock-session-refresh";
import operatorCatalog from "@riic/arknights-domain/generated/arkntools/operator-catalog.json" with { type: "json" };

const amiyaPortraitCandidate = operatorCatalog.find((operator) => operator.id === "char_002_amiya")?.portrait;

if (!amiyaPortraitCandidate) throw new Error("Generated operator catalog is missing Amiya's portrait.");
export const amiyaPortrait = amiyaPortraitCandidate;

export const requestId = "11111111-1111-4111-8111-111111111111";

export const diagnosticId = "22222222-2222-4222-8222-222222222222";

export const now = Date.now();

export const layout243 = {
  template: "243",
  drone_cap: 235,
  scenario: {},
  rooms: [
    { id: "workshop", kind: "workshop", level: 3 },
    { id: "training_room", kind: "training_room", level: 3 },
  ],
};

export async function expectUnifiedDialogTypography(dialog: Locator, radius: "24px" | "32px" = "32px") {
  await expect(dialog).toHaveClass(/dialog-surface/);
  await expect(dialog).toHaveCSS("border-radius", radius);
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS("font-size", "18px");
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveCSS("font-weight", "600");
  await expect(dialog.locator('[data-slot="dialog-description"]')).toHaveCSS("font-size", "13px");
}

export async function expectUnifiedDialogAction(
  button: Locator,
  { width, height }: { width?: "176px" | "196px"; height: "44px" | "46px" }
) {
  if (width) await expect(button).toHaveCSS("width", width);
  await expect(button).toHaveCSS("height", height);
  await expect(button).toHaveCSS("border-radius", "22px");
  await expect(button).toHaveCSS("font-size", "13px");
}

export async function expectButtonGeometryStable(button: Locator) {
  await expect(button).toBeVisible();
  await expect.poll(() => button.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      hasSize: rect.width > 1 && rect.height > 1,
      inlineTransform: (element as HTMLElement).style.transform,
      collapsedTransform: style.transform === "matrix(0, 0, 0, 0, 0, 0)",
    };
  })).toEqual({
    hasSize: true,
    inlineTransform: "",
    collapsedTransform: false,
  });
}

export async function armEndingTransitionCapture(element: Locator, label: string) {
  await element.evaluate((node, captureLabel) => {
    const attribute = `data-motion-exit-${captureLabel}`;
    const root = document.documentElement;
    root.removeAttribute(attribute);
    const observedDurations = new Set<number | string>();
    const record = (durations: Array<number | string>) => {
      for (const duration of durations) observedDurations.add(duration);
      if (observedDurations.size) root.setAttribute(attribute, JSON.stringify([...observedDurations]));
    };
    // A busy runner can deliver the next frame after the exit has finished.
    // Record native completion events as well as active animation timings.
    const onEnd = (event: Event) => {
      if (event.target !== node || !node.hasAttribute("data-ending-style")) return;
      record([Math.round((event as AnimationEvent | TransitionEvent).elapsedTime * 1_000)]);
    };
    node.addEventListener("animationend", onEnd);
    node.addEventListener("transitionend", onEnd);

    const capture = () => {
      if (!node.hasAttribute("data-ending-style")) return false;
      requestAnimationFrame(() => {
        record(node.getAnimations().map((animation) => {
          const duration = animation.effect?.getTiming().duration ?? 0;
          return typeof duration === "object" ? String(duration) : duration;
        }));
      });
      return true;
    };

    if (capture()) return;
    const observer = new MutationObserver(() => {
      if (!capture()) return;
      observer.disconnect();
    });
    observer.observe(node, { attributes: true, attributeFilter: ["data-ending-style"] });
  }, label);
}

export async function expectCapturedExitDuration(page: Page, label: string, durationMs: number) {
  await expect.poll(() => page.locator("html").getAttribute(`data-motion-exit-${label}`)).toContain(String(durationMs));
}

export async function expectMotionDuration(element: Locator, durationMs: number, subtree = false) {
  await expect.poll(() => element.evaluate((node, options) => (
    node.getAnimations({ subtree: options.subtree }).some((animation) => {
      const duration = Number(animation.effect?.getTiming().duration ?? 0);
      return Math.abs(duration - options.durationMs) < 1;
    })
  ), { durationMs, subtree })).toBe(true);
}

export async function armMotionCapture(page: Page, selector: string, label: string, durationMs: number) {
  await page.evaluate(({ selector, label, durationMs }) => {
    const attribute = `data-motion-enter-${label}`;
    const root = document.documentElement;
    const startedAt = performance.now();
    root.removeAttribute(attribute);

    const inspect = () => {
      const timing = Array.from(document.querySelectorAll(selector))
        .flatMap((element) => element.getAnimations())
        .map((animation) => animation.effect?.getTiming())
        .find((candidate) => Math.abs(Number(candidate?.duration ?? 0) - durationMs) < 1);
      if (timing) {
        root.setAttribute(attribute, JSON.stringify({
          duration: Number(timing.duration),
          delay: Number(timing.delay),
        }));
        return;
      }
      if (performance.now() - startedAt < 5_000) requestAnimationFrame(inspect);
    };

    inspect();
  }, { selector, label, durationMs });
}

export async function armMotionCollectionCapture(page: Page, selector: string, label: string, durationMs: number) {
  await page.evaluate(({ selector, label, durationMs }) => {
    const attribute = `data-motion-enter-${label}`;
    const root = document.documentElement;
    const startedAt = performance.now();
    root.removeAttribute(attribute);

    const inspect = () => {
      const elements = Array.from(document.querySelectorAll(selector));
      const timings = elements.map((element) => element.getAnimations()
        .map((animation) => animation.effect?.getTiming())
        .find((candidate) => Math.abs(Number(candidate?.duration ?? 0) - durationMs) < 1));
      if (elements.length > 0 && timings.every(Boolean)) {
        root.setAttribute(attribute, JSON.stringify(timings.map((timing) => ({
          duration: Number(timing?.duration),
          delay: Number(timing?.delay),
        }))));
        return;
      }
      if (performance.now() - startedAt < 5_000) requestAnimationFrame(inspect);
    };

    inspect();
  }, { selector, label, durationMs });
}

export async function expectCapturedMotion(page: Page, label: string, durationMs: number, delayMs = 0) {
  await expect.poll(async () => {
    const value = await page.locator("html").getAttribute(`data-motion-enter-${label}`);
    return value ? JSON.parse(value) as { duration: number; delay: number } : null;
  }).toEqual({ duration: durationMs, delay: delayMs });
}

export async function expectCapturedMotionDelays(page: Page, label: string, durationMs: number, delays: number[]) {
  await expect.poll(async () => {
    const value = await page.locator("html").getAttribute(`data-motion-enter-${label}`);
    if (!value) return null;

    return (JSON.parse(value) as Array<{ duration: number; delay: number }>).map(({ duration, delay }) => ({
      duration: Math.round(duration),
      delay: Math.round(delay),
    }));
  }).toEqual(delays.map((delay) => ({ duration: durationMs, delay })));
}

export async function armTransientStyleCapture(page: Page, selector: string, label: string) {
  await page.evaluate(({ selector, label }) => {
    const attribute = `data-motion-style-${label}`;
    const root = document.documentElement;
    let startedAt: number | undefined;
    let framePending = false;
    root.removeAttribute(attribute);

    const observer = new MutationObserver(() => inspect());
    const inspect = () => {
      if (root.hasAttribute(attribute)) return;
      const elements = document.querySelectorAll(selector);
      if (!elements.length) return;
      startedAt ??= performance.now();
      for (const element of elements) {
        const style = getComputedStyle(element);
        const opacity = Number(style.opacity);
        const transform = style.transform;
        const moved = !["none", "matrix(1, 0, 0, 1, 0, 0)", "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)"].includes(transform);
        if (moved || opacity < 0.999) {
          root.setAttribute(attribute, JSON.stringify({ opacity, transform }));
          observer.disconnect();
          return;
        }
      }
      if (performance.now() - startedAt < 5_000 && !framePending) {
        framePending = true;
        requestAnimationFrame(() => { framePending = false; inspect(); });
      } else if (performance.now() - startedAt >= 5_000) {
        observer.disconnect();
      }
    };

    // Cold route compilation may outlast the capture window before the target
    // mounts. Observe its arrival, then sample the original five-second window.
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-activity-phase"] });
    inspect();
  }, { selector, label });
}

export async function expectCapturedStyleMotion(page: Page, label: string) {
  await expect.poll(() => page.locator("html").getAttribute(`data-motion-style-${label}`)).not.toBeNull();
}

export async function waitForContentReady(element: Locator) {
  await expect.poll(() => element.evaluate(node => {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (parent.inert || parent.getAttribute("aria-hidden") === "true") return false;
      if (parent.getAnimations().some(animation => animation.playState === "running")) return false;
    }
    return true;
  })).toBe(true);
}

export async function waitForOwnAnimations(element: Locator) {
  await element.evaluate(async (node) => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    await Promise.race([
      Promise.all(node.getAnimations().map((animation) => animation.finished.catch(() => undefined))),
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
  });
}

export async function gotoStable(page: Page, path: string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      if (new URL(page.url()).pathname === path) return;
    } catch (error) {
      lastError = error;
      if (!/interrupted by another navigation|Load failed/i.test(String(error))) throw error;
    }
    await page.waitForTimeout(250);
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Unable to navigate to ${path} after a development reload.`);
}

export async function expectVisibleNumbersUseNumberFont(page: Page, scope: Locator = page.locator("body")) {
  await page.evaluate(async () => {
    const numberFamily = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-number-source")
      .split(",")[0]
      .trim()
      .replace(/^['"]|['"]$/g, "");
    if (numberFamily) {
      await document.fonts.load(`16px "${numberFamily}"`, "0123456789+-.,%/:−");
    }
    await document.fonts.ready;
  });
  const audit = await scope.evaluate((root) => {
    const numberFamily = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-number-source")
      .split(",")[0]
      .trim()
      .replace(/^['"]|['"]$/g, "");
    const elements = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))]
      .filter((element): element is HTMLElement => element instanceof HTMLElement);
    const failures: Array<{ tag: string; text: string; fontFamily: string }> = [];

    for (const element of elements) {
      if (element.closest("svg, [aria-hidden='true'], [data-ui-number-font]")) continue;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || rect.width === 0 || rect.height === 0) continue;

      const directText = Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? "")
        .join(" ");
      const controlValue = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
        ? element.value
        : "";
      const numericText = `${directText} ${controlValue}`.replace(/\s+/g, " ").trim();
      if (!/\d/.test(numericText) || style.fontFamily.includes(numberFamily)) continue;

      failures.push({
        tag: element.tagName.toLowerCase(),
        text: numericText.slice(0, 100),
        fontFamily: style.fontFamily,
      });
    }

    return {
      failures,
      loaded: Boolean(numberFamily) && document.fonts.check(`16px "${numberFamily}"`, "0123456789+-.,%/:−"),
      numberFamily,
    };
  });

  expect(audit.numberFamily).toBeTruthy();
  expect(audit.loaded).toBe(true);
  expect(audit.failures, JSON.stringify(audit.failures, null, 2)).toEqual([]);
}

export const profile = {
  schema_version: 4,
  rotation_profile: "abc_12_6_6",
  layout_label: "243",
  operbox_label: "243 全精二示例",
  baseline_label: "产品推荐基准",
  summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, manufacture_pool_ready: 1 },
  domains: [],
  rotation: {},
  baseline_rotation: {},
  actions: [],
  flags: [],
  narration_hints: [],
};

type SlotInput = string | { name: string; skill?: number | null } | null;

export function contractSlot(
  entry: SlotInput,
  options: { autofill?: boolean } = {},
): ContractShiftSlotAssignment {
  if (entry === null) {
    return options.autofill ? { operator: null, is_autofill: true } : { operator: null };
  }
  if (typeof entry === "string") {
    return { operator: entry };
  }
  return {
    operator: entry.name,
    ...(entry.skill !== null && entry.skill !== undefined ? { skill_index: entry.skill } : {}),
  };
}

export function contractDetail(
  totalEfficiency: number,
  skillEfficiency: number,
  overrides: Partial<ContractRoomEfficiencyDetail> = {},
): ContractRoomEfficiencyDetail {
  return {
    base_efficiency: 1,
    skill_efficiency: skillEfficiency,
    global_efficiency: Math.max(0, Number((totalEfficiency - 1 - skillEfficiency).toFixed(4))),
    total_efficiency: totalEfficiency,
    order_multiplier: 1,
    final_efficiency: totalEfficiency,
    gold_equivalent_efficiency: 0,
    ...overrides,
  };
}

export function contractRoom(
  room_id: string,
  facility: ContractFacilityKind,
  slots: ContractShiftSlotAssignment[] = [],
  overrides: Partial<ContractShiftRoom> = {},
): ContractShiftRoom {
  return {
    room_id,
    facility,
    level: facility === "control_center" || facility === "dormitory" ? 5 : 3,
    skip: false,
    slots,
    ...overrides,
  };
}

export function scheduleShift(
  index: number,
  duration_hours: number,
  rooms: ContractShiftRoom[] = [contractRoom("workshop", "workshop", [contractSlot("阿米娅")])],
  overrides: Partial<ContractScheduleShift> = {},
): ContractScheduleShift {
  return {
    index,
    name: `班次 ${index + 1}`,
    duration_hours,
    active_teams: index % 2 === 0 ? ["alpha"] : ["beta"],
    resting_team: index % 2 === 0 ? "beta" : "alpha",
    efficiencies: {
      trade_efficiency: 0,
      manufacture_efficiency: 0,
      power_efficiency: 0,
      weighted_trade: 0,
      weighted_manufacture: 0,
      weighted_power: 0,
    },
    events: {},
    rooms,
    ...overrides,
  };
}

export function updateScheduleRooms(
  result: PublicPlanData,
  updater: (rooms: ContractShiftRoom[], shiftIndex: number) => ContractShiftRoom[],
): PublicPlanData {
  return {
    ...result,
    schedule: {
      ...result.schedule,
      shifts: result.schedule.shifts.map((shift, index) => ({
        ...shift,
        rooms: updater(shift.rooms, index),
      })),
    },
  };
}

export const planData: PublicPlanData = {
  contractVersion: 2,
  profile,
  schedule: {
    profile_key: "abc_12_6_6",
    rotation_mode: "timed",
    execution_complete: true,
    daily_is_estimate: false,
    daily: {
      trade: 0,
      manufacture: 0,
      power: 0,
      production: { lmd: 34_254, pure_gold: 53_000, battle_records: 22_400, originium_shards: 48, orundum: 360 },
    },
    drone_accounting: {
      per_shift: [],
      total_battle_records_per_day: 0,
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
    },
    shifts: [0, 1, 2].map((index) => scheduleShift(index, index === 0 ? 12 : 6, [
      contractRoom("workshop", "workshop", [contractSlot("阿米娅")]),
    ], {
      active_teams: ["A"],
      resting_team: "B",
    })),
  },
  durationMs: 42,
  diagnosticId,
};

export function rotationResultData({
  rotationProfile,
  durations,
  profileOverrides = {},
}: {
  rotationProfile: "abc_12_6_6" | "main_backup_12_12" | "fiammetta_8_8_4_4" | "abyssal_7_5_7_5";
  durations: number[];
  profileOverrides?: Record<string, unknown>;
}): PublicPlanData {
  return {
    ...planData,
    profile: {
      ...profile,
      rotation_profile: rotationProfile,
      ...profileOverrides,
    },
    schedule: {
      ...planData.schedule,
      profile_key: rotationProfile,
      shifts: durations.map((duration, index) => scheduleShift(index, duration)),
      daily: {
        trade: 5.288,
        manufacture: 9.175,
        power: 3.552,
        production: { ...planData.schedule.daily.production },
      },
    },
  };
}

export const twoShiftPlanBase = rotationResultData({
  rotationProfile: "main_backup_12_12",
  durations: [12, 12],
  profileOverrides: {
    rotation: {
      daily_trade_efficiency: 5.288,
      daily_manufacture_efficiency: 9.175,
      daily_power_efficiency: 3.552,
    },
    baseline_rotation: {
      daily_trade_efficiency: 4.968,
      daily_manufacture_efficiency: 8.5,
      daily_power_efficiency: 3.2,
    },
    domains: [{
      id: "manufacture",
      label: "制造站",
      current: {
        operators: ["阿米娅"],
        final_efficiency: 1.55,
        mechanic_equivalent_efficiency: 1.42,
      },
      baseline: {
        operators: ["基准组合"],
        final_efficiency: 1.4,
        mechanic_equivalent_efficiency: 1.31,
      },
      gap_ratio: 0.107,
      severity: "ok",
    }],
    actions: [{
      priority: "中",
      kind: "promote_tier_up",
      operator: "阿米娅",
      domain_id: "manufacture",
      message: "提升精英阶段以补齐制造轮换。",
      current_elite: 1,
      tier_up_requirement: "精2",
    }],
  },
});

export const twoShiftPlanData: PublicPlanData = {
  ...twoShiftPlanBase,
  schedule: {
    ...twoShiftPlanBase.schedule,
    daily: {
      ...twoShiftPlanBase.schedule.daily,
      production: { lmd: 34_254, pure_gold: 53_000, battle_records: 22_400, originium_shards: 48, orundum: 360 },
    },
    shifts: twoShiftPlanBase.schedule.shifts.map((shift, index) => ({
      ...shift,
      events: {
        ...shift.events,
        drone_target_facility: "factory",
        drone_target_room_id: index === 0 ? "manu_1" : "manu_3",
      },
      rooms: [
        contractRoom("trade_1", "trade_post", [], {
          product: { trade: { order: "gold" } },
          efficiency: contractDetail(2.35, 1.32, {
            order_multiplier: 1.42,
            final_efficiency: 3.337,
            gold_equivalent_efficiency: 0.42,
          }),
        }),
        contractRoom("trade_2", "trade_post", [], {
          product: { trade: { order: "originium" } },
          efficiency: contractDetail(1.5, 0.5),
        }),
        contractRoom("manu_1", "factory", [], {
          product: { factory: { recipe: "gold" } },
          efficiency: contractDetail(2.36, 1.3),
        }),
        contractRoom("manu_2", "factory", [], {
          product: { factory: { recipe: "gold" } },
          efficiency: contractDetail(2.0, 0.94),
        }),
        contractRoom("manu_3", "factory", [], {
          product: { factory: { recipe: "battle_record" } },
          efficiency: contractDetail(2.0, 0.94),
        }),
        contractRoom("manu_4", "factory", [], {
          product: { factory: { recipe: "originium" } },
          efficiency: contractDetail(2.0, 0.94),
        }),
        contractRoom("power_1", "power_plant", [], { efficiency: contractDetail(1.2, 0.2) }),
        contractRoom("power_2", "power_plant", [], { efficiency: contractDetail(1.2, 0.2) }),
        contractRoom("power_3", "power_plant", [], { efficiency: contractDetail(1.2, 0.2) }),
        contractRoom("workshop", "workshop", [contractSlot("阿米娅")]),
      ],
    })),
  },
};

export const fourShiftPlanData: PublicPlanData = rotationResultData({
  rotationProfile: "fiammetta_8_8_4_4",
  durations: [8, 8, 4, 4],
});

export const scheduleVisualPlanData: PublicPlanData = updateScheduleRooms(planData, (_, index) => [
  contractRoom("trade_1", "trade_post", [
    contractSlot({ name: "阿米娅", skill: 1 }),
    contractSlot({ name: "凯尔希", skill: 99 }),
    contractSlot("贝洛内"),
  ], { product: { trade: { order: "gold" } } }),
  contractRoom("workshop", "workshop", [contractSlot({ name: "阿米娅", skill: 2 })]),
  ...(index === 0 ? [] : []),
]);

export const adjacentPortraitOperators = ["阿米娅", "凯尔希", "贝洛内"] as const;

export const adjacentPortraitPlanData: PublicPlanData = updateScheduleRooms(scheduleVisualPlanData, (_, index) => [
  contractRoom("trade_1", "trade_post", [
    contractSlot(adjacentPortraitOperators[index] ?? adjacentPortraitOperators[0]),
  ], { product: { trade: { order: "gold" } } }),
]);

export const lazyPortraitPlanData: PublicPlanData = updateScheduleRooms(scheduleVisualPlanData, (rooms) => rooms.map((room) => (
  room.room_id === "workshop"
    ? { ...room, slots: [contractSlot({ name: "嘉辛塔", skill: 1 })] }
    : room
)));

export const productChangePlanData: PublicPlanData = updateScheduleRooms(scheduleVisualPlanData, (rooms) => [
  ...rooms.filter((room) => room.facility !== "trade_post" && room.facility !== "factory"),
  contractRoom("trade_1", "trade_post", [], { product: { trade: { order: "gold" } } }),
  contractRoom("trade_2", "trade_post", [], { product: { trade: { order: "gold" } } }),
  contractRoom("manu_1", "factory", [], { product: { factory: { recipe: "gold" } } }),
  contractRoom("manu_2", "factory", [], { product: { factory: { recipe: "gold" } } }),
  contractRoom("manu_3", "factory", [], { product: { factory: { recipe: "gold" } } }),
  contractRoom("manu_4", "factory", [], { product: { factory: { recipe: "gold" } } }),
]);

export const motionPlanBase = rotationResultData({
  rotationProfile: "abc_12_6_6",
  durations: [12, 6, 6],
});

export const motionPlanData: PublicPlanData = {
  ...motionPlanBase,
  schedule: {
    ...motionPlanBase.schedule,
    shifts: motionPlanBase.schedule.shifts.map((shift, index) => ({
      ...shift,
      rooms: [
        contractRoom("control", "control_center", []),
        contractRoom("trade_1", "trade_post", [
          contractSlot({ name: ["阿米娅", "凯尔希", "贝洛内"][index]!, skill: 2 }),
        ], { product: { trade: { order: "gold" } } }),
        contractRoom("trade_2", "trade_post", [], { product: { trade: { order: "gold" } } }),
        contractRoom("manu_1", "factory", [], { product: { factory: { recipe: "gold" } } }),
        contractRoom("manu_2", "factory", [], { product: { factory: { recipe: "gold" } } }),
        contractRoom("manu_3", "factory", [], { product: { factory: { recipe: "gold" } } }),
        contractRoom("manu_4", "factory", [], { product: { factory: { recipe: "gold" } } }),
        contractRoom("power_1", "power_plant", []),
        contractRoom("power_2", "power_plant", []),
        contractRoom("power_3", "power_plant", []),
        contractRoom("dorm_1", "dormitory", [], { autofill: true }),
        contractRoom("dorm_2", "dormitory", [], { autofill: true }),
        contractRoom("dorm_3", "dormitory", [], { autofill: true }),
        contractRoom("dorm_4", "dormitory", [], { autofill: true }),
        contractRoom("meeting", "meeting_room", []),
        contractRoom("hire", "office", []),
        contractRoom("training_room", "training_room", [
          { operator: ["Training-A", "Training-B", null][index] ?? null },
          { operator: ["Trainer-A", null, "Trainer-C"][index] ?? null },
        ]),
        contractRoom("workshop", "workshop", [
          contractSlot({ name: ["阿米娅", "凯尔希", "贝洛内"][index]!, skill: 2 }),
        ]),
      ],
    })),
  },
};

export const sampleData = [{
  id: "char_002_amiya",
  name: "阿米娅",
  elite: 2,
  level: 80,
  own: true,
  potential: 6,
  rarity: 5,
}];

export const authenticatedSklandSnapshot = {
  player: {
    uid: "123456789",
    nickname: "测试博士",
    level: 120,
    channelName: "官服",
    avatarUrl: null,
    registerTs: 1_600_000_000,
    mainStageProgress: "14-21",
    resume: "为了更好的明天。",
    subscriptionEnd: 1_800_000_000,
    storeTs: 1_700_000_090,
    lastOnlineTs: 1_700_000_080,
    sanity: { current: 120, max: 135, completeRecoveryTime: 1_700_010_000 },
    secretary: { id: "char_002_amiya", name: "阿米娅", skinName: "见习联结者" },
    counts: { operators: 2, furniture: 200, skins: 1 },
  },
  roles: [
    { uid: "123456789", nickname: "测试博士", channelName: "官服", isDefault: true },
    { uid: "987654321", nickname: "测试博士二号", channelName: "B服", isDefault: false },
  ],
  operbox: [
    { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
    { id: "char_003_kalts", name: "凯尔希", elite: 2, level: 90, own: true, potential: 1, rarity: 6 },
  ],
  infrastructure: {
    currentTs: 1_700_000_100,
    storeTs: 1_700_000_090,
    layoutLabel: "243",
    layoutSuggestion: layout243,
    layoutWarning: null,
    tiredOperators: ["阿米娅"],
    labor: { value: 235, maxValue: 235, remainSecs: 0, lastUpdateTime: 1_700_000_000 },
    furnitureTotal: 200,
    training: {
      trainee: "凯尔希",
      trainer: "阿米娅",
      skillIndex: 2,
      remainSecs: 3_600,
      remainPoint: 100,
      speed: 1.2,
      completeWorkTime: 1_700_003_700,
    },
    rooms: [
      {
        key: "control",
        group: "control",
        index: 0,
        level: 5,
        operators: [{ id: "char_002_amiya", name: "阿米娅", morale: 18, workTime: 7_200, lastMoraleUpdateTs: 1_700_000_050 }],
      },
      {
        key: "trade-0",
        group: "trading",
        index: 0,
        level: 3,
        product: "gold",
        operators: [],
        production: { stock: 10, capacity: 10, unitCapacity: null, completed: null, remaining: null, completeWorkTime: 1_700_001_200 },
        orders: [{ delivery: [{ type: "material", count: 3 }], reward: { type: "lmd", count: 1_500 } }],
        lastUpdateTime: 1_700_000_000,
      },
      {
        key: "factory-0",
        group: "manufacture",
        index: 0,
        level: 3,
        product: "battle_record",
        operators: [],
        production: { stock: 2, capacity: 10, unitCapacity: 78, completed: 2, remaining: 8, completeWorkTime: 1_700_001_000 },
        speed: 1.5,
        lastUpdateTime: 1_700_000_000,
      },
      {
        key: "dorm-0",
        group: "dormitory",
        index: 0,
        level: 5,
        operators: [
          { id: "char_003_kalts", name: "凯尔希", morale: 24, workTime: 0, lastMoraleUpdateTs: 1_700_000_050 },
          { id: "char_002_amiya", name: "阿米娅", morale: 18, workTime: 0, lastMoraleUpdateTs: 1_700_000_050 },
        ],
        comfort: 5_000,
      },
      {
        key: "meeting",
        group: "meeting",
        index: 0,
        level: 3,
        operators: [],
        clue: {
          board: ["莱茵生命", "罗德岛"],
          own: 4,
          received: 1,
          dailyReward: true,
          needReceive: 2,
          sharing: true,
          shareCompleteTime: 1_700_005_000,
        },
        completeWorkTime: 1_700_003_000,
        lastUpdateTime: 1_700_000_000,
      },
      {
        key: "hire",
        group: "hire",
        index: 0,
        level: 3,
        operators: [],
        refreshCount: 2,
        completeWorkTime: 1_700_002_000,
      },
      {
        key: "training-1",
        group: "training",
        index: 0,
        level: 3,
        operators: [
          { id: "char_003_kalts", name: "凯尔希", morale: 24, lastMoraleUpdateTs: 1_700_000_050, position: "trainee" },
          { id: "char_002_amiya", name: "阿米娅", morale: 18, lastMoraleUpdateTs: 1_700_000_050, position: "trainer" },
        ],
        occupancy: { current: 2, capacity: 2 },
      },
      {
        key: "workshop",
        group: "processing",
        index: 0,
        level: 3,
        operators: [],
      },
    ],
  },
  operators: [
    {
      id: "char_003_kalts",
      name: "凯尔希",
      rarity: 6,
      profession: "MEDIC",
      subProfessionName: "医师",
      elite: 2,
      level: 90,
      potential: 1,
      favorPercent: 200,
      mainSkillLevel: 7,
      skills: [{ index: 1, specializeLevel: 3 }, { index: 2, specializeLevel: 1 }],
      modules: [{ id: "uniequip_1", name: "医者意志", level: 3, locked: false, isDefault: true }],
      currentSkinName: "残余",
      acquiredAt: 1_650_000_000,
      isAssist: true,
    },
    {
      id: "char_002_amiya",
      name: "阿米娅",
      rarity: 5,
      profession: "CASTER",
      subProfessionName: "中坚术师",
      elite: 2,
      level: 80,
      potential: 6,
      favorPercent: 200,
      mainSkillLevel: 7,
      skills: [{ index: 1, specializeLevel: 3 }],
      modules: [],
      currentSkinName: "见习联结者",
      acquiredAt: 1_600_000_000,
      isAssist: false,
    },
  ],
  skins: [{
    id: "skin_amiya",
    name: "见习联结者",
    brandId: "EPOQUE",
    operatorId: "char_002_amiya",
    operatorName: "阿米娅",
    obtainedAt: 1_660_000_000,
    isCurrent: true,
  }],
  progress: {
    recruit: [{ index: 0, startTs: 1_699_990_000, finishTs: 1_700_000_050, state: "completed" }],
    routine: { daily: { current: 8, total: 10 }, weekly: { current: 80, total: 100 } },
    campaign: {
      records: [{ name: "切尔诺伯格", zoneName: "乌萨斯", maxKills: 400 }],
      reward: { current: 1_800, total: 1_800 },
    },
    tower: {
      records: [{ name: "钢铁萝卜矿场", subName: "测试周期", best: 8 }],
      reward: {
        higher: { current: 1, total: 2 },
        lower: { current: 3, total: 4 },
        termTs: 1_800_000_000,
      },
    },
    rogue: [{ name: "傀影与猩红孤钻", relicCount: 120, bankCurrent: 300, bankRecord: 500 }],
    activities: [{
      name: "测试活动",
      startTime: 1_700_000_000,
      endTime: 1_800_000_000,
      rewardEndTime: 1_800_100_000,
      isReplicate: false,
      clearedStages: 8,
      totalStages: 10,
    }],
    bossRush: [{ played: true, stageCode: "TN-1", stageName: "测试关卡", difficulty: "NORMAL" }],
  },
  sourceName: "森空岛同步",
  warnings: [],
};

export function mockInfrastructureOperators(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    name: `${prefix}-${index + 1}`,
    morale: 24 - index,
    workTime: 7_200 + index * 300,
    lastMoraleUpdateTs: 1_700_000_050,
  }));
}

export const productionHeavySklandSnapshot = {
  ...authenticatedSklandSnapshot,
  infrastructure: {
    ...authenticatedSklandSnapshot.infrastructure,
    rooms: [
      {
        ...authenticatedSklandSnapshot.infrastructure.rooms[0],
        operators: mockInfrastructureOperators("control", 5),
      },
      ...Array.from({ length: 2 }, (_, index) => ({
        ...authenticatedSklandSnapshot.infrastructure.rooms[1],
        key: `trade-${index}`,
        index,
        operators: mockInfrastructureOperators(`trade-${index}`, 3),
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        ...authenticatedSklandSnapshot.infrastructure.rooms[2],
        key: `factory-${index}`,
        index,
        operators: mockInfrastructureOperators(`factory-${index}`, 3),
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        key: `power-${index}`,
        group: "power",
        index,
        level: 3,
        operators: mockInfrastructureOperators(`power-${index}`, 1),
      })),
      authenticatedSklandSnapshot.infrastructure.rooms[4],
      authenticatedSklandSnapshot.infrastructure.rooms[5],
      authenticatedSklandSnapshot.infrastructure.rooms[6],
      ...Array.from({ length: 4 }, (_, index) => ({
        ...authenticatedSklandSnapshot.infrastructure.rooms[3],
        key: `dorm-${index}`,
        index,
        operators: mockInfrastructureOperators(`dorm-${index}`, 5),
      })),
    ],
  },
};

export const primarySklandAccount = {
  accountId: "account_primary",
  selectedUid: authenticatedSklandSnapshot.player.uid,
  roles: authenticatedSklandSnapshot.roles,
  credentialExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
};

export type MockSklandSnapshot = Omit<typeof authenticatedSklandSnapshot, "infrastructure" | "player"> & {
  player: Omit<typeof authenticatedSklandSnapshot.player, "avatarUrl"> & {
    avatarUrl: string | null;
  };
  infrastructure: Omit<typeof authenticatedSklandSnapshot.infrastructure, "layoutSuggestion"> & {
    layoutSuggestion: typeof layout243 | null;
  };
};

export async function mockApis(
  page: Page,
  options: {
    debugTools?: boolean;
    sklandConfigured?: boolean;
    sklandSnapshot?: MockSklandSnapshot;
    sklandAccounts?: typeof primarySklandAccount[];
    activeAccountId?: string | null;
    sklandBindingCount?: number;
    sklandRenewalDueCount?: number;
    sklandSessionDelayMs?: number;
    sklandSummaryDelayMs?: number;
    sklandSessionFailure?: boolean;
    plannerReady?: boolean;
    taskQueueEnabled?: boolean;
    telemetryBatches?: Array<Array<Record<string, unknown>>>;
    dismissSolverWarning?: boolean;
    initialOnboarding?: boolean;
  } = {}
) {
  // UI fixtures use the explicit public rollout in playwright.config.ts.
  await installMockSessionRefresh(page);
  if (!options.initialOnboarding) {
    await page.addInitScript(() => localStorage.setItem("arknights-infra-calc-onboarding-opened-v1", "1"));
  }
  await page.route("**/api/account/feature-access", (route) => route.fulfill({ json: { agent: true, billing: true } }));
  if (options.dismissSolverWarning !== false) {
    // Result tests continue after acknowledging the new solver notice.
    // Its own coverage opts out and verifies the full dialog interaction.
    await page.addLocatorHandler(page.getByRole("dialog", { name: /^(排班已生成|Schedule generated)$/ }), async (dialog) => {
      await dialog.locator('[data-slot="dialog-footer"]').getByRole("button", { name: /^(关闭|關閉|Dismiss)$/ }).click();
    });
  }
  // Existing feature tests are independent of database-backed release announcements.
  await page.route("**/api/releases*", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ success: true, data: { environment: "local", releases: [] }, requestId }),
  }));
  await page.route("**/api/readiness", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "X-Request-Id": requestId },
    body: JSON.stringify({
      success: true,
      data: {
        status: "ready",
        plannerReady: options.plannerReady ?? true,
        taskQueue: {
          enabled: Boolean(options.taskQueueEnabled),
          ready: Boolean(options.taskQueueEnabled),
          releaseMatched: Boolean(options.taskQueueEnabled),
        },
        skland: {
          available: Boolean(options.sklandConfigured),
          message: options.sklandConfigured ? null : "当前未开放森空岛登录，可使用 MAA 导入。",
        },
        features: { debugTools: Boolean(options.debugTools), rateLimit: false },
      },
      requestId,
    }),
  }));
  await page.route(/\/api\/skland\/accounts(?:[/?]|$)/, async (route) => {
    const mode = new URL(route.request().url()).searchParams.get("mode");
    const isSummary = mode === "summary";
    const isLogout = route.request().method() === "DELETE";
    if (isSummary && options.sklandSummaryDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.sklandSummaryDelayMs));
    } else if (!isSummary && !isLogout && options.sklandSessionDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.sklandSessionDelayMs));
    }
    if (!isSummary && !isLogout && options.sklandSessionFailure) {
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        headers: { "X-Request-Id": requestId },
        body: JSON.stringify({
          success: false,
          error: { code: "AIC-SYS-5000", message: "森空岛会话恢复失败，请稍后刷新。", retryable: true },
          requestId,
        }),
      });
    }
    const accounts = options.sklandAccounts
      ?? (options.sklandSnapshot ? [{
        ...primarySklandAccount,
        selectedUid: options.sklandSnapshot.player.uid,
        roles: options.sklandSnapshot.roles,
      }] : []);
    const activeAccountId = options.activeAccountId
      ?? (accounts.length ? accounts[0].accountId : null);
    const bindingCount = options.sklandBindingCount ?? accounts.length;
    const renewalDueCount = Math.min(bindingCount, options.sklandRenewalDueCount ?? 0);
    const activeBindingCount = bindingCount - renewalDueCount;
    const bindingSummary = {
      totalCount: bindingCount,
      activeCount: activeBindingCount,
      renewalDueCount,
      nextExpiresAt: activeBindingCount > 0 ? Date.now() + 7 * 24 * 60 * 60 * 1000 : null,
      latestExpiredAt: renewalDueCount > 0 ? Date.now() - 60_000 : null,
    };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({
        success: true,
        data: isLogout
          ? {
              authenticated: false,
              configured: Boolean(options.sklandConfigured),
              authMethods: { qr: true, credential: true },
              accounts: [],
              activeAccountId: null,
              bindingCount: 0,
              bindingSummary: { totalCount: 0, activeCount: 0, renewalDueCount: 0, nextExpiresAt: null, latestExpiredAt: null },
            }
          : {
              authenticated: isSummary ? accounts.length > 0 : Boolean(options.sklandSnapshot),
              configured: Boolean(options.sklandConfigured),
              authMethods: { qr: true, credential: true },
              accounts,
              activeAccountId,
              bindingCount,
              bindingSummary,
              disabledReason: options.sklandConfigured
                ? null
                : "当前未开放森空岛登录，可使用 MAA 导入。",
              ...(!isSummary && options.sklandSnapshot ? { scheduleSnapshot: options.sklandSnapshot } : {}),
              ...(!isSummary && options.sklandSnapshot ? { statusSnapshot: options.sklandSnapshot } : {}),
            },
        requestId,
      }),
    });
  });
  await page.route("**/api/skland/status/refresh", (route) => {
    const accounts = (options.sklandAccounts
      ?? (options.sklandSnapshot ? [primarySklandAccount] : []));
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({
        success: true,
        data: {
          accounts,
          activeAccountId: options.activeAccountId ?? accounts[0]?.accountId ?? null,
          ...(options.sklandSnapshot ? { snapshot: options.sklandSnapshot } : {}),
        },
        requestId,
      }),
    });
  });
  await page.route("**/api/skland/account-data", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "X-Request-Id": requestId },
    body: JSON.stringify({ success: true, data: { deleted: true, runs: 1, feedback: 0 }, requestId }),
  }));
  await page.route("**/api/sample-operbox", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      success: true,
      data: { sourceName: "243 全精二示例", operbox: sampleData },
      requestId,
    }),
  }));
  await page.route("**/api/plan", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      success: true,
      data: options.debugTools
        ? {
            ...planData,
            debug: {
              command: "infra-cli serve",
              stdout: "test output",
              stderr: "",
              debugBundle: { version: "test" },
            },
          }
        : planData,
      requestId,
    }),
  }));
  await page.route("**/api/feedback", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      success: true,
      data: { feedbackId: "feedback-001", savedAt: "2026-07-28T00:00:00.000Z" },
      requestId,
    }),
  }));
  await page.route("**/api/telemetry", async (route) => {
    const body = route.request().postDataJSON() as { events?: Array<Record<string, unknown>> } | null;
    const events = Array.isArray(body?.events) ? body.events : [];
    options.telemetryBatches?.push(events);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({ success: true, data: { accepted: events.length }, requestId }),
    });
  });

  await page.route("**/api/manual/evaluate", async (route) => {
    const req = route.request().postDataJSON() as ManualEvaluateRequest;
    const shifts = req.shifts.map((shift, index) => {
      const rooms: ContractShiftRoom[] = (shift.rooms ?? []).map((room) => {
        const slots = (room.slots ?? []).map((s) => ({ ...s }));
        const hasOps = slots.some((s) => Boolean(s.operator) && !s.is_autofill);
        const opNames = slots.map((s) => s.operator).filter((op): op is string => Boolean(op));
        const hasWitchTequila = opNames.includes("巫恋") && opNames.includes("龙舌兰");
        const manualPct = room.manual_skill_efficiency_pct;
        const skillEff = typeof manualPct === "number" && Number.isFinite(manualPct)
          ? manualPct / 100
          : (hasOps ? 0.9 : 0);
        const facility: ContractFacilityKind = room.facility
          ?? (room.room_id === "control" ? "control_center"
            : room.room_id.startsWith("trade_") ? "trade_post"
              : room.room_id.startsWith("manu_") ? "factory"
                : room.room_id.startsWith("power_") ? "power_plant"
                  : room.room_id.startsWith("dorm_") ? "dormitory"
                    : room.room_id === "meeting" ? "meeting_room"
                      : room.room_id === "hire" ? "office"
                        : room.room_id === "workshop" ? "workshop"
                          : room.room_id === "training_room" ? "training_room"
                            : "recycle");
        const isProd = facility === "trade_post" || facility === "factory" || facility === "power_plant";
        const efficiency: ContractRoomEfficiencyDetail | undefined = isProd
          ? {
              base_efficiency: 1,
              skill_efficiency: skillEff,
              global_efficiency: 0,
              total_efficiency: 1 + skillEff,
              order_multiplier: 1,
              final_efficiency: 1 + skillEff,
              gold_equivalent_efficiency: facility === "trade_post" && hasWitchTequila ? 0.25 : 0,
              ...(typeof manualPct === "number" && Number.isFinite(manualPct)
                ? { used_manual_skill_override: manualPct }
                : {}),
            }
          : undefined;
        return {
          room_id: room.room_id,
          facility,
          level: room.level ?? 3,
          product: room.product ?? null,
          skip: Boolean(room.skip),
          autofill: room.autofill ?? null,
          autofill_slots: room.autofill_slots,
          candidates: room.candidates,
          slots,
          ...(efficiency ? { efficiency } : {}),
        };
      });
      return {
        index,
        name: shift.name ?? `班次 ${index + 1}`,
        duration_hours: shift.duration_hours,
        periods: shift.periods ?? [],
        efficiencies: {
          trade_efficiency: 2,
          manufacture_efficiency: 4,
          power_efficiency: 3,
          weighted_trade: 2,
          weighted_manufacture: 4,
          weighted_power: 3,
        },
        events: {
          drone_target_room_id: shift.drone_target_room_id ?? null,
          fiammetta_target: shift.fiammetta_target ?? null,
          training_assist: shift.training_assist ?? null,
          empty_recycle: Boolean(shift.empty_recycle),
        },
        rooms,
      };
    });
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({
        success: true,
        data: {
          contract_version: 2,
          mode: req.mode,
          elapsed_ms: 5,
          warnings: [],
          effective_dorm_locks: req.dorm_locks ?? [],
          schedule: {
            profile_key: "manual",
            rotation_mode: "manual",
            execution_complete: true,
            daily_is_estimate: false,
            daily: {
              trade: 2,
              manufacture: 4,
              power: 3,
              production: { lmd: 34_254, pure_gold: 53_000, battle_records: 22_400, originium_shards: 48, orundum: 0 },
            },
            drone_accounting: {
              per_shift: [],
              total_battle_records_per_day: 0,
              total_lmd_per_day: 0,
              total_pure_gold_per_day: 0,
            },
            warnings: [],
            shifts,
          },
        },
        requestId,
      }),
    });
  });

  await page.route("**/api/mood/simulate", async (route) => {
    const req = route.request().postDataJSON() as MoodSimulateRequest;
    const cycles = Math.max(1, req.cycles ?? 1);
    const reqShifts = req.shifts?.length ? req.shifts : [{ duration_hours: 24, rooms: [] }];
    const names = Array.from(new Set([
      ...(req.operbox ?? []).filter((entry) => entry.own).map((entry) => entry.name),
      ...reqShifts.flatMap((shift) => (shift.rooms ?? []).flatMap((room) => (
        (room.slots ?? []).map((slot) => slot.operator).filter((op): op is string => Boolean(op))
      ))),
    ]));
    const operators = new Map(names.map((name, op) => [name, op]));
    const rooms = Array.from(new Set([
      ...(req.layout?.rooms ?? []).map(room => room.id),
      ...reqShifts.flatMap(shift => (shift.rooms ?? []).map(room => room.room_id)),
    ]));
    const roomIndex = new Map(rooms.map((room, id) => [room, id]));
    const dormIds = (req.layout?.rooms ?? []).filter(room => room.kind === "dormitory").map(room => roomIndex.get(room.id)!);
    const currentMoods = names.map(() => 24);
    const tracks = names.map((_, op) => ({ op, pieces: [] as MoodTrackPieceV2[] }));
    const roomSegments: MoodSimulateV2Response["room_segments"] = [];
    const idleCandidates: MoodSimulateV2Response["idle_candidates"] = [];
    const cycleEnds: MoodSimulateV2Response["cycle_ends"] = [];
    const rateLedgers: MoodRateLedgerV2[] = [];
    const ledgerIds = new Map<string, number>();
    const ledgerFor = (op: number, assignment: "work" | "dorm" | "idle") => {
      const key = `${op}:${assignment}`;
      const existing = ledgerIds.get(key);
      if (existing !== undefined) return existing;
      const ledger: MoodRateLedgerV2 = assignment === "dorm"
        ? { c: 0, r: 2, n: 2, items: [{ applied: true, delta: 2, label: "宿舍恢复", owner: op, rule_id: "dorm_base", scope: "dorm", side: "recover" }] }
        : assignment === "work"
          ? { c: 1, r: 0, n: -1, items: [{ applied: true, delta: 1, label: "进驻消耗", owner: op, rule_id: "work_base", scope: "room", side: "consume" }] }
          : { c: 0, r: 0, n: 0, items: [{ applied: false, delta: 0, label: "未进驻", owner: op, rule_id: "idle", scope: "idle", side: "consume" }] };
      const id = rateLedgers.push(ledger) - 1;
      ledgerIds.set(key, id);
      return id;
    };
    let cursor = 0;
    for (let cycle = 0; cycle < cycles; cycle++) {
      for (const [shiftIndex, shift] of reqShifts.entries()) {
        const duration = Math.max(0.25, shift.duration_hours || 12);
        const start = cursor;
        const end = Number((start + duration).toFixed(6));
        cursor = end;
        const assignments = new Map<number, number[]>();
        const working = new Set<number>();
        const resting = new Set<number>();
        for (const room of shift.rooms ?? []) {
          const id = roomIndex.get(room.room_id)!;
          const ops = (room.slots ?? []).flatMap(slot => {
            const op = slot.operator ? operators.get(slot.operator) : undefined;
            return op === undefined ? [] : [op];
          });
          if (ops.length) assignments.set(id, ops);
          for (const op of ops) (room.room_id.startsWith("dorm_") ? resting : working).add(op);
        }
        const shiftStartMoods = [...currentMoods];
        for (const { op, pieces } of tracks) {
          const mood = currentMoods[op] ?? 24;
          const assignment = resting.has(op) ? "dorm" : working.has(op) ? "work" : "idle";
          if (assignment === "idle" && mood < 24 && dormIds.length > 0) {
            idleCandidates.push({
              cycle, shift: shiftIndex, op, mood, room: null,
              options: dormIds.map(room => {
                const ops = assignments.get(room) ?? [];
                return { room, free: ops.length < 5, ops: ops.map(id => [id, shiftStartMoods[id] ?? 24]) };
              }),
            });
          }
          const ledgerId = ledgerFor(op, assignment);
          const net = rateLedgers[ledgerId]!.n;
          const nextMood = Math.max(0, Math.min(24, Number((mood + net * duration).toFixed(4))));
          pieces.push([start, end, mood, nextMood, ledgerId]);
          currentMoods[op] = nextMood;
        }
        roomSegments.push({ cycle, shift: shiftIndex, start, end, rooms: [...assignments] });
      }
      cycleEnds.push(currentMoods.flatMap((mood, op) => mood === 24 ? [] : [[op, mood]]));
    }
    const data: MoodSimulateV2Response = {
      schema_version: 2,
      cycle_ends: cycleEnds,
      effective_dorm_locks: req.dorm_locks ?? [],
      elapsed_ms: 1.5,
      events: [],
      idle_candidates: idleCandidates,
      input_version: req.input_version,
      operators: names,
      rooms,
      rate_ledgers: rateLedgers,
      tracks,
      room_segments: roomSegments,
      total_hours: cursor,
      warnings: [],
    };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({ success: true, data, requestId }),
    });
  });

  await page.route("**/api/schedule/import", async (route) => {
    const body = route.request().postDataJSON() as ScheduleImportRequest;
    const stripped = body.raw_text.replace(/^\uFEFF/, "").replace(/^\s*\/\/.*$/gm, "").trim();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(stripped) as Record<string, unknown>;
    } catch {
      return route.fulfill({
        status: 422,
        contentType: "application/json",
        headers: { "X-Request-Id": requestId },
        body: JSON.stringify({
          success: false,
          error: { code: "AIC-PLAN-3004", message: "排班文件不是有效的 JSON。", retryable: false },
          requestId,
        }),
      });
    }

    if ("plan1" in parsed && parsed.plan1 && typeof parsed.plan1 === "object") {
      const layout = body.current_layout ?? layout243;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "X-Request-Id": requestId },
        body: JSON.stringify({
          success: true,
          data: {
            detected_format: "mower",
            layout,
            lossy_notes: [],
            import_context: null,
            schedule: {
              schedule_mode: "sequential",
              start_time: "08:00",
              external_operator_names: [],
              shifts: [{
                duration_hours: 12,
                rooms: [],
              }, {
                duration_hours: 12,
                rooms: [],
              }],
            },
          },
          requestId,
        }),
      });
    }

    const plans = Array.isArray(parsed.plans) ? (parsed.plans as Array<Record<string, unknown>>) : [];
    const hasInvalidPlan = plans.some(
      (plan) => !plan || typeof plan !== "object" || !plan.rooms || typeof plan.rooms !== "object" || Array.isArray(plan.rooms),
    );
    if (plans.length === 0 || hasInvalidPlan) {
      return route.fulfill({
        status: 422,
        contentType: "application/json",
        headers: { "X-Request-Id": requestId },
        body: JSON.stringify({
          success: false,
          error: { code: "AIC-PLAN-3004", message: "排班文件中没有有效的班次。", retryable: false },
          requestId,
        }),
      });
    }

    const toMinutes = (hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      return ((Number.isFinite(h) ? h : 0) * 60) + (Number.isFinite(m) ? m : 0);
    };
    const parsePeriods = (rawPeriods: unknown): [string, string][] => {
      if (!Array.isArray(rawPeriods)) return [];
      return rawPeriods.filter((item): item is [string, string] => (
        Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && typeof item[1] === "string"
      ));
    };

    const nonEmptyPlans = plans
      .map((plan, sourceIndex) => ({ plan, sourceIndex }))
      .filter(({ plan }) => {
        const rooms = (plan.rooms && typeof plan.rooms === "object") ? Object.values(plan.rooms as Record<string, unknown[]>) : [];
        return rooms.some((list) => Array.isArray(list) && list.length > 0) || Boolean(plan.period);
      });
    const activeEntries = nonEmptyPlans.length ? nonEmptyPlans : plans.map((plan, sourceIndex) => ({ plan, sourceIndex }));
    const periodMinutes = new Array<number>(activeEntries.length).fill(0);
    const hasPeriods = activeEntries.every(({ plan }) => parsePeriods(plan.period).length > 0);
    if (hasPeriods && activeEntries.length > 1) {
      const owners = new Array<number>(1440).fill(0);
      for (let minute = 0; minute < 1440; minute += 1) {
        const matched = activeEntries.findIndex(({ plan }) => parsePeriods(plan.period).some(([start, end]) => {
          const s = toMinutes(start);
          const e = toMinutes(end);
          return s <= e ? (minute >= s && minute <= e) : (minute >= s || minute <= e);
        }));
        owners[minute] = matched >= 0 ? matched : 0;
      }
      for (const owner of owners) periodMinutes[owner] = (periodMinutes[owner] ?? 0) + 1;
    }

    let maxTrading = 0;
    let maxManufacture = 0;
    let maxPower = 0;
    let maxDorm = 0;
    let hasControl = false;
    let hasMeeting = false;
    let hasHire = false;
    let hasProcessing = false;
    for (const { plan } of activeEntries) {
      const r = (plan.rooms ?? {}) as Record<string, unknown[]>;
      if (Array.isArray(r.trading)) maxTrading = Math.max(maxTrading, r.trading.length);
      if (Array.isArray(r.manufacture)) maxManufacture = Math.max(maxManufacture, r.manufacture.length);
      if (Array.isArray(r.power)) maxPower = Math.max(maxPower, r.power.length);
      if (Array.isArray(r.dormitory)) maxDorm = Math.max(maxDorm, r.dormitory.length);
      if (Array.isArray(r.control) && r.control.length) hasControl = true;
      if (Array.isArray(r.meeting) && r.meeting.length) hasMeeting = true;
      if (Array.isArray(r.hire) && r.hire.length) hasHire = true;
      if (Array.isArray(r.processing) && r.processing.length) hasProcessing = true;
    }

    const baseLayout = body.current_layout ?? layout243;
    const baseRooms = baseLayout.rooms.filter((room) => (
      room.kind !== "trade_post" && room.kind !== "factory" && room.kind !== "power_plant" && room.kind !== "dormitory"
    ));
    const tradeCount = Math.max(maxTrading, baseLayout.rooms.filter((r) => r.kind === "trade_post").length);
    const factoryCount = Math.max(maxManufacture, baseLayout.rooms.filter((r) => r.kind === "factory").length);
    const powerCount = Math.max(maxPower, baseLayout.rooms.filter((r) => r.kind === "power_plant").length);
    const dormCount = Math.max(maxDorm, baseLayout.rooms.filter((r) => r.kind === "dormitory").length);

    const mapMaaProduct = (facility: ContractFacilityKind, rawProduct: unknown) => {
      if (facility === "trade_post") {
        if (rawProduct === "Originium Shard") return { trade: { order: "originium" as const } };
        if (rawProduct === "LMD") return { trade: { order: "gold" as const } };
      }
      if (facility === "factory") {
        if (rawProduct === "Gold") return { factory: { recipe: "gold" as const } };
        if (rawProduct === "Battle Record") return { factory: { recipe: "battle_record" as const } };
        if (rawProduct === "Originium Shard") return { factory: { recipe: "originium" as const } };
      }
      return undefined;
    };

    const roomProducts = new Map<string, ReturnType<typeof mapMaaProduct>>();
    const collectRoomProducts = (
      list: unknown,
      idPrefix: string | null,
      facility: ContractFacilityKind,
    ) => {
      if (!Array.isArray(list)) return;
      list.forEach((room, roomIdx) => {
        if (!room || typeof room !== "object") return;
        const roomId = idPrefix ? `${idPrefix}_${roomIdx + 1}` : "control";
        if (roomProducts.has(roomId)) return;
        const mapped = mapMaaProduct(facility, (room as { product?: unknown }).product);
        if (mapped) roomProducts.set(roomId, mapped);
      });
    };
    for (const { plan } of activeEntries) {
      const r = (plan.rooms ?? {}) as Record<string, unknown>;
      collectRoomProducts(r.trading, "trade", "trade_post");
      collectRoomProducts(r.manufacture, "manu", "factory");
    }

    const baseRoomProduct = (id: string) => baseLayout.rooms.find((room) => room.id === id)?.product;
    const importedLayout = {
      ...baseLayout,
      template: `${tradeCount}${factoryCount}${powerCount}`,
      rooms: [
        ...(hasControl || baseRooms.some((r) => r.kind === "control_center") ? [] : [{ id: "control", kind: "control_center" as const, level: 5 }]),
        ...Array.from({ length: tradeCount }, (_, idx) => {
          const id = `trade_${idx + 1}`;
          const existing = baseRoomProduct(id);
          const product = roomProducts.get(id) ?? (existing && "trade" in existing ? existing : { trade: { order: "gold" as const } });
          return { id, kind: "trade_post" as const, level: 3, product };
        }),
        ...Array.from({ length: factoryCount }, (_, idx) => {
          const id = `manu_${idx + 1}`;
          const existing = baseRoomProduct(id);
          const product = roomProducts.get(id) ?? (existing && "factory" in existing ? existing : { factory: { recipe: "gold" as const } });
          return { id, kind: "factory" as const, level: 3, product };
        }),
        ...Array.from({ length: powerCount }, (_, idx) => ({ id: `power_${idx + 1}`, kind: "power_plant" as const, level: 3 })),
        ...Array.from({ length: dormCount }, (_, idx) => ({ id: `dorm_${idx + 1}`, kind: "dormitory" as const, level: 5 })),
        ...(hasMeeting || baseRooms.some((r) => r.kind === "meeting_room") ? [] : [{ id: "meeting", kind: "meeting_room" as const, level: 3 }]),
        ...(hasHire || baseRooms.some((r) => r.kind === "office") ? [] : [{ id: "hire", kind: "office" as const, level: 3 }]),
        ...(hasProcessing || baseRooms.some((r) => r.kind === "workshop") ? [] : [{ id: "workshop", kind: "workshop" as const, level: 3 }]),
        ...baseRooms,
      ],
    };

    const externalNames = new Set<string>();
    const ownedNames = new Set((body.operbox ?? []).filter((entry) => entry.own).map((entry) => entry.name));
    const shifts = activeEntries.map(({ plan }, shiftIndex) => {
      const periods = parsePeriods(plan.period);
      const durationHours = hasPeriods && activeEntries.length > 1
        ? Number(((periodMinutes[shiftIndex] ?? 720) / 60).toFixed(6))
        : (activeEntries.length === 1 ? 24 : Number((24 / activeEntries.length).toFixed(6)));
      const roomsMap = (plan.rooms ?? {}) as Record<string, Array<Record<string, unknown>>>;
      const groupMap = new Map<string, string[]>();
      if (Array.isArray(plan.groups)) {
        for (const group of plan.groups as Array<{ name?: string; operators?: string[] }>) {
          if (typeof group?.name === "string" && Array.isArray(group.operators)) {
            groupMap.set(group.name, group.operators.filter((op): op is string => typeof op === "string"));
          }
        }
      }
      const convertRooms = (key: string, idPrefix: string | null, facility: ContractFacilityKind) => {
        const list = Array.isArray(roomsMap[key]) ? roomsMap[key] : [];
        return list.map((room, roomIdx) => {
          const roomId = idPrefix ? `${idPrefix}_${roomIdx + 1}` : (key === "processing" ? "workshop" : key);
          const rawOps = Array.isArray(room.operators) ? room.operators : [];
          const useGroups = Boolean(room.use_operator_groups);
          const resolvedEntries: Array<{ name: string | null; skillIndex: number | null }> = useGroups && typeof rawOps[0] === "string" && groupMap.has(rawOps[0])
            ? groupMap.get(rawOps[0])!.map((name) => ({ name, skillIndex: null }))
            : rawOps.map((op) => {
                if (typeof op === "string") return { name: op, skillIndex: null };
                if (op && typeof op === "object" && typeof (op as { name?: unknown }).name === "string") {
                  const detail = op as { name: string; skill_index?: unknown };
                  return {
                    name: detail.name,
                    skillIndex: typeof detail.skill_index === "number" && Number.isInteger(detail.skill_index) ? detail.skill_index : null,
                  };
                }
                return { name: null, skillIndex: null };
              });
          const resolvedOps = resolvedEntries.map((entry) => entry.name);
          const skillIndexes = resolvedEntries.map((entry) => entry.skillIndex);
          const hasSkillIndexes = skillIndexes.some((idx) => idx !== null);
          const locked = typeof room.locked === "boolean" ? room.locked : undefined;
          for (const op of resolvedOps) {
            if (op && !ownedNames.has(op)) externalNames.add(op);
          }
          const product = mapMaaProduct(facility, room.product);
          return {
            room_id: roomId,
            facility,
            product: product ?? null,
            skip: Boolean(room.skip),
            autofill: typeof room.autofill === "boolean" ? room.autofill : null,
            candidates: Array.isArray(room.candidates) ? room.candidates.filter((c): c is string => typeof c === "string") : undefined,
            use_groups: useGroups ? true : undefined,
            maa_group_name: useGroups && typeof rawOps[0] === "string" ? rawOps[0] : null,
            ...(hasSkillIndexes ? { skill_indexes: skillIndexes } : {}),
            ...(locked !== undefined ? { locked } : {}),
            slots: resolvedEntries.map((entry) => ({
              operator: entry.name ?? null,
              ...(entry.skillIndex !== null ? { skill_index: entry.skillIndex } : {}),
              ...(locked === true ? { is_locked: true } : {}),
            })),
          };
        });
      };

      const rooms = [
        ...convertRooms("control", null, "control_center"),
        ...convertRooms("trading", "trade", "trade_post"),
        ...convertRooms("manufacture", "manu", "factory"),
        ...convertRooms("power", "power", "power_plant"),
        ...convertRooms("dormitory", "dorm", "dormitory"),
        ...convertRooms("meeting", null, "meeting_room"),
        ...convertRooms("hire", null, "office"),
        ...convertRooms("processing", null, "workshop"),
        ...convertRooms("recycle", null, "recycle"),
      ];
      return {
        name: typeof plan.name === "string" ? plan.name : `班次 ${shiftIndex + 1}`,
        duration_hours: durationHours,
        periods,
        drone_target_room_id: null as string | null,
        maa_groups: Array.isArray(plan.groups) ? (plan.groups as Array<{ name: string; operators: Array<string | null> }>) : undefined,
        rooms,
      };
    });

    activeEntries.forEach(({ plan }, planIndex) => {
      const drones = plan.drones as { enable?: boolean; room?: string; index?: number } | undefined;
      if (!drones || drones.enable === false) return;
      const targetShift = shifts[droneTargetShiftIndex(planIndex, shifts.length)];
      if (!targetShift) return;
      targetShift.drone_target_room_id = drones.room === "trading"
        ? `trade_${drones.index ?? 1}`
        : drones.room === "manufacture"
          ? `manu_${drones.index ?? 1}`
          : null;
    });

    const shiftBaselines = shifts.map((shift) => ({
      name: shift.name ?? null,
      duration_hours: shift.duration_hours,
      periods: shift.periods ?? [],
      drone_target_room_id: shift.drone_target_room_id ?? null,
      maa_groups: shift.maa_groups ?? [],
    }));
    const shiftRoomBaselines = shifts.map((shift) => shift.rooms.map((room) => ({
      room_id: room.room_id,
      product: room.product ?? null,
      skip: room.skip ?? false,
      autofill: room.autofill ?? null,
      candidates: room.candidates,
      use_groups: room.use_groups ?? null,
      maa_group_name: room.maa_group_name ?? null,
      ...("skill_indexes" in room && Array.isArray(room.skill_indexes) ? { skill_indexes: room.skill_indexes } : {}),
      ...("locked" in room && typeof room.locked === "boolean" ? { locked: room.locked } : {}),
      operators: (room.slots ?? []).map((slot) => slot.operator ?? null),
    })));

    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({
        success: true,
        data: {
          detected_format: "maa",
          layout: importedLayout,
          lossy_notes: [],
          import_context: {
            title: typeof parsed.title === "string" ? parsed.title : null,
            description: typeof parsed.description === "string" ? parsed.description : null,
            plan_times: typeof parsed.planTimes === "string" ? parsed.planTimes : null,
            plans,
            source_indexes: activeEntries.map(({ sourceIndex }) => sourceIndex),
            shift_baselines: shiftBaselines,
            shift_room_baselines: shiftRoomBaselines,
          },
          schedule: {
            schedule_mode: hasPeriods ? "period" : "sequential",
            start_time: parsePeriods(activeEntries[0]?.plan.period)[0]?.[0] ?? "08:00",
            external_operator_names: [...externalNames],
            shifts,
          },
        },
        requestId,
      }),
    });
  });

  await page.route("**/api/schedule/export", async (route) => {
    const req = route.request().postDataJSON() as ScheduleExportRequest;
    if (req.target_format === "mower") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "X-Request-Id": requestId },
        body: JSON.stringify({
          success: true,
          data: {
            target_format: "mower",
            lossy_notes: [],
            mower_document: {
              plan1: {
                dormitory_1: {
                  name: "宿舍",
                  plans: [{ agent: "Free" }, { agent: "Free" }],
                },
              },
            },
          },
          requestId,
        }),
      });
    }

    const sortFlag = Boolean(!req.options?.strict_operator_order && req.options?.allow_replacement_sort);
    const toMaaProduct = (product: ScheduleExportRequest["shifts"][number]["rooms"][number]["product"]) => {
      if (!product) return undefined;
      if ("trade" in product) return product.trade.order === "originium" ? "Originium Shard" : "LMD";
      if ("factory" in product) {
        if (product.factory.recipe === "gold") return "Gold";
        if (product.factory.recipe === "battle_record") return "Battle Record";
        if (product.factory.recipe === "originium") return "Originium Shard";
      }
      return undefined;
    };

    const formatClock = (minutesFromMidnight: number) => {
      const m = ((Math.round(minutesFromMidnight) % 1440) + 1440) % 1440;
      return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    };
    const [startH, startM] = (req.start_time ?? "08:00").split(":").map(Number);
    let cursorMin = ((Number.isFinite(startH) ? startH : 8) * 60) + (Number.isFinite(startM) ? startM : 0);

    let plans: Array<Record<string, unknown>>;
    if (req.import_context?.plans?.length) {
      plans = structuredClone(req.import_context.plans) as unknown as Array<Record<string, unknown>>;
      req.shifts.forEach((shift, shiftIdx) => {
        const sourceIdx = req.import_context?.source_indexes?.[shiftIdx] ?? shiftIdx;
        const basePlan = plans[sourceIdx];
        if (!basePlan) return;
        const baseRooms = (basePlan.rooms ?? {}) as Record<string, Array<Record<string, unknown>>>;
        const baselineRooms = req.import_context?.shift_room_baselines?.[shiftIdx] ?? [];
        const compactOperators = (list: ReadonlyArray<string | null | undefined>) =>
          list.filter((op): op is string => typeof op === "string" && op.length > 0);
        for (const room of shift.rooms ?? []) {
          const baseline = baselineRooms.find((b) => b.room_id === room.room_id);
          const operators = compactOperators((room.slots ?? []).map((s) => s.operator));
          const skillIndexes = (room.slots ?? []).map((s) => (typeof s.skill_index === "number" ? s.skill_index : null));
          const anyLocked = (room.slots ?? []).some((s) => Boolean(s.is_locked));
          const sameOps = baseline && JSON.stringify(compactOperators(baseline.operators ?? [])) === JSON.stringify(operators);
          const sameSkip = baseline && Boolean(baseline.skip) === Boolean(room.skip);
          const sameAutofill = baseline && (baseline.autofill ?? null) === (room.autofill ?? null);
          const sameSkillIndexes = baseline && JSON.stringify(baseline.skill_indexes ?? []) === JSON.stringify(skillIndexes.some((v) => v !== null) ? skillIndexes : []);
          const sameLocked = baseline && Boolean(baseline.locked) === anyLocked;
          if (sameOps && sameSkip && sameAutofill && sameSkillIndexes && sameLocked) continue;
          const groupInfo: Array<[string, number]> = room.room_id === "control" ? [["control", 0]]
            : room.room_id.startsWith("trade_") ? [["trading", Number(room.room_id.slice(6)) - 1]]
              : room.room_id.startsWith("manu_") ? [["manufacture", Number(room.room_id.slice(5)) - 1]]
                : room.room_id.startsWith("power_") ? [["power", Number(room.room_id.slice(6)) - 1]]
                  : room.room_id.startsWith("dorm_") ? [["dormitory", Number(room.room_id.slice(5)) - 1]]
                    : room.room_id === "meeting" ? [["meeting", 0]]
                      : room.room_id === "hire" ? [["hire", 0]]
                        : room.room_id === "workshop" ? [["processing", 0]]
                          : room.room_id === "recycle" ? [["recycle", 0]] : [];
          for (const [group, idx] of groupInfo) {
            baseRooms[group] ??= [];
            const prevRoom = baseRooms[group]![idx] ?? {};
            const maaOps = (room.slots ?? [])
              .filter((s) => typeof s.operator === "string" && s.operator.length > 0)
              .map((s) => (typeof s.skill_index === "number" ? { name: s.operator!, skill_index: s.skill_index } : s.operator!));
            baseRooms[group]![idx] = {
              ...prevRoom,
              operators: maaOps,
              ...(typeof room.autofill === "boolean" ? { autofill: room.autofill } : {}),
              ...(room.skip !== undefined ? { skip: room.skip } : {}),
              ...(anyLocked ? { locked: true } : {}),
            };
          }
        }
      });
    } else {
      const dormCount = Math.max(4, req.layout.rooms.filter((r) => r.kind === "dormitory").length);
      plans = req.shifts.map((shift, shiftIdx) => {
        const startMin = cursorMin % 1440;
        const durationMin = Math.round(shift.duration_hours * 60);
        const endMin = (startMin + durationMin - 1 + 1440) % 1440;
        cursorMin += durationMin;
        const periods = shift.periods?.length
          ? shift.periods
          : (startMin + durationMin <= 1440
            ? [[formatClock(startMin), formatClock(endMin)]]
            : [[formatClock(startMin), "23:59"], ["00:00", formatClock(endMin)]]);
        const byPrefix = (prefix: string) => (shift.rooms ?? [])
          .filter((r) => r.room_id === prefix || r.room_id.startsWith(`${prefix}_`))
          .sort((a, b) => a.room_id.localeCompare(b.room_id));
        const toMaaRoom = (room: NonNullable<typeof shift.rooms>[number], isDorm = false) => {
          const ops = (room.slots ?? []).map((s) => s.operator).filter((op): op is string => Boolean(op));
          const prod = toMaaProduct(room.product);
          return {
            ...(prod ? { product: prod } : {}),
            operators: ops,
            sort: sortFlag,
            autofill: isDorm
              ? (req.source_kind === "calculator" ? true : (room.autofill ?? true))
              : Boolean(room.autofill),
            ...(isDorm ? { skip: false } : (room.skip ? { skip: true } : {})),
          };
        };
        const dormMap = new Map((shift.rooms ?? []).filter((r) => r.room_id.startsWith("dorm_")).map((r) => [r.room_id, r]));
        const dormitories = Array.from({ length: dormCount }, (_, idx) => {
          const room = dormMap.get(`dorm_${idx + 1}`);
          const ops = (room?.slots ?? []).map((s) => s.operator).filter((op): op is string => Boolean(op));
          return {
            operators: ops,
            sort: sortFlag,
            autofill: req.source_kind === "calculator" ? true : (room?.autofill ?? true),
            skip: false,
          };
        });
        const droneSourceShift = req.shifts[droneTargetShiftIndex(shiftIdx, req.shifts.length)];
        let drones: Record<string, unknown> | undefined;
        if (droneSourceShift?.drone_target_room_id?.startsWith("trade_")) {
          drones = { enable: true, room: "trading", index: Number(droneSourceShift.drone_target_room_id.slice(6)) || 1, rule: "all", order: "pre" };
        } else if (droneSourceShift?.drone_target_room_id?.startsWith("manu_")) {
          drones = { enable: true, room: "manufacture", index: Number(droneSourceShift.drone_target_room_id.slice(5)) || 1, rule: "all", order: "pre" };
        }
        const roomsOut: Record<string, unknown[]> = {
          dormitory: dormitories,
        };
        if (byPrefix("control").length) roomsOut.control = byPrefix("control").map((r) => toMaaRoom(r));
        if (byPrefix("trade").length) roomsOut.trading = byPrefix("trade").map((r) => toMaaRoom(r));
        if (byPrefix("manu").length) roomsOut.manufacture = byPrefix("manu").map((r) => toMaaRoom(r));
        if (byPrefix("power").length) roomsOut.power = byPrefix("power").map((r) => toMaaRoom(r));
        if (byPrefix("meeting").length) roomsOut.meeting = byPrefix("meeting").map((r) => toMaaRoom(r));
        if (byPrefix("hire").length) roomsOut.hire = byPrefix("hire").map((r) => toMaaRoom(r));
        if (byPrefix("workshop").length) roomsOut.processing = byPrefix("workshop").map((r) => toMaaRoom(r));
        return {
          name: shift.name ?? `班次 ${shiftIdx + 1}`,
          period: periods,
          ...(drones ? { drones } : {}),
          ...(req.fiammetta_enabled ? { Fiammetta: { enable: true, target: shift.fiammetta_target ?? "", order: "pre" } } : {}),
          rooms: roomsOut,
        };
      });
    }

    const doc = {
      title: req.import_context?.title ?? req.options?.title ?? (req.source_kind === "manual" ? `手动排班 · ${req.layout.template}` : `明日方舟基建排班助手 · ${req.layout.template}`),
      ...(req.import_context?.description ? { description: req.import_context.description } : {}),
      ...(req.import_context
        ? (req.import_context.plan_times ? { planTimes: req.import_context.plan_times } : {})
        : { planTimes: `${plans.length}班` }),
      plans,
    };
    const cycles = Math.max(1, req.cycles ?? 1);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "X-Request-Id": requestId },
      body: JSON.stringify({
        success: true,
        data: {
          target_format: "maa",
          lossy_notes: [],
          maa_document: doc,
          ...(cycles > 1 ? { maa_documents_by_cycle: Array.from({ length: cycles }, () => structuredClone(doc)) } : {}),
        },
        requestId,
      }),
    });
  });
}

export async function openSklandOverview(page: Page) {
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 45_000 });
  // These signed-in fixtures expose Agent history. Wait for its async insertion
  // above the personal navigation so WebKit does not click a moving target.
  await expect(page.locator("[data-agent-history-toggle]")).toHaveCount(1);
  await page.getByRole("button", { name: "森空岛同步", exact: true }).click();
  await expect(page.locator("[data-skland-page]")).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);
}

export async function mockSignedInWebsiteSession(page: Page) {
  await installMockSessionRefresh(page);
  await page.route("**/api/auth/get-session", route => route.fulfill({ json: {
    user: { id: "test-user", name: "Test user", email: "test@example.test", emailVerified: true },
    session: { id: "test-session", userId: "test-user", expiresAt: "2099-01-01T00:00:00Z" },
  } }));
}

export async function mockAnonymousWebsiteSession(page: Page) {
  await page.unroute("**/api/auth/get-session");
  await page.route("**/api/auth/get-session", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: "null",
  }));
}

export async function sidebarNavigation(page: Page, name: string) {
  if (name === "账号管理" && await page.locator("[data-sidebar-sign-in]").count()) return page.locator("[data-sidebar-sign-in]");
  if (["账号管理", "赞助网站", "更新日志"].includes(name)) {
    const trigger = page.locator("[data-sidebar-account-trigger]");
    if (await trigger.getAttribute("aria-expanded") !== "true") {
      await trigger.click();
    }
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("[data-sidebar-account-menu]")).toBeVisible();
    if (name === "账号管理") {
      const signIn = page.locator("[data-sidebar-sign-in]");
      if (await signIn.isVisible()) return signIn;
      await page.keyboard.press("Escape");
      return page.locator("[data-sidebar-settings-trigger]");
    }
    return page.getByRole("menuitem", { name, exact: true });
  }
  return page.getByRole("button", { name, exact: true });
}

export async function navigateToPrimaryPage(
  page: Page,
  destination: { name: string; href: string; root: string },
  mobile: boolean,
) {
  if (mobile) {
    await page.locator("[data-app-topbar]").getByRole("button", { name: /^(切换侧边栏|切換側邊欄|Toggle Sidebar)$/i }).click();
    await expect(page.getByRole("dialog", { name: /^(侧边栏|側邊欄|Sidebar)$/ })).toBeVisible();
  }
  await expect(page.locator("[data-agent-history-toggle]")).toHaveCount(1);
  await (await sidebarNavigation(page, destination.name)).click();
  await expect(page).toHaveURL(new RegExp(`${destination.href.replace("/", "\\/")}$`));
  await expect(page.locator(destination.root)).toBeVisible({ timeout: 45_000 });
  await expect(page.locator('[data-navigation-pending]')).toHaveCount(0);
  if (mobile) {
    await expect(page.getByRole("dialog", { name: /^(侧边栏|側邊欄|Sidebar)$/ })).toHaveCount(0);
    await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);
  }
}

export async function seedPreferences(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("arknights-infra-calc-beta-onboarding-v1", "1");
  });
}

export async function seedV4Session(
  page: Page,
  seededResult: unknown = planData,
  options: {
    activeShift?: number;
    rotationProfile?: string;
    layoutDirty?: boolean;
    operbox?: Array<Record<string, unknown>>;
    boxSource?: "sample" | "maa" | "skland";
    onboardingValue?: string | null;
  } = {}
) {
  await page.addInitScript(({ layout, result, savedAt, expiresAt, activeShift, rotationProfile, layoutDirty, operbox, boxSource, onboardingValue }) => {
    if (onboardingValue !== null) window.localStorage.setItem("arknights-infra-calc-beta-onboarding-v1", onboardingValue);
    if (!window.localStorage.getItem("arknights-infra-calc-session-v4")) window.localStorage.setItem("arknights-infra-calc-session-v4", JSON.stringify({
      version: 4,
      savedAt,
      expiresAt,
      presetLabel: "243",
      layout,
      operbox: operbox ?? [{
        id: "char_002_amiya",
        name: "阿米娅",
        elite: 2,
        level: 80,
        own: true,
        potential: 6,
        rarity: 5,
      }],
      sourceName: "243 全精二示例",
      boxSource,
      layoutDirty,
      rotationProfile,
      result,
      activeShift,
    }));
  }, {
    layout: layout243,
    result: seededResult,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
    activeShift: options.activeShift ?? 0,
    rotationProfile: options.rotationProfile ?? "abc_12_6_6",
    layoutDirty: options.layoutDirty ?? false,
    operbox: options.operbox,
    boxSource: options.boxSource ?? "sample",
    onboardingValue: options.onboardingValue === undefined ? "1" : options.onboardingValue,
  });
}
