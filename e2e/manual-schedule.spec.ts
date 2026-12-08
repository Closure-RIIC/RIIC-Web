import { readFile } from "node:fs/promises";
import { switchWorkbenchLanguage } from "./workbench-language";
import { expect, test, type Page } from "@playwright/test";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { SESSION_KEY_V5 } from "@riic/arknights-domain/persistence";
import { createManualScheduleDraft, type ManualScheduleDraft } from "../apps/arknights/src/manual-schedule";
import { createPosterDocument } from "../apps/arknights/src/schedule-poster-document";
import layout243 from "@riic/arknights-domain/layouts/243.json" with { type: "json" };
import {
  contractRoom,
  contractSlot,
  mockAnonymousWebsiteSession,
  mockSignedInWebsiteSession,
  mockApis,
  now,
  planData,
  requestId,
  updateScheduleRooms,
} from "./production-readiness.fixture";

const operators = [
  { id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
  { id: "char_300_phenxi", name: "菲亚梅塔", elite: 2, level: 60, own: true, potential: 1, rarity: 6 },
  { id: "char_348_ceylon", name: "锡兰", elite: 2, level: 60, own: true, potential: 1, rarity: 5 },
];

test.beforeEach(async ({ page }) => {
  await mockApis(page);
  await page.addInitScript(({ layout, operbox, savedAt, expiresAt }) => {
    window.localStorage.setItem("arknights-infra-calc-beta-onboarding-v1", "1");
    if (window.localStorage.getItem("arknights-infra-calc-session-v5")) return;
    window.localStorage.setItem("arknights-infra-calc-session-v5", JSON.stringify({
      version: 5,
      savedAt,
      expiresAt,
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "手动排班测试样例",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: null,
      activeShift: 0,
    }));
  }, {
    layout: layout243,
    operbox: operators,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
  });
});

test("calculator shows the two-slot recycling station with training visuals", async ({ page }) => {
  await page.addInitScript((result) => {
    const key = "arknights-infra-calc-session-v5";
    const session = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...session, result }));
  }, planData);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const board = page.locator('[data-compact-schedule-view]');
  const recycling = board.locator('[data-room-group="recycle"]');
  const training = board.locator('[data-room-group="training"]');
  await expect(recycling).toBeVisible();
  await expect(recycling.locator('.infra-operator-slot')).toHaveCount(2);
  await expect(recycling.locator('[data-operator-identity="empty"]')).toHaveCount(2);
  const visual = (element: Element) => ({
    accent: getComputedStyle(element).getPropertyValue('--room-accent'),
    background: getComputedStyle(element.querySelector('.infra-room-emblem')!).backgroundImage,
  });
  expect(await recycling.evaluate(visual)).toEqual(await training.evaluate(visual));
  const [recyclingBox, trainingBox] = await Promise.all([recycling.boundingBox(), training.boundingBox()]);
  expect(recyclingBox!.width).toBeCloseTo(trainingBox!.width, 0);
  expect(recyclingBox!.x).toBeCloseTo(trainingBox!.x, 0);
  expect(recyclingBox!.y).toBeGreaterThan(trainingBox!.y + trainingBox!.height);
});

test("manual recycling assignments preserve the second slot across reload and mobile layout", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
  const compact = page.locator('[data-manual-editor-board] [data-compact-schedule-view] [data-room-group="recycle"]');
  await expect(compact).toBeVisible();
  await compact.getByRole('button', { name: '空置', exact: true }).nth(1).click();
  const picker = page.getByRole('dialog');
  await picker.getByLabel('搜索可选干员或基建技能').fill('阿米娅');
  await picker.getByRole('button', { name: /阿米娅/ }).click();
  await expect(compact.locator('[data-operator-identity="阿米娅"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('arknights-infra-manual-schedule-v1')!).shifts[0].rooms.recycle.operators)).toEqual([null, '阿米娅']);
  await page.evaluate(() => {
    const key = 'arknights-infra-manual-schedule-v1';
    const draft = JSON.parse(localStorage.getItem(key)!);
    const rooms = draft.shifts[0].rooms;
    rooms.recycling_station = rooms.recycle;
    delete rooms.recycle;
    localStorage.setItem(key, JSON.stringify(draft));
  });
  await page.reload();
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
  await expect(compact.locator('[data-operator-identity="阿米娅"]')).toBeVisible();
  await expect.poll(() => compact.locator('[data-operator-identity]').evaluateAll(
    nodes => nodes.map(node => node.getAttribute('data-operator-identity')),
  )).toEqual(['empty', '阿米娅']);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = page.locator('[data-manual-editor-board] [data-schedule-view="list"] [data-room-group="recycle"]');
  await expect(mobile).toBeVisible();
  await expect(mobile.locator('.infra-operator-slot')).toHaveCount(2);
  await expect(mobile.locator('[data-operator-identity="阿米娅"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mobile.getByRole('button', { name: '一键清空回收站' }).click();
  await expect(mobile.getByRole('button', { name: '空置', exact: true })).toHaveCount(2);
});

test("manual schedule poster loads, calculates and restores its metadata", async ({ page }) => {
  test.setTimeout(90_000);
  await mockSignedInWebsiteSession(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("requestfailed", request => {
    if (/\/(src|node_modules)\//.test(new URL(request.url()).pathname)) {
      errors.push(`${request.url()}: ${request.failure()?.errorText}`);
    }
  });
  page.on("response", response => {
    if (response.status() >= 400 && /\/(src|node_modules)\//.test(new URL(response.url()).pathname)) {
      errors.push(`${response.url()}: HTTP ${response.status()}`);
    }
  });
  await page.addInitScript(() => {
    if (localStorage.getItem("arknights-infra-manual-schedule-v1")) return;
    localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify({
      version: 4,
      scheduleMode: "period",
      externalOperatorNames: [],
      startTime: "08:00",
      activeShift: 0,
      fiammettaEnabled: false,
      shifts: [{ durationHours: 24, rooms: { trade_1: { operators: ["阿米娅", null, null] } } }],
    }));
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await page.getByRole("tab", { name: "作业图", exact: true }).click();
  const workbench = page.locator("[data-poster-workbench]");
  const poster = workbench.locator("[data-schedule-poster]");
  await expect(workbench).toBeVisible();
  await expect(poster.locator('[data-poster-room="trade_1"]')).toBeVisible();
  const dorm = poster.locator('[data-poster-room="dorm_1"]');
  const dormCards = dorm.locator('[data-poster-shift="0"] .poster-member');
  await expect(dormCards).toHaveCount(6);
  await expect(dorm.locator('[data-poster-shift="0"] [data-poster-hanger-slot]')).toHaveCount(0);
  await expect(poster.locator('[data-poster-room="trade_1"] [data-poster-shift="0"]')).toContainText("08:00—次日07:59");
  await dormCards.first().getByRole("button", { name: "空位", exact: true }).click();
  const dormPicker = page.getByRole("dialog");
  await expect(dormPicker).not.toContainText("不会加入宿舍排班或参与效率计算");
  await dormPicker.getByLabel("搜索可选干员或基建技能").fill("菲亚梅塔");
  await dormPicker.getByRole("button", { name: /菲亚梅塔/ }).click();
  await expect(dormCards.first()).toContainText("菲亚梅塔");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).shifts[0].rooms.dorm_1.operators[0])).toBe("菲亚梅塔");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("riic.schedule-poster.v1")!).presentation.dormHangerOperators[0] ?? null)).toBeNull();
  await page.getByRole("tab", { name: "排班编辑", exact: true }).click();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="宿舍 1"] .infra-operator-slot')).toHaveCount(5);
  await expect(page.locator('[data-manual-editor-board] [data-room-title="宿舍 1"] [data-operator-identity="菲亚梅塔"]')).toBeVisible();
  await page.getByRole("tab", { name: "作业图", exact: true }).click();
  const firstShiftStart = workbench.getByLabel("第一班开始时间", { exact: true });
  await workbench.getByRole("button", { name: "清除第一班开始时间", exact: true }).click();
  await expect(firstShiftStart).toHaveValue("");
  expect(await poster.innerText()).not.toMatch(/\b\d{2}:\d{2}\b/);
  await expect(poster).toContainText("24 h");
  await workbench.getByRole("button", { name: "重新计算", exact: true }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("arknights-infra-manual-evaluation-v1"))).not.toBeNull();
  const tradeEfficiency = poster.locator('[data-poster-room="trade_1"] .poster-efficiency-pair');
  await expect(tradeEfficiency).toContainText("纸面");
  await expect(tradeEfficiency.locator(".poster-equivalent-efficiency")).toHaveCount(0);
  await expect(tradeEfficiency).not.toContainText("等效");
  const personalBoxBeforeBulk = await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-calc-session-v5")!).operbox);
  await workbench.getByRole("button", { name: "批量填写排班" }).click();
  const bulk = page.getByLabel("批量排班文本");
  const shiftCount = await poster.locator('[data-poster-room="trade_1"] [data-poster-shift]').count();
  const tradeLine = `贸易站1：巫恋、龙舌兰、调香师 @自动 #龙门币${Array.from({ length: shiftCount - 1 }, () => " | -").join("")}`;
  const controlLine = `中枢：阿米娅、锡兰、auto、Free${Array.from({ length: shiftCount - 1 }, () => " | =").join("")}`;
  await bulk.fill(`${tradeLine}\n${controlLine}`);
  await page.getByRole("button", { name: "检查并应用" }).click();
  await expect.poll(() => page.evaluate(() => {
    const operator = JSON.parse(localStorage.getItem("riic.schedule-poster.v1")!).operators.find((entry: { name: string }) => entry.name === "调香师");
    return operator ? { elite: operator.elite, level: operator.level, rarity: operator.rarity } : null;
  })).toEqual({ elite: 2, level: 70, rarity: 4 });
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-calc-session-v5")!).operbox)).toEqual(personalBoxBeforeBulk);
  await expect(page.locator("[data-manual-result-outdated]")).toBeVisible();
  await workbench.getByRole("button", { name: "重新计算", exact: true }).click();
  await expect(page.locator("[data-manual-result-outdated]")).toHaveCount(0);
  await expect(tradeEfficiency.locator(".poster-equivalent-efficiency")).toHaveCount(1);
  await expect(tradeEfficiency).toContainText("等效");
  await expect(tradeEfficiency).toContainText(/(?:[1-9]\d*|\d+\.\d+)%赤金/);
  await expect(tradeEfficiency).toHaveAttribute("title", /总效率.*赤金等效/);
  const control = poster.locator('[data-poster-room="control"] [data-poster-shift="0"]');
  await expect(control).toContainText("AUTO");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("riic.schedule-poster.v1")!).draft.shifts[0].rooms.control.autofillSlots)).toEqual([2, 3]);
  await page.getByRole("tab", { name: "排班编辑", exact: true }).click();
  const controlEditor = page.locator('[data-manual-editor-board] [data-room-group="control"]');
  await expect(controlEditor.locator('[data-operator-identity="autofill"]')).toHaveCount(3);
  await page.getByRole("tab", { name: "作业图", exact: true }).click();
  await workbench.getByLabel("班次数", { exact: true }).click();
  await page.getByRole("option", { name: "4 班", exact: true }).click();
  await expect(poster).toHaveAttribute("data-shift-count", "4");
  await workbench.getByRole("button", { name: "重新计算", exact: true }).click();
  await expect(page.locator("[data-manual-result-outdated]")).toHaveCount(0);
  const productAlignment = await poster.locator('[data-poster-room="trade_1"] [data-poster-shift="0"]').evaluate(node => {
    const heading = node.querySelector(".poster-production-heading")!.getBoundingClientRect();
    const shift = node.querySelector(".poster-shift-label b")!.getBoundingClientRect();
    const product = node.querySelector(".poster-shift-meta")!.getBoundingClientRect();
    return { heading, shift, product };
  });
  expect(productAlignment.product.x).toBeGreaterThanOrEqual(productAlignment.shift.right - 1);
  expect(productAlignment.product.x).toBeLessThan(productAlignment.heading.x + productAlignment.heading.width / 2);
  const equivalentValueSizes = await poster.locator('[data-poster-room="trade_1"] .poster-equivalent-values').evaluateAll(nodes =>
    nodes.map(node => ({ clientWidth: node.clientWidth, scrollWidth: node.scrollWidth })),
  );
  expect(equivalentValueSizes).toHaveLength(1);
  expect(equivalentValueSizes.every(size => size.scrollWidth <= size.clientWidth + 1)).toBe(true);
  for (const emptyShift of [1, 2, 3]) {
    await expect(poster.locator(`[data-poster-room="trade_1"] [data-poster-shift="${emptyShift}"] .poster-equivalent-efficiency`)).toHaveCount(0);
  }
  const productionLayout = await poster.locator('[data-poster-room="trade_1"] [data-poster-shift="0"]').evaluate(node => {
    const members = node.querySelector(".poster-members")!.getBoundingClientRect();
    const efficiency = node.querySelector(".poster-efficiency-panel")!.getBoundingClientRect();
    return { members, efficiency };
  });
  expect(productionLayout.efficiency.x).toBeGreaterThanOrEqual(productionLayout.members.right - 1);
  expect(productionLayout.efficiency.y).toBeLessThan(productionLayout.members.bottom);
  expect(productionLayout.efficiency.bottom).toBeGreaterThan(productionLayout.members.y);
  await workbench.getByLabel("班次数", { exact: true }).click();
  await page.getByRole("option", { name: "3 班", exact: true }).click();
  await expect(poster).toHaveAttribute("data-shift-count", "3");
  await workbench.getByRole("button", { name: "重新计算", exact: true }).click();
  await expect(page.locator("[data-manual-result-outdated]")).toHaveCount(0);
  const dormLayout = await poster.locator('[data-poster-room="dorm_1"] [data-poster-shift]').evaluateAll(nodes =>
    nodes.map(node => {
      const members = node.querySelector(".poster-members")!.getBoundingClientRect();
      const slots = [...node.querySelectorAll(".poster-member")].map(slot => {
        const rect = slot.getBoundingClientRect();
        return { left: rect.left, right: rect.right };
      });
      return { members: { left: members.left, right: members.right }, slots };
    }),
  );
  expect(dormLayout).toHaveLength(3);
  expect(dormLayout.every(row => row.slots.length === 6)).toBe(true);
  expect(dormLayout.every(row => row.slots.every(slot => slot.left >= row.members.left - 1 && slot.right <= row.members.right + 1))).toBe(true);
  for (let slot = 0; slot < 6; slot += 1) {
    const positions = dormLayout.map(row => row.slots[slot]!.left);
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThan(1);
  }
  const imageDownload = page.waitForEvent("download");
  await workbench.getByRole("button", { name: "导出一页 PNG", exact: true }).click();
  const downloadedImage = await imageDownload;
  const image = await readFile((await downloadedImage.path())!);
  expect(image.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(image.readUInt32BE(16)).toBe(1920);
  expect(image.readUInt32BE(20)).toBe(1080);
  await workbench.getByLabel("作业名称", { exact: true }).fill("243 作业图测试");
  await expect(poster).toContainText("243 作业图测试");
  await page.goto("/manual?tab=poster");
  await expect(workbench).toBeVisible({ timeout: 20_000 });
  await expect(workbench.getByLabel("作业名称", { exact: true })).toHaveValue("243 作业图测试");
  await expect(poster).toContainText("243 作业图测试");
  await expect(page.getByText("Something went wrong!", { exact: true })).toHaveCount(0);
  await expect(workbench.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("legacy poster dormHangerOperators surfaces only on its dedicated hanger slot and opens legacy picker", async ({ page }) => {
  test.setTimeout(60_000);
  const draft = createManualScheduleDraft([24], "08:00", "period");
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };
  draft.shifts[0]!.rooms.dorm_1 = { operators: ["菲亚梅塔", null, null, null, null], autofill: false };
  const document = createPosterDocument(layout243 as BaseBlueprint, draft, operators);
  document.presentation.dormHangerOperators = ["锡兰"];
  await page.addInitScript(({ draft, document }) => {
    localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify(draft));
    localStorage.setItem("riic.schedule-poster.v1", JSON.stringify(document));
  }, { draft, document });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await page.getByRole("tab", { name: "作业图", exact: true }).click();
  const dorm = page.locator('[data-poster-workbench] [data-schedule-poster] [data-poster-room="dorm_1"]');
  const legacySlot = dorm.locator('[data-poster-shift="0"] [data-poster-hanger-slot]');
  await expect(legacySlot).toHaveCount(1);
  await expect(legacySlot).toContainText("锡兰");
  await legacySlot.getByRole("button").click();
  const picker = page.getByRole("dialog");
  await expect(picker).toContainText("不会加入宿舍排班或参与效率计算");
  await picker.getByRole("button", { name: "清空挂件位" }).click();
  await expect(legacySlot).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("riic.schedule-poster.v1")!).presentation.dormHangerOperators[0])).toBeNull();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).shifts[0].rooms.dorm_1.operators[0])).toBe("菲亚梅塔");
});

for (const entry of ["handoff", "code"] as const) {
  test(`imported poster ${entry} preserves edits in the working copy without overwriting personal poster storage`, async ({ page }) => {
    test.setTimeout(90_000);
    const draft = createManualScheduleDraft([24], "08:00", "period");
    draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };
    const authorTraining = [{ ...operators[0]!, elite: 1, level: 42 }];
    const document = createPosterDocument(layout243 as BaseBlueprint, draft, authorTraining);
    document.meta.title = "导入的作业";
    if (entry === "handoff") {
      await page.addInitScript(doc => sessionStorage.setItem("riic.schedule-poster.handoff.v1.manual", JSON.stringify(doc)), document);
    } else {
      await page.route("**/api/schedule-posters?code=abcdef123456", route => route.fulfill({ json: { document } }));
    }
    await page.goto(entry === "handoff" ? "/manual" : "/manual?tab=poster&code=abcdef123456");
    const workbench = page.locator("[data-poster-workbench]");
    const poster = workbench.locator("[data-schedule-poster]");
    await expect(workbench.getByLabel("作业名称", { exact: true })).toHaveValue("导入的作业", { timeout: 30_000 });
    await expect(poster.locator('[data-poster-room="trade_1"]')).toContainText("阿米娅");
    await expect(poster.locator('[data-poster-room="trade_1"] [data-elite-badge="1"]').first()).toBeVisible();
    await workbench.getByLabel("作业名称", { exact: true }).fill("修改后的作业");
    await expect(poster).toContainText("修改后的作业");
    await workbench.getByRole("button", { name: "批量填写排班" }).click();
    await page.getByLabel("批量排班文本").fill("贸易站1：阿米娅、芬");
    await page.getByRole("button", { name: "检查并应用" }).click();
    await expect(poster.locator('[data-poster-room="trade_1"]')).toContainText("芬");
    expect(await page.evaluate(() => localStorage.getItem("riic.schedule-poster.v1"))).toBeNull();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-calc-session-v5")!).operbox)).toEqual(operators);
    await page.getByRole("tab", { name: "排班编辑", exact: true }).click();
    await expect(page.locator("[data-manual-editor-board]")).toBeVisible();
    await expect(page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="芬"]')).toBeVisible();
    await page.getByRole("tab", { name: "作业图", exact: true }).click();
    await expect(workbench.getByLabel("作业名称", { exact: true })).toHaveValue("修改后的作业");
    await expect(poster.locator('[data-poster-room="trade_1"]')).toContainText("芬");
    if (entry === "handoff") expect(await page.evaluate(() => sessionStorage.getItem("riic.schedule-poster.handoff.v1.manual"))).toBeNull();
  });
}

test("manual editor restores external operators before opening the lazy poster", async ({ page }) => {
  test.setTimeout(60_000);
  const draft = createManualScheduleDraft([24], "08:00", "period");
  draft.externalOperatorNames = ["巫恋"];
  draft.shifts[0]!.rooms.trade_1 = { operators: ["巫恋", null, null] };
  await page.addInitScript(value => localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify(value)), draft);
  const posterRequests: string[] = [];
  page.on("request", request => {
    if (/schedule-poster-(document|model)[-.]/.test(request.url())) posterRequests.push(request.url());
  });
  await page.goto("/manual");
  const operator = page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="巫恋"]');
  await expect(operator).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("作业示例练度（非个人持有）：巫恋。", { exact: false })).toBeVisible();
  expect(posterRequests).toEqual([]);
  await page.getByRole("tab", { name: "作业图", exact: true }).click();
  await expect(page.locator("[data-poster-workbench]")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("riic.schedule-poster.v1")!).operators.find((entry: { name: string }) => entry.name === "巫恋")?.elite)).toBe(2);
});

test("poster uses current owned training instead of stale cached training", async ({ page }) => {
  test.setTimeout(60_000);
  const draft = createManualScheduleDraft([24], "08:00", "period");
  draft.shifts[0]!.rooms.trade_1 = { operators: ["阿米娅", null, null] };
  const document = createPosterDocument(layout243, draft, [{ ...operators[0]!, elite: 0, level: 1 }]);
  await page.addInitScript(({ draft, document }) => {
    localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify(draft));
    localStorage.setItem("riic.schedule-poster.v1", JSON.stringify(document));
  }, { draft, document });
  await page.goto("/manual?tab=poster");
  await expect(page.locator("[data-poster-workbench]")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => {
    const operator = JSON.parse(localStorage.getItem("riic.schedule-poster.v1")!).operators.find((entry: { name: string }) => entry.name === "阿米娅");
    return { elite: operator?.elite, level: operator?.level };
  })).toEqual({ elite: 2, level: 80 });
});

test("sidebar resumes an existing manual draft without invoking the solver and keeps editing scoped to manual", async ({ page }) => {
  let planRequests = 0;
  await page.route("**/api/plan", (route) => {
    planRequests += 1;
    return route.abort();
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.evaluate(() => {
    window.localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify({
      version: 4,
      scheduleMode: "period",
      externalOperatorNames: [],
      startTime: "08:00",
      activeShift: 0,
      fiammettaEnabled: false,
      shifts: [{
        durationHours: 9,
        fiammettaTarget: null,
        rooms: { trade_1: { operators: ["阿米娅", null, null] } },
      }],
    }));
  });
  await expect(page.locator('[data-calculator-export-actions="desktop"]')).toHaveCount(0);
  await page.getByRole("button", { name: "手动排班", exact: true }).click();
  await expect(page).toHaveURL(/\/manual$/);
  await expect(page.getByRole("tab", { name: /班次 1.*24小时/ })).toBeVisible();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="阿米娅"]')).toBeVisible();
  const recycling = page.locator('[data-manual-editor-board] [data-compact-schedule-view] [data-room-group="recycle"]');
  await recycling.getByRole("button", { name: "空置", exact: true }).nth(1).click();
  const picker = page.getByRole("dialog");
  await picker.getByLabel("搜索可选干员或基建技能").fill("锡兰");
  await picker.getByRole("button", { name: /锡兰/ }).click();
  await expect(recycling.locator('[data-operator-identity="锡兰"]')).toBeVisible();
  await page.reload();
  await expect(recycling.locator('[data-operator-identity="锡兰"]')).toBeVisible();
  await page.locator('[data-primary-navigation-page="calculator"]').click();
  await expect(page.locator('[data-primary-page="calculator"]')).toBeVisible();
  await expect(page.locator("[data-manual-editor-board]")).toHaveCount(0);
  expect(planRequests).toBe(0);
});

test("manual scheduling hides a personal Box until website login", async ({ page }) => {
  await mockAnonymousWebsiteSession(page);
  await page.addInitScript(() => {
    const key = "arknights-infra-calc-session-v5";
    const session = JSON.parse(window.localStorage.getItem(key) ?? "null");
    window.localStorage.setItem(key, JSON.stringify({ ...session, boxSource: "maa" }));
  });

  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await expect(page.locator("[data-manual-schedule-page]")).toHaveCount(0);
  await page.getByRole("button", { name: "配置 Box 与布局" }).click();
  await expect(page.getByRole("dialog", { name: "登录网站账号" })).toBeVisible();
});

test("clearing local data from manual scheduling does not recreate its draft", async ({ page }) => {
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.getByRole("button", { name: "配置 Box 与布局" }).first().click();
  const setup = page.getByRole("dialog");
  await setup.getByText("数据管理", { exact: true }).click();
  await setup.getByRole("button", { name: "清除本地数据" }).click();
  const confirmation = page.getByRole("dialog", { name: "清除本地数据？" });
  await confirmation.getByRole("button", { name: "清除本地数据" }).click();

  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => page.evaluate(() => (
    window.localStorage.getItem("arknights-infra-manual-schedule-v1")
  ))).toBeNull();
});

test("the onboarding checklist does not expose manual editing", async ({ page }) => {
  await mockAnonymousWebsiteSession(page);
  await page.addInitScript(() => {
    window.localStorage.removeItem("arknights-infra-calc-beta-onboarding-v1");
  });
  await page.goto("/");
  await page.locator("[data-onboarding-trigger]").click();
  const checklist = page.getByRole("dialog", { name: "入门任务", exact: true });
  await expect(checklist).toBeVisible();
  await expect(checklist.getByRole("button", { name: "基于当前方案编辑" })).toHaveCount(0);
  await expect(page.locator("[data-plan-board]")).toBeVisible();
});

test("calculator converts a solved schedule into editable manual assignments", async ({ page }) => {
  await page.addInitScript((result) => {
    const key = "arknights-infra-calc-session-v5";
    const session = JSON.parse(window.localStorage.getItem(key) ?? "null");
    window.localStorage.setItem(key, JSON.stringify({ ...session, result }));
  }, planData);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.evaluate(() => {
    const originalSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key: string, value: string) {
      if (key === "arknights-infra-manual-schedule-v1") {
        throw new DOMException("Storage disabled", "SecurityError");
      }
      return originalSetItem.call(this, key, value);
    };
  });
  const desktopActions = page.locator('[data-calculator-export-actions="desktop"]');
  await expect(desktopActions.getByRole("button", { name: "导出到 MAA" })).toBeEnabled();
  await desktopActions.getByRole("button", { name: "基于当前方案编辑" }).click();

  await expect(page).toHaveURL(/\/manual$/);
  await expect(page.locator('[data-manual-draft-source="baseline"]')).toContainText("基于「原方案」创建");
  await expect(page.getByRole("tab", { name: /班次 1.*08:00至19:59.*12小时/ })).toBeVisible();
  await expect(page.getByRole("tab", { name: /班次 2.*20:00至01:59.*6小时/ })).toBeVisible();
  await expect(page.getByRole("tab", { name: /班次 3.*02:00至07:59.*6小时/ })).toBeVisible();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="加工站"] [data-operator-identity="阿米娅"]')).toBeVisible();
});

test("calculator protects a different manual draft before replacing it from a result", async ({ page }) => {
  await page.addInitScript((result) => {
    const key = "arknights-infra-calc-session-v5";
    const session = JSON.parse(window.localStorage.getItem(key) ?? "null");
    window.localStorage.setItem(key, JSON.stringify({ ...session, result }));
  }, planData);

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.evaluate(() => {
    window.localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify({
      version: 4,
      scheduleMode: "period",
      externalOperatorNames: [],
      startTime: "08:00",
      activeShift: 0,
      fiammettaEnabled: false,
      shifts: [{
        durationHours: 9,
        fiammettaTarget: null,
        rooms: { trade_1: { operators: ["阿米娅", null, null] } },
      }],
    }));
  });

  const editCurrentPlan = page.locator('[data-calculator-plan-actions="desktop"]').getByRole("button", { name: "基于当前方案编辑" });
  await editCurrentPlan.click();
  const confirmation = page.getByRole("dialog", { name: "替换现有手动草稿？" });
  await expect(confirmation).toContainText("基于「原方案」创建手动排班");
  await confirmation.getByRole("button", { name: "保留现有草稿" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => page.evaluate(() => JSON.parse(
    window.localStorage.getItem("arknights-infra-manual-schedule-v1") ?? "null",
  )?.shifts?.[0]?.durationHours)).toBe(9);

  await editCurrentPlan.click();
  await confirmation.getByRole("button", { name: "替换并进入" }).click();
  await expect(page).toHaveURL(/\/manual$/);
  await expect(page.locator('[data-manual-draft-source="baseline"]')).toContainText("基于「原方案」创建");
});

test("mobile result actions explain both adjustment paths", async ({ page }) => {
  await page.addInitScript((result) => {
    const key = "arknights-infra-calc-session-v5";
    const session = JSON.parse(window.localStorage.getItem(key) ?? "null");
    window.localStorage.setItem(key, JSON.stringify({ ...session, result }));
  }, planData);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.getByRole("button", { name: "调整方案", exact: true }).click();
  const actions = page.getByRole("dialog", { name: "调整当前方案" });
  await expect(actions).toContainText("当前正在查看「原方案」");
  await expect(actions.getByRole("button", { name: /修改练度并重新计算/ })).toBeVisible();
  await expect(actions.getByRole("button", { name: /基于当前方案手动编辑/ })).toBeVisible();
});

test("manual MAA downloads preserve explicit dorm autofill false without changing the editor switch", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  const autofill = page.getByRole("button", { name: /宿舍 1.*自动补位/ });
  await expect(autofill).toHaveAttribute("aria-pressed", "true");
  await autofill.click();
  await expect(autofill).toHaveAttribute("aria-pressed", "false");

  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出到 MAA", exact: true }).click();
  const download = await pending;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const exported = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  for (const [planIndex, plan] of exported.plans.entries()) {
    expect(plan.rooms.dormitory[0]).toMatchObject({ autofill: planIndex !== 0, skip: false });
    expect(plan.rooms.dormitory[0]).not.toHaveProperty("candidates");
    for (const room of plan.rooms.dormitory.slice(1)) {
      expect(room).toMatchObject({ autofill: true, skip: false });
      expect(room).not.toHaveProperty("candidates");
    }
  }
  await expect(autofill).toHaveAttribute("aria-pressed", "false");
});

test("poster bulk text derives facility autofill from slot markers and defaults empty facilities to auto", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.getByRole("tab", { name: "作业图", exact: true }).click();
  const workbench = page.locator("[data-poster-workbench]");
  await expect(workbench.locator("[data-schedule-poster]")).toHaveAttribute("data-shift-count", "3");
  await workbench.getByRole("button", { name: "批量填写排班" }).click();
  await expect(page.getByLabel("批量排班文本")).toHaveValue(/宿舍1：auto \| auto \| auto/);
  await expect(page.getByText(/设施里只要出现一个 auto，整间设施/)).toBeVisible();
  await page.getByLabel("批量排班文本").fill("宿舍1：银灰、auto | = | -");
  await page.getByRole("button", { name: "检查并应用" }).click();
  await expect(page.getByRole("dialog", { name: "批量填写设施与干员" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const draft = JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!);
    return draft.shifts.map((shift: { rooms: Record<string, { autofill?: boolean }> }) => shift.rooms.dorm_1?.autofill);
  })).toEqual([true, true, false]);
});

async function openManualWorkflow(page: Page, tradeOperators?: Array<string | null>) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  let planRequests = 0;
  await page.route("**/api/plan", (route) => {
    planRequests += 1;
    return route.abort();
  });
  if (tradeOperators) {
    // Later scenarios start from the persisted state verified by the setup and
    // assignment scenarios, without repeating every unrelated editor action.
    const draft: ManualScheduleDraft = {
      version: 4,
      scheduleMode: "period",
      externalOperatorNames: [],
      startTime: "09:00",
      activeShift: 0,
      fiammettaEnabled: true,
      shifts: [11, 13].map((durationHours) => ({
        durationHours,
        fiammettaTarget: null,
        droneTargetRoomId: "manu_1",
        rooms: { trade_1: { operators: tradeOperators } },
      })),
    };
    draft.shifts[1]!.rooms = {};
    await page.addInitScript((value) => localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify(value)), draft);
  }

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await expect(page.locator("[data-manual-schedule-page]")).toBeVisible();
  await expect(page.locator('[data-primary-navigation-page="manual"]')).toHaveAttribute("aria-current", "page");
  return () => planRequests;
}

test("manual scheduling configures independent shifts and responsive drone controls", async ({ page }) => {
  await mockSignedInWebsiteSession(page);
  const planRequests = await openManualWorkflow(page);

  await switchWorkbenchLanguage(page, "en");
  await expect(page.getByRole("button", { name: "Configure Box & layout" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Export MAA" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /Shift 1.*12h/ })).toBeVisible();
  await switchWorkbenchLanguage(page, "zh");

  const scheduleToolbar = page.locator("[data-manual-editor-board] [data-schedule-toolbar]");
  const layoutTabs = scheduleToolbar.getByRole("tablist", { name: "排班布局切换" });
  const shiftTabs = scheduleToolbar.locator("[data-manual-shift-actions] [data-shift-tabs]");
  await expect(layoutTabs).toHaveAttribute("data-slot", "tabs-list");
  await expect(shiftTabs).toHaveAttribute("data-slot", "tabs-list");
  const [layoutTabsBox, shiftTabsBox] = await Promise.all([layoutTabs.boundingBox(), shiftTabs.boundingBox()]);
  expect(shiftTabsBox?.y).toBeCloseTo(layoutTabsBox?.y ?? 0, 0);
  expect(shiftTabsBox?.x).toBeGreaterThan((layoutTabsBox?.x ?? 0) + (layoutTabsBox?.width ?? 0));
  await expect(shiftTabs.getByRole("tab", { name: /第 1 班.*12h/ })).toBeVisible();

  await page.getByRole("button", { name: "配置 Box 与布局" }).first().click();
  const setup = page.getByRole("dialog");
  await setup.getByRole("button", { name: "继续", exact: true }).click();
  await expect(setup.locator("[data-manual-shift-settings]")).toBeVisible();
  await expect(setup.getByRole("combobox", { name: "换班方式" })).toHaveCount(0);
  const modeTabs = setup.getByRole("tablist", { name: "排班模式" });
  await expect(modeTabs.locator('[data-slot="tabs-indicator"]')).toHaveCount(1);
  await expect(modeTabs.getByRole("tab", { name: /顺序轮换/ })).toHaveAttribute("aria-selected", "true");
  await modeTabs.getByRole("tab", { name: /时间区间/ }).click();
  const shiftCount = setup.getByRole("group", { name: "班次数", exact: true });
  const decreaseShift = shiftCount.getByRole("button", { name: "减少一个班次" });
  const increaseShift = shiftCount.getByRole("button", { name: "增加一个班次" });
  await expect(shiftCount.locator("output")).toHaveText("3");
  await expect(increaseShift).toBeEnabled();
  await increaseShift.click();
  await expect(shiftCount.locator("output")).toHaveText("4");
  await expect(increaseShift).toBeDisabled();
  await decreaseShift.click();
  await decreaseShift.click();
  await expect(shiftCount.locator("output")).toHaveText("2");
  await expect(decreaseShift).toBeDisabled();
  await increaseShift.click();
  await increaseShift.click();
  await expect(shiftCount.locator("output")).toHaveText("4");
  await expect(increaseShift).toBeDisabled();
  await decreaseShift.click();
  await expect(shiftCount.locator("output")).toHaveText("3");
  await expect(shiftCount.locator("[data-setup-stepper]")).toHaveCount(1);
  await expect(setup.getByRole("group", { name: "首班开始", exact: true }).locator("[data-setup-stepper]")).toHaveCount(1);
  await expect(setup.locator('input[type="time"]')).toHaveCount(0);
  await expect(setup.getByLabel("班次 1 开始时间")).toHaveText("08:00");
  await setup.getByRole("button", { name: "首班推迟一小时" }).click();
  const firstBoundary = setup.getByRole("slider", { name: "班次 1 与班次 2 的分界" });
  await firstBoundary.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(firstBoundary).toHaveAttribute("aria-valuenow", "11");
  await expect(setup.locator("[data-shift-hour-cells] > span")).toHaveCount(24);
  await expect(setup.locator("[data-shift-timeline-legend]")).toContainText("20:00");
  await setup.getByRole("button", { name: "减少一个班次" }).click();
  await expect(setup.getByRole("slider")).toHaveCount(1);
  await expect(setup.locator("[data-shift-timeline-legend]")).toContainText("08:59");
  await setup.locator('[aria-labelledby="fiammetta-settings-title"]').getByRole("checkbox", { name: /未启用/ }).click();
  await setup.getByRole("button", { name: "继续", exact: true }).click();
  await setup.getByRole("button", { name: "完成", exact: true }).click();

  await expect(page.getByRole("tab", { name: /班次 1.*09:00至19:59.*11小时/ })).toBeVisible();
  await expect(page.locator("[data-manual-shift-actions] [data-shift-tabs]").getByRole("tab")).toHaveCount(2);
  const manualShiftActions = scheduleToolbar;
  const moraleTarget = manualShiftActions.getByRole("button", { name: "选择换心情目标" });
  const [moraleTargetBox, configuredShiftTabsBox] = await Promise.all([
    moraleTarget.boundingBox(),
    manualShiftActions.locator("[data-shift-tabs]").boundingBox(),
  ]);
  expect(moraleTargetBox?.x).toBeGreaterThan(configuredShiftTabsBox?.x ?? 0);
  expect((moraleTargetBox?.y ?? 0) + (moraleTargetBox?.height ?? 0) / 2)
    .toBeCloseTo((configuredShiftTabsBox?.y ?? 0) + (configuredShiftTabsBox?.height ?? 0) / 2, 0);
  await moraleTarget.click();
  await expect(page.getByRole("dialog").locator("[data-manual-operator-choice]")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toContainText("请先在页面中安排干员");
  await page.keyboard.press("Escape");


  const trade = page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"]');
  const factory = page.locator('[data-manual-editor-board] [data-room-title="制造站 1"]');
  const tradeDrones = trade.getByRole("button", { name: "贸易站 1 无人机加速" });
  const factoryDrones = factory.getByRole("button", { name: "制造站 1 无人机加速" });
  await tradeDrones.click();
  await expect(tradeDrones).toHaveAttribute("aria-pressed", "true");
  await factoryDrones.click();
  await expect(tradeDrones).toHaveAttribute("aria-pressed", "false");
  await expect(factoryDrones).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 1100, height: 1000 });
  await expect(page.locator('[data-manual-editor-board] [data-schedule-view="list"]')).toBeVisible();
  const listFactoryDrones = page.locator('[data-manual-editor-board] [data-schedule-view="list"] [data-room-title="制造站 1"]').getByRole("button", { name: "制造站 1 无人机加速" });
  await listFactoryDrones.hover();
  await expect(listFactoryDrones).toHaveCSS("background-color", /0\.28/);
  await expect(page.getByText("取消当前班次无人机加速", { exact: true })).toBeVisible();
  const listAutofill = page.getByRole("button", { name: /宿舍 1.*自动补位/ });
  await expect(listAutofill.locator("svg")).toHaveCount(0);
  await listAutofill.hover();
  await expect(listAutofill).toHaveCSS("background-color", /0\.28/);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator('[data-manual-editor-board] [data-schedule-view="compact"]')).toBeVisible();
  await expect(trade.getByRole("button", { name: "空置" }).first()).toContainText("可编辑");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!))).toMatchObject({
    scheduleMode: "period", startTime: "09:00", fiammettaEnabled: true,
    shifts: [{ durationHours: 11, droneTargetRoomId: "manu_1" }, { durationHours: 13 }],
  });
  expect(planRequests()).toBe(0);
});

test("manual scheduling filters morale targets and moves conflicting operators", async ({ page }) => {
  const planRequests = await openManualWorkflow(page, []);
  const manualShiftActions = page.locator("[data-manual-editor-board] [data-schedule-toolbar]");
  const moraleTarget = manualShiftActions.getByRole("button", { name: "选择换心情目标" });
  const trade = page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"]');
  const factory = page.locator('[data-manual-editor-board] [data-room-title="制造站 1"]');
  const factoryDrones = factory.getByRole("button", { name: "制造站 1 无人机加速" });
  await trade.getByRole("button", { name: "空置" }).first().click();
  let operatorPicker = page.getByRole("dialog");
  await expect(operatorPicker.getByRole("tab", { name: "贸易站", exact: true })).toHaveAttribute("aria-selected", "true");
  await operatorPicker.getByRole("tab", { name: "贸易站", exact: true }).click();
  await expect(operatorPicker.getByRole("tab", { name: "贸易站", exact: true })).toHaveAttribute("aria-selected", "true");
  await operatorPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await expect(operatorPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(operatorPicker.getByText("技能标签", { exact: true })).toBeVisible();
  await expect(operatorPicker.getByText("暂无可选标签", { exact: true })).toBeVisible();
  await operatorPicker.getByLabel("搜索可选干员或基建技能").fill("阿米娅");
  await operatorPicker.getByRole("button", { name: /阿米娅/ }).click();
  const editableAmiyaSlot = trade.getByRole("button", { name: /阿米娅/ });
  await expect(editableAmiyaSlot).toBeVisible();
  await expect(editableAmiyaSlot.locator("button")).toHaveCount(0);

  await trade.getByRole("button", { name: "空置" }).first().click();
  operatorPicker = page.getByRole("dialog");
  await operatorPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await operatorPicker.getByLabel("搜索可选干员或基建技能").fill("锡兰");
  await operatorPicker.getByRole("button", { name: /锡兰/ }).click();

  await moraleTarget.click();
  const fiammettaPicker = page.getByRole("dialog");
  await expect(fiammettaPicker.locator("[data-manual-operator-choice]").first().locator('img[width="180"]')).toBeVisible();
  await expect(fiammettaPicker.locator("[data-elite-badge]").first()).toBeVisible();
  await expect(fiammettaPicker.getByRole("group", { name: "星级" })).toBeVisible();
  await expect(fiammettaPicker.getByRole("button", { name: "上一页" })).toBeDisabled();
  await expect(fiammettaPicker.getByRole("button", { name: "下一页" })).toBeDisabled();
  await expect(fiammettaPicker.locator("[data-manual-operator-placeholder]")).toHaveCount(22);
  await expect(fiammettaPicker.getByRole("button", { name: /菲亚梅塔/ })).toHaveCount(0);
  const pickerSearch = fiammettaPicker.getByLabel("搜索可选干员或基建技能");
  await pickerSearch.fill("锡兰");
  await fiammettaPicker.getByRole("button", { name: /锡兰/ }).hover();
  await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toBeVisible({ timeout: 1_000 });
  await fiammettaPicker.locator('[data-slot="scroll-area-viewport"]').evaluate((element) => {
    element.dispatchEvent(new Event("scroll"));
  });
  await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveCount(0);
  await page.waitForTimeout(200);
  await pickerSearch.fill("阿米娅");
  await fiammettaPicker.getByRole("button", { name: /阿米娅/ }).hover();
  await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toBeVisible({ timeout: 1_000 });
  await pickerSearch.fill("锡兰");
  await fiammettaPicker.getByRole("button", { name: /锡兰/ }).click();
  await expect(manualShiftActions.getByRole("button", { name: "换心情 锡兰" })).toBeVisible();
  await expect(manualShiftActions.locator("[data-fiammetta-target-chip] img")).toBeVisible();

  await manualShiftActions.locator("[data-fiammetta-target-chip]").click();
  const clearMoraleTarget = fiammettaPicker.locator("[data-manual-clear-morale-target]");
  await expect(clearMoraleTarget).toBeVisible();
  await clearMoraleTarget.click();
  await expect(manualShiftActions.getByRole("button", { name: "选择换心情目标" })).toBeVisible();

  await trade.getByRole("button", { name: /阿米娅/ }).click();
  operatorPicker = page.getByRole("dialog");
  await operatorPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await operatorPicker.getByLabel("搜索可选干员或基建技能").fill("阿米娅");
  await expect(operatorPicker.locator('[data-current-selection=""]')).toContainText("贸易站 1");
  await operatorPicker.getByRole("button", { name: /阿米娅/ }).click();
  await expect(trade.getByRole("button", { name: /阿米娅/ })).toBeVisible();

  await trade.getByRole("button", { name: /锡兰/ }).click();
  operatorPicker = page.getByRole("dialog");
  await operatorPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await operatorPicker.getByLabel("搜索可选干员或基建技能").fill("阿米娅");
  await operatorPicker.getByRole("button", { name: /阿米娅/ }).click();
  await expect(trade.locator('[data-operator-identity]')).toHaveCount(3);
  const orderedIdentities = await trade.locator('[data-operator-identity]').evaluateAll((elements) => (
    elements.map((element) => element.getAttribute("data-operator-identity"))
  ));
  expect(orderedIdentities.slice(0, 3)).toEqual(["锡兰", "阿米娅", "empty"]);

  await factory.getByRole("button", { name: "空置" }).first().click();
  operatorPicker = page.getByRole("dialog");
  await expect(operatorPicker.getByRole("tab", { name: "制造站", exact: true })).toHaveAttribute("aria-selected", "true");
  await operatorPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await operatorPicker.getByLabel("搜索可选干员或基建技能").fill("阿米娅");
  await operatorPicker.getByRole("button", { name: /阿米娅/ }).click();
  const moveDialog = page.getByRole("dialog", { name: "移动该干员？" });
  await expect(moveDialog).toContainText("已经在贸易站 1工作");
  await moveDialog.getByRole("button", { name: "移动干员" }).click();
  await expect(trade.locator('[data-operator-identity="阿米娅"]')).toHaveCount(0);
  await expect(factory.locator('[data-operator-identity="阿米娅"]')).toBeVisible();
  await factory.getByRole("button", { name: "一键清空制造站 1" }).click();
  await expect(factory.locator('[data-operator-identity="阿米娅"]')).toHaveCount(0);
  await expect(factoryDrones).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).shifts[0])).toMatchObject({
    fiammettaTarget: null, droneTargetRoomId: "manu_1",
    rooms: { trade_1: { operators: ["锡兰", null, null] }, manu_1: { operators: [null, null, null] } },
  });
  expect(planRequests()).toBe(0);
});

test("manual scheduling clears autofill and shifts and exports independent periods", async ({ page }) => {
  const planRequests = await openManualWorkflow(page, ["锡兰", null, null]);
  const moraleTarget = page.locator("[data-manual-editor-board] [data-schedule-toolbar]").getByRole("button", { name: "选择换心情目标" });
  const trade = page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"]');
  const factory = page.locator('[data-manual-editor-board] [data-room-title="制造站 1"]');
  const factoryDrones = factory.getByRole("button", { name: "制造站 1 无人机加速" });

  const dorm = page.locator('[data-manual-editor-board] [data-room-title="宿舍 1"]');
  await expect(dorm.locator('[data-operator-identity="autofill"]')).toHaveCount(5);
  const dormAutofill = dorm.getByRole("button", { name: /宿舍 1.*自动补位/ });
  await expect(dormAutofill).toHaveAttribute("aria-pressed", "true");
  await expect(dormAutofill.locator("svg")).toHaveCount(0);
  await dormAutofill.hover();
  await expect(dormAutofill).toHaveCSS("background-color", /0\.28/);
  await factoryDrones.hover();
  await expect(factoryDrones).toHaveCSS("background-color", /0\.28/);
  await dormAutofill.click();
  await expect(dorm.locator('[data-operator-identity="autofill"]')).toHaveCount(0);
  await expect(dormAutofill).toHaveAttribute("aria-pressed", "false");
  await dormAutofill.click();
  await expect(dorm.locator('[data-operator-identity="autofill"]')).toHaveCount(5);
  await dorm.getByRole("button", { name: "一键清空宿舍 1" }).click();
  await expect(dorm.locator('[data-operator-identity="autofill"]')).toHaveCount(0);
  await expect(dormAutofill).toHaveAttribute("aria-pressed", "false");

  await page.getByRole("tab", { name: /班次 2.*20:00至08:59.*13小时/ }).click();
  await moraleTarget.click();
  await expect(page.getByRole("dialog").locator("[data-manual-operator-choice]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(factory.locator('[data-operator-identity="阿米娅"]')).toHaveCount(0);
  await factory.getByRole("button", { name: "空置" }).first().click();
  await page.getByRole("dialog").getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: /阿米娅/ }).click();
  await expect(factory.locator('[data-operator-identity="阿米娅"]')).toBeVisible();
  await page.getByRole("button", { name: "清空当前班次所有设施" }).click();
  const clearShiftDialog = page.getByRole("dialog", { name: "清空当前班次所有设施？" });
  await expect(clearShiftDialog).toContainText("其他班次不会改变");
  await clearShiftDialog.getByRole("button", { name: "清空当前班次" }).click();
  await expect(factory.locator('[data-operator-identity="阿米娅"]')).toHaveCount(0);
  await page.getByRole("tab", { name: /班次 1.*09:00至19:59.*11小时/ }).click();
  await expect(trade.locator('[data-operator-identity="锡兰"]')).toBeVisible();
  expect(planRequests()).toBe(0);

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出到 MAA" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("arknights-infra-schedule-maa.json");
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const exported = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  expect(exported).toMatchObject({ title: "手动排班 · 243", planTimes: "2班" });
  expect(exported.plans[0].period).toEqual([["09:00", "19:59"]]);
  expect(exported.plans[1].period).toEqual([["20:00", "23:59"], ["00:00", "08:59"]]);
  expect(exported.plans[0].drones).toBeUndefined();
  for (const [planIndex, plan] of exported.plans.entries()) {
    expect(plan.rooms.dormitory[0]).toMatchObject({ autofill: false, skip: false });
    expect(plan.rooms.dormitory[0]).not.toHaveProperty("candidates");
    for (const room of plan.rooms.dormitory.slice(1)) {
      expect(room).toMatchObject({ autofill: planIndex === 0, skip: false });
      expect(room).not.toHaveProperty("candidates");
    }
  }
  expect(exported.plans[1].drones).toEqual({ enable: true, room: "manufacture", index: 1, rule: "all", order: "pre" });
  for (const plan of exported.plans) {
    for (const rooms of Object.values(plan.rooms) as Array<Array<{ operators: unknown[] }>>) {
      for (const room of rooms) expect(room.operators.every((operator) => typeof operator === "string")).toBe(true);
    }
  }

});

for (const scenario of [
  { name: "overlapping periods", first: ["00:00", "12:00"], second: ["12:00", "23:59"], minutes: [721, 719] },
  { name: "period gaps", first: ["04:00", "11:59"], second: ["12:00", "23:59"], minutes: [720, 720] },
]) {
  test(`manual MAA import accepts ${scenario.name} and persists the resolved assignments`, async ({ page }) => {
    await page.goto("/manual");
    await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
    await page.getByRole("button", { name: "导入排班文件" }).click();
    const upload = page.locator("[data-file-upload-dialog]");
    const chooser = page.waitForEvent("filechooser");
    await upload.getByRole("button", { name: "选择文件", exact: true }).click();
    await (await chooser).setFiles({
      name: "maa-period-compatibility.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({
        plans: [
          { period: [scenario.first], rooms: { control: [{ operators: ["阿米娅"] }] } },
          { period: [scenario.second], rooms: { control: [{ operators: ["锡兰"] }] } },
        ],
      })),
    });
    const preview = page.getByRole("dialog", { name: "导入这个 MAA 排班？" });
    await expect(preview).toContainText("重叠时采用文件中靠前的匹配计划，空档采用第一个计划");
    await preview.getByRole("button", { name: "导入并替换草稿" }).click();
    const readDraft = () => page.evaluate(() => {
      const draft = JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!);
      return {
        mode: draft.scheduleMode,
        minutes: draft.shifts.map((shift: ManualScheduleDraft["shifts"][number]) => Math.round(shift.durationHours * 60)),
        operators: draft.shifts.map((shift: ManualScheduleDraft["shifts"][number]) => shift.rooms.control?.operators.filter(Boolean)),
      };
    });
    const expected = { mode: "period", minutes: scenario.minutes, operators: [["阿米娅"], ["锡兰"]] };
    await expect.poll(readDraft).toEqual(expected);
    await page.reload();
    await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
    await expect.poll(readDraft).toEqual(expected);
    await expect(page.locator('[data-manual-editor-board] [data-room-title="控制中枢"] [data-operator-identity="阿米娅"]')).toBeVisible();
  });
}

test("annotated MAA import keeps a fifth factory, alternate candidates and inactive plans after reload", async ({ page }) => {
  const source = {
    title: "跨午夜", description: "测试说明",
    plans: [{
      name: "早班", description: "交接", period: [["22:00", "23:59"], ["00:00", "06:00"]],
      duration: 360, drones: { room: "trading", index: 1, order: "post", rule: "all" },
      groups: [{ name: "制造组", operators: ["古米", "银灰"] }],
      rooms: {
        manufacture: [{ operators: ["芬", "克洛丝"], sort: false }, { skip: true }, {},
          { candidates: ["多萝西"] }, { operators: ["制造组"], use_operator_groups: true }],
        training: [{ operatorsA: ["杜宾", "备用协助"], operatorsB: ["银灰"] }],
        recycle: [{ operators: ["芬", "克洛丝"] }], power: [],
      },
    }, { name: "晚班", rooms: {} }],
  };
  await page.goto("/manual");
  await page.getByRole("button", { name: "导入排班文件" }).click();
  await page.locator("[data-file-upload-dialog] input[type=file]").setInputFiles({
    name: "字段示例.txt", mimeType: "text/plain", buffer: Buffer.from("// 字段说明\n" + JSON.stringify(source)),
  });
  await page.getByRole("button", { name: "导入并替换草稿" }).click();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="制造站 5"]')).toBeVisible();
  await page.reload();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="制造站 5"]')).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出到 MAA" }).click();
  expect(JSON.parse(await readFile((await (await download).path())!, "utf8"))).toEqual(source);
});

test("manual scheduling previews and imports an external MAA schedule file", async ({ page }) => {
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await expect(page.locator("[data-manual-schedule-page]")).toBeVisible();

  const importedSchedule = {
    title: "外部排版",
    plans: [
      {
        name: "白班",
        period: [["08:15", "19:59"]],
        rooms: {
          control: [{ operators: ["外部测试干员"] }],
          trading: [{ product: "Originium Shard", operators: [] }],
        },
      },
      {
        name: "夜班",
        period: [["20:00", "23:59"], ["00:00", "08:14"]],
        rooms: {
          trading: [{ product: "Originium Shard", operators: ["锡兰"] }],
          manufacture: [{ product: "Battle Record", operators: [] }],
        },
      },
    ],
  };
  await expect(page.getByRole("button", { name: "导入排班文件" })).toBeVisible();
  await page.getByRole("button", { name: "导入排班文件" }).click();
  const upload = page.locator("[data-file-upload-dialog]");
  await expect(upload).toHaveAccessibleName("导入排班文件");
  const chooser = page.waitForEvent("filechooser");
  await upload.getByRole("button", { name: "选择文件", exact: true }).click();
  await (await chooser).setFiles({
    name: "external-schedule.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(importedSchedule)),
  });

  await expect(upload).toHaveCount(0);
  const preview = page.getByRole("dialog", { name: "导入这个 MAA 排班？" });
  await expect(preview).toContainText("external-schedule.json");
  await expect(preview).toContainText("干员位置：2 / 2");
  await preview.getByRole("button", { name: "导入并替换草稿" }).click();

  await expect(page.getByRole("tab", { name: /班次 1.*08:15至19:59.*11小时45分钟/ })).toBeVisible();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="控制中枢"] [data-operator-identity="外部测试干员"]')).toBeVisible();
  await expect(page.locator('[data-manual-editor-board]').getByRole("group", { name: "贸易站 1 订单", exact: true }).getByRole("button", { name: "开采协力", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('[data-manual-editor-board]').getByRole("group", { name: "制造站 1 配方", exact: true }).getByRole("button", { name: "作战记录", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("tab", { name: /班次 2.*20:00至08:14.*12小时15分钟/ }).click();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="锡兰"]')).toBeVisible();

  await page.getByRole("button", { name: "配置 Box 与布局" }).first().click();
  const setup = page.getByRole("dialog");
  await setup.getByRole("button", { name: "继续", exact: true }).click();
  await setup.getByRole("button", { name: "继续", exact: true }).click();
  await expect(setup.locator('[data-facility-group="trade"] [data-slot="setup-room-row"]').first().getByRole("button", { name: "开采协力" })).toHaveAttribute("aria-pressed", "true");
  await expect(setup.locator('[data-facility-group="factory"] [data-slot="setup-room-row"]').first().getByRole("button", { name: "作战记录" })).toHaveAttribute("aria-pressed", "true");
});

test("clearing poster dorm slot 0 preserves dorm occupants 7-20, autofill metadata, and dormLocks", async ({ page }) => {
  await page.addInitScript(() => {
    if (localStorage.getItem("arknights-infra-manual-schedule-v1")) return;
    localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify({
      version: 4,
      scheduleMode: "sequential",
      startTime: "08:00",
      activeShift: 0,
      fiammettaEnabled: false,
      externalOperatorNames: ["银灰", "能天使", "陈", "星熊", "塞雷娅", "凯尔希", "夜莺", "闪灵", "推进之王"],
      dormLocks: ["0:阿米娅", "0:凯尔希"],
      shifts: [
        {
          durationHours: 12,
          rooms: {
            dorm_1: {
              operators: ["阿米娅", "银灰", null, "陈", "星熊"],
              autofill: true,
              autofillSlots: [2],
            },
            dorm_2: {
              operators: ["塞雷娅", "凯尔希", "夜莺", "闪灵", "推进之王"],
              autofill: true,
              autofillSlots: [4],
            },
          },
        },
        { durationHours: 12, rooms: {} },
      ],
    }));
  });
  await page.goto("/manual?tab=poster");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
  const workbench = page.locator("[data-poster-workbench]");
  const poster = workbench.locator("[data-schedule-poster]");
  await expect(workbench).toBeVisible({ timeout: 30_000 });
  const dormCards = poster.locator('[data-poster-room="dorm_1"] [data-poster-shift="0"] .poster-member');
  await expect(dormCards.first()).toContainText("阿米娅");
  await dormCards.first().getByRole("button").click();
  const picker = page.getByRole("dialog");
  await picker.getByRole("button", { name: "清空", exact: true }).click();
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!);
    return {
      dorm1Ops: saved.shifts[0].rooms.dorm_1.operators,
      dorm1Autofill: saved.shifts[0].rooms.dorm_1.autofill,
      dorm1AutofillSlots: saved.shifts[0].rooms.dorm_1.autofillSlots,
      dorm2Ops: saved.shifts[0].rooms.dorm_2.operators,
      dormLocks: saved.dormLocks,
    };
  })).toEqual({
    dorm1Ops: [null, "银灰", null, "陈", "星熊"],
    dorm1Autofill: true,
    dorm1AutofillSlots: [2],
    dorm2Ops: ["塞雷娅", "凯尔希", "夜莺", "闪灵", "推进之王"],
    dormLocks: ["0:凯尔希"],
  });
});

test("single_24 result converts to a 1-shift manual draft and preserves 1 shift after reload", async ({ page }) => {
  const singleResult = {
    ...planData,
    profile: { ...planData.profile, rotation_profile: "single_24" as const },
    schedule: {
      ...planData.schedule,
      profile_key: "single_24",
      shifts: [{ ...planData.schedule.shifts[0]!, duration_hours: 24 }],
    },
  };
  await page.addInitScript(({ result, key }) => {
    const current = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    window.localStorage.setItem(key, JSON.stringify({ ...current, rotationProfile: "single_24", result }));
  }, { result: singleResult, key: SESSION_KEY_V5 });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.locator('[data-calculator-export-actions="desktop"]')
    .getByRole("button", { name: "基于当前方案编辑" }).click();
  await expect(page).toHaveURL(/\/manual$/);
  await expect(page.locator("[data-manual-shift-actions] [data-shift-tabs]").getByRole("tab")).toHaveCount(1);
  await page.reload();
  await expect(page.locator("[data-manual-shift-actions] [data-shift-tabs]").getByRole("tab")).toHaveCount(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).shifts)).toHaveLength(1);
});

test("auto_rotation result exports read-only MAA and converts to an editable timed manual draft", async ({ page }) => {
  const autoResult = updateScheduleRooms({
    ...planData,
    profile: { ...planData.profile, rotation_profile: "auto" as const },
    schedule: {
      ...planData.schedule,
      profile_key: "auto",
      rotation_mode: "auto_rotation",
      execution_complete: false,
      auto_metadata: {
        mode: "auto_rotation" as const,
        complete: false,
        fiammetta: { enabled: false },
        timing: { mode: "auto_rotation" as const, shift_hours: [16, 8] },
        constant_dorm_support: [],
      },
      shifts: planData.schedule.shifts.slice(0, 2).map((shift, index) => ({
        ...shift,
        duration_hours: index === 0 ? 16 : 8,
      })),
    },
  }, () => [contractRoom("trade_1", "trade_post", [contractSlot("阿米娅")], { product: { trade: { order: "gold" } } })]);

  await page.addInitScript(({ result, key }) => {
    const current = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    window.localStorage.setItem(key, JSON.stringify({ ...current, rotationProfile: "auto", result }));
  }, { result: autoResult, key: SESSION_KEY_V5 });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();

  let exportCalls = 0;
  let capturedExportPayload: Record<string, unknown> | null = null;
  await page.route("**/api/schedule/export", async (route) => {
    exportCalls += 1;
    capturedExportPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fallback();
  });
  const pending = page.waitForEvent("download");
  await page.locator('[data-calculator-export-actions="desktop"]')
    .getByRole("button", { name: "导出到 MAA", exact: true }).click();
  const downloaded = JSON.parse(await readFile((await (await pending).path())!, "utf8"));
  expect(exportCalls).toBe(1);
  expect(capturedExportPayload).toMatchObject({
    source_kind: "calculator",
    target_format: "maa",
    rotation_mode: "auto_rotation",
    execution_complete: false,
    profile_key: "auto",
    preserve_fresh_candidates: true,
  });
  expect(downloaded.plans).toHaveLength(2);

  await page.locator('[data-calculator-export-actions="desktop"]')
    .getByRole("button", { name: "基于当前方案编辑" }).click();
  await expect(page).toHaveURL(/\/manual$/);
  await expect(page.locator("[data-manual-shift-actions] [data-shift-tabs]").getByRole("tab")).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!);
    return { scheduleMode: saved.scheduleMode, durations: saved.shifts.map((s: { durationHours: number }) => s.durationHours) };
  })).toEqual({ scheduleMode: "period", durations: [16, 8] });
});

test("manual import -> single edit -> reload -> export keeps other annotations and supports cycle dorm locks", async ({ page }) => {
  test.setTimeout(90_000);
  await mockSignedInWebsiteSession(page);
  await page.addInitScript(() => {
    window.localStorage.setItem("riic-web-user-settings", JSON.stringify({ showMower: true }));
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "导入排班文件" }).click();
  const source = {
    title: "单格编辑测试",
    plans: [
      {
        name: "一班",
        description: "一班说明",
        period: [["08:00", "19:59"]],
        rooms: {
          control: [{ operators: ["阿米娅"] }],
          trading: [{ operators: ["巫恋"] }],
          manufacture: [
            { operators: [{ name: "芬", skill_index: 2 }], locked: true },
            { candidates: ["多萝西"] },
          ],
        },
      },
      {
        name: "二班",
        period: [["20:00", "07:59"]],
        rooms: {
          control: [{ operators: ["锡兰"] }],
          dormitory: [{ operators: ["凯尔希"], autofill: true }],
        },
      },
    ],
  };
  await page.locator("[data-file-upload-dialog] input[type=file]").setInputFiles({
    name: "edit-one.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(source)),
  });
  await page.getByRole("button", { name: "导入并替换草稿" }).click();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="制造站 1"] [data-operator-identity="芬"]')).toBeVisible();

  // 真实执行单格编辑：将班次 1 贸易站 1 的第 2 个空位填入阿米娅/但书（选已有 Box 中的干员"锡兰"）
  const trade1 = page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"]');
  await trade1.getByRole("button", { name: "空置", exact: true }).first().click();
  const slotPicker = page.getByRole("dialog");
  await expect(slotPicker).toBeVisible();
  await page.mouse.move(0, 0);
  await slotPicker.getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await slotPicker.getByLabel("搜索可选干员或基建技能").fill("锡兰");
  await slotPicker.getByRole("button", { name: /锡兰/ }).click();
  await expect(trade1.locator('[data-operator-identity="锡兰"]')).toBeVisible();

  // 切换模拟周期数为 2，并切换到二班为凯尔希设置第 2 周期（cycle=1）宿舍锁
  const moodPanel = page.locator("[data-mood-simulation]");
  await moodPanel.getByRole("combobox", { name: "周期数", exact: true }).click();
  await page.getByRole("option", { name: "2", exact: true }).click();
  await page.locator("[data-manual-shift-actions] [data-shift-tabs]").getByRole("tab", { name: /班次 2|二班/ }).click();
  await expect(page.locator("[data-dorm-lock-cycle-select]")).toBeVisible();
  await page.locator("[data-dorm-lock-cycle-select]").selectOption("1");
  await page.locator('[data-dorm-locks-bar] [data-dorm-lock-operator="凯尔希"]').click();
  await expect(page.locator("[data-draft-dorm-locks]")).toContainText("1:1:凯尔希");

  // 刷新后验证：默认恢复停留在班次 2（二班），且自动推导出 2 周期锁选项与第 2 周期宿舍锁
  await page.reload();
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("[data-dorm-lock-cycle-select]")).toBeVisible({ timeout: 15_000 });
  await page.locator("[data-dorm-lock-cycle-select]").selectOption("1");
  await expect(page.locator('[data-dorm-locks-bar] [data-dorm-lock-operator="凯尔希"]')).toHaveAttribute("aria-pressed", "true");

  // 切回班次 1 验证单格编辑与导入干员完整保留，并校验 localStorage 中的 importContext/dormLocks/version
  await page.locator("[data-manual-shift-actions] [data-shift-tabs]").getByRole("tab", { name: /班次 1|一班/ }).click();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="制造站 1"] [data-operator-identity="芬"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="锡兰"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!);
    return {
      version: saved.version,
      dormLocks: saved.dormLocks,
      description: saved.importContext?.plans?.[0]?.description,
      manu1Baseline: saved.importContext?.shift_room_baselines?.[0]?.find((r: { room_id: string }) => r.room_id === "manu_1"),
      manu2Baseline: saved.importContext?.shift_room_baselines?.[0]?.find((r: { room_id: string }) => r.room_id === "manu_2"),
    };
  })).toEqual({
    version: 4,
    dormLocks: ["1:1:凯尔希"],
    description: "一班说明",
    manu1Baseline: expect.objectContaining({ skill_indexes: [2], locked: true }),
    manu2Baseline: expect.objectContaining({ candidates: ["多萝西"] }),
  });

  // 拦截并严格校验 POST /api/schedule/export 请求载荷与导出多周期 MAA 文件
  const exportRequests: Array<Record<string, unknown>> = [];
  await page.route("**/api/schedule/export", async (route) => {
    exportRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fallback();
  });

  const maaDownloads: Array<import("@playwright/test").Download> = [];
  const collectMaaDownload = (download: import("@playwright/test").Download) => { maaDownloads.push(download); };
  page.on("download", collectMaaDownload);
  await page.getByRole("button", { name: "导出到 MAA", exact: true }).click();
  await expect.poll(() => maaDownloads.length).toBe(2);
  page.off("download", collectMaaDownload);

  expect(exportRequests[0]).toMatchObject({
    target_format: "maa",
    source_kind: "manual",
    cycles: 2,
    dorm_locks: ["1:1:凯尔希"],
  });
  expect((exportRequests[0] as { import_context?: { plans?: Array<{ description?: string }> } }).import_context?.plans?.[0]?.description).toBe("一班说明");

  const exportedCycle1 = JSON.parse(await readFile((await maaDownloads[0]!.path())!, "utf8"));
  expect(exportedCycle1.plans[0].description).toBe("一班说明");
  expect(exportedCycle1.plans[0].rooms.manufacture[1]).toEqual({ candidates: ["多萝西"] });
  expect(exportedCycle1.plans[0].rooms.trading[0].operators).toEqual(["巫恋", "锡兰"]);

  // 校验 Mower 多周期弹窗可选择第 2 周期（export_cycle = 1）并严格发送 cycles / export_cycle / dorm_locks
  const mowerDownloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出 Mower", exact: true }).click();
  await expect(page.locator("[data-mower-export-cycle]")).toBeVisible();
  await page.locator("[data-mower-export-cycle]").selectOption("1");
  await page.getByRole("dialog").getByRole("button", { name: "导出 Mower", exact: true }).click();
  await mowerDownloadPromise;
  expect(exportRequests[1]).toMatchObject({
    target_format: "mower",
    source_kind: "manual",
    cycles: 2,
    export_cycle: 1,
    dorm_locks: ["1:1:凯尔希"],
  });
});

test("empty Box manual import avoids 422 and clears legacy v3 draft guard safely", async ({ page }) => {
  await page.addInitScript(({ layout, savedAt, expiresAt }) => {
    window.localStorage.setItem("arknights-infra-calc-session-v5", JSON.stringify({
      version: 5,
      savedAt,
      expiresAt,
      presetLabel: "243",
      layout,
      operbox: [],
      sourceName: "空 Box",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: null,
      activeShift: 0,
    }));
    // 模拟 HEAD 的纯手排 v3 旧草稿（无 maaImport）
    window.localStorage.setItem("arknights-infra-manual-schedule-v1", JSON.stringify({
      version: 3,
      scheduleMode: "sequential",
      externalOperatorNames: [],
      startTime: "08:00",
      activeShift: 0,
      fiammettaEnabled: false,
      shifts: [{ durationHours: 24, rooms: { trade_1: { operators: ["阿米娅", null, null] } }, fiammettaTarget: null, droneTargetRoomId: null }],
    }));
  }, {
    layout: layout243,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
  });

  const importPayloads: Array<Record<string, unknown>> = [];
  const importStatuses: number[] = [];
  page.on("response", (response) => {
    if (response.url().includes("/api/schedule/import")) {
      importStatuses.push(response.status());
    }
  });
  await page.route("**/api/schedule/import", async (route) => {
    importPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fallback();
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator("[data-legacy-manual-draft-notice]")).toBeVisible();

  await page.getByRole("button", { name: "导入排班文件" }).click();
  await page.locator("[data-file-upload-dialog] input[type=file]").setInputFiles({
    name: "empty-box-import.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      title: "空Box导入测试",
      plans: [{ name: "全天", rooms: { control: [{ operators: ["阿米娅"] }], trading: [{ operators: ["巫恋"] }] } }],
    })),
  });
  await page.getByRole("button", { name: "导入并替换草稿" }).click();

  await expect(page.locator("[data-legacy-manual-draft-notice]")).toHaveCount(0);
  await expect(page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="巫恋"]')).toBeVisible();
  expect(importStatuses).toEqual([200]);
  expect("operbox" in (importPayloads[0] ?? {})).toBe(false);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).version)).toBe(4);
});

test("offline manual export warns without falling back to stale results or dropping local draft", async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/manual");
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  await page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"]').getByRole("button", { name: "空置" }).first().click();
  await page.getByRole("dialog").getByRole("tablist", { name: "工作房间" }).getByRole("tab", { name: "全部", exact: true }).click();
  await page.getByRole("dialog").getByLabel("搜索可选干员或基建技能").fill("阿米娅");
  await page.getByRole("dialog").getByRole("button", { name: /阿米娅/ }).click();
  await expect(page.locator('[data-manual-editor-board] [data-room-title="贸易站 1"] [data-operator-identity="阿米娅"]')).toBeVisible();

  await context.setOffline(true);
  await page.route("**/api/schedule/export", (route) => route.abort("internetdisconnected"));
  await page.getByRole("button", { name: "导出到 MAA", exact: true }).click();
  await expect(page.getByText("当前处于离线状态，无法导出排班文件，请联网后重试")).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).shifts[0].rooms.trade_1.operators[0])).toBe("阿米娅");
});

test("P0 local lossless preserves assets when legacy result is rejected and guards incompatible manual draft", async ({ page }) => {
  await page.addInitScript(({ layout, operbox, savedAt, expiresAt }) => {
    if (window.sessionStorage.getItem("p0-local-legacy-seeded") === "1") return;
    window.sessionStorage.setItem("p0-local-legacy-seeded", "1");
    window.localStorage.setItem("arknights-infra-calc-session-v5", JSON.stringify({
      version: 5,
      savedAt,
      expiresAt,
      presetLabel: "243",
      layout,
      operbox,
      sourceName: "P0 无损测试 Box",
      boxSource: "sample",
      layoutDirty: true,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: { maa: { title: "legacy", plans: [] }, rotation: { profile: "abc_12_6_6", shifts: [] } },
      activeShift: 0,
    }));
  }, {
    layout: layout243,
    operbox: operators,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.getByText("自动排班旧结果已不兼容当前版本，您的 Box 与基建布局已完整保留，请点击重新计算")).toBeVisible();
  const preservedSession = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), SESSION_KEY_V5);
  expect(preservedSession.operbox).toEqual(operators);
  expect(preservedSession.layout.template).toBe("243");
  expect(preservedSession.result).toBeNull();

  const legacyV2Raw = JSON.stringify({
    version: 2,
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: [{ durationHours: 9, rooms: { trade_1: { operators: ["阿米娅", null, null] } } }],
  });
  await page.evaluate((raw) => {
    localStorage.setItem("arknights-infra-manual-schedule-v1", raw);
  }, legacyV2Raw);

  await page.evaluate((result) => {
    const key = "arknights-infra-calc-session-v5";
    const s = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...s, result }));
  }, planData);
  await page.reload();
  await page.locator('[data-calculator-export-actions="desktop"]')
    .getByRole("button", { name: "基于当前方案编辑" }).click();
  const replaceDialog = page.locator("[data-manual-draft-replace-dialog]");
  await expect(replaceDialog).toContainText("当前本地保存的是与新版本不兼容的旧版手排草稿");
  await replaceDialog.getByRole("button", { name: "保留现有草稿" }).click();
  expect(await page.evaluate(() => localStorage.getItem("arknights-infra-manual-schedule-v1"))).toBe(legacyV2Raw);

  await page.goto("/manual");
  await expect(page.locator("[data-legacy-manual-draft-notice]")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("arknights-infra-manual-schedule-v1"))).toBe(legacyV2Raw);

  // HEAD 的纯手排 v3 旧草稿（无 maaImport）同样被判为不兼容且不静默修改/覆写
  const legacyHeadV3Raw = JSON.stringify({
    version: 3,
    scheduleMode: "sequential",
    externalOperatorNames: [],
    startTime: "08:00",
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: [{ durationHours: 24, rooms: { trade_1: { operators: ["未持有干员", null, null] } }, fiammettaTarget: null, droneTargetRoomId: null }],
  });
  await page.evaluate((raw) => {
    localStorage.setItem("arknights-infra-manual-schedule-v1", raw);
  }, legacyHeadV3Raw);
  await page.reload();
  await expect(page.locator("[data-legacy-manual-draft-notice]")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("arknights-infra-manual-schedule-v1"))).toBe(legacyHeadV3Raw);

  await page.locator("[data-confirm-clear-legacy-draft]").click();
  await expect(page.locator("[data-legacy-manual-draft-notice]")).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("arknights-infra-manual-schedule-v1")!).version)).toBe(4);
});

test("P0 cloud resultStatus legacy_recalculation_required preserves assets and stops task polling without failing", async ({ page }) => {
  await page.addInitScript((key) => {
    if (window.sessionStorage.getItem("p0-cloud-fresh-cleared") === "1") return;
    window.sessionStorage.setItem("p0-cloud-fresh-cleared", "1");
    window.localStorage.removeItem(key);
  }, SESSION_KEY_V5);
  await mockApis(page, { taskQueueEnabled: true });
  await mockSignedInWebsiteSession(page);
  await page.route("**/api/account/data-consent", (route) => route.fulfill({
    json: {
      success: true,
      requestId,
      data: { current: true, cloudSyncEnabled: true, termsVersion: "1", privacyVersion: "1", acceptedAt: new Date().toISOString(), revokedAt: null },
    },
  }));
  await page.route("**/api/workspace", (route) => route.fulfill({
    json: {
      success: true,
      requestId,
      data: {
        exists: true,
        revision: 2,
        updatedAt: new Date().toISOString(),
        syncedAt: new Date().toISOString(),
        resultStatus: "legacy_recalculation_required",
        state: {
          presetLabel: "243",
          layout: layout243,
          sourceName: "云端保留 Box",
          boxSource: "maa",
          layoutDirty: false,
          layoutSource: "local",
          localLayoutBackup: null,
          rotationProfile: "abc_12_6_6",
          fiammettaEnabled: false,
          activeShift: 0,
        },
        operbox: operators,
        result: null,
        revisions: [],
      },
    },
  }));
  await page.route("**/api/tasks", (route) => route.fulfill({
    json: { success: true, requestId, data: { status: "pending", taskId: "legacy-task-1" } },
  }));
  let pollCount = 0;
  await page.route("**/api/tasks/legacy-task-1", (route) => {
    pollCount += 1;
    return route.fulfill({
      json: {
        success: true,
        requestId,
        data: { status: "done", taskId: "legacy-task-1", result: null, resultStatus: "legacy_recalculation_required" },
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(page.getByText("自动排班旧结果已不兼容当前版本，您的 Box 与基建布局已完整保留，请点击重新计算")).toBeVisible();
  expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).operbox, SESSION_KEY_V5)).toEqual(operators);

  await page.getByRole("button", { name: "生成排班", exact: true }).click();
  await expect.poll(() => pollCount).toBe(1);
  await page.waitForTimeout(400);
  expect(pollCount).toBe(1);
  await expect(page.getByText("自动排班旧结果已不兼容当前版本，您的 Box 与基建布局已完整保留，请点击重新计算")).toBeVisible();
});
