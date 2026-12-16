import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as crypto from "node:crypto";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = ts.transpileModule(readFileSync(new URL("./arkgacha-sync.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const scope = { owner: "test", uid: "1001", accountId: "primary" };

function setup() {
  const calls: Record<string, string>[] = [];
  const responses: object[] = [];
  const deps: Record<string, object> = {
    "@tanstack/react-start/server-only": {},
    "node:crypto": crypto,
    "@riic/platform-server/api-contract": { PublicApiError: Error },
    "@riic/platform-server/db": { getDatabasePool: () => ({ query: async () => {} }) },
    "./arkgacha-client.ts": {
      callArkGacha: async (body: Record<string, string>) => {
        calls.push(body);
        return responses.shift();
      },
    },
  };
  const service = {} as typeof import("./arkgacha-sync");
  let now = 1;
  runInNewContext(source, {
    exports: service, require: (name: string) => deps[name], Buffer, Date: { now: () => now },
    process: { env: { SKLAND_SESSION_SECRET: "local-only", GACHA_API_KEY: "demo", GACHA_APP_SECRET: "test" } },
  });
  return { ...service, responses, calls, expire() { now += 180_001; } };
}

test("ArkGacha requires fresh consent before obtaining any role credential", async () => {
  const svc = setup();
  let requests = 0;
  const resolve = async () => { requests++; return "role-token"; };
  await assert.rejects(svc.startArkGacha(scope, { mode: "skland" }, resolve));
  assert.equal(requests, 0);
  assert.equal(svc.calls.length, 0);
  svc.responses.push({ queueId: "queue" });
  await svc.startArkGacha(scope, { consent: true, mode: "skland" }, resolve);
  assert.equal(requests, 1);
  assert.equal(svc.calls[0].token, "role-token");
});

test("task ticket is scoped and expires before more requests are made", async () => {
  const svc = setup();
  svc.responses.push({ queueId: "queue" });
  const { ticket } = await svc.startArkGacha(scope, { mode: "manual", token: "demo", consent: true }, async () => assert.fail());
  for (const altered of [{ owner: "second" }, { uid: "2002" }, { accountId: "secondary" }]) {
    await assert.rejects(svc.pollArkGacha({ ...scope, ...altered }, ticket));
  }
  await assert.rejects(svc.pollArkGacha(scope, "wrong"));
  svc.expire();
  await assert.rejects(svc.pollArkGacha(scope, ticket));
  assert.equal(svc.calls.length, 1);
});

test("only the private UID reads results and only the game UID authorizes importing", async () => {
  const svc = setup();
  const records = { "1700000000": { p: "中坚寻访", c: [["克洛丝", 2, false]] } };
  svc.responses.push({ queueId: "queue" }, { status: "pending", position: 3 },
    { status: "done", result: { uid: "private", userInfo: { uid: 1001 } } }, { info: { uid: "1001" }, data: records });
  const { ticket } = await svc.startArkGacha(scope, { consent: true, mode: "manual", token: "demo" }, async () => assert.fail());
  const waiting = await svc.pollArkGacha(scope, ticket);
  assert.ok("position" in waiting && waiting.position === 3);
  const done = await svc.pollArkGacha(scope, ticket);
  assert.ok("payload" in done && done.payload === records);
  assert.equal(svc.calls[3].uid, "private");
  assert.ok(svc.calls.slice(1).every(body => !("token" in body)));
  assert.throws(() => svc.arkGachaPayload("1001", { uid: "private" }, { data: records }));
  assert.throws(() => svc.arkGachaPayload("1001", { userInfo: { uid: "1001" } }, { info: { uid: "3003" }, data: records }));
});

test("ArkGacha polling passes only the gacha timestamp map to the importer", async () => {
  const svc = setup();
  const gacha = { "1700000000.123": { p: "中坚寻访", c: [["克洛丝", 2, 0]] } };
  svc.responses.push(
    { queueId: "queue" },
    { status: "done", result: { uid: "private", userInfo: { uid: 1001 } } },
    { uid: "private", channel: "official", gacha, gacha_count: 1, player: { status: { uid: "1001" } } },
  );
  const { ticket } = await svc.startArkGacha(scope, { consent: true, mode: "skland" }, async () => "role-token");
  const done = await svc.pollArkGacha(scope, ticket);
  assert.ok("payload" in done);
  assert.equal(done.payload, gacha);
});

test("ArkGacha gacha maps still require the selected game UID", () => {
  const svc = setup();
  const doc = { uid: "1001", gacha: { "1700000000": { p: "中坚寻访", c: [["克洛丝", 2, 0]] } } };
  assert.throws(() => svc.arkGachaPayload(scope.uid, { uid: "private" }, doc));
  assert.throws(() => svc.arkGachaPayload(scope.uid, { userInfo: { uid: "3003" } }, doc));
});
