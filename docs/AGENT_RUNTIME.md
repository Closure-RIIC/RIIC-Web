# 助理运行时与存储

## 入口

- [聊天](../apps/arknights/src/server/agent/chat-handler.ts)校验会话、模型和请求。AI SDK 7 负责流式回答。网关配置见[运维文档](./AGENT_GATEWAY_OPERATIONS.md)。
- [工具包](../packages/agent-tools-arknights/src/index.ts)定义 15 项工具的契约和五个组。确定性计算、账号读取与工作台交接仍调用原来的站点实现。新请求只向模型暴露常驻组和意图匹配的组。模型可用 load_agent_skill 扩充当前请求的可用工具。
- [步骤策略](../packages/agent-core/src/runtime/steps.ts)在首轮后检查工具结果。连续两个失败步骤或等待确认时关闭后续工具调用。AI SDK 执行模型调用循环，LangGraph 决定继续条件并处理确认断点。
- [云端接口](../apps/arknights/src/app/api/agent/cloud/route.ts)复用网站授权。云同步启用且当前数据授权有效时同步正文，按会话最近更新时间展示五条。附件、推理和工具快照不随正文上传。排班任务的配置、断点和求解结果由独立任务表保存。旧浏览器记录不会自动上传到新角色。

## 数据库

依次应用 0033、0034、0035。新表的唯一键和读写条件包含网站用户、游戏、服务器、角色。明日方舟使用当前森空岛角色的 channelName 和 uid，未绑定时使用独立的 unbound 作用域。偏好仅允许枚举值，删除后清空值并保留版本，旧客户端无法覆盖墓碑。

知识检索先查消歧字典和标题。已发布资源按策略 ID 固定版本，首次读取时在当前作用域内按标题分块，整批插入。查询使用 PostgreSQL 全文检索；数据库已经启用 vector 扩展时合并余弦距离排名。当前为本地 384 维词项哈希，无外部向量服务调用。索引按作用域复制，旧策略版本随对应策略记录删除。部署前需评估数据库容量和召回质量。

## 排班确认

模型只能提交候选配置。用户确认后，服务端按作用域、对话和任务 ID 原子领取 pending 任务，恢复 LangGraph 断点，重验价格和计费模式后才调用求解器。重复提交返回已存结果或运行状态，取消后的任务不可重启。

进程在等待确认期间可重启。领取后若进程异常退出，任务可能保持 running。先核对 agent_run、agent_tool_charge、钱包流水及求解结果，不能直接重置为 pending。当前版本不自动重放已领取的付费动作。升级 LangGraph 前需验证未完成断点的兼容性。

## 验证

用 Node 22 和 npm。仅对隔离的、名称以 _test 结尾的数据库设置 AUTH_INTEGRATION_DATABASE_URL。先在同一测试库执行迁移，再串行执行测试。

```sh
node --experimental-transform-types --test --test-concurrency=1 apps/arknights/src/server/agent/cloud-store.integration.test.mjs apps/arknights/src/server/billing/agent-accounting.integration.test.mjs apps/arknights/src/server/billing/model-admin.integration.test.mjs
npm run check:types -w @riic/arknights
npm run check:i18n
```
