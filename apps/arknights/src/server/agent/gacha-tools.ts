import "@tanstack/react-start/server-only";

import { tool } from "ai";
import { z } from "zod";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { listSavedGachaArchives, readGachaArchive, readGachaSummaryCache } from "@/server/gacha-archive";
import {
  computeAgentGachaSummaryFromHistory,
  queryAgentGachaRecordsFromHistory,
  type AgentGachaArchiveRef,
  type AgentGachaNoArchiveResponse,
} from "@/server/gacha-agent-service";

type Guard = <T>(name: string, input: unknown, run: () => Promise<T>) => Promise<T | { error: string }>;
type GachaToolContext = { userId: string };

async function resolveTargetUid(
  userId: string,
  requestedUid?: string,
): Promise<{ uid: string | null; availableArchives: AgentGachaArchiveRef[] }> {
  const saved = await listSavedGachaArchives(userId);
  const availableArchives = saved
    .filter((item) => item.savedAt !== null)
    .map(({ uid, nickname }) => ({ uid, nickname }));

  if (requestedUid) {
    const owned = availableArchives.find((item) => item.uid === requestedUid);
    return { uid: owned ? owned.uid : null, availableArchives };
  }

  try {
    const store = await readSklandAccountStore(userId);
    const active = activeSklandAccount(store);
    const activeUid = active?.session.selectedUid;
    if (activeUid && availableArchives.some((item) => item.uid === activeUid)) {
      return { uid: activeUid, availableArchives };
    }
  } catch {
    // Ignore Skland store errors and fall back to saved archives.
  }

  return { uid: availableArchives[0]?.uid ?? null, availableArchives };
}

function noArchiveResponse(availableArchives: AgentGachaArchiveRef[], requestedUid?: string): AgentGachaNoArchiveResponse {
  if (requestedUid && availableArchives.length > 0) {
    return {
      hasArchive: false,
      message: `未找到角色 UID ${requestedUid} 的已保存抽卡记录；当前账号可用的角色归档已在 availableArchives 中列出。`,
      availableArchives,
    };
  }
  return {
    hasArchive: false,
    message: "当前账号尚未保存抽卡记录，请先前往「抽卡分析」页面扫码同步或导入历史记录。",
    availableArchives,
  };
}

export function buildGachaTools(ctx: GachaToolContext, guard: Guard) {
  return {
    get_gacha_summary: tool({
      description:
        "抽卡记录总览与统计画像：读取当前用户已保存的明日方舟寻访归档，返回总抽数、折合合成玉、时间跨度、生涯与当期欧非评分及称号、限定/标准/中坚/其他分池型统计（抽数、六星数、歪卡数与歪卡率、六星平均、UP平均）、当前各保底组已垫抽数与下抽六星概率、十连多金/连UP/满井成就，以及最近出货的六星干员摘要。用于回答“我抽卡欧不欧”“总抽数多少”“现在垫了多少抽”“帮我总结一下抽卡情况”等问题；需要查询特定干员或特定卡池明细时使用 query_gacha_records。",
      inputSchema: z.object({
        uid: z.string().regex(/^\d{4,20}$/).optional()
          .describe("可选：指定明日方舟角色 UID；省略时自动选用当前活跃森空岛角色或最近更新的抽卡归档"),
        timeRange: z.enum(["all", "30d", "90d", "180d", "365d"]).optional()
          .describe("可选：统计时间范围，默认 all（全部已保存记录）"),
      }).strict(),
      execute: async (input) => guard("get_gacha_summary", input, async () => {
        const { uid, availableArchives } = await resolveTargetUid(ctx.userId, input.uid);
        if (!uid) return noArchiveResponse(availableArchives, input.uid);

        const [history, summaryRecord] = await Promise.all([
          readGachaArchive(ctx.userId, uid),
          readGachaSummaryCache(ctx.userId, uid),
        ]);
        if (!history) return noArchiveResponse(availableArchives, input.uid);

        return computeAgentGachaSummaryFromHistory(history, {
          timeRange: input.timeRange ?? "all",
          availableArchives,
          summaryCache: summaryRecord?.summaryCache ?? null,
        });
      }),
    }),

    query_gacha_records: tool({
      description:
        "抽卡记录条件检索：按卡池类型、卡池名称、干员名称、是否歪卡或日期区间检索过往寻访记录，支持按卡池聚合（groupBy: \"pool\"）或按六星出货明细分页（groupBy: \"six_star_pulls\"）。用于回答“我上次抽某个干员花了多少抽”“限定池歪过哪些六星”“某个卡池沉船了吗”“今年抽了哪些池子”等细粒度问题；查整体画像和当前垫抽请先用 get_gacha_summary。",
      inputSchema: z.object({
        uid: z.string().regex(/^\d{4,20}$/).optional().describe("可选：指定角色 UID"),
        groupBy: z.enum(["pool", "six_star_pulls"]).optional()
          .describe("聚合方式：pool=按卡池汇总各池抽数/六星/歪卡/UP平均；six_star_pulls=按六星出货事件明细返回（含当次垫抽间隔）。默认 six_star_pulls"),
        poolKind: z.enum(["limited", "standard", "classic", "linkage", "other"]).optional()
          .describe("可选：按卡池类型过滤"),
        poolQuery: z.string().min(1).max(80).optional()
          .describe("可选：按卡池名称或 poolId 关键词模糊匹配"),
        operatorName: z.string().min(1).max(60).optional()
          .describe("可选：按干员名称过滤（如 维什戴尔、能天使）"),
        onlyOffBanner: z.boolean().optional()
          .describe("可选：仅筛选歪卡（非当期 UP 的六星）"),
        fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
          .describe("可选：起始日期（含，北京时间 YYYY-MM-DD）"),
        toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
          .describe("可选：结束日期（含，北京时间 YYYY-MM-DD）"),
        limit: z.number().int().min(1).max(50).optional()
          .describe("返回条数上限，默认 20，最大 50"),
        offset: z.number().int().min(0).optional()
          .describe("分页偏移，默认 0"),
      }).strict(),
      execute: async (input) => guard("query_gacha_records", input, async () => {
        const { uid, availableArchives } = await resolveTargetUid(ctx.userId, input.uid);
        if (!uid) return noArchiveResponse(availableArchives, input.uid);

        const history = await readGachaArchive(ctx.userId, uid);
        if (!history) return noArchiveResponse(availableArchives, input.uid);

        return queryAgentGachaRecordsFromHistory(history, input);
      }),
    }),
  };
}
