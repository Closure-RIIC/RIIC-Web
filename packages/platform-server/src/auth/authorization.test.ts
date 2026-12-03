import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { PublicApiError } from "../api-contract.ts";

register("../../../../scripts/ts-path-loader.mjs", import.meta.url);

test("requireWebsiteSession maps missing sessions to 401 and transient lookup failures to 500", async context => {
  let mode: "ok" | "null" | "no-id" | "throw" = "ok";
  await context.mock.module("@tanstack/react-start/server-only", { namedExports: {} });
  await context.mock.module(new URL("./index.ts", import.meta.url), { namedExports: {
    websiteSession: async () => {
      if (mode === "throw") throw new Error("database temporarily unavailable");
      if (mode === "null") return null;
      if (mode === "no-id") return { user: { id: "" } };
      return { user: { id: "user-1" } };
    },
  } });
  await context.mock.module(new URL("./local-test-account.ts", import.meta.url), { namedExports: {
    localTestSession: () => null,
  } });
  await context.mock.module(new URL("../db/index.ts", import.meta.url), { namedExports: {
    getDatabase: () => { throw new Error("not used"); },
  } });
  await context.mock.module(new URL("../db/schema.ts", import.meta.url), { namedExports: {
    user: { id: "id", role: "role" },
  } });

  const { requireWebsiteSession } = await import("./authorization.ts");
  const request = new Request("https://riic.test/api/endfield/skland/accounts");

  const valid = await requireWebsiteSession(request);
  assert.equal(valid.user.id, "user-1");

  mode = "null";
  await assert.rejects(requireWebsiteSession(request), error => {
    assert.ok(error instanceof PublicApiError);
    assert.equal(error.code, "AIC-AUTH-2008");
    assert.equal(error.status, 401);
    assert.equal(error.retryable, false);
    return true;
  });

  mode = "no-id";
  await assert.rejects(requireWebsiteSession(request), error => {
    assert.ok(error instanceof PublicApiError);
    assert.equal(error.code, "AIC-AUTH-2008");
    assert.equal(error.status, 401);
    return true;
  });

  mode = "throw";
  await assert.rejects(requireWebsiteSession(request), error => {
    assert.ok(error instanceof PublicApiError);
    assert.equal(error.code, "AIC-SYS-5000");
    assert.equal(error.status, 500);
    assert.equal(error.retryable, true);
    return true;
  });
});
