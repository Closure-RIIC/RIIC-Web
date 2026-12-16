import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

class PublicApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, options?: { message?: string; status?: number }) {
    super(options?.message ?? code);
    this.code = code;
    this.status = options?.status ?? 429;
  }
}

const source = ts.transpileModule(readFileSync(new URL("./arkgacha-sync.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const scope = { owner: "test", uid: "1001", accountId: "primary" };
const demoEnv = { SKLAND_SESSION_SECRET: "local-only", GACHA_API_KEY: "demo_app", GACHA_APP_SECRET: "demo_secret" };

function loadSync(
  fetchImpl: (url: URL, init: RequestInit) => Response | Promise<Response>,
  env: Record<string, string | undefined> = demoEnv,
) {
  const service = {} as typeof import("./arkgacha-sync");
  let now = 1;
  runInNewContext(source, {
    exports: service,
    require(name: string) {
      switch (name) {
        case "@tanstack/react-start/server-only": return {};
        case "node:crypto": return crypto;
        case "@riic/platform-server/api-contract": return { PublicApiError };
        case "@riic/platform-server/db": return { getDatabasePool: () => ({ query: async () => {} }) };
        default: throw new Error(`Unexpected module: ${name}`);
      }
    },
    AbortSignal, Buffer, URL, fetch: fetchImpl,
    Date: { now: () => now },
    process: { env },
  });
  return { ...service, expire() { now += 180_001; } };
}

function setupQueue() {
  const calls: Record<string, unknown>[] = [];
  const responses: object[] = [];
  const svc = loadSync((_url, init) => {
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ code: 200, data: responses.shift() });
  });
  return { ...svc, calls, responses };
}

test("matches the guide's signing vector and returns data from the fixed HTTPS POST", async () => {
  const queueId = "0123456789abcdef01234567";
  const requests: [URL, RequestInit][] = [];
  const { callArkGacha } = loadSync((url, init) => {
    requests.push([url, init]);
    return Response.json({ code: 200, msg: "success", data: { queueId } });
  });

  assert.deepEqual(await callArkGacha({ queueId, cmd: "analyze.query", sign: "old-signature" }), { queueId });
  const [[url, init]] = requests;
  assert.equal(url.href, "https://arkgacha.kwer.top/backend/api?appid=demo_app");
  assert.equal(init.method, "POST");
  assert.equal(new Headers(init.headers).get("content-type"), "application/json");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(String(init.body)), {
    cmd: "analyze.query",
    queueId,
    sign: "9961f8fb6f79867738bf2f387dcdbfe8e8e62d9721f7e22f708bb3569976b2c8",
  });
});

test("signs Python booleans and raw UTF-8 strings while sending native JSON values", async () => {
  const requests: [URL, RequestInit][] = [];
  const { callArkGacha } = loadSync((url, init) => {
    requests.push([url, init]);
    return Response.json({ code: 200, data: {} });
  }, { ...demoEnv, GACHA_API_KEY: "demo_app&appid=ignored" });
  const fields = { token: "demo&token+\u503c", source: "", fixRecord: true, autoLogout: false, cmd: "analyze.submit" };
  await callArkGacha(fields);

  const [[url, init]] = requests;
  assert.deepEqual(url.searchParams.getAll("appid"), ["demo_app&appid=ignored"]);
  assert.deepEqual(JSON.parse(String(init.body)), {
    ...fields,
    sign: "fb38d87a360ebb9877806492745987835856de8fd769b120077153c952784df1",
  });
});

const sensitive = "demo_secret demo-token private-uid signature https://arkgacha.kwer.top/backend/api upstream-detail";
const failureCases = {
  "transport rejection": () => { throw new Error(sensitive); },
  "body read rejection": () => new Response(new ReadableStream({ start: (c) => c.error(new Error(sensitive)) })),
  "redirect response": () => new Response(sensitive, { status: 307, headers: { Location: "https://example.invalid/" } }),
  "non-success HTTP status": () => Response.json({ code: 200, data: {} }, { status: 400 }),
  "upstream limit": () => new Response(sensitive, { status: 429 }),
  "malformed JSON": () => new Response(sensitive),
  "non-success business status": () => Response.json({ code: 400, msg: sensitive, data: {} }),
  "malformed data": () => Response.json({ code: 200, data: [sensitive] }),
};

for (const [name, fetchImpl] of Object.entries(failureCases)) {
  test(`redacts ${name}`, async () => {
    const { callArkGacha } = loadSync(fetchImpl);
    await assert.rejects(callArkGacha({ cmd: "analyze.result", uid: "private-uid" }), (error: unknown) => {
      assert.ok(error instanceof PublicApiError);
      assert.equal(error.status, name === "upstream limit" ? 429 : 502);
      const details = JSON.stringify(Object.getOwnPropertyDescriptors(error));
      for (const secret of sensitive.split(" ")) assert.ok(!details.includes(secret));
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

test("fails closed before fetch if either application credential is absent", async () => {
  let requests = 0;
  for (const env of [{ GACHA_API_KEY: "demo_app" }, { GACHA_APP_SECRET: "demo_secret" }]) {
    const { callArkGacha } = loadSync(() => { requests += 1; return Response.json({ code: 200, data: {} }); }, env);
    await assert.rejects(callArkGacha({ cmd: "analyze.query" }), { status: 503 });
  }
  assert.equal(requests, 0);
});

test("ArkGacha requires fresh consent before obtaining any role credential", async () => {
  const svc = setupQueue();
  let requests = 0;
  const resolve = async () => { requests += 1; return "role-token"; };
  await assert.rejects(svc.startArkGacha(scope, { mode: "skland" }, resolve));
  assert.deepEqual([requests, svc.calls.length], [0, 0]);
  svc.responses.push({ queueId: "queue" });
  await svc.startArkGacha(scope, { consent: true, mode: "skland" }, resolve);
  assert.equal(requests, 1);
  assert.equal(svc.calls[0].token, "role-token");
});

test("task ticket is scoped and expires before more requests are made", async () => {
  const svc = setupQueue();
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
  const svc = setupQueue();
  const gacha = { "1700000000.123": { p: "中坚寻访", c: [["克洛丝", 2, 0]] } };
  svc.responses.push(
    { queueId: "queue" },
    { status: "pending", position: 3 },
    { status: "done", result: { uid: "private", userInfo: { uid: 1001 } } },
    { uid: "private", channel: "official", gacha, gacha_count: 1, player: { status: { uid: "1001" } } },
  );
  const { ticket } = await svc.startArkGacha(scope, { consent: true, mode: "manual", token: "demo" }, async () => assert.fail());
  const waiting = await svc.pollArkGacha(scope, ticket);
  assert.ok("position" in waiting && waiting.position === 3);
  const done = await svc.pollArkGacha(scope, ticket);
  assert.ok("payload" in done);
  assert.deepEqual(done.payload, gacha);
  assert.equal(svc.calls[3].uid, "private");
  assert.ok(svc.calls.slice(1).every((body) => !("token" in body)));

  assert.throws(() => svc.arkGachaPayload("1001", { uid: "private" }, { gacha }));
  assert.throws(() => svc.arkGachaPayload("1001", { userInfo: { uid: "1001" } }, { info: { uid: "3003" }, data: gacha }));
  assert.throws(() => svc.arkGachaPayload("1001", { userInfo: { uid: "3003" } }, { uid: "1001", gacha }));
});
