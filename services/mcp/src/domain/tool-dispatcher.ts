import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { RiicWebClient } from "../adapters/riic-web-client.ts";
import { RiicUpstreamError } from "../adapters/riic-web-types.ts";
import { GovernanceAuthError } from "../governance/auth.ts";
import { CircuitOpenError } from "../governance/circuit-breaker.ts";
import type { GovernanceExecutionContext, GovernanceOutcomeMeta } from "../governance/pipeline.ts";
import { ACCOUNT_TOOL_NAME } from "./tool-catalog.ts";

export interface ToolDispatchOutcome {
  value: CallToolResult;
  meta?: GovernanceOutcomeMeta;
}

function asPlainObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  throw new RiicUpstreamError({
    status: 400,
    code: "RIIC_MCP_INVALID_ARGUMENTS",
    message: "工具参数必须是一个 JSON 对象。",
    retryable: false,
  });
}

/** Execute either the built-in account lookup or a dynamic RIIC-Web tool. */
export async function dispatchToolCall(
  client: Pick<RiicWebClient, "getAccount" | "invokeTool">,
  ctx: GovernanceExecutionContext,
  toolName: string,
  rawArgs: unknown,
): Promise<ToolDispatchOutcome> {
  if (toolName === ACCOUNT_TOOL_NAME) {
    const account = await client.getAccount(ctx);
    const payload = {
      tool: ACCOUNT_TOOL_NAME,
      account,
    };
    return {
      value: {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      },
      meta: { chargedPoints: 0, usageId: null },
    };
  }

  const args = asPlainObject(rawArgs);
  const response = await client.invokeTool(ctx, toolName, args, ctx.idempotencyKey);
  const payload = {
    tool: response.tool,
    billing: response.billing,
    result: response.result,
  };
  return {
    value: {
      content: [
        {
          type: "text",
          text: JSON.stringify(payload, null, 2),
        },
      ],
      structuredContent: payload as unknown as Record<string, unknown>,
    },
    meta: {
      chargedPoints: response.billing.chargedPoints,
      usageId: response.billing.usageId,
    },
  };
}

/** Translate domain, governance, and upstream HTTP errors into clear, actionable MCP tool error responses. */
export function formatToolErrorResult(error: unknown, toolName: string): CallToolResult {
  if (error instanceof GovernanceAuthError) {
    return {
      isError: true,
      content: [{
        type: "text",
        text: `[鉴权错误 ${error.code}] ${error.message}\n建议：请在 RIIC-Web 的 /api-keys 页面生成有效的 riic_api_... 密钥，并检查本地环境变量 RIIC_API_KEY 或远程 Authorization: Bearer 请求头。`,
      }],
    };
  }

  if (error instanceof CircuitOpenError) {
    return {
      isError: true,
      content: [{
        type: "text",
        text: `[服务保护熔断 ${error.code}] ${error.message}\n建议：请等待 ${error.retryAfterSeconds} 秒后再试，无需连续重试。`,
      }],
    };
  }

  if (error instanceof RiicUpstreamError) {
    const lines: string[] = [`[调用失败 HTTP ${error.status} / ${error.code}] ${error.message}`];

    if (error.fieldErrors && error.fieldErrors.length > 0) {
      const formattedFields = error.fieldErrors
        .map((field) => `  - ${field.path}: ${field.message} (${field.code})`)
        .join("\n");
      lines.push(`参数校验明细：\n${formattedFields}`);
    }

    if (error.status === 401) {
      lines.push("建议：API Key 无效、已吊销或已过期，请前往网站 /api-keys 重新生成密钥。");
    } else if (error.status === 402) {
      lines.push("建议：当前站内积分余额不足，请先调用 get_account_info 查看余额，或前往网站 /billing 补充积分后再调用付费工具。");
    } else if (error.status === 403) {
      lines.push("建议：请确认账号已完成邮箱验证且未被封禁，以及站点当前已开放 API 服务。");
    } else if (error.status === 404) {
      lines.push(`建议：工具 ${toolName} 不存在或已被管理员暂停，请刷新工具列表（tools/list）。`);
    } else if (error.status === 409) {
      lines.push("建议：当前账号已有同接口并发任务在执行（如排班求解），请等待上一次任务结束后再发起，切勿并行重放。");
    } else if (error.status === 429) {
      const waitHint = error.retryAfter ? `请等待至少 ${error.retryAfter} 秒后重试。` : "请稍后再试，降低调用频率。";
      lines.push(`建议：触发单接口频控或全站并发上限，${waitHint}`);
    } else if (error.status >= 500) {
      lines.push("说明：若本次调用为付费工具，服务端已触发自动全额退费，不会白扣积分；可稍后重试。");
    }

    if (error.requestId) {
      lines.push(`请求追踪号：${error.requestId}`);
    }

    return {
      isError: true,
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }

  return {
    isError: true,
    content: [{
      type: "text",
      text: `[内部错误] 调用 ${toolName} 失败：${error instanceof Error ? error.message : String(error)}`,
    }],
  };
}
