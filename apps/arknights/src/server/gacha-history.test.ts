import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

class PublicApiError extends Error {
  readonly code: string;

  constructor(code: string, options?: { message?: string }) {
    super(options?.message);
    this.code = code;
  }
}

const accounts = [
  { accountId: "primary", roles: [{ uid: "1001", nickname: "Primary" }], session: { dId: "primary-device", cred: "primary-cred" } },
  { accountId: "secondary", roles: [{ uid: "1002", nickname: "Secondary" }], session: { dId: "secondary-device", cred: "secondary-cred", accountOAuthToken: "secondary-oauth" } },
];

// Load the service with isolated server dependencies. No request context or environment is needed.
const serviceSource = ts.transpileModule(readFileSync(new URL("./gacha-history.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;

function loadService(readHistory = () => Response.json({ data: { list: [] } })) {
  const requestedUids: (string | null)[] = [];
  const modules: Record<string, object> = {
    "@tanstack/react-start/server-only": {},
    "@riic/arknights-domain/gacha-history": {},
    "@riic/platform-server/api-contract": { PublicApiError },
    "@riic/platform-server/skland/http": {
      readSklandAccountStore: async (owner: string) => ({ accounts: owner === "owner" ? accounts : [] }),
      activeSklandAccount: (store: { accounts: typeof accounts }) => store.accounts[0],
    },
    "@riic/platform-server/skland/recent-oauth": { recentSklandOAuth: { get: () => undefined } },
    "@riic/platform-server/skland/upstream-error": {},
    "skland-kit": {
      STORAGE_DID_KEY: "device-id",
      createClient: () => ({
        storage: { setItem: (key: string, value: string) => assert.deepEqual([key, value], ["device-id", "secondary-device"]) },
        collections: { hypergryph: {
          async grantAuthorizeCode(token: string) {
            assert.equal(token, "secondary-oauth");
            return { token: "grant-token" };
          },
        } },
      }),
    },
  };
  const service = {} as typeof import("./gacha-history");
  runInNewContext(serviceSource, {
    exports: service,
    require: (name: string) => {
      assert.ok(Object.hasOwn(modules, name), `Unexpected module ${name}`);
      return modules[name];
    },
    AbortSignal,
    URLSearchParams,
    async fetch(input: string, init: RequestInit) {
      const url = new URL(input);
      switch (url.pathname) {
        case "/account/binding/v1/binding_list":
          return Response.json({ data: { list: [{ appCode: "arknights", bindingList: [{ uid: "1001" }, { uid: "1002" }] }] } });
        case "/account/binding/v1/u8_token_by_uid":
          requestedUids.push(JSON.parse(String(init.body)).uid);
          return Response.json({ data: { token: "role-token" } });
        case "/user/api/role/login":
          return new Response(null, { headers: { "Set-Cookie": "ak-user-center=game-cookie" } });
        case "/user/api/inquiry/gacha/cate":
          requestedUids.push(url.searchParams.get("uid"));
          return Response.json({ data: [{ id: "normal" }] });
        case "/user/api/inquiry/gacha/history":
          requestedUids.push(url.searchParams.get("uid"));
          return readHistory();
        default:
          assert.fail(`Unexpected upstream path ${url.pathname}`);
      }
    },
  });
  return { ...service, requestedUids };
}

test("resolves the target role from the website owner's accounts", async () => {
  const { resolveGachaRole } = loadService();
  assert.equal((await resolveGachaRole("owner", "1001")).nickname, "Primary");
  assert.equal((await resolveGachaRole("owner", "1002")).nickname, "Secondary");
  assert.equal((await resolveGachaRole("owner", "1002", "secondary")).nickname, "Secondary");
  await assert.rejects(resolveGachaRole("owner", "1002", "primary"), { code: "AIC-REQ-1001" });
  await assert.rejects(resolveGachaRole("owner", "1002", "absent"), { code: "AIC-AUTH-2008" });
  await assert.rejects(resolveGachaRole("another-owner", "1002"), { code: "AIC-AUTH-2008" });
});

test("exchanges and reads history only for the selected role", async () => {
  const { resolveGachaRole, fetchGachaHistoryFromSkland, requestedUids } = loadService();
  const result = await fetchGachaHistoryFromSkland("owner", await resolveGachaRole("owner", "1002"));
  assert.equal(result.uid, "1002");
  assert.equal(result.nickname, "Secondary");
  assert.deepEqual(requestedUids, ["1002", "1002", "1002"]);
});

test("missing account OAuth requires logging into Skland again", async () => {
  const { resolveGachaRole, fetchGachaHistoryFromSkland, requestedUids } = loadService();
  const role = await resolveGachaRole("owner", "1001");
  await assert.rejects(fetchGachaHistoryFromSkland("owner", role), { code: "AIC-AUTH-2008" });
  assert.equal(requestedUids.length, 0);
});

test("expired history authorization requires logging into Skland again", async () => {
  const { resolveGachaRole, fetchGachaHistoryFromSkland } = loadService(() => Response.json({ reason: "UN_LOGIN" }));
  const role = await resolveGachaRole("owner", "1002");
  await assert.rejects(fetchGachaHistoryFromSkland("owner", role), { code: "AIC-AUTH-2008" });
});

test("a failed history request remains a service error", async () => {
  const { resolveGachaRole, fetchGachaHistoryFromSkland, publicGachaError } = loadService(() => {
    throw new TypeError("fetch failed");
  });
  const role = await resolveGachaRole("owner", "1002");
  await assert.rejects(fetchGachaHistoryFromSkland("owner", role).catch((error: unknown) => {
    throw publicGachaError(error);
  }), { code: "AIC-SYS-5000" });
});
