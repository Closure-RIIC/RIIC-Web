import { getCookies } from "../request-context";
import { isCurrentPolicyConsent } from "@riic/platform/legal-policy";
import { EndfieldDataError } from "@riic/endfield-skland/model";
import { assertSameOrigin, createRequestId, enforceRateLimit, PublicApiError, readJsonBody, requestClientIp, successResponse } from "../api-contract";
import { requireWebsiteSession } from "../auth/authorization";
import { setResponseCookie } from "../response-cookies";
import { bindSklandAccount, getOwnedSklandBindings } from "./bindings";
import { parseSklandCredential, SklandCredentialFormatError } from "./credential";
import { consumeEndfieldScan, endfieldScanCompletionSignal, endfieldCredential, endfieldRoles, endfieldSync, EndfieldRoleUnavailableError, invalidateEndfieldSnapshots, pollEndfieldScan, startEndfieldScan } from "./endfield-adapter";
import { enforceSklandPollRateLimit } from "./poll-rate-limit";
import { assertSklandAvailable, clearSklandCookies, enforceForceRebindRateLimit, parseForceRebindInput, readSklandAccountStore, sklandCookieOptions, sklandErrorResponse } from "./http";
import { hasSklandCredentialChanged, mergeSklandCredential, sealOwnedSklandAccount, websiteUserOwnerTag, sklandAccountCookieName, sklandBindingKey, SklandAccountLimitError, type SklandStoredAccount } from "./session";
import { endfieldCookieName, readEndfieldAccounts, upsertEndfieldAccount } from "./endfield-accounts";
export { ENDFIELD_SKLAND_COOKIE } from "./endfield-accounts";

class EndfieldRoleNotFoundApiError extends PublicApiError {
  override readonly status = 404;

  constructor(message: string, cause: unknown) {
    super("AIC-BOX-1101", { message, cause });
  }
}

function parseForceFlag(body: Record<string, unknown> | null): boolean {
  if (body?.force !== undefined && typeof body.force !== "boolean") throw new PublicApiError("AIC-REQ-1001");
  return body?.force === true;
}

function enforceEndfieldUpstreamLimit(owner: string, ip: string, force: boolean): void {
  if (force) {
    // Dedicated burst + 10-minute caps for forced refreshes; never drains normal force=false quota.
    // Enforce per-owner caps before shared IP caps so one noisy owner never drains shared IP buckets.
    enforceRateLimit("endfield-skland-force", owner, 6, 60_000);
    enforceRateLimit("endfield-skland-force-window", owner, 15, 10 * 60_000);
    enforceRateLimit("endfield-skland-force-ip", ip, 18, 60_000);
    enforceRateLimit("endfield-skland-force-ip-window", ip, 45, 10 * 60_000);
    return;
  }
  enforceRateLimit("endfield-skland-account", owner, 30, 10 * 60_000);
  enforceRateLimit("endfield-skland-ip", ip, 90, 10 * 60_000);
}

function writeAccount(response: Response, request: Request, account: SklandStoredAccount, owner: string, direct: boolean) {
  setResponseCookie(
    response,
    direct ? endfieldCookieName(account.accountId) : sklandAccountCookieName(account.accountId),
    sealOwnedSklandAccount(account, websiteUserOwnerTag(owner)),
    sklandCookieOptions(request, Math.max(1, Math.ceil((account.session.expiresAt - Date.now()) / 1000))),
  );
}

async function resolveOwnedDirectAccounts(
  owner: string,
  rawDirectAccounts: SklandStoredAccount[],
  staleCookieNames: string[],
): Promise<{ owned: SklandStoredAccount[]; ownedBindingKeys: ReadonlySet<string> }> {
  const { ownedBindingKeys } = await getOwnedSklandBindings(owner);
  const owned: SklandStoredAccount[] = [];
  for (const account of rawDirectAccounts) {
    if (ownedBindingKeys.has(sklandBindingKey(account.session.userId))) {
      owned.push(account);
    } else {
      staleCookieNames.push(endfieldCookieName(account.accountId));
    }
  }
  return { owned, ownedBindingKeys };
}

async function resolveTargetAccount(
  owner: string,
  accountId: string,
  ownedDirectAccounts: SklandStoredAccount[],
  ownedBindingKeys: ReadonlySet<string>,
  staleCookieNames: string[],
): Promise<{ account: SklandStoredAccount; direct: boolean }> {
  const direct = ownedDirectAccounts.find(item => item.accountId === accountId);
  if (direct) return { account: direct, direct: true };
  const store = await readSklandAccountStore(owner, undefined, { ownedBindingKeys });
  staleCookieNames.push(...store.staleCookieNames);
  const shared = store.accounts.find(item => item.accountId === accountId);
  if (!shared) throw new PublicApiError("AIC-AUTH-2001");
  return { account: shared, direct: false };
}

async function handle(request: Request, action: string) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  const route = `/api/endfield/skland/${action}`;
  const staleCookieNames: string[] = [];
  try {
    assertSklandAvailable(request);
    const website = await requireWebsiteSession(request);
    const owner = website.user.id;
    const ip = requestClientIp(request);
    if (request.method === "POST") {
      if (!request.headers.get("origin")) throw new PublicApiError("AIC-AUTH-2002");
      assertSameOrigin(request);
    }
    if (request.method === "GET" && action === "accounts") {
      // Focus/refresh checks only inspect local login cookies and DB ownership; keep their budget
      // separate from requests that contact Skland.
      enforceRateLimit("endfield-skland-status", owner, 120, 10 * 60_000);
      enforceRateLimit("endfield-skland-status-ip", ip, 300, 10 * 60_000);
      const rawDirectAccounts = readEndfieldAccounts(getCookies(), owner);
      const { owned, ownedBindingKeys } = await resolveOwnedDirectAccounts(owner, rawDirectAccounts, staleCookieNames);
      const store = await readSklandAccountStore(owner, undefined, { ownedBindingKeys });
      staleCookieNames.push(...store.staleCookieNames);
      const response = successResponse({
        ownerKey: websiteUserOwnerTag(owner),
        accounts: [
          ...owned.map(account => ({ id: account.accountId, label: account.roles[0]?.nickname || "", source: "endfield" })),
          ...store.accounts.filter(account => !owned.some(item => item.session.userId === account.session.userId)).map(account => ({
            id: account.accountId, label: account.roles[0]?.nickname || "", source: "arknights",
          })),
        ],
      }, requestId);
      clearSklandCookies(response, request, staleCookieNames);
      return response;
    }
    if (request.method !== "POST" || !["credential", "roles", "sync", "disconnect", "qr", "qr-status"].includes(action)) {
      return Response.json({ error: { message: "Not found" } }, { status: 404 });
    }
    if (action === "qr-status") enforceSklandPollRateLimit(owner, ip);
    else if (action !== "qr" && action !== "sync" && action !== "roles") {
      enforceRateLimit("endfield-skland-account", owner, 30, 10 * 60_000);
      enforceRateLimit("endfield-skland-ip", ip, 90, 10 * 60_000);
    }
    const rawDirectAccounts = readEndfieldAccounts(getCookies(), owner);
    const body = await readJsonBody(request, 16 * 1024) as Record<string, unknown> | null;
    if (action === "qr") {
      if (!isCurrentPolicyConsent(body?.consent)) throw new PublicApiError("AIC-AUTH-2005");
      return successResponse(await startEndfieldScan(owner, ip, body.consent), requestId);
    }
    if (action === "qr-status") {
      if (typeof body?.scanId !== "string" || !body.scanId.trim() || body.scanId.length > 256) throw new PublicApiError("AIC-REQ-1001");
      const { forceRebind, rebindToken } = parseForceRebindInput(body);
      if (forceRebind) enforceForceRebindRateLimit(owner, ip);
      const scanId = body.scanId.trim();
      const authenticated = await pollEndfieldScan(scanId, owner, request.signal);
      if (!("session" in authenticated) || !authenticated.session) {
        if (forceRebind) throw new PublicApiError("AIC-AUTH-2001", { message: "二维码已失效，请重新生成二维码。" });
        return successResponse({ status: authenticated.status, processing: authenticated.processing }, requestId);
      }
      const completionSignal = endfieldScanCompletionSignal(scanId, owner, request.signal);
      completionSignal.throwIfAborted();
      const { owned } = await resolveOwnedDirectAccounts(owner, rawDirectAccounts, staleCookieNames);
      const account = upsertEndfieldAccount(owned, authenticated.session, authenticated.result);
      const bound = await bindSklandAccount(owner, authenticated.session.userId, authenticated.session.policyConsent, {
        forceRebind,
        rebindToken,
        authMethod: "qr",
        appSurface: "endfield",
        scanId,
        arknightsRoleUids: authenticated.arknightsRoleUids,
      });
      completionSignal.throwIfAborted();
      const response = successResponse({
        status: "authenticated",
        accountId: account.accountId,
        roles: authenticated.result,
        ...(bound.reassigned ? { reassigned: true } : {}),
      }, requestId);
      endfieldScanCompletionSignal(scanId, owner, completionSignal).throwIfAborted();
      writeAccount(response, request, account, owner, true);
      clearSklandCookies(response, request, staleCookieNames);
      consumeEndfieldScan(scanId, owner);
      return response;
    }
    if (action === "disconnect") {
      const account = rawDirectAccounts.find(item => item.accountId === body?.accountId);
      if (!account) throw new PublicApiError("AIC-AUTH-2001");
      invalidateEndfieldSnapshots(owner);
      const response = successResponse({ disconnected: true }, requestId);
      clearSklandCookies(response, request, [endfieldCookieName(account.accountId)]);
      return response;
    }
    if (action === "credential") {
      if (!isCurrentPolicyConsent(body?.consent)) throw new PublicApiError("AIC-AUTH-2005");
      const { forceRebind, rebindToken } = parseForceRebindInput(body);
      if (forceRebind) enforceForceRebindRateLimit(owner, ip);
      let credential;
      try { credential = parseSklandCredential(body?.credential); }
      catch (error) {
        if (error instanceof SklandCredentialFormatError) throw new PublicApiError("AIC-AUTH-2010");
        throw error;
      }
      const authenticated = await endfieldCredential(credential, { ...body.consent, acceptedAt: Date.now() });
      request.signal.throwIfAborted();
      const { owned } = await resolveOwnedDirectAccounts(owner, rawDirectAccounts, staleCookieNames);
      const account = upsertEndfieldAccount(owned, authenticated.session, authenticated.result);
      // Same ownership rule as the existing Arknights connection.
      const bound = await bindSklandAccount(owner, authenticated.session.userId, authenticated.session.policyConsent, {
        forceRebind,
        rebindToken,
        authMethod: "credential",
        appSurface: "endfield",
        arknightsRoleUids: authenticated.arknightsRoleUids,
      });
      request.signal.throwIfAborted();
      const response = successResponse({
        accountId: account.accountId,
        roles: authenticated.result,
        ...(bound.reassigned ? { reassigned: true } : {}),
      }, requestId);
      writeAccount(response, request, account, owner, true);
      clearSklandCookies(response, request, staleCookieNames);
      return response;
    }
    const { owned, ownedBindingKeys } = await resolveOwnedDirectAccounts(owner, rawDirectAccounts, staleCookieNames);
    if (action === "sync") {
      if (typeof body?.roleId !== "string" || typeof body.serverId !== "string"
        || !body.roleId || !body.serverId || body.roleId.length > 128 || body.serverId.length > 128) throw new PublicApiError("AIC-REQ-1001");
      const force = parseForceFlag(body);
      enforceEndfieldUpstreamLimit(owner, ip, force);
      const accountId = typeof body.accountId === "string" ? body.accountId : "";
      const { account, direct } = await resolveTargetAccount(owner, accountId, owned, ownedBindingKeys, staleCookieNames);
      const loaded = await endfieldSync(account.session, { roleId: body.roleId, serverId: body.serverId }, { userId: owner, accountId, force });
      const response = successResponse({ snapshot: loaded.result }, requestId);
      // Emit Set-Cookie only when refreshed credential fields actually changed so unchanged
      // requests and cache hits cannot race Arknights selectedUid writes on shared cookies.
      if (hasSklandCredentialChanged(account.session, loaded.session)) {
        writeAccount(response, request, { ...account, session: mergeSklandCredential(account.session, loaded.session) }, owner, direct);
      }
      clearSklandCookies(response, request, staleCookieNames);
      return response;
    }
    const force = parseForceFlag(body);
    enforceEndfieldUpstreamLimit(owner, ip, force);
    const accountId = typeof body?.accountId === "string" ? body.accountId : "";
    const { account, direct } = await resolveTargetAccount(owner, accountId, owned, ownedBindingKeys, staleCookieNames);
    const loaded = await endfieldRoles(account.session);
    const response = successResponse({ accountId, roles: loaded.result }, requestId);
    if (hasSklandCredentialChanged(account.session, loaded.session)) {
      writeAccount(response, request, { ...account, session: mergeSklandCredential(account.session, loaded.session) }, owner, direct);
    }
    clearSklandCookies(response, request, staleCookieNames);
    return response;
  } catch (error) {
    const safe = error instanceof EndfieldRoleUnavailableError
      ? new EndfieldRoleNotFoundApiError(error.message, error)
      : error instanceof SklandAccountLimitError
        ? new PublicApiError("AIC-AUTH-2004", { cause: error })
        : error instanceof EndfieldDataError
          ? new PublicApiError("AIC-BOX-1101", { message: error.message, cause: error })
          : error;
    const response = sklandErrorResponse(safe, requestId, route, startedAt, request);
    clearSklandCookies(response, request, staleCookieNames);
    return response;
  }
}

export async function handleEndfieldSkland(request: Request, action: string) {
  const response = await handle(request, action);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Cookie");
  return response;
}
