import { definitions } from "@riic/agent-tools-arknights";
import "@tanstack/react-start/server-only";

import { tool } from "ai";
import { z } from "zod";

import { loadStatusSnapshot, loadInventorySnapshot } from "@riic/platform-server/skland/adapter";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { getMaaOperboxSnapshot } from "@riic/platform-server/workspace";
import { getSampleOperbox } from "@riic/platform-server/infra";
import { latestGameReport } from "@/server/game-report-store";
import type { HealthDailyReport, TrainingOperator } from "@/account-health-input";
import {
  buildHealthBundle, healthDemandSchema, healthDiagnosisPayload, productionPayload, reportDaySchema, stockProfilePayload,
  type LoadedInventory, type LoadedOperators, type LoadedReport,
} from "./health-bundle.ts";

type Guard = <T>(name: string, input: unknown, run: () => Promise<T>) => Promise<T | { error: string }>;
type HealthToolContext = { userId: string };

async function loadHealthInventory(ctx: HealthToolContext): Promise<LoadedInventory> {
  try {
    const store = await readSklandAccountStore(ctx.userId);
    const account = activeSklandAccount(store);
    if (!account) return { ok: false, reason: "当前浏览器没有可用的森空岛登录态，请先在「森空岛」页面扫码或导入凭证。" };
    const { inventory } = await loadInventorySnapshot(account.session);
    return { ok: true, items: inventory.items, fetchedAt: inventory.fetchedAt };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "森空岛库存读取失败。" };
  }
}

async function loadHealthOperators(ctx: HealthToolContext): Promise<LoadedOperators | null> {
  try {
    const store = await readSklandAccountStore(ctx.userId);
    const account = activeSklandAccount(store);
    if (account) {
      const { snapshot } = await loadStatusSnapshot(account.session);
      if (snapshot.operators.length) {
        return { items: snapshot.operators, source: "skland", sourceName: `森空岛·${snapshot.player.nickname}` };
      }
    }
  } catch {
    // 森空岛不可用时继续读取云端干员池。
  }
  try {
    const operbox = await getMaaOperboxSnapshot(ctx.userId);
    if (operbox?.length) return { items: operbox, source: "maa", sourceName: "MAA 上传干员池" };
  } catch {
    // 云端不可用时使用站内全精二示例。
  }
  const sample = await getSampleOperbox();
  const operbox = sample.operbox as TrainingOperator[];
  if (!operbox.length) return null;
  return { items: operbox, source: "sample", sourceName: "全精二示例干员池" };
}

async function loadHealthReport(ctx: HealthToolContext, overrideDays?: Array<z.infer<typeof reportDaySchema>>): Promise<LoadedReport> {
  if (overrideDays?.length) return { days: overrideDays as HealthDailyReport[], source: "conversation" };
  try {
    const record = await latestGameReport(ctx.userId);
    return record ? { days: record.days, source: "saved", createdAt: record.createdAt } : null;
  } catch {
    return null;
  }
}

export function buildHealthTools(ctx: HealthToolContext, guard: Guard) {
  return {
    analyze_stock_and_training: tool({
      ...definitions.analyze_stock_and_training,
      execute: async (input) => guard("analyze_stock_and_training", input, async () => {
        const [inventory, operators] = await Promise.all([loadHealthInventory(ctx), loadHealthOperators(ctx)]);
        return stockProfilePayload(buildHealthBundle({ inventory, operators }));
      }),
    }),
    analyze_daily_production: tool({
      ...definitions.analyze_daily_production(reportDaySchema),
      execute: async (input) => guard("analyze_daily_production", input, async () => {
        const report = await loadHealthReport(ctx, input.reportDays);
        // 净流方向依赖库存缺口与需求比，一并拉取；任一来源失败不阻断产出计算。
        const [inventory, operators] = await Promise.all([loadHealthInventory(ctx), loadHealthOperators(ctx)]);
        return productionPayload(buildHealthBundle({ inventory, operators, report }));
      }),
    }),
    diagnose_account_health: tool({
      ...definitions.diagnose_account_health(reportDaySchema,healthDemandSchema),
      execute: async (input) => guard("diagnose_account_health", input, async () => {
        const [inventory, operators, report] = await Promise.all([
          loadHealthInventory(ctx), loadHealthOperators(ctx), loadHealthReport(ctx, input.reportDays),
        ]);
        const bundle = buildHealthBundle({ inventory, operators, report, demand: input.demand });
        const payload = healthDiagnosisPayload(bundle);
        return Object.keys(input.demand).length ? payload
          : { ...payload, demandNote: "未提供基建使用偏好，布局与换班按默认口径推荐；询问用户后带 demand 重调可得个性化结果。" };
      }),
    }),
  };
}
