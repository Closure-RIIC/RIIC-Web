import { createFileRoute } from "@tanstack/react-router";
import { GET } from "@/app/api/agent/threads/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/agent/threads")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["GET"]),
  GET: ({ request }) => GET(request),
} } });
