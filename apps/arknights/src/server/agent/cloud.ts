import type { UIMessage } from "ai";
import type { PoolClient } from "pg";
import type { GuardedAgentModelPorts } from "@riic/agent-core/gateway/guarded-model";
import { beginTurn, finishTurn, previousPreferenceEvidence, questionText, storedTurnHistory } from "./cloud-turn.ts";
import { allowedPreference, choices, explicitPreferences, inferredPreferences, preferencePrompt, requestsMemoryWrite } from "@riic/agent-core/memory/preferences";
import { z } from "zod";
import { getDatabasePool } from "@riic/platform-server/db";
import { accountConsentGeneration, accountDataConsent, requireAccountDataConsent } from "@riic/platform-server/data-consent";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { PublicApiError } from "@riic/platform-server/api-contract";
import {
  scopeId, editMemory, importConversation, listL1Memory, listThreads, lockConsent, memories, mutateL1Memory,
  readThread, recentConversations, recordMemory, saveConversation, withCloudConsent, type Scope,
} from "./cloud-store.ts";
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
    modeRevision: z.number().int().nonnegative().default(0), key: z.enum([...Object.keys(choices), "memoryMode"]), value: z.string().max(32).nullable() }),
]);

export async function readCloud(userId: string) {
  const scope = await agentScope(userId);
  const local = { enabled: false, localScope: scopeId(scope) };
  if (!(await accountDataConsent(userId)).current) return local;
  try {
    return await withCloudConsent(getDatabasePool(), userId, async tx => ({ enabled: true, serverTurns: true,
      scope: scopeId(scope), conversations: await recentConversations(tx,scope), preferences: await memories(tx,scope) }));
  } catch (error) {
    if (error instanceof PublicApiError && error.code === "AIC-DATA-8001") return local;
    throw error;
  }
}

function parsed<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new PublicApiError("AIC-REQ-1001");
  return result.data;
}

const threadId = z.string().regex(/^[\w:-]{1,128}$/);
const gameId = z.literal("arknights").default("arknights");
const roleId = z.string().min(1).max(128).optional();
const limit = z.string().regex(/^[1-9]\d?$/).transform(Number).optional();
const cursorSchema = z.object({ time: z.iso.datetime({ precision: 6 }), id: z.string().min(1).max(128) }).strict();

function decodeCursor(cursor?: string) {
  if (cursor === undefined) return undefined;
  if (!/^[A-Za-z0-9_-]{1,1000}$/.test(cursor)) throw new PublicApiError("AIC-REQ-1001");
  try {
    return parsed(cursorSchema, JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new PublicApiError("AIC-REQ-1001");
  }
}

function checkRole(scope: Scope, expected?: string) {
  if (expected !== undefined && expected !== scope[3]) throw new PublicApiError("AIC-DATA-8004");
}

export async function readThreadPage(userId: string, search: URLSearchParams) {
  const input = parsed(z.object({ gameId, limit, cursor: z.string().optional(), scope: common.shape.scope.optional() }).strict(), Object.fromEntries(search));
  const cursor = decodeCursor(input.cursor);
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  if (input.scope !== undefined && input.scope !== scopeId(scope)) throw new PublicApiError("AIC-DATA-8004");
  const { threads, nextCursor } = await withCloudConsent(getDatabasePool(), userId,
    tx => listThreads(tx, scope, input.limit ?? 20, cursor));
  return { threads, nextCursor: nextCursor ? Buffer.from(JSON.stringify(nextCursor)).toString("base64url") : null };
}

export async function readThreadDetail(userId: string, id: string, expectedScope?: string) {
  // Original cloud clients could store IDs outside the current chat ID format.
  const key = parsed(z.string().min(1).max(128), id);
  const expected = parsed(common.shape.scope.optional(), expectedScope);
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  if (expected !== undefined && expected !== scopeId(scope)) throw new PublicApiError("AIC-DATA-8004");
  const thread = await withCloudConsent(getDatabasePool(), userId, tx => readThread(tx, scope, key));
  if (!thread) throw new PublicApiError("AIC-DATA-8004");
  return thread;
}

const importThreadSchema = common.extend({ conversation: z.record(z.string(), z.unknown()) }).strict();
export async function importLocalThread(userId: string, raw: unknown) {
  const input = parsed(importThreadSchema, raw);
  const entry = parseConversation(input.conversation);
  parsed(threadId, entry.id);
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  if (input.scope !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  return importConversation(getDatabasePool(), scope, entry);
}

export async function readMemoryGroups(userId: string, search: URLSearchParams) {
  const input = parsed(z.object({ gameId, roleId }).strict(), Object.fromEntries(search));
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  checkRole(scope, input.roleId);
  return withCloudConsent(getDatabasePool(), userId, tx => listL1Memory(tx, scope));
}

const memoryVersion = z.number().int().nonnegative().max(2147483647);
const createMemory = z.object({ gameId, roleId, key: z.enum(Object.keys(choices)),
  value: z.string().max(32), expectedVersion: memoryVersion.default(0) }).strict();
const patchMemory = z.object({ value: z.string().max(32), expectedVersion: memoryVersion.positive() }).strict();

export async function createL1Memory(userId: string, raw: unknown) {
  const input = parsed(createMemory, raw);
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  checkRole(scope, input.roleId);
  return mutateL1Memory(getDatabasePool(), scope, input);
}

export async function editL1Memory(userId: string, id: string, raw: unknown) {
  const input = parsed(patchMemory, raw);
  await requireAccountDataConsent(userId);
  return mutateL1Memory(getDatabasePool(), await agentScope(userId), { id, ...input });
}

export async function deleteL1Memory(userId: string, id: string, search: URLSearchParams) {
  const { expectedVersion } = parsed(z.object({ expectedVersion:
    z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(memoryVersion).optional() }).strict(), Object.fromEntries(search));
  await requireAccountDataConsent(userId);
  return mutateL1Memory(getDatabasePool(), await agentScope(userId), { id, value: null, expectedVersion });
}

function parseConversation(raw: unknown) {
  const [entry] = parseAgentHistory({ version:1, conversations:[raw] }).conversations;
  if (!entry || entry.id.length > 128 || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt > Date.now()+300000
    || entry.messages.length > 200 || entry.messages.some(m => m.id.length > 200)) throw new PublicApiError("AIC-REQ-1001");
  return entry;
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
      : input.value !== null && !allowedPreference(input.key, input.value)) {
      throw new PublicApiError("AIC-REQ-1001");
    }
    const revision = await editMemory(pool,scope,input.key,input.value,input.revision,input.modeRevision);
    return { saved: Boolean(revision), revision };
  }
  const version = await saveConversation(pool, scope, parseConversation(input.conversation), input.version);
  return { saved: Boolean(version), version };
}

export async function preferenceContext(userId: string, expected: unknown) {
  if (expected === undefined) return "";
  await requireAccountDataConsent(userId);
  const scope = await agentScope(userId);
  if (expected !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  return withCloudConsent(getDatabasePool(), userId, async tx => preferencePrompt(await memories(tx, scope)));
}

export async function prepareCloudTurn(userId: string, thread: string, question: UIMessage,
  options: { cloudVersion?: unknown; cloudScope?: unknown; trigger?: unknown; modelId?: string }) {
  const { cloudVersion: version, cloudScope: expected } = options;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || version >= 2147483647) {
    throw new PublicApiError("AIC-REQ-1001");
  }
  const scope = await agentScope(userId);
  if (expected !== scopeId(scope)) throw new PublicApiError("AIC-REQ-1001");
  const pool = getDatabasePool();
  if (question?.role !== "user" || !Array.isArray(question.parts) || question.parts.some(part => !part)) {
    throw new PublicApiError("AIC-REQ-1001");
  }
  const retry = options.trigger === "regenerate-message";
  const text = retry ? "" : questionText(question);
  const changes = explicitPreferences(text);
  // A correction or deletion must suppress the old value in this very turn.
  // Check the snapshot again inside admission, before sending anything upstream.
  const { entries, consentGeneration, history } = await withCloudConsent(pool, userId, async tx => ({
    entries: await memories(tx, scope),
    consentGeneration: await accountConsentGeneration(tx, userId),
    history: version ? await storedTurnHistory(tx, scope, thread, version) : undefined,
  }));
  const stale = () => new PublicApiError("AIC-DATA-8005", { message: "对话已在其他设备更新，请刷新后继续。" });
  if (version && !history) throw stale();
  const turn = { thread, version, scope, question, modelId: options.modelId, retry, revision: history?.revision };
  const mode = entries.find(entry => entry.key === "memoryMode");
  const modeRevision = text && mode?.value !== "off" ? mode?.revision ?? 0 : undefined;
  const preferences = preferencePrompt(entries.filter(entry => !changes.some(change => change.key === entry.key)));
  // A worker recovering a crashed cloud run must not debit a reply that
  // never committed. Only promote delivery inside the settlement transaction.
  let delivered = false;
  const billing: Pick<GuardedAgentModelPorts, "markRunDelivered" | "settleAgentRun"> = {
    async markRunDelivered() { delivered = true; },
    async settleAgentRun(id, state, reply) {
      const { billingTransaction, settleAgentRun } = await import("../billing/agent-accounting.ts");
      await billingTransaction(async tx => {
        const authorized = await lockConsent(tx, userId) && await accountConsentGeneration(tx, userId) === consentGeneration;
        await settleAgentRun(id, state, tx, async () => {
          // Revocation purges the thread without retroactively waiving delivered output.
          if (!authorized) return delivered;
          if (!reply || !await finishTurn(tx, turn, reply)) return false;
          if (text && modeRevision !== undefined) {
            const mode = (await memories(tx, scope)).find(entry => entry.key === "memoryMode");
            if (mode?.value !== "off" && (mode?.revision ?? 0) === modeRevision) {
              await recordMemory(tx, scope, inferredPreferences(text, await previousPreferenceEvidence(tx, scope, thread)), "inferred", thread);
            }
          }
          return delivered;
        });
      });
    },
  };
  return {
    scope, version: version + 1, preferences, consentGeneration, billing,
    history: history?.messages, summary: history?.summary,
    async begin(tx: PoolClient) {
      // Serialize with consent revocation just like workspace writes.
      if (!await lockConsent(tx, userId)) throw new PublicApiError("AIC-DATA-8001");
      const current = await memories(tx, scope);
      if (current.length !== entries.length || current.some(({ key, revision }, index) =>
        key !== entries[index].key || revision !== entries[index].revision)) {
        throw new PublicApiError("AIC-DATA-8005", { message: "偏好已在其他设备更新，请刷新后重试。" });
      }
      if (!await beginTurn(tx, { ...turn, preferenceEvidence: modeRevision !== undefined })) {
        throw stale();
      }
      if (changes.length) await recordMemory(tx, scope, changes, "explicit", thread,
        { current, restore: requestsMemoryWrite(text) });
    },
  };
}
