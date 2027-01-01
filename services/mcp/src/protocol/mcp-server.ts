import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { RiicWebClient } from "../adapters/riic-web-client.ts";
import { RiicUpstreamError } from "../adapters/riic-web-types.ts";
import { getRiicPrompt, listRiicPrompts, RIIC_MCP_SERVER_INSTRUCTIONS } from "../domain/prompts.ts";
import { listRiicResources, readRiicResource, RIIC_ACCOUNT_RESOURCE_URI, RIIC_TOOLS_RESOURCE_URI } from "../domain/resources.ts";
import { ACCOUNT_TOOL_NAME, buildMcpTools } from "../domain/tool-catalog.ts";
import { dispatchToolCall, formatToolErrorResult } from "../domain/tool-dispatcher.ts";
import { GovernanceAuthError } from "../governance/auth.ts";
import type { CallerIdentity, GovernancePipeline } from "../governance/pipeline.ts";

export const RIIC_MCP_SERVER_NAME = "riic-mcp";
export const RIIC_MCP_SERVER_VERSION = "0.1.0";

const KNOWN_RESOURCE_URIS = new Set<string>([
  RIIC_ACCOUNT_RESOURCE_URI,
  RIIC_TOOLS_RESOURCE_URI,
]);

/** Standard RIIC tool names pre-seeded for metric labeling so cold tools/call before tools/list isn't mislabeled. */
const BUILTIN_STANDARD_TOOL_NAMES = new Set<string>([
  ACCOUNT_TOOL_NAME,
  "resolve_operator",
  "query_skills",
  "kb_route",
  "kb_read",
  "load_agent_skill",
  "preview_solve_defaults",
  "diagnose_account",
  "calculate_recruitment",
  "calculate_mastery",
  "analyze_daily_production",
  "solve_schedule",
]);

export interface CreateRiicMcpServerOptions {
  client: Pick<RiicWebClient, "getAccount" | "listTools" | "invokeTool"> & {
    isKnownToolName?: (toolName: string) => boolean;
  };
  governance: GovernancePipeline;
  caller: CallerIdentity;
}

/**
 * Protocol & communication layer: binds @modelcontextprotocol/sdk Server handlers
 * to the governance pipeline and pure domain handlers.
 */
export function createRiicMcpServer(options: CreateRiicMcpServerOptions): Server {
  const { client, governance, caller } = options;

  const server = new Server(
    {
      name: RIIC_MCP_SERVER_NAME,
      version: RIIC_MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: RIIC_MCP_SERVER_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const tools = await governance.execute({
        caller,
        operation: "list_tools",
        target: "catalog",
        run: async (ctx) => {
          const catalog = await client.listTools(ctx);
          return { value: buildMcpTools(catalog) };
        },
      });
      return { tools };
    } catch (error) {
      if (error instanceof GovernanceAuthError) {
        throw new McpError(ErrorCode.InvalidRequest, error.message);
      }
      if (error instanceof RiicUpstreamError) {
        throw new McpError(ErrorCode.InternalError, `[HTTP ${error.status} / ${error.code}] ${error.message}`);
      }
      throw error;
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const metricTarget = BUILTIN_STANDARD_TOOL_NAMES.has(toolName)
      || (client.isKnownToolName ? client.isKnownToolName(toolName) : false)
      ? toolName
      : "unknown_tool";
    try {
      return await governance.execute({
        caller,
        operation: "call_tool",
        target: metricTarget,
        run: async (ctx) => dispatchToolCall(client, ctx, toolName, request.params.arguments),
      });
    } catch (error) {
      return formatToolErrorResult(error, toolName);
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: listRiicResources(),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const metricTarget = KNOWN_RESOURCE_URIS.has(uri) ? uri : "unknown_resource";
    try {
      return await governance.execute({
        caller,
        operation: "read_resource",
        target: metricTarget,
        run: async (ctx) => ({
          value: await readRiicResource(client, ctx, uri),
        }),
      });
    } catch (error) {
      if (error instanceof RiicUpstreamError && error.status === 404) {
        throw new McpError(ErrorCode.InvalidParams, error.message);
      }
      if (error instanceof GovernanceAuthError || error instanceof RiicUpstreamError) {
        throw new McpError(ErrorCode.InternalError, error.message);
      }
      throw error;
    }
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: listRiicPrompts(),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    try {
      return getRiicPrompt(request.params.name, request.params.arguments ?? {});
    } catch (error) {
      throw new McpError(
        ErrorCode.InvalidParams,
        error instanceof Error ? error.message : String(error),
      );
    }
  });

  return server;
}
