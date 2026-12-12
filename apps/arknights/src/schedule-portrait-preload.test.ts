import assert from "node:assert/strict";
import test from "node:test";

import {
  nextShiftPortraitUrls,
  preloadWithConcurrency,
  scheduleIdleTask,
  shouldPreloadPortraits,
} from "./schedule-portrait-preload.ts";
import type { ContractScheduleModel, ContractScheduleShift } from "@riic/contracts/solver-http";

function makeShift(
  index: number,
  rooms: ContractScheduleShift["rooms"],
  fiammettaTarget?: string,
): ContractScheduleShift {
  return {
    index,
    duration_hours: 8,
    efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
    events: fiammettaTarget ? { fiammetta_target: fiammettaTarget } : {},
    rooms,
  };
}

test("empty facilities without an operators array do not break portrait preloading", () => {
  const schedule = {
    shifts: [
      makeShift(0, [{ room_id: "training_room", facility: "training_room", level: 3, slots: [] }]),
      makeShift(1, [
        { room_id: "training_room", facility: "training_room", level: 3, slots: [] },
        { room_id: "manu_1", facility: "factory", level: 3, slots: [{ operator: "空" }] },
      ]),
    ],
  } as unknown as Pick<ContractScheduleModel, "shifts">;
  assert.deepEqual(nextShiftPortraitUrls(schedule, 0, name => name === "空" ? "/sora.webp" : undefined), ["/sora.webp"]);
});

test("collects only next-shift portrait URLs that are absent from the active shift", () => {
  const portraitByName: Record<string, string> = {
    shared: "/shared.webp",
    "active-alias": "/alias.webp",
    "next-alias": "/alias.webp",
    "active-target": "/active-target.webp",
    "next-only": "/next-only.webp",
    "next-target": "/next-target.webp",
    "later-only": "/later-only.webp",
  };
  let receivedUnexpectedArguments = false;
  const urls = nextShiftPortraitUrls({
    shifts: [
      makeShift(
        0,
        [{ room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "shared" }, { operator: "active-alias" }, { operator: null }] }],
        "active-target",
      ),
      makeShift(
        1,
        [{ room_id: "manu_1", facility: "factory", level: 3, slots: [{ operator: "shared" }, { operator: "next-alias" }, { operator: "next-only" }, { operator: "next-only" }] }],
        "next-target",
      ),
      makeShift(
        2,
        [{ room_id: "power_1", facility: "power_plant", level: 3, slots: [{ operator: "later-only" }] }],
      ),
    ],
  }, 0, (name, ...rest: unknown[]) => {
    receivedUnexpectedArguments ||= rest.length > 0;
    return portraitByName[name];
  });
  assert.deepEqual(urls, ["/next-only.webp", "/next-target.webp"]);
  assert.equal(receivedUnexpectedArguments, false);
});

test("preloads with bounded concurrency and ignores individual failures", async () => {
  let active = 0;
  let peak = 0;
  const loaded: number[] = [];
  await preloadWithConcurrency([1, 2, 3, 4, 5], async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
    if (item === 3) throw new Error("failed");
    loaded.push(item);
  }, 2);
  assert.equal(peak, 2);
  assert.deepEqual(loaded.sort(), [1, 2, 4, 5]);
});

test("stops starting new portrait loads after cancellation", async () => {
  const controller = new AbortController();
  const started: number[] = [];
  await preloadWithConcurrency([1, 2, 3], async (item) => {
    started.push(item);
    controller.abort();
  }, 2, controller.signal);
  assert.deepEqual(started, [1]);
});

test("skips speculative portraits for data-saving and slow connections", () => {
  assert.equal(shouldPreloadPortraits(), true);
  assert.equal(shouldPreloadPortraits({ effectiveType: "4g" }), true);
  assert.equal(shouldPreloadPortraits({ saveData: true, effectiveType: "4g" }), false);
  assert.equal(shouldPreloadPortraits({ effectiveType: "3g" }), false);
  assert.equal(shouldPreloadPortraits({ effectiveType: "2g" }), false);
});

test("cancels queued idle work before it can start", () => {
  let queued: (() => void) | undefined;
  let cancelledHandle: number | undefined;
  let runs = 0;
  const cancel = scheduleIdleTask(() => { runs += 1; }, {
    requestIdleCallback: (callback) => {
      queued = callback;
      return 17;
    },
    cancelIdleCallback: (handle) => { cancelledHandle = handle; },
    setTimeout,
    clearTimeout,
  });

  cancel();
  queued?.();
  assert.equal(cancelledHandle, 17);
  assert.equal(runs, 0);
});
