import { createHash } from "node:crypto";
import { z } from "zod";
import { getDatabasePool } from "@riic/platform-server/db";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { activeAgentPolicies, beginAgentRun, beginToolCharge, finishToolCharge, settleAgentRun } from "../billing/agent-accounting.ts";
import { SOLVE_TOOL_POINTS } from "../billing/config.ts";
import { agentScope } from "./cloud.ts";
import { decide } from "./tasks.ts";
import { buildAgentTools } from "./tools.ts";
import { restoreAgentScheduleContext } from "./schedule-context-service.ts";
import { agentGatewayEnabled } from "./gateway-config.ts";
import { compileFilterPolicy } from "./filter-policy.ts";

const decision = z.object({
  thread: z.string().regex(/^[\w:-]{1,128}$/),
  taskId: z.string().uuid(),
  patch: z.object({
    rotation: z.enum(["single_24","abc_12_6_6","abc_12_12_12","main_backup_12_12"]).optional(),
    fiammettaEnable: z.boolean().optional(),
  }).strict().nullable(),
}).strict();

export async function confirmSchedule(request: Request, userId: string, body: unknown) {
  const parsed = decision.safeParse(body);
  if (!parsed.success) throw new PublicApiError("AIC-REQ-1001");
  const { thread,taskId,patch } = parsed.data;
  const scope = await agentScope(userId);
  return decide(getDatabasePool(),scope,thread,taskId,patch,async proposal => {
    const { points,gateway,...input } = proposal;
    if (gateway !== agentGatewayEnabled()) throw new PublicApiError("AIC-REQ-1001");
    const policies = gateway ? await activeAgentPolicies() : null;
    if ((policies?.rates.policy.toolPoints ?? SOLVE_TOOL_POINTS) !== points) throw new PublicApiError("AIC-REQ-1001");
    const filter = policies && compileFilterPolicy(policies.filter.policy);
    filter?.assert(JSON.stringify(input));
    const context = restoreAgentScheduleContext(userId,thread,[]);
    const tool = buildAgentTools({request,userId,scheduleContext:context,gatewayBilling:!!gateway,approvedTaskId:taskId}).solve_schedule;
    const runId = policies && await beginAgentRun({ userId,conversationId:thread,idempotencyKey:taskId,
      requestHash:createHash("sha256").update(JSON.stringify(input)).digest("hex"),
      rates: policies.rates,filterVersion:policies.filter.id });
    try {
      const charge = runId && await beginToolCharge(runId,taskId,"solve_schedule");
      const output = await tool.execute!(input, { toolCallId:taskId,context:{},messages:[],abortSignal:request.signal });
      if (!output || "error" in output || !("solved" in output)) throw new PublicApiError("AIC-REQ-1001");
      filter?.assert(JSON.stringify(output));
      if (charge) await finishToolCharge(charge,true);
      if (runId) await settleAgentRun(runId,"completed");
      return output;
    } catch (error) {
      if (runId) await settleAgentRun(runId,"failed");
      throw error;
    }
  });
}
