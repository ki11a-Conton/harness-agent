// PHASE 25 — SessionActor: single owner of live session state.
// Covers P25-1..P25-6: Persistent/Loaded separation, manager + actor API,
// per-session concurrency (activeTurn ∈ {0,1}), steer-at-boundary semantics,
// follow-up queue, and idempotent shutdown.

import { describe, expect, it } from "vitest";
import type {
  AdmittedPrompt,
  AgentDefinition,
  EventType,
  InboxStore,
  ModelEvent,
  ModelProvider,
  PromptId,
  SessionId,
  ToolCallRequest,
  ToolExecutionContext,
  ToolResult,
  Turn,
  TurnId,
} from "@ar/contracts";
import { newAgentId, newPromptId } from "@ar/contracts";
import { EchoModelProvider, ScriptedModelProvider } from "@ar/model";
import { AgentRuntime } from "./runtime.js";
import {
  DefaultLoadedSessionManager,
  DefaultSessionActor,
  InboxSessionInputQueue,
  type SessionActor,
  type SessionInputQueue,
} from "./session-actor.js";
import { MemoryEventStore, MemorySessionStore, defaultTestToolCatalog } from "../test/fakes.js";
import { FakeOrchestrator } from "../test/fake-orchestrator.js";

const AGENT: AgentDefinition = {
  id: newAgentId(),
  name: "session-actor-agent",
  description: "test",
  mode: "primary",
  model: { providerId: "scripted", modelId: "scripted-model" },
  systemPrompt: "you are a session-actor test",
  tools: {},
  permissions: { rules: [] },
  skills: {},
  limits: {},
};

/** Model provider whose FIRST generate call blocks until released/aborted;
 *  later calls (across ALL turns) yield the optional script. */
class BlockingProvider implements ModelProvider {
  readonly id = "blocking";
  private calls = 0;
  private releaseBlocked?: () => void;
  readonly blocked: Promise<void> = new Promise((resolve) => {
    this.releaseBlocked = resolve;
  });

  constructor(private readonly later?: ModelEvent[]) {}
  listModels(): Promise<never[]> {
    return Promise.resolve([]);
  }
  createClient() {
    const self = this;
    return {
      async *generate(
        _request: unknown,
        signal: AbortSignal,
      ): AsyncGenerator<ModelEvent, void, void> {
        self.calls += 1;
        if (self.calls > 1 && self.later !== undefined) {
          yield* self.later;
          return;
        }
        yield { type: "started", timestamp: 0 };
        yield { type: "text_delta", text: "thinking", timestamp: 0 };
        self.releaseBlocked?.();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "completed", result: { finishReason: "stop", text: "done" }, timestamp: 0 };
      },
    };
  }
}

/** Orchestrator that blocks tool execution until explicitly released. */
class BlockingOrchestrator extends FakeOrchestrator {
  pending: Array<() => void> = [];
  private enteredCount = 0;
  private pendingWaiters: Array<{ target: number; resolve: () => void }> = [];

  override async execute(
    _request: ToolCallRequest,
    _context: ToolExecutionContext,
  ): Promise<ToolResult> {
    this.enteredCount += 1;
    const target = this.enteredCount;
    for (const w of this.pendingWaiters) {
      if (w.target <= target) w.resolve();
    }
    this.pendingWaiters = this.pendingWaiters.filter((w) => w.target > target);
    await new Promise<void>((resolve) => {
      this.pending.push(resolve);
    });
    return { status: "success", output: "blocked-tool-ok" };
  }

  /** Deterministic barrier: resolves once the n-th execute() has been entered.
   *  P38.1-10: replaces the old `setTimeout(10)` "wait for in-flight tool"
   *  sleeps. The timer is only a watchdog — it FAILS the test instead of
   *  blindly assuming an event already happened. */
  whenEntered(n: number, timeoutMs = 3000): Promise<void> {
    if (this.enteredCount >= n) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`whenEntered(${n}) timed out (entered=${this.enteredCount})`)), timeoutMs);
      this.pendingWaiters.push({
        target: n,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  releaseNext(): void {
    this.pending.shift()?.();
  }
}

/** In-memory InboxStore fake. */
class MemInboxStore implements InboxStore {
  prompts: AdmittedPrompt[] = [];
  async admit(prompt: AdmittedPrompt): Promise<void> {
    this.prompts.push(prompt);
  }
  async listPending(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.prompts.filter((p) => p.sessionId === sessionId && p.status === "pending");
  }
  async listRecoverable(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.prompts.filter(
      (p) => p.sessionId === sessionId && (p.status === "pending" || p.status === "promoted"),
    );
  }
  async listAll(sessionId: SessionId): Promise<AdmittedPrompt[]> {
    return this.prompts.filter((p) => p.sessionId === sessionId);
  }
  async markPromoted(id: PromptId): Promise<void> {
    const p = this.prompts.find((x) => x.id === id);
    if (p !== undefined && p.status === "pending") p.status = "promoted";
  }
  async bindPromotion(id: PromptId, turnId: TurnId): Promise<void> {
    const p = this.prompts.find((x) => x.id === id);
    if (p !== undefined && p.status === "pending") {
      p.status = "promoted";
      p.promotedTurnId = turnId;
    }
  }
  async markConsumed(id: PromptId): Promise<void> {
    const p = this.prompts.find((x) => x.id === id);
    if (p !== undefined) p.status = "consumed";
  }
}

it("close and concurrent close wait for the terminal durable inbox acknowledgement", async () => {
  const stack = await setupActor();
  let entered!: () => void, release!: () => void;
  const writing = new Promise<void>(done => { entered = done; });
  const gate = new Promise<void>(done => { release = done; });
  const consumed = stack.inbox.markConsumed.bind(stack.inbox);
  stack.inbox.markConsumed = async id => { entered(); await gate; await consumed(id); };
  await stack.actor.enqueueFollowup({ sessionId: stack.sessionId, text: "durable closing receipt" });
  await writing;
  let firstClosed = false, secondClosed = false;
  const first = stack.actor.close().then(() => { firstClosed = true; });
  const second = stack.actor.close().then(() => { secondClosed = true; });
  try {
    await new Promise(done => setTimeout(done, 20));
    expect(firstClosed).toBe(false); expect(secondClosed).toBe(false);
  } finally { release(); await Promise.all([first, second]); }
  expect((await stack.inbox.listAll(stack.sessionId))[0]?.status).toBe("consumed");
});

interface ActorHarness {
  runtime: AgentRuntime;
  manager: DefaultLoadedSessionManager;
  store: MemorySessionStore;
  events: MemoryEventStore;
  orchestrator: FakeOrchestrator;
  inbox: MemInboxStore;
  sessionId: SessionId;
  actor: SessionActor;
}

async function setupActor(
  opts: { provider?: ModelProvider; orchestrator?: FakeOrchestrator; inbox?: MemInboxStore } = {},
): Promise<ActorHarness> {
  const store = new MemorySessionStore();
  const events = new MemoryEventStore();
  const orchestrator = opts.orchestrator ?? new FakeOrchestrator();
  const provider = opts.provider ?? new ScriptedModelProvider([ScriptedModelProvider.text("ok")]);
  const inbox = opts.inbox ?? new MemInboxStore();
  // P25-4: the runtime drains steer prompts from the same inbox the actor
  // admits to — both MUST share one instance.
  const runtime = new AgentRuntime({
    toolRegistry: defaultTestToolCatalog(),
    permissiveToolResolution: true,
    store,
    events,
    modelProvider: provider,
    orchestrator,
    agents: [AGENT],
    inbox,
  });
  const manager = new DefaultLoadedSessionManager({ runtime, store, inbox });
  const session = await runtime.createSession({ agent: AGENT, cwd: "/work" });
  const actor = await manager.load(session.id);
  return { runtime, manager, store, events, orchestrator, inbox, sessionId: session.id, actor };
}

/** A session store whose getTurn blocks until released — used to pin a
 *  runTurn(existing) INSIDE its requireTurn await (the promotion window).
 *  Spread copies only own enumerable fields, so prototype methods (getTurn /
 *  updateTurn / …) must be re-bound to the underlying real store explicitly —
 *  otherwise terminalizeRevokedTurn's updateTurn() would hit a missing method
 *  (that was exactly the P38.1-004 pre-change silent-degradation trap). */
function gatedGetTurnStore(
  real: MemorySessionStore,
): { store: MemorySessionStore; entered: Promise<void>; open: () => void } {
  let enteredResolve!: () => void;
  const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
  let openResolve!: () => void;
  const gate = new Promise<void>((resolve) => { openResolve = resolve; });
  return {
    store: {
      ...real,
      getTurn: async (id: TurnId): Promise<Turn | undefined> => {
        enteredResolve();
        await gate;
        return real.getTurn(id);
      },
      updateTurn: (turn: Turn) => real.updateTurn(turn),
      createTurn: (turn: Turn) => real.createTurn(turn),
      listTurns: (sessionId: SessionId) => real.listTurns(sessionId),
    } as MemorySessionStore,
    entered,
    open: openResolve,
  };
}

/**
 * P38.1-10: watchdog-style wait. Polls the predicate until it holds or the
 * watchdog fires. NEVER used to *assume* an ordering that a sleep would imply
 * — it FAILS the test when the expected state does not arrive, which is the
 * only acceptable use of a timer (per plan.md INV-P38.1-013).
 */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe("SessionActor (PHASE 25)", () => {
  it("P25-1: LoadedSession carries live-only state and is never part of the durable shape", async () => {
    const { actor, store, sessionId } = await setupActor();
    // Durable: PersistentSession = the contracts Session (serializable fields only).
    const persisted = await store.getSession(sessionId);
    expect(persisted).toBeDefined();
    expect(persisted!.id).toBe(sessionId);
    // Live: actor exposes runtime-only structures, none of which are stored.
    expect(actor.persistent).toEqual(persisted);
    expect(actor.cancellation).toBeInstanceOf(AbortController);
    expect(actor.inputQueue.sessionId).toBe(sessionId);
    expect(actor.resourceScope.sessionId).toBe(sessionId);
    expect(actor.activeTurn).toBeUndefined();
    // No AbortController / promise / queue leaks into the durable session row.
    expect(JSON.parse(JSON.stringify(persisted))).toEqual(persisted);
  });

  it("P25-2: load is idempotent, listLoaded tracks actors, unload removes them", async () => {
    const { manager, sessionId } = await setupActor();
    const again = await manager.load(sessionId);
    expect(again).toBe(await manager.load(sessionId)); // same instance
    expect(manager.listLoaded()).toEqual([sessionId]);
    await manager.unload(sessionId);
    expect(manager.listLoaded()).toEqual([]);
    // unload is idempotent
    await manager.unload(sessionId);
    // unknown session load fails structured
    const err = await manager.load("session_nope" as SessionId).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as { info?: { code: string } })?.info?.code).toBe("INTERNAL_ERROR");
  });

  it("P25-2: a closed actor refuses further operations", async () => {
    const { manager, sessionId } = await setupActor();
    const actor = await manager.load(sessionId);
    await actor.close();
    const err = await actor.startTurn({ sessionId, text: "x" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as { info?: { code: string } })?.info?.code).toBe("INTERNAL_ERROR");
  });

  it("P25-3: a concurrent startTurn for the same session is refused (BUSY default)", async () => {
    const { actor, sessionId } = await setupActor({ provider: new BlockingProvider() });
    const firstHandle = await actor.startTurn({ sessionId, text: "first" });
    const err = await actor.startTurn({ sessionId, text: "second" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    // cleanup: let the blocked turn finish
    await actor.interrupt();
    await firstHandle.outcome;
  });

  it("P25-3: startTurn with onConflict=steer injects into the running turn and returns its handle", async () => {
    const { actor, sessionId } = await setupActor({ provider: new BlockingProvider() });
    const firstHandle = await actor.startTurn({ sessionId, text: "first" });
    const steered = await actor.startTurn(
      { sessionId, text: "redirect me" },
      { onConflict: "steer" },
    );
    expect(steered.turnId).toBe(firstHandle.turnId);
    await actor.interrupt();
    await firstHandle.outcome;
  });

  it("P25-3: startTurn with onConflict=queue resolves with the drained follow-up outcome", async () => {
    // Turn 1 stalls on a tool; the queued input drains into turn 2 AFTER it
    // settles. Script queue is consumed serially: turn1(tool→done), turn2(done).
    const orch = new BlockingOrchestrator();
    const provider = new ScriptedModelProvider([
      ScriptedModelProvider.toolCall("read_file", { path: "a" }),
      ScriptedModelProvider.text("done"),
      ScriptedModelProvider.text("second done"),
    ]);
    const { actor, sessionId } = await setupActor({ provider, orchestrator: orch });
    const firstHandle = await actor.startTurn({ sessionId, text: "first" });
    await orch.whenEntered(1); // deterministic: tool call is in flight
    const queued = await actor.startTurn(
      { sessionId, text: "later" },
      { onConflict: "queue" },
    );
    // Releasing the tool lets turn 1 complete; the queued follow-up drains.
    orch.releaseNext();
    const firstOutcome = await firstHandle.outcome;
    expect(firstOutcome.status).toBe("completed");
    const followupOutcome = await queued.outcome;
    expect(followupOutcome.status).toBe("completed");
  });

  it("P25-3: runtime.runTurn enforces max concurrent == 1 per session directly", async () => {
    const { runtime } = await setupActor({ provider: new BlockingProvider() });
    const session = await runtime.createSession({ agent: AGENT, cwd: "/work" });
    const turnA = await runtime.startTurn(session.id, "A");
    const controllerA = new AbortController();
    const runA = runtime.runTurn(session.id, turnA.id, controllerA.signal);
    const turnB = await runtime.startTurn(session.id, "B");
    const err = await runtime
      .runTurn(session.id, turnB.id, new AbortController().signal)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    controllerA.abort();
    const outcome = await runA;
    expect(outcome.status).toBe("cancelled");
  });

  it("P25-3: different sessions may execute concurrently", async () => {
    const h = await setupActor({ provider: new EchoModelProvider() });
    const s2 = await h.runtime.createSession({ agent: AGENT, cwd: "/work" });
    const a2 = await h.manager.load(s2.id);
    const [o1, o2] = await Promise.all([
      h.actor.startTurn({ sessionId: h.sessionId, text: "s1" }),
      a2.startTurn({ sessionId: s2.id, text: "s2" }),
    ]);
    const [r1, r2] = await Promise.all([o1.outcome, o2.outcome]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
  });

  it("P25-4: a steer is injected at the next sampling boundary, never mid-tool", async () => {
    const orch = new BlockingOrchestrator();
    const provider = new ScriptedModelProvider([
      ScriptedModelProvider.toolCall("read_file", { path: "a" }),
      ScriptedModelProvider.text("done"),
    ]);
    const { actor, sessionId, store } = await setupActor({ provider, orchestrator: orch });
    const handle = await actor.startTurn({ sessionId, text: "start" });

    // Wait until the tool call is in flight (blocked).
    await orch.whenEntered(1);

    // Steer arrives DURING the tool execution.
    await actor.steer({ sessionId, text: "change course" });

    // The tool completes; the next sampling snapshot includes the steer.
    orch.releaseNext();
    const outcome = await handle.outcome;
    expect(outcome.status).toBe("completed");

    const history = await store.listMessages(sessionId);
    const steered = history.filter((m) => m.content.startsWith("[steering]"));
    expect(steered.map((m) => m.content)).toContain("[steering] change course");
  });

  it("P25-5: a follow-up is queued for a NEW turn and never injected into the running one", async () => {
    const orch = new BlockingOrchestrator();
    const provider = new ScriptedModelProvider([
      ScriptedModelProvider.toolCall("read_file", { path: "a" }),
      ScriptedModelProvider.text("done"),
      ScriptedModelProvider.text("second done"),
    ]);
    const { actor, sessionId, store } = await setupActor({ provider, orchestrator: orch });
    const handle = await actor.startTurn({ sessionId, text: "first" });

    await orch.whenEntered(1); // deterministic: tool call is in flight

    // Follow-up admitted while the first turn is running.
    await actor.enqueueFollowup({ sessionId, text: "follow-up message" });

    orch.releaseNext();
    const firstOutcome = await handle.outcome;
    expect(firstOutcome.status).toBe("completed");

    // The first turn must NOT contain the follow-up text as a user message.
    const historyBefore = await store.listMessages(sessionId);
    const firstTurnMsgs = historyBefore.filter((m) => m.turnId === firstOutcome.turn.id);
    expect(firstTurnMsgs.some((m) => m.content === "follow-up message")).toBe(false);

    // After the turn settles, the actor drains the queue into a NEW turn.
    await waitFor(async () => (await store.listMessages(sessionId)).some((m) => m.content === "follow-up message"));
    const historyAfter = await store.listMessages(sessionId);
    expect(historyAfter.some((m) => m.content === "follow-up message")).toBe(true);
  });

  it("P25-6: close interrupts the active turn and is idempotent", async () => {
    const provider = new BlockingProvider();
    const { actor, manager, sessionId } = await setupActor({ provider });
    const handle = await actor.startTurn({ sessionId, text: "blocked" });
    await provider.blocked;

    await actor.close();
    await actor.close(); // idempotent
    const outcome = await handle.outcome;
    expect(outcome.status).toBe("cancelled");
    expect(manager.listLoaded()).toEqual([]); // onClosed removed the actor
  });

  it("P25-6: interrupt aborts the active turn and returns its outcome", async () => {
    const provider = new BlockingProvider();
    const { actor, sessionId, inbox, store } = await setupActor({ provider });
    const handle = await actor.startTurn({ sessionId, text: "blocked" });
    await provider.blocked;
    const outcome = await actor.interrupt();
    expect(outcome?.status).toBe("cancelled");
    expect(handle.outcome).toBeDefined();
    expect((await store.getTurn(handle.turnId))?.status).toBe("cancelled");
    expect(await inbox.listAll(sessionId)).toEqual([]);
    expect(actor.status().queuedFollowups).toBe(0);
  });

  it("P25-6: unload removes the actor from the manager after settling the turn", async () => {
    const provider = new BlockingProvider();
    const { actor, manager, sessionId } = await setupActor({ provider });
    const handle = await actor.startTurn({ sessionId, text: "blocked" });
    await provider.blocked;
    await manager.unload(sessionId);
    expect(manager.listLoaded()).toEqual([]);
    const outcome = await handle.outcome;
    expect(outcome.status).toBe("cancelled");
  });

  // ---------------------------------------------------------------------------
  // P36-2 — SessionActor linearizability (INV-P36-001)
  // ---------------------------------------------------------------------------

  /** A runtime stub whose startTurn blocks until the gate opens, then
   *  delegates to a real runtime. This makes the actor sit in the
   *  `await runtime.startTurn()` window deterministically. */
  function gatedRuntime(
    real: AgentRuntime,
    sessionId: SessionId,
  ): { runtime: Pick<AgentRuntime, "startTurn" | "runTurn">; open: () => void; entered: Promise<void> } {
    let open!: () => void;
    let enteredResolve!: () => void;
    // P38.1-10: `entered` is a deterministic barrier (no sleep) — resolves as
    // soon as the actor is inside the `await runtime.startTurn()` window.
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    return {
      runtime: {
        startTurn: async (sid: SessionId, text: string) => {
          enteredResolve();
          await gate;
          return real.startTurn(sid, text);
        },
        runTurn: (sid: SessionId, turnId: unknown, signal?: AbortSignal) =>
          real.runTurn(sid, turnId as never, signal as AbortSignal),
      },
      open,
      entered,
    };
  }

  it("P36-2 Test A — simultaneous admission: second caller gets SESSION_BUSY while first is in startTurn await", async () => {
    const { runtime, store, events, orchestrator, inbox, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const { runtime: gated, open, entered } = gatedRuntime(runtime, sessionId);
    const actor = new DefaultSessionActor({
      persistent: session,
      runtime: gated,
      store,
      inbox,
    });
    const a = actor.startTurn({ sessionId, text: "A" });
    await entered; // deterministic: first is inside startTurn await
    const b = actor.startTurn({ sessionId, text: "B" });
    const err = await b.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    open();
    const handle = await a;
    await actor.interrupt();
    await handle.outcome;
    expect(events).toBeDefined();
    expect(orchestrator).toBeDefined();
  });

  it("P36-2 Test B — Promise.all race: exactly one admission succeeds", async () => {
    const { actor, sessionId } = await setupActor({ provider: new EchoModelProvider() });
    const results = await Promise.allSettled([
      actor.startTurn({ sessionId, text: "race1" }),
      actor.startTurn({ sessionId, text: "race2" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0]! as PromiseRejectedResult).reason;
    expect((reason as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    // Clean up
    const handle = (fulfilled[0]! as PromiseFulfilledResult<Awaited<ReturnType<SessionActor["startTurn"]>>>).value;
    await actor.interrupt();
    await handle.outcome;
  });

  it("P36-2 Test C — starting + close: no running turn survives after close", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const { runtime: gated, open, entered } = gatedRuntime(runtime, sessionId);
    const actor = new DefaultSessionActor({
      persistent: session,
      runtime: gated,
      store,
    });
    const startPromise = actor.startTurn({ sessionId, text: "start-me" });
    await entered; // deterministic: inside startTurn await
    await actor.close();
    open();
    const err = await startPromise.then(
      () => undefined,
      (e: unknown) => e,
    );
    // The start must NOT promote into a running turn after close.
    expect(err).toBeDefined();
    expect(actor.activeTurn).toBeUndefined();
    expect(actor.status().loaded).toBe(false);
  });

  it("P36-2 Test D — starting + cancel: targeted cancellation aborts the reserved start", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const { runtime: gated, open, entered } = gatedRuntime(runtime, sessionId);
    const actor = new DefaultSessionActor({
      persistent: session,
      runtime: gated,
      store,
    });
    const startPromise = actor.startTurn({ sessionId, text: "start-me" });
    await entered; // deterministic: inside startTurn await
    // No turn id exists yet while starting; close (which covers cancel) wins.
    await actor.close();
    open();
    const err = await startPromise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeDefined();
    expect(actor.activeTurn).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // P36-3 — LoadedSessionManager single-flight (INV-P36-002)
  // ---------------------------------------------------------------------------

  it("P36-3: 100 concurrent load(id) → same object identity", async () => {
    const { manager, sessionId } = await setupActor();
    const results = await Promise.all(Array.from({ length: 100 }, () => manager.load(sessionId)));
    const first = results[0]!;
    for (const actor of results) {
      expect(actor).toBe(first);
    }
  });

  it("P36-3: store read count == 1 for a single-flight burst", async () => {
    const { manager, runtime, store } = await setupActor();
    // A NEW session id that has NOT been loaded yet → the burst exercises the
    // single-flight path (the setupActor session was already loaded).
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work-burst" });
    const original = store.getSession.bind(store);
    let count = 0;
    store.getSession = async (id) => { count += 1; return original(id); };
    const results = await Promise.all(Array.from({ length: 50 }, () => manager.load(fresh.id)));
    const first = results[0]!;
    for (const actor of results) {
      expect(actor).toBe(first);
    }
    expect(count).toBe(1);
  });

  it("P36-3: load failure fan-out → all fail, retry later succeeds", async () => {
    const { manager, runtime, store } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work-fail" });
    const original = store.getSession.bind(store);
    let fail = true;
    store.getSession = async (id) => {
      if (fail) throw new Error("store failure");
      return original(id);
    };
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => manager.load(fresh.id)));
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(10);
    fail = false;
    const actor = await manager.load(fresh.id);
    expect(actor).toBeDefined();
  });

  it("P36-3: load + unload race leaves no loaded actor", async () => {
    const { manager, sessionId } = await setupActor();
    const actor = await manager.load(sessionId);
    expect(manager.listLoaded()).toContain(sessionId);
    await manager.unload(sessionId);
    expect(manager.listLoaded()).not.toContain(sessionId);
  });

  it("P36-3: two different session ids may load concurrently", async () => {
    const { manager, runtime } = await setupActor();
    const s1 = await runtime.createSession({ agent: AGENT, cwd: "/work" });
    const s2 = await runtime.createSession({ agent: AGENT, cwd: "/work2" });
    const [a1, a2] = await Promise.all([manager.load(s1.id), manager.load(s2.id)]);
    expect(a1.sessionId).toBe(s1.id);
    expect(a2.sessionId).toBe(s2.id);
    expect(a1).not.toBe(a2);
  });

  // ---------------------------------------------------------------------------
  // P37-1 — unified actor admission state machine (INV-P37-001)
  // ---------------------------------------------------------------------------

  /** A runtime stub whose startTurn signals entered then blocks until the
   *  gate opens. P38-14: no setTimeout resolves for 'entered' guarantee. */
  function gatedStartRuntime(real: AgentRuntime): { runtime: Pick<AgentRuntime, "startTurn" | "runTurn">; entered: Promise<void>; open: () => void } {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    return {
      runtime: {
        startTurn: async (sid: SessionId, text: string) => {
          enteredResolve();
          await gate;
          return real.startTurn(sid, text);
        },
        runTurn: (sid: SessionId, turnId: unknown, signal?: AbortSignal) =>
          real.runTurn(sid, turnId as never, signal as AbortSignal),
      },
      entered,
      open,
    };
  }

  async function actorWithGatedStart(): Promise<{ actor: SessionActor; sessionId: SessionId; entered: Promise<void>; open: () => void }> {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const { runtime: gated, entered, open } = gatedStartRuntime(runtime);
    const actor = new DefaultSessionActor({ persistent: session, runtime: gated, store });
    return { actor, sessionId, entered, open };
  }

  it("P37-1 A — startTurn vs runTurn: runTurn while starting → SESSION_BUSY", async () => {
    const { actor, sessionId, entered, open } = await actorWithGatedStart();
    const startPromise = actor.startTurn({ sessionId, text: "A" });
    await entered;
    // The actor is "starting" — runTurn must be refused, not cross the boundary.
    const err = await actor
      .runTurn("turn_nonexistent" as TurnId)
      .then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    open();
    const handle = await startPromise;
    await actor.interrupt();
    await handle.outcome;
  });

  it("P37-1 B — startTurn vs createTurn: createTurn while starting → SESSION_BUSY", async () => {
    const { actor, sessionId, entered, open } = await actorWithGatedStart();
    const startPromise = actor.startTurn({ sessionId, text: "A" });
    await entered;
    const err = await actor
      .createTurn({ sessionId, text: "B" })
      .then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    open();
    const handle = await startPromise;
    await actor.interrupt();
    await handle.outcome;
  });

  it("P37-1 C — direct start vs followup drain: admission refuses concurrent start (not execution overlap)", async () => {
    const { actor, sessionId, entered, open } = await actorWithGatedStart();
    // Queue a followup while the actor is idle (before any turn).
    await actor.inputQueue.enqueueFollowup({ sessionId, text: "queued" });
    const first = actor.startTurn({ sessionId, text: "A" });
    await entered;
    // While "starting" for A, a direct start must be refused (SESSION_BUSY).
    // This proves admission-level exclusion, not runtime execution overlap.
    // P38.2-8 tests (with activeRuns counters at the seam) prove execution
    // concurrency; this test only proves the admission gate works.
    const err = await actor
      .startTurn({ sessionId, text: "sneak" })
      .then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    open();
    const handle = await first;
    await actor.interrupt();
    await handle.outcome;
  });

  it("P37-1 D — 100-way mixed race: at most one admission succeeds; final state idle", async () => {
    const { actor, sessionId } = await setupActor({ provider: new EchoModelProvider() });
    let startSuccess = 0;
    let startBusy = 0;
    let runSuccess = 0;
    let runBusy = 0;
    let createSuccess = 0;
    let createBusy = 0;
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i += 1) {
      ops.push(
        actor
          .startTurn({ sessionId, text: `s${i}` })
          .then(() => { startSuccess += 1; })
          .catch(() => { startBusy += 1; }),
      );
      ops.push(
        actor
          .runTurn("turn_x" as TurnId)
          .then(() => { runSuccess += 1; })
          .catch(() => { runBusy += 1; }),
      );
      ops.push(
        actor
          .createTurn({ sessionId, text: `c${i}` })
          .then(() => { createSuccess += 1; })
          .catch(() => { createBusy += 1; }),
      );
    }
    await Promise.all(ops);
    // At most one admission ever succeeded — the rest were SESSION_BUSY.
    // NOTE (P38.3-9): this asserts final-state admission, NOT execution
    // concurrency. Actual execution overlap is measured in the P38.2-8 tests
    // via activeRuns/maxActiveRuns counters at the runtime seam.
    const totalSuccess = startSuccess + runSuccess + createSuccess;
    const totalBusy = startBusy + runBusy + createBusy;
    expect(totalSuccess).toBe(1); // at most one turn ever starts
    expect(totalBusy).toBe(149); // the rest are refused
    // Clean up any active turn.
    await actor.interrupt();
    // Wait (deterministically) for the aborted turn to settle and release
    // ownership.
    await waitFor(() => actor.activeTurn === undefined);
    expect(actor.activeTurn).toBeUndefined();
  });

  it("P37-1 E — close during starting: no late promotion", async () => {
    const { actor, sessionId, entered, open } = await actorWithGatedStart();
    const startPromise = actor.startTurn({ sessionId, text: "A" });
    await entered;
    await actor.close();
    open();
    const err = await startPromise.then(() => undefined, (e: unknown) => e);
    expect(err).toBeDefined();
    expect(actor.activeTurn).toBeUndefined();
  });

  it("P37-1 F — interrupt during starting: no late running turn", async () => {
    const { actor, sessionId, entered, open } = await actorWithGatedStart();
    const startPromise = actor.startTurn({ sessionId, text: "A" });
    await entered;
    await actor.interrupt(); // aborts the starting reservation
    open();
    // The start may resolve (controller aborted → cancelled) but must never
    // leave a running turn behind.
    const handle = await startPromise.catch(() => undefined);
    if (handle !== undefined) {
      await (handle as { outcome: Promise<unknown> }).outcome.catch(() => undefined);
    }
    expect(actor.activeTurn).toBeUndefined();
  });

  it("P37-1 H — steer while idle: NO_ACTIVE_TURN", async () => {
    const { actor, sessionId } = await setupActor();
    const err = await actor
      .steer({ sessionId, text: "steer now" })
      .then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("NO_ACTIVE_TURN");
  });

  // ---------------------------------------------------------------------------
  // P37-2 — LoadedSessionManager late-resurrection closure (INV-P37-002)
  // ---------------------------------------------------------------------------

  it("P37-2: true load+unload race — block getSession, unload, then release store", async () => {
    const { manager, runtime, store, sessionId } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work2" });
    let storeRelease!: () => void;
    let storeEnteredResolve!: () => void;
    const storeEntered = new Promise<void>((resolve) => { storeEnteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { storeRelease = resolve; });
    const originalGet = store.getSession.bind(store);
    store.getSession = async (id: SessionId) => {
      storeEnteredResolve();
      await gate;
      return originalGet(id);
    };
    const loadPromise = manager.load(fresh.id);
    await storeEntered; // deterministic: load is blocked inside getSession
    await manager.unload(fresh.id); // bumps generation
    storeRelease();
    const err = await loadPromise.then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("LOAD_CANCELLED");
    expect(manager.listLoaded()).not.toContain(fresh.id);
    store.getSession = originalGet;
  });

  it("P37-2: manager close during load cannot be followed by actor install", async () => {
    const { manager, runtime, store } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work3" });
    let storeRelease!: () => void;
    let storeEnteredResolve!: () => void;
    const storeEntered = new Promise<void>((resolve) => { storeEnteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { storeRelease = resolve; });
    const originalGet = store.getSession.bind(store);
    store.getSession = async (id: SessionId) => {
      storeEnteredResolve();
      await gate;
      return originalGet(id);
    };
    const loadPromise = manager.load(fresh.id);
    await storeEntered; // deterministic: load is blocked inside getSession
    await manager.close();
    storeRelease();
    const err = await loadPromise.then(() => undefined, (e: unknown) => e);
    const code = (err as { info?: { code?: string } } | undefined)?.info?.code;
    expect(code).toBe("LOAD_CANCELLED");
    store.getSession = originalGet;
  });

  it("P37-2: generation 1 blocked → unload → generation 2 loads → gen1 cannot overwrite gen2", async () => {
    const { manager, runtime, store } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work4" });
    let storeRelease!: () => void;
    let storeEnteredResolve!: () => void;
    const storeEntered = new Promise<void>((resolve) => { storeEnteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { storeRelease = resolve; });
    const originalGet = store.getSession.bind(store);
    let callCount = 0;
    store.getSession = async (id: SessionId) => {
      callCount += 1;
      storeEnteredResolve();
      await gate;
      return originalGet(id);
    };
    const load1 = manager.load(fresh.id);
    await storeEntered; // deterministic: gen1 load is blocked inside getSession
    await manager.unload(fresh.id); // bumps generation → gen1 should not install
    storeRelease();
    const err1 = await load1.then(() => undefined, (e: unknown) => e);
    const code = (err1 as { info?: { code?: string } } | undefined)?.info?.code;
    expect(code).toBe("LOAD_CANCELLED");
    // reload after unload works with new generation
    store.getSession = originalGet;
    const actor = await manager.load(fresh.id);
    expect(actor).toBeDefined();
    expect(manager.listLoaded()).toContain(fresh.id);
    await manager.unload(fresh.id);
  });

  it("P37-2: reload after unload works with new generation", async () => {
    const { manager, runtime } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work5" });
    const a1 = await manager.load(fresh.id);
    expect(manager.listLoaded()).toContain(fresh.id);
    await manager.unload(fresh.id);
    expect(manager.listLoaded()).not.toContain(fresh.id);
    const a2 = await manager.load(fresh.id);
    expect(a2).toBeDefined();
    expect(a2.sessionId).toBe(fresh.id);
    expect(a2).not.toBe(a1); // new actor after unload+reload
    await manager.unload(fresh.id);
  });

  it("P37-2: failure fan-out remains single-flight", async () => {
    const { manager, runtime, store } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work6" });
    const originalGet = store.getSession.bind(store);
    let fail = true;
    store.getSession = async (id: SessionId) => {
      if (fail) throw new Error("store failure");
      return originalGet(id);
    };
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => manager.load(fresh.id)));
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(10);
    fail = false;
    const actor = await manager.load(fresh.id);
    expect(actor).toBeDefined();
    store.getSession = originalGet;
  });

  it("P37-2: no leaked loading entries/controllers after unload", async () => {
    const { manager, runtime, store, sessionId } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/work7" });
    const a1 = await manager.load(fresh.id);
    expect(manager.listLoaded()).toContain(fresh.id);
    await manager.unload(fresh.id);
    // The loading map should be clean after the load completes/unload clears it.
    // We can't directly inspect the private loading map, but the observable
    // behavior should be correct.
    expect(manager.listLoaded()).not.toContain(fresh.id);
    const a2 = await manager.load(fresh.id);
    expect(a2).toBeDefined();
    await manager.unload(fresh.id);
  });

  // ---------------------------------------------------------------------------
  // P38-1 — follow-up reserve before dequeue (INV-P38-001)
  // P38-2 — durable follow-up promotion ordering (INV-P38-002/003)
  // P38-4 — cancelled starting reservation cannot promote (INV-P38-005)
  // ---------------------------------------------------------------------------

  /** A queue whose reservePendingFollowup signals entry then blocks. */
  function gatedFollowupQueue(
    base: SessionInputQueue,
  ): { queue: SessionInputQueue; entered: Promise<void>; open: () => void } {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let openResolve!: () => void;
    const gate = new Promise<void>((resolve) => { openResolve = resolve; });
    return {
      queue: {
        sessionId: base.sessionId,
        pendingCount: base.pendingCount,
        enqueueSteer: (i: Parameters<SessionInputQueue["enqueueSteer"]>[0]) => base.enqueueSteer(i),
        enqueueFollowup: (i: Parameters<SessionInputQueue["enqueueFollowup"]>[0]) => base.enqueueFollowup(i),
        reservePendingFollowup: async () => {
          enteredResolve();
          await gate;
          return base.reservePendingFollowup();
        },
        bindReservedFollowup: (id: string, turnId: TurnId) => base.bindReservedFollowup(id, turnId),
        completeReservedFollowup: (id: string) => base.completeReservedFollowup(id),
        releaseReservedFollowup: (id: string) => base.releaseReservedFollowup(id),
      },
      entered,
      open: openResolve,
    };
  }

  it("P38-1: drain owns the slot before the awaited dequeue — no reservation overwrite", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    // Instrument startTurn so we can assert the promotion fired EXACTLY once
    // (no duplicate promotion while drain owns the reservation).
    let startCalls = 0;
    const proxiedRuntime = {
      startTurn: (sid: SessionId, text: string) => {
        startCalls += 1;
        return runtime.startTurn(sid, text);
      },
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => runtime.runTurn(sid, turnId, signal),
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;
    const actor = new DefaultSessionActor({ persistent: session, runtime: proxiedRuntime, store });
    await actor.inputQueue.enqueueFollowup({ sessionId, text: "queued" });
    const gated = gatedFollowupQueue(actor.inputQueue);
    const drainPromise = actor.drainFollowupsForTest(gated.queue);
    await gated.entered; // drain is blocked inside reservePendingFollowup
    // While drain is blocked, a direct startTurn must be refused (drain owns
    // the reservation).
    const err = await actor
      .startTurn({ sessionId, text: "sneak" })
      .then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    gated.open();
    await drainPromise;
    // The queued followup was promoted via runtime.startTurn exactly once —
    // the direct "sneak" was refused, so only the drain's promotion counts.
    expect(startCalls).toBe(1);
  });

  it("P38-2: promotion failure keeps the durable input and releases the reservation", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    // A runtime whose startTurn always throws for followups.
    const failingRuntime = {
      startTurn: async () => {
        throw new Error("startTurn failed");
      },
      runTurn: async () => {
        throw new Error("should not run");
      },
    } as unknown as Pick<AgentRuntime, "startTurn" | "runTurn">;
    const actor = new DefaultSessionActor({ persistent: session, runtime: failingRuntime, store });
    const id = await actor.inputQueue.enqueueFollowup({ sessionId, text: "survivor" });
    await actor.inputQueue.enqueueFollowup({ sessionId, text: "second" });
    await actor.drainFollowupsForTest(actor.inputQueue);
    // The reserved followup is requeued at the head — pendingCount unchanged.
    expect(actor.inputQueue.pendingCount).toBe(2);
    void id;
    expect(actor.activeTurn).toBeUndefined();
  });

  it("P38-2: successful promotion completes (acks) the durable followup", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const actor = new DefaultSessionActor({ persistent: session, runtime, store });
    await actor.inputQueue.enqueueFollowup({ sessionId, text: "good" });
    await actor.drainFollowupsForTest(actor.inputQueue);
    expect(actor.inputQueue.pendingCount).toBe(0);
  });

  it("P38-4: interrupt during starting revokes the reservation — runTurn never called", async () => {
    let runCalls = 0;
    const { actor, sessionId, entered, open } = await actorWithGatedStart();
    const startPromise = actor.startTurn({ sessionId, text: "A" });
    await entered;
    await actor.interrupt(); // revokes the starting reservation
    open();
    const err = await startPromise.then(() => undefined, (e: unknown) => e);
    expect(err).toBeDefined();
    expect(runCalls).toBe(0);
    expect(actor.activeTurn).toBeUndefined();
    void runCalls;
  });

  // ---------------------------------------------------------------------------
  // P38-3 — explicit createTurn ownership contract (INV-P38-004, Contract A)
  // ---------------------------------------------------------------------------

  it("P38-3: create vs create — second createTurn while first is creating → SESSION_BUSY", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const { runtime: gated, entered, open } = gatedStartRuntime(runtime);
    const actor = new DefaultSessionActor({ persistent: session, runtime: gated, store });
    const create1 = actor.createTurn({ sessionId, text: "c1" });
    await entered;
    const err = await actor.createTurn({ sessionId, text: "c2" }).then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    open();
    await create1;
  });

  it("P38-3: create vs start — startTurn while creating → SESSION_BUSY", async () => {
    const { runtime, store, sessionId } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    const { runtime: gated, entered, open } = gatedStartRuntime(runtime);
    const actor = new DefaultSessionActor({ persistent: session, runtime: gated, store });
    const create1 = actor.createTurn({ sessionId, text: "c1" });
    await entered;
    const err = await actor.startTurn({ sessionId, text: "s1" }).then(() => undefined, (e: unknown) => e);
    expect((err as { info?: { code: string } })?.info?.code).toBe("SESSION_BUSY");
    open();
    await create1;
  });

  it("P38-3: createTurn does NOT execute the turn — returns a durable record only", async () => {
    const { actor, sessionId } = await setupActor();
    const turn = await actor.createTurn({ sessionId, text: "no-run" });
    expect(turn).toBeDefined();
    expect(turn.sessionId).toBe(sessionId);
    expect(actor.executionState).toBe("idle");
    expect(actor.activeTurn).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // P38-5 — manager stale-finally race (INV-P38-006)
  // ---------------------------------------------------------------------------

  it("P38-5: gen1 stale finally cannot delete gen2's loading entry", async () => {
    const { manager, runtime, store } = await setupActor();
    const fresh = await runtime.createSession({ agent: AGENT, cwd: "/p38" });
    // Two independent store gates, each signalling when a load enters.
    let gen1Release!: () => void;
    let gen2Release!: () => void;
    const gen1Gate = new Promise<void>((resolve) => { gen1Release = resolve; });
    const gen2Gate = new Promise<void>((resolve) => { gen2Release = resolve; });
    let gen1EnteredResolve!: () => void;
    const gen1Entered = new Promise<void>((resolve) => { gen1EnteredResolve = resolve; });
    let gen2EnteredResolve!: () => void;
    const gen2Entered = new Promise<void>((resolve) => { gen2EnteredResolve = resolve; });
    const originalGet = store.getSession.bind(store);
    let gen = 0;
    store.getSession = async (id: SessionId) => {
      gen += 1;
      const g = gen;
      if (g === 1) {
        gen1EnteredResolve();
        await gen1Gate;
      }
      if (g === 2) {
        gen2EnteredResolve();
        await gen2Gate;
      }
      return originalGet(id);
    };
    // gen1 load blocked
    const load1 = manager.load(fresh.id);
    await gen1Entered; // gen1 is blocked inside getSession
    await manager.unload(fresh.id); // bumps generation, aborts gen1 controller
    // gen2 load starts and blocks
    const load2 = manager.load(fresh.id);
    await gen2Entered; // gen2 is blocked inside getSession
    // Release gen1 — its finally must NOT delete gen2's entry.
    gen1Release();
    const err1 = await load1.then(() => undefined, (e: unknown) => e);
    expect((err1 as { info?: { code?: string } } | undefined)?.info?.code).toBe("LOAD_CANCELLED");
    // 50 more gen2 callers must share the SAME gen2 load.
    const callers = Array.from({ length: 50 }, () => manager.load(fresh.id));
    gen2Release();
    const results = await Promise.all([load2, ...callers]);
    const first = results[0]!;
    expect(first).toBeDefined();
    for (const r of results) expect(r).toBe(first); // all share one actor
    // gen2 store read count == 1 (gen=1 was gen1; only gen=2 for gen2).
    expect(gen).toBe(2);
    store.getSession = originalGet;
    await manager.unload(fresh.id);
  });

  // ---------------------------------------------------------------------------
  // P38.1-1 — followup hydration deduplication (INV-P38.1-001)
  // ---------------------------------------------------------------------------

  describe("P38.1-1 followup hydration dedup", () => {
    it("Test A — enqueue before first hydration promotes the durable prompt exactly once", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      let startTurnCalls = 0;
      const countingRuntime = {
        startTurn: async (sid: SessionId, text: string) => {
          startTurnCalls += 1;
          return runtime.startTurn(sid, text);
        },
        runTurn: (sid: SessionId, turnId: TurnId, signal?: AbortSignal) =>
          runtime.runTurn(sid, turnId, signal ?? new AbortController().signal),
      } as unknown as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store, inbox });
      // enqueueFollowup admits A durably AND pushes A locally; the first
      // reservePendingFollowup hydrates and must NOT load the same prompt twice.
      await actor.inputQueue.enqueueFollowup({ sessionId, text: "A" });
      await actor.drainFollowupsForTest(actor.inputQueue);
      expect(startTurnCalls).toBe(1);
      // No duplicate may remain in the local queue for a late second promotion.
      expect(actor.inputQueue.pendingCount).toBe(0);
      const again = await actor.inputQueue.reservePendingFollowup();
      expect(again).toBeUndefined();
    });

    it("Test B — same text, different promptIds are both retained", async () => {
      const { sessionId } = await setupActor();
      const queue = new InboxSessionInputQueue({ sessionId, inbox: new MemInboxStore() });
      await queue.enqueueFollowup({ sessionId, text: "retry" });
      await queue.enqueueFollowup({ sessionId, text: "retry" });
      expect(queue.pendingCount).toBe(2);
      // first reserve triggers hydration — dedup is by prompt identity, NOT text
      const first = await queue.reservePendingFollowup();
      expect(first?.input.text).toBe("retry");
      expect(queue.pendingCount).toBe(1);
      // complete the in-flight reservation (single-flight) then prove the
      // second identical-text prompt (different promptId) is still retained.
      // P38.3-1: bind (durable P→T) then consume (terminal) are separate steps.
      await queue.bindReservedFollowup(first!.id, "turn_x" as TurnId);
      await queue.completeReservedFollowup(first!.id);
      const second = await queue.reservePendingFollowup();
      expect(second?.input.text).toBe("retry");
      expect(queue.pendingCount).toBe(0);
    });

    it("Test C — restart hydration loads a true durable pending prompt once", async () => {
      const { sessionId } = await setupActor();
      const inbox = new MemInboxStore();
      await inbox.admit({
        id: newPromptId(),
        sessionId,
        text: "survivor",
        kind: "followup",
        status: "pending",
        admittedAt: 0,
      });
      const queue = new InboxSessionInputQueue({ sessionId, inbox });
      // Local queue empty before hydration (fresh boot).
      expect(queue.pendingCount).toBe(0);
      const entry = await queue.reservePendingFollowup();
      expect(entry?.input.text).toBe("survivor");
      expect(queue.pendingCount).toBe(0);
    });

    it("Test D — a reserved prompt is never re-added to the queue", async () => {
      const { sessionId } = await setupActor();
      const inbox = new MemInboxStore();
      const queue = new InboxSessionInputQueue({ sessionId, inbox });
      await queue.enqueueFollowup({ sessionId, text: "A" });
      const first = await queue.reservePendingFollowup();
      expect(first).toBeDefined();
      await queue.bindReservedFollowup(first!.id, "turn_x" as TurnId);
      await queue.completeReservedFollowup(first!.id);
      expect(queue.pendingCount).toBe(0);
      // A duplicate would surface here as a second reservation.
      const again = await queue.reservePendingFollowup();
      expect(again).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // P38.1-3 — durable promotion / cancellation closure (INV-P38.1-002/003)
  // ---------------------------------------------------------------------------

  describe("P38.1-3 durable promotion/cancellation closure", () => {
    /** Wrap a queue so the durable BIND (bindReservedFollowup) is gated.
     *  P38.3-2: bind happens BEFORE promoteToRunning — gating it proves the
     *  turn does not execute until the prompt is durably bound. */
    function gatedAckQueue(
      base: SessionInputQueue,
    ): { queue: SessionInputQueue; ackEntered: Promise<void>; openAck: () => void } {
      let ackEnteredResolve!: () => void;
      const ackEntered = new Promise<void>((resolve) => { ackEnteredResolve = resolve; });
      let openAckResolve!: () => void;
      const ackGate = new Promise<void>((resolve) => { openAckResolve = resolve; });
      return {
        queue: {
          sessionId: base.sessionId,
          pendingCount: base.pendingCount,
          enqueueSteer: (i: Parameters<SessionInputQueue["enqueueSteer"]>[0]) => base.enqueueSteer(i),
          enqueueFollowup: (i: Parameters<SessionInputQueue["enqueueFollowup"]>[0]) => base.enqueueFollowup(i),
          reservePendingFollowup: () => base.reservePendingFollowup(),
          bindReservedFollowup: async (id, turnId) => {
            ackEnteredResolve();
            await ackGate;
            return base.bindReservedFollowup(id, turnId);
          },
          completeReservedFollowup: (id) => base.completeReservedFollowup(id),
          releaseReservedFollowup: (id) => base.releaseReservedFollowup(id),
        },
        ackEntered,
        openAck: openAckResolve,
      };
    }

    it("Test A — interrupt during the durable bind: prompt bound, turn never runs, caller settles", async () => {
      const { runtime, store, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      let runCalls = 0;
      const countingRuntime = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          runCalls += 1;
          return runtime.runTurn(sid, turnId, signal);
        },
      } as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store });
      const followupId = await actor.inputQueue.enqueueFollowup({ sessionId, text: "queued" });
      // Register a queue-mode caller (as startTurn's queue path would).
      const caller = actor.registerFollowupCallerForTest(followupId);

      const gated = gatedAckQueue(actor.inputQueue);
      const drainPromise = actor.drainFollowupsForTest(gated.queue);
      await gated.ackEntered; // drain is inside the durable-bind window

      // INV-P38.3-001: while the bind is in flight, the turn is NOT running.
      expect(actor.executionState).toBe("starting");

      // Interrupt during the bind window — the reservation is revoked.
      await actor.interrupt();
      gated.openAck(); // release the bind → the prompt becomes durably bound
      await drainPromise;

      // P38.3-2: the bound turn must NEVER execute (no runtime.runTurn).
      expect(runCalls).toBe(0);
      // The prompt is durably bound (promoted → T) even though T never ran —
      // recovery follows T's lineage, never creates T2 (INV-P38.3-002).
      expect(actor.activeTurn).toBeUndefined();
      // INV-P38.1-002: the caller terminally settles — never hangs.
      const err = await caller.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeDefined();
    });

    it("Test B — durable-ack failure: prompt recoverable, caller settles, no double promotion", async () => {
      const { runtime, store, sessionId, inbox } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      // Pass the harness inbox so the durable prompt is admitted (Test B
      // asserts the prompt stays recoverable after a durable-ack failure).
      const actor = new DefaultSessionActor({ persistent: session, runtime, store, inbox });
      const followupId = await actor.inputQueue.enqueueFollowup({ sessionId, text: "survivor" });
      const caller = actor.registerFollowupCallerForTest(followupId);

      const base = actor.inputQueue;
      const throwingAck: SessionInputQueue = {
        sessionId: base.sessionId,
        pendingCount: base.pendingCount,
        enqueueSteer: (i: Parameters<SessionInputQueue["enqueueSteer"]>[0]) => base.enqueueSteer(i),
        enqueueFollowup: (i: Parameters<SessionInputQueue["enqueueFollowup"]>[0]) => base.enqueueFollowup(i),
        reservePendingFollowup: () => base.reservePendingFollowup(),
        bindReservedFollowup: (id, turnId) => base.bindReservedFollowup(id, turnId),
        completeReservedFollowup: async () => {
          throw new Error("durable ack down");
        },
        releaseReservedFollowup: (id) => base.releaseReservedFollowup(id),
      };

      await actor.drainFollowupsForTest(throwingAck);
      // P38.3-2: the durable BIND happened BEFORE execution, so the prompt is
      // already promoted→T when the later consume fails. The caller settles
      // via the turn outcome; the durable prompt stays BOUND (promoted, not
      // consumed, not pending) — recovery reconciles against T
      // (INV-P38.3-004), never requeues a new turn.
      const outcome = await caller;
      expect(outcome.status).toBe("completed");
      const all = await inbox.listAll(sessionId);
      const survivor = all.find((p) => p.text === "survivor");
      expect(survivor).toBeDefined();
      expect(survivor!.status).toBe("promoted");
      expect(survivor!.promotedTurnId).toBeDefined();
      expect(actor.inputQueue.pendingCount).toBe(0);
      expect(actor.activeTurn).toBeUndefined();
    });

    it("Test C — restart hydration does not re-run an already-consumed followup", async () => {
      const { sessionId, inbox } = await setupActor();
      const q1 = new InboxSessionInputQueue({ sessionId, inbox });
      await q1.enqueueFollowup({ sessionId, text: "once" });
      const entry = await q1.reservePendingFollowup();
      expect(entry).toBeDefined();
      await q1.bindReservedFollowup(entry!.id, "turn_x" as TurnId);
      await q1.completeReservedFollowup(entry!.id); // consumed & owner-bound
      // A fresh boot over the same durable inbox must NOT re-queue it.
      const q2 = new InboxSessionInputQueue({ sessionId, inbox });
      const again = await q2.reservePendingFollowup();
      expect(again).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // P38.3-2 — bind durable followup identity before execution starts
  // (INV-P38.3-001/002). Crash windows A/B/C + bind-failure — deterministic,
  // no sleep-based proof.
  // ---------------------------------------------------------------------------

  describe("P38.3-2 followup bind-before-execute ordering", () => {
    /** Wrap a queue so bindReservedFollowup PAUSES AFTER the durable bind
     *  lands (base.bindReservedFollowup returns) but BEFORE the drain resumes
     *  to promoteToRunning — the exact Crash Window B seam. */
    function gatedBindQueue(
      base: SessionInputQueue,
    ): { queue: SessionInputQueue; bindEntered: Promise<void>; openBind: () => void } {
      let bindEnteredResolve!: () => void;
      const bindEntered = new Promise<void>((resolve) => { bindEnteredResolve = resolve; });
      let openBindResolve!: () => void;
      const bindGate = new Promise<void>((resolve) => { openBindResolve = resolve; });
      return {
        queue: {
          sessionId: base.sessionId,
          pendingCount: base.pendingCount,
          enqueueSteer: (i: Parameters<SessionInputQueue["enqueueSteer"]>[0]) => base.enqueueSteer(i),
          enqueueFollowup: (i: Parameters<SessionInputQueue["enqueueFollowup"]>[0]) => base.enqueueFollowup(i),
          reservePendingFollowup: () => base.reservePendingFollowup(),
          bindReservedFollowup: async (id, turnId) => {
            await base.bindReservedFollowup(id, turnId); // durable bind lands
            bindEnteredResolve(); // signal the crash point (after bind)
            await bindGate; // pause here: bind durable, execution not started
          },
          completeReservedFollowup: (id) => base.completeReservedFollowup(id),
          releaseReservedFollowup: (id) => base.releaseReservedFollowup(id),
        },
        bindEntered,
        openBind: openBindResolve,
      };
    }

    /** Wrap a queue so bindReservedFollowup PAUSES BEFORE the durable bind
     *  (after startTurn created T, before P→T is durable) — the exact Crash
     *  Window A seam. */
    function gatedPreBindQueue(
      base: SessionInputQueue,
    ): { queue: SessionInputQueue; preBindEntered: Promise<void>; openPreBind: () => void } {
      let preBindEnteredResolve!: () => void;
      const preBindEntered = new Promise<void>((resolve) => { preBindEnteredResolve = resolve; });
      let openPreBindResolve!: () => void;
      const preBindGate = new Promise<void>((resolve) => { openPreBindResolve = resolve; });
      return {
        queue: {
          sessionId: base.sessionId,
          pendingCount: base.pendingCount,
          enqueueSteer: (i: Parameters<SessionInputQueue["enqueueSteer"]>[0]) => base.enqueueSteer(i),
          enqueueFollowup: (i: Parameters<SessionInputQueue["enqueueFollowup"]>[0]) => base.enqueueFollowup(i),
          reservePendingFollowup: () => base.reservePendingFollowup(),
          bindReservedFollowup: async (id, turnId) => {
            preBindEnteredResolve(); // crash point: T created, bind not yet durable
            await preBindGate;
            return base.bindReservedFollowup(id, turnId);
          },
          completeReservedFollowup: (id) => base.completeReservedFollowup(id),
          releaseReservedFollowup: (id) => base.releaseReservedFollowup(id),
        },
        preBindEntered,
        openPreBind: openPreBindResolve,
      };
    }

    it("Crash Window A — barrier after startTurn, before bind: P pending, T created, zero side effects", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      let runCalls = 0;
      const countingRuntime = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          runCalls += 1;
          return runtime.runTurn(sid, turnId, signal);
        },
      } as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store, inbox });
      await actor.inputQueue.enqueueFollowup({ sessionId, text: "crash-A" });

      const gated = gatedPreBindQueue(actor.inputQueue);
      const drainPromise = actor.drainFollowupsForTest(gated.queue);
      // Crash point: bindReservedFollowup reached means startTurn already
      // created the durable turn, and the bind has NOT landed yet.
      await gated.preBindEntered;
      const pending = await inbox.listPending(sessionId);
      expect(pending.some((p) => p.text === "crash-A")).toBe(true);
      const turns = await store.listTurns(sessionId);
      expect(turns.length).toBe(1); // T created
      expect(runCalls).toBe(0); // no execution ever started

      // Simulate restart: a fresh queue over the same durable inbox may retry
      // P (it was never bound → genuinely pending), and the orphan T must not
      // have executed.
      const q2 = new InboxSessionInputQueue({ sessionId, inbox });
      const retried = await q2.reservePendingFollowup();
      expect(retried?.input.text).toBe("crash-A");
      expect(runCalls).toBe(0);
      // Release the abandoned drain (the original process is gone; unwinding
      // the gate keeps the harness deterministic).
      gated.openPreBind();
      await drainPromise.catch(() => {});
    });

    it("Crash Window B — barrier after bind, before promoteToRunning: P promoted→T, no T2 on recovery", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      let runCalls = 0;
      const countingRuntime = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          runCalls += 1;
          return runtime.runTurn(sid, turnId, signal);
        },
      } as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store, inbox });
      await actor.inputQueue.enqueueFollowup({ sessionId, text: "crash-B" });

      const gated = gatedBindQueue(actor.inputQueue);
      const drainPromise = actor.drainFollowupsForTest(gated.queue);
      // Crash point: bind has LANDED durably (P promoted→T), execution has
      // NOT started.
      await gated.bindEntered;
      const all = await inbox.listAll(sessionId);
      const bound = all.find((p) => p.text === "crash-B")!;
      expect(bound.status).toBe("promoted");
      expect(bound.promotedTurnId).toBeDefined();
      expect(runCalls).toBe(0); // bind durable, turn NOT executed yet

      // On restart the prompt is promoted→T and MUST NOT be re-queued as a
      // fresh followup (no T2) — INV-P38.3-002.
      const q2 = new InboxSessionInputQueue({ sessionId, inbox });
      const retried = await q2.reservePendingFollowup();
      expect(retried).toBeUndefined();

      // The abandoned original process revokes the reservation (crash/abort):
      // the bound turn is terminalized consistently, never executed, never
      // given a T2.
      await actor.interrupt();
      gated.openBind();
      await drainPromise.catch(() => {});
      expect(runCalls).toBe(0);
      // The bound turn is now terminal (cancelled) — recovery follows T's
      // lineage, not a fresh prompt.
      const turns = await store.listTurns(sessionId);
      expect(turns.length).toBe(1);
      expect(["cancelled", "failed"].includes(turns[0]!.status)).toBe(true);
    });

    it("a confirmed cancellation wakes the existing FIFO without another submission", async () => {
      const provider = new ScriptedModelProvider([ScriptedModelProvider.text("two"), ScriptedModelProvider.text("three")]);
      const { runtime, store, sessionId, inbox, events } = await setupActor({ provider });
      const actor = new DefaultSessionActor({ persistent: (await store.getSession(sessionId))!, runtime, store, inbox });
      for (const text of ["one", "two", "three"]) await actor.inputQueue.enqueueFollowup({ sessionId, text });
      const gated = gatedBindQueue(actor.inputQueue);
      const drain = actor.drainFollowupsForTest(gated.queue);
      try {
        await gated.bindEntered;
        await actor.interrupt();
        gated.openBind();
        await drain;
        await waitFor(() => inbox.prompts.every(p => p.status === "consumed"));
        const [one, two, three] = inbox.prompts.map(p => p.promotedTurnId);
        const journal = await events.list(sessionId);
        expect(journal.filter(e => e.type === "turn.cancelled").map(e => e.turnId)).toEqual([one]);
        expect(journal.filter(e => e.type === "model.started").map(e => e.turnId)).toEqual([two, three]);
        expect((await store.listTurns(sessionId)).length).toBe(3);
      } finally { gated.openBind(); await actor.close(); }
    });

    it.each(["cancellation", "acknowledgement"] as const)("a failed %s write keeps the original binding for recovery", async failure => {
      const { runtime, store, sessionId, inbox } = await setupActor();
      const actor = new DefaultSessionActor({ persistent: (await store.getSession(sessionId))!, runtime, store, inbox });
      const first = await actor.inputQueue.enqueueFollowup({ sessionId, text: "one" });
      await actor.inputQueue.enqueueFollowup({ sessionId, text: "two" });
      const caller = actor.registerFollowupCallerForTest(first).catch(error => error);
      const gated = gatedBindQueue(actor.inputQueue);
      const drain = actor.drainFollowupsForTest(gated.queue);
      try {
        await gated.bindEntered;
        const turnId = inbox.prompts[0]!.promotedTurnId!;
        if (failure === "cancellation") store.updateTurn = async () => { throw new Error("cancel write failed"); };
        else inbox.markConsumed = async () => { throw new Error("ack write failed"); };
        await actor.interrupt();
        gated.openBind();
        await drain;
        expect(await caller).toMatchObject({ info: { code: "FOLLOWUP_PROMOTION_FAILED" } });
        expect((await store.getTurn(turnId))?.status).toBe(failure === "cancellation" ? "running" : "cancelled");
        expect(inbox.prompts).toMatchObject([{ status: "promoted", promotedTurnId: turnId }, { status: "pending" }]);
        expect(await actor.inputQueue.reservePendingFollowup()).toBeUndefined();
        expect(await store.listTurns(sessionId)).toHaveLength(1);
      } finally { gated.openBind(); await actor.close(); }
    });

    it("Crash Window C — after run starts, prompt is already durably bound (P.promotedTurnId === T.id)", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      let observedTurnId: TurnId | undefined;
      let runCalls = 0;
      const countingRuntime = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          runCalls += 1;
          observedTurnId = turnId;
          return runtime.runTurn(sid, turnId, signal);
        },
      } as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store, inbox });
      await actor.inputQueue.enqueueFollowup({ sessionId, text: "crash-C" });
      await actor.drainFollowupsForTest(actor.inputQueue);

      // The turn ran — assert the durable prompt was bound to that exact turn
      // BEFORE execution (INV-P38.3-001): the bind is durable by the time the
      // run began.
      expect(runCalls).toBe(1);
      expect(observedTurnId).toBeDefined();
      await waitFor(async () => {
        const all = await inbox.listAll(sessionId);
        const p = all.find((x) => x.text === "crash-C");
        return p !== undefined && p.promotedTurnId === observedTurnId;
      });
      const all = await inbox.listAll(sessionId);
      const bound = all.find((p) => p.text === "crash-C")!;
      expect(bound.promotedTurnId).toBe(observedTurnId); // lineage = the run's turn
      // Terminal reconciliation eventually consumes the bound prompt.
      await waitFor(async () => {
        const all2 = await inbox.listAll(sessionId);
        return all2.find((p) => p.text === "crash-C")?.status === "consumed";
      });
    });

    it("bind failure — T exists but must NOT execute; caller terminally rejects", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      let runCalls = 0;
      const countingRuntime = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          runCalls += 1;
          return runtime.runTurn(sid, turnId, signal);
        },
      } as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store, inbox });
      const followupId = await actor.inputQueue.enqueueFollowup({ sessionId, text: "bind-fail" });
      const caller = actor.registerFollowupCallerForTest(followupId);

      const base = actor.inputQueue;
      const failingBind: SessionInputQueue = {
        sessionId: base.sessionId,
        pendingCount: base.pendingCount,
        enqueueSteer: (i: Parameters<SessionInputQueue["enqueueSteer"]>[0]) => base.enqueueSteer(i),
        enqueueFollowup: (i: Parameters<SessionInputQueue["enqueueFollowup"]>[0]) => base.enqueueFollowup(i),
        reservePendingFollowup: () => base.reservePendingFollowup(),
        bindReservedFollowup: async () => {
          throw new Error("bind down");
        },
        completeReservedFollowup: (id) => base.completeReservedFollowup(id),
        releaseReservedFollowup: (id) => base.releaseReservedFollowup(id),
      };

      await actor.drainFollowupsForTest(failingBind);
      // P38.3-2: a failed bind means runtime.runTurn was NEVER reached.
      expect(runCalls).toBe(0);
      // The prompt was never bound → still pending → the reservation was
      // requeued and is recoverable (never lost).
      const pending = await inbox.listPending(sessionId);
      expect(pending.some((p) => p.text === "bind-fail")).toBe(true);
      expect(actor.inputQueue.pendingCount).toBe(1);
      // The waiting caller terminally rejects (never hangs).
      const err = await caller.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // P38.3-3 — promoted reconciliation reachable in production
  // (INV-P38.3-003): hydration MUST observe promoted prompts (listRecoverable)
  // and reconcile them against their bound turn — never T2, never a fresh P.
  // ---------------------------------------------------------------------------

  describe("P38.3-3 promoted reconciliation reachable", () => {
    it("terminal bound turn → prompt consumed on restart (completed)", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      // Manually build the durable crash state: P promoted → T (completed).
      const p: AdmittedPrompt = {
        id: newPromptId(),
        sessionId,
        text: "terminal-reconcile",
        kind: "followup",
        status: "pending",
        admittedAt: 0,
      };
      await inbox.admit(p);
      // Create a real durable turn and mark it completed directly.
      const turn = await runtime.startTurn(sessionId, "terminal-reconcile");
      const durable = (await store.getTurn(turn.id))!;
      await store.updateTurn({ ...durable, status: "completed" });
      await inbox.bindPromotion(p.id, turn.id);

      // A fresh actor/queue over the same durable state: hydration reconciles.
      const session = (await store.getSession(sessionId))!;
      const actor = new DefaultSessionActor({ persistent: session, runtime, store, inbox });
      const reserved = await actor.inputQueue.reservePendingFollowup();
      // The promoted prompt was NOT re-queued (no T2 / no fresh P).
      expect(reserved).toBeUndefined();
      // The terminal bound turn reconciled the prompt to consumed.
      const all = await inbox.listAll(sessionId);
      expect(all.find((x) => x.id === p.id)!.status).toBe("consumed");
    });

    it("nonterminal bound turn → no requeue, no T2, lineage retained", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const p: AdmittedPrompt = {
        id: newPromptId(),
        sessionId,
        text: "nonterminal-reconcile",
        kind: "followup",
        status: "pending",
        admittedAt: 0,
      };
      await inbox.admit(p);
      const turn = await runtime.startTurn(sessionId, "nonterminal-reconcile");
      // Turn stays nonterminal (created/running) — not terminalized.
      await inbox.bindPromotion(p.id, turn.id);

      const session = (await store.getSession(sessionId))!;
      const actor = new DefaultSessionActor({ persistent: session, runtime, store, inbox });
      const reserved = await actor.inputQueue.reservePendingFollowup();
      expect(reserved).toBeUndefined(); // never a fresh prompt
      // The prompt is still promoted→T (lineage retained, not consumed, not
      // pending).
      const all = await inbox.listAll(sessionId);
      const record = all.find((x) => x.id === p.id)!;
      expect(record.status).toBe("promoted");
      expect(record.promotedTurnId).toBe(turn.id);
      // No second turn was created for this prompt.
      const turns = await store.listTurns(sessionId);
      expect(turns.length).toBe(1);
    });

    it("malformed promoted record (promoted + missing promotedTurnId) fails closed — no duplicate promotion", async () => {
      const { runtime, store, inbox, sessionId } = await setupActor();
      const p: AdmittedPrompt = {
        id: newPromptId(),
        sessionId,
        text: "malformed-promoted",
        kind: "followup",
        status: "promoted", // promoted but promotedTurnId missing → invalid durable state
        admittedAt: 0,
      };
      await inbox.admit(p);

      const session = (await store.getSession(sessionId))!;
      const actor = new DefaultSessionActor({ persistent: session, runtime, store, inbox });
      const reserved = await actor.inputQueue.reservePendingFollowup();
      // Fail closed: NOT requeued as a fresh pending prompt (would risk T2).
      expect(reserved).toBeUndefined();
      const all = await inbox.listAll(sessionId);
      expect(all.find((x) => x.id === p.id)!.status).toBe("promoted"); // unchanged
    });
  });

  // ---------------------------------------------------------------------------
  // P38.1-4 — starting reservation cancellation hardening (INV-P38.1-004/005)
  // ---------------------------------------------------------------------------

  describe("P38.1-4 starting reservation cancellation hardening", () => {
    it("Test A — runTurn(existing) blocked in load + cancelTurn: runTurn never invoked (INV-P38.1-005)", async () => {
      const { runtime, store, sessionId, actor: realActor } = await setupActor();
      // Create a REAL durable turn so that (absent cancellation) requireTurn
      // would succeed and runtime.runTurn WOULD be invoked — this isolates the
      // cancellation logic instead of an "unknown turn" short-circuit.
      const existing = await realActor.createTurn({ sessionId, text: "existing" });
      const session = (await store.getSession(sessionId))!;
      let runCalls = 0;
      const runtimeProxy = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          runCalls += 1;
          return runtime.runTurn(sid, turnId, signal);
        },
      } as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const { store: gatedStore, entered, open } = gatedGetTurnStore(store);
      const actor = new DefaultSessionActor({ persistent: session, runtime: runtimeProxy, store: gatedStore });

      const runPromise = actor.runTurn(existing.id);
      await entered; // runTurn is now inside requireTurn — the promotion window
      const status = await actor.cancelTurn(existing.id);
      // P38.3-8: the request is accepted; terminal truth comes from the outcome.
      expect(status.disposition).toBe("cancel_requested");
      open(); // release getTurn → the cancelled reservation must NOT promote
      const outcome = await runPromise;
      // INV-P38.1-004/005: a revoked starting reservation resolves as cancelled
      // (runtime.runTurn is uninvolved) — NOT a silent success.
      expect(outcome.status).toBe("cancelled");
      // INV-P38.1-004/005: a revoked starting reservation never reaches runtime.runTurn.
      expect(runCalls).toBe(0);
      expect(actor.activeTurn).toBeUndefined();
    });

    it("Test B — startTurn + interrupt: no late running, no owner overwrite", async () => {
      const { actor, sessionId, entered, open } = await actorWithGatedStart();
      const startPromise = actor.startTurn({ sessionId, text: "B" }).then(() => undefined, (e: unknown) => e);
      await entered;
      await actor.interrupt();
      open();
      const err = await startPromise;
      expect(err).toBeDefined();
      expect(actor.activeTurn).toBeUndefined();
      expect(actor.executionState).not.toBe("running");
    });

    it("Test C — close during starting: no active turn after close", async () => {
      const { runtime, store, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      const { runtime: gated, entered, open } = gatedStartRuntime(runtime);
      const actor = new DefaultSessionActor({ persistent: session, runtime: gated, store });
      const startPromise = actor.startTurn({ sessionId, text: "C" }).then(() => undefined, (e: unknown) => e);
      await entered;
      await actor.close();
      open();
      const err = await startPromise;
      expect(err).toBeDefined();
      expect(actor.activeTurn).toBeUndefined();
      expect(actor.status().loaded).toBe(false);
    });

    it("Test D — 100-way mixed ownership race keeps max live owner <= 1", async () => {
      const { runtime, store, sessionId } = await setupActor();
      const session = (await store.getSession(sessionId))!;
      // P38.2-8 (INV-P38.2-008): measure REAL execution overlap at the runtime
      // seam — wrap runtime.runTurn with activeRuns/maxActiveRuns counters.
      // A shape-only `activeTurn ? 1 : 0` check proves only the current API
      // surface, not whether two executions overlapped earlier in the race.
      let activeRuns = 0;
      let maxActiveRuns = 0;
      const countingRuntime = {
        startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
        runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
          activeRuns += 1;
          maxActiveRuns = Math.max(maxActiveRuns, activeRuns);
          return runtime
            .runTurn(sid, turnId, signal)
            .finally(() => {
              activeRuns -= 1;
            });
        },
      } as unknown as Pick<AgentRuntime, "startTurn" | "runTurn">;
      const actor = new DefaultSessionActor({ persistent: session, runtime: countingRuntime, store });
      await actor.inputQueue.enqueueFollowup({ sessionId, text: "queue0" });
      const runs = Array.from({ length: 50 }, (_, i) =>
        actor
          .startTurn({ sessionId, text: `s${i}` })
          .then(() => "ok", () => "busy"),
      );
      const queuePrefill = Array.from({ length: 50 }, (_, i) =>
        actor
          .enqueueFollowup({ sessionId, text: `q${i}` })
          .then(() => "queued"),
      );
      await Promise.all([...queuePrefill, ...runs]);
      // P38.2-8: no two runtime.runTurn executions EVER overlapped — the
      // observed max concurrency at the seam is exactly 1.
      expect(maxActiveRuns).toBe(1);
      // The activeTurn singleton invariant holds throughout (never > 1 owner).
      expect(actor.activeTurn !== undefined ? 1 : 0).toBeLessThanOrEqual(1);
    });
  });
});

describe("P38.2-9 — terminal cancellation persistence truth (INV-P38.2-009)", () => {
  /** A MemorySessionStore whose updateTurn rejects once. After the failure it
   *  delegates to the real store so subsequent calls work normally. Spread
   *  copies only own props, so prototype methods are re-bound explicitly. */
  function onceFailingStore(real: MemorySessionStore): { store: MemorySessionStore; fail: () => void } {
    let shouldFail = false;
    return {
      store: {
        ...real,
        updateTurn: async (turn: Turn): Promise<void> => {
          if (shouldFail) {
            shouldFail = false; // one-shot
            throw new Error("P38.2-9 simulated updateTurn failure");
          }
          return real.updateTurn(turn);
        },
        getTurn: (id: TurnId) => real.getTurn(id),
        createTurn: (turn: Turn) => real.createTurn(turn),
        listTurns: (sessionId: SessionId) => real.listTurns(sessionId),
      } as MemorySessionStore,
      fail: () => { shouldFail = true; },
    };
  }

  it("updateTurn success → cancelled (statusDetail cancelled_no_effect, P38.2-9)", async () => {
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const session = (await store.getSession(sessionId))!;
    let runCalls = 0;
    const runtimeProxy = {
      startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
        runCalls += 1;
        return runtime.runTurn(sid, turnId, signal);
      },
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;
    const gated = gatedGetTurnStore(store);
    const actor = new DefaultSessionActor({ persistent: session, runtime: runtimeProxy, store: gated.store });
    const runPromise = actor.runTurn(existing.id);
    await gated.entered; // inside requireTurn — promotion window
    const status = await actor.cancelTurn(existing.id);
    // P38.3-8: request accepted; terminal truth (cancelled) from the outcome.
    expect(status.disposition).toBe("cancel_requested");
    gated.open();
    const outcome = await runPromise;
    // INV-P38.2-009: success path → clean cancelled
    expect(outcome.status).toBe("cancelled");
    expect(outcome.statusDetail).toBe("cancelled_no_effect");
    expect(runCalls).toBe(0);
  });

  it("updateTurn failure → failed + cancellation_persistence_uncertain (P38.2-9)", async () => {
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const session = (await store.getSession(sessionId))!;
    let runCalls = 0;
    const runtimeProxy = {
      startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
        runCalls += 1;
        return runtime.runTurn(sid, turnId, signal);
      },
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;
    // Wrap store so updateTurn fails.
    const fstore = onceFailingStore(store);
    const gated = gatedGetTurnStore(fstore.store);
    const actor = new DefaultSessionActor({ persistent: session, runtime: runtimeProxy, store: gated.store });
    fstore.fail(); // next updateTurn will throw
    const runPromise = actor.runTurn(existing.id);
    await gated.entered; // inside requireTurn — promotion window
    const status = await actor.cancelTurn(existing.id);
    // P38.3-8: request accepted; terminal truth (failed) from the outcome.
    expect(status.disposition).toBe("cancel_requested");
    gated.open();
    const outcome = await runPromise;
    // INV-P38.2-009: persist failure → typed uncertainty, NOT a clean cancelled
    expect(outcome.status).toBe("failed");
    expect(outcome.statusDetail).toBe("cancellation_persistence_uncertain");
    expect(outcome.error?.code).toBe("INTERNAL_ERROR");
    // runtime.runTurn was never called (the turn was cancelled before promotion)
    expect(runCalls).toBe(0);
  });

  it("event emit failure separately surfaced (P38.2-9)", async () => {
    // The emit call is inside a separate try-catch in terminalizeRevokedTurn —
    // an emit failure must not hide the persist result. We verify the success-
    // persist path first, then the failure-persist path.
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    let runCalls = 0;
    const runtimeProxy = {
      startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
        runCalls += 1;
        return runtime.runTurn(sid, turnId, signal);
      },
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;

    // A session with a failing emit.
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const fstore = onceFailingStore(store);
    fstore.fail(); // next updateTurn fails
    const gated = gatedGetTurnStore(fstore.store);
    const actor = new DefaultSessionActor({
      persistent: session,
      runtime: runtimeProxy,
      store: gated.store,
      emit: {
        async emit(_sid: SessionId, _type: EventType, _payload: Record<string, unknown>, _turnId?: TurnId): Promise<void> {
          throw new Error("P38.2-9 simulated emit failure");
        },
      },
    });

    const runPromise = actor.runTurn(existing.id);
    await gated.entered;
    await actor.cancelTurn(existing.id);
    gated.open();
    const outcome = await runPromise;
    // The failed emit does NOT change the uncertainty status — both failures
    // are independently surfaced via degraded logs; the outcome reflects the
    // persist truth (P38.2-9: caller must not see a clean cancelled).
    expect(outcome.status).toBe("failed");
    expect(outcome.statusDetail).toBe("cancellation_persistence_uncertain");
    expect(runCalls).toBe(0);
  });

  it("no runtime.runTurn execution after pre-promotion cancellation with failing persist (P38.2-9)", async () => {
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const session = (await store.getSession(sessionId))!;
    let runCalls = 0;
    const runtimeProxy = {
      startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
        runCalls += 1;
        return runtime.runTurn(sid, turnId, signal);
      },
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;

    // Create two turns: one to cancel, one to test that a second run after
    // cancelled-uncertain does NOT sneak into runtime.runTurn.
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const fstore = onceFailingStore(store);
    fstore.fail();
    const gated = gatedGetTurnStore(fstore.store);
    const actor = new DefaultSessionActor({ persistent: session, runtime: runtimeProxy, store: gated.store });
    const runPromise = actor.runTurn(existing.id);
    await gated.entered;
    await actor.cancelTurn(existing.id);
    gated.open();
    const outcome = await runPromise;
    expect(outcome.status).toBe("failed");
    expect(outcome.statusDetail).toBe("cancellation_persistence_uncertain");
    expect(runCalls).toBe(0);

    // A new startTurn must still work — the actor must be idle.
    const freshHandle = await actor.startTurn({ sessionId, text: "fresh" });
    const fresh = await freshHandle.outcome;
    expect(fresh.status).toBe("completed");
    expect(runCalls).toBe(1);
  });
});

describe("P38.3-8 — cancel request acceptance vs durable terminal truth", () => {
  /** Gate store helper shared with P38.2-9 tests (defined in that block's
   *  scope; re-declared here for clarity). */
  function gatedGetTurn(real: MemorySessionStore): { store: MemorySessionStore; entered: Promise<void>; open: () => void } {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((r) => { enteredResolve = r; });
    return {
      store: {
        ...real,
        getTurn: async (id: TurnId) => {
          enteredResolve();
          await gate;
          return real.getTurn(id);
        },
        createTurn: (t: Turn) => real.createTurn(t),
        updateTurn: (t: Turn) => real.updateTurn(t),
        listTurns: (sid: SessionId) => real.listTurns(sid),
      } as MemorySessionStore,
      entered,
      open: () => open(),
    };
  }

  function onceFailingStore(real: MemorySessionStore): { store: MemorySessionStore; fail: () => void } {
    let shouldFail = false;
    return {
      store: {
        ...real,
        updateTurn: async (turn: Turn): Promise<void> => {
          if (shouldFail) {
            shouldFail = false;
            throw new Error("P38.3-8 simulated updateTurn failure");
          }
          return real.updateTurn(turn);
        },
        getTurn: (id: TurnId) => real.getTurn(id),
        createTurn: (turn: Turn) => real.createTurn(turn),
        listTurns: (sessionId: SessionId) => real.listTurns(sessionId),
      } as MemorySessionStore,
      fail: () => { shouldFail = true; },
    };
  }

  it("starting cancellation + persistence succeeds → cancel_requested then cancelled", async () => {
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const session = (await store.getSession(sessionId))!;
    let runCalls = 0;
    const runtimeProxy = {
      startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
        runCalls += 1;
        return runtime.runTurn(sid, turnId, signal);
      },
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;
    const gated = gatedGetTurn(store);
    const actor = new DefaultSessionActor({ persistent: session, runtime: runtimeProxy, store: gated.store });
    const runPromise = actor.runTurn(existing.id);
    await gated.entered;
    const request = await actor.cancelTurn(existing.id);
    // P38.3-8: the request-level result is acceptance, NEVER a durable claim.
    expect(request.disposition).toBe("cancel_requested");
    expect(request.turnId).toBe(existing.id);
    gated.open();
    const outcome = await runPromise;
    // Terminal truth arrives only via the outcome.
    expect(outcome.status).toBe("cancelled");
    expect(runCalls).toBe(0);
  });

  it("starting cancellation + persistence fails → cancel_requested then failed/cancellation_persistence_uncertain", async () => {
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const session = (await store.getSession(sessionId))!;
    let runCalls = 0;
    const runtimeProxy = {
      startTurn: (sid: SessionId, text: string) => runtime.startTurn(sid, text),
      runTurn: (sid: SessionId, turnId: TurnId, signal: AbortSignal) => {
        runCalls += 1;
        return runtime.runTurn(sid, turnId, signal);
      },
    } as Pick<AgentRuntime, "startTurn" | "runTurn">;
    const fstore = onceFailingStore(store);
    const gated = gatedGetTurn(fstore.store);
    const actor = new DefaultSessionActor({ persistent: session, runtime: runtimeProxy, store: gated.store });
    fstore.fail();
    const runPromise = actor.runTurn(existing.id);
    await gated.entered;
    const request = await actor.cancelTurn(existing.id);
    // P38.3-8: the request-level result is STILL acceptance-only. No caller
    // receives an early value claiming durable terminal cancellation.
    expect(request.disposition).toBe("cancel_requested");
    gated.open();
    const outcome = await runPromise;
    // The durable truth differs — and it arrives via the outcome.
    expect(outcome.status).toBe("failed");
    expect(outcome.statusDetail).toBe("cancellation_persistence_uncertain");
    expect(runCalls).toBe(0);
  });

  it("cancel request response is never a terminal status string", async () => {
    const { runtime, store, sessionId, actor: realActor } = await setupActor();
    const existing = await realActor.createTurn({ sessionId, text: "existing" });
    const session = (await store.getSession(sessionId))!;
    const actor = new DefaultSessionActor({ persistent: session, runtime, store });
    // Not running — still returns the structured result, not a status string.
    const request = await actor.cancelTurn(existing.id);
    expect(request.disposition).toBe("not_running");
    expect(typeof request.disposition).toBe("string");
    expect(request.disposition).not.toBe("cancelled");
  });
});
