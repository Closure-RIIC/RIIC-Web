import { createFileRoute } from "@tanstack/react-router";
import { GET } from "@/app/api/v1/tools/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/v1/tools")({
  server: {
    handlers: {
      ANY: ({ request }) => fallbackApiMethod(request, ["GET"]),
      GET: ({ request }) => GET(request),
    },
  },
});
