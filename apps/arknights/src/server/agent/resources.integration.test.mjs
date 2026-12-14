import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register, registerHooks } from "node:module";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
}});
const databaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL;
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith("_test")) throw Error("An isolated *_test database is required");
process.env.DATABASE_URL = databaseUrl;
const { getDatabasePool } = await import("@riic/platform-server/db");
const { changeAgentPolicy } = await import("../billing/admin.ts");
const { activeAgentResources } = await import("./resources.ts");
const { hybridSearch } = await import("./hybrid-search.ts");
const { searchKnowledgeBase } = await import("./knowledge.ts");

function snapshot(text) {
  return {
    schema: 1, systemPrompt: "rules", defaultPersona: "", personas: [], skills: [],
    knowledge: { version: text, policy: "Check the source.", files: [
      {path: "index/标题清单.md", content: "- `docs/sample.md` 测试"},
      {path: "index/消歧字典.json", content: JSON.stringify({ combination_aliases: {
        小队: { canonical: "测试队", file: "docs/sample.md" },
      } })},
      {path: "docs/sample.md", content: "# 条件\n仅当设施三级时\n## 测试队\n生产" + text},
    ] },
  };
}

test("publication and rollback switch whole indexes, and a failed semantic build leaves the live policy untouched", async () => {
  const pool = getDatabasePool();
  const actor = randomUUID(), player = randomUUID();
  const scope = [player, "arknights", "official", "123"];
  const old = await activeAgentResources();
  const original = { ...process.env };
  const action = async (action, params) => changeAgentPolicy(actor,
    { action, kind: "resources", reason: "isolated retrieval test", ...params });
  const stage = (value, expectedActive) => action("draft", { payload: snapshot(value), expectedActive });
  const hits = async (policy, query) => hybridSearch(pool, scope, policy.id, policy.policy.knowledge.files, query);
  try {
    process.env.AGENT_KB_VECTOR_ENABLED = "0";
    for (const id of [actor, player]) {
      await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$1,$2,$3)',
        [id, id+"@example.test", id === actor ? "admin" : "user"]);
    }
    const draft = await stage("赤金", old?.id);
    await action("publish", { id: draft.id, expectedActive: old?.id });
    const first = await activeAgentResources();
    const match = await searchKnowledgeBase("小队", first.policy);
    assert.deepEqual(match.exactPaths, ["docs/sample.md"]);
    assert.match(match.expandedQuery, /测试队/);
    assert.equal((await hits(first, "赤金"))[0].parent, "仅当设施三级时");
    const next = await stage("经验", first.id);
    process.env.AGENT_KB_VECTOR_ENABLED = "1";
    process.env.AGENT_KB_EMBEDDING_URL = "https://example.invalid";
    await assert.rejects(action("publish", { id: next.id, expectedActive: first.id }), /索引/);
    assert.equal((await activeAgentResources()).id, first.id);
    assert.equal((await pool.query("SELECT 1 FROM app.agent_knowledge_chunk WHERE policy_id=$1", [next.id])).rowCount, 0);
    process.env.AGENT_KB_VECTOR_ENABLED = "0";
    await action("publish", { id: next.id, expectedActive: first.id });
    const second = await activeAgentResources();
    assert.notEqual(second.id, first.id);
    assert.equal((await hits(second, "经验"))[0].body, "生产经验");
    assert.deepEqual(await hits(second, "赤金"), []);
    assert.equal((await hits(first, "赤金"))[0].body, "生产赤金");
    await action("rollback", { id: first.id, expectedActive: second.id });
    const rollback = await activeAgentResources();
    assert.notEqual(rollback.id, first.id);
    assert.equal((await hits(rollback, "赤金"))[0].body, "生产赤金");
    assert.deepEqual(await hits(rollback, "经验"), []);
  } finally {
    process.env = original;
    await pool.query("DELETE FROM app.agent_policy_version WHERE kind='resources' AND author_id=$1", [actor]);
    if (old) await pool.query("UPDATE app.agent_policy_version SET status='active' WHERE id=$1", [old.id]);
    await pool.query('DELETE FROM public."user" WHERE id=ANY($1::text[])', [[actor, player]]);
    await pool.end();
  }
});
