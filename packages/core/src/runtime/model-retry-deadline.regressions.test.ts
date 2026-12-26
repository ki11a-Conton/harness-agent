import { describe, expect, it } from "vitest";
import { errorInfo, newAgentId, type AgentDefinition, type ModelEvent, type Timer } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { AgentRuntime } from "./runtime.js";
import { RecoveryPolicy } from "../recovery/recovery.js";
import { MemoryEventStore, MemorySessionStore, defaultTestToolCatalog } from "../test/fakes.js";
import { FakeOrchestrator } from "../test/fake-orchestrator.js";

async function run(options: { failureAt: number; delay: number; cancel?: boolean; maxDurationMs?: number; unsafe?: boolean; dispatchAt?: number }) {
  let clock = 0;
  const controller = new AbortController();
  const sleeps: number[] = [];
  // Drive the runtime's real retry backoff with a virtual clock, not wall-time
  // sleeps. One request reaches the scripted transport on each generate().
  const timer: Timer = {
    now: () => clock,
    schedule(fn, delay) {
      sleeps.push(delay);
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        clock += delay;
        if (options.cancel) controller.abort();
        else fn();
      });
      return { cancel() { cancelled = true; } };
    },
  };
  const transportError = errorInfo("MODEL_ERROR", "connection reset", { retryable: !options.unsafe, safeToRetry: !options.unsafe, provider: { kind: "network" } });
  const first = (async function* (): AsyncIterable<ModelEvent> {
    clock = options.failureAt;
    yield { type: "error", error: transportError, timestamp: clock };
  })();
  const provider = new ScriptedModelProvider([first, ScriptedModelProvider.text("successful retry")]);
  const agent: AgentDefinition = {
    id: newAgentId(), name: "deadline-agent", description: "retry deadline", mode: "primary",
    model: { providerId: "scripted", modelId: "scripted-model" }, systemPrompt: "test", skills: {}, tools: {},
    permissions: { rules: [] }, limits: options.maxDurationMs === undefined ? {} : { maxDurationMs: options.maxDurationMs },
  };
  const store = new MemorySessionStore(), events = new MemoryEventStore(), orchestrator = new FakeOrchestrator();
  if (options.dispatchAt !== undefined) {
    const append = events.append.bind(events);
    events.append = async event => {
      const stored = await append(event);
      if (event.type === "tools.selected" && provider.calls.length === 1) clock = options.dispatchAt!;
      return stored;
    };
  }
  const runtime = new AgentRuntime({ store, events, orchestrator, agents: [agent], modelProvider: provider,
    toolRegistry: defaultTestToolCatalog(), permissiveToolResolution: true, now: () => clock, timer,
    recovery: new RecoveryPolicy({ maxAttempts: 2, retryDelayMs: options.delay }),
  });
  const session = await runtime.createSession({ agent, cwd: "/workspace" });
  const turn = await runtime.startTurn(session.id, "do the task");
  const outcome = await runtime.runTurn(session.id, turn.id, controller.signal);
  return { outcome, clock, sleeps, provider, messages: await store.listMessages(session.id),
    stored: await store.getTurn(turn.id), events: await events.list(session.id), orchestrator };
}

describe("runtime model retries respect the original active turn deadline", () => {
  it.each([
    { failureAt: 51, delay: 100, expectedSleep: [] },
    { failureAt: 20, delay: 100, expectedSleep: [31] },
  ])("does not issue retry after budget elapsed ($failureAt ms failure, $delay ms backoff)", async ({ failureAt, delay, expectedSleep }) => {
    const h = await run({ failureAt, delay, maxDurationMs: 50 });
    expect(h.provider.calls).toHaveLength(1);
    expect(h.sleeps).toEqual(expectedSleep);
    expect(h.clock).toBe(51);
    expect(h.outcome).toMatchObject({ status: "failed", terminationReason: "time_limit", error: { code: "RESOURCE_LIMIT" } });
    expect(h.stored?.terminalOutcome).toMatchObject({ status: "failed", terminationReason: "time_limit" });
    expect(h.events.filter(e => e.type === "run.limit_reached")).toMatchObject([{ payload: { limit: "maxDurationMs", allowed: 50, used: 51 } }]);
    expect(h.events.filter(e => e.type === "model.started")).toHaveLength(1);
    expect(h.events.filter(e => e.type === "model.failed")).toMatchObject([{ payload: { error: { message: "connection reset" } } }]);
    expect(h.events.filter(e => e.type === "model.completed" || e.type === "turn.completed")).toHaveLength(0);
    expect(h.orchestrator.calls).toHaveLength(0);
  });

  it.each([{ maxDurationMs: 50, failureAt: 20, delay: 30 }, { failureAt: 20, delay: 100 }])(
    "preserves successful retries within the deadline (including equality) or with no cap", async options => {
      const h = await run(options);
      expect(h.provider.calls).toHaveLength(2);
      expect(h.sleeps).toEqual([options.delay]);
      expect(h.outcome).toMatchObject({ status: "completed", terminationReason: "model_stopped" });
      expect(h.messages.filter(m => m.role === "assistant")).toMatchObject([{ content: "successful retry" }]);
      expect(h.events.filter(e => e.type === "run.limit_reached")).toHaveLength(0);
      expect(h.events.filter(e => e.type === "model.completed")).toHaveLength(1);
      expect(h.events.filter(e => e.type === "model.retry")).toHaveLength(1);
    });

  it("refuses a retry when journal latency consumes its last dispatch window", async () => {
    const h = await run({ failureAt: 20, delay: 10, maxDurationMs: 50, dispatchAt: 51 });
    expect(h.provider.calls).toHaveLength(1);
    expect(h.outcome).toMatchObject({ status: "failed", terminationReason: "time_limit" });
    expect(h.events.filter(e => e.type === "model.started")).toHaveLength(2);
    expect(h.events.filter(e => e.type === "model.failed")).toMatchObject([{ payload: { error: { code: "RESOURCE_LIMIT" } } }]);
    expect(h.events.filter(e => e.type === "model.completed")).toHaveLength(0);
  });

  it("does not relabel a terminal, unsafe provider error as a retry admission failure", async () => {
    const h = await run({ failureAt: 51, delay: 100, maxDurationMs: 50, unsafe: true });
    expect(h.provider.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.outcome).toMatchObject({ status: "failed", terminationReason: "model_error", error: { message: "connection reset" } });
    expect(h.events.filter(e => e.type === "model.retry" || e.type === "run.limit_reached")).toHaveLength(0);
  });

  it("user cancellation still wins if deadline and cancellation occur together during backoff", async () => {
    const h = await run({ failureAt: 20, delay: 100, maxDurationMs: 50, cancel: true });
    expect(h.provider.calls).toHaveLength(1);
    expect(h.outcome).toMatchObject({ status: "cancelled", terminationReason: "cancelled" });
    expect(h.events.filter(e => e.type === "run.limit_reached" || e.type === "model.completed")).toHaveLength(0);
  });
});
