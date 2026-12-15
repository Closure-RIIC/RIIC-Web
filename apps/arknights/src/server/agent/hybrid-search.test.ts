import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Pool } from "pg";
import { chunks, distinctPassages, expandParentPassages, vectorLiteral } from "@riic/agent-core/retrieval/hybrid";
import { hybridSearch, preparePublication } from "./hybrid-search.ts";

const source = [{
  path: "docs/班表.md",
  content: [
    "# 值班安排",
    "仅适用于固定班表。",
    "背景说明。".repeat(100),
    "执行前确认预留一个替补席位。",
    "## 调整班次",
    "交接完毕后更换值班人员。",
    "## 例外",
    "临时取消时保留原班次。",
  ].join("\n\n"),
}];
const passage = chunks(source).find(row => row.heading.endsWith("调整班次"))!;
const model = "bge512:v1:" + "a".repeat(64);
const encoded = Array.from({ length: 512 }, (_, index) => index === 0 ? 1 : 0);

test("document fusion keeps exact aliases and each source's top document under competing weak matches", () => {
  const hit = (ordinal: number) => ({ ...passage, ordinal, path: "docs/" + ordinal + ".md" });
  const lexical = hit(0), meaning = hit(1), alias = hit(2);
  const common = Array.from({ length: 12 }, (_, i) => hit(i + 3));
  const lists = [[lexical, ...common, alias], [meaning, ...common, { ...meaning, ordinal: 20 }]];
  const paths = (limit: number) => distinctPassages(lists, limit, [alias.path]).map(row => row.path);
  assert.deepEqual(paths(5), [alias, common[0], common[1], lexical, meaning].map(row => row.path));
  assert.deepEqual(paths(1), [alias.path]);
  assert.deepEqual(distinctPassages([[], [meaning, ...common]], 2), [meaning, common[0]]);
});

test("document subjects distinguish a facility from a passing mention or a skill catalogue", () => {
  const document = (ordinal: number, path: string) => ({ ...passage, ordinal, path: "docs/" + path + ".md" });
  const skills = document(0, "技能-加工站");
  const subject = document(1, "加工站机制");
  const passing = document(2, "加工材料和其他术语完整速查");
  const alias = document(3, "指定别名");
  const candidates = [[passing, skills, subject, alias], [skills, passing, subject]];
  const ranked = distinctPassages(candidates, 3, [alias.path], "加工站加成");
  assert.equal(ranked[0].path, alias.path);
  assert.deepEqual(distinctPassages(candidates, 3, [], "加工站加成"), [subject, skills, passing]);
  assert.deepEqual(distinctPassages(candidates, 3, [], "无关问题"), [skills, passing, subject]);
});

test("top-level subject names contribute once without promoting mentions in nested headings", () => {
  const entry = (ordinal: number, name: string, heading: string) =>
    ({ ordinal, path: "docs/" + name + ".md", heading, body: "", parent: "" });
  const mention = entry(0, "整合速查", "整合速查 / 列表示例（测试员）");
  const skill = entry(1, "技能释义", "技能释义（测试员） / 生效范围");
  const general = entry(2, "相关建议", "相关建议 / 总表");
  const candidates = [[mention, skill], [general]];
  assert.equal(distinctPassages(candidates, 3, [], "测试员能否独立工作")[0].path, skill.path);
  assert.equal(distinctPassages(candidates, 3, [], "测试")[0].path, mention.path);
  assert.equal(distinctPassages(candidates, 3, [general.path], "测试员")[0].path, general.path);
  const catalogue = entry(4, "技能-概览", "所有技能");
  const short = entry(5, "接力", "接力（小队） / 说明");
  assert.deepEqual(distinctPassages([[mention, catalogue, short]], 2, [], "小队的技能"), [short, mention]);
  const latin = entry(3, "昵称", "昵称 (Blue) / 介绍");
  assert.equal(distinctPassages([[mention, latin]], 2, [], "Blueberry")[0].path, mention.path);
  assert.equal(distinctPassages([[mention, latin]], 2, [], "Blue")[0].path, latin.path);
});

test("identical snippets get the prerequisite at their own ordinal in the frozen snapshot", () => {
  const files = [{ path: "docs/repeat.md", content: [
    "# 说明", "仅适用早班", "## 操作", "核对工位", "# 说明", "仅适用晚班", "## 操作", "核对工位",
  ].join("\n") }];
  const [early, late] = chunks(files).filter(row => row.body === "核对工位");
  const old = { ...late, parent: "旧索引没有保留正确前提" };
  const [restored] = expandParentPassages(files, [old]);
  assert.equal(restored.parent, "仅适用晚班");
  restored.parent = "";
  assert.equal(expandParentPassages(files, [old])[0].parent, "仅适用晚班");
  assert.equal(expandParentPassages(files, [{ ...old, ordinal: early.ordinal }])[0].parent, "仅适用早班");
  assert.throws(() => expandParentPassages(files, [{ ...late, ordinal: early.ordinal - 1 }]), /snapshot/);
  assert.throws(() => expandParentPassages(files, [{ ...late, body: "工位" }]), /snapshot/);
  files[0].content = files[0].content.replace("仅适用晚班", "仅适用夜班");
  assert.equal(expandParentPassages(files, [old])[0].parent, "仅适用夜班");
});

function fixture(options: { stored?: string; available?: boolean; incomplete?: boolean; size?: number } = {}) {
  const requests: [string, unknown[] | undefined][] = [];
  const pool = { async query(sql: string, values?: unknown[]) {
    requests.push([sql, values]);
    if (sql.includes("to_regtype")) return { rows: [{ available: options.available ?? true }] };
    if (sql.includes("GROUP BY embedding_model")) return {
      rows: options.stored === "" ? [] :
        [{ model: options.stored ?? model, complete: !options.incomplete, size: options.size ?? 4, embedded: true }],
    };
    if (sql.includes("best_passage")) return { rows: [{ ...passage, parent: "仅适用于固定班表。" }] };
    if (sql.includes("semantic <=>")) return { rows: [passage] };
    throw new Error("Unexpected test query");
  } } as unknown as Pool;
  return { pool, requests };
}

function setVectorEnvironment(t: TestContext) {
  const keys = ["AGENT_KB_VECTOR_ENABLED", "AGENT_KB_EMBEDDING_URL", "AGENT_KB_EMBEDDING_MODEL"] as const;
  const original = keys.map(key => process.env[key]);
  process.env.AGENT_KB_VECTOR_ENABLED = "1";
  process.env.AGENT_KB_EMBEDDING_URL = "http://127.0.0.1:11434";
  process.env.AGENT_KB_EMBEDDING_MODEL = "synthetic-model";
  t.after(() => keys.forEach((key, index) => {
    if (original[index] === undefined) delete process.env[key];
    else process.env[key] = original[index];
  }));
}

function tags() {
  return Response.json({ models: [{ name: "synthetic-model", digest: "a".repeat(64) }] });
}

async function search(pool: Pool) {
  return hybridSearch(pool, "arknights", "pinned-version", source, "如何交接", [source[0].path]);
}

test("an embedding query outage uses the pinned lexical rows and recovers on the next request", async t => {
  setVectorEnvironment(t);
  let status = 503;
  t.mock.method(globalThis, "fetch", async (url: URL) => url.pathname === "/api/tags" ? tags()
    : status === 200 ? Response.json({ embeddings: [encoded] }) : new Response(null, { status }));
  const warning = t.mock.method(console, "warn", () => {});
  const { pool, requests } = fixture();

  const [result] = await search(pool);
  assert.match(result.parent, /执行前确认预留一个替补席位。/);
  assert.match(result.parent, /临时取消时保留原班次。/);
  assert.equal(result.body, "交接完毕后更换值班人员。");
  assert.ok(result.parent.length <= 1200);
  assert.deepEqual(requests.find(([sql]) => sql.includes("best_passage"))?.[1]?.slice(0, 3),
    ["arknights", "pinned-version", model]);
  assert.equal(requests.some(([sql]) => sql.includes("semantic <=>")), false);
  assert.deepEqual(JSON.parse(warning.mock.calls[0].arguments[0]), {
    event: "agent_knowledge_lexical_fallback", gameId: "arknights", policyId: "pinned-version", stage: "query",
  });

  t.mock.method(console, "error", () => {});
  await assert.rejects(hybridSearch(pool, "arknights", "pinned-version", source, "如何交接", [], { requireSemantic: true }),
    /知识库索引暂不可用/);
  status = 200;
  await search(pool);
  assert.ok(requests.some(([sql]) => sql.includes("semantic <=>")));
  assert.equal(warning.mock.callCount(), 1);
});

test("passages must be present in the resource snapshot used to expand them", async t => {
  setVectorEnvironment(t);
  process.env.AGENT_KB_VECTOR_ENABLED = "0";
  t.mock.method(console, "error", () => {});
  const { pool } = fixture({ stored: "fts:v2" });
  const replacement = [{ path: source[0].path, content: "# 别的版本\n别的正文" }];
  await assert.rejects(hybridSearch(pool, "arknights", "pinned-version", replacement, "如何交接"),
    /知识库索引暂不可用/);
});

test("connection failure during discovery degrades only if a complete semantic snapshot already exists", async t => {
  setVectorEnvironment(t);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  });
  const warning = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  assert.equal((await search(fixture().pool)).length, 1);
  assert.equal(JSON.parse(warning.mock.calls[0].arguments[0]).stage, "discovery");
  for (const options of [{ stored: "" }, { incomplete: true }, { size: 3 }, { size: 5 }, { stored: "fts:v2" }]) {
    const { pool, requests } = fixture(options);
    await assert.rejects(search(pool), /知识库索引暂不可用/);
    assert.equal(requests.some(([sql]) => sql.includes("best_passage")), false);
  }
  assert.equal(warning.mock.callCount(), 1);
});

test("missing configuration, invalid provider responses and model drift fail closed", async t => {
  setVectorEnvironment(t);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => url.pathname === "/api/tags"
    ? tags() : Response.json({ embeddings: [[0]] }));
  const warning = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  await assert.rejects(search(fixture({ available: false }).pool), /知识库索引暂不可用/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(search(fixture({ stored: "bge512:v1:" + "b".repeat(64) }).pool), /知识库索引暂不可用/);
  await assert.rejects(search(fixture().pool), /知识库索引暂不可用/);
  delete process.env.AGENT_KB_EMBEDDING_MODEL;
  await assert.rejects(search(fixture().pool), /知识库索引暂不可用/);
  assert.equal(warning.mock.callCount(), 0);
});

test("strict publication requires a working vector provider throughout index preparation", async t => {
  setVectorEnvironment(t);
  t.mock.method(globalThis, "fetch", async (url: URL) => url.pathname === "/api/tags" ? tags()
    : new Response(null, { status: 503 }));
  const { pool, requests } = fixture();
  await assert.rejects(preparePublication(pool, source), /temporarily unavailable/);
  assert.equal(requests.some(([sql]) => sql.includes("INSERT")), false);
  assert.throws(() => vectorLiteral(encoded.map(n => n * Number.MAX_VALUE)), /Invalid semantic vector/);
});
