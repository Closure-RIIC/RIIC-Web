import {
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  requestClientIp,
  successResponse,
} from "../../../api-contract";
import { SklandServiceError, syncSessionSnapshot } from "../../../skland/adapter";
import {
  activeSklandAccount,
  assertSklandAvailable,
  assertSklandFeatureEnabled,
  readSklandAccountStore,
  setSklandAccountStoreCookies,
  sklandAccountSummaries,
  sklandErrorResponse,
  type SklandAccountStore,
  withUpdatedSklandAccount,
} from "../../../skland/http";
import { removeSklandAccount } from "../../../skland/session";
import { requireWebsiteSession } from "../../../auth/authorization";
import { getSklandBindingSummary } from "../../../skland/bindings";


export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  let previous: SklandAccountStore | null = null;
  try {
    assertSklandFeatureEnabled();
    const website = await requireWebsiteSession(request);
    assertSklandAvailable(request);
    assertSameOrigin(request);
    enforceRateLimit("skland-action", requestClientIp(request), 30, 60 * 60_000);
    previous = await readSklandAccountStore(website.user.id);
    const account = activeSklandAccount(previous);
    if (!account) throw new SklandServiceError("AUTH_EXPIRED", "请先登录森空岛。", 401);
    const result = await syncSessionSnapshot(account.session);
    const next = withUpdatedSklandAccount(previous, account.accountId, result.session, result.snapshot);
    const bindingSummary = await getSklandBindingSummary(website.user.id);
    const response = successResponse({
      authenticated: true,
      configured: true,
      accounts: sklandAccountSummaries(next),
      activeAccountId: next.activeAccountId,
      bindingCount: bindingSummary.totalCount,
      bindingSummary,
      scheduleSnapshot: result.snapshot,
      statusSnapshot: result.statusSnapshot,
    }, requestId);
    setSklandAccountStoreCookies(response, request, next, previous);
    return response;
  } catch (error) {
    const response = sklandErrorResponse(error, requestId, "/api/skland/sync", startedAt, request);
    if (previous && error instanceof SklandServiceError && error.code === "AUTH_EXPIRED") {
      if (previous.activeAccountId) {
        const removed = removeSklandAccount(previous.accounts, previous.activeAccountId, previous.activeAccountId);
        const next = { ...previous, ...removed, migratedSnapshot: null };
        setSklandAccountStoreCookies(response, request, next, previous);
      } else if (previous.staleCookieNames.length > 0) {
        setSklandAccountStoreCookies(response, request, previous, previous);
      }
    }
    return response;
  }
}
