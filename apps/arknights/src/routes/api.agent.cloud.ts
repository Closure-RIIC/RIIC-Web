import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import { handleCloud } from "@/app/api/agent/cloud/route";
export const Route = createFileRoute("/api/agent/cloud")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["GET","POST"]),
  GET: ({ request }) => handleCloud(request),
  POST: ({ request }) => handleCloud(request),
} } });
