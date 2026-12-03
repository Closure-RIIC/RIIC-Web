import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import type { SklandSessionPayload } from "./session.ts";
register("../../../../scripts/ts-path-loader.mjs", import.meta.url);

test("Endfield reads require current role AND server membership; QR owners are isolated", async context => {
  const calls: unknown[] = [];
  let sessionReads = 0;
  let refreshedToken: string | null = null;
  let refreshedAtValue: number | null = null;
  await context.mock.module(new URL("./adapter.ts", import.meta.url), { namedExports: {
    withSklandSession: async (session: SklandSessionPayload, read: (value: typeof client) => Promise<unknown>) => {
      sessionReads++;
      const nextSession = {
        ...session,
        ...(refreshedToken ? { token: refreshedToken } : {}),
        ...(refreshedAtValue !== null ? { refreshedAt: refreshedAtValue } : {}),
      };
      return { session: nextSession, result: await read(client) };
    },
    SklandServiceError: class extends Error {},
    withSklandCredential: async () => { throw new Error("not used"); },
    startScan: async (...args: unknown[]) => { calls.push(args); return {}; },
    consumeScan: (...args: unknown[]) => { calls.push(args); },
    scanCompletionSignal: () => new AbortController().signal,
    pollSklandIdentity: async () => ({ status: "expired" }),
  } });
  const { EndfieldRoleUnavailableError, readEndfieldSnapshot, startEndfieldScan, consumeEndfieldScan, endfieldSync, invalidateEndfieldSnapshots } = await import("./endfield-adapter.ts");
  const { EndfieldDataError } = await import("@riic/endfield-skland/model");
  let charNum = 1;
  let reads = 0, inventoryReads = 0, returnedId = "role";
  let inventoryWait: Promise<void> = Promise.resolve();
  let failDetails = false;
  let omitLevel = false;
  let bindingOverride: unknown = null;
  const client = {
    storage: { getItem: async () => "fixture" },
    $fetch: async () => { inventoryReads++; await inventoryWait; throw new Error("inventory temporarily unavailable"); },
    collections: { player: {
    getBinding: async () => bindingOverride ?? ({ list: [{ appCode: "endfield", bindingList: [{ uid: "uid", roles: [{ roleId: "role", serverId: "server" }] }] }] }),
    getEndfieldDetails: async (selected: { roleId: string; serverId: string }) => {
      reads++; assert.deepEqual(selected, { roleId: "role", serverId: "server" });
      if (failDetails) throw new Error("detail read failed");
      return { detail: { base: { roleId: returnedId, name: "Test", charNum }, chars: [{ id: "char", charData: { name: "Operator" }, evolvePhase: 0, ...(omitLevel ? {} : { level: 1 }) }] } };
    },
  } } };
  await assert.rejects(readEndfieldSnapshot(client, { roleId: "someone-else", serverId: "server" }), error => {
    assert.ok(error instanceof EndfieldRoleUnavailableError, "Unbound role must throw EndfieldRoleUnavailableError");
    assert.match(error.message, /不属于/);
    return true;
  });
  await assert.rejects(readEndfieldSnapshot(client, { roleId: "role", serverId: "another-server" }), error => {
    assert.ok(error instanceof EndfieldRoleUnavailableError);
    assert.match(error.message, /不属于/);
    return true;
  });
  assert.equal(reads, 0);
  assert.equal(inventoryReads, 0, "Unowned roles must never trigger inventory reads");
  // Structurally corrupted binding payloads (including non-boolean isDelete/isBanned flags)
  // must throw EndfieldDataError (422), NOT EndfieldRoleUnavailableError (404), and never trigger detail/inventory reads.
  for (const corrupted of [
    { list: [{ appCode: "endfield", bindingList: [{ uid: "uid", roles: null }] }] },
    { list: [{ appCode: "endfield", bindingList: [{ uid: "uid", roles: [{ roleId: "role" }] }] }] },
    { list: [{ appCode: "endfield", bindingList: [{ uid: "uid", isDelete: 1, roles: [{ roleId: "role", serverId: "server" }] }] }] },
    { list: [{ appCode: "endfield", bindingList: [{ uid: "uid", roles: [{ roleId: "role", serverId: "server", isBanned: "true" }] }] }] },
  ]) {
    bindingOverride = corrupted;
    await assert.rejects(readEndfieldSnapshot(client, { roleId: "role", serverId: "server" }), error => {
      assert.ok(error instanceof EndfieldDataError, "Corrupted binding must throw EndfieldDataError");
      assert.equal(error instanceof EndfieldRoleUnavailableError, false, "Corrupted binding must not be misclassified as confirmed unbinding");
      return true;
    });
  }
  assert.equal(reads, 0, "Corrupted binding payloads or non-boolean status flags must never trigger detail reads");
  assert.equal(inventoryReads, 0, "Corrupted binding payloads or non-boolean status flags must never trigger inventory reads");
  bindingOverride = null;
  const snapshot = await readEndfieldSnapshot(client, { roleId: "role", serverId: "server" });
  assert.equal(snapshot.role.roleId, "role");
  assert.equal(snapshot.inventory.status, "unavailable", "Inventory failure must not block the character dashboard");
  assert.equal(inventoryReads, 2);
  omitLevel = true;
  await assert.rejects(readEndfieldSnapshot(client, { roleId: "role", serverId: "server" }), error => {
    assert.ok(error instanceof EndfieldDataError, "Malformed details must throw EndfieldDataError");
    assert.equal(error instanceof EndfieldRoleUnavailableError, false, "Malformed details on a valid role must not be classified as unbound role");
    return true;
  });
  omitLevel = false;
  returnedId = "wrong-role";
  await assert.rejects(readEndfieldSnapshot(client, { roleId: "role", serverId: "server" }), error => {
    assert.ok(error instanceof EndfieldDataError);
    assert.equal(error instanceof EndfieldRoleUnavailableError, false);
    assert.match(error.message, /不一致/);
    return true;
  });
  const { TERMS_VERSION, PRIVACY_VERSION } = await import("@riic/platform/legal-policy");
  await startEndfieldScan("website-user", "local", { termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
  consumeEndfieldScan("scan", "website-user");
  assert.equal((calls[0] as string[])[0], "endfield:website-user");
  assert.equal((calls[0] as string[])[3], "website-user", "Quota belongs to the website account, not the game namespace");
  assert.deepEqual(calls[1], ["scan", "endfield:website-user"]);
  returnedId = "role";
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const session: SklandSessionPayload = { version: 3, cred: "fixture", token: "fixture-token", dId: "device", userId: "skland-user",
    selectedUid: "", refreshedAt: 0, expiresAt: Date.now() + 60000, policyConsent: { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: 0 } };
  const selected = { roleId: "role", serverId: "server" };
  const identity = { userId: "website-user", accountId: "account", force: true };
  charNum = 2; // Card currently exposes only one of two characters.
  const coalesced = await Promise.all(Array.from({ length: 20 }, () => endfieldSync(session, selected, identity)));
  assert.equal(sessionReads, 1, "credential setup/refresh must be inside the coalesced task");
  assert.equal(coalesced.every(item => item.result.rosterComplete === false), true);
  charNum = 1; // Upstream now reports a complete card.
  context.mock.timers.tick(3_999);
  assert.equal((await endfieldSync(session, selected, { ...identity, force: false })).result.rosterComplete, false, "incomplete snapshot stays cached within its 4s short TTL");
  assert.equal(sessionReads, 1);
  context.mock.timers.tick(1);
  assert.equal((await endfieldSync(session, selected, { ...identity, force: false })).result.rosterComplete, true, "incomplete snapshot expires automatically after 4s");
  assert.equal(sessionReads, 2);
  charNum = 2;
  context.mock.timers.tick(10_000);
  assert.equal((await endfieldSync(session, selected, { ...identity, force: false })).result.rosterComplete, true, "complete snapshot retains its 30s TTL");
  assert.equal(sessionReads, 2);
  assert.equal((await endfieldSync(session, selected, identity)).result.rosterComplete, false, "force=true bypasses the 30s complete cache");
  assert.equal(sessionReads, 3);
  charNum = 1;
  refreshedToken = "refreshed-token-1";
  refreshedAtValue = 1_014_000;
  const cachedFromArkA = await endfieldSync({ ...session, selectedUid: "ark-A" }, selected, identity);
  assert.equal(cachedFromArkA.result.rosterComplete, true, "force=true bypasses the 4s incomplete cache");
  assert.equal(cachedFromArkA.session.selectedUid, "ark-A");
  assert.equal(cachedFromArkA.session.token, "refreshed-token-1");
  assert.equal(sessionReads, 4);
  // Cache hit within 30s TTL must preserve the caller's live Arknights selectedUid ("ark-B") while still merging refreshed credential fields.
  const hitFromArkB = await endfieldSync({ ...session, selectedUid: "ark-B" }, selected, { ...identity, force: false });
  assert.equal(sessionReads, 4, "same cred/token within 30s TTL must hit snapshot cache");
  assert.equal(hitFromArkB.session.selectedUid, "ark-B", "cached Endfield snapshot must never overwrite Arknights selectedUid");
  assert.equal(hitFromArkB.session.token, "refreshed-token-1");
  assert.equal(hitFromArkB.session.refreshedAt, 1_014_000);
  refreshedToken = null;
  refreshedAtValue = null;
  // Verify token rotation and invalidation with force=false inside TTL so cache-key and eviction logic are genuinely tested.
  await endfieldSync({ ...session, token: "new-token" }, selected, { ...identity, force: false });
  assert.equal(sessionReads, 5, "a refreshed credential must never receive an older cached session even with force=false");
  invalidateEndfieldSnapshots(identity.userId);
  await endfieldSync({ ...session, token: "new-token" }, selected, { ...identity, force: false });
  assert.equal(sessionReads, 6, "invalidation must evict cached snapshots for subsequent force=false reads");
  context.mock.timers.reset();
  let finishInventory!: () => void;
  inventoryWait = new Promise(resolve => { finishInventory = resolve; });
  failDetails = true;
  let settled = false;
  const failedRead = readEndfieldSnapshot(client, selected).catch(error => { settled = true; assert.match(error.message, /detail read failed/); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "a failing detail read cannot release capacity while calculator requests remain active");
  finishInventory();
  await failedRead;
  assert.equal(settled, true);
});
