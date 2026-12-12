import { getCookies } from "../request-context";
import { isCurrentPolicyConsent } from "@riic/platform/legal-policy";
import { EndfieldDataError } from "@riic/endfield-skland/model";
import { assertSameOrigin, createRequestId, enforceRateLimit, PublicApiError, readJsonBody, requestClientIp, successResponse } from "../api-contract";
import { requireWebsiteSession } from "../auth/authorization";
import { setResponseCookie } from "../response-cookies";
import { bindSklandAccount } from "./bindings";
import { parseSklandCredential, SklandCredentialFormatError } from "./credential";
import { consumeEndfieldScan, endfieldScanCompletionSignal, endfieldCredential, endfieldRoles, endfieldSync, EndfieldRoleUnavailableError, invalidateEndfieldSnapshots, pollEndfieldScan, startEndfieldScan } from "./endfield-adapter";
import { enforceSklandPollRateLimit } from "./poll-rate-limit";
import { assertSklandAvailable, readSklandAccountStore, sklandErrorResponse } from "./http";
import { hasSklandCredentialChanged, mergeSklandCredential, sealOwnedSklandAccount, websiteUserOwnerTag, sklandAccountCookieName, SklandAccountLimitError, type SklandStoredAccount } from "./session";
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
  setResponseCookie(response, direct ? endfieldCookieName(account.accountId) : sklandAccountCookieName(account.accountId),
    sealOwnedSklandAccount(account, websiteUserOwnerTag(owner)), {
      path: "/", httpOnly: true, sameSite: "lax",
      secure: new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https",
      maxAge: Math.max(1, Math.ceil((account.session.expiresAt - Date.now()) / 1000)),
    });
}

async function handle(request: Request, action: string) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  const route = `/api/endfield/skland/${action}`;
  try {
    assertSklandAvailable(request);
    const website = await requireWebsiteSession(request);
    const owner = website.user.id;
    if (request.method === "POST") {
      if (!request.headers.get("origin")) throw new PublicApiError("AIC-AUTH-2002");
      assertSameOrigin(request);
    }
    if (request.method === "GET" && action === "accounts") {
      // Focus/refresh checks only inspect local login cookies; keep their budget
      // separate from requests that contact Skland.
      enforceRateLimit("endfield-skland-status", owner, 120, 10 * 60_000);
      enforceRateLimit("endfield-skland-status-ip", requestClientIp(request), 300, 10 * 60_000);
      const directAccounts = readEndfieldAccounts(getCookies(), owner);
      const store = await readSklandAccountStore(owner);
      return successResponse({
        ownerKey: websiteUserOwnerTag(owner),
        accounts: [
          ...directAccounts.map(account => ({ id: account.accountId, label: account.roles[0]?.nickname || "", source: "endfield" })),
          ...store.accounts.filter(account => !directAccounts.some(item => item.session.userId === account.session.userId)).map(account => ({
            id: account.accountId, label: account.roles[0]?.nickname || "", source: "arknights",
          })),
        ],
      }, requestId);
    }
    if (request.method !== "POST" || !["credential", "roles", "sync", "disconnect", "qr", "qr-status"].includes(action)) {
      return Response.json({ error: { message: "Not found" } }, { status: 404 });
    }
    if (action === "qr-status") enforceSklandPollRateLimit(owner, requestClientIp(request));
    else if (action !== "qr" && action !== "sync" && action !== "roles") {
      enforceRateLimit("endfield-skland-account", owner, 30, 10 * 60_000);
      enforceRateLimit("endfield-skland-ip", requestClientIp(request), 90, 10 * 60_000);
    }
    const directAccounts = readEndfieldAccounts(getCookies(), owner);
    const body = await readJsonBody(request, 16 * 1024) as Record<string, unknown> | null;
    if (action === "qr") {
      if (!isCurrentPolicyConsent(body?.consent)) throw new PublicApiError("AIC-AUTH-2005");
      return successResponse(await startEndfieldScan(owner, requestClientIp(request), body.consent), requestId);
    }
    if (action === "qr-status") {
      if (typeof body?.scanId !== "string" || !body.scanId.trim() || body.scanId.length > 256) throw new PublicApiError("AIC-REQ-1001");
      const scanId = body.scanId.trim();
      const authenticated = await pollEndfieldScan(scanId, owner, request.signal);
      if (!("session" in authenticated)) return successResponse({ status: authenticated.status, processing: authenticated.processing }, requestId);
      const completionSignal = endfieldScanCompletionSignal(scanId, owner, request.signal);
      completionSignal.throwIfAborted();
      const account = upsertEndfieldAccount(directAccounts, authenticated.session, authenticated.result);
      await bindSklandAccount(owner, authenticated.session.userId, authenticated.session.policyConsent);
      completionSignal.throwIfAborted();
      const response = successResponse({ status: "authenticated", accountId: account.accountId, roles: authenticated.result }, requestId);
      endfieldScanCompletionSignal(scanId, owner, completionSignal).throwIfAborted();
      writeAccount(response, request, account, owner, true);
      consumeEndfieldScan(scanId, owner);
      return response;
    }
    if (action === "disconnect") {
      const account = directAccounts.find(item => item.accountId === body?.accountId);
      if (!account) throw new PublicApiError("AIC-AUTH-2001");
      invalidateEndfieldSnapshots(owner);
      const response = successResponse({ disconnected: true }, requestId);
      setResponseCookie(response, endfieldCookieName(account.accountId), "", { path: "/", httpOnly: true, sameSite: "lax", maxAge: 0, secure: new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https" });
      return response;
    }
    if (action === "credential") {
      if (!isCurrentPolicyConsent(body?.consent)) throw new PublicApiError("AIC-AUTH-2005");
      let credential;
      try { credential = parseSklandCredential(body?.credential); }
      catch (error) {
        if (error instanceof SklandCredentialFormatError) throw new PublicApiError("AIC-AUTH-2010");
        throw error;
      }
      const authenticated = await endfieldCredential(credential, { ...body.consent, acceptedAt: Date.now() });
      request.signal.throwIfAborted();
      const account = upsertEndfieldAccount(directAccounts, authenticated.session, authenticated.result);
      // Same ownership rule as the existing Arknights connection.
      await bindSklandAccount(owner, authenticated.session.userId, authenticated.session.policyConsent);
      request.signal.throwIfAborted();
      const response = successResponse({ accountId: account.accountId, roles: authenticated.result }, requestId);
      writeAccount(response, request, account, owner, true);
      return response;
    }
    if (action === "sync") {
      if (typeof body?.roleId !== "string" || typeof body.serverId !== "string"
        || !body.roleId || !body.serverId || body.roleId.length > 128 || body.serverId.length > 128) throw new PublicApiError("AIC-REQ-1001");
      const force = parseForceFlag(body);
      enforceEndfieldUpstreamLimit(owner, requestClientIp(request), force);
      const accountId = typeof body.accountId === "string" ? body.accountId : "";
      const direct = directAccounts.find(item => item.accountId === accountId);
      const account = direct ?? (await readSklandAccountStore(owner)).accounts.find(item => item.accountId === accountId);
      if (!account) throw new PublicApiError("AIC-AUTH-2001");
      const loaded = await endfieldSync(account.session, { roleId: body.roleId, serverId: body.serverId }, { userId: owner, accountId, force });
      const response = successResponse({ snapshot: loaded.result }, requestId);
      // Emit Set-Cookie only when refreshed credential fields actually changed so unchanged
      // requests and cache hits cannot race Arknights selectedUid writes on shared cookies.
      if (hasSklandCredentialChanged(account.session, loaded.session)) {
        writeAccount(response, request, { ...account, session: mergeSklandCredential(account.session, loaded.session) }, owner, !!direct);
      }
      return response;
    }
    const force = parseForceFlag(body);
    enforceEndfieldUpstreamLimit(owner, requestClientIp(request), force);
    const accountId = typeof body?.accountId === "string" ? body.accountId : "";
    const direct = directAccounts.find(item => item.accountId === accountId);
    const account = direct ?? (await readSklandAccountStore(owner)).accounts.find(item => item.accountId === accountId);
    if (!account) throw new PublicApiError("AIC-AUTH-2001");
    const loaded = await endfieldRoles(account.session);
    const response = successResponse({ accountId, roles: loaded.result }, requestId);
    if (hasSklandCredentialChanged(account.session, loaded.session)) {
      writeAccount(response, request, { ...account, session: mergeSklandCredential(account.session, loaded.session) }, owner, !!direct);
    }
    return response;
  } catch (error) {
    const safe = error instanceof EndfieldRoleUnavailableError
      ? new EndfieldRoleNotFoundApiError(error.message, error)
      : error instanceof EndfieldDataError || error instanceof SklandAccountLimitError
        ? new PublicApiError("AIC-BOX-1101", { message: error.message, cause: error })
        : error;
    return sklandErrorResponse(safe, requestId, route, startedAt, request);
  }
}

export async function handleEndfieldSkland(request: Request, action: string) {
  const response = await handle(request, action);
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Cookie");
  return response;
}
