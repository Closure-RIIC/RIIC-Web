# 助理运行时与存储

## 入口与执行

- [聊天入口](../apps/arknights/src/server/agent/chat-handler.ts)校验会话、限流和请求。模型和计费配置见[网关运维](./AGENT_GATEWAY_OPERATIONS.md)。AI SDK 7 传递流式消息。每次调用都要通过实际响应模型和已发布费率校验。
- [工具包](../packages/agent-tools-arknights/src/index.ts)定义 15 项确定性工具与五个组。新请求按最后一条用户提问加载常驻组和匹配组，模型可用 `load_agent_skill` 扩展下一步的工具。执行前再次检查可用组。
- [提示词](../packages/agent-core/src/runtime/prompt.ts)依次装配守则、人格、偏好与页面和排班摘要、按需工具规则。内置守则和常驻组共约 626 字，旧版内置守则为 5,338 字。统计不含工具参数和动态内容。后台自定义守则继续生效。
- 简单问题直接调用模型。复杂意图或用户点选「深度规划」时，[LangGraph.js 流程](../packages/agent-core/src/runtime/planner.ts)隔离规划草稿，只把工具调用和核实结果交给最终生成步骤。规划最多六轮，连续两轮工具出错后收尾。整次请求含续写最多调用模型 12 次，受总时限及每步钱包预留约束。
- 规划中的互斥选择和排班确认分别记录断点。选择结果只允许消费一次。后续规划读取已选目标，重新查询易变的账号数据。

## 数据库与同步

升级前备份数据库，保留已有 0032，按顺序应用 0033 至 0037。0037 会生成全文索引列和 GIN 索引，大表升级需安排维护窗口。先迁移，再部署服务和助理 worker。回退服务时保留新增列和未结算记录。

[云端接口](../apps/arknights/src/app/api/agent/cloud/route.ts)要求启用账号云同步并持有当前授权。用户、游戏、服务器、角色四级隔离，未绑定时使用单独的 `unbound` 作用域。新客户端把对话版本传给聊天接口。问题随请求准入入库，服务端消费过滤后的 SDK 流并写入回答。过期版本在上游请求前拒绝。旧客户端保留带版本校验的正文同步接口。

界面显示最近五个对话，每个会话读取最近 200 条消息。长对话保留开头目标、阶段摘录和最近 24 条消息。正文同步只保存文字和不透明任务引用，附件保留在本机。任务详情按登录身份重新加载。用户可以调整、暂停或删除结构化偏好。删除后保留版本，旧客户端无法覆盖删除记录。只从本次明确提交的偏好指令识别布局、换班节奏和回答长度。

## 排班确认与恢复

模型只能生成候选配置。用户可在卡片上调整单项再确认。只查询状态不会授权新求解。服务端恢复对应作用域和会话的断点，复核价格及数据来源，将领取和积分预留放在同一事务中。

[执行器](../apps/arknights/src/server/agent/schedule-runner.ts)保留任务标识和执行所需快照。进程中断后，助理 worker 或状态查询可接管租约到期的任务，复用上游幂等键及已记录的作业 ID。完成时校验租约，在同一事务内保存工作台结果、结算并清除临时快照。失败或取消释放预留，迟到结果无法再次扣费。升级前已处于 running 且缺少执行快照的旧任务需要人工核账。

## 知识库

保留消歧字典和标题精确层。后台发布或回滚资源时，按 Markdown 标题树预先分块，核对内容指纹，再与策略版本一起提交。查询按固定版本合并 PostgreSQL 全文检索和可选 pgvector 余弦排名，使用 RRF 融合并补充父章节。公开索引首次使用时按角色复制，容量评估需计入活跃角色和保留版本数。

默认启用全文检索。需要语义检索时，先让 PostgreSQL 支持 pgvector，设置迁移连接 `DATABASE_MIGRATION_URL`，运行 `npm run db:agent-vector`。在服务端回环地址部署 Ollama，加载 512 维中文 BGE 模型，设置 `AGENT_KB_VECTOR_ENABLED=1`、`AGENT_KB_EMBEDDING_URL` 和 `AGENT_KB_EMBEDDING_MODEL`。向量服务只接收文档片段和检索短语。开启后重新发布知识库资源，确保发布和查询使用相同模型摘要。启用语义检索后服务缺失或模型不一致会报错。切回全文模式也需重新发布资源。

## 验证

使用 Node 22 和 npm。集成测试仅允许隔离数据库，`AUTH_INTEGRATION_DATABASE_URL` 指向名字以 `_test` 结尾且已完成迁移的实例。检索评估还需设置 `AGENT_KB_DIR` 指向 [RIIC-knowledge](https://github.com/Closure-RIIC/RIIC-knowledge)，启用语义服务并安装向量列。

```sh
npm test
npm run test:auth-integration
npm run test:e2e
npm run test:agent-retrieval
npm run check
npm run build
npm run worker:build
```

网关集成测试使用本机 HTTP 模型替身和隔离 PostgreSQL。排班崩溃恢复测试使用模拟求解器。浏览器测试使用脱敏接口样例。上线前还需核对实际模型网关和目标版本求解器的协议、用量和幂等行为。
