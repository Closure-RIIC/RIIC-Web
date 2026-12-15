import { isAppLocale, type AppLocale } from "@riic/contracts/locale";
import { createTranslator } from "use-intl/core";
import simplified from "./without-skland/zh-CN.json" with { type: "json" };
import traditional from "./without-skland/zh-TW.json" with { type: "json" };
import english from "./without-skland/en.json" with { type: "json" };

// Select source messages before Vite compiles JSON, for both SSR and the browser.
// Only remove entries whose component/route is gated by the same feature flag.
const disabledPages = new Set([
  "AK_components_workbench_GachaHistoryRoute", "AK_Raw_components_pages_GachaHistoryPage",
  "AK_Raw_components_pages_InventoryPage", "AK_Raw_components_pages_SklandStatus",
  "AK_Raw_skland_components", "AK_Raw_skland_credential_panel", "AK_Raw_skland_policy_consent",
  "components_pages_DevelopmentSklandStatusCenter", "components_pages_SklandStatus",
]);

const hidden: Record<string, string[]> = {
  AK_components_referral_ReferralPage: ["authenticate"],
  AK_components_workbench_AccountHealthRoute: ["fillInViaSklandStatusBackpack"],
  AK_Raw_app_help_owned_operators_page_client: [
    "sklandSync", "selectGoToSklandSync", "scanTheQrCodeWithTheSklandAppThen",
    "sklandLastSyncedSklandData", "yourSklandCharacterDataIsInUse",
  ],
  app_admin_users_users_client: ["sklandActive", "noActiveSklandAuthorization"],
  components_help_ImportMethodChoice: ["chooseMaaOrSklandFirst"],
  components_layout_AppTopBar: ["openSklandStatus", "sklandStatus"],
  Docs: [
    "sklandSync", "readYourOperatorsAndBaseDataThroughSkland", "openSklandSyncAndChooseQrLoginOrCredential",
    "inBoxLayoutSetupChooseSklandAndApplyIts", "syncAgainAfterYourCharacterDataChangesIfAuthorization",
    "openSklandSync", "sklandSyncFails", "readTheMessageSignInToTheWebsiteIf",
  ],
  ImportGuide: Array.from({ length: 19 }, (_, i) => `detail${i + 17}`),
  Metadata: ["skland"],
  records: ["components_help_ImportMethodChoice_content"],
  setup_dialog: ["skland", "lastSyncedSklandData", "sklandSync", "useSklandData", "openSklandSync"],
};

const variants: Record<AppLocale, typeof simplified> = { "zh-CN": simplified, "zh-TW": traditional, en: english };

export function withoutSkland(locale: string, namespace: string, catalog: Record<string, unknown>, file: string) {
  if (!file.includes("/apps/arknights/messages/") || !isAppLocale(locale)) return catalog;
  if (disabledPages.has(namespace)) return {};
  const messages = variants[locale];
  const extra = messages[namespace as keyof typeof messages];
  if (!hidden[namespace] && !extra) return catalog;

  const output = { ...catalog };
  for (const key of hidden[namespace] ?? []) delete output[key];
  if (namespace === "records") {
    const records = structuredClone(output) as Record<string, { value: string[]; skland?: string }>;
    delete records.components_layout_AppSidebar_labels.skland;
    records.components_help_HelpFloatingNav_content2.value[1] = messages.records.importSteps;
    records.app_help_owned_operators_page_content4.value[1] = messages.records.importBox;
    return records;
  }
  if (namespace === "setup_dialog") {
    // Compile the existing confirmation's disabled branch, preserving its original wording.
    const t = createTranslator({ locale, messages: { additional1: String(catalog.additional1) } });
    output.additional1 = t("additional1", { choice2: "no" });
  }
  return { ...output, ...extra };
}
