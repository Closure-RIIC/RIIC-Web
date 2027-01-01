import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import * as api from "@/app/api/account/api-keys/[id]/route";
export const Route = createFileRoute("/api/account/api-keys/$id")({ server: { handlers: {
    ANY: ({ request }) => fallbackApiMethod(request, ["DELETE"]),
    DELETE: ({ request, params }) => api.DELETE(request, { params: Promise.resolve(params) }),
} } });
