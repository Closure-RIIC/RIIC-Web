import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import { POST } from "@/app/api/agent/confirm/route";
export const Route = createFileRoute("/api/agent/confirm")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
  POST: ({ request }) => POST(request),
} } });
