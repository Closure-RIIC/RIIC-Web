import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { Pool } from "pg";
import { hybridSearch, preparePublication, storeKnowledgeIndex } from "../apps/arknights/src/server/agent/hybrid-search.ts";

const url = process.env.AUTH_INTEGRATION_DATABASE_URL;
const root = process.env.AGENT_KB_DIR;
if (!url || !new URL(url).pathname.endsWith("_test") || !root || process.env.AGENT_KB_VECTOR_ENABLED !== "1") {
  throw new Error("Requires an isolated *_test database, AGENT_KB_DIR and semantic retrieval");
}

registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" || id === "@tanstack/react-start/server-only"
    ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });
const { searchKnowledgeBase } = await import("../apps/arknights/src/server/agent/knowledge.ts");

// Freeze both paraphrases and canonical names before evaluation. The same
// external snapshot supplies the old title router and new hybrid retriever.
const cases = [
  ["办公室机制", "公开招募的标签刷新要等多久"],
  ["发电站机制", "电力设施如何影响小飞机的恢复速度"],
  ["会客室机制", "集齐七张线索之后能干什么"],
  ["加工站机制", "做材料的时候额外掉落是怎么判定的"],
  ["控制中枢机制", "坐镇指挥中心能让其他房间的人少掉心情吗"],
  ["心情与宿舍", "休息区舒适度会缩短干员回满体力的时间吗"],
  ["信赖值", "基建里摸头每天能加多少好感"],
  ["训练室机制", "干员技能专三能不能缩短一半时间"],
  ["库存与爆仓", "货物堆满以后还继续生产吗"],
  ["干员升级与模组消耗", "六星角色从精英一练到满级需要多少钱和经验"],
  ["贸易站机制", "贸易站机制"],
  ["制造站机制", "制造站机制"],
  ["彩虹小队", "彩虹小队常驻中枢"],
  ["但书", "但书在二级贸易站和三级有什么区别"],
  ["泡泡火神组", "泡泡和火神同时入驻工厂时应该怎么配队"],
  ["菲亚梅塔", "菲亚梅塔能给谁回心情"],
  ["动态换班", "动态换班的操作过程"],
  ["搓玉", "想靠基建攒抽卡资源应该刷多少固源岩"],
  ["中枢席位取舍", "八幡海铃和琴柳二选一"],
  ["布局选择", "刚入坑应该先建两座还是三座发电厂"],
  ["钱书价值与价值比例", "一份经验和一份龙门币怎样折算成同样的价值"],
  ["无人机使用", "手上有小飞机应该加速工厂还是订单"],
  ["新手培养", "萌新最值得优先练的低星基建工具人"],
  ["龙舌兰组", "龙舌兰组缺人时怎么替代"],
];

// Evaluated separately. These questions were held back from the vocabulary
// and document-fusion pass.
const holdout = [
  ["回收站机制", "回收站投料为什么会改善效率"],
  ["活动室", "活动室平时是怎么运作的"],
  ["罗德岛基建建设", "刚开始搭建基地时要准备哪些建材才能解锁下一层"],
  ["信用、公招与凭证", "好友商店的点数隔天会不会清零"],
  ["buff叠加模型", "一个房间里好几个加成是先乘再加还是先加再乘"],
  ["错班轮换", "错班轮换的基本原理"],
  ["定时换班", "每天固定时刻交接工作该怎么操作"],
  ["队列轮换", "队列轮换有什么容易踩的坑"],
  ["自动轮换", "自动轮换有哪些限制"],
  ["红云组", "红云和提升仓库容量的干员怎么搭配"],
  ["人间烟火组", "人间烟火体系启动条件"],
  ["深海猎人组", "想让深海猎人一起工作要凑齐谁"],
  ["怪猎中枢", "怪猎中枢要几个人才能使用"],
  ["拉特兰", "拉特兰组合的成员和档位"],
  ["格拉斯哥帮组", "格拉斯哥帮组有哪些干员互斥"],
  ["赤金工艺组", "赤金工艺这个组合缺人怎么调整"],
  ["会客室取向", "想优先拿线索，基建里应该怎么安排接待人员"],
  ["办公室取向", "办公室选人有哪些取舍"],
  ["练卡取向", "准备集中练卡时应该追求哪类产能"],
  ["可露希尔基建终端使用问答", "可露希尔基建终端常见使用问题"],
];

const files = await Promise.all((await readdir(root, { recursive: true })).map(p => p.replaceAll("\\", "/"))
  .filter(p => p.startsWith("docs/") && p.endsWith(".md")).sort()
  .map(async p => ({ path: p, content: await readFile(path.join(root, p), "utf8") })));
for (const [label] of [...cases, ...holdout]) {
  if (!files.some(f => f.path.endsWith("/" + label + ".md"))) throw new Error("Missing evaluation target " + label);
}
const pool = new Pool({ connectionString: url });
const id = randomUUID();
const scope = [id, "arknights", "benchmark", id] as const;
try {
  const index = await preparePublication(pool, files);
  await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)', [id, id + "@example.test"]);
  await pool.query("INSERT INTO app.agent_policy_version(id,kind,version,payload) VALUES ($1,'resources',$2,'{}')",
    [id, -1 - Math.floor(Math.random() * 1_000_000_000)]);
  await storeKnowledgeIndex(pool, scope, id, index);
  for (const [sample, set] of [["initial", cases], ["holdout", holdout]] as const) {
    const measurements: number[] = [];
    let titleHits = 0, hybridHits = 0;
    for (const [name, query] of set) {
      const prior = await searchKnowledgeBase(query);
      const start = performance.now();
      const results = await hybridSearch(pool, scope, id, files, prior.expandedQuery, prior.exactPaths);
      measurements.push(performance.now() - start);
      const match = (hit: { path: string }) => hit.path.endsWith("/" + name + ".md");
      const title = prior.matched.slice(0, 5).some(match);
      const hybrid = results.some(match);
      if (title) titleHits++;
      if (hybrid) hybridHits++;
      console.log(JSON.stringify({ name, title, hybrid, ms: Math.round(measurements.at(-1)!) }));
    }
    measurements.sort((a, b) => a - b);
    console.log(JSON.stringify({ sample, cases: set.length, titleHits, hybridHits, model: index.model,
      documents: files.length, chunks: index.rows.length, p95Ms: Math.round(measurements[Math.ceil(.95 * measurements.length) - 1]) }));
    if (hybridHits <= titleHits) process.exitCode = 1;
  }
} finally {
  await pool.query("DELETE FROM app.agent_policy_version WHERE id=$1", [id]);
  await pool.query('DELETE FROM public."user" WHERE id=$1', [id]);
  await pool.end();
}
