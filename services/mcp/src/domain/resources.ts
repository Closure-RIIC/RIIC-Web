import type { ReadResourceResult, Resource } from "@modelcontextprotocol/sdk/types.js";
import type { RiicWebClient } from "../adapters/riic-web-client.ts";
import { RiicUpstreamError } from "../adapters/riic-web-types.ts";
import type { GovernanceExecutionContext } from "../governance/pipeline.ts";

export const RIIC_ACCOUNT_RESOURCE_URI = "riic://account";
export const RIIC_TOOLS_RESOURCE_URI = "riic://tools";

export function listRiicResources(): Resource[] {
  return [
    {
      uri: RIIC_ACCOUNT_RESOURCE_URI,
      name: "RIIC 账号余额与配额",
      description: "查看当前 API Key 对应的站内积分余额（月卡/永久）、云端 MAA 干员池状态及逐接口并发与限流配额。",
      mimeType: "application/json",
    },
    {
      uri: RIIC_TOOLS_RESOURCE_URI,
      name: "RIIC 开放工具与定价目录",
      description: "查看当前已启用的全部 RIIC-Web 开放工具清单、固定积分定价、JSON Schema 与限流规则。",
      mimeType: "application/json",
    },
  ];
}

export async function readRiicResource(
  client: Pick<RiicWebClient, "getAccount" | "listTools">,
  ctx: GovernanceExecutionContext,
  uri: string,
): Promise<ReadResourceResult> {
  if (uri === RIIC_ACCOUNT_RESOURCE_URI) {
    const account = await client.getAccount(ctx);
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(account, null, 2),
        },
      ],
    };
  }
  if (uri === RIIC_TOOLS_RESOURCE_URI) {
    const catalog = await client.listTools(ctx);
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(catalog, null, 2),
        },
      ],
    };
  }
  throw new RiicUpstreamError({
    status: 404,
    code: "RIIC_MCP_RESOURCE_NOT_FOUND",
    message: `未知资源 URI：${uri}。可用资源：${RIIC_ACCOUNT_RESOURCE_URI}、${RIIC_TOOLS_RESOURCE_URI}。`,
    retryable: false,
  });
}
