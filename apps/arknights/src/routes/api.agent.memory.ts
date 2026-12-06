import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import * as api from "@/app/api/agent/memory/route";
export const Route = createFileRoute("/api/agent/memory")({ server: { handlers: {
    ANY: ({ request }) => fallbackApiMethod(request, ["GET", "DELETE"]),
    GET: ({ request }) => api.GET(request),
    DELETE: ({ request }) => api.DELETE(request),
} } });
