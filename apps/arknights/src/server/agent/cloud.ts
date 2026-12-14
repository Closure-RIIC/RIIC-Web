import type { UIMessage } from "ai";
import type { PoolClient } from "pg";
import { beginTurn, finishTurn, storedSummary } from "./cloud-turn.ts";
import { allowedPreference, preferencePrompt } from "@riic/agent-core/memory/preferences";
import { z } from "zod";
import { getDatabasePool } from "@riic/platform-server/db";
import { accountDataConsent, requireAccountDataConsent } from "@riic/platform-server/data-consent";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { scopeId, editMemory, memories, recentConversations, saveConversation, type Scope } from "./cloud-store.ts";
import { parseAgentHistory } from "../../agent-history.ts";

export async function agentScope(userId: string): Promise<Scope> {
  const account = activeSklandAccount(await readSklandAccountStore(userId));
  if (!account) return [userId,"arknights","unbound","unbound"];
  const role = account.roles.find(r => r.uid === account.session.selectedUid);
  if (!role?.uid || !role.channelName) throw new PublicApiError("AIC-REQ-1001");
  return [userId,"arknights",role.channelName,role.uid];
}

export { scopeId } from "./cloud-store.ts";

const common = z.object({ scope: z.string().length(64) });
const update = z.discriminatedUnion("action", [
  common.extend({ action: z.literal("save"), version: z.number().int().nonnegative().default(0), conversation: z.record(z.string(),z.unknown()) }),
  common.extend({ action: z.literal("memory"), revision: z.number().int().nonnegative(),
    modeRevision: z.number().int().nonnegative().default(0), key: z.enum(["verbosity","layout","rotation","memoryMode"]), value: z.string().max(32).nullable() }),
]);

export async function readCloud(userId: string) {
  if (!(await accountDataConsent(userId)).current) return { enabled: false };
  const scope = await agentScope(userId);
  const pool = getDatabasePool();
  return { enabled: true, serverTurns: true, scope: scopeId(scope), conversations: await recentConversations(pool,scope),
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
    if (input.key === "memoryMode"
      ? input.value !== "off" && input.value !== "on"
      : input.value !== null && !allowedPreference(input.key, input.value)) throw new PublicApiError("AIC-REQ-1001");
    const revision = await editMemory(pool,scope,input.key,input.value,input.revision,input.modeRevision);
    return { saved: Boolean(revision), revision };
  }
  const [entry] = parseAgentHistory({ version:1, conversations:[input.conversation] }).conversations;
  if (!entry || entry.id.length > 128 || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt > Date.now()+300000
    || entry.messages.length > 200 || entry.messages.some(m => m.id.length > 200)) throw new PublicApiError("AIC-REQ-1001");
  const version = await saveConversation(pool, scope, entry, input.version);
  return { saved: Boolean(version), version };
}

export async function preferenceContext(userId: string, expected: unknown) {
  if (expected === undefined) return "";
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  if (expected !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  return preferencePrompt(await memories(getDatabasePool(), scope));
}

export async function prepareCloudTurn(userId: string, thread: string, question: UIMessage,
  options: { cloudVersion?: unknown; cloudScope?: unknown; trigger?: unknown }) {
  const { cloudVersion: version, cloudScope: expected } = options;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || version >= 2147483647) {
    throw new PublicApiError("AIC-REQ-1001");
  }
  const scope = await agentScope(userId);
  if (expected !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  const pool = getDatabasePool();
  const turn = { thread, version, scope, question, retry: options.trigger === "regenerate-message" };
  return {
    scope, version: version + 1,
    summary: version && version >= 100 ? await storedSummary(pool, scope, thread, version) : undefined,
    async begin(tx: PoolClient) {
      // Serialize with consent revocation just like workspace writes.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      await requireAccountDataConsent(userId);
      if (!await beginTurn(tx, turn)) {
        throw new PublicApiError("AIC-REQ-1001", { message: "对话已在其他设备更新，请刷新后继续。" });
      }
    },
    async finish(reply: UIMessage) {
      const { billingTransaction } = await import("../billing/agent-accounting.ts");
      await billingTransaction(async tx => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
        if (!(await accountDataConsent(userId)).current) return;
        await finishTurn(tx, turn, reply);
      });
    },
  };
}
