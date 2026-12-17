import "@tanstack/react-start/server-only";

import { gachaTools, type ToolGuard } from "@riic/agent-tools-arknights";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { listSavedGachaArchives, readGachaArchive } from "@/server/gacha-archive";
import {
  computeAgentGachaSummaryFromHistory,
  queryAgentGachaRecordsFromHistory,
  type AgentGachaArchiveRef,
} from "@/server/gacha-agent-service";

async function resolveArchive(userId: string, requestedUid?: string) {
  const availableArchives: AgentGachaArchiveRef[] = await listSavedGachaArchives(userId);
  let uid: string | null = null;
  if (requestedUid) {
    uid = availableArchives.some((a) => a.uid === requestedUid) ? requestedUid : null;
  } else {
    try {
      const activeUid = activeSklandAccount(await readSklandAccountStore(userId))?.session.selectedUid;
      if (activeUid && availableArchives.some((a) => a.uid === activeUid)) uid = activeUid;
    } catch {
      // Ignore Skland store errors and fall back to most recently saved archive.
    }
    uid ??= availableArchives[0]?.uid ?? null;
  }

  const history = uid ? await readGachaArchive(userId, uid) : null;
  if (history) return { history, availableArchives };
  return {
    history: null,
    missing: {
      hasArchive: false as const,
      message: requestedUid && availableArchives.length > 0
        ? `未找到角色 UID ${requestedUid} 的已保存抽卡记录；当前账号可用的角色归档已在 availableArchives 中列出。`
        : "当前账号尚未保存抽卡记录，请先前往「抽卡分析」页面同步或导入历史记录。",
      availableArchives,
    },
  };
}

export function buildGachaTools(ctx: { userId: string }, guard: ToolGuard) {
  return gachaTools(guard, {
    get_gacha_summary: async input => {
      const { history, availableArchives, missing } = await resolveArchive(ctx.userId, input.uid);
      if (!history) return missing;
      return computeAgentGachaSummaryFromHistory(history, { timeRange: input.timeRange, availableArchives });
    },
    query_gacha_records: async input => {
      const { history, missing } = await resolveArchive(ctx.userId, input.uid);
      if (!history) return missing;
      return queryAgentGachaRecordsFromHistory(history, input);
    },
  });
}
