# 首次调用 API — 可露希尔基建终端（RIIC-Web Open API）

RIIC-Web 提供标准的 HTTP + JSON 开放接口（`/api/v1/*`）。通过配置 `base_url` 与个人 `api_key`，你可以直接使用 `curl`、Python、Node.js 调用全部开放能力，或通过官方 **`RIIC-MCP`** 适配器接入 Claude Desktop、Cursor、Claude Code 等 AI Agent 工具。

| PARAM | VALUE |
|---|---|
| `base_url` | `https://your-riic-web-domain.com`（本地开发：`http://127.0.0.1:5175`） |
| `api_key` | 在网站 `/api-keys` 申请一个 API key（格式 `riic_api_<64位十六进制>`，需完成邮箱验证） |
| `Authorization` | `Bearer ${RIIC_API_KEY}` |
| `Idempotency-Key` | 可选（16–128 位字母/数字/下划线/短横线/冒号，推荐用于付费工具防重放） |
| `endpoints` | `GET /api/v1/account`、`GET /api/v1/tools`、`POST /api/v1/tools/:name/invoke` |
| `RIIC-MCP` | 本地 `npx -y @riic/mcp`（stdio）或远程 `POST /mcp`（Streamable HTTP） |

> **计费与退费说明**：所有收费接口统一扣减站内通用积分钱包（优先扣减有效月卡积分，不足时扣永久积分）。参数校验失败、前置检查失败（如缺云端 MAA）或触发限流/并发拒绝均**不扣费**；实际执行失败或超时（>180s）将**自动按原分桶全额退还**。

---

## 接入 Agent 工具（RIIC-MCP）

如果你使用 Claude Desktop、Cursor、Windsurf、Claude Code 等支持 MCP 协议的客户端，可直接挂载官方 `@riic/mcp`，无需编写 HTTP 调用代码；建议同时安装随包附带的 `skills/riic-mcp/SKILL.md`（源码位于本仓库 `services/mcp/skills/riic-mcp/SKILL.md`），辅助 Agent 按「免费只读优先 → 确认参数与收费 → 串行求解」的最佳实践工作。

### 方式 A：本地 `stdio` 模式

```json
{
  "mcpServers": {
    "riic": {
      "command": "npx",
      "args": ["-y", "@riic/mcp"],
      "env": {
        "RIIC_API_BASE_URL": "https://your-riic-web-domain.com",
        "RIIC_API_KEY": "riic_api_YOUR_64_HEX_KEY"
      }
    }
  }
}
```

### 方式 B：远程 `Streamable HTTP` 模式

```json
{
  "mcpServers": {
    "riic": {
      "url": "https://mcp.your-domain.com/mcp",
      "headers": {
        "Authorization": "Bearer riic_api_YOUR_64_HEX_KEY"
      }
    }
  }
}
```

> 若自行集中托管 `services/mcp` 的远程 HTTP 服务（`npm run start:mcp:http`），请在 `RIIC-Web` 配置 `API_GATEWAY_SHARED_SECRET`（≥16 字符）并在 MCP 服务配置相同 `RIIC_GATEWAY_SHARED_SECRET` 与 `RIIC_TRUST_PROXY=1`，转发时会自动附带 `X-RIIC-Gateway-Secret` 与 `X-RIIC-Client-IP` 按终端真实 IP 计入兜底限流。

---

## 调用开放 API

在创建 API key 之后，你可以使用以下样例脚本调用 `/api/v1/tools/:name/invoke`。运行示例前，请在当前终端中将环境变量 `RIIC_API_KEY` 设置为你的 API key。

### `curl`

```bash
# 1) 免费查询示例（0 积分）
curl https://your-riic-web-domain.com/api/v1/tools/query_skills/invoke \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${RIIC_API_KEY}" \
  -d '{
    "arguments": {
      "query": "银灰",
      "limit": 5
    }
  }'

# 2) 收费排班求解示例（默认 1 积分，携带 Idempotency-Key 防重放）
curl https://your-riic-web-domain.com/api/v1/tools/solve_schedule/invoke \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${RIIC_API_KEY}" \
  -H "Idempotency-Key: solve_20270101_0001" \
  -d '{
    "arguments": {
      "layoutPreset": "243",
      "scene": "balanced",
      "boxSource": "sample",
      "includeMaa": true
    }
  }'
```

### `python`

```python
# Please install requests first: `pip3 install requests`
import os
import uuid
import requests

resp = requests.post(
    "https://your-riic-web-domain.com/api/v1/tools/calculate_mastery/invoke",
    headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {os.environ['RIIC_API_KEY']}",
        "Idempotency-Key": f"py_{uuid.uuid4().hex}",
    },
    json={
        "arguments": {
            "targetOperator": "银灰",
            "current": 0,
            "target": 3,
        }
    },
    timeout=30,
)
payload = resp.json()
if not resp.ok or not payload.get("success"):
    err = payload.get("error", {})
    raise RuntimeError(f"HTTP {resp.status_code} {err.get('code')}: {err.get('message')}")

print("billing:", payload["data"]["billing"])
print("result:", payload["data"]["result"])
```

### `nodejs`

```javascript
// Node.js 18+ (built-in fetch)
import { randomUUID } from "node:crypto";

const response = await fetch("https://your-riic-web-domain.com/api/v1/tools/query_skills/invoke", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${process.env.RIIC_API_KEY}`,
    "Idempotency-Key": `node_${randomUUID().replace(/-/g, "")}`,
  },
  body: JSON.stringify({
    arguments: {
      query: "银灰",
      limit: 5,
    },
  }),
});

const payload = await response.json();
if (!response.ok || !payload.success) {
  throw new Error(`[HTTP ${response.status} ${payload.error?.code}] ${payload.error?.message}`);
}
console.log("billing:", payload.data.billing);
console.log("result:", payload.data.result);
```

---

## 核心端点与响应格式

所有 `/api/v1/*` 响应均携带 `Cache-Control: private, no-store` 与 `X-Request-Id`（触发 `429` 限流时携带 `Retry-After`）。请求体上限 **64 KB**（支持自定义 `operbox` 的工具为 **512 KB**）。

- **`GET /api/v1/account`**（免费）：返回当前 Key 信息、钱包余额（月卡/永久）、云端 MAA 状态、各接口单账号并发与频控配额。
- **`GET /api/v1/tools`**（免费）：动态返回当前已启用的全部工具、实时积分单价、单账号限流参数与标准 JSON Schema（`draft-7`）。
- **`POST /api/v1/tools/:name/invoke`**：传入 `{ "arguments": { ... } }` 执行指定工具，返回业务结果 `result` 与计费摘要 `billing`。

### 统一成功响应（HTTP `200`）

```json
{
  "success": true,
  "data": {
    "tool": "calculate_recruitment",
    "result": { "source": "sample", "results": ["..."] },
    "billing": {
      "chargedPoints": 0.1,
      "usageId": "d4e1f2a3-...",
      "remainingPoints": 42.4
    }
  },
  "requestId": "6f7f8c30-1c4f-4d1a-9f1a-5d2e3c8b9012"
}
```

### 统一错误响应（HTTP `4xx` / `5xx`）

```json
{
  "success": false,
  "error": {
    "code": "AIC-REQ-1001",
    "message": "工具参数校验失败，请检查入参格式。",
    "retryable": false,
    "fieldErrors": [
      { "path": "tags", "code": "too_small", "message": "Expected >= 1 items" }
    ]
  },
  "requestId": "6f7f8c30-1c4f-4d1a-9f1a-5d2e3c8b9012"
}
```

---

## 开放接口与积分计费说明

> 开放 API（`/api/v1/*`）与站内共享同一积分钱包；实际费率、启停与限流可在后台「API 管理」实时调整，以 `GET /api/v1/tools` 返回为准。

| 工具接口 (`:name`) | 功能与作用 | 默认单次收费 | 默认单账号并发 / 频控 |
|---|---|---|---|
| `resolve_operator`（干员身份解析） | 干员名/外号/简称消歧，查询规范身份与专精资格 | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `query_skills`（基建技能查询） | 按干员、技能名、关键词或标签查询基建技能原文与解锁练度 | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `kb_route`（知识库导诊） | 公开基建知识库导诊，定位最相关文档路径与别名条目 | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `kb_read`（知识库正文读取） | 分页读取公开基建知识库 Markdown 文档正文 | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `load_agent_skill`（加载任务指引） | 按 ID 加载已启用的站内基建分析任务指引 | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `preview_solve_defaults`（排班默认配置预览） | 只读预览排班默认配置（布局、干员源、换班节奏与场景配方） | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `diagnose_account`（账号干员池概况） | 查看云端 MAA 干员池概况、指定干员练度与最近保存排班 | `0` 积分（免费） | 并发 `10` · `120` 次 / `60s` |
| `calculate_recruitment`（公招词条计算） | 公招词条组合计算，输出保底星级与候选干员 | `0.1` 积分 | 并发 `5` · `60` 次 / `60s` |
| `calculate_mastery`（专精训练计算） | 单技能专精训练计算，生成「省操作」与「极速」两套教官方案 | `0.1` 积分 | 并发 `5` · `60` 次 / `60s` |
| `analyze_daily_production`（三日报表日产出分析） | 评估三日报表产能档位、钱书比与赤金每日盈亏 | `0.1` 积分 | 并发 `5` · `60` 次 / `60s` |
| `solve_schedule`（基建排班求解） | 调用站内求解器计算基建三班轮换方案、预估产出与 MAA JSON | `1` 积分 | 并发 `1` · `10` 次 / `600s` |

### 各工具接口详细说明（请求示例与响应示例）

以下工具统一通过 `POST /api/v1/tools/:name/invoke` 调用，请求头携带 `Authorization: Bearer ${RIIC_API_KEY}` 与 `Content-Type: application/json`（收费工具推荐附带 `Idempotency-Key`）。

#### 1. `resolve_operator` — 干员身份解析（免费）
- **功能与作用**：将干员简称、外号、英文名、拼音或 ID 解析为规范身份，并核对当前干员池的持有状态、精英化阶段与专精资格。
- **请求示例**：
```json
{ "arguments": { "query": "银灰" } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "resolve_operator",
    "result": {
      "operator": { "id": "char_172_svrash", "name": "银灰", "rarity": 6, "profession": "GUARD" },
      "ownershipKnown": true,
      "own": true,
      "elite": 2,
      "warnings": []
    },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "a1c02e4b-1b7d-4e92-8b3d-901f2d5e8801"
}
```

#### 2. `query_skills` — 基建技能查询（免费）
- **功能与作用**：按干员名/ID、技能名、效果关键词或标签检索基建技能原文、标签与解锁精英阶段。
- **请求示例**：
```json
{ "arguments": { "query": "银灰", "limit": 3 } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "query_skills",
    "result": {
      "query": "银灰",
      "total": 2,
      "items": [
        {
          "operatorId": "char_172_svrash",
          "operatorName": "银灰",
          "skillName": "喀兰之主",
          "unlock": "精二",
          "tags": ["贸易站", "订单效率"],
          "description": "进驻贸易站时，订单获取效率+20%，且订单上限+4"
        }
      ]
    },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "b2d13f5c-2c8e-4f03-9c4e-012a3e6f9902"
}
```

#### 3. `kb_route` — 知识库导诊（免费）
- **功能与作用**：按问题关键词在公开基建知识库中定位最相关的 Markdown 文档路径，供 `kb_read` 读取正文。
- **请求示例**：
```json
{ "arguments": { "question": "搓玉 源石碎片 243 布局" } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "kb_route",
    "result": {
      "question": "搓玉 源石碎片 243 布局",
      "documents": [{ "path": "docs/1-基础设定/资源体系/产出常数表.md", "title": "产出常数表", "score": 0.92 }]
    },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "c3e2406d-3d9f-4014-ad5f-123b4f70aa03"
}
```

#### 4. `kb_read` — 知识库正文读取（免费）
- **功能与作用**：按 `kb_route` 返回的相对路径分页读取公开基建知识库正文（每页约 16K 字符，可用 `nextOffset` 续读）。
- **请求示例**：
```json
{ "arguments": { "path": "docs/1-基础设定/资源体系/产出常数表.md", "offset": 0 } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "kb_read",
    "result": {
      "path": "docs/1-基础设定/资源体系/产出常数表.md",
      "offset": 0,
      "hasMore": false,
      "nextOffset": null,
      "content": "# 产出常数表\n\n- 制造站赤金单日基础产出..."
    },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "d4f3517e-4ea0-4125-be60-234c5081bb04"
}
```

#### 5. `load_agent_skill` — 加载任务指引（免费）
- **功能与作用**：按 ID 加载站内已启用的白名单基建分析任务指引（SOP），统一外部 Agent 的分析口径。
- **请求示例**：
```json
{ "arguments": { "id": "infra-scheduling-guide" } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "load_agent_skill",
    "result": { "id": "infra-scheduling-guide", "title": "基建排班分析指引", "content": "## 执行步骤..." },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "e504628f-5fb1-4236-cf71-345d6192cc05"
}
```

#### 6. `preview_solve_defaults` — 排班默认配置预览（免费）
- **功能与作用**：在调用付费排班前，免费预览账号将采用的默认布局、干员池来源、换班节奏与指定场景配方。
- **请求示例**：
```json
{ "arguments": { "scene": "balanced" } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "preview_solve_defaults",
    "result": {
      "layoutPreset": "243",
      "boxSource": "maa",
      "rotation": "abc_12_12_12",
      "fiammettaEnable": false,
      "scenario": "balanced",
      "factoryRecipes": ["gold", "gold", "battle_record", "battle_record"],
      "tradeOrders": ["gold", "gold"]
    },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "f6157390-60c2-4347-d082-456e72a3dd06"
}
```

#### 7. `diagnose_account` — 账号干员池概况（免费）
- **功能与作用**：查看云端工作区 MAA 干员池统计、最近保存的排班方案，并可核对最多 30 名指定干员的持有与练度。
- **请求示例**：
```json
{ "arguments": { "operators": ["银灰", "巫恋", "龙舌兰"] } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "diagnose_account",
    "result": {
      "operators": [{ "query": "银灰", "id": "char_172_svrash", "name": "银灰", "own": true, "elite": 2, "level": 90 }],
      "operatorPool": { "source": "maa", "isSample": false, "owned": 286, "elite2": 142 },
      "savedPlans": [{ "title": "243 常规三班", "createdAt": "2027-01-01T06:00:00.000Z", "layoutLabel": "243" }]
    },
    "billing": { "chargedPoints": 0, "usageId": null, "remainingPoints": 60 }
  },
  "requestId": "072684a1-71d3-4458-e193-567f83b4ee07"
}
```

#### 8. `calculate_recruitment` — 公招词条计算（0.1 积分）
- **功能与作用**：枚举 1–5 个公开招募词条的全部有效组合、最低保底星级与候选干员，支持传入自定义 `operbox` 筛选未拥有干员。
- **请求示例**：
```json
{ "arguments": { "tags": ["资深干员", "狙击干员", "群攻"], "minutes": 540, "fourStarOnly": true } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "calculate_recruitment",
    "result": {
      "source": "maa",
      "minutes": 540,
      "results": [
        {
          "tags": ["资深干员", "狙击干员"],
          "minimumRarity": 5,
          "missingCount": 0,
          "operators": [{ "id": "char_129_bluep", "name": "蓝毒", "rarity": 5, "ownership": "owned" }]
        }
      ]
    },
    "billing": { "chargedPoints": 0.1, "usageId": "9f10b21a-3d64-4b88-9b7a-112233445566", "remainingPoints": 59.9 }
  },
  "requestId": "183795b2-82e4-4569-f2a4-678094c5ff08"
}
```

#### 9. `calculate_mastery` — 专精训练计算（0.1 积分）
- **功能与作用**：计算单技能专精（如 0→3）的「省操作」与「极速」两套教官组合、耗时对比与换人时间线。
- **请求示例**：
```json
{ "arguments": { "targetOperator": "银灰", "current": 0, "target": 3, "controlBonus": true } }
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "calculate_mastery",
    "result": {
      "source": "maa",
      "targetOperator": { "id": "char_172_svrash", "name": "银灰" },
      "simple": { "totalSeconds": 112320, "totalTime": "31小时12分", "instructions": ["专一：艾丽妮全程..."] },
      "fast": { "totalSeconds": 97200, "totalTime": "27小时00分", "instructions": ["专一：艾丽妮前 4 小时后换..."] },
      "savedSeconds": 15120
    },
    "billing": { "chargedPoints": 0.1, "usageId": "2a21c32b-4e75-4c99-ac8b-223344556677", "remainingPoints": 59.8 }
  },
  "requestId": "2948a6c3-93f5-467a-03b5-7891a5d60009"
}
```

#### 10. `analyze_daily_production` — 三日报表日产出分析（0.1 积分）
- **功能与作用**：根据连续三天的基建报表数据（最旧在前；省略则读取本地保存报表），评估日均产出档位、钱书比与赤金每日净盈亏。
- **请求示例**：
```json
{
  "arguments": {
    "reportDays": [
      { "lmd": 42000, "goldValue": 38000, "experience": 36000, "orundum": 0 },
      { "lmd": 45000, "goldValue": 40000, "experience": 35000, "orundum": 0 },
      { "lmd": 43500, "goldValue": 39000, "experience": 37000, "orundum": 0 }
    ]
  }
}
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "analyze_daily_production",
    "result": {
      "available": true,
      "dailyAverage": { "lmd": 43500, "goldValue": 39000, "experience": 36000, "totalEquivalent": 79500 },
      "goldBalancePerDay": -4500
    },
    "billing": { "chargedPoints": 0.1, "usageId": "3b32d43c-5f86-4daa-bd9c-334455667788", "remainingPoints": 59.7 }
  },
  "requestId": "3a59b7d4-a406-478b-14c6-8902b6e71110"
}
```

#### 11. `solve_schedule` — 基建排班求解（1 积分）
- **功能与作用**：调用站内 Rust 排班求解器计算最优基建三班轮换方案、预估日均产出与练卡建议；`includeMaa=true` 时附带白名单清洗后的 MAA 导入 JSON。失败或超时（>180s）自动退还 1 积分。
- **请求示例**：
```json
{
  "arguments": {
    "layoutPreset": "243",
    "boxSource": "sample",
    "scene": "balanced",
    "rotation": "abc_12_12_12",
    "includeMaa": true
  }
}
```
- **响应示例**：
```json
{
  "success": true,
  "data": {
    "tool": "solve_schedule",
    "result": {
      "solved": true,
      "factoryRecipes": ["gold", "gold", "battle_record", "battle_record"],
      "tradeOrders": ["gold", "gold"],
      "operatorCount": 312,
      "plan": { "summary": { "dailyLmd": 54200, "dailyExp": 44800, "dailyTotalValue": 99000 } },
      "maa": { "title": "243-balanced", "plans": ["..."] }
    },
    "billing": { "chargedPoints": 1, "usageId": "4c43e54d-6097-4ebb-cead-445566778899", "remainingPoints": 58.7 }
  },
  "requestId": "4b6ac8e5-b517-489c-25d7-9a13c7f82211"
}
```

### 自定义干员池 `operbox` 元素格式（兼容 MAA `Arknights_OperBox_Export.json`）

```json
[
  {
    "id": "char_172_svrash",
    "name": "银灰",
    "elite": 2,
    "level": 90,
    "own": true,
    "potential": 1,
    "rarity": 6
  }
]
```

---

## 错误码与退费说明

| HTTP | 错误码 (`error.code`) | 说明与处理建议 |
|---|---|---|
| `400` | `AIC-REQ-1001` / `AIC-BOX-1101` | JSON 格式错误、参数校验失败（详见 `fieldErrors`）、`operbox` 非法或云端无 MAA 文件（未扣费） |
| `401` | `AIC-AUTH-2008` | 缺少 Bearer Token、格式非 `riic_api_...` 或密钥无效/已删除/已过期 |
| `402` | `AIC-BILLING-4101` | 站内积分余额不足；请前往 `/billing` 补充积分 |
| `403` | `AIC-AUTH-2009` | 账号未完成邮箱验证、已被封禁或当前仅限管理员灰度 |
| `404` | `AIC-AUTH-2007` / `AIC-DATA-8004` | 站点总开关关闭、目标工具已暂停、未知工具名或知识库文档/任务指引不存在 |
| `405` | — | HTTP 请求方法不支持（响应头 `Allow` 标注允许的方法） |
| `409` | `AIC-PLAN-3005` | 同一账号已有排班求解在执行中，或重复提交了相同 `Idempotency-Key` |
| `413` | `AIC-REQ-1002` | 请求体超过 64 KB（普通）或 512 KB（含 `operbox`）上限 |
| `429` | `AIC-RATE-6001` / `AIC-PLAN-3002` / `3006` | 触发单接口频控、并发上限、零余额免费体验上限或单 IP 兜底限流；按 `Retry-After` 等待后重试 |
| `500` / `502` / `504` | `AIC-SYS-5000` / `AIC-PLAN-3004` / `3003` | 执行异常、求解异常或超时（>180s）；**收费工具已自动全额退还积分**，可换新 `Idempotency-Key` 稍后重试 |

---

## 运维与大表性能优化建议

- 开放 API 防护环境变量（均内置合理默认值）：
  - `MCP_MAX_DB_CONCURRENT`：全站 `/api/v1/*` 同时允许占用数据库连接池的最大并发数（默认 `4`，范围 `1–8`），始终为主站业务与管理端紧急关停预留充足连接；
  - `MCP_MAX_DB_QUEUE` / `MCP_DB_QUEUE_TIMEOUT_MS`：开放 API 数据库预算闸门的排队容量（默认 `96`）与最长排队毫秒数（默认 `1500`），突发正常请求平滑排队消化，超量洪泛快速 `429` 拒单；
  - `MCP_TRUST_PROXY_HEADER`：开启 `BETA_TRUST_PROXY_HEADERS=1` 时信任的单一代理头，支持 `x-forwarded-for`（默认，从右侧按跳数取值）、`x-real-ip`、`cf-connecting-ip`，默认忽略客户端伪造的 `CF-Connecting-IP` / `X-Real-IP`；
  - `BETA_TRUST_PROXY_HOPS`：`x-forwarded-for` 模式下的受信任反代跳数（默认 `1`，从右侧取值防伪造）。
- **大表可选无锁索引**：用户端 `/api-keys/usage` 已走既有 `(user_id, created_at)` 索引。若未来 `app.agent_usage` 增长至数十万行以上且希望加速管理端 `/admin/api` 全站用量统计，可在生产低峰期手工执行以下无锁局部索引（仅索引开放 API / MCP 通道记录，不影响站内对话写入）：

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_usage_api_channel_created_idx
  ON app.agent_usage (created_at)
  WHERE (metadata->>'channel') IN ('api', 'mcp');
```
