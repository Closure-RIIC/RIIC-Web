import { createLocalizer as createUiLocalizer } from "@riic/arknights-domain/i18n/localize";
import type UiMessages from "../messages/zh-CN/AK_agent_chat_errors.json";
const uiText = createUiLocalizer<typeof UiMessages>("AK_agent_chat_errors");
import type { AppLocale } from "@riic/contracts/locale";
import { AGENT_MIN_OUTPUT_TOKENS } from "@riic/agent-core/gateway/execution-limits";
import { AGENT_TIMEOUT_ERROR, AGENT_UNAVAILABLE_ERROR, AGENT_INTERRUPTED_ERROR, AGENT_INCOMPLETE_ANSWER, AGENT_INSUFFICIENT_POINTS, AGENT_CONTINUATION_BUDGET, AGENT_USAGE_OVERRUN, AGENT_USAGE_PENDING, AGENT_BUDGET_LIMIT, AGENT_STEP_LIMIT } from "@riic/agent-core/safety/agent-chat-errors";
export { AGENT_TIMEOUT_ERROR, AGENT_UNAVAILABLE_ERROR, AGENT_INTERRUPTED_ERROR, AGENT_INCOMPLETE_ANSWER, AGENT_INSUFFICIENT_POINTS, AGENT_CONTINUATION_BUDGET, AGENT_USAGE_OVERRUN, AGENT_USAGE_PENDING, AGENT_BUDGET_LIMIT, AGENT_STEP_LIMIT };

export function agentChatErrorMessage(message: string, en: AppLocale): string {
  if (message === AGENT_INCOMPLETE_ANSWER) return uiText.text(en, "answerIncomplete");
  if (message === AGENT_INSUFFICIENT_POINTS) return uiText.text(en, "insufficientPointsForReply", { tokens: AGENT_MIN_OUTPUT_TOKENS });
  if (message === AGENT_CONTINUATION_BUDGET) return uiText.text(en, "continuationBudget");
  if (message === AGENT_USAGE_OVERRUN) return uiText.text(en, "usageOverrun");
  if (message === AGENT_USAGE_PENDING) return uiText.text(en, "usagePending");
  if (message === AGENT_BUDGET_LIMIT) return uiText.text(en, "budgetLimit");
  if (message === AGENT_STEP_LIMIT) return uiText.text(en, "stepLimit");
  if (message === AGENT_TIMEOUT_ERROR) {
    return uiText.text(en, "theModelResponseTimedOutYouCanRetry");
  }
  if (message === AGENT_INTERRUPTED_ERROR) {
    return uiText.text(en, "theReplyWasInterruptedTheReceivedTextIs");
  }
  if (message === AGENT_UNAVAILABLE_ERROR) {
    return uiText.text(en, "theAssistantIsTemporarilyUnavailablePleaseTryAgain");
  }
  return message;
}
