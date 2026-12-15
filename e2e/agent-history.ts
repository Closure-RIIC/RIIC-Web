import { expect, type Page } from "@playwright/test";

export async function openAgent(page: Page) {
  await page.goto("/agent");
  // The Vite dev server still transforms lazy modules after navigation.
  // Only initial hydration gets this allowance, never later interactions.
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible({ timeout: 25_000 });
}

export async function openAgentHistory(page: Page, title: string) {
  await expect(page.locator('[data-workbench-hydrated="true"]')).toBeVisible();
  const toggle = page.locator("[data-agent-history-toggle]");
  if ((page.viewportSize()?.width ?? 1280) < 768 && !await toggle.isVisible()) {
    await page.getByRole("button", { name: /^(切换侧边栏|切換側邊欄|Toggle Sidebar)$/i, exact: true }).click();
  }
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  await page.locator("[data-agent-history]").getByRole("link", { name: title, exact: true }).click();
}
