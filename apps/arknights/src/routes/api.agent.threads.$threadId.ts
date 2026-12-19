import { createFileRoute } from "@tanstack/react-router";
import { GET } from "@/app/api/agent/threads/[threadId]/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/agent/threads/$threadId")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["GET"]),
  GET: ({ request, params }) => GET(request, params.threadId),
} } });
