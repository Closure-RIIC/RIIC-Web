import { endfieldRolesFromBinding, normalizeEndfieldSnapshot, EndfieldDataError, type EndfieldRole } from "@riic/endfield-skland/model";
import { consumeScan, pollSklandIdentity, scanCompletionSignal, startScan, withSklandSession, withSklandCredential, SklandServiceError } from "./adapter";
import type { SklandPolicyConsentRequest } from "@riic/platform/legal-policy";
import { mergeSklandCredential, type SklandPolicyConsent, type SklandSessionCredential, type SklandSessionPayload } from "./session";
import { rolesFromBinding } from "./normalize";
import { readEndfieldCalculatorData, type EndfieldInventoryClient } from "./endfield-inventory.ts";
import { createSnapshotCache, SnapshotCapacityError } from "../snapshot-cache";
import { createHash } from "node:crypto";

function arknightsRoleUidsFromBinding(binding: Parameters<typeof rolesFromBinding>[0]): string[] {
  try {
    return rolesFromBinding(binding).map(role => role.uid);
  } catch {
    return [];
  }
}

const COMPLETE_SNAPSHOT_TTL_MS = 30_000;
const INCOMPLETE_SNAPSHOT_TTL_MS = 4_000;
const snapshots = createSnapshotCache<{ credential: SklandSessionCredential; result: Awaited<ReturnType<typeof readEndfieldSnapshot>> }>({
  ttlMs: COMPLETE_SNAPSHOT_TTL_MS,
  resolveTtlMs: value => value.result.rosterComplete ? COMPLETE_SNAPSHOT_TTL_MS : INCOMPLETE_SNAPSHOT_TTL_MS,
});
export const invalidateEndfieldSnapshots = snapshots.invalidateOwner;

const scanOwner = (owner: string) => `endfield:${owner}`;
export function startEndfieldScan(owner: string, ip: string, consent: SklandPolicyConsentRequest) {
  return startScan(scanOwner(owner), ip, consent, owner);
}
export function consumeEndfieldScan(scanId: string, owner: string) {
  consumeScan(scanId, scanOwner(owner));
}
export function endfieldScanCompletionSignal(scanId: string, owner: string, signal?: AbortSignal) {
  return scanCompletionSignal(scanId, scanOwner(owner), signal);
}
export async function pollEndfieldScan(scanId: string, owner: string, signal: AbortSignal) {
  const result = await pollSklandIdentity(scanId, scanOwner(owner), signal);
  if (!result.session) return { status: result.status, processing: result.processing };
  const completionSignal = endfieldScanCompletionSignal(scanId, owner, signal);
  const loaded = await withSklandSession(result.session, async client => {
    const binding = await client.collections.player.getBinding();
    return {
      roles: endfieldRolesFromBinding(binding),
      arknightsRoleUids: arknightsRoleUidsFromBinding(binding),
    };
  });
  completionSignal.throwIfAborted();
  if (!loaded.result.roles.length) throw new EndfieldDataError("该森空岛账号没有可用的终末地角色。");
  return {
    status: "authenticated" as const,
    session: loaded.session,
    result: loaded.result.roles,
    arknightsRoleUids: loaded.result.arknightsRoleUids,
  };
}

export async function endfieldCredential(credential: { cred: string; token: string }, consent: SklandPolicyConsent) {
  const loaded = await withSklandCredential(credential, consent, async client => {
    const binding = await client.collections.player.getBinding();
    const roles = endfieldRolesFromBinding(binding);
    if (!roles.length) throw new EndfieldDataError("该森空岛账号没有可用的终末地角色。");
    return { roles, arknightsRoleUids: arknightsRoleUidsFromBinding(binding) };
  });
  return {
    session: loaded.session,
    result: loaded.result.roles,
    arknightsRoleUids: loaded.result.arknightsRoleUids,
  };
}

export async function endfieldRoles(session: SklandSessionPayload) {
  return withSklandSession(session, async client => endfieldRolesFromBinding(await client.collections.player.getBinding()));
}

export class EndfieldRoleUnavailableError extends EndfieldDataError {}

type EndfieldReader = EndfieldInventoryClient & { collections: { player: {
  getBinding: () => Promise<unknown>;
  getEndfieldDetails: (role: { roleId: string; serverId: string }) => Promise<unknown>;
} } };
export async function readEndfieldSnapshot(client: EndfieldReader, selected: Pick<EndfieldRole, "roleId" | "serverId">) {
  // Recheck membership for each read. The browser cannot supply an arbitrary role.
  const roles = endfieldRolesFromBinding(await client.collections.player.getBinding());
  const role = roles.find(item => item.roleId === selected.roleId && item.serverId === selected.serverId);
  if (!role) throw new EndfieldRoleUnavailableError("该角色不属于当前森空岛账号，请重新选择。");
  // Hold the admission slot until every parallel read settles, including after a detail failure.
  const [details, calculator] = await Promise.allSettled([
    client.collections.player.getEndfieldDetails({ roleId: role.roleId, serverId: role.serverId }),
    readEndfieldCalculatorData(client, role),
  ]);
  if (details.status === "rejected") throw details.reason;
  if (calculator.status === "rejected") throw calculator.reason;
  const snapshot = normalizeEndfieldSnapshot(details.value);
  if (snapshot.role.roleId !== role.roleId) throw new EndfieldDataError("返回的角色与选择不一致，请重新同步。");
  return { ...snapshot, ...calculator.value };
}

export async function endfieldSync(session: SklandSessionPayload, selected: Pick<EndfieldRole, "roleId" | "serverId">, identity?: { userId: string; accountId: string; force?: boolean }) {
  // Coalesce credential refresh too, before taking an upstream admission slot.
  const load = () => withSklandSession(session, client => readEndfieldSnapshot(client, selected));
  if (!identity) return load();
  try {
    const cached = await snapshots.read({
      userId: identity.userId, game: "endfield", accountId: `${identity.accountId}:${createHash("sha256").update(session.cred).update("\0").update(session.token).digest("hex")}`,
      serverId: selected.serverId, roleId: selected.roleId, version: 1,
    }, async () => {
      const loaded = await load();
      // Cache only refreshed credential fields and snapshot data, never other apps' session state (e.g. Arknights selectedUid).
      return {
        credential: {
          cred: loaded.session.cred,
          token: loaded.session.token,
          refreshedAt: loaded.session.refreshedAt,
          expiresAt: loaded.session.expiresAt,
        },
        result: loaded.result,
      };
    }, identity.force);
    return { session: mergeSklandCredential(session, cached.credential), result: cached.result };
  } catch (error) {
    if (error instanceof SnapshotCapacityError) throw new SklandServiceError("RATE_LIMITED", "森空岛同步繁忙，请稍后再试。", 429);
    throw error;
  }
}
