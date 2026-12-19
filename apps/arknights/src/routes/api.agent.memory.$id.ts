import { createFileRoute } from "@tanstack/react-router";
import { DELETE, PATCH } from "@/app/api/agent/memory/[id]/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/agent/memory/$id")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["PATCH", "DELETE"]),
  PATCH: ({ request, params }) => PATCH(request, params.id),
  DELETE: ({ request, params }) => DELETE(request, params.id),
} } });
