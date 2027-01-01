import { createFileRoute } from "@tanstack/react-router";
import { POST } from "@/app/api/v1/tools/[name]/invoke/route";
import { fallbackApiMethod } from "@/server/api-methods";

export const Route = createFileRoute("/api/v1/tools/$name/invoke")({
  server: {
    handlers: {
      ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
      POST: ({ request, params }) => POST(request, { params: Promise.resolve({ name: params.name }) }),
    },
  },
});
