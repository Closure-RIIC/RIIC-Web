import { createFileRoute } from "@tanstack/react-router";
import { GET, POST } from "@/app/api/agent/memory/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/agent/memory")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["GET", "POST"]),
  GET: ({ request }) => GET(request),
  POST: ({ request }) => POST(request),
} } });
