import { mkdtemp, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "@ar/harness";
import { createRuntimeRpc } from "@ar/gateway";
import { ScriptedModelProvider } from "@ar/model";
import { newEventId, newMessageId, newTurnId, newToolCallId, toToolSemantics, type SessionId } from "@ar/contracts";
import { ToolOrchestrator, ToolRegistry } from "@ar/tools";
import { createSessionService, type SessionHost } from "./session.js";
import { createEventsService } from "./events.js";
import { createHostTools } from "./host-tools.js";

// P41 audit WEB-020/WEB-021: both `$events` and `session/control` poll every
// ~25 ms. These cases pin the per-poll work down by counting the actual owners:
// full journal reads for the waterfall, and metadata host-tool calls (the
// expensive read inside one projection) for the control stream.

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });

async function setup() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dsh-web-poll-")));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("unused")]);
  const harness = await createHarness({ cwd: directory, dataDir: directory, profile: "interactive", modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted-model" } });
  cleanup.push(() => harness.close());
  const rpc = createRuntimeRpc(harness.runtime, { sessionService: harness.sessionService, sessions: harness.sessions,
    events: harness.events, approvalStore: harness.approvalStore });
  const executor = new ToolOrchestrator({ registry: new ToolRegistry(), workspaceRoot: directory });
  const hostToolCalls = { count: 0 };
  const host: SessionHost = { harness, rpc, cwd: directory, dataDir: directory, pollDelayMs: 1,
    executeHostTool: async (sessionId, definition, args, signal) => {
      hostToolCalls.count += 1;
      const id = newToolCallId(); const agent = harness.agents[0]!;
      return executor.executeBound({ id, sessionId: sessionId as SessionId, agentId: agent.id,
        call: { id, name: definition.name, args }, binding: { name: definition.name, definition,
          spec: { name: definition.name, description: definition.description, inputSchema: {} }, semantics: toToolSemantics(definition.metadata, definition.risk), provenance: { kind: "builtin" } } },
      { sessionId: sessionId as SessionId, agentId: agent.id, cwd: directory, signal,
        permissions: { rules: [{ action: "read", resource: "file", effect: "allow" }, { action: "edit", resource: "file", effect: "allow" }] },
        sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [directory] }, network: { mode: "deny" }, process: {} } });
    } };
  const service = createSessionService({ ...host, ...createHostTools(harness, directory, directory) });
  cleanup.push(() => service.close());
  const signal = new AbortController().signal;
  const call = (endpoint: string, request: Record<string, unknown>) => service.call(endpoint, { request }, signal);
  const created = await call("session/create", {}) as { sessionId: SessionId };
  return { service, harness, signal, call, hostToolCalls, id: created.sessionId };
}

function approval(id: string, sessionId: SessionId, agentId: string) {
  return { id: id as never, sessionId, agentId: agentId as never, action: "file.write", target: "notes.txt",
    reason: "P41 polling budget case", createdAt: Date.now(), expiresAt: Date.now() + 60_000 };
}

/** An async generator only advances while a consumer pulls, so pump it the way
 * a real connection does and let the test observe the frames it produced. */
function pump(iterator: AsyncIterator<unknown>) {
  const frames: Array<Record<string, unknown>> = [];
  const finished = (async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) return;
      frames.push(next.value as Record<string, unknown>);
    }
  })().catch(() => undefined);
  const waitFor = async (predicate: (frame: Record<string, unknown>) => boolean) => {
    for (let step = 0; step < 1_000; step += 1) {
      const frame = frames.find(value => predicate(value));
      if (frame !== undefined) return frame;
      await new Promise(done => setTimeout(done, 2));
    }
    throw new Error("frame did not arrive");
  };
  return { frames, waitFor, finished };
}

it("the $events waterfall replays no idle journal and still delivers a new approval", async () => {
  const stack = await setup();
  await stack.call("session/create", {});
  const full = new Map<string, number>();
  const real = stack.harness.events;
  // A counting facade: only reads without `afterSequence` replay a whole journal.
  const events = { ...real,
    list: async (sessionId: SessionId, options?: { afterSequence?: number; limit?: number }) => {
      if (options?.afterSequence === undefined) full.set(sessionId, (full.get(sessionId) ?? 0) + 1);
      return real.list(sessionId, options);
    } };
  const counting = createEventsService({ harness: { ...stack.harness, events } as unknown as Harness,
    answerAsk: async () => { throw new Error("unused"); }, pollDelayMs: 1 });
  const controller = new AbortController();
  const stream = pump(counting.stream("$events", {}, controller.signal)[Symbol.asyncIterator]());
  await stream.waitFor(frame => frame.type === "ready");
  await new Promise(done => setTimeout(done, 80));
  const settled = new Map(full);
  // Two idle sessions over ~80 one-millisecond polls, yet each journal is
  // replayed at most once: the cached pending set is validated by a bounded
  // tail read instead of a full replay plus one ownership read per ask id.
  await new Promise(done => setTimeout(done, 80));
  expect(full.size).toBe(2);
  expect([...full].sort()).toEqual([...settled].sort());
  expect(Math.max(0, ...full.values())).toBe(1);

  // A real change still surfaces immediately through the same cache.
  const pending = stack.harness.approvalStore.create(approval("approval-p41", stack.id, stack.harness.agents[0]!.id));
  expect(await stream.waitFor(frame => frame.event === "approval/request")).toMatchObject({ agentId: stack.id });
  stack.harness.approvalStore.resolve(pending.request.id, "deny", "p41");
  expect(await stream.waitFor(frame => frame.type === "cancel")).toBeDefined();
  controller.abort(); await stream.finished;
});

it("session/control reuses its projection while idle and refreshes it after a metadata commit", async () => {
  const stack = await setup();
  const original = stack.harness.events.list.bind(stack.harness.events);
  let fullReads = 0;
  // The expensive part of one projection is the full journal replay it feeds to
  // the message, activity and inbox owners; count only those, not tail reads.
  const spy = vi.spyOn(stack.harness.events, "list").mockImplementation(async (sessionId, options) => {
    if (options?.afterSequence === undefined) fullReads += 1;
    return original(sessionId, options);
  });
  const controller = new AbortController();
  try {
    const control = pump(stack.service.stream("session/control", {}, controller.signal)[Symbol.asyncIterator]());
    await control.waitFor(frame => frame.type === "baseline");
    const before = fullReads;
    await new Promise(done => setTimeout(done, 120));
    // ~120 polls of one session must not repeat the journal replay per poll.
    expect(fullReads - before).toBeLessThan(5);

    await stack.call("session/rename", { sessionId: stack.id, title: "P41 renamed session" });
    const renamed = await control.waitFor(frame => frame.type === "projection" && frame.key === "title");
    expect(renamed.value).toBe("P41 renamed session");
    controller.abort(); await control.finished;
  } finally { spy.mockRestore(); }
});

it("session/control retries a message commit barrier and republishes unchanged values at the newer watermark", async () => {
  const stack = await setup();
  const controller = new AbortController();
  const control = pump(stack.service.stream("session/control", {}, controller.signal)[Symbol.asyncIterator]());
  try {
    await control.waitFor(frame => frame.type === "baseline");
    const turnId = newTurnId(), text = "The journal is visible before this message read catches up";
    // Reproduce the supported split-read window with real durable writes: the
    // projection must stop at this journal/message barrier until the message
    // becomes visible, even when no later journal append will invalidate it.
    await stack.harness.events.appendNew({ id: newEventId(), sessionId: stack.id, turnId,
      type: "turn.started", timestamp: Date.now(), payload: { text } });
    const title = "Committed while history is catching up";
    const renamed = await stack.call("session/rename", { sessionId: stack.id, title }) as { seq: number };
    const early = await control.waitFor(frame => frame.type === "projection" && frame.key === "title" && frame.value === title);
    expect(early.seq).toBe(renamed.seq);
    // Let the polling cache observe the complete journal watermark while the
    // message remains genuinely absent. This models a slow durable read, not
    // an RPC replacement or a forged successful tool result.
    await new Promise(done => setTimeout(done, 80));
    const journalTail = await stack.harness.events.nextSequence(stack.id);
    await stack.harness.store.appendMessage({ id: newMessageId(), sessionId: stack.id, turnId,
      role: "user", content: text, createdAt: Date.now() });
    expect(await stack.harness.events.nextSequence(stack.id)).toBe(journalTail);
    const caughtUp = await control.waitFor(frame => frame.type === "projection" && frame.key === "title"
      && frame.value === title && Number(frame.seq) > renamed.seq);
    expect(caughtUp.seq).toBeGreaterThan(renamed.seq);
  } finally { controller.abort(); await control.finished; }
});

it("session/control publishes a new committed watermark even when projection values are unchanged", async () => {
  const stack = await setup();
  const controller = new AbortController();
  const control = pump(stack.service.stream("session/control", {}, controller.signal)[Symbol.asyncIterator]());
  try {
    const initial = await control.waitFor(frame => frame.type === "baseline");
    const baseline = (initial.value as { projections: Record<string, { asOfSeq: number; values: Record<string, unknown> }> }).projections[stack.id]!;
    // A metadata commit can finish a previously held projection without
    // changing its values again. Native stores still need the newer seq to
    // accept the value they rejected at an earlier history cut.
    await stack.harness.events.appendNew({ id: newEventId(), sessionId: stack.id, timestamp: Date.now(), type: "tool.completed",
      payload: { hostOnly: true, tool: "web_session_metadata", kind: "web_controls_committed" } });
    const newer = await control.waitFor(frame => frame.type === "projection" && frame.key === "permissions"
      && Number(frame.seq) > baseline.asOfSeq);
    expect(newer.value).toEqual(baseline.values.permissions);
  } finally { controller.abort(); await control.finished; }
});

it("skips approvals settled by another client between two deliveries in the same poll", async () => {
  const stack = await setup();
  const store = stack.harness.approvalStore;
  const open = ["first", "other", "last"].map(id => store.create({
    ...approval(id, stack.id, stack.harness.agents[0]!.id), target: id,
  }).request);
  const controller = new AbortController();
  const stream = stack.service.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  try {
    await stream.next();
    expect((await stream.next()).value).toMatchObject({ event: "approval/request", request: { reason: "P41 polling budget case\nfirst" } });
    store.resolve(open[1]!.id, "deny", "other-tab");
    expect((await stream.next()).value).toMatchObject({ event: "approval/request", request: { reason: "P41 polling budget case\nlast" } });
    expect(store.listPending(stack.id).map(item => item.id)).toEqual(["first", "last"]);
  } finally {
    controller.abort(); await stream.return?.();
    for (const item of store.listPending(stack.id)) store.resolve(item.id, "deny", "cleanup");
  }
});

async function openApprovalStream() {
  const stack = await setup();
  const store = stack.harness.approvalStore;
  const request = store.create(approval("first", stack.id, stack.harness.agents[0]!.id)).request;
  const controller = new AbortController();
  const stream = stack.service.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  cleanup.push(async () => {
    controller.abort(); await stream.return?.();
    for (const item of store.listPending(stack.id)) store.resolve(item.id, "deny", "cleanup");
  });
  const { clientId } = (await stream.next()).value as { clientId: string };
  const { eventId } = (await stream.next()).value as { eventId: string };
  const decide = (value: unknown) => stack.service.call("$events/result", {
    clientId, eventId, outcome: { kind: "result", value },
  }, stack.signal);
  return { stack, store, request, controller, stream, decide };
}

it("rejects an approval from an aborted generation before its iterator is returned", async () => {
  const { stack, controller, store, request, decide } = await openApprovalStream();
  controller.abort();
  await expect(decide("allowed-once")).rejects.toMatchObject({ code: "gateway/conflict" });
  expect(store.listPending(stack.id)).toEqual([request]);
  expect(store.listDecisions(stack.id)).toHaveLength(0);
});

it("stops a suspended event stream before delivering further frames after abort", async () => {
  const { stack, controller, stream } = await openApprovalStream();
  stack.service.publish("commands/change", []);
  stack.service.publish("commands/change", []);
  expect((await stream.next()).value).toMatchObject({ event: "commands/change" });
  controller.abort();
  expect((await stream.next()).done).toBe(true);
});

it("rejects non-string approval outcomes without silently denying a pending call", async () => {
  const { stack, store, request, decide } = await openApprovalStream();
  await expect(decide(["allowed-once"])).rejects.toMatchObject({ code: "gateway/bad-request" });
  expect(store.listPending(stack.id)).toEqual([request]);
  expect(store.listDecisions(stack.id)).toHaveLength(0);
  await decide("allowed-once");
  expect(store.listDecisions(stack.id)).toMatchObject([{ value: "allow" }]);
});

it("returns a conflict if another tab settles the approval during result validation", async () => {
  const { stack, store, request, decide } = await openApprovalStream();
  const events = stack.harness.events, list = events.list.bind(events);
  const spy = vi.spyOn(events, "list").mockImplementationOnce(async (id, opts) => {
    store.resolve(request.id, "deny", "other-tab");
    return list(id, opts);
  });
  try {
    await expect(decide("allowed-once")).rejects.toMatchObject({ code: "gateway/conflict" });
    expect(store.listDecisions(stack.id)).toMatchObject([{ value: "deny" }]);
  } finally { spy.mockRestore(); }
});

it("revokes an approval if the stream closes while the result is still being validated", async () => {
  const { stack, controller, store, request, decide } = await openApprovalStream();
  const events = stack.harness.events, list = events.list.bind(events);
  const spy = vi.spyOn(events, "list").mockImplementationOnce(async (id, opts) => {
    controller.abort();
    return list(id, opts);
  });
  try {
    await expect(decide("allowed-once")).rejects.toMatchObject({ code: "gateway/conflict" });
    expect(store.listPending(stack.id)).toEqual([request]);
    expect(store.listDecisions(stack.id)).toHaveLength(0);
  } finally { spy.mockRestore(); }
});
