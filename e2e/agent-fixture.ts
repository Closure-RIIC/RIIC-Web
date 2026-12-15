import type { Page } from "@playwright/test";

const requestId = "11111111-1111-4111-8111-111111111111";
const ok = (data: unknown) => ({ json: { success: true, data, requestId } });

/** Host endpoints only. Each scenario owns its chat, cloud and solve responses. */
export async function mockAgentHost(page: Page, { userId, cloud }: { userId: string; cloud: boolean }) {
  await page.addInitScript(() => {
    localStorage.setItem("arknights-infra-calc-onboarding-opened-v1", "1");
    // A page-exit beacon can outlive Playwright routing. Use the client's
    // normal cooldown to keep synthetic activity out of server telemetry.
    localStorage.setItem("riic-telemetry-cooldown-v1", String(Date.now() + 300_000));

    // SSR cannot see the mocked session. Revalidate via normal focus once
    // the workbench has hydrated and its event handlers have attached.
    const observer = new MutationObserver(refresh);
    function refresh() {
      if (!document.querySelector('[data-workbench-hydrated="true"]')) return;
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => window.dispatchEvent(new Event("focus"))));
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-workbench-hydrated"] });
    refresh();
  });
  await page.route("**/api/auth/get-session", route => route.fulfill({ json: {
    user: { id: userId, name: "博士", email: userId + "@example.test" },
    session: { expiresAt: "2099-01-01T00:00:00Z" },
  } }));
  await page.route("**/api/account/feature-access", route => route.fulfill({ json: { agent: true, billing: true } }));
  await page.route("**/api/account/data-consent", route => route.fulfill(ok({ current: cloud, cloudSyncEnabled: cloud })));
  await page.route("**/api/workspace", route => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill(ok({
      exists: false, revision: 0, state: null, operbox: null, result: null,
      resultStatus: "none", updatedAt: null, syncedAt: null, revisions: [],
    }));
  });
  await page.route("**/api/billing", route => route.fulfill(ok({ wallet: { totalPoints: 1234 } })));
  await page.route("**/api/referral", route => route.fulfill(ok(null)));
  await page.route("**/api/releases*", route => route.fulfill(ok({ environment: "local", releases: [] })));
  const message = "当前未开放森空岛登录，可使用 MAA 导入。";
  await page.route("**/api/readiness", route => route.fulfill(ok({
    status: "ready", plannerReady: true, features: { debugTools: false, rateLimit: false },
    taskQueue: { enabled: false, ready: false, releaseMatched: false }, skland: { available: false, message },
  })));
  await page.route(/\/api\/skland\/accounts(?:[/?]|$)/, route => route.fulfill(ok({
    authenticated: false, configured: false, accounts: [], activeAccountId: null, disabledReason: message,
    authMethods: { qr: true, credential: true }, bindingCount: 0,
    bindingSummary: { totalCount: 0, activeCount: 0, renewalDueCount: 0, nextExpiresAt: null, latestExpiredAt: null },
  })));
  await page.route("**/api/sample-operbox", route => route.fulfill(ok({
    sourceName: "243 全精二示例",
    operbox: [{ id: "char_002_amiya", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 }],
  })));
  await page.addLocatorHandler(page.getByRole("dialog", { name: /^(排班已生成|Schedule generated)$/ }), async dialog => {
    await dialog.locator('[data-slot="dialog-footer"]').getByRole("button", { name: /^(关闭|關閉|Dismiss)$/ }).click();
  });
}
