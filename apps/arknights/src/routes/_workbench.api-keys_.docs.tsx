import { createFileRoute } from "@tanstack/react-router";
import { ApiDocsPage } from "@/components/api-keys/ApiDocsPage";
import { withPageScrollbars } from "@/components/ui/page-scrollbar-boundary";
import { withMessages } from "@/i18n/features-client";
import { pageHead } from "@/i18n/metadata";

const TranslatedRouteComponent = withMessages(
  withPageScrollbars(ApiDocsPage),
  "apps/arknights/src/routes/_workbench.api-keys_.docs.tsx",
);

export const Route = createFileRoute("/_workbench/api-keys_/docs")({
  head: ({ matches }) => ({
    meta: [...(pageHead(matches, "apiDocs").meta ?? []), { name: "robots", content: "noindex, nofollow" }],
  }),
  component: TranslatedRouteComponent,
});
