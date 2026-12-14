import { z } from "zod";
import { definitions } from "@riic/agent-tools-arknights";
import { getDatabasePool } from "@riic/platform-server/db";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { AgentAccountingError } from "../billing/agent-accounting.ts";
import { agentScope, scopeId } from "./cloud.ts";
import { decide, recoverTask, taskStatus } from "./tasks.ts";
import { prepareSchedule } from "./tools.ts";
import { agentGatewayEnabled } from "./gateway-config.ts";
import { getAgentPlanArtifact } from "./plan-artifact.ts";
import { scheduleRunner } from "./schedule-runner.ts";

const inputSchema = definitions.solve_schedule.inputSchema.strict();
const decision = z.object({
  thread: z.string().regex(/^[\w:-]{1,128}$/),
  taskId: z.string().uuid(),
  // An absent patch is a read. null cancels. Neither case authorizes a new job.
  patch: inputSchema.nullable().optional(),
}).strict();

export async function confirmSchedule(request: Request, userId: string, body: unknown, resumeKey?: string) {
  const parsed = decision.safeParse(body);
  if (!parsed.success) throw new PublicApiError("AIC-REQ-1001");
  const { thread, taskId: id, patch } = parsed.data;
  const scope = await agentScope(userId);
  const key = { scope, thread, id };
  const pool = getDatabasePool();
  const runner = scheduleRunner(async proposal => {
    const { points, gateway, ...config } = proposal;
    const validated = inputSchema.safeParse(config);
    if (typeof points !== "number" || gateway !== agentGatewayEnabled() || !validated.success) {
      throw new PublicApiError("AIC-REQ-1001");
    }
    const input = await prepareSchedule({ request, userId }, validated.data);
    if (scopeId(await agentScope(userId)) !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
    return { input, points };
  });

  try {
    const status = patch === undefined
      ? await recoverTask(pool, runner, key) ?? await taskStatus(pool, key)
      : await decide(pool, key, patch && (patch.layoutPreset !== undefined || patch.scene !== undefined)
        ? { ...patch, manufactureRecipes: patch.manufactureRecipes, tradeOrders: patch.tradeOrders } : patch, runner, resumeKey);
    if (status.state !== "completed") return status;
    const result = status.result as { artifactId: string };
    const artifact = await getAgentPlanArtifact(result.artifactId, userId);
    if (!artifact?.session || artifact.conversationId !== thread) return { state: "unavailable" };
    return { state: "completed", result: { ...result, taskId: id, plan: artifact.plan, workbenchSession: artifact.session } };
  } catch (error) {
    if (error instanceof AgentAccountingError) {
      if (error.code === "insufficient_points") throw new PublicApiError("AIC-BILLING-4101");
      throw new PublicApiError("AIC-REQ-1001", { message: error.message });
    }
    throw error;
  }
}
