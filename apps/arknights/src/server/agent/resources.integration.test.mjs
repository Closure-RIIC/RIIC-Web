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
const { hybridSearch, pruneKnowledgeIndexes } = await import("./hybrid-search.ts");
const { searchKnowledgeBase } = await import("./knowledge.ts");
const { buildAgentTools } = await import("./tools.ts");
const { toolGuidance } = await import("./persona.ts");
const { scopeTools } = await import("@riic/agent-tools-arknights");

function snapshot(text) {
  const content = [
    "# 条件",
    "仅当设施三级时",
    "背景说明。".repeat(100),
    "执行前确认预留一个替补席位。",
    "## 测试队",
    "生产" + text,
    "## 例外",
    "临时取消时保留原班次。",
  ].join("\n\n");
  return {
    schema: 1, systemPrompt: "rules", defaultPersona: "", personas: [],
    skills: [{ id: "team", title: "组合", purpose: "核对组合条件", content: "先查技能原文，再读条件", enabled: true }],
    knowledge: { version: text, policy: "Check the source.", files: [
      {path: "index/标题清单.md", content: "- `docs/sample.md` 测试"},
      {path: "index/消歧字典.json", content: JSON.stringify({ combination_aliases: {
        小队: { canonical: "测试队", file: "docs/sample.md" },
      } })},
      {path: "docs/sample.md", content},
    ] },
  };
}

test("publication and rollback switch whole indexes, and a failed semantic build leaves the live policy untouched", async () => {
  const pool = getDatabasePool();
  const actor = randomUUID(), player = randomUUID();
  const old = await activeAgentResources();
  const original = { ...process.env };
  const action = async (action, params) => changeAgentPolicy(actor,
    { action, kind: "resources", reason: "isolated retrieval test", ...params });
  const stage = (value, expectedActive) => action("draft", { payload: snapshot(value), expectedActive });
  const hits = async (policy, query, exactPaths) =>
    hybridSearch(pool, "arknights", policy.id, policy.policy.knowledge.files, query, exactPaths);
  try {
    process.env.AGENT_KB_VECTOR_ENABLED = "0";
    for (const id of [actor, player]) {
      await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$1,$2,$3)',
        [id, id+"@example.test", id === actor ? "admin" : "user"]);
    }
    const draft = await stage("赤金", old?.id);
    await action("publish", { id: draft.id, expectedActive: old?.id });
    const first = await activeAgentResources();
    const session = await scopeTools(buildAgentTools({
      request: new globalThis.Request("http://localhost/api/agent/chat"), userId: player, resourceId: first.id, resources: first.policy,
    }), [{ role: "user", id: "lookup", parts: [{ type: "text", text: "查阿米娅的基建技能和组合机制" }] }],
    { guidance: () => toolGuidance(first.policy) });
    assert.match(await session.guidance(), /team（组合）：核对组合条件/);
    const call = (name, input) => session.tools[name].execute(input, { toolCallId: randomUUID(), messages: [], context: {} });
    assert.equal((await call("load_agent_skill", { id: "team" })).content, "先查技能原文，再读条件");
    const skills = await call("query_skills", { query: "阿米娅" });
    assert.ok(skills.skills.some(skill => skill.operator === "阿米娅" && skill.description));
    const route = await call("kb_route", { question: "小队" });
    assert.equal(route.matched[0].path, "docs/sample.md");
    assert.match((await call("kb_read", { path: route.matched[0].path })).content, /生产赤金/);
    const match = await searchKnowledgeBase("小队", first.policy);
    assert.deepEqual(match.exactPaths, ["docs/sample.md"]);
    assert.match(match.expandedQuery, /测试队/);
    const localized = await searchKnowledgeBase("Proviso 和但書", first.policy);
    assert.deepEqual(localized.exactPaths, []);
    assert.deepEqual(localized.disambiguation, []);
    assert.equal(localized.expandedQuery, "Proviso 和但書 但书");
    const [passage] = await hits(first, "赤金");
    assert.equal(passage.body, "生产赤金");
    assert.match(passage.parent, /仅当设施三级时/);
    assert.match(passage.parent, /执行前确认预留一个替补席位。/);
    assert.match(passage.parent, /临时取消时保留原班次。/);
    assert.equal((await hits(first, "zzzz-unmatched", match.exactPaths))[0].path, "docs/sample.md");
    const rows = async id => (await pool.query("SELECT ordinal FROM app.agent_knowledge_chunk WHERE policy_id=$1", [id])).rowCount;
    assert.equal(await rows(first.id), 4);
    await Promise.all(Array.from({ length: 12 }, () => hits(first, "赤金")));
    assert.equal(await rows(first.id), 4);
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
    assert.match((await call("kb_read", { path: route.matched[0].path })).content, /生产赤金/, "in-flight tools keep their pinned version");
    assert.equal((await hits(second, "经验"))[0].body, "生产经验");
    assert.deepEqual(await hits(second, "赤金"), []);
    assert.equal((await hits(first, "赤金"))[0].body, "生产赤金");
    await action("rollback", { id: first.id, expectedActive: second.id });
    const rollback = await activeAgentResources();
    assert.notEqual(rollback.id, first.id);
    assert.equal((await hits(rollback, "赤金"))[0].body, "生产赤金");
    assert.deepEqual(await hits(rollback, "经验"), []);
    await pruneKnowledgeIndexes(pool);
    assert.equal(await rows(first.id), 4);
    // A missing tail still has dense ordinals starting at zero. Even a query
    // matching an intact row must not publish a silently incomplete result.
    await pool.query("DELETE FROM app.agent_knowledge_chunk WHERE game_id='arknights' AND policy_id=$1 AND ordinal=3", [first.id]);
    assert.equal(await rows(first.id), 3);
    await assert.rejects(hits(first, "赤金"), /知识库索引暂不可用/);
    assert.equal((await hits(rollback, "赤金"))[0].body, "生产赤金");
    await pool.query("UPDATE app.agent_policy_version SET published_at=now()-interval '9 days' WHERE id=$1", [first.id]);
    await pool.query("UPDATE app.agent_policy_version SET published_at=now()-interval '8 days' WHERE id=$1", [second.id]);
    await pruneKnowledgeIndexes(pool);
    assert.equal(await rows(first.id), 0);
    assert.equal(await rows(second.id), 4);
    assert.equal(await rows(rollback.id), 4);
    await action("rollback", { id: first.id, expectedActive: rollback.id });
    assert.equal((await hits(await activeAgentResources(), "赤金"))[0].body, "生产赤金");
  } finally {
    process.env = original;
    await pool.query("DELETE FROM app.agent_policy_version WHERE kind='resources' AND author_id=$1", [actor]);
    if (old) await pool.query("UPDATE app.agent_policy_version SET status='active' WHERE id=$1", [old.id]);
    await pool.query('DELETE FROM public."user" WHERE id=ANY($1::text[])', [[actor, player]]);
    await pool.end();
  }
});
