import { createHash, randomUUID } from "node:crypto";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { z } from "zod";
import { getDatabasePool } from "@riic/platform-server/db";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { agentScope, scopeId } from "./cloud.ts";
import { localGoalHash, resumeChoice } from "./plan-choice.ts";
import { confirmSchedule } from "./confirm-schedule.ts";
import { TaskStateConflict } from "./tasks.ts";
import { taskUnexpired } from "./task-expiry.ts";

const decision = z.object({
  idempotencyKey: z.string().regex(/^[\w-]{16,128}$/),
  decision: z.enum(["cancel", "confirm", "modify"]),
  patch: z.record(z.string(), z.unknown()).optional(),
  goal: z.string().trim().min(1).max(600).optional(),
}).strict();
const invalid = () => new PublicApiError("AIC-REQ-1001");
const conflict = () => new PublicApiError("AIC-DATA-8005", { message: "任务已处理或已过期，请刷新会话。" });

export async function resumeTask(request: Request, userId: string, id: string, raw: unknown, requestId: string) {
  const input = decision.safeParse(raw);
  if (!input.success || !z.string().uuid().safeParse(id).success) throw invalid();
  const { decision: action, patch, idempotencyKey } = input.data;
  if ((action === "cancel" && patch) || (action === "modify" && !Object.keys(patch ?? {}).length)) throw invalid();
  const scope = await agentScope(userId);
  const pool = getDatabasePool();
  const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND task_id=$5";
  const pending = `state='pending' AND ${taskUnexpired}`;
  const args = [...scope, id];
  const { rows: [task] } = await pool.query(`SELECT kind,thread_id,checkpoint->'proposal' AS proposal,
    (${pending}) AS pending FROM app.agent_task_run r WHERE ${match}`, args);
  if (!task) throw new PublicApiError("AIC-DATA-8004");
  if (!task.pending && (task.kind !== "choice" || action === "cancel")) throw conflict();
  const key = createHash("sha256").update(JSON.stringify([id, idempotencyKey])).digest("hex");
  const thread = task.thread_id;
  let output: unknown;
  if (task.kind === "choice") {
    if (action !== "cancel") {
      const parsed = z.object({ option: z.number().int().min(0).max(3) }).strict().safeParse(patch);
      if (!parsed.success) throw invalid();
      const { option } = parsed.data;
      if (!task.proposal.options?.[option]) throw invalid();
      const { goal } = input.data;
      if (task.proposal.goalHash && (!goal || localGoalHash(thread, goal) !== task.proposal.goalHash)) {
        throw new PublicApiError("AIC-REQ-1001", { message: "请从原设备带上本次规划目标后继续。" });
      }
      if (!task.pending) {
        // Only an undelivered, settled failed run may consume the same option
        // again. The actual claim remains atomic with the new chat admission.
        await resumeChoice(pool, scope, thread, { taskId: id, option }).catch(error => {
          if (error instanceof PublicApiError && error.code === "AIC-DATA-8004") throw conflict();
          throw error;
        });
      }
      const { rows: [cloud] } = await pool.query(`SELECT version FROM app.agent_thread WHERE
        user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND thread_id=$5`, [...scope, thread]);
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      headers.set("content-type", "application/json");
      // Go through the same feature, rate, billing and consent checks as a chat.
      const { POST } = await import("./chat-handler.ts");
      return POST(new Request(request.url, { headers, signal: request.signal, method: "POST", body: JSON.stringify({
        conversationId: thread, attemptId: key, model: task.proposal.modelId, expectedScope: scopeId(scope),
        ...(cloud && !task.proposal.goalHash ? { cloudScope: scopeId(scope), cloudVersion: cloud.version } : {}),
        planChoice: { taskId: id, option },
        messages: [...(task.proposal.goalHash ? [goal] : []), task.proposal.options[option]]
          .map(text => ({ id: randomUUID(), role: "user", parts: [{ type: "text", text }] })),
      }) }));
    }
    const cancelled = await pool.query(`UPDATE app.agent_task_run r SET state='cancelled',
      checkpoint=checkpoint || $6::jsonb,updated_at=now() WHERE ${match} AND kind='choice' AND ${pending}`,
    [...args, JSON.stringify({ resumeKey: key })]);
    if (!cancelled.rowCount) throw conflict();
    output = { taskId: id, state: "cancelled" };
  } else if (task.kind === "schedule") {
    if (action === "confirm" && Object.keys(patch ?? {}).length) throw invalid();
    try {
      const state = await confirmSchedule(request, userId, { thread, taskId: id, patch: action === "cancel" ? null : patch ?? {} }, key);
      output = state.state === "completed" ? state.result : { taskId: id, state: state.state };
    } catch (error) {
      if (error instanceof TaskStateConflict) throw conflict();
      throw error;
    }
  } else throw invalid();

  return createUIMessageStreamResponse({ headers: { "X-Request-Id": requestId },
    stream: createUIMessageStream({ execute({ writer }) {
      writer.write({ type: "start", messageId: randomUUID() });
      writer.write({ type: "start-step" });
      writer.write({ type: "tool-input-available", toolCallId: id,
        toolName: task.kind === "schedule" ? "solve_schedule" : "request_plan_choice", input: patch ?? {} });
      writer.write({ type: "tool-output-available", toolCallId: id, output });
      writer.write({ type: "finish-step" });
      writer.write({ type: "finish", finishReason: "stop" });
    } }) });
}
