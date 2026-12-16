import "@tanstack/react-start/server-only";

import { createClient, STORAGE_DID_KEY } from "skland-kit";
import type { GachaHistory, GachaRecord } from "@riic/arknights-domain/gacha-history";
import { mergeGachaRecords, parseGachaRecord } from "@riic/arknights-domain/gacha-history";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { recentSklandOAuth } from "@riic/platform-server/skland/recent-oauth";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import type { SklandSessionPayload } from "@riic/platform-server/skland/session";
import { classifySklandUpstreamError } from "@riic/platform-server/skland/upstream-error";

const BINDING_ORIGIN = "https://binding-api-account-prod.hypergryph.com";
const GAME_ORIGIN = "https://ak.hypergryph.com";
const APP_CODE = "be36d44aa36bfb5b";
type Role = { uid: string; nickname: string; token: string; cookie: string };
type SklandGachaRole = { uid: string; nickname: string; session: SklandSessionPayload };

export class GachaServiceError extends Error {}
export function publicGachaError(error: unknown) {
  return error instanceof GachaServiceError ? new PublicApiError("AIC-SYS-5000", { message: error.message }) : error;
}

function gachaAuthExpired() {
  return new PublicApiError("AIC-AUTH-2008", { message: "森空岛登录缺少寻访所需的授权或授权已失效，请前往森空岛重新登录。" });
}

export async function resolveGachaRole(owner: string, uid: string, accountId?: string): Promise<SklandGachaRole> {
  const store = await readSklandAccountStore(owner);
  const active = activeSklandAccount(store);
  const account = accountId !== undefined
    ? store.accounts.find((entry) => entry.accountId === accountId)
    : active?.roles.some((role) => role.uid === uid)
      ? active
      : store.accounts.find((entry) => entry.roles.some((role) => role.uid === uid));
  if (!store.accounts.length || (accountId !== undefined && !account)) throw gachaAuthExpired();
  const role = account?.roles.find((entry) => entry.uid === uid);
  if (!account || !role) throw new PublicApiError("AIC-REQ-1001", { message: "当前森空岛登录未包含所选角色，请切换到对应账号。" });
  return { uid, nickname: role.nickname, session: account.session };
}

async function jsonRequest(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000), cache: "no-store", redirect: "error" });
  if (response.status === 401) throw gachaAuthExpired();
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== "object" || Array.isArray(body)) throw new GachaServiceError("鹰角账号服务暂不可用，请稍后重试。");
  const result = body as Record<string, unknown>;
  if (result.reason === "UN_LOGIN" || result.reason === "MissingCookie" || result.status === 401 || result.code === 401) throw gachaAuthExpired();
  if (typeof result.status === "number" && result.status !== 0) throw new GachaServiceError("鹰角账号授权失败，请稍后重试。");
  if (typeof result.code === "number" && result.code !== 0) throw new GachaServiceError("鹰角账号授权失败，请稍后重试。");
  return result;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function post(url: string, body: Record<string, unknown>) {
  return jsonRequest(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export async function getGachaRoleToken(owner: string, selectedRole: SklandGachaRole): Promise<string> {
  const { uid } = selectedRole;
  const { session } = selectedRole;
  const accountToken = session.accountOAuthToken ?? recentSklandOAuth.get(owner, session.cred);
  if (!accountToken) throw gachaAuthExpired();
  const client = createClient({ timeout: 20_000 });
  await client.storage.setItem(STORAGE_DID_KEY, session.dId);
  const grant = object(await client.collections.hypergryph.grantAuthorizeCode(accountToken, { appCode: APP_CODE, type: 1 }).catch((error: unknown) => {
    if (classifySklandUpstreamError(error) === "AUTH_EXPIRED") throw gachaAuthExpired();
    throw error;
  }));
  const oauthToken = String(grant.token ?? "");
  if (!oauthToken) throw gachaAuthExpired();
  const query = new URLSearchParams({ token: oauthToken, appCode: "arknights" });
  const binding = object((await jsonRequest(`${BINDING_ORIGIN}/account/binding/v1/binding_list?${query}`)).data);
  const apps = Array.isArray(binding.list) ? binding.list : [];
  const entries = apps.flatMap((app) => {
    const row = object(app);
    return String(row.appCode ?? "").toLowerCase().includes("arknights") && Array.isArray(row.bindingList) ? row.bindingList : [];
  });
  if (!entries.some((entry) => String(object(entry).uid ?? "") === uid)) {
    throw new PublicApiError("AIC-REQ-1001", { message: "鹰角账号未绑定所选明日方舟角色，请切换到对应账号。" });
  }

  const tokenData = object((await post(`${BINDING_ORIGIN}/account/binding/v1/u8_token_by_uid`, { uid, token: oauthToken })).data);
  const token = String(tokenData.token ?? "");
  if (!token) throw gachaAuthExpired();
  return token;
}

async function exchangeRole(owner: string, selected: SklandGachaRole): Promise<Role> {
  const { uid, nickname } = selected;
  const token = await getGachaRoleToken(owner, selected);
  const login = await fetch(`${GAME_ORIGIN}/user/api/role/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, source_from: "", share_type: "", share_by: "" }),
    signal: AbortSignal.timeout(20_000), cache: "no-store", redirect: "error",
  });
  if (login.status === 401) throw gachaAuthExpired();
  if (!login.ok) throw new GachaServiceError("明日方舟用户中心暂不可用，请稍后重试。");
  const cookie = login.headers.get("set-cookie")?.match(/(?:^|[,;]\s*)ak-user-center=([^;,]+)/)?.[1] ?? "";
  if (!cookie) throw gachaAuthExpired();
  return { uid, nickname, token, cookie };
}

async function historyPage(role: Role, category: string, pos?: string, gachaTs?: string) {
  const query = new URLSearchParams({ uid: role.uid, category, size: "50" });
  if (pos !== undefined && gachaTs !== undefined) { query.set("pos", pos); query.set("gachaTs", gachaTs); }
  const response = await jsonRequest(`${GAME_ORIGIN}/user/api/inquiry/gacha/history?${query}`, {
    headers: { "x-role-token": role.token, Cookie: `ak-user-center=${role.cookie}`, Referer: `${GAME_ORIGIN}/` },
  });
  return object(response.data);
}

export async function fetchGachaHistoryFromSkland(owner: string, selectedRole: SklandGachaRole): Promise<GachaHistory> {
  const role = await exchangeRole(owner, selectedRole);
  const response = await jsonRequest(`${GAME_ORIGIN}/user/api/inquiry/gacha/cate?${new URLSearchParams({ uid: role.uid })}`, {
    headers: { "x-role-token": role.token, Cookie: `ak-user-center=${role.cookie}`, Referer: `${GAME_ORIGIN}/` },
  });
  const data = response.data;
  const categories = (Array.isArray(data) ? data : Array.isArray(object(data).list) ? object(data).list as unknown[] : [])
    .map(object).map((item) => String(item.id ?? "")).filter((id) => id && id.length < 100).slice(0, 30);
  if (!categories.length) throw new GachaServiceError("寻访接口没有返回卡池分类。");
  let records: GachaRecord[] = [];
  const warnings: string[] = [];
  for (const category of categories) {
    try {
      let cursor: string | undefined;
      let pos: string | undefined;
      for (let page = 0; page < 30; page += 1) {
        const data = await historyPage(role, category, pos, cursor);
        const list = Array.isArray(data.list) ? data.list : [];
        if (!list.length) break;
        records = mergeGachaRecords(records, list.map((row) => parseGachaRecord(row, category)).filter((row): row is GachaRecord => row !== null));
        if (data.hasMore !== true) break;
        const last = object(list[list.length - 1]);
        const nextCursor = String(last.gachaTs ?? "");
        const nextPos = String(last.pos ?? "");
        if (!nextCursor || (nextCursor === cursor && nextPos === pos)) break;
        cursor = nextCursor; pos = nextPos;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } catch (error) {
      if (error instanceof PublicApiError && error.code === "AIC-AUTH-2008") throw error;
      warnings.push(`${category} 读取失败，可稍后刷新补齐。`);
    }
  }
  if (!records.length && warnings.length) throw new GachaServiceError("寻访记录读取失败，请稍后重试。");
  return { uid: role.uid, nickname: role.nickname, records, warnings, fetchedAt: new Date().toISOString() };
}
