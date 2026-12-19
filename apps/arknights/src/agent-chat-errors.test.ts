import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import "./i18n/test-setup.ts";
import { APP_LOCALES } from "@riic/contracts/locale";
import * as codes from "@riic/agent-core/safety/agent-chat-errors";
import { agentChatErrorMessage } from "./agent-chat-errors.ts";

const messages = {
  [codes.AGENT_TIMEOUT_ERROR]: "theModelResponseTimedOutYouCanRetry",
  [codes.AGENT_INTERRUPTED_ERROR]: "theReplyWasInterruptedTheReceivedTextIs",
  [codes.AGENT_UNAVAILABLE_ERROR]: "theAssistantIsTemporarilyUnavailablePleaseTryAgain",
  [codes.AGENT_INCOMPLETE_ANSWER]: "answerIncomplete",
  [codes.AGENT_INSUFFICIENT_POINTS]: "insufficientPointsForReply",
  [codes.AGENT_CONTINUATION_BUDGET]: "continuationBudget",
  [codes.AGENT_USAGE_OVERRUN]: "usageOverrun",
  [codes.AGENT_USAGE_PENDING]: "usagePending",
  [codes.AGENT_BUDGET_LIMIT]: "budgetLimit",
  [codes.AGENT_STEP_LIMIT]: "stepLimit",
} satisfies Record<(typeof codes)[keyof typeof codes], string>;

for (const locale of APP_LOCALES) {
  test(`assistant errors use the loaded ${locale} catalog`, () => {
    const url = new URL(`../messages/${locale}/AK_agent_chat_errors.json`, import.meta.url);
    const catalog = JSON.parse(readFileSync(url, "utf8"));
    for (const [code, key] of Object.entries(messages)) {
      assert.ok(catalog[key]?.trim(), key);
      assert.equal(agentChatErrorMessage(code, locale), catalog[key].replace("{tokens}", "512"), code);
    }
    assert.equal(agentChatErrorMessage("custom error", locale), "custom error");
  });
}
