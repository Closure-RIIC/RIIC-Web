import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody, requestClientIp, successResponse } from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import { readSklandAccountStore } from "@riic/platform-server/skland/http";
import { fetchGachaHistory, gachaSession, publicGachaError } from "@/server/gacha-history";
import { assertSklandFeatureEnabled } from "@riic/platform-server/skland/http";
import { clearGachaArchive, getOwnedGachaArchiveMeta, readGachaArchive, saveGachaArchive, saveGachaArchiveWithStats } from "@/server/gacha-archive";
import { validateGachaTransferImport } from "@/server/gacha-archive-validation";

async function resolveImportRole(request: Request, userId: string, uid: string): Promise<{ uid: string; nickname: string } | null> {
  const session = gachaSession(request, userId);
  const sessionRole = session?.roles.find((item) => item.uid === uid);
  if (sessionRole) return { uid: sessionRole.uid, nickname: sessionRole.nickname };

  const store = await readSklandAccountStore(userId);
  for (const account of store.accounts) {
    const sklandRole = account.roles.find((role) => role.uid === uid);
    if (sklandRole) return { uid: sklandRole.uid, nickname: sklandRole.nickname };
  }

  const ownedArchive = await getOwnedGachaArchiveMeta(userId, uid);
  if (ownedArchive) return ownedArchive;

  return null;
}

async function handle(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSklandFeatureEnabled();
    assertSameOrigin(request);
    const user = await requireWebsiteSession(request);
    const uid = new URL(request.url).searchParams.get("uid") ?? "";
    if (!/^\d{4,20}$/.test(uid)) throw new PublicApiError("AIC-REQ-1001");
    let data;
    if (request.method === "GET") {
      data = await readGachaArchive(user.user.id, uid);
    } else if (request.method === "DELETE") {
      const body = await readJsonBody(request, 1024) as { confirmUid?: unknown } | null;
      if (body?.confirmUid !== uid) throw new PublicApiError("AIC-REQ-1001");
      await clearGachaArchive(user.user.id, uid);
      data = { cleared: true };
    } else {
      enforceRateLimit("gacha-history", `${user.user.id}:${requestClientIp(request)}`, 10, 60 * 60_000);
      const body = await readJsonBody(request, 16 * 1024 * 1024) as { action?: unknown; history?: unknown; payload?: unknown } | null;
      if (body?.action === "import") {
        const role = await resolveImportRole(request, user.user.id, uid);
        if (!role) {
          throw new PublicApiError("AIC-AUTH-2008", {
            message: "请先在森空岛绑定当前角色或完成寻访授权，再导入历史记录。",
          });
        }
        let validated;
        try {
          validated = validateGachaTransferImport(body.payload ?? body.history, uid);
        } catch (error) {
          throw new PublicApiError("AIC-REQ-1001", {
            message: error instanceof Error ? error.message : "历史记录格式无效。",
          });
        }
        const saved = await saveGachaArchiveWithStats(
          user.user.id,
          {
            uid,
            nickname: role.nickname,
            records: validated.records,
            warnings: [],
            fetchedAt: new Date().toISOString(),
          },
          "import",
        );
        data = {
          ...saved.history,
          importSummary: {
            detectedFormat: validated.detectedFormat,
            parsedCount: validated.parsedCount,
            addedCount: saved.addedCount,
            skippedDuplicateCount: saved.skippedDuplicateCount,
            upgradedCount: saved.upgradedCount,
            warnings: validated.warnings,
          },
        };
      } else if (body?.action === "refresh") {
        const session = gachaSession(request, user.user.id);
        const role = session?.roles.find((item) => item.uid === uid);
        if (!session || !role) {
          throw new PublicApiError("AIC-AUTH-2008", {
            message: "请为当前角色重新授权以更新或上传记录；云端历史仍可查看。",
          });
        }
        data = await saveGachaArchive(user.user.id, await fetchGachaHistory(session, uid), "official");
      } else {
        throw new PublicApiError("AIC-REQ-1001");
      }
    }
    const response = successResponse(data, requestId);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    return failureResponse(publicGachaError(error), requestId, "/api/gacha/history", startedAt, "AIC-SYS-5000", request);
  }
}
export const GET = handle;
export const POST = handle;
export const DELETE = handle;
