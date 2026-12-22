import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });

test("both gacha tools keep the active role even when another archive is newer", async t => {
  const a = { uid: "100000001", nickname: "A" }, b = { uid: "200000002", nickname: "B" };
  let active: string | undefined = a.uid;
  let unavailable = false;
  let archives = [b];
  const reads: string[] = [];
  await t.mock.module("@riic/platform-server/skland/http", { namedExports: {
    readSklandAccountStore: async () => {
      if (unavailable) throw new Error("session unavailable");
      return active ? { session: { selectedUid: active } } : null;
    },
    activeSklandAccount: (store: unknown) => store,
  } });
  await t.mock.module(new URL("../gacha-archive.ts", import.meta.url), { namedExports: {
    listSavedGachaArchives: async () => archives,
    readGachaArchive: async (user: string, uid: string) => {
      assert.equal(user, "owner");
      reads.push(uid);
      return { ...archives.find(item => item.uid === uid), warnings: [], records: [], fetchedAt: "2026-01-01T00:00:00Z" };
    },
  } });
  const { buildGachaTools } = await import("./gacha-tools.ts");
  const tools = buildGachaTools({ userId: "owner" }, (_name, _input, run) => run());
  for (const name of ["get_gacha_summary", "query_gacha_records"]) {
    active = a.uid;
    archives = [b];
    unavailable = false;
    reads.length = 0;
    const query = async (uid?: string) => await tools[name].execute!({ uid }, { messages: [], toolCallId: "test", context: {} }) as
      { uid?: string; hasArchive: boolean; message?: string };
    const missing = await query();
    assert.equal(missing.hasArchive, false);
    assert.match(missing.message ?? "", /当前角色/);
    assert.deepEqual(reads, []);
    assert.equal((await query(b.uid)).uid, b.uid);
    assert.equal((await query("300000003")).hasArchive, false);
    archives = [b, a];
    assert.equal((await query()).uid, a.uid);
    active = undefined;
    assert.equal((await query()).hasArchive, false, "ask for a role when several match");
    archives = [b];
    assert.equal((await query()).uid, b.uid);
    unavailable = true;
    assert.equal((await query()).hasArchive, false, "a failed role lookup is not an unbound account");
    assert.deepEqual(reads, [b.uid, a.uid, b.uid]);
    // A cloud turn is pinned to its authenticated role even if the current
    // browser session has switched roles by the time a tool is called.
    unavailable = false;
    active = b.uid;
    const pinned = buildGachaTools({ userId: "owner", roleId: a.uid }, (_name, _input, run) => run());
    const lookup = async () => await pinned[name].execute!({}, { messages: [], toolCallId: "cloud", context: {} }) as
      { uid?: string; hasArchive: boolean };
    assert.equal((await lookup()).hasArchive, false);
    archives = [b, a];
    assert.equal((await lookup()).uid, a.uid);
    assert.deepEqual(reads, [b.uid, a.uid, b.uid, a.uid]);
  }
});
