import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { RiicToolDescriptor, RiicToolsResponse } from "../adapters/riic-web-types.ts";

export const ACCOUNT_TOOL_NAME = "get_account_info";

function formatPricingBadge(tool: RiicToolDescriptor): string {
  const { points } = tool.pricing;
  const { maxConcurrentPerUser, rateLimitCount, rateLimitWindowSeconds } = tool.limits;
  const limitText = `单账号并发 ${maxConcurrentPerUser}，频控 ${rateLimitCount} 次/${rateLimitWindowSeconds} 秒`;
  if (points <= 0) {
    return `【免费 · 0 积分；${limitText}】`;
  }
  return `【收费：${points} 积分/次，失败自动全额退费；${limitText}】`;
}

function normalizeInputSchema(schema: Record<string, unknown>): Tool["inputSchema"] {
  if (schema && schema.type === "object") {
    return schema as Tool["inputSchema"];
  }
  return {
    type: "object",
    properties: {},
    additionalProperties: false,
  };
}

export function buildAccountInfoTool(): Tool {
  return {
    name: ACCOUNT_TOOL_NAME,
    title: "账号余额与配额查询",
    description:
      "查询当前 API Key 所属账号的站内积分余额（月卡积分与永久积分）、云端 MAA 干员池可用状态以及各开放接口的收费、单账号并发与限流配额。【免费 · 0 积分】",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "Account balance & API limits",
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
  };
}

export function mapWebToolToMcpTool(descriptor: RiicToolDescriptor): Tool {
  const operboxHint = descriptor.annotations.supportsCustomOperbox
    ? " 支持通过 operbox 参数传入自定义干员池 JSON。"
    : "";
  return {
    name: descriptor.name,
    title: descriptor.title,
    description: `${descriptor.description}${operboxHint} ${formatPricingBadge(descriptor)}`,
    inputSchema: normalizeInputSchema(descriptor.inputSchema),
    annotations: {
      title: descriptor.titleEn,
      readOnlyHint: descriptor.annotations.readOnlyHint,
      idempotentHint: descriptor.annotations.idempotentHint,
      destructiveHint: false,
      openWorldHint: true,
    },
  };
}

/** Build the complete MCP tools list from live RIIC-Web descriptors plus built-in account lookup. */
export function buildMcpTools(webCatalog: RiicToolsResponse): Tool[] {
  return [
    buildAccountInfoTool(),
    ...webCatalog.tools.map(mapWebToolToMcpTool),
  ];
}
