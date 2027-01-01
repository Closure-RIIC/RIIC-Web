import { createFileRoute } from "@tanstack/react-router";
import { ApiKeysPage } from "@/components/api-keys/ApiKeysPage";
import { withPageScrollbars } from "@/components/ui/page-scrollbar-boundary";
import { withMessages } from "@/i18n/features-client";
import { pageHead } from "@/i18n/metadata";

const TranslatedRouteComponent = withMessages(
  withPageScrollbars(ApiKeysPage),
  "apps/arknights/src/routes/_workbench.api-keys.tsx",
);

export const Route = createFileRoute("/_workbench/api-keys")({
  head: ({ matches }) => ({
    meta: [...(pageHead(matches, "apiKeys").meta ?? []), { name: "robots", content: "noindex, nofollow" }],
  }),
  component: TranslatedRouteComponent,
});
