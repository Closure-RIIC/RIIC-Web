import { createHash } from "node:crypto";
import { z } from "zod";
import { getDatabasePool } from "@riic/platform-server/db";
import { accountDataConsent, requireAccountDataConsent } from "@riic/platform-server/data-consent";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { editMemory, memories, recentConversations, saveConversation, type Scope } from "./cloud-store.ts";
import { parseAgentHistory } from "../../agent-history.ts";

export async function agentScope(userId: string): Promise<Scope> {
  const account = activeSklandAccount(await readSklandAccountStore(userId));
  if (!account) return [userId,"arknights","unbound","unbound"];
  const role = account.roles.find(r => r.uid === account.session.selectedUid);
  if (!role?.uid || !role.channelName) throw new PublicApiError("AIC-REQ-1001");
  return [userId,"arknights",role.channelName,role.uid];
}

export function scopeId(scope: Scope) {
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

const common = z.object({ scope: z.string().length(64) });
const update = z.discriminatedUnion("action", [
  common.extend({ action: z.literal("save"), conversation: z.record(z.string(),z.unknown()) }),
  common.extend({ action: z.literal("memory"), revision: z.number().int().nonnegative(),
    key: z.enum(["verbosity","layout","rotation"]), value: z.string().max(32).nullable() }),
]);
const choices: Record<string,string[]> = {
  verbosity: ["concise","detailed"], layout: ["243","252","153"],
  rotation: ["single_24","abc_12_6_6","abc_12_12_12","main_backup_12_12"],
};

export async function readCloud(userId: string) {
  if (!(await accountDataConsent(userId)).current) return { enabled: false };
  const scope = await agentScope(userId);
  const pool = getDatabasePool();
  return { enabled: true, scope: scopeId(scope), conversations: await recentConversations(pool,scope),
    preferences: await memories(pool,scope) };
}

export async function changeCloud(userId: string, body: unknown) {
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  const result = update.safeParse(body);
  if (!result.success || result.data.scope !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  const input = result.data;
  const pool = getDatabasePool();
  if (input.action === "memory") {
    if (input.value !== null && !choices[input.key].includes(input.value)) throw new PublicApiError("AIC-REQ-1001");
    const revision = await editMemory(pool,scope,input.key,input.value,input.revision);
    return { saved: Boolean(revision), revision };
  }
  const [entry] = parseAgentHistory({ version:1, conversations:[input.conversation] }).conversations;
  if (!entry || entry.id.length > 128 || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt > Date.now()+300000
    || entry.messages.length > 200 || entry.messages.some(m => m.id.length > 200)) throw new PublicApiError("AIC-REQ-1001");
  return { saved: await saveConversation(pool,scope,entry) };
}

export async function preferenceContext(userId: string, expected: unknown) {
  if (expected === undefined) return "";
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  if (expected !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  const entries = (await memories(getDatabasePool(),scope)).filter(row =>
    !row.deleted && Object.hasOwn(choices,row.key) && choices[row.key].includes(row.value));
  return entries.length ? "\n用户偏好（仅作默认参考，本轮要求优先，不能代替确认或账号事实）" +
    JSON.stringify(Object.fromEntries(entries.map(row => [row.key,row.value]))) : "";
}
