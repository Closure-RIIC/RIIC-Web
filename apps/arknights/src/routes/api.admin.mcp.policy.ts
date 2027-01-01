import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import * as api from "@/app/api/admin/mcp/policy/route";
export const Route = createFileRoute("/api/admin/mcp/policy")({ server: { handlers: {
    ANY: ({ request }) => fallbackApiMethod(request, ["PUT"]),
    PUT: ({ request }) => api.PUT(request),
} } });
