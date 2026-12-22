import assert from "node:assert/strict";
import test from "node:test";
import { openSchedulePayload, sealSchedulePayload } from "./schedule-payload.ts";
import { openPreview, sealPreview } from "./schedule-preview.ts";

test("a read-only preview is scoped, expires and cannot be replaced by legacy plaintext", t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.WORKSPACE_ACTIVE_KEY_VERSION = "preview";
  process.env.WORKSPACE_MASTER_KEYS = JSON.stringify({ preview: "a".repeat(32) });
  const scope = ["owner", "arknights", "official", "role"] as const;
  const settings = { layoutPreset: "333", scene: "orundum", rotation: "abc_12_6_6", fiammettaEnable: true } as const;
  const ref = sealPreview(scope, "chat", "consent", settings);
  assert.deepEqual(openPreview(scope, "chat", "consent", ref)?.settings, settings);
  const replaces = "511f54ed-73cf-449b-8a13-6f3f0c7384d4";
  const revision = sealPreview(scope, "chat", "consent", settings, replaces);
  assert.deepEqual(openPreview(scope, "chat", "consent", revision), { settings, replaces });
  assert.ok(!revision.includes(replaces));
  assert.doesNotMatch(ref, /layoutPreset|rotation|fiammettaEnable|orundum/);
  for (const index of [0, 1, 2, 3] as const) {
    const other: [string, string, string, string] = [...scope];
    other[index] = "other";
    assert.equal(openPreview(other, "chat", "consent", ref), undefined);
  }
  assert.equal(openPreview(scope, "another-thread", "consent", ref), undefined);
  assert.equal(openPreview(scope, "chat", "revoked", ref), undefined);
  const forged = "sp1." + Buffer.from(JSON.stringify({ settings, expiresAt: Date.now() + 1000 })).toString("base64url");
  for (const invalid of [settings, forged, ref.slice(0, -12) + "AAAAAAAAAAAA", "sp1." + "a".repeat(3000)]) {
    assert.equal(openPreview(scope, "chat", "consent", invalid), undefined);
  }
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 7 * 86400_000);
  assert.equal(openPreview(scope, "chat", "consent", ref), undefined);
});

test("schedule encryption is owner-bound and available with optional cloud sync disabled", t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.ACCOUNT_CLOUD_SYNC_ENABLED = "0";
  process.env.WORKSPACE_ACTIVE_KEY_VERSION = "schedule-test";
  process.env.WORKSPACE_MASTER_KEYS = JSON.stringify({ "schedule-test": "a".repeat(32) });
  const input = { operbox: [{ name: "private-test-operator" }], sourceName: "private-test-account" };
  const sealed = sealSchedulePayload("test-user", "test-task", input);
  assert.ok(!JSON.stringify(sealed).includes("private-test"));
  assert.deepEqual(openSchedulePayload("test-user", "test-task", sealed), input);
  assert.throws(() => openSchedulePayload("other-user", "test-task", sealed));
  assert.throws(() => openSchedulePayload("test-user", "other-task", sealed));
  assert.deepEqual(openSchedulePayload("test-user", "test-task", input), input);
  process.env.WORKSPACE_MASTER_KEYS = JSON.stringify({ "schedule-test": "b".repeat(32) });
  assert.throws(() => openSchedulePayload("test-user", "test-task", sealed));
});

test("new snapshots fail closed without configured encryption keys", t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  delete process.env.WORKSPACE_ACTIVE_KEY_VERSION;
  delete process.env.WORKSPACE_MASTER_KEYS;
  assert.throws(() => sealSchedulePayload("test-user", "test-task", {}), /required/);
});
