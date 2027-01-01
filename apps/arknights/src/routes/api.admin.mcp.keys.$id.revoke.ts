import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import * as api from "@/app/api/admin/mcp/keys/[id]/revoke/route";
export const Route = createFileRoute("/api/admin/mcp/keys/$id/revoke")({ server: { handlers: {
    ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
    POST: ({ request, params }) => api.POST(request, { params: Promise.resolve(params) }),
} } });
