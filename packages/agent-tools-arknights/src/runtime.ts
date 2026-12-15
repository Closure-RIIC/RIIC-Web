import type { OperBoxEntry } from "@riic/arknights-domain/types";

import { sklandUnavailableMessage } from "./messages.ts";
import { AgentScheduleContext } from "./schedule-context.ts";
import type {
  AgentScheduleContextLike, ArknightsToolContext, ArknightsToolDependencies, KnowledgeSource, MasteryEnvironmentObservation, OperatorPool, TrainingResources,
} from "./types.ts";

export interface SklandSnapshotForTools {
  masteryEnvironment: MasteryEnvironmentObservation;
  operbox: OperBoxEntry[];
  dataOwnerTag: string;
  sourceName: string;
  player: {
    nickname: string;
    level: number | null;
    sanity: { current: number; max: number } | null;
    operatorCount: number | null;
  };
  infrastructure: {
    layoutLabel: string | null;
    rooms: Array<{ key: string; group: string; level: number; operatorCount: number }>;
  };
  warnings: string[];
}

export type Guard = <T>(name: string, input: unknown, run: () => Promise<T>) => Promise<T | { error: string }>;

const CONTROL_FLOW_NAMES = new Set(["GraphInterrupt", "NodeInterrupt", "GraphBubbleUp", "ParentCommand", "GraphRecursionError"]);

function defaultIsControlFlowError(error: unknown): boolean {
  return error instanceof Error && CONTROL_FLOW_NAMES.has(error.name);
}

function defaultTelemetry(event: { userId: string; tool: string; failed: boolean; durationMs: number; inputKeys: string[] }) {
  console.log(JSON.stringify({ level: "info", event: "agent_tool_call", ...event }));
}

/**
 * Per-request runtime shared by the five toolsets (memoised per context object), so the operator pool and the
 * Skland snapshot are loaded at most once per request regardless of which toolsets are active.
 */
export class ToolRuntime {
  readonly deps: ArknightsToolDependencies;
  readonly ctx: ArknightsToolContext;
  private pool: Promise<OperatorPool> | undefined;
  private knowledge: Promise<KnowledgeSource> | undefined;
  private schedule: AgentScheduleContextLike | undefined;

  constructor(deps: ArknightsToolDependencies, ctx: ArknightsToolContext) {
    this.deps = deps;
    this.ctx = ctx;
  }

  readonly guard: Guard = async (name, input, run) => {
    const startedAt = performance.now();
    const report = (failed: boolean) => (this.deps.onToolCall ?? defaultTelemetry)({
      userId: this.ctx.userId,
      tool: name,
      failed,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      inputKeys: input && typeof input === "object" ? Object.keys(input) : [],
    });
    try {
      const result = await run();
      report(false);
      return result;
    } catch (error) {
      if ((this.deps.isControlFlowError ?? defaultIsControlFlowError)(error)) throw error;
      report(true);
      return { error: error instanceof Error ? error.message : "工具执行失败。" };
    }
  };

  /** Conversation-local schedule evidence, shared by read_schedule and solve_schedule for the request. */
  scheduleContext(): AgentScheduleContextLike | undefined {
    if (this.schedule) return this.schedule;
    if (this.ctx.scheduleContext) return this.schedule = this.ctx.scheduleContext;
    if (!this.ctx.threadId) return undefined;
    return this.schedule = new AgentScheduleContext(
      this.ctx.userId, this.ctx.threadId, this.ctx.scheduleReferences ?? [], (id, userId) => this.deps.artifacts.load(id, userId),
    );
  }

  knowledgeSource(): Promise<KnowledgeSource> {
    return this.knowledge ??= Promise.resolve(this.deps.knowledge.forContext(this.ctx));
  }

  async loadSklandSnapshot(): Promise<SklandSnapshotForTools> {
    const loaded = await this.deps.skland.loadStatus(this.ctx.userId);
    if (!loaded) throw new Error(sklandUnavailableMessage);
    const { snapshot, dataOwnerTag } = loaded;
    return {
      masteryEnvironment: this.deps.domain.mastery.observeEnvironment(snapshot),
      operbox: snapshot.operbox,
      dataOwnerTag,
      sourceName: `森空岛·${snapshot.player.nickname}`,
      player: {
        nickname: snapshot.player.nickname,
        level: snapshot.player.level,
        sanity: snapshot.player.sanity ? { current: snapshot.player.sanity.current, max: snapshot.player.sanity.max } : null,
        operatorCount: snapshot.player.counts.operators ?? null,
      },
      infrastructure: {
        layoutLabel: snapshot.infrastructure.layoutLabel,
        rooms: snapshot.infrastructure.rooms.map((room) => ({
          key: room.key, group: room.group, level: room.level, operatorCount: room.operators.length,
        })),
      },
      warnings: snapshot.warnings,
    };
  }

  /** Skland → MAA upload → full-E2 sample, memoised for the request. */
  loadOperatorPool(): Promise<OperatorPool> {
    return this.pool ??= this.resolveOperatorPool();
  }

  private async resolveOperatorPool(): Promise<OperatorPool> {
    try {
      const snapshot = await this.loadSklandSnapshot();
      if (snapshot.operbox.length) {
        return { operbox: snapshot.operbox, source: "skland", sourceName: snapshot.sourceName, masteryEnvironment: snapshot.masteryEnvironment };
      }
    } catch {
      // Skland unavailable: fall through to the cloud pool.
    }
    try {
      const operbox = await this.deps.workspace.getMaaOperbox(this.ctx.userId);
      if (operbox?.length) return { operbox, source: "maa", sourceName: "MAA 上传干员池" };
    } catch {
      // Cloud unavailable: fall through to the sample pool.
    }
    const sample = await this.deps.workspace.getSampleOperbox();
    return { operbox: sample.operbox, source: "sample", sourceName: "全精二示例干员池" };
  }

  async loadTrainingResources(): Promise<TrainingResources> {
    const [status, inventory] = await Promise.all([
      this.deps.skland.loadStatus(this.ctx.userId),
      this.deps.skland.loadInventory(this.ctx.userId),
    ]);
    if (!status || !inventory) throw new Error("需要先绑定森空岛，才能读取当前干员练度和仓库库存。");
    return {
      operators: status.snapshot.operators,
      inventory: inventory.items,
      sourceName: `森空岛·${status.snapshot.player.nickname}`,
      fetchedAt: inventory.fetchedAt,
    };
  }
}

const runtimes = new WeakMap<ArknightsToolContext, ToolRuntime>();

export function runtimeFor(deps: ArknightsToolDependencies, ctx: ArknightsToolContext): ToolRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime || runtime.deps !== deps) {
    runtime = new ToolRuntime(deps, ctx);
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

export function operboxStats(operbox: OperBoxEntry[]) {
  const byRarity = new Map<number, number>();
  let elite2 = 0;
  for (const entry of operbox) {
    if (entry.own) byRarity.set(entry.rarity, (byRarity.get(entry.rarity) ?? 0) + 1);
    if (entry.own && entry.elite === 2) elite2 += 1;
  }
  const elite2SixStar = operbox
    .filter((entry) => entry.own && entry.elite === 2 && entry.rarity === 6)
    .map((entry) => entry.name);
  return {
    owned: [...byRarity.values()].reduce((sum, count) => sum + count, 0),
    elite2,
    byRarity: Object.fromEntries([...byRarity.entries()].sort((a, b) => b[0] - a[0]).map(([rarity, count]) => [`star${rarity}`, count])),
    elite2SixStarNames: elite2SixStar,
  };
}
