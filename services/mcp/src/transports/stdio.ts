import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RiicWebClient } from "../adapters/riic-web-client.ts";
import type { GovernancePipeline } from "../governance/pipeline.ts";
import { createRiicMcpServer } from "../protocol/mcp-server.ts";

export interface StartStdioTransportOptions {
  apiKey: string;
  client: RiicWebClient;
  governance: GovernancePipeline;
}

export interface RunningStdioServer {
  close(): Promise<void>;
}

/**
 * Independent local stdio transport module.
 * Never imports or starts any HTTP server; logs exclusively to stderr via governance logger.
 */
export async function startStdioTransport(
  options: StartStdioTransportOptions,
): Promise<RunningStdioServer> {
  const server = createRiicMcpServer({
    client: options.client,
    governance: options.governance,
    caller: {
      transport: "stdio",
      apiKey: options.apiKey,
      clientIp: null,
    },
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  options.governance.logger.info("mcp_stdio_started", {
    transport: "stdio",
  });

  return {
    async close() {
      await server.close();
      await transport.close();
      options.governance.logger.info("mcp_stdio_stopped", {
        transport: "stdio",
      });
    },
  };
}
