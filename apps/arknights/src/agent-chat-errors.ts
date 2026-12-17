import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../messages/zh-CN/AK_agent_chat_errors.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_agent_chat_errors");
import type { AppLocale } from "@riic/contracts/locale";
export const AGENT_TIMEOUT_ERROR = "AGENT_RESPONSE_TIMEOUT";
export const AGENT_UNAVAILABLE_ERROR = "AGENT_SERVICE_UNAVAILABLE";
export const AGENT_INTERRUPTED_ERROR = "AGENT_RESPONSE_INTERRUPTED";
export const AGENT_INCOMPLETE_ANSWER = "AGENT_INCOMPLETE_ANSWER";
export const AGENT_INSUFFICIENT_POINTS = "AGENT_INSUFFICIENT_POINTS";
export const AGENT_CONTINUATION_BUDGET = "AGENT_CONTINUATION_BUDGET";
export const AGENT_USAGE_PENDING = "AGENT_USAGE_PENDING";
export const AGENT_BUDGET_LIMIT = "AGENT_BUDGET_LIMIT";
export const AGENT_STEP_LIMIT = "AGENT_STEP_LIMIT";

export function agentChatErrorMessage(message: string, en: AppLocale): string {
  if (message === AGENT_TIMEOUT_ERROR) {
    return uiText.text(en, "theModelResponseTimedOutYouCanRetry");
  }
  if (message === AGENT_INTERRUPTED_ERROR) {
    return uiText.text(en, "theReplyWasInterruptedTheReceivedTextIs");
  }
  if (message === AGENT_UNAVAILABLE_ERROR) {
    return uiText.text(en, "theAssistantIsTemporarilyUnavailablePleaseTryAgain");
  }
  if (message === AGENT_INCOMPLETE_ANSWER) {
    return uiText.text(en, "answerIncomplete");
  }
  if (message === AGENT_INSUFFICIENT_POINTS) {
    return uiText.text(en, "insufficientPointsForReply");
  }
  if (message === AGENT_CONTINUATION_BUDGET) {
    return uiText.text(en, "continuationBudget");
  }
  if (message === AGENT_USAGE_PENDING) {
    return uiText.text(en, "usagePending");
  }
  if (message === AGENT_BUDGET_LIMIT) {
    return uiText.text(en, "budgetLimit");
  }
  if (message === AGENT_STEP_LIMIT) {
    return uiText.text(en, "stepLimit");
  }
  return message;
}
