import assert from "node:assert/strict";
import test from "node:test";
import { openSchedulePayload, sealSchedulePayload } from "./schedule-payload.ts";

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
