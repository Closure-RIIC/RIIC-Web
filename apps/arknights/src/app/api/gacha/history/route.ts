import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody, requestClientIp, successResponse } from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import { fetchGachaHistoryFromSkland, resolveGachaRole, publicGachaError } from "@/server/gacha-history";
import { assertSklandFeatureEnabled } from "@riic/platform-server/skland/http";
import { clearGachaArchive, undoGachaImport, readGachaArchive, saveGachaArchive, saveGachaArchiveWithStats } from "@/server/gacha-archive";
import { validateGachaTransferImport } from "@/server/gacha-archive-validation";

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
      const body = await readJsonBody(request, 16 * 1024 * 1024) as { action?: unknown; history?: unknown; payload?: unknown; batchId?: unknown; accountId?: unknown } | null;
      if (!body || !["import", "refresh", "undo-import"].includes(String(body.action))
        || (body.accountId !== undefined && typeof body.accountId !== "string")) throw new PublicApiError("AIC-REQ-1001");
      const role = await resolveGachaRole(user.user.id, uid, body.accountId);
      if (body.action === "import") {
        let validated;
        try {
          validated = validateGachaTransferImport(body.payload ?? body.history, uid);
        } catch (error) {
          throw new PublicApiError("AIC-REQ-1001", {
            message: error instanceof Error ? error.message : "历史记录格式无效。",
          });
        }
        const incoming = {
          uid, nickname: role.nickname, records: validated.records, warnings: [], fetchedAt: new Date().toISOString(),
        };
        const saved = validated.records.length
          ? await saveGachaArchiveWithStats(user.user.id, incoming, "import")
          : null;
        const history = saved?.history ?? await readGachaArchive(user.user.id, uid);
        data = {
          ...(history ?? { ...incoming, importBatches: [] }),
          importSummary: {
            detectedFormat: validated.detectedFormat,
            parsedCount: validated.parsedCount,
            addedCount: saved?.addedCount ?? 0,
            skippedDuplicateCount: saved?.skippedDuplicateCount ?? 0,
            upgradedCount: saved?.upgradedCount ?? 0,
            discarded: validated.discarded,
          },
        };
      } else if (body.action === "refresh") {
        data = await saveGachaArchive(user.user.id, await fetchGachaHistoryFromSkland(user.user.id, role), "official");
      } else if (body.action === "undo-import" && typeof body.batchId === "string") {
        data = await undoGachaImport(user.user.id, uid, body.batchId);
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
