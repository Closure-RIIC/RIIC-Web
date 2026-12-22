# 支付链路与对账

> 文档角色：current-reference
> 生命周期状态：current
> 领域键：billing.payment
> 当前真源：本仓计费服务、数据库迁移、支付平台协议
> 摘要：核对建单、收款、分期发放、人工补单与退款登记
> 代码范围：apps/arknights/src/server/billing/、apps/arknights/src/app/api/billing/、packages/platform-server/src/db/schema.ts、scripts/agent-worker.mts
> 代码锚点：[建单](../apps/arknights/src/server/billing/orders.ts)、[支付核验与履约](../apps/arknights/src/server/billing/payments.ts)、[月卡](../apps/arknights/src/server/billing/monthly.ts)、[对账](../apps/arknights/src/server/billing/reconciliation.ts)、[后台处理](../apps/arknights/src/server/billing/admin.ts)
> 关联链路：[Agent 计费](agent-billing-prototype.md)、[开放策略](FEATURE_ROLLOUT.md)、[发布流程](PR_RELEASE_GUIDE.md)

## 1. 入口和使用规则

登录后在 `/billing` 选商品及可用渠道。支付宝可在本站选 1–24 份，爱发电在原商品页选份数。支付宝按终端生成电脑或手机网站支付链接。浏览器在当前页跳转。用户可复制本站订单号，已付款未到账时请保留渠道交易号和本站订单号，避免再次付款。

- ¥5、¥10 积分包每份分别发 50、110 永久积分。¥1 测试包每份 10 永久积分，仅对有权限的管理员显示。
- ¥19.90 月卡每份有效 30 天，每期发 300 积分。续费排在当前权益和已购各期之后。当前积分提前用完也不提前发下一期。一次买 12 份合计 ¥238.80，覆盖 360 天，首期生效时可用 300 分，另有 11 期待生效。
- 到期清除未用月卡积分。进行中请求的冻结额只供原请求结算，过期释放部分同时清除。永久积分不受影响。钱包读取、扣费和 Worker 都能推进到期月份，停机跨过多期时逐期记录发放与过期。
- 退款仅登记申请。管理员操作不会调用渠道退款、扣回积分、取消月卡或把订单改成已退款。原有消费流水退还仍只处理站内积分。

## 2. 如何判断是否到账

| 数据 | 核对依据 |
| --- | --- |
| `billing_order` | 本站用户、唯一 `custom_order_id`、渠道、购买方式、商品和单价快照。爱发电实际付款份数在核验后回写 |
| `billing_checkout_request` | 用户与请求键绑定同一意向单，重复请求不能换商品或渠道 |
| `billing_payment` | 渠道和交易号联合唯一。保留首次来源、首次证据、核验金额和订单关系。旧付款无法恢复此前已被覆盖的来源 |
| `billing_monthly_grant` | 一单多期，每期起止时间、积分、发放时间。已排期和已入账分别核对 |
| `billing_wallet`、`billing_ledger` | 余额、预留及带唯一幂等键的实际变动。月卡尚未生效的各期不计入可用余额 |
| `billing_review`、`billing_admin_audit` | 异常原因、处理人、核实依据和处理方式。关闭异常本身不会发分 |
| `billing_refund_registration` | 已付款订单的退款登记，每单一条，保留操作人、金额、原因和时间。此记录不能证明现金已退回 |

`POST /api/billing` 校验账号、来源、商品、份数和渠道。相同用户 30 分钟内重复下单，优先复用同档位、渠道、份数、支付方式、相同快照且仍可支付的订单。支付宝签名链接即时生成。恢复支付前重新核对订单所有者、状态、隐藏标记、有效期和渠道绑定。清空待支付订单只改变展示。旧版已进入核验的订单也会屏蔽恢复支付。

履约在同一 PostgreSQL 事务锁定付款、订单和钱包，核对历史付款及补账记录，更新账本或月卡排期，标记订单 `paid` 和付款 `fulfilled`，并关闭对应异常。写入失败整笔回滚。重复通知不重复发放。另一笔交易绑定同一订单、金额或份数冲突时进入核验。已过期或已隐藏的订单仍可接收迟到的真实付款。

## 3. 渠道验证

### 爱发电

按[爱发电开发者手册](https://guide.afdian.com/creator/developer)，[服务端](../apps/arknights/src/server/billing/afdian.ts)签名调用 `query-order`。通知入口 `POST /api/billing/webhooks/afdian` 只提取交易号。付款人、状态、关联号、金额、商品和数量都取自主查结果。验证探针不发积分。普通回调有频率限制，相同在途查单合并，暂未查到时短暂缓存并返回 503。接收成功的 `ec=200` 也可能表示已留存待核验付款。

仅接受成功状态 2，核对 `plan_id` 和原商品。售卖商品取唯一 SKU 的整数 `count`，常规方案取整数 `month`。校验 1–24 份并精确比对实付分数与单价乘份数。混合规格、折扣、兑换、缺份数或不一致时转人工。关联号可从独立的备注片段识别，多号冲突不自动发放。持久化证据限定为查账所需字段，避免保存地址、电话或整段备注。

### 支付宝

[支付宝适配器](../apps/arknights/src/server/billing/alipay.ts)使用[官方 Node.js SDK](https://github.com/alipay/alipay-sdk-nodejs-all)。电脑端 `alipay.trade.page.pay`，移动端 `alipay.trade.wap.pay`。有效期 30 分钟。金额和订单号由服务端生成。返回页只用本账号的订单 ID 触发节流查单，URL 里的金额、状态均无权发分。

`POST /api/billing/webhooks/alipay` 接收有大小限制的表单，解析一次，拒绝重复字段，执行 RSA2 验签，核对应用、卖家、本站订单、商户绑定和精确金额。成功交易只接受 `TRADE_SUCCESS` 或 `TRADE_FINISHED`，履约提交或确认相同交易已履约后才返回纯文本 `success`。合法的等待付款或关闭通知可确认接收，绝不发分。验签失败、成功交易冲突或事务失败返回 `fail`。

## 4. 自动对账和定点查漏

[Worker](../scripts/agent-worker.mts)分别调度网关维护、两渠道查单、过期订单和月卡。日志 `billing_payment_review` 提示新付款异常，`afdian_page_failed`、`alipay_merchant_mismatch` 或任务名带 `_failed` 提示检查配置与可用性。日志只记录渠道、阶段、计数或原因码，不传递支付凭据。外部告警接收端由部署环境配置。

- 爱发电首页目标间隔 30–60 秒。另一路逐页扫描，通常覆盖最近 7 天并重叠 6 小时，完整一轮后等待一小时。长时间中断时从首页重新追溯到上次完整扫描之前。已入账、已关闭、待人工核验的付款批量跳过。游标使用数据库租约，网络请求期间不占用数据库连接，失败保留重试位置。
- 上游按创建时间倒序分页。缺少显式时间时，只将合法交易号日期前缀用作扫描边界提示。无法识别整页时间时继续翻页。新订单插入、停机、限流或接口故障均可能延迟到账，不能保证一分钟内完成。
- 支付宝每轮最多查 20 笔同商户待处理单，校验响应签名后履约。未创建交易且超时才标过期。等待付款且超时先请求关单，只有确认关闭才更新订单。查单失败保留重试，异商户待支付单单独告警。
- 源码环境用 `npm run billing:backfill`，独立制品用 `node .output/scripts/backfill-afdian.mjs`。从标准输入逐行传入 1–50 个爱发电交易号，使用私有输入重定向，避免把交易号写入命令行或公开日志。默认只查询渠道和本站状态，输出序号和核对结果。核对后使用 `npm run billing:backfill -- --apply` 或制品命令追加 `--apply` 才可能写入。必须配置恢复时间，仍受同一历史边界、核验和去重限制。操作逐笔提交，失败返回非零，可安全重试。已关闭或待处理记录不自动重开。

## 5. 人工处理与副作用

在 `/admin/billing` 从待核验付款提示进入「付款异常」。此页默认展示全部日期的待处理付款，AI 计量问题单列在「AI 对账」。可按交易号、本站订单号、订单用户 ID 或参考邮箱搜索。订单关联用户只供核查，不确认为付款人。爱发电缺少本站订单号时，仅在同一爱发电账号的已履约历史均能核对到同一名用户、且此前已有成功订单时，提示历史用户 ID。历史提示不会填入补单表单，也不参与自动履约。没有可靠的关联记录时不能凭同金额、时间、昵称或邮箱认领。

1. 核实渠道付款凭证、用户身份、商品、是否退款以及是否已经补偿。缺少确认依据时保留待核验状态。
2. 需要补发时选「核验补单」，提供匹配的本站订单号、独立核实的用户 ID 和依据。爱发电会再次查单，支付宝核对已验签凭证。服务端决定商品、份数和权益，校验不通过不会修改钱包。缺少可核验订单时保留异常，不用普通调账代领。
3. 确认已处理或无需发分时再选「关闭异常」，填写依据。关闭后重放不再发分。未关联付款的一般调账保留，旧交易补入请求只支持原幂等键重试。
4. 在「支付订单」对已核验、已付款的订单选择「登记退款」，填写依据。登记后显示时间，详情和审计可查。此操作不会发起实际退款，也不会影响收入统计。

## 6. 上线配置与迁移

[环境变量模板](../.env.example)只放占位符。Web 和 Worker 应使用同一账户及恢复边界。商户私钥和证书由部署环境挂载，限制文件权限，禁止入库、下发浏览器或写入日志。文件轮换后重启两端。

| 配置 | 用途 |
| --- | --- |
| `BILLING_ACCESS_MODE` | 控制登录用户访问。上线前保持管理员范围。生产保持 `BILLING_PROTOTYPE_MODE=0` |
| `AFDIAN_API_TOKEN`、`AFDIAN_USER_ID` | 签名主查必需。各 `AFDIAN_PAYMENT_URL_*` 需绑定不同商品，支持 HTTPS 商品、方案以及配置明确的 `/order/create?product_type=1&plan_id=…`。实际渠道先验证能否保留关联号 |
| `AFDIAN_WEBHOOK_SECRET` | 平台直接回调时留空。仅受控代理注入 `x-afdian-prototype-secret` 时启用 |
| `AFDIAN_RECONCILE_FULFILL_AFTER` | 带时区的 ISO 8601 时间，以本站订单创建时间为准。留空时扫描只记录或转核验，新订单可由已核实通知履约。设置后，时间点前的旧单不再复用或恢复支付，迟到付款转人工。无效日期会阻止该渠道建单、恢复支付和对账，未来时间会暂停收款直到生效。上线前核对历史退款、补偿和这一时间点 |
| `ALIPAY_MODE`、`ALIPAY_AUDIENCE` | 默认 `off`、`admin`。沙箱 `sandbox` 限非生产环境管理员。正式 `live` 先限管理员验证，通过后才考虑 `all` |
| `BETA_PUBLIC_ORIGIN`、`ALIPAY_APP_ID`、`ALIPAY_SELLER_ID` | 本站 HTTPS 源，无路径或尾斜杠，以及应用 ID 和卖家 PID |
| `ALIPAY_PRIVATE_KEY_PATH` | RSA 应用私钥文件。配合 `ALIPAY_PUBLIC_KEY_PATH` 指向支付宝公钥，或使用下列三证书 |
| `ALIPAY_APP_CERT_PATH`、`ALIPAY_PUBLIC_CERT_PATH`、`ALIPAY_ROOT_CERT_PATH` | 应用公钥证书、支付宝公钥证书与根证书，须成套使用，不能再配置普通公钥 |

1. 先备份，核对数据库角色及迁移连接，执行 `npm run db:migrate`。迁移脚本只读检查已应用时间与哈希前缀。发现倒序、未知哈希或缺失前缀时先核对，禁止重写历史迁移。
2. [0035](../drizzle/0035_payment_channels.sql)增加商品快照、分期、幂等请求、退款登记和索引。保留旧钱包、冻结额、历史账本和原始订单。旧订单份数默认 1，无新快照时用原始金额、积分和付款链接匹配。索引创建需要考虑写入锁和部署窗口。
3. 同步切换 Web 与 Worker，避免两版写入并存。核对生效版本、健康检查、回调地址、真实渠道查单与钱包终态。缺失密钥时对应渠道拒绝建单，其他可用渠道和余额读取保留。
4. 回退先收紧前台开放范围，保留已付款通知、查单和月卡发放能力。存在未结算订单或排期时，不能切回不识别新表的旧写入端。保留新增表和流水，优先前向修复。不要通过删记录、清空钱包或重跑历史批次恢复。

## 7. 验证范围

- `npm test` 包含金额、份数、商品链接和既有导出用例。
- `npm run test:auth-integration` 真实连接隔离 PostgreSQL，覆盖支付事务、并发、历史订单、月卡、Agent 预留、管理员与原有账号回归。使用本机独立且已迁移的 `AUTH_INTEGRATION_DATABASE_URL`，数据库名以 `_test` 结尾。
- 同一提交构建 `npm run build:ci:arknights` 和 `npm run worker:build`，将 `APP_BUILD_ID` 设为候选 SHA。安装 Playwright Chromium 后运行 `npm run test:billing-http`，通过实际 Nitro、Better Auth、浏览器、Worker 与隔离数据库核对结果。使用 `scripts/check-required-results.mjs` 校验报告与候选 SHA。
- 自动化仅用临时 RSA 密钥和本地渠道响应，浏览器跳转在外部请求发出前截停。商户资质、真实沙箱或正式支付、渠道到账、证书链校验与实际通知可达性需在对应环境独立验收。
