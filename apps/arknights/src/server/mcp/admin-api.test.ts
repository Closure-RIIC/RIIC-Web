import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" || specifier === "@tanstack/react-start/server-only") {
      return { shortCircuit: true, url: "data:text/javascript,export{}" };
    }
    return next(specifier, context);
  },
});

test("admin API management routes enforce admin role and same-origin writes before touching policy or keys", async (t) => {
  let role: "guest" | "user" | "reviewer" | "admin" = "guest";
  let originAllowed = true;
  const calls: string[] = [];

  class PublicApiError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string) {
      super(code);
      this.code = code;
      this.status = code === "AIC-AUTH-2002" || code === "AIC-AUTH-2009" ? 403 : 400;
    }
  }

  await t.mock.module(new URL("../../../../../packages/platform-server/src/api-contract.ts", import.meta.url), {
    namedExports: {
      PublicApiError,
      createRequestId: () => "req-admin-test",
      assertSameOrigin: () => {
        calls.push("origin");
        if (!originAllowed) throw new PublicApiError("AIC-AUTH-2002");
      },
      enforceRateLimit: () => { calls.push("rate"); },
      readJsonBody: (request: Request) => request.json(),
      successResponse: (data: unknown, requestId: string, status = 200) =>
        Response.json({ success: true, data, requestId }, { status, headers: { "Cache-Control": "private, no-store" } }),
      failureResponse: (error: unknown) => {
        const status = error instanceof PublicApiError ? error.status : 403;
        return Response.json({ success: false, error: { message: "denied" } }, { status, headers: { "Cache-Control": "private, no-store" } });
      },
    },
  });

  await t.mock.module(new URL("../../../../../packages/platform-server/src/auth/authorization.ts", import.meta.url), {
    namedExports: {
      requireWebsiteAdmin: async () => {
        calls.push("auth");
        if (role !== "admin") throw new PublicApiError("AIC-AUTH-2009");
        return { session: { user: { id: "real-admin" } } };
      },
    },
  });

  await t.mock.module(new URL("./admin.ts", import.meta.url), {
    namedExports: {
      getAdminMcpOverview: async () => { calls.push("overview"); return { ok: true }; },
      updateAdminMcpPolicy: async (actorId: string) => {
        assert.equal(actorId, "real-admin");
        calls.push("policy-write");
        return { updated: true };
      },
      revokeAdminMcpApiKey: async (actorId: string, keyId: string) => {
        assert.equal(actorId, "real-admin");
        assert.equal(keyId, "11111111-1111-4111-8111-111111111111");
        calls.push("key-revoke");
        return { revoked: true };
      },
    },
  });

  await t.mock.module(new URL("./metrics.ts", import.meta.url), {
    namedExports: {
      getAdminMcpMetrics: async () => { calls.push("metrics"); return { range: "24h", series: [] }; },
    },
  });

  await t.mock.module(new URL("./invoke.ts", import.meta.url), {
    namedExports: {
      getLiveMcpConcurrencySnapshot: () => [],
    },
  });

  const overviewRoute = await import("../../app/api/admin/mcp/route.ts");
  const metricsRoute = await import("../../app/api/admin/mcp/metrics/route.ts");
  const policyRoute = await import("../../app/api/admin/mcp/policy/route.ts");
  const revokeRoute = await import("../../app/api/admin/mcp/keys/[id]/revoke/route.ts");

  const makePut = () => new Request("https://riic.test/api/admin/mcp/policy", {
    method: "PUT",
    body: JSON.stringify({ reason: "update" }),
  });
  const makeRevoke = () => new Request("https://riic.test/api/admin/mcp/keys/11111111-1111-4111-8111-111111111111/revoke", {
    method: "POST",
    body: JSON.stringify({ reason: "abuse" }),
  });

  for (role of ["guest", "user", "reviewer"] as const) {
    calls.length = 0;
    assert.equal((await overviewRoute.GET(new Request("https://riic.test/api/admin/mcp"))).status, 403);
    assert.deepEqual(calls, ["auth"]);

    calls.length = 0;
    assert.equal((await metricsRoute.GET(new Request("https://riic.test/api/admin/mcp/metrics?range=1h"))).status, 403);
    assert.deepEqual(calls, ["auth"]);

    calls.length = 0;
    assert.equal((await policyRoute.PUT(makePut())).status, 403);
    assert.deepEqual(calls, ["auth"]);

    calls.length = 0;
    assert.equal((await revokeRoute.POST(makeRevoke(), { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) })).status, 403);
    assert.deepEqual(calls, ["auth"]);
  }

  role = "admin";
  originAllowed = false;
  calls.length = 0;
  assert.equal((await policyRoute.PUT(makePut())).status, 403);
  assert.deepEqual(calls, ["auth", "origin"]);

  calls.length = 0;
  assert.equal((await revokeRoute.POST(makeRevoke(), { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) })).status, 403);
  assert.deepEqual(calls, ["auth", "origin"]);

  originAllowed = true;
  calls.length = 0;
  const overviewResp = await overviewRoute.GET(new Request("https://riic.test/api/admin/mcp"));
  assert.equal(overviewResp.status, 200);
  assert.match(overviewResp.headers.get("Cache-Control")!, /private, no-store/);
  assert.deepEqual(calls, ["auth", "overview"]);

  calls.length = 0;
  const metricsResp = await metricsRoute.GET(new Request("https://riic.test/api/admin/mcp/metrics?range=1h&api=solve_schedule"));
  assert.equal(metricsResp.status, 200);
  assert.match(metricsResp.headers.get("Cache-Control")!, /private, no-store/);
  assert.deepEqual(calls, ["auth", "metrics"]);

  calls.length = 0;
  assert.equal((await policyRoute.PUT(makePut())).status, 200);
  assert.deepEqual(calls, ["auth", "origin", "rate", "policy-write"]);

  calls.length = 0;
  assert.equal((await revokeRoute.POST(makeRevoke(), { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) })).status, 200);
  assert.deepEqual(calls, ["auth", "origin", "rate", "key-revoke"]);
});
