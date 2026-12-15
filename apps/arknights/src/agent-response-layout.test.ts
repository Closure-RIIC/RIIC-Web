import assert from "node:assert/strict";
import test from "node:test";
import type { UIMessage } from "ai";
import { AGENT_TASK_SUSPENDED_PART } from "@riic/contracts/agent";
import {
  buildAgentDisplayTurns,
  hasIncompleteAgentAnswer,
  hasVisibleAgentPart,
  isTaskSuspendedPart,
  readAgentReplyModel,
} from "./agent-response-layout.ts";

test("readAgentReplyModel extracts valid verified replyModel metadata", () => {
  assert.deepEqual(readAgentReplyModel({ replyModel: { id: "glm", label: "GLM-5.3 Flash" } }), { id: "glm", label: "GLM-5.3 Flash" });
  assert.equal(readAgentReplyModel({ replyModel: { id: "", label: "GLM" } }), undefined);
  assert.equal(readAgentReplyModel(null), undefined);
});

test("suspended data part keeps response turn visible while hiding internal activate_toolsets chip", () => {
  const suspendedPart = {
    type: AGENT_TASK_SUSPENDED_PART,
    id: "call-1",
    data: {
      taskRunId: "run-123",
      workflowKind: "schedule_confirm",
      reason: "confirm_solve_defaults",
      toolName: "solve_schedule",
      toolCallId: "call-1",
      summary: "请确认 243 默认配置",
      proposedConfig: { layout: "243", rotation: "abc_12_12_12", boxSource: "sample", recipe: "balanced", fiammettaEnable: false },
      editableFields: ["layout", "rotation", "boxSource", "recipe"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  assert.equal(isTaskSuspendedPart(suspendedPart), true);
  assert.equal(hasVisibleAgentPart(suspendedPart as never, false), true);
  assert.equal(hasVisibleAgentPart({ type: "tool-activate_toolsets" } as never, false), false);

  const messages: UIMessage[] = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "帮我排个班" }] },
    { id: "a1", role: "assistant", metadata: { answerStatus: "suspended", taskRunId: "run-123" }, parts: [suspendedPart as never] },
  ];
  const turns = buildAgentDisplayTurns(messages, false);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].kind, "response");
  assert.equal(hasIncompleteAgentAnswer(messages[1]), false);
});

test("hasIncompleteAgentAnswer keeps incomplete response turns visible", () => {
  const messages: UIMessage[] = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "写个长表" }] },
    { id: "a1", role: "assistant", metadata: { answerStatus: "incomplete" }, parts: [] },
  ];
  assert.equal(hasIncompleteAgentAnswer(messages[1]), true);
  const turns = buildAgentDisplayTurns(messages, false);
  assert.equal(turns.length, 2);
});
