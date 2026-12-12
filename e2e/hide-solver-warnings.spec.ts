import { expect, test } from "@playwright/test";
import layout243 from "@riic/arknights-domain/layouts/243.json" with { type: "json" };
import { SESSION_KEY_V5 } from "@riic/arknights-domain/persistence";
import type { PublicPlanData } from "@riic/arknights-domain/types";
import { mockApis, requestId, twoShiftPlanData } from "./production-readiness.fixture";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth/get-session", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      session: { id: "test-session", token: "test-token", userId: "test-user", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      user: { id: "test-user", name: "测试用户", email: "test@example.com", emailVerified: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    }),
  }));
});

test("hides solver protocol warnings in PlanResultSummary across fresh plans and reloads", async ({ page }) => {
  await mockApis(page);
  const now = Date.now();
  await page.addInitScript(({ layout, savedAt, expiresAt, sessionKey }) => {
    window.localStorage.setItem("arknights-infra-calc-beta-onboarding-v1", "1");
    if (!window.localStorage.getItem("arknights-infra-calc-session-v4") && !window.localStorage.getItem(sessionKey)) {
      window.localStorage.setItem("arknights-infra-calc-session-v4", JSON.stringify({
        version: 4,
        savedAt,
        expiresAt,
        presetLabel: "243",
        layout,
        operbox: [{
          id: "char_002_amiya",
          name: "阿米娅",
          elite: 2,
          level: 80,
          own: true,
          potential: 6,
          rarity: 5,
        }],
        sourceName: "243 全精二示例",
        boxSource: "sample",
        layoutDirty: false,
        rotationProfile: "main_backup_12_12",
        result: null,
        activeShift: 0,
      }));
    }
  }, {
    layout: layout243,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
    sessionKey: SESSION_KEY_V5,
  });

  const warnings = [
    {
      code: "DORM_AUTOFILL",
      message: "shift 1 宿舍普通休息候选 30 人超过可用空床 18，普通休息启用 MAA autofill: 合成测试干员",
    },
    {
      code: "ROTATION_FINAL_INVARIANT",
      message: "rotation_final_invariant: rotation_cycle_mood failed: 合成测试干员",
    },
  ];
  const planWithWarnings: PublicPlanData = {
    ...twoShiftPlanData,
    schedule: {
      ...twoShiftPlanData.schedule,
      warnings,
    },
  };
  await page.route(/\/api\/plan(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ success: true, data: planWithWarnings, requestId }),
  }));

  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.getByRole("button", { name: "生成排班", exact: true }).click();
  await expect(page.locator("[data-plan-summary]")).toBeVisible();
  await expect(page.locator("[data-rotation-warnings]")).toHaveCount(0);
  for (const warning of warnings) {
    await expect(page.getByText(warning.message, { exact: true })).toHaveCount(0);
  }

  await page.reload();
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await expect(page.locator("[data-plan-summary]")).toBeVisible();
  await expect(page.locator("[data-rotation-warnings]")).toHaveCount(0);
  for (const warning of warnings) {
    await expect(page.getByText(warning.message, { exact: true })).toHaveCount(0);
  }
  const persistedWarnings = await page.evaluate((sessionKey) => {
    const raw = window.localStorage.getItem(sessionKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { result?: { schedule?: { warnings?: Array<{ code: string; message: string }> } } };
    return parsed.result?.schedule?.warnings ?? null;
  }, SESSION_KEY_V5);
  expect(persistedWarnings).toEqual(warnings);
});
