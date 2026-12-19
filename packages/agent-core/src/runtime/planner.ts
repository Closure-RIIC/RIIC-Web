import { Annotation, Command, END, interrupt, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { stepCountIs, streamText, type ModelMessage, type ToolSet } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { finalPlanSystem, planningMessages } from "./steps.ts";
import { approvalForStep, approvalPolicy, type ApprovalHandlers } from "./approval.ts";

export type Evidence = { toolName: string; toolCallId: string; input: unknown; output: unknown };
export type PlanOutcome = "ready" | "waiting" | "errors" | "limit";
export type PlanStep = { responses: ModelMessage[]; evidence: Evidence[]; failed: boolean };
export type PlanCursor = { sessionId: string; checkpointId: string; remainingMs: number; groups?: string[] };
export type PlanningSession = {
  id: string;
  saver: BaseCheckpointSaver;
  goal?: string;
  activeGroups?: () => string[];
  resume?: { checkpointId: string; option: number; remainingMs: number };
  checkContext: (text: string) => Promise<void>;
};
export type Planner = {
  activeTools: () => string[];
  publish: (item: Evidence, completed: string[], cursor?: PlanCursor) => Promise<unknown>;
  visible: (name: string) => boolean;
  session?: PlanningSession;
  remainingMs?: number;
};

function pending(value: unknown): boolean {
  return !!value && typeof value === "object" && "confirmationRequired" in value && value.confirmationRequired === true;
}

// A checkpoint contains only bounded findings and decision data. The mutable
// SDK history, attachments, raw account snapshots and credentials stay local.
const Progress = Annotation.Root({
  steps: Annotation<number>(),
  failures: Annotation<number>(),
  remainingMs: Annotation<number>(),
  goal: Annotation<string>(),
  completed: Annotation<string[]>(),
  findings: Annotation<string[]>(),
  decision: Annotation<Evidence | null>(),
  status: Annotation<PlanOutcome | "continue" | "choose">(),
});
type ProgressState = typeof Progress.State;

function chosenContext(state: ProgressState, option: number) {
  if (!state.decision) throw new Error("Missing planning decision");
  const { question, options, basis } = state.decision.input as { question: string; options: string[]; basis?: string };
  if (!Number.isInteger(option) || !options[option]) throw new Error("Invalid planning decision");
  const findings = [...state.findings, JSON.stringify({ question, selected: options[option], basis })];
  const text = "已完成的规划阶段和用户取舍（仅作参考，当前账号数据须重新核实）\n" +
    JSON.stringify({ goal: state.goal, findings, completed: state.completed, steps: state.steps });
  return { findings, text };
}

export async function planLoop(input: {
  initial: ModelMessage[];
  signal: AbortSignal;
  deadline: number;
  maxRounds: number;
  next: (messages: ModelMessage[], remaining: number, round: number) => Promise<PlanStep>;
  publish: Planner["publish"];
  session?: PlanningSession;
}) {
  const { session } = input;
  let messages = [...input.initial];
  let deadline = session?.resume
    ? Math.min(input.deadline, performance.now() + session.resume.remainingMs)
    : input.deadline;
  const remaining = () => {
    input.signal.throwIfAborted();
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new DOMException("Planning timed out", "TimeoutError");
    return ms;
  };
  async function investigate(state: ProgressState): Promise<Partial<ProgressState>> {
    if (state.steps >= input.maxRounds) return { status: "limit" };
    const steps = state.steps + 1;
    const step = await input.next(messages, remaining(), steps);
    remaining();
    messages = planningMessages(messages, step.responses.filter(m => m.role === "assistant" || m.role === "tool"));
    const completed = [...state.completed];
    let decision: Evidence | null = null;
    for (const item of step.evidence) {
      if (session && item.toolName === "request_plan_choice" && item.output && typeof item.output === "object"
        && "choose" in item.output && item.output.choose === true) {
        decision = item;
        continue;
      }
      const result = await input.publish(item, [...completed]);
      if (pending(result)) return { status: "waiting", steps, completed, remainingMs: remaining() };
      if (item.output && typeof item.output === "object" && !("error" in item.output)) completed.push(item.toolName);
    }
    const failures = step.failed ? state.failures + 1 : 0;
    const status = failures >= 2 ? "errors" : decision ? "choose" :
      !step.failed && !step.evidence.length ? "ready" : steps >= input.maxRounds ? "limit" : "continue";
    return { status, steps, completed: [...new Set(completed)], failures, decision, remainingMs: remaining() };
  }
  async function choose(state: ProgressState): Promise<Partial<ProgressState>> {
    if (!state.decision || !session) throw new Error("Missing planning decision");
    // No model call or database effect precedes interrupt in this replayable node.
    const option = interrupt<{ call: string }, number>({ call: state.decision.toolCallId });
    const { findings, text } = chosenContext(state, option);
    deadline = Math.min(deadline, performance.now() + state.remainingMs);
    await session.checkContext(text);
    messages.push({ role: "user", content: text });
    return { findings, decision: null, status: "continue", remainingMs: remaining() };
  }
  const graph = new StateGraph(Progress)
    .addNode("investigate", investigate).addNode("choose", choose)
    .addEdge(START, "investigate")
    .addConditionalEdges("investigate", state => state.status === "choose" ? "choose" :
      state.status === "continue" ? "investigate" : END, ["choose", "investigate", END])
    .addEdge("choose", "investigate")
    .compile({ checkpointer: session?.saver });
  const config = { signal: input.signal, durability: "sync" as const,
    configurable: session ? { thread_id: session.id } : {} };
  const seed: ProgressState = { steps: 0, failures: 0, completed: [], findings: [], decision: null, goal: session?.goal ?? "",
    remainingMs: remaining(), status: "continue" };
  const resume = session?.resume;
  const result = await graph.invoke(resume ? new Command({ resume: resume.option }) : seed, resume
    ? { ...config, configurable: { thread_id: session.id, checkpoint_id: resume.checkpointId } } : config);
  if (session && "__interrupt__" in result && Array.isArray(result.__interrupt__) && result.__interrupt__.length) {
    const saved = await graph.getState(config);
    const state = saved.values as ProgressState;
    const checkpointId = saved.config.configurable?.checkpoint_id;
    if (!state.decision || !checkpointId || !saved.next.includes("choose")) throw new Error("Missing planning checkpoint");
    const published = await input.publish(state.decision, state.completed,
      { sessionId: session.id, checkpointId, remainingMs: remaining(), groups: session.activeGroups?.() });
    if (!pending(published)) throw new Error("Missing planning approval");
    return { status: "waiting" as const, steps: state.steps, messages, completed: state.completed };
  }
  if (!("status" in result) || result.status === "choose" || result.status === "continue") throw new Error("Incomplete planning graph");
  return { status: result.status, steps: result.steps, messages, completed: result.completed };
}

const instructions = [
  "本轮在独立规划流程中收集依据。按需并行调用只读工具，不输出给用户的草稿。",
  "需要用户选择方案时仅调用 request_plan_choice，basis 简述已核实的阶段判断和下一步，排除账号数值和推理草稿。排班遵循本轮工具的预览与确认流程。",
  "已有足够依据时结束工具调用，最终答复由下一步根据工具返回生成。",
].join("\n");

const maxRounds = 6;
const planningSystem = (system: string) => system + "\n" + instructions;

// Reading a saved choice must not consume it. The same text is appended by
// the graph only after the wallet and thread have accepted the turn.
export async function initialPlanningPrompt(system: string, messages: ModelMessage[], planner: Planner) {
  const { session } = planner;
  if (session?.resume) {
    const { checkpointId, option } = session.resume;
    const saved = await session.saver.get({ configurable: { thread_id: session.id, checkpoint_id: checkpointId } });
    if (!saved) throw new Error("Missing planning checkpoint");
    const state = saved.channel_values as ProgressState;
    const { text } = chosenContext(state, option);
    messages = [...messages, { role: "user", content: text }];
    if (state.steps >= maxRounds) return { messages, system: finalPlanSystem(system, true), activeTools: [] };
  }
  return { messages, system: planningSystem(system), activeTools: planner.activeTools() };
}

export async function runIsolatedPlan(input: {
  model: LanguageModelV4; system: string; messages: ModelMessage[]; tools: ToolSet;
  approvals?: ApprovalHandlers;
  signal: AbortSignal; deadline: number; planner: Planner;
  emit: (evidence: Evidence) => Promise<void>;
}) {
  const { model, tools, signal, planner } = input;
  const seen = new Set<string>();
  return planLoop({
    initial: input.messages, signal, deadline: input.deadline, maxRounds, session: planner.session,
    async next(messages, remaining) {
      const result = streamText({
        model, messages, tools, activeTools: planner.activeTools(), toolApproval: approvalPolicy(input.approvals),
        system: planningSystem(input.system),
        maxOutputTokens: 2048, abortSignal: signal, maxRetries: 0, timeout: { totalMs: remaining },
        stopWhen: stepCountIs(1), onError: () => {},
      });
      for await (const part of result.fullStream) {
        if (part.type === "error") throw part.error;
        if (part.type === "abort") throw signal.reason ?? new DOMException("Planning timed out", "TimeoutError");
      }
      const [step] = await result.steps;
      if (!step) throw new Error("Missing planning step");
      const evidence: Evidence[] = step.toolResults.map(({ toolName, toolCallId, input, output }) =>
        ({ toolName, toolCallId, input, output }));
      const { action, responses } = await approvalForStep(step, input.approvals, messages, signal);
      if (action) evidence.push(action);
      const failed = step.content.some(p => p.type === "tool-error") ||
        evidence.some(({ output }) => !!output && typeof output === "object" && "error" in output);
      return { responses, evidence, failed };
    },
    async publish(item, completed, cursor) {
      const output = await planner.publish(item, completed, cursor);
      if (planner.visible(item.toolName) && !seen.has(item.toolCallId)) {
        seen.add(item.toolCallId);
        await input.emit({ ...item, output });
      }
      return output;
    },
  });
}
