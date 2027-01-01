# @riic/mcp (RIIC-MCP)

**可露希尔基建终端（RIIC-Web）** 官方 MCP（Model Context Protocol）协议适配器（位于 `RIIC-Web` 仓库的 `services/mcp` 工作区，发布 npm 包名为 **`@riic/mcp`**）。

`@riic/mcp` 定位为**纯薄协议与消息转发通道**——不连数据库、不跑求解器、不自行扣费；所有账号鉴权、固定积分扣费、失败自动退费、单接口并发与频控均由 `RIIC-Web` 开放 API（`/api/v1/*`）权威执行。

## 特性

- **五层清晰架构**：配置与部署层、通信与协议层（`@modelcontextprotocol/sdk`）、服务治理层（预鉴权、熔断、脱敏日志、运行指标）、业务逻辑层（动态工具目录、错误翻译、MCP Resources & Prompts）、集成适配层（`RiicWebClient`）。
- **双独立传输模块与入口**：
  - **本地 stdio 模式**（`npx -y @riic/mcp` / `dist/entries/stdio.js`）：面向 Claude Desktop / Cursor / Windsurf / Claude Code 等本地客户端，不启动 HTTP 服务，日志只写 `stderr`。
  - **远程 Streamable HTTP 模式**（`dist/entries/http.js`）：面向服务端托管，无状态 per-request，原样透传调用方 `Authorization: Bearer riic_api_...`，支持可信网关真实客户端 IP 透传与 `/healthz` 监控。
- **动态工具同步**：启动后自动从 `GET /api/v1/tools` 拉取已启用工具、JSON Schema、实时积分定价与限流规则（按 Key 哈希隔离缓存 30 秒），后台改价或启停工具无需升级 MCP。
- **内置 Agent 引导**：提供 MCP `instructions`、3 个工作流 `Prompts`（排班求解 / 基建问答 / 公招专精日产出计算）以及标准 Agent Skill 文件 `skills/riic-mcp/SKILL.md`。

---

## 快速开始

### 前置条件
1. 在 `RIIC-Web` 网站登录并完成**邮箱验证**；
2. 进入 `/api-keys` 页面创建个人开放 API Key（格式：`riic_api_...`）。

---

### 方式 A：本地 `stdio` 模式（Claude Desktop / Cursor / Claude Code）

#### 通过已发布的 npm 包接入（推荐终端用户使用）

```json
{
  "mcpServers": {
    "riic": {
      "command": "npx",
      "args": ["-y", "@riic/mcp"],
      "env": {
        "RIIC_API_BASE_URL": "https://your-riic-web-domain.com",
        "RIIC_API_KEY": "riic_api_你的64位十六进制密钥"
      }
    }
  }
}
```

#### 本地源码调试（在 `RIIC-Web` 仓库根目录先执行 `npm run build:mcp`）

将 `command` 设为 `"node"`，`args` 设为 `["<repo>/services/mcp/dist/entries/stdio.js"]`，并将 `RIIC_API_BASE_URL` 指向 `http://127.0.0.1:5175`。

---

### 方式 B：远程 `Streamable HTTP` 部署（服务器 / Docker）

在 `RIIC-Web` 仓库根目录构建并启动：

```bash
npm run build:mcp
RIIC_API_BASE_URL=http://127.0.0.1:5175 \
RIIC_MCP_HOST=0.0.0.0 \
RIIC_MCP_PORT=3100 \
RIIC_GATEWAY_SHARED_SECRET="your-at-least-16-char-shared-secret" \
RIIC_TRUST_PROXY=1 \
npm run start:mcp:http
```

> **重要**：若在服务端集中托管远程 MCP，建议同时在 `RIIC-Web` 设置相同的 `API_GATEWAY_SHARED_SECRET` 环境变量，并在 MCP 服务设置 `RIIC_GATEWAY_SHARED_SECRET`（与 `RIIC_TRUST_PROXY=1`），以便把终端用户的真实 IP 通过 `X-RIIC-Client-IP` 透传给 Web 端，避免全站用户共用 MCP 节点 IP 触发单 IP 限流。

#### 远程客户端接入示例

- MCP 端点：`POST https://mcp.your-domain.com/mcp`
- 鉴权请求头：`Authorization: Bearer riic_api_你的个人密钥`
- 健康检查：`GET https://mcp.your-domain.com/healthz`

#### Docker 构建与运行（在 `RIIC-Web` 根目录执行）

```bash
docker build -t riic-mcp-http services/mcp
docker run -d --name riic-mcp-http -p 3100:3100 \
  -e RIIC_API_BASE_URL=https://your-riic-web-domain.com \
  -e RIIC_GATEWAY_SHARED_SECRET=your-shared-secret-at-least-16-chars \
  -e RIIC_TRUST_PROXY=1 \
  riic-mcp-http
```

---

## 配套 Agent Skill

本包内置 `skills/riic-mcp/SKILL.md`，支持 Claude Code、Cursor、Codex、Antigravity 等 Agent Skills 客户端直接安装，帮助 Agent 按「免费只读优先 → 确认参数与费用 → 调用计算/排班」的最佳实践工作，减少误扣费和并发冲突。

## 开发、测试与发包（在 `RIIC-Web` 仓库根目录）

```bash
npm run check:mcp          # TypeScript 全量类型检查（src + test）
npm run build:mcp          # 输出 services/mcp/dist 生产构建
npm run test:mcp           # 运行五层单元测试与协议/HTTP 集成测试
npm pack --workspace @riic/mcp --dry-run   # 预检即将发布的 npm 包内容
npm publish --workspace @riic/mcp          # 发布 @riic/mcp 到 npm（已配置 publishConfig.access=public）
```

## 底层开放 API 文档

`@riic/mcp` 基于 `RIIC-Web` 的通用开放 HTTP API（`/api/v1/*`）构建。如需使用 `curl`、Python、Node.js 或第三方工作流直接调用，请参阅 `../../docs/OPEN_API_GUIDE.md`。
