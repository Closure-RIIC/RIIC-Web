import { createFileRoute } from "@tanstack/react-router";
import { ApiUsagePage } from "@/components/api-keys/ApiUsagePage";
import { withPageScrollbars } from "@/components/ui/page-scrollbar-boundary";
import { withMessages } from "@/i18n/features-client";
import { pageHead } from "@/i18n/metadata";

const TranslatedRouteComponent = withMessages(
  withPageScrollbars(ApiUsagePage),
  "apps/arknights/src/routes/_workbench.api-keys_.usage.tsx",
);

export const Route = createFileRoute("/_workbench/api-keys_/usage")({
  head: ({ matches }) => ({
    meta: [...(pageHead(matches, "apiUsage").meta ?? []), { name: "robots", content: "noindex, nofollow" }],
  }),
  component: TranslatedRouteComponent,
});
