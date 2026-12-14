import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDefinition, CheckpointData, CheckpointStore, SerializedChatMessage, VerificationResult } from "@ar/contracts";
import { assertToolProtocol, buildCheckpoint, findSerializedWireIssues, newAgentId, newCheckpointId, newWorkingState } from "@ar/contracts";
import { OpenAICompatibleProvider } from "@ar/model";
import { AgentRuntime } from "./runtime.js";
import { RunBudgetTracker } from "./run-budget.js";
import { RecoveryPolicy } from "../recovery/recovery.js";
import { MemoryEventStore, MemorySessionStore, defaultTestToolCatalog } from "../test/fakes.js";
import { FakeOrchestrator } from "../test/fake-orchestrator.js";

// Real native provider and Runtime, with in-memory HTTP/storage/tool doubles.
// A dispatch count is evidence of routing, not a real filesystem mutation.
const sse = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const stop = sse({ choices: [{ delta: { content: "complete" }, finish_reason: "stop" }] });
const toolIntent = sse({ choices: [{ delta: {
  content: "partial answer",
  tool_calls: [
    { index: 0, id: "call_write", function: { name: "write_file", arguments: '{"path":"a.txt","content":"partial"}' } },
    { index: 1, id: "call_read", function: { name: "read_file", arguments: '{"path":"b.txt"}' } },
  ],
} }], usage: { prompt_tokens: 11, completion_tokens: 7 } });
const terminal = (reason: string): string => sse({ choices: [{ delta: {}, finish_reason: reason }] });

class MemoryCheckpointStore implements CheckpointStore {
  private checkpoints: CheckpointData[] = [];
  async save(checkpoint: CheckpointData): Promise<void> { this.checkpoints.push(checkpoint); }
  async loadLatest(): Promise<CheckpointData | undefined> { return this.checkpoints.at(-1); }
  async list(): Promise<CheckpointData[]> { return [...this.checkpoints].reverse(); }
}

function setup(firstResponse: string[] | null) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(firstResponse === null ? null : firstResponse.join(""), {
    status: 200, headers: { "content-type": "text/event-stream" },
  }));
  vi.stubGlobal("fetch", fetch);
  const store = new MemorySessionStore();
  const events = new MemoryEventStore();
  const orchestrator = new FakeOrchestrator();
  const checkpoints = new MemoryCheckpointStore();
  const agent: AgentDefinition = {
    id: newAgentId(), name: "termination-test", description: "offline", mode: "primary",
    model: { providerId: "openai", modelId: "offline" }, systemPrompt: "offline",
    tools: {}, permissions: { rules: [] }, skills: {}, limits: { maxToolCalls: 4 },
  };
  const verify = vi.fn(async (): Promise<VerificationResult> => ({
    level: 3, passed: true,
    checks: [{ id: "offline-check", kind: "requirement", description: "offline check", passed: true }],
    evidence: [], startedAt: 0, completedAt: 0,
  }));
  const runtime = new AgentRuntime({
    store, events, orchestrator, agents: [agent],
    modelProvider: new OpenAICompatibleProvider({ apiKey: "offline-test-key", baseUrl: "https://offline.invalid/v1", modelId: "offline" }),
    toolRegistry: defaultTestToolCatalog(), permissiveToolResolution: true,
    maxIterationsPerTurn: 3,
    recovery: new RecoveryPolicy({ maxAttempts: 3, retryDelayMs: 0 }),
    task: { id: "offline-task", goal: "offline task", completionPolicy: { requiresVerification: true } },
    verifier: { verify },
    checkpointStore: checkpoints,
  });
  return { runtime, store, events, orchestrator, checkpoints, agent, verify, fetch };
}

afterEach(() => vi.unstubAllGlobals());

it("recovers a connection reset before any model output within the existing retry budget", async () => {
  const env = setup([stop]);
  env.fetch.mockImplementationOnce(async () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("socket reset before output")); } })));
  const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
  const turn = await env.runtime.startTurn(session.id, "finish this task");
  const outcome = await env.runtime.runTurn(session.id, turn.id, new AbortController().signal);
  expect(outcome.status).toBe("completed");
  expect(env.fetch).toHaveBeenCalledTimes(2);
  expect(env.orchestrator.calls).toHaveLength(0);
  expect((await env.events.list(session.id)).filter(event => event.type === "model.retry")).toHaveLength(1);
});

it("recognizes a pre-output SSE context overflow and rebuilds context once instead of silently stopping", async () => {
  const overflow = sse({ error: { status: 400, message: "maximum context length exceeded" } });
  const env = setup([overflow]);
  env.fetch.mockResolvedValueOnce(new Response(overflow)); env.fetch.mockResolvedValue(new Response(stop));
  const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
  const turn = await env.runtime.startTurn(session.id, "continue coding after context reduction");
  const outcome = await env.runtime.runTurn(session.id, turn.id, new AbortController().signal);
  expect(outcome.status).toBe("completed"); expect(env.fetch).toHaveBeenCalledTimes(2);
  expect((await env.events.list(session.id)).filter(event => event.type === "context.compacted" && event.payload.reactive === true)).toHaveLength(1);
});

describe("R1: incomplete native-provider output never reaches tools or successful verification", () => {
  const abnormal = [
    { name: "content_filter", suffix: [terminal("content_filter")] },
    { name: "unknown finish reason", suffix: [terminal("unexpected")] },
    { name: "natural EOF", suffix: [] },
    { name: "DONE without finish reason", suffix: ["data: [DONE]\n\n"] },
  ];
  for (const fixture of abnormal) {
    it(`audits rejected JSON intents after ${fixture.name} without replaying them to the next turn`, async () => {
      const privateDelta = sse({ choices: [{ delta: { reasoning_content: "PRIVATE-REASONING" } }] });
      const env = setup([stop]);
      // A normal response is available to a later turn, but an incomplete
      // response must not automatically call it in this turn.
      env.fetch.mockResolvedValueOnce(new Response([privateDelta, toolIntent, ...fixture.suffix].join("")));
      const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
      const turn = await env.runtime.startTurn(session.id, "first task");
      const outcome = await env.runtime.runTurn(session.id, turn.id, new AbortController().signal);
      expect(outcome.status).toBe("failed");
      expect(outcome.terminationReason).toBe("model_error");
      expect(outcome.error).toMatchObject({ code: "MODEL_ERROR", retryable: false, safeToRetry: false });
      expect(env.fetch).toHaveBeenCalledTimes(1);
      expect(env.orchestrator.calls).toHaveLength(0);
      expect(env.verify).not.toHaveBeenCalled();
      const messages = await env.store.listMessages(session.id);
      const replies = messages.filter(message => message.role === "assistant" || message.role === "tool");
      expect(replies).toMatchObject([{ role: "assistant", content: "partial answer", incomplete: { reason: "model_error" } }]);
      expect(replies[0]!.toolCalls).toBeUndefined();
      expect(replies[0]!.reasoningContent).toBeUndefined();
      expect(() => assertToolProtocol(messages)).not.toThrow();
      const firstEvents = await env.events.list(session.id);
      expect(firstEvents.some((event) => event.type === "verification.completed" || event.type === "turn.completed")).toBe(false);
      expect(firstEvents.filter(event => event.type === "model.completed").map(event => event.payload))
        .toMatchObject([{ callId: replies[0]!.incomplete!.callId, accountingOnly: true, final: false, finishReason: "error",
          usage: { inputTokens: 11, outputTokens: 7, source: "measured" } }]);
      // Each rejected id still has one not-executed receipt, but these are
      // audit evidence, not assistant requests or synthetic tool messages.
      expect(firstEvents.filter(event => event.type === "model.failed").map(event => event.payload))
        .toMatchObject([{ messageId: replies[0]!.id, incomplete: replies[0]!.incomplete,
          unexecutedToolCallIds: ["call_write", "call_read"] }]);
      expect(JSON.stringify(firstEvents)).not.toMatch(/PRIVATE-REASONING|a\.txt|b\.txt/);
      const next = await env.runtime.startTurn(session.id, "next task");
      expect((await env.runtime.runTurn(session.id, next.id, new AbortController().signal)).status).toBe("completed");
      expect(env.fetch).toHaveBeenCalledTimes(2);
      const wire = JSON.parse(String(env.fetch.mock.calls[1]![1].body)).messages as SerializedChatMessage[];
      expect(findSerializedWireIssues(wire)).toEqual([]);
      expect(wire.filter(message => message.role === "assistant" || message.role === "tool"))
        .toEqual([{ role: "assistant", content: expect.stringMatching(/^partial answer\n\n\[Historical DATA: incomplete assistant response/) }]);
      expect(JSON.stringify(wire)).not.toMatch(/PRIVATE-REASONING|call_write|call_read|a\.txt|b\.txt/);
      expect(env.orchestrator.calls).toHaveLength(0);
      expect(() => assertToolProtocol(env.store.messages)).not.toThrow();
    });
  }

  it("audits each parsed rejected id once and omits unfinished argument fragments", async () => {
    const moreCalls = sse({ choices: [{ delta: { tool_calls: [
      { index: 2, id: "call_write", function: { name: "write_file", arguments: '{"path":"duplicate.txt"}' } },
      { index: 3, id: "unfinished", function: { name: "read_file", arguments: '{"path":"unfinished.txt' } },
    ] } }] });
    const env = setup([toolIntent, moreCalls, sse({ error: { status: 503, message: "overloaded" } })]);
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "task");
    expect((await env.runtime.runTurn(session.id, turn.id, new AbortController().signal)).status).toBe("failed");
    const events = await env.events.list(session.id);
    expect(events.filter(event => event.type === "model.failed").map(event => event.payload.unexecutedToolCallIds))
      .toEqual([["call_write", "call_read"]]);
    expect(JSON.stringify(events)).not.toMatch(/duplicate\.txt|unfinished\.txt/);
    expect(env.fetch).toHaveBeenCalledTimes(1);
    expect(env.orchestrator.calls).toHaveLength(0);
  });

  it.each([
    { name: "content filter", parts: [sse({ choices: [{ delta: { content: "partial answer" }, finish_reason: "content_filter" }] })] },
    { name: "DONE-only text", parts: [sse({ choices: [{ delta: { content: "partial answer" } }] }), "data: [DONE]\n\n"] },
    { name: "missing body", parts: null },
  ])("does not invoke a passing verification gate for $name", async ({ parts }) => {
    const env = setup(parts);
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "task");
    const outcome = await env.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(outcome.status).toBe("failed");
    expect(env.verify).not.toHaveBeenCalled();
    expect(env.orchestrator.calls).toHaveLength(0);
  });

  it.each(["", toolIntent, sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "broken", function: { name: "write_file", arguments: '{"path":"x' } }] } }] })])("ends a length-capped turn without executing any truncated intent or passing verification (%s)", async intent => {
    const privateDelta = sse({ choices: [{ delta: { reasoning_content: "PRIVATE-REASONING" } }] });
    const env = setup([privateDelta, ...(intent === toolIntent ? [] : [sse({ choices: [{ delta: { content: "partial answer" } }] })]), intent, terminal("length")]);
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "first task");
    const outcome = await env.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(outcome.status).toBe("completed"); expect(outcome.error).toBeUndefined();
    expect(outcome.grade).toBe("unverified_complete"); expect(outcome.terminationReason).toBe("context_limit");
    expect(env.verify).not.toHaveBeenCalled(); expect(env.orchestrator.calls).toHaveLength(0);
    const completed = (await env.events.list(session.id)).filter(event => event.type === "model.completed");
    expect(completed.map(event => event.payload)).toMatchObject([{ finishReason: "length", final: false, toolCalls: 0 }]);
    const replies = env.store.messages.filter(message => message.role === "assistant" || message.role === "tool");
    expect(replies).toMatchObject([{ role: "assistant", content: "partial answer",
      incomplete: { reason: "output_limit", callId: completed[0]!.payload.callId } }]);
    expect(replies[0]!.reasoningContent).toBeUndefined();
    expect(replies[0]!.toolCalls).toBeUndefined();
    expect(() => assertToolProtocol(env.store.messages)).not.toThrow();
    env.fetch.mockResolvedValue(new Response(stop));
    const next = await env.runtime.startTurn(session.id, "continue");
    expect((await env.runtime.runTurn(session.id, next.id, new AbortController().signal)).status).toBe("completed");
    expect(env.fetch).toHaveBeenCalledTimes(2);
    const wire = JSON.parse(String(env.fetch.mock.calls[1]![1].body)).messages as SerializedChatMessage[];
    expect(findSerializedWireIssues(wire)).toEqual([]);
    expect(wire.filter(message => message.role === "assistant" || message.role === "tool"))
      .toEqual([{ role: "assistant", content: expect.stringMatching(/^partial answer\n\n\[Historical DATA: incomplete assistant response.*output limit/) }]);
    expect(replies[0]!.content).toBe("partial answer");
    expect(env.store.messages.at(-1)!.incomplete).toBeUndefined();
  });

  it("meters an output cap without visible text but creates no synthetic answer", async () => {
    const env = setup([sse({ choices: [{ delta: { reasoning_content: "PRIVATE", tool_calls: [
      { index: 0, id: "unfinished", function: { name: "read_file", arguments: '{"path":"unfinished.txt' } },
    ] }, finish_reason: "length" }], usage: { prompt_tokens: 13, completion_tokens: 8 } })]);
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "task");
    expect(await env.runtime.runTurn(session.id, turn.id, new AbortController().signal))
      .toMatchObject({ status: "completed", terminationReason: "context_limit", grade: "unverified_complete" });
    expect(env.store.messages.map(message => message.role)).toEqual(["user"]);
    const journal = await env.events.list(session.id);
    expect(journal.filter(event => event.type === "model.completed").map(event => event.payload)).toMatchObject([
      { finishReason: "length", accountingOnly: true, outputChars: 0, usage: { inputTokens: 13, outputTokens: 8 } },
    ]);
    expect(JSON.stringify(journal)).not.toMatch(/PRIVATE|unfinished\.txt/);
    expect(env.fetch).toHaveBeenCalledTimes(1);
    expect(env.orchestrator.calls).toHaveLength(0);
    expect(env.verify).not.toHaveBeenCalled();
  });

  it("does not replay rejected intents when resuming the pre-model checkpoint", async () => {
    const env = setup([toolIntent]);
    env.fetch.mockResolvedValueOnce(new Response(toolIntent));
    env.fetch.mockResolvedValue(new Response(stop));
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "task");
    // Seed the durable boundary directly: CheckpointPolicy has no
    // before-model hook, and a rejected first model response runs no tools.
    await env.checkpoints.save(buildCheckpoint({
      checkpointId: newCheckpointId(), schemaVersion: 1, sessionId: session.id,
      turnId: turn.id, agentId: env.agent.id, createdAt: 0,
      reason: "offline:before_model", phase: "thinking", iteration: 0,
      state: newWorkingState("task"), toolLedger: [], childSessions: [],
      lastEventSequence: (await env.events.list(session.id)).at(-1)!.sequence,
      effectiveAgentConfigRef: "effectiveAgent", contextRefs: [],
      budgetUsage: { maxTokens: 0, run: (() => {
        const budget = new RunBudgetTracker(env.agent.limits, () => turn.startedAt);
        budget.onTurnStart(); return budget.snapshot();
      })() },
    }));
    const failed = await env.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(failed.status).toBe("failed");
    expect(failed.terminationReason).toBe("model_error");
    const firstTerminal = structuredClone(await env.store.getTurn(turn.id));
    expect(firstTerminal?.terminalOutcome).toMatchObject({ status: "failed", terminationReason: "model_error" });
    expect(env.orchestrator.calls).toHaveLength(0);
    const resumed = await env.runtime.resumeTurn(session.id, new AbortController().signal);
    expect(resumed.outcome.status).toBe("completed");
    expect(resumed.outcome.turn.id).not.toBe(turn.id);
    expect(resumed.turnId).toBe(turn.id);
    expect(await env.store.listTurns(session.id)).toHaveLength(2);
    expect(await env.store.getTurn(turn.id)).toEqual(firstTerminal);
    expect(resumed.unresolvedTools).toEqual([]);
    expect(resumed.committedSideEffects).toEqual([]);
    expect(env.orchestrator.calls).toHaveLength(0);
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(env.verify).toHaveBeenCalledTimes(1);
    // Explicit recovery creates a new turn without refunding the failed
    // call's consumed output/turn budget or treating rejected intents as work.
    const completed = await env.checkpoints.loadLatest();
    expect(completed?.turnId).toBe(resumed.outcome.turn.id);
    expect(completed?.budgetUsage?.run).toMatchObject({ usedTurns: 2, usedToolCalls: 0,
      outputChars: "partial answer".length + "complete".length });
    const journal = await env.events.list(session.id);
    expect(journal.filter(event => event.turnId === turn.id && event.type === "turn.failed")).toHaveLength(1);
    expect(journal.filter(event => event.turnId === turn.id && event.type === "turn.completed")).toHaveLength(0);
    expect(journal.filter(event => event.type === "tool.requested")).toHaveLength(0);
    expect(() => assertToolProtocol(env.store.messages)).not.toThrow();
  });

  it.each(["completed", "cancelled"] as const)("returns the committed %s outcome on resume without creating another turn or sampling", async status => {
    const env = setup([stop]);
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "task");
    await env.checkpoints.save(buildCheckpoint({
      checkpointId: newCheckpointId(), schemaVersion: 1, sessionId: session.id, turnId: turn.id,
      agentId: env.agent.id, createdAt: turn.startedAt, reason: "offline:before_model", phase: "thinking", iteration: 0,
      state: newWorkingState("task"), toolLedger: [], childSessions: [],
      lastEventSequence: (await env.events.list(session.id)).at(-1)!.sequence,
      effectiveAgentConfigRef: "effectiveAgent", contextRefs: [],
      budgetUsage: { maxTokens: 0, run: (() => {
        const budget = new RunBudgetTracker(env.agent.limits, () => turn.startedAt);
        budget.onTurnStart(); return budget.snapshot();
      })() },
    }));
    const initial = await env.runtime.runTurn(session.id, turn.id,
      status === "cancelled" ? AbortSignal.abort() : new AbortController().signal);
    expect(initial.status).toBe(status);
    const original = structuredClone(await env.store.getTurn(turn.id));
    const calls = env.fetch.mock.calls.length, verifications = env.verify.mock.calls.length;
    const resumed = await env.runtime.resumeTurn(session.id, new AbortController().signal);
    expect(resumed.outcome).toMatchObject({ status, terminationReason: initial.terminationReason, grade: initial.grade,
      turn: { id: turn.id } });
    expect(await env.store.getTurn(turn.id)).toEqual(original);
    expect(await env.store.listTurns(session.id)).toHaveLength(1);
    expect(env.fetch).toHaveBeenCalledTimes(calls); expect(env.verify).toHaveBeenCalledTimes(verifications);
    expect(env.orchestrator.calls).toHaveLength(0);
    expect((await env.events.list(session.id)).filter(event => event.turnId === turn.id &&
      ["turn.completed", "turn.cancelled", "turn.failed"].includes(event.type))).toHaveLength(1);
  });

  it("still executes a normally terminated tool batch exactly once per requested call", async () => {
    const env = setup([toolIntent, terminal("tool_calls")]);
    env.fetch.mockResolvedValueOnce(new Response(toolIntent + terminal("tool_calls")));
    env.fetch.mockResolvedValue(new Response(stop));
    const session = await env.runtime.createSession({ agent: env.agent, cwd: "/offline" });
    const turn = await env.runtime.startTurn(session.id, "task");
    expect((await env.runtime.runTurn(session.id, turn.id, new AbortController().signal)).status).toBe("completed");
    expect(env.orchestrator.calls.map(({ request }) => request.call.id)).toEqual(["call_write", "call_read"]);
    expect(env.verify).toHaveBeenCalledTimes(1);
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(() => assertToolProtocol(env.store.messages)).not.toThrow();
  });
});
