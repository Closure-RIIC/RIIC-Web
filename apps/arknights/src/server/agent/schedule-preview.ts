import { definitions } from "@riic/agent-tools-arknights";
import type { ScheduleInput } from "@riic/agent-tools-arknights/schedule";
import { AGENT_PLAN_ID } from "../../agent-plan-reference.ts";
import type { Scope } from "./cloud-store.ts";
import { openSchedulePayload, sealSchedulePayload } from "./schedule-payload.ts";

const lifetime = 7 * 24 * 60 * 60 * 1000;
type Preview = { settings: ScheduleInput; replaces?: string };

// This is a read-only snapshot, not a task. Bind it to the same account,
// role, thread and consent generation as the subsequent confirmation.
function binding(scope: Scope, thread: string, generation: string) {
  return JSON.stringify(["preview", scope, thread, generation]);
}

export function sealPreview(scope: Scope, thread: string, generation: string, settings: ScheduleInput, replaces?: string) {
  const { envelope } = sealSchedulePayload(scope[0], binding(scope, thread, generation), {
    settings: definitions.solve_schedule.inputSchema.strict().parse(settings),
    replaces,
    expiresAt: Date.now() + lifetime,
  });
  return "sp1." + Buffer.from(JSON.stringify(envelope)).toString("base64url");
}

export function openPreview(scope: Scope, thread: string, generation: string, ref: unknown): Preview | undefined {
  if (typeof ref !== "string" || !/^sp1\.[A-Za-z0-9_-]{80,2048}$/.test(ref)) return;
  try {
    const envelope = JSON.parse(Buffer.from(ref.slice(4), "base64url").toString("utf8"));
    // Never invoke the legacy plaintext reader for a value from a browser.
    const saved = openSchedulePayload<Preview & { expiresAt: number }>(
      scope[0], binding(scope, thread, generation), { encryptedSchedule: 1, envelope });
    if (!(saved.expiresAt > Date.now()) || (saved.replaces !== undefined && !AGENT_PLAN_ID.test(saved.replaces))) return;
    return { settings: definitions.solve_schedule.inputSchema.strict().parse(saved.settings), replaces: saved.replaces };
  } catch {
    // Invalid or retired keys require a fresh preview, never silent defaults.
  }
}
