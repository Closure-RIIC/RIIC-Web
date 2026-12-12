import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import * as api from "@/app/api/mood/simulate/route";

export const Route = createFileRoute("/api/mood/simulate")({
  server: {
    handlers: {
      ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
      POST: ({ request }) => api.POST(request),
    },
  },
});
