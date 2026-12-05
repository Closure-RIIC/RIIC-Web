# 同事防许愿发令提示词模板（直接复制填空）

> 使用方法：只填 `[ ]` 中的白话内容，不要删掉【】中的停手要求与验收命令；模板首行已显式点名对应 Skill，避免遗漏规则。

## 模板 A：纯 UI / 样式 / 文案 / 三语 i18n 改版
```text
我要做【纯 UI / 样式 / 三语 i18n 改版】。
目标应用：[arknights / endfield / 共享 shell]
具体需求：[用白话说明要改哪个页面、按钮、弹窗样式或文案]

【执行规范（动工前先只读核对，未获我确认禁止改代码）】
1. 先只读检查涉及页面组件（apps/<game>/src/components/...），判断本次需求是否会改动计算公式、排序逻辑、后端字段或本地缓存结构。只要触及其中任何一项，立即停下并提示我换用“排班交互/跨端接口/存档迁移”模板，严禁在 UI 组件里顺手夹带计算或正则。
2. 严守工作区边界：共享组件只能放 packages/ui-primitives 或 packages/shell；严禁 apps/arknights 与 apps/endfield 互相导入，严禁浏览器包引入 @riic/platform-server。
3. 文案修改必须三语同步（zh-CN / zh-TW / en），不得遗漏翻译键。
4. 先用 3 句话向我复述：① 你打算改哪几个文件；② 哪几类文件/逻辑你绝对不会碰；③ 改完要跑哪几条命令。等我回“确认”再改代码。

【唯一算完成（Done）的验收命令】
完成后必须实跑并贴出原始退出码：
npm run check:public-repository && npm run test:workspace && npm run check:types
（若改方舟追加 npm run check:i18n；若改终末地追加 npm run test:endfield）
```

## 模板 B：游戏新干员 / 新机制 / 静态数据接入
```text
请先加载并严格遵循 Skill `game-truth-source-gate`（若改动跨到上游求解器内核则同时参照 `arknights-mechanics-contract`）。
我要接入【游戏新干员 / 新版本机制 / 静态数据】。
目标游戏：[arknights / endfield]
涉及干员或条目：[只填干员名、预设布局名，直接粘贴游戏内技能截图或原文即可]

【防瞎编与薄壳铁律（先查真源汇报，未确认前禁止改任何代码）】
1. 【严禁靠记忆填数】你（Agent）必须自行查阅仓库锁定的外部真源核对每一项数值、精英化解锁阶段（区分 tier_0/tier_up 与实际精0/精1/精2）与设施等级（方舟查 RIIC-knowledge 锁定提交；终末地查 packages/endfield-data/sources.json 与 packages/endfield-solver/README.md 锁定来源）。只要在锁定真源里找不到对应记录，必须输出 `knowledge-gap: <缺失条目>` 并立即停下来问我，严禁凭记忆猜数值或照搬未核实的百科！
2. 【严守薄壳红线】方舟基建新机制与效率公式唯一真源在上游 ArkInfraCalc（data/*.json + crates/infra-core）。严禁在 RIIC-Web 中用正则表达式、脚本模板、mood-simulation/catalog-additions.ts 或 manual-schedule-evaluator.ts 补写基建技能或效率公式！若只是立绘/名字/静态显示数据更新，优先运行仓库内的 sync-* 同步脚本，禁手改自动生成文件。
3. 先向我提交《真源核对清单》：① 查到的原始真源依据（及是否有 knowledge-gap）；② 应该改上游还是改下游，具体触及哪些文件；③ 是否涉及跨仓契约变化。等我拍板后再动代码。

【唯一算完成（Done）的验收命令】
- 上游改动：`cargo build --release -p infra-cli && infra-cli verify --all && python3 scripts/audit_building_skill_unlocks.py`（禁新增任何 #[test]）
- 下游改动：`npm run assets:check && npm run check:i18n && npm run test:workspace && npm run check:types`（终末地加 `npm run test:endfield`）
```

## 模板 C：排班工作台交互 / 海报 / MAA·Mower 导入导出
```text
请先加载并严格遵循 Skill `third-party-schedule-contract`。
我要改动【排班页面交互 / 海报展示 / MAA·Mower 导入导出按钮】。
需求描述：[例如：在手排页增加某按钮导出选项 / 修复导入某作业时界面展示异常]

【防重写规则铁律（先列字段映射，禁止前端再造解析器）】
1. 先只读查阅上游契约类型（packages/contracts/solver-http.ts）与服务端路由（api/schedule/{import,export}、api/manual/evaluate、api/mood/simulate），以及上游 Rust 导出真源（crates/infra-core/src/export/{maa,mower}.rs）。特别注意排查 `TS 可选字段 ?:` 与 Rust `#[serde(default)]` 的语义差异，严禁靠猜测字段名或自己在前端补默认值掩盖缺字段。
2. 严禁在前端/Node 侧重新编写 MAA/Mower 解析、排班重排、房间效率重算或篡改 autofill 四态 / 跨周期 dorm_locks 语义；也严禁去改遗留冻结文件（manual-schedule-evaluator.ts / mood-simulation/engine.ts / mower-plan.ts）。任何解析或导出规则缺失，先停下来告诉我需要从 Rust 端扩展。
3. 严禁过滤或隐藏后端返回的 warnings / lossy_notes / 缺位诊断信息；出站必须经过 public-plan.ts 白名单与 maa-safety.ts 脱敏，严禁 {...raw} 透传内部结构；不得破坏旧手排草稿的兼容保护提示。
4. 动工前先输出一张《字段与警告流向表》（前端表单字段 -> API 入参 -> Rust 契约字段 -> 前端展示/报错位置），经我确认再编码。

【唯一算完成（Done）的验收命令】
- 下游必跑：`npm run test:api-contract && npm test && npm run test:workspace && npm run check:types`（若改 Mock 响应必须对照真实 Contract/PublicApiError 结构，且测试需覆盖合法与最小非法反例，禁 readFileSync 扫描伪测试）。
- 若涉及前后端契约/导出联动，额外附带至少 1 条真实 `infra-cli http-serve` 往返冒烟实测结果，并明确分开汇报“Mock 覆盖”与“真实进程覆盖”。
```

## 模板 D：跨端新接口开发 / Rust ↔ TypeScript 契约扩展
```text
请先加载并严格遵循 Skill `riic-cross-repo-sync`。
我要新增/修改【Rust 计算端与 Web 网站之间的 HTTP 接口字段或能力】。
业务目的：[一句话说明前端新增什么控制项或需要展示什么新结果]

【单向契约流铁律（禁手工改 .ts 契约，禁只升一边）】
1. 唯一契约源头在 ArkInfraCalc/crates/infra-core/src/contracts.rs（必须使用强类型 + schemars::JsonSchema + BTreeMap + #[serde(deny_unknown_fields)]，严禁 serde_json::Value 逃逸）。
2. 严禁在 RIIC-Web/packages/contracts/solver-http.ts 手工添加或修改任何类型！必须修改 Rust 后运行 `infra-cli export-contracts` 导出并逐字节同步到 Web 仓。
3. 先全面排查下游连锁点：① `solver-http-client.ts` 与 `solver-output-contract.ts`；② `public-plan.ts` 白名单投影与脱敏；③ `plan-cache-key.ts`（凡影响计算/导出的参数必须进入缓存键！）；④ `api-contract.ts`（确认 Web 校验没有比 Rust OpenAPI 更严或错位，避免合法请求被误杀 422）。
4. 遵守两仓测试硬隔离：ArkInfraCalc 禁加任何 #[test]；RIIC-Web 必须编写行为级单测验证契约边界与缓存键。
5. 先提交《跨仓契约影响单》给我确认（包含：Rust struct 变更、预计受影响的 Web 消费者列表、缓存键与脱敏变更点），确认后先改上游、再同步下游。

【唯一算完成（Done）的验收命令】
- 上游：`cargo fmt --all -- --check && cargo build --release -p infra-cli && infra-cli verify --all` + `export-contracts` 零差异 + 真实 `http-serve` 1正1负探针；
- 下游：`npm run check:types && npm run test:platform && npm run test:api-contract && npm run build:all` + 真实后端冒烟验证。
```

## 模板 E：玩家本地缓存 / 云端工作区 / 账号与计费改造
```text
请先加载并严格遵循 Skill `player-asset-zero-loss`。
我要改动【浏览器本地缓存 / 手排或海报草稿 / 云端工作区同步 / 数据库迁移 / 计费与额度】。
具体需求：[说明要加什么持久化字段、改哪条同步时机或数据库表/计费逻辑]

【玩家资产零丢失 & 资金 Fail-Closed 红线（先交迁移方案，再动手改）】
1. 先只读检查 `persistence.ts`（含 `SESSION_VERSION` 迁移机制）、`manual-schedule.ts` 存储校验、`useAccountCloudWorkspace.tsx`、`platform-server/src/workspace.ts` 与 `db/schema.ts`。
2. 【禁清档铁律】升级本地存储版本号或 DB Schema 时，必须保证对“当前版本及所有历史版本”无损向后兼容：
   - 严禁通过提升版本号清空、覆盖或删除玩家旧版 `layout`、`operbox`、`localLayoutBackup`、手排草稿或历史收藏！
   - 若旧版本计算结果（`result`）已不兼容，仅允许剥离 `result` 并亮出 `legacy_recalculation_required` / `legacyResultRejected` 显式重算提示，玩家资产原样保留。
   - 云同步严禁绕过 `revision` / `cloudWorkspaceFingerprint` 并发冲突守卫（`AIC-DATA-8005`），严禁空本地状态自动覆盖云端，森空岛恢复须保持世代防串台锁。
3. 【禁止删除或改弱保护测试】严禁删除既有持久化、无损迁移、隐私脱敏或计费回归测试，严禁篡改历史版本测试快照掩盖迁移失败。
4. 【计费与权限】必须 fail-closed（先校验与锁表记账，后写入或输出流，时间判定须与 PG 事务/锁后实时时钟一致）。
5. 先向我提交《无损迁移与并发冲突处置方案》（含：旧数据读取长什么样、老测试快照怎么保过），我批准后再修改代码。

【唯一算完成（Done）的验收命令】
npm run check:public-repository && npm run check:types && npm test（覆盖 persistence / cloud-sync / skland-restore-guard / workspace-payload）+ `npm run test:auth-integration`（仅使用隔离测试数据库，严禁触碰生产库）。
```

## 模板 F：森空岛接入 / 跨站共享能力（方舟 ↔ 终末地 ↔ platform-api）
```text
请先加载并严格遵循 Skill `player-asset-zero-loss`（如涉及同步恢复）与 `real-contract-e2e-gate`。
我要改动【森空岛绑定/同步、跨应用登录或共享平台模块】。
涉及模块：[arknights / endfield / platform-api / shell]
需求描述：[描述需要调整的授权流程、跨站能力或共享逻辑]

【边界与脱敏铁律】
1. 必须先核对 `docs/WORKSPACES.md` 与 `scripts/workspace-layout.test.mjs`：服务端逻辑进 `packages/platform-server`，纯浏览器共享进 `packages/{shell,platform,ui-primitives}`，严禁浏览器包引用 `@riic/platform-server`，严禁 `apps/arknights` 与 `apps/endfield` 互相导入。
2. 森空岛凭据、Cookie、Token 及原始完整响应禁止写入长期持久化或出站 DTO；异步恢复必须保留 `SklandRestoreGuard` 世代校验与用户授权协议确认。
3. 严禁写入任何本机路径、私网 IP、`.ts.net` 主机名或未脱敏密钥到仓库文件。
4. 先用 3 句话向我确认：改动落在哪几个包、是否影响工作区边界与数据脱敏，确认后再动手。

【唯一算完成（Done）的验收命令】
npm run check:public-repository && npm run test:workspace && npm run test:platform && npm run test:skland-qr && npm run check:types
```

## 模板 G：线上 Bug 应急排查与回归加固（严打 Mock 测试剧场）
```text
请先加载并严格遵循 Skill `real-contract-e2e-gate`。
线上/测试服出现 Bug：[直接贴错误码如 AIC-PLAN-3004 / requestId / feedback 编号 / 报错截图或现象]

【只定位不盲修、不欺骗验收规则】
1. 【先找最早放行错误状态的 Owner】先只读排查：根因到底在上游 Rust 内核/契约、Node 代理/缓存/脱敏层，还是前端状态处理？在找到确定触发路径并向我汇报之前，禁止直接动手改代码。
2. 【禁下游吞错兜底】严禁在 catch 里吞错返回 exit 0 / 假成功、静默 `.filter()` 丢异常项、或静默回退默认配置掩盖失败。
3. 【禁止测试剧场】回归用例禁止读源码字符串（`readFileSync+includes`）充数；如果前端 E2E 需要用到 `page.route` Mock，响应体必须使用符合 `contracts/solver-http.ts` / `PublicApiError` 真实信封的构造器（禁止手写纯文本或臆想 JSON 跑假绿）。
4. 先向我汇报：① 最早出错的 Owner 文件与根因；② 为什么旧测试没拦住；③ 准备怎么用“改前必败、改后必过”的用例验证，等我确认再修复。

【唯一算完成（Done）的验收命令】
必须同时展示：① 修复前最小复现失败证据与修复后通过证据；② 对应全量静态检查与真实契约验证（`npm run check:public-repository && npm run check:types && npm run test:api-contract && npm run build:all` 或上游 `infra-cli verify --all` / 真实 `http-serve` 探针），并明确分栏列出“Mock 覆盖范围”与“真实进程验证结果”。
```
