import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody, requestClientIp, successResponse } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { deleteProfileItem, listProfileItems, type ProfileItemKind } from "@/server/agent/user-profile/core";
import { countArchivedMemories, deleteArchivedMemory, deleteUserMemory, loadUserProfile, updateUserProfile } from "@/server/agent/user-profile/store";

const ROUTE = "/api/agent/memory";
const KINDS: readonly ProfileItemKind[] = ["constraint", "preference", "fact", "plan"];

async function sessionOr401(request: Request, requestId: string, startedAt: number) {
  const session = await requireFeatureSession(request, "agent");
  if (session?.user) return { userId: session.user.id };
  const response = failureResponse(new Error("请先登录网站账号。"), requestId, ROUTE, startedAt);
  return { response: new Response(response.body, { status: 401, headers: response.headers }) };
}

/** 查看自己的画像：当前可见的每一条（可逐条删除），以及已归档旧记忆的条数。 */
export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const auth = await sessionOr401(request, requestId, startedAt);
    if ("response" in auth) return auth.response;
    const [profile, archived] = await Promise.all([loadUserProfile(auth.userId), countArchivedMemories(auth.userId)]);
    return successResponse({ items: listProfileItems(profile, new Date()), archivedCount: archived }, requestId);
  } catch (error) {
    return failureResponse(error, requestId, ROUTE, startedAt);
  }
}

/**
 * 删除：body 为 `{ "all": true }` 清空全部（含冷存储），或 `{ "kind": "...", "ref": "..." }` 删除一条。
 * 用户主动删除是真删，不留退休档。
 */
export async function DELETE(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    enforceRateLimit("agent-memory-delete", requestClientIp(request), 30, 10 * 60_000);
    const auth = await sessionOr401(request, requestId, startedAt);
    if ("response" in auth) return auth.response;
    const body = (await readJsonBody(request, 1024)) as { all?: unknown; kind?: unknown; ref?: unknown };
    if (body.all === true) {
      const result = await deleteUserMemory(auth.userId);
      return successResponse({ deleted: true as const, archived: result.archived }, requestId);
    }
    const kind = body.kind as ProfileItemKind;
    const ref = typeof body.ref === "string" ? body.ref.trim().slice(0, 64) : "";
    if (!KINDS.includes(kind) || !ref) throw new PublicApiError("AIC-REQ-1001", { message: "需要 all，或 kind 与 ref。" });
    const now = new Date();
    let deleted = await updateUserProfile(auth.userId, (profile) => {
      const ok = deleteProfileItem(profile, kind, ref, now);
      return { changed: ok, result: ok };
    });
    if (kind === "fact") deleted = (await deleteArchivedMemory(auth.userId, ref)) || deleted;
    return successResponse({ deleted }, requestId);
  } catch (error) {
    return failureResponse(error, requestId, ROUTE, startedAt);
  }
}
