import "@tanstack/react-start/server-only";

import { gachaTools, type ToolGuard } from "@riic/agent-tools-arknights";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { listSavedGachaArchives, readGachaArchive } from "@/server/gacha-archive";
import {
  computeAgentGachaSummaryFromHistory,
  queryAgentGachaRecordsFromHistory,
  type AgentGachaArchiveRef,
} from "@/server/gacha-agent-service";

type GachaContext = { userId: string; roleId?: string };

async function resolveArchive({ userId, roleId }: GachaContext, requestedUid?: string) {
  const availableArchives: AgentGachaArchiveRef[] = await listSavedGachaArchives(userId);
  const missing = (message: string, choices: AgentGachaArchiveRef[] = []) => ({
    history: null, missing: { hasArchive: false as const, message, availableArchives: choices },
  });
  if (!availableArchives.length) return missing("当前账号尚未保存抽卡记录，请先前往「抽卡分析」页面同步或导入历史记录。");

  // Cloud turns already resolved the role from the authenticated request.
  // Local turns must distinguish an unbound session from a failed lookup.
  if (!requestedUid && roleId === undefined) {
    try {
      const account = activeSklandAccount(await readSklandAccountStore(userId));
      roleId = account ? account.session.selectedUid : "unbound";
    } catch {
      return missing("暂时无法确认当前角色，请稍后重试或明确指定要查询的角色 UID。");
    }
  }
  if (!requestedUid && roleId === "unbound" && availableArchives.length > 1) {
    return missing("当前账号有多个角色的抽卡记录，请先让用户选择角色，再按指定 UID 查询。", availableArchives);
  }
  const uid = requestedUid ?? (roleId === "unbound" ? availableArchives[0].uid : roleId);
  const archive = availableArchives.find(a => a.uid === uid);
  const history = archive && await readGachaArchive(userId, archive.uid);
  if (history) return { history, availableArchives: [archive] };
  return requestedUid
    ? missing(`未找到角色 UID ${requestedUid} 的已保存抽卡记录，请让用户确认角色。`, availableArchives)
    : missing("当前角色尚未保存抽卡记录，请先前往「抽卡分析」同步或导入。查询其他角色需要用户明确指定 UID。");
}

export function buildGachaTools(ctx: GachaContext, guard: ToolGuard) {
  return gachaTools(guard, {
    get_gacha_summary: async input => {
      const result = await resolveArchive(ctx, input.uid);
      if (!result.history) return result.missing;
      return computeAgentGachaSummaryFromHistory(result.history, { timeRange: input.timeRange, availableArchives: result.availableArchives });
    },
    query_gacha_records: async input => {
      const result = await resolveArchive(ctx, input.uid);
      if (!result.history) return result.missing;
      return queryAgentGachaRecordsFromHistory(result.history, input);
    },
  });
}
