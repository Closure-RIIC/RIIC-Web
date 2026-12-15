import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { Pool } from "pg";
import { hybridSearch, preparePublication, storeKnowledgeIndex } from "../apps/arknights/src/server/agent/hybrid-search.ts";
import type { AgentResourcePolicy } from "../apps/arknights/src/server/agent/resource-policy.ts";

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

// Historical split retained for comparison. Together with the initial and
// multilingual sets this is now a regression suite, not an unseen sample.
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

// Additional multilingual regression queries. Keep their scores separate from the original sets.
const localized = [
  ["会客室机制", "訪客帶來的線索搜集進度要怎麼計算？"],
  ["会客室取向", "Which operators should I assign to the reception room for faster clue collection?"],
  ["办公室机制", "人脈資源滿了以後可以刷新哪些招募標籤？"],
  ["办公室取向", "What should I prioritize when assigning staff to the office?"],
  ["发电站机制", "How does a power plant affect drone recharge?"],
  ["无人机使用", "想用小飛機加速，投在哪種設施最划算？"],
  ["信用、公招与凭证", "How long can I keep the daily friend credits?"],
  ["训练室机制", "教官的技能專精加速是怎樣計算的？"],
  ["心情与宿舍", "值班累了，回到宿舍要多久才會恢復心情？"],
  ["制造站机制", "Why did production stop when the factory storage was full?"],
  ["贸易站机制", "貿易站交付一張訂單需要多少赤金？"],
  ["加工站机制", "What affects workshop byproduct probability?"],
  ["控制中枢机制", "指揮中心的進駐人員能讓各設施少消耗多少心情？"],
  ["罗德岛基建建设", "基地升級需要哪些建材？"],
  ["赤金生产线", "How many pure gold bars can my production line supply?"],
  ["自动轮换", "What are the limitations of automatic rotation?"],
];

// Frozen after the title and vocabulary changes. Record every case, including
// misses. Repeated target documents need distinct query identifiers.
const followup = [
  ["可露希尔基建终端使用问答", "明明没基建技能，为什么自动排出来还是让这个人进中枢？"],
  ["可露希尔基建终端使用问答", "終端算出的班表要怎麼匯入 MAA？"],
  ["可露希尔基建终端排班机制", "排班器分配工位之前先排哪些房间？"],
  ["练卡取向", "想專門為了基建精二一個人，怎麼判斷多久能回本？"],
  ["布局总表", "看到别人发的 252 和 243，这三个数字分别代表哪三种建筑？"],
  ["产出常数表", "按一倍效率每天能产几本中级经验书？"],
  ["干员升级与模组消耗", "干员把模组升到三级的素材消耗怎么查？"],
  ["训练室机制", "精神锻炼的减半效果可以和专精加速叠在一起吗？"],
  ["企鹅物流", "德克萨斯和拉普兰德进同一个贸易站还缺谁？"],
  ["叙拉古", "伺夜和贝洛内一起工作，谁放中枢有额外订单加成？"],
  ["孑", "孑的摊贩经济为什么要看订单库存？"],
  ["配合意识", "槐琥在制造站能不能吃到另外两个人的加成？"],
  ["投资", "龙舌兰的投资技能碰到几单赤金才有额外收入？"],
  ["天真的谈判者", "U-Official 进贸易站会给其他人哪些影响？"],
  ["家族认可", "八幡海铃精二后，对贸易站里不同阵营的加成怎么算？"],
  ["违约索赔", "但書是怎麼把小訂單變成大訂單的？"],
  ["慧眼独到", "佩佩的两个贸易技能各自影响什么？"],
  ["丰富工作经验", "丰川祥子值班时对其他设施里的同伴有什么要求？"],
  ["社群的意义", "结城理进厂，谁和他一起工作才有效率？"],
  ["高效率散件", "没有成套的基建组合，谁可以单独上场补赤金站的空位？"],
];

// Independently phrased operator, team and scheduling questions. Keep
// unrecognized names and difficult paraphrases in the reported denominator.
const mixed = [
  ["感染力", "琴柳放中枢的时候，其他设施里的心情消耗也会跟着变吗？"],
  ["流程优化", "冬時的基建技能要配合哪些場所？"],
  ["社群的意义", "結城理進駐之後看誰的數量？"],
  ["配合意识", "How does Waai Fu interact with other operators in the factory?"],
  ["投资", "What triggers Tequila's bonus on gold orders?"],
  ["慧眼独到", "Pepe 能跟其他人的訂單效果一起生效嗎？"],
  ["家族认可", "Umiri Yahata in a trading post — which factions count?"],
  ["违约索赔", "Proviso 的小單加成會不會多消耗金條？"],
  ["菲亚梅塔", "Fiammetta 在宿舍怎樣把另一個人的心情換滿？"],
  ["红云组", "红云带两个加仓库容量的人，有必要一起精二吗？"],
  ["泡泡火神组", "泡泡和火神放在一起，第三位该选谁来撑容量？"],
  ["拉特兰", "拉特蘭體系一定要把所有人放在同一間房嗎？"],
  ["彩虹小队", "Rainbow Team can keep the control center running forever?"],
  ["企鹅物流", "企鹅物流几个老搭档怎么排贸易站更好？"],
  ["赤金生产线", "额外算出来的虚拟产线算不算真实的制造站数量？"],
  ["练卡取向", "想知道为了提高基建产出专门练角色值不值得"],
  ["钱书价值与价值比例", "收益图里经验和钱按什么比例换算？"],
  ["动态换班", "我每天上线时间不固定，能根据干员剩余心情临时调班吗？"],
  ["队列轮换", "我看到有人让几个人按先后顺序循环替换，这是怎么运转的？"],
  ["布局选择", "新手想少造一间发电站，左右两边升级怎么取舍？"],
  ["产出常数表", "工厂基础效率下每小时能做多少作战记录？"],
  ["加工站机制", "How is the workshop by-product chance calculated?"],
  ["无人机使用", "加速贸易订单和制造站哪个更划算？"],
  ["信用、公招与凭证", "每天领取的商店点数有没有存储上限？"],
];

const suites = [
  ["initial", cases], ["holdout", holdout], ["localized", localized],
  ["followup", followup], ["mixed", mixed],
] as const;

const files = await Promise.all((await readdir(root, { recursive: true })).map(p => p.replaceAll("\\", "/"))
  .filter(p => p.startsWith("docs/") && p.endsWith(".md")).sort()
  .map(async p => ({ path: p, content: await readFile(path.join(root, p), "utf8") })));
const indexes = await Promise.all(["index/标题清单.md", "index/消歧字典.json"]
  .map(async p => ({ path: p, content: await readFile(path.join(root, p), "utf8") })));
const corpus: AgentResourcePolicy = {
  schema: 1, systemPrompt: "Check the source.", defaultPersona: "", personas: [], skills: [],
  knowledge: { version: "benchmark", policy: "", files: [...files, ...indexes] },
};
for (const [label] of suites.flatMap(([, set]) => set)) {
  if (!files.some(f => f.path.endsWith("/" + label + ".md"))) throw new Error("Missing evaluation target " + label);
}

// Synthetic prose tests citation fidelity independently of the external corpus.
// The parent prerequisite lies beyond the old first-400-character excerpt.
const context: AgentResourcePolicy = {
  ...corpus,
  knowledge: { version: "context", policy: "", files: [
    { path: "index/标题清单.md", content: "- `docs/轮换细则.md` 轮换细则\n- `docs/槽位.md` 槽位" },
    { path: "index/消歧字典.json", content: JSON.stringify({ combination_aliases: {
      定班: { canonical: "固定轮换", file: "docs/轮换细则.md" },
    } }) },
    { path: "docs/轮换细则.md", content: [
      "# 固定轮换", "此流程只适用于固定轮换安排。", "背景说明。".repeat(100), "执行前必须预留一个接替席位。",
      "## 交接时机", "仅在上一班完成复核后执行交接。", "## 例外", "临时取消时保留原班次。",
    ].join("\n\n") },
    { path: "docs/槽位.md", content: "# 槽位\n接替席位必须处于启用状态。" },
  ] },
};

const pool = new Pool({ connectionString: url });
const id = randomUUID();
const contextId = randomUUID();
const options = { requireSemantic: true };
try {
  const index = await preparePublication(pool, corpus.knowledge.files);
  const contextIndex = await preparePublication(pool, context.knowledge.files);
  const version = -1 - Math.floor(Math.random() * 1_000_000_000);
  await pool.query("INSERT INTO app.agent_policy_version(id,kind,version,payload) VALUES ($1,'resources',$2,$3),($4,'resources',$5,$6)",
    [id, version, JSON.stringify(corpus), contextId, version - 1, JSON.stringify(context)]);
  await storeKnowledgeIndex(pool, "arknights", id, index);
  await storeKnowledgeIndex(pool, "arknights", contextId, contextIndex);
  for (const [sample, set] of suites) {
    const measurements: number[] = [];
    let titleHits = 0, hybridHits = 0, firstHits = 0;
    for (const [name, query] of set) {
      const prior = await searchKnowledgeBase(query, corpus);
      const start = performance.now();
      const results = await hybridSearch(pool, "arknights", id, corpus.knowledge.files, prior.expandedQuery, prior.exactPaths, options);
      measurements.push(performance.now() - start);
      const match = (hit: { path: string }) => hit.path.endsWith("/" + name + ".md");
      const title = prior.matched.slice(0, 5).some(match);
      const rank = results.findIndex(match) + 1;
      const hybrid = rank > 0;
      if (rank === 1) firstHits++;
      if (title) titleHits++;
      if (hybrid) hybridHits++;
      console.log(JSON.stringify({ sample, name, query, title, hybrid, rank: rank || null, ms: Math.round(measurements.at(-1)!) }));
    }
    measurements.sort((a, b) => a - b);
    console.log(JSON.stringify({ sample, cases: set.length, titleHits, hybridHits, firstHits, model: index.model,
      documents: files.length, chunks: index.rows.length, p95Ms: Math.round(measurements[Math.ceil(.95 * measurements.length) - 1]) }));
    if (hybridHits <= titleHits) process.exitCode = 1;
  }

  const prior = await searchKnowledgeBase("定班交接复核完毕之后何时执行？", context);
  const [first] = await hybridSearch(pool, "arknights", contextId, context.knowledge.files, prior.expandedQuery, prior.exactPaths, options);
  const parentPrerequisite = first?.parent.includes("执行前必须预留一个接替席位。") ?? false;
  const parentException = first?.parent.includes("临时取消时保留原班次。") ?? false;
  const body = first?.body.includes("仅在上一班完成复核后执行交接。") ?? false;
  const alias = first?.path === prior.exactPaths[0] && first?.path === "docs/轮换细则.md";
  console.log(JSON.stringify({ sample: "context", parentPrerequisite, parentException, body, alias }));
  if (!parentPrerequisite || !parentException || !body || !alias) process.exitCode = 1;
} finally {
  await pool.query("DELETE FROM app.agent_policy_version WHERE id=ANY($1::text[])", [[id, contextId]]);
  await pool.end();
}
