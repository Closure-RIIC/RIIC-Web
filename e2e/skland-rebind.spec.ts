import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";

const credential = "fixture-cred,fixture-token";
const rebindToken = "fixture-rebind-token";
const scanId = "fixture-scan";
const accountId = "fixture-account";
const role = { uid: "10001", roleId: "10002", serverId: "1", nickname: "换绑测试员", serverName: "官服", isDefault: true };
const attempts: unknown[] = [];
let scans = 0;
let linked = false;

// Exercise both real proxies against a loopback platform with synthetic accounts.
const platform = createServer(async (req, res) => {
  const path = req.url?.split("?")[0];
  const requestId = crypto.randomUUID();
  res.setHeader("Content-Type", "application/json");
  const ok = (data: unknown) => res.end(JSON.stringify({ success: true, data, requestId }));
  if (path === "/api/auth/get-session") {
    return res.end(JSON.stringify({
      user: { id: "user-b", name: "博士", email: "b@example.invalid" },
      session: { expiresAt: new Date(Date.now() + 3_600_000) },
    }));
  }
  if (path === "/api/skland/accounts") {
    return ok({ configured: true, authenticated: false, accounts: [], activeAccountId: null, bindingCount: 0 });
  }
  if (path === "/api/endfield/skland/accounts") {
    return ok({ ownerKey: "user-b", accounts: linked ? [{ id: accountId, label: role.nickname, source: "endfield" }] : [] });
  }
  if (path === "/api/endfield/skland/qr") {
    scans++;
    return ok({ scanId, scanUrl: "https://example.invalid/scan", expiresInSeconds: 120 });
  }
  if (path === "/api/skland/auth/credential" || path === "/api/endfield/skland/qr-status") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    attempts.push(body);
    if (body.forceRebind === true && body.rebindToken === rebindToken && body.scanId === scanId) {
      linked = true;
      return ok({ status: "authenticated", accountId, roles: [role], reassigned: true });
    }
    const details = { kind: "skland_binding_conflict", canForceRebind: true, rebindToken, expiresAt: Date.now() + 120_000 };
    const error = { code: "AIC-AUTH-2006", message: "这个森空岛账号已经绑定到其他网站账号。", retryable: false, details };
    return res.writeHead(409).end(JSON.stringify({ success: false, error, requestId }));
  }
  if (path === "/api/endfield/skland/sync" && linked) {
    return ok({ snapshot: {
      game: "endfield", role: { roleId: role.roleId, name: role.nickname, serverName: role.serverName, level: 1 },
      characters: [], rooms: [], fetchedAt: Date.now(),
    } });
  }
  const error = { code: "AIC-AUTH-2007", message: "Not found", retryable: false };
  res.writeHead(404).end(JSON.stringify({ success: false, error, requestId }));
});

test.beforeEach(async ({ context }) => {
  attempts.length = 0;
  scans = 0;
  linked = false;
  platform.listen(16343, "127.0.0.1");
  await once(platform, "listening");
  await context.route(/\/api\/(referral|releases|telemetry)\b/, route => route.abort("blockedbyclient"));
  await context.addCookies([{ name: "better-auth.session_token", value: "fixture", url: "http://127.0.0.1" }]);
});

test.afterEach(async () => {
  platform.close();
  await once(platform, "close");
});

test("方舟取消换绑不重发，凭证和令牌不写入浏览器存储", async ({ page }) => {
  await page.goto("http://127.0.0.1:16341/skland");
  await page.getByRole("tab", { name: "凭证导入" }).click();
  const input = page.locator("[data-skland-credential-input]");
  await input.fill(credential);
  const consent = page.getByRole("tabpanel").getByRole("checkbox");
  await consent.first().check();
  await consent.last().check();
  await page.locator("[data-skland-credential-submit]").click();
  const dialog = page.locator("[data-skland-force-rebind-dialog]");
  await expect(dialog).toContainText("积分等信息无法继承");
  await expect(input).toHaveValue("");
  const readStorage = () => page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  const pending = await readStorage();
  await dialog.locator("[data-skland-force-rebind-cancel]").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/AIC-AUTH-2006/)).toBeVisible();
  const storage = pending + await readStorage();
  for (const secret of [...credential.split(","), rebindToken]) expect(storage).not.toContain(secret);
  expect(attempts).toEqual([{ credential, consent: expect.objectContaining({ termsAccepted: true, privacyAccepted: true }) }]);
});

test("终末地扫码冲突须确认，沿用同一次扫码完成换绑", async ({ page }) => {
  await page.goto("http://127.0.0.1:16342/skland");
  const consent = page.getByRole("tabpanel").getByRole("checkbox");
  await consent.first().check();
  const poll = page.waitForResponse("**/api/skland/qr-status");
  await consent.last().check();
  expect((await poll).status()).toBe(409);
  const dialog = page.locator("[data-skland-force-rebind-dialog]");
  await expect(dialog).toContainText("积分等信息无法继承");
  expect(attempts).toEqual([{ scanId }]);
  await dialog.locator("[data-skland-force-rebind-confirm]").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { name: "同步完成" })).toBeVisible();
  await page.getByRole("button", { name: "关闭同步明细" }).click();
  await expect(page.getByRole("combobox", { name: "森空岛账号" })).toHaveValue(role.nickname);
  expect(scans).toBe(1);
  expect(attempts).toEqual([{ scanId }, { scanId, forceRebind: true, rebindToken }]);
});
