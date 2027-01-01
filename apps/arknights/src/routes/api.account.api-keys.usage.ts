import { createFileRoute } from "@tanstack/react-router";
import { GET } from "@/app/api/account/api-keys/usage/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/account/api-keys/usage")({
  server: {
    handlers: {
      ANY: ({ request }) => fallbackApiMethod(request, ["GET"]),
      GET: ({ request }) => GET(request),
    },
  },
});
