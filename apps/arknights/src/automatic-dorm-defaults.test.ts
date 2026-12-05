import assert from "node:assert/strict";
import test from "node:test";
import { withDefaultDormAutofill } from "./automatic-dorm-defaults.ts";
import type { PublicPlanData } from "@riic/arknights-domain/types";

test("new results enable every dorm in every shift without mutating solver data", () => {
  const source = {
    contractVersion: 2,
    schedule: {
      shifts: [0, 1].map((index) => ({
        index,
        duration_hours: 12,
        efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
        events: {},
        rooms: [
          ...Array.from({ length: 4 }, (_, dormIndex) => ({
            room_id: `dorm_${dormIndex + 1}`,
            facility: "dormitory" as const,
            level: 5,
            slots: [],
            autofill: false,
            candidates: ["杜林"],
          })),
          {
            room_id: "trade_1",
            facility: "trade_post" as const,
            level: 3,
            slots: [],
            autofill: false,
          },
        ],
      })),
    },
  } as unknown as PublicPlanData;
  const next = withDefaultDormAutofill(source);
  for (const shift of next.schedule.shifts) {
    const dorms = shift.rooms.filter((room) => room.facility === "dormitory");
    assert.deepEqual(dorms.map((room) => room.autofill), [true, true, true, true]);
    assert.ok(dorms.every((room) => room.candidates === undefined));
    assert.equal(shift.rooms.find((room) => room.facility === "trade_post")?.autofill, false);
  }
  assert.equal(source.schedule.shifts[0]?.rooms.find((room) => room.facility === "dormitory")?.autofill, false);
  assert.deepEqual(source.schedule.shifts[0]?.rooms.find((room) => room.facility === "dormitory")?.candidates, ["杜林"]);
});
