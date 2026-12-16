import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

class PublicApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, options?: { message: string; status: number }) {
    super(options?.message ?? code);
    this.code = code;
    this.status = options?.status ?? 429;
  }
}

const clientSource = ts.transpileModule(
  readFileSync(new URL("./arkgacha-client.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } },
).outputText;
const demoEnv = { GACHA_API_KEY: "demo_app", GACHA_APP_SECRET: "demo_secret" };

function loadClient(
  fetch: (url: URL, init: RequestInit) => Response | Promise<Response>,
  env: Record<string, string | undefined> = demoEnv,
) {
  const client = {} as typeof import("./arkgacha-client");
  runInNewContext(clientSource, {
    exports: client,
    require(name: string) {
      switch (name) {
        case "@tanstack/react-start/server-only": return {};
        case "node:crypto": return { createHash };
        case "@riic/platform-server/api-contract": return { PublicApiError };
        default: throw new Error(`Unexpected module: ${name}`);
      }
    },
    AbortSignal,
    URL,
    fetch,
    process: { env },
  });
  return client.callArkGacha;
}

test("matches the guide's signing vector and returns data from the fixed HTTPS POST", async () => {
  const queueId = "0123456789abcdef01234567";
  const requests: [URL, RequestInit][] = [];
  const call = loadClient((url, init) => {
    requests.push([url, init]);
    return Response.json({ code: 200, msg: "success", data: { queueId } });
  });

  assert.deepEqual(await call({ queueId, cmd: "analyze.query", sign: "old-signature" }), { queueId });
  assert.equal(requests.length, 1);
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
  const call = loadClient((url, init) => {
    requests.push([url, init]);
    return Response.json({ code: 200, data: {} });
  }, { ...demoEnv, GACHA_API_KEY: "demo_app&appid=ignored" });
  const fields = { token: "demo&token+\u503c", source: "", fixRecord: true, autoLogout: false, cmd: "analyze.submit" };
  await call(fields);

  assert.equal(requests.length, 1);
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
  "body read rejection": () => new Response(new ReadableStream({ start: (controller) => controller.error(new Error(sensitive)) })),
  "redirect response": () => new Response(sensitive, { status: 307, headers: { Location: "https://example.invalid/" } }),
  "non-success HTTP status": () => Response.json({ code: 200, data: {} }, { status: 400 }),
  "upstream limit": () => new Response(sensitive, { status: 429 }),
  "malformed JSON": () => new Response(sensitive),
  "non-success business status": () => Response.json({ code: 400, msg: sensitive, data: {} }),
  "malformed data": () => Response.json({ code: 200, data: [sensitive] }),
};

for (const [name, fetch] of Object.entries(failureCases)) {
  test(`redacts ${name}`, async () => {
    const call = loadClient(fetch);
    await assert.rejects(call({ cmd: "analyze.result", uid: "private-uid" }), (error: unknown) => {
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
    const call = loadClient(() => {
      requests += 1;
      return Response.json({ code: 200, data: {} });
    }, env);
    await assert.rejects(call({ cmd: "analyze.query" }), { status: 503 });
  }
  assert.equal(requests, 0);
});
