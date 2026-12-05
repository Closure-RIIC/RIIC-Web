import type { AppLocale } from "@riic/contracts/locale";
import { localize as localize_components_training_advice_presentation } from "../../i18n/helpers/components_training_advice_presentation.ts";
import { messageRecord } from "../../i18n/translate.ts";
import type {
  AcquisitionKind,
  CombinationProgress,
  CombinationProgressState,
  KnowledgeRole,
  KnowledgeTarget,
  MemberProgress,
  PlayerConditionEvaluation,
  PlayerRecommendationPriority,
  PlayerRecommendationReason,
  ProductBucket,
} from "@riic/contracts/solver-http";
import type {
  TrainingAdviceState,
} from "@riic/arknights-domain/types";

export function trainingProductLabel(product?: ProductBucket | null, en: AppLocale = "zh-CN"): string {
  return product ? (messageRecord(en, "components_training_advice_presentation_labels"))[product] : (localize_components_training_advice_presentation.text(en, "general"));
}

export function trainingProductGroup(product?: ProductBucket | null): string {
  return product === "trade" ? "trading" : "manufacture";
}

export function trainingScaleLabel(scale?: CombinationProgress["scale"], en: AppLocale = "zh-CN"): string {
  if (scale === "system") return localize_components_training_advice_presentation.text(en, "systemCombination");
  if (scale === "small") return localize_components_training_advice_presentation.text(en, "smallCombination");
  return scale ?? "—";
}

export function trainingFacilityLabel(facility: string, en: AppLocale = "zh-CN"): string {
  return (messageRecord(en, "components_training_advice_presentation_labels2"))[facility] ?? facility;
}

export function trainingCombinationStateLabel(state?: CombinationProgressState, en: AppLocale = "zh-CN"): string {
  return state ? (messageRecord(en, "components_training_advice_presentation_labels3"))[state] : (localize_components_training_advice_presentation.text(en, "unknown"));
}

export function trainingLevelText(
  target?: KnowledgeTarget | TrainingAdviceState | { elite?: number | null; level?: number | null } | null,
  en: AppLocale = "zh-CN",
): string {
  if (!target) return "—";
  if ("kind" in target) {
    if (target.kind === "no_requirement") return localize_components_training_advice_presentation.text(en, "noAdditionalTraining");
    if (target.kind === "derive_from_skill_binding") return localize_components_training_advice_presentation.text(en, "useSkillUnlockRequirement");
    if (target.kind === "needs_review") return localize_components_training_advice_presentation.text(en, "targetNeedsReview");
  }
  if (typeof target.elite !== "number") return "—";
  return target.level ? `${localize_components_training_advice_presentation.text(en, "elite")}${target.elite} Lv${target.level}` : `${localize_components_training_advice_presentation.text(en, "elite")}${target.elite}`;
}

export function trainingMemberProgressLabel(progress?: MemberProgress, en: AppLocale = "zh-CN"): string {
  return progress ? (messageRecord(en, "components_training_advice_presentation_labels4"))[progress] : (localize_components_training_advice_presentation.text(en, "unknown"));
}

export function trainingMemberRoleLabel(role?: KnowledgeRole, en: AppLocale = "zh-CN"): string {
  return role ? (messageRecord(en, "components_training_advice_presentation_labels5"))[role] : "—";
}

export function trainingPriorityLabel(priority?: PlayerRecommendationPriority | null, en: AppLocale = "zh-CN"): string {
  return priority ? (messageRecord(en, "components_training_advice_presentation_labels6"))[priority] : (localize_components_training_advice_presentation.text(en, "basicGoal"));
}

export function trainingReasonLabel(reason?: PlayerRecommendationReason | null, en: AppLocale = "zh-CN"): string {
  return reason ? (messageRecord(en, "components_training_advice_presentation_labels7"))[reason] : (localize_components_training_advice_presentation.text(en, "basicGoal"));
}

export function trainingAcquisitionLabel(kind: AcquisitionKind, en: AppLocale = "zh-CN"): string {
  return (messageRecord(en, "components_training_advice_presentation_labels8"))[kind];
}

export function trainingConditionStatusLabel(status: PlayerConditionEvaluation["status"], en: AppLocale = "zh-CN"): string {
  return (messageRecord(en, "components_training_advice_presentation_labels9"))[status];
}
