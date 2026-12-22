import type { AgentPlanArtifactRecord } from "./plan-artifact.ts";
import { AGENT_PLAN_ID, AGENT_PLAN_REFERENCE_LIMIT } from "../../agent-plan-reference.ts";
import { scheduleGoldBalance } from "../../agent-plan-production.ts";

export { scheduleGoldBalance };

type ArtifactLoader = (id: string, userId: string) => Promise<AgentPlanArtifactRecord | null>;

export function verifiedScheduleSummary(artifact: AgentPlanArtifactRecord) {
  const session = artifact.session;
  return {
    available: true as const, artifactId: artifact.id, diagnosticId: artifact.plan.diagnosticId,
    createdAt: artifact.createdAt.toISOString(), layoutPreset: artifact.meta.layoutPreset,
    goldBalance: scheduleGoldBalance(session?.result),
    plan: artifact.plan,
  };
}

/** The active ID is conversation-local; never fall back to another user's or another chat's latest result. */
export class AgentScheduleContext {
  readonly userId: string;
  readonly conversationId: string;
  private readonly allowed: Set<string>;
  private activeId: string | undefined;
  private readonly load: ArtifactLoader;
  constructor(userId: string, conversationId: string, references: readonly string[], load: ArtifactLoader) {
    this.userId = userId; this.conversationId = conversationId; this.allowed = new Set(references);
    this.activeId = references.at(-1); this.load = load;
  }
  get hasReference() { return this.activeId !== undefined; }
  remember(id: string) { this.allowed.add(id); this.activeId = id; }
  async read(id = this.activeId) {
    if (!id || !this.allowed.has(id)) return { available: false as const, error: "当前对话没有这份排班的可验证引用，请重新生成排班后再问。" };
    const artifact = await this.load(id, this.userId);
    if (!artifact || artifact.conversationId !== this.conversationId) return { available: false as const, error: "这份排班不存在、已过期或不属于当前对话，请重新生成；不能用其他排班替代。" };
    return verifiedScheduleSummary(artifact);
  }
}

export function parsePlanReferences(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > AGENT_PLAN_REFERENCE_LIMIT || value.some((id) => typeof id !== "string" || !AGENT_PLAN_ID.test(id))) throw new Error("排班引用无效，请刷新对话后重试。");
  return [...new Set(value as string[])];
}

export async function scheduleContextPrompt(context: AgentScheduleContext) {
  if (!context.hasReference) return "";
  const result = await context.read();
  if (!result.available) return "最近的排班引用已失效。不可引用旧回答或其他排班代替，涉及该结果时请用户重新生成。";
  const { artifactId, diagnosticId, createdAt, layoutPreset } = result;
  const summary = JSON.stringify({ artifactId, diagnosticId, createdAt, layoutPreset });
  return "当前对话已有排班（数据）" + summary +
    "。追问先用 read_schedule 核实，未加载时启用 schedule-workflow。netGoldBars 是每 24 小时的净收支，库存须另查。";
}
