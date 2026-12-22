import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import { POST } from "@/app/api/agent/runs/[runId]/resume/route";

export const Route = createFileRoute("/api/agent/runs/$runId/resume")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
  POST: ({ request, params }) => POST(request, params.runId),
} } });
