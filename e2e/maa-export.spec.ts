import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  contractRoom,
  contractSlot,
  mockAnonymousWebsiteSession,
  mockApis,
  planData,
  requestId,
  seedV4Session,
  updateScheduleRooms,
} from "./production-readiness.fixture";
import type { MaaJson } from "@riic/arknights-domain/types";

for (const source of ["generated", "restored"] as const) {
  test(`${source} calculator exports normalize every dorm to autofill`, async ({ page }) => {
    const result = updateScheduleRooms(planData, (rooms) => [
      ...rooms.filter((room) => room.facility !== "dormitory"),
      contractRoom("dorm_1", "dormitory", [contractSlot("杜林")], { autofill: false }),
      contractRoom("dorm_2", "dormitory", []),
      contractRoom("dorm_3", "dormitory", [], { skip: true, autofill: false }),
      contractRoom("dorm_4", "dormitory", ["阿米娅", "杜林", "芬", "克洛丝", "米格鲁"].map((name) => contractSlot(name)), { autofill: false }),
    ]);
    await mockAnonymousWebsiteSession(page);
    await mockApis(page);
    await seedV4Session(page, source === "restored" ? result : null);
    await page.route("**/api/plan", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, data: result, requestId }),
    }));
    await page.goto("/");
    if (source === "generated") {
      await page.getByRole("button", { name: "生成排班", exact: true }).click();
    }
    const dorms = page.locator('[data-compact-schedule-view] [data-room-group="dormitory"]');
    await expect(dorms.nth(0).locator('[data-operator-identity="autofill"]')).toHaveCount(4);
    await expect(dorms.nth(1).locator('[data-operator-identity="autofill"]')).toHaveCount(5);
    await expect(dorms.nth(2).locator('[data-operator-identity="autofill"]')).toHaveCount(5);

    const pending = page.waitForEvent("download");
    await page.locator('[data-calculator-export-actions="desktop"]')
      .getByRole("button", { name: "导出到 MAA", exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe("arknights-infra-schedule-maa.json");
    const exported = JSON.parse(await readFile((await download.path())!, "utf8")) as MaaJson;
    expect(exported.plans).toHaveLength(result.schedule.shifts.length);
    exported.plans.forEach((plan, index) => {
      const sourceDorms = result.schedule.shifts[index]!.rooms.filter((room) => room.facility === "dormitory");
      expect(plan.rooms.dormitory?.map((room) => room.autofill)).toEqual([true, true, true, true]);
      expect(plan.rooms.dormitory?.map((room) => room.skip)).toEqual([false, false, false, false]);
      expect(plan.rooms.dormitory?.map((room) => room.operators))
        .toEqual(sourceDorms.map((room) => room.slots.map((slot) => slot.operator).filter((op): op is string => Boolean(op))));
    });
  });
}
