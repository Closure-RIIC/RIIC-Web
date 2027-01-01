import { createFileRoute } from "@tanstack/react-router";
import { GET } from "@/app/api/admin/mcp/metrics/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/admin/mcp/metrics")({
  server: {
    handlers: {
      ANY: ({ request }) => fallbackApiMethod(request, ["GET"]),
      GET: ({ request }) => GET(request),
    },
  },
});
