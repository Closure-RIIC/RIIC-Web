import { fallbackApiMethod } from "@/server/api-methods";
import { createFileRoute } from "@tanstack/react-router";
import * as api from "@/app/api/billing/webhooks/alipay/route";
export const Route = createFileRoute("/api/billing/webhooks/alipay")({ server: { handlers: {
  ANY: ({ request }) => fallbackApiMethod(request, ["POST"]),
  POST: ({ request }) => api.POST(request),
} } });
