import { createFileRoute } from "@tanstack/react-router";
import { POST } from "@/app/api/agent/threads/import-local/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/agent/threads/import-local")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
  POST: ({ request }) => POST(request),
} } });
