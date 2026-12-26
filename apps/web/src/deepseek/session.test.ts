import { mkdtemp, mkdir, readFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "@ar/harness";
import { createRuntimeRpc } from "@ar/gateway";
import { ScriptedModelProvider } from "@ar/model";
import { newApprovalId, newEventId, newToolCallId, toToolSemantics, type ModelEvent, type ModelProvider, type SessionId } from "@ar/contracts";
import { ToolOrchestrator, ToolRegistry } from "@ar/tools";
import { createSessionService, type SessionHost } from "./session.js";
import { createHostTools } from "./host-tools.js";
import { createEventsService } from "./events.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });
async function setup(provider: ModelProvider = new ScriptedModelProvider([ScriptedModelProvider.text("actual answer")]),
  dataStore: "jsonl" | "sqlite" = "jsonl", checkpoint = true, now?: () => number) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "dsh-session-live-")));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const harness = await createHarness({ cwd: directory, dataDir: directory, dataStore, profile: "interactive", ...(checkpoint ? {} : { featureFlags: { checkpoint: false } }), modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted-model" }, ...(now !== undefined ? { now } : {}) });
  cleanup.push(() => harness.close());
  const rpc = createRuntimeRpc(harness.runtime, { sessionService: harness.sessionService, sessions: harness.sessions,
    events: harness.events, approvalStore: harness.approvalStore });
  const executor = new ToolOrchestrator({ registry: new ToolRegistry(), workspaceRoot: directory });
  const host: SessionHost = { harness, rpc, cwd: directory, dataDir: directory, pollDelayMs: 1,
    executeHostTool: async (sessionId, definition, args, signal) => {
      const id = newToolCallId(); const agent = harness.agents[0]!;
      return executor.executeBound({ id, sessionId: sessionId as SessionId, agentId: agent.id,
        call: { id, name: definition.name, args }, binding: { name: definition.name, definition,
          spec: { name: definition.name, description: definition.description, inputSchema: {} }, semantics: toToolSemantics(definition.metadata, definition.risk), provenance: { kind: "builtin" } } },
      { sessionId: sessionId as SessionId, agentId: agent.id, cwd: directory, signal,
        permissions: { rules: [{ action: "read", resource: "file", effect: "allow" }, { action: "edit", resource: "file", effect: "allow" }] },
        sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [directory] }, network: { mode: "deny" }, process: {} } });
    } };
  const service = createSessionService(host); cleanup.push(() => service.close()); const signal = new AbortController().signal;
  const call = (endpoint: string, request: Record<string, unknown>) => service.call(endpoint, { request }, signal);
  const created = await call("session/create", {}) as { sessionId: SessionId };
  return { directory, harness, service, host, call, signal, id: created.sessionId };
}
async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  let last: T | undefined;
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) { const result = await read(); last = result; if (accept(result)) return result; await new Promise(done => setTimeout(done, 5)); }
  throw new Error(`Real Harness owner did not settle: ${JSON.stringify(last)}`);
}
// Answer submission only schedules the continuation. Observe its real owner
// acknowledgement, then verify that the original turn actually completed.
async function expectAnswerSettled(stack: Awaited<ReturnType<typeof setup>>, turnId: import("@ar/contracts").TurnId) {
  await expect.poll(async () => {
    const { answers } = await stack.service.metadata.read(stack.id);
    return Object.values(answers).find(answer => answer.turnId === turnId)?.status;
  }, { timeout: 30_000, interval: 50 }).toBe("settled");
  expect((await stack.harness.store.getTurn(turnId))?.status).toBe("completed");
}
function send(id: string, requestId = "unique-request") { return { sessionId: id, requestId, mode: "queue", content: [{ type: "text", text: "Please answer" }] }; }

it("control emits one opening baseline and waits for committed non-negative projection frames for a new draft", async () => {
  const stack = await setup(), controller = new AbortController();
  const quietHost = { ...stack.host, ...createHostTools(stack.harness, stack.host.cwd, stack.host.dataDir) };
  const service = createSessionService(quietHost);
  const control = service.stream("session/control", {}, controller.signal)[Symbol.asyncIterator]();
  expect((await control.next()).value).toMatchObject({ type: "baseline" });
  const append = stack.harness.events.appendNew.bind(stack.harness.events);
  let release!: () => void, createdId: string | undefined;
  const parked = new Promise<void>(done => { release = done; });
  const spy = vi.spyOn(stack.harness.events, "appendNew").mockImplementation(async event => {
    if (event.type === "session.created" && event.sessionId !== stack.id) { createdId = event.sessionId; await parked; }
    return append(event);
  });
  const creating = stack.harness.runtime.createSession({ agent: stack.harness.agents[0]!, cwd: stack.host.cwd });
  try {
    await eventually(async () => createdId, value => value !== undefined);
    let emitted = false;
    const next = control.next().then(frame => { emitted = true; return frame; });
    await new Promise(done => setTimeout(done, 60));
    expect(emitted).toBe(false);
    release(); await creating;
    await service.call("session/rename", { request: { sessionId: createdId!, title: "Committed new draft" } }, stack.signal);
    const frame = (await next).value as { type: string; sessionId: string; seq: number };
    expect(frame.type).toBe("projection"); expect(frame.sessionId).toBe(createdId); expect(frame.seq).toBeGreaterThanOrEqual(0);
  } finally { release(); await creating; spy.mockRestore(); controller.abort(); await control.return?.(); }
});

it("admission persists one request correlation and retries never start a duplicate turn", async () => {
  const stack = await setup();
  await Promise.all([stack.call("session/prompt", send(stack.id)), stack.call("session/prompt", send(stack.id))]);
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns.length === 1 && turns[0]?.status === "completed");
  const restarted = createSessionService(stack.host);
  await restarted.call("session/prompt", { request: send(stack.id) }, stack.signal);
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
  const projection = await stack.call("session/page", { address: { kind: "session", sessionId: stack.id }, throughSeq: (await stack.call("session/projections", { sessionId: stack.id }) as { asOfSeq: number }).asOfSeq }) as { records: Array<{ event: { type: string; data: { source?: { rpcId?: string } } } }> };
  expect(projection.records.find(record => record.event.type === "user/message")?.event.data.source?.rpcId).toBe("unique-request");
  await expect(stack.call("session/prompt", { ...send(stack.id), content: [{ type: "text", text: "Different" }] })).rejects.toMatchObject({ code: "session/request-conflict" });
});

it("rename and body search are durable across independent browser services", async () => {
  const stack = await setup();
  await stack.call("session/prompt", send(stack.id));
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
  const renamed = await stack.call("session/rename", { sessionId: stack.id, title: "  Saved   名称  " }) as { title: string; seq: number };
  expect(renamed.title).toBe("Saved 名称");
  const second = createSessionService(stack.host);
  const baseline = await second.call("session/projections", { request: { sessionId: stack.id } }, stack.signal) as { values: { title: string } };
  expect(baseline.values.title).toBe("Saved 名称");
  expect(await stack.call("session/search", { query: "actual answer" })).toMatchObject({ items: [{ sessionId: stack.id, snippet: "actual answer" }], hasMore: false });
  expect((await stack.harness.events.list(stack.id)).some(event => event.type === "tool.completed" && event.payload.tool === "web_session_metadata")).toBe(true);
});

it.each([
  { name: "expanded dotted I", lead: "İ".repeat(400) + " ", hit: "BlueberryChecklist", query: "blueberrychecklist" },
  { name: "contextual final sigma and combining marks", lead: "I\u0323\u0307J\u0301".repeat(160) + "🧭".repeat(80), hit: "ΟΣ", query: "ος" },
  { name: "match inside a lowercase expansion", lead: "🧭".repeat(100), hit: "İBerry", query: "İ".toLocaleLowerCase().slice(-1) + "berry" },
])("content search clips original code points around $name", async ({ lead, hit, query }) => {
  const stack = await setup();
  const text = lead + hit + "🫐".repeat(500);
  await stack.call("session/prompt", { ...send(stack.id), content: [{ type: "text", text }] });
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
  const snippet = Array.from(lead).slice(-80).join("") + hit + "🫐".repeat(160 - Array.from(hit).length);
  expect(await stack.call("session/search", { query })).toEqual({ items: [{ sessionId: stack.id, snippet }], hasMore: false });
});

it("official follow openings use format 4 and follow live tokens with dense revisions; both tabs cancel independently", async () => {
  let release!: () => void;
  const released = new Promise<void>(done => { release = done; });
  const provider: ModelProvider = { id: "gated-live", listModels: async () => [], createClient: () => ({
    async *generate(): AsyncIterable<ModelEvent> {
      yield { type: "text_delta", text: "first ", timestamp: 0 }; await released;
      yield { type: "text_delta", text: "second", timestamp: 0 }; yield { type: "usage", usage: { inputTokens: 10, outputTokens: 2 }, timestamp: 0 };
      yield { type: "completed", result: { text: "first second", toolCalls: [], finishReason: "stop" }, timestamp: 0 };
    } }) };
  const stack = await setup(provider); const a = new AbortController(); const b = new AbortController();
  const request = { request: { address: { kind: "session", sessionId: stack.id }, assistantStream: true } };
  const first = stack.service.stream("session/follow", request, a.signal)[Symbol.asyncIterator]();
  const second = stack.service.stream("session/follow", request, b.signal)[Symbol.asyncIterator]();
  expect((await first.next()).value).toMatchObject({ type: "snapshot", header: { version: 4 }, assistantStream: { revision: 0 } });
  expect((await second.next()).value).toMatchObject({ type: "snapshot", header: { id: stack.id } });
  await stack.call("session/prompt", send(stack.id));
  const revisions: number[] = []; let sawText = false;
  while (!sawText) {
    const frame = (await first.next()).value as { type: string; frame?: { revision: number; chunk?: { type: string; text?: string } } };
    if (frame.type === "assistant-stream") { revisions.push(frame.frame!.revision); sawText = frame.frame?.chunk?.text === "first "; }
  }
  expect(revisions).toEqual(revisions.map((_, index) => index + 1));
  a.abort(); await first.return?.();
  release();
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
  let sawAnswer = false;
  while (!sawAnswer) { const frame = (await second.next()).value as { type: string; event?: { type: string } }; sawAnswer = frame.event?.type === "assistant/message"; }
  b.abort(); await second.return?.();
});

it("waterfall answer is bound to its current generation and original ask; concurrent retry continues exactly once", async () => {
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Choose target", reason: "choice_required", options: ["a", "b"] }),
    ScriptedModelProvider.text("Continued from original answer"),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  const turns = await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "waiting_for_user");
  const controller = new AbortController();
  const stream = stack.service.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  const ready = (await stream.next()).value as { clientId: string };
  let frame: { eventId: string; request: { questions: Array<{ id: string }> } };
  while (true) { const item = (await stream.next()).value as { type: string }; if (item.type === "waterfall") { frame = item as unknown as typeof frame; break; } }
  const args = { clientId: ready.clientId, eventId: frame.eventId, outcome: { kind: "result", value: { answers: [{ id: frame.request.questions[0]!.id, selected: ["a"] }] } } };
  await expect(stack.service.call("$events/result", { ...args, clientId: "foreign-generation" }, stack.signal)).rejects.toMatchObject({ code: "gateway/conflict" });
  await Promise.all([stack.service.call("$events/result", args, stack.signal), stack.service.call("$events/result", args, stack.signal)]);
  await expectAnswerSettled(stack, turns[0]!.id);
  const messages = await stack.harness.store.listMessages(stack.id);
  expect(messages.filter(message => message.askId !== undefined)).toHaveLength(1);
  expect(messages.filter(message => message.role === "assistant" && message.content === "Continued from original answer")).toHaveLength(1);
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
  controller.abort(); await stream.return?.();
  await expect(stack.service.call("$events/result", args, stack.signal)).rejects.toMatchObject({ code: "gateway/conflict" });
});

it("cross-parent reads, malformed args, unknown namespaces and pre-aborted mutations fail closed", async () => {
  const stack = await setup(); const other = await stack.call("session/create", {}) as { sessionId: string };
  await expect(stack.call("session/page", { address: { kind: "subagent", parentSessionId: other.sessionId, childSessionId: stack.id, mode: "unknown" }, throughSeq: 0 })).rejects.toMatchObject({ code: "subagent/not-found" });
  await expect(stack.call("session/rename", { sessionId: stack.id, title: "bad", extra: true })).rejects.toMatchObject({ code: "gateway/bad-request" });
  await expect(stack.call("session/unknown", {})).rejects.toMatchObject({ code: "gateway/not-found" });
  const cancelled = new AbortController(); cancelled.abort();
  await expect(stack.service.call("session/prompt", { request: send(stack.id) }, cancelled.signal)).rejects.toBeDefined();
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(0);
});

it.each([
  ["jsonl", "session/cancel"],
  ["sqlite", "session/interrupt"],
] as const)("%s: %s during queue binding does not strand the next accepted prompt", async (dataStore, stop) => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("answer to second request")]);
  const { harness, call, id } = await setup(provider, dataStore);
  const bind = harness.inbox.bindPromotion.bind(harness.inbox);
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const spy = vi.spyOn(harness.inbox, "bindPromotion").mockImplementationOnce(async (...args) => {
    await bind(...args); // The durable owner exists, but the actor hasn't begun execution.
    await gate;
  });
  try {
    await call("session/prompt", send(id, "first"));
    await eventually(() => harness.inbox.listAll(id), rows => rows[0]?.status === "promoted");
    expect(await call(stop, { sessionId: id })).toEqual({ accepted: true });
    expect(await call("session/prompt", send(id, "second"))).toEqual({ accepted: true });
    expect(provider.calls).toHaveLength(0);
  } finally { release(); spy.mockRestore(); }

  const rows = await eventually(() => harness.inbox.listAll(id), records => records[1]?.status === "consumed");
  expect(rows.map(row => row.status)).toEqual(["consumed", "consumed"]);
  const [first, second] = rows.map(row => row.promotedTurnId);
  expect(first).not.toBe(second);
  expect((await harness.store.getTurn(first!))?.status).toBe("cancelled");
  expect((await harness.store.getTurn(second!))?.status).toBe("completed");
  const events = await harness.events.list(id);
  expect(events.filter(e => e.type === "turn.cancelled").map(e => e.turnId)).toEqual([first]);
  expect(events.filter(e => e.type === "model.started").map(e => e.turnId)).toEqual([second]);
  expect(provider.calls).toHaveLength(1);
  // A retry of the cancelled request ID is not a new submission, even for identical text.
  await call("session/prompt", send(id, "first"));
  expect(await harness.inbox.listAll(id)).toHaveLength(2);
  expect(await harness.store.listTurns(id)).toHaveLength(2);
});

it("holds an unbound queue promotion instead of changing an already followed prompt rpcId", async () => {
  const stack = await setup();
  const original = stack.harness.inbox.bindPromotion.bind(stack.harness.inbox);
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  stack.harness.inbox.bindPromotion = async (id, turnId) => { await gate; await original(id, turnId); };
  const controller = new AbortController();
  const stream = stack.service.stream("session/follow", { request: { address: { kind: "session", sessionId: stack.id } } }, controller.signal)[Symbol.asyncIterator]();
  const snapshot = (await stream.next()).value as { records: Array<{ event: { seq: number } }> };
  await stack.call("session/prompt", send(stack.id));
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns.length === 1);
  const before = await stack.call("session/projections", { sessionId: stack.id }) as { asOfSeq: number };
  expect(before.asOfSeq).toBe(snapshot.records.at(-1)!.event.seq);
  release();
  let user: { source: { rpcId: string } } | undefined;
  while (user === undefined) {
    const frame = (await stream.next()).value as { event?: { type: string; data: { source: { rpcId: string } } } };
    if (frame.event?.type === "user/message") user = frame.event.data;
  }
  expect(user.source.rpcId).toBe("unique-request");
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
  controller.abort(); await stream.return?.();
});

it("reconnects to the running followup even when an identical prompt is still queued", async () => {
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  const provider = new ScriptedModelProvider([
    (async function* () { await first; yield* ScriptedModelProvider.text("Initial response"); })(),
    (async function* (): AsyncIterable<ModelEvent> {
      yield { type: "text_delta", text: "In progress", timestamp: 0 };
      await second;
      yield { type: "completed", result: { finishReason: "stop", text: "In progress" }, timestamp: 0 };
    })(),
    ScriptedModelProvider.text("Final response"),
  ]);
  const stack = await setup(provider);
  const address = { kind: "session", sessionId: stack.id };
  const snapshot = async () => {
    const stream = stack.service.stream("session/follow", { request: { address, assistantStream: true } }, stack.signal)[Symbol.asyncIterator]();
    type RecordFrame = { event: { type: string; data: { source?: { rpcId?: string } } } };
    try { return (await stream.next()).value as { records: RecordFrame[]; assistantStream: unknown }; }
    finally { await stream.return?.(); }
  };
  const userIds = (page: Awaited<ReturnType<typeof snapshot>>) => page.records
    .filter(record => record.event.type === "user/message").map(record => record.event.data.source?.rpcId);
  try {
    await stack.call("session/prompt", { ...send(stack.id, "initial"), content: [{ type: "text", text: "Start" }] });
    await eventually(async () => provider.calls, calls => calls.length === 1);
    await stack.call("session/prompt", send(stack.id, "second"));
    await stack.call("session/prompt", send(stack.id, "third"));
    releaseFirst();
    await eventually(() => stack.harness.events.list(stack.id), events => events.some(event => event.type === "model.delta" && event.payload.text === "In progress"));
    const live = await snapshot();
    expect(userIds(live)).toEqual(["initial", "second"]);
    expect(live.assistantStream).toMatchObject({ activeAttempt: { turn: 2, stream: [
      { chunk: { type: "block-start" } }, { chunk: { type: "text-delta", text: "In progress" } },
    ] } });
    expect(await stack.call("session/codingStatus", { address })).toMatchObject({ status: "running" });
    releaseSecond();
    await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns.length === 3 && turns.every(turn => turn.status === "completed"));
    const done = await snapshot();
    expect(userIds(done)).toEqual(["initial", "second", "third"]);
    expect(done.records.slice(0, live.records.length)).toEqual(live.records);
    expect(provider.calls).toHaveLength(3);
  } finally { releaseFirst(); releaseSecond(); }
});

it("treats prototype-shaped request ids as durable own identities without poisoning metadata", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.text("one"), ScriptedModelProvider.text("two")]);
  const stack = await setup(provider);
  for (const [index, requestId] of ["__proto__", "constructor"].entries()) {
    await stack.call("session/prompt", send(stack.id, requestId));
    await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns.length === index + 1 && provider.calls.length === index + 1 && turns.every(turn => turn.status === "completed"));
    await stack.call("session/prompt", send(stack.id, requestId));
  }
  expect(provider.calls).toHaveLength(2);
  const metadata = await stack.service.metadata.read(stack.id);
  expect(Object.keys(metadata.requests).sort()).toEqual(["__proto__", "constructor"]);
  expect(Object.getPrototypeOf(metadata.requests)).toBe(Object.prototype);
});

it("durable answer retries recover a metadata-claim failure and never replace the accepted answer", async () => {
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Pick", reason: "choice_required", options: ["a", "b"] }),
    ScriptedModelProvider.text("after answer"),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  const turns = await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  const args = { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["a"] }] } };
  const original = stack.host.executeHostTool!;
  let denyClaim = true;
  stack.host.executeHostTool = async (...call) => {
    if (denyClaim && call[1].risk === "side_effect") { denyClaim = false; return { status: "failed", error: { code: "PERMISSION_DENIED", message: "metadata claim denied", retryable: false, safeToRetry: false } }; }
    return original(...call);
  };
  await expect(stack.service.call("userQuestions/answer", args, stack.signal)).rejects.toThrow("metadata claim denied");
  expect((await stack.harness.askUserStore!.get(ask.id))?.status).toBe("answered");
  expect((await stack.harness.store.getTurn(turns[0]!.id))?.status).toBe("waiting_for_user");
  const reconnect = new AbortController();
  const stream = stack.service.stream("$events", {}, reconnect.signal)[Symbol.asyncIterator]();
  await stream.next();
  let seenAsk = false;
  while (!seenAsk) { const frame = (await stream.next()).value as { type: string; request?: { questions: Array<{ id: string }> } }; seenAsk = frame.type === "waterfall" && frame.request?.questions[0]?.id === ask.id; }
  const wrongSession = await stack.call("session/create", {}) as { sessionId: string };
  await expect(stack.service.call("userQuestions/answer", { ...args, agentId: wrongSession.sessionId }, stack.signal)).rejects.toMatchObject({ code: "user-questions/not-found" });
  await expect(stack.service.call("userQuestions/answer", { ...args, answer: { answers: [{ id: ask.id, selected: ["b"] }] } }, stack.signal)).rejects.toMatchObject({ code: "user-questions/conflict" });
  await Promise.all([stack.service.call("userQuestions/answer", args, stack.signal), stack.service.call("userQuestions/answer", args, stack.signal)]);
  await eventually(() => stack.harness.store.getTurn(turns[0]!.id), turn => turn?.status === "completed");
  const restarted = createSessionService(stack.host);
  expect(await restarted.call("userQuestions/answer", args, stack.signal)).toBe(true);
  expect(provider.calls).toHaveLength(2);
  expect((await stack.harness.store.listMessages(stack.id)).filter(message => message.askId === ask.id)).toHaveLength(1);
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
  reconnect.abort(); await stream.return?.();
});

it("stops the actual original paused turn and rejects an answer after terminal cancellation", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("ask_user", { question: "Wait", reason: "choice_required", options: ["a"] })]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  const turns = await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  expect(await stack.call("session/cancel", { sessionId: stack.id })).toEqual({ accepted: true });
  expect((await stack.harness.store.getTurn(turns[0]!.id))?.status).toBe("cancelled");
  expect((await stack.harness.askUserStore!.get(ask.id))?.status).toBe("withdrawn");
  await expect(stack.service.call("userQuestions/answer", { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["a"] }] } }, stack.signal)).rejects.toMatchObject({ code: "user-questions/not-found" });
  expect((await stack.harness.events.list(stack.id)).filter(event => event.type === "turn.cancelled")).toHaveLength(1);
  expect(provider.calls).toHaveLength(1);
});

it("an answer published before the pause checkpoint finishes waits for the original actor and resumes exactly once", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("ask_user", { question: "Go", reason: "choice_required", options: ["yes"] }), ScriptedModelProvider.text("continued")]);
  const stack = await setup(provider), save = stack.harness.checkpointStore!.save.bind(stack.harness.checkpointStore);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  stack.harness.checkpointStore!.save = async checkpoint => { if (checkpoint.phase === "waiting_user") { entered(); await gate; } await save(checkpoint); };
  try {
    await stack.call("session/prompt", send(stack.id)); await ready;
    const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
    const answering = stack.service.call("userQuestions/answer", { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["yes"] }] } }, stack.signal);
    // The controlled checkpoint remains held while the browser submits its
    // already-published question. No new model may run until it is released.
    await new Promise(resolve => setTimeout(resolve, 100)); expect(provider.calls).toHaveLength(1);
    release(); expect(await answering).toBe(true);
    await eventually(() => stack.harness.store.getTurn(ask.turnId!), turn => turn?.status === "completed");
    expect(provider.calls).toHaveLength(2); expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
    expect((await stack.harness.store.listMessages(stack.id)).filter(message => message.askId === ask.id)).toHaveLength(1);
  } finally { release(); }
});

it.each([["jsonl", false], ["jsonl", true], ["sqlite", true]] as const)("%s (checkpoint %s): the official waterfall notices a waiting status committed after its journal/cache snapshot", async (dataStore, checkpoint) => {
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Choose", reason: "choice_required", options: ["yes"] }),
    ScriptedModelProvider.text("Resumed original turn"),
  ]);
  const stack = await setup(provider, dataStore, checkpoint), update = stack.harness.store.updateTurn.bind(stack.harness.store);
  const list = stack.harness.events.list.bind(stack.harness.events);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const updateSpy = vi.spyOn(stack.harness.store, "updateTurn").mockImplementation(async turn => {
    if (turn.status === "waiting_for_user") { entered(); await gate; }
    return update(turn);
  });
  let releaseCheckpoint!: () => void, savingCheckpoint!: () => void;
  const checkpointGate = new Promise<void>(resolve => { releaseCheckpoint = resolve; });
  const checkpointReady = new Promise<void>(resolve => { savingCheckpoint = resolve; });
  const checkpoints = stack.harness.checkpointStore;
  const save = checkpoints?.save.bind(checkpoints);
  const saveSpy = checkpoints && vi.spyOn(checkpoints, "save").mockImplementation(async value => {
    if (value.phase === "waiting_user") { savingCheckpoint(); await checkpointGate; }
    return save!(value);
  });
  const controller = new AbortController();
  const stream = stack.service.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  let pump: Promise<void> | undefined, restoreTail: (() => void) | undefined;
  try {
    await stack.call("session/prompt", send(stack.id)); await ready;
    const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
    expect((await stack.harness.store.getTurn(ask.turnId!))?.status).toBe("running");
    const journal = await list(stack.id), waiting = journal.findLast(event => event.type === "ask.turn_waiting");
    expect(waiting?.payload.askId).toBe(ask.id);
    const watermark = journal.at(-1)!.sequence;
    let cachePolls = 0;
    const tailSpy = vi.spyOn(stack.harness.events, "list").mockImplementation(async (id, options) => {
      const rows = await list(id, options);
      if (id === stack.id && options?.afterSequence === watermark && options.limit === 1 && rows.length === 0) cachePolls++;
      return rows;
    });
    restoreTail = () => tailSpy.mockRestore();
    const opened = (await stream.next()).value as { clientId: string };
    const frames: Array<{ type: string; event?: string; eventId?: string; request?: { questions?: Array<{ id: string }> } }> = [];
    pump = (async () => {
      try { for (;;) { const frame = await stream.next(); if (frame.done) break; frames.push(frame.value as typeof frames[number]); } }
      catch (error) { if (!controller.signal.aborted) throw error; }
    })();
    // Force the real cache to have seen the complete waiting event while the
    // real durable turn is still running. No synthetic RPC result is returned.
    await expect.poll(() => cachePolls, { timeout: 10000 }).toBeGreaterThanOrEqual(2);
    expect(frames.filter(frame => frame.event === "user-questions/request")).toHaveLength(0);
    release();
    await eventually(() => stack.harness.store.getTurn(ask.turnId!), turn => turn?.status === "waiting_for_user");
    // Default deployments next save a checkpoint (its journal event will
    // eventually wake the old cache), but that IO can be slow. Without an
    // optional checkpoint store there is no such later event at all.
    if (checkpoint) await checkpointReady;
    expect((await list(stack.id)).at(-1)!.sequence).toBe(watermark);
    const afterCommit = cachePolls;
    await expect.poll(() => cachePolls, { timeout: 10000 }).toBeGreaterThanOrEqual(afterCommit + 6);
    const questions = frames.filter(frame => frame.event === "user-questions/request");
    expect(questions).toMatchObject([{ type: "waterfall", request: { questions: [{ id: ask.id }] } }]);
    // Answer through the original live generation, with no reload or extra
    // journal write to unstick the cache. Retry must not duplicate execution.
    const args = { clientId: opened.clientId, eventId: questions[0]!.eventId,
      outcome: { kind: "result", value: { answers: [{ id: ask.id, selected: ["yes"] }] } } };
    const answering = Promise.all([stack.service.call("$events/result", args, stack.signal), stack.service.call("$events/result", args, stack.signal)]);
    if (checkpoint) expect(provider.calls).toHaveLength(1);
    releaseCheckpoint(); await answering;
    await expectAnswerSettled(stack, ask.turnId!);
    expect(provider.calls).toHaveLength(2);
    expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
    expect((await stack.harness.store.listMessages(stack.id)).filter(message => message.askId === ask.id)).toHaveLength(1);
    expect((await stack.harness.store.listMessages(stack.id)).filter(message => message.content === "Resumed original turn")).toHaveLength(1);
  } finally {
    release(); releaseCheckpoint(); controller.abort(); await pump; await stream.return?.(); restoreTail?.(); updateSpy.mockRestore(); saveSpy?.mockRestore();
  }
});

it("cancelling a published question before its waiting status commits terminalizes the actual original turn", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("ask_user", { question: "Wait", reason: "choice_required" })]);
  const stack = await setup(provider), update = stack.harness.store.updateTurn.bind(stack.harness.store);
  let release!: () => void, entered!: () => void, cancelling!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; }), cancelReady = new Promise<void>(resolve => { cancelling = resolve; });
  stack.harness.store.updateTurn = async turn => { if (turn.status === "waiting_for_user") { entered(); await gate; } await update(turn); };
  try {
    await stack.call("session/prompt", send(stack.id)); await ready;
    const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
    expect((await stack.harness.store.getTurn(ask.turnId!))!.status).not.toBe("waiting_for_user");
    const actor = await stack.harness.sessions.load(stack.id), interrupt = actor.interrupt.bind(actor);
    vi.spyOn(actor, "interrupt").mockImplementation(() => { cancelling(); return interrupt(); });
    const cancelled = stack.call("session/cancel", { sessionId: stack.id }); await cancelReady;
    release(); expect(await cancelled).toEqual({ accepted: true });
    expect((await stack.harness.store.getTurn(ask.turnId!))!.status).toBe("cancelled");
    expect((await stack.harness.askUserStore!.get(ask.id))!.status).toBe("withdrawn");
    expect(provider.calls).toHaveLength(1);
  } finally { release(); vi.restoreAllMocks(); }
});

it("waiting-turn continuation reports a real running model and keeps original-turn ownership", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Go", reason: "choice_required", options: ["yes"] }),
    (async function* (): AsyncIterable<ModelEvent> { yield { type: "text_delta", text: "continuing", timestamp: 0 }; await gate; yield { type: "completed", result: { text: "continuing", finishReason: "stop" }, timestamp: 0 }; })(),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  const turns = await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  expect((await stack.service.summary(stack.id)).running).toBe(false);
  await stack.service.call("userQuestions/answer", { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["yes"] }] } }, stack.signal);
  await eventually(() => stack.service.summary(stack.id), value => value.running);
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
  release();
  await expectAnswerSettled(stack, turns[0]!.id);
  expect((await stack.service.summary(stack.id)).running).toBe(false);
});

it("host close waits for the real original-turn continuation's metadata acknowledgement before returning", async () => {
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Close after answer", reason: "choice_required", options: ["yes"] }),
    ScriptedModelProvider.text("Original turn completed"),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(done => { release = done; }), writing = new Promise<void>(done => { entered = done; });
  const update = stack.service.metadata.update.bind(stack.service.metadata);
  const spy = vi.spyOn(stack.service.metadata, "update").mockImplementation(async (...args) => {
    const result = await update(...args);
    if (result.answers[ask.id]?.status === "settled") { entered(); await gate; }
    return result;
  });
  try {
    await stack.service.call("userQuestions/answer", { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["yes"] }] } }, stack.signal);
    await writing;
    let closed = false; const closing = stack.service.close().then(() => { closed = true; });
    await new Promise(done => setTimeout(done, 30)); expect(closed).toBe(false);
    release(); await closing;
    expect((await stack.service.metadata.read(stack.id)).answers[ask.id]?.status).toBe("settled");
    await expect(stack.call("session/create", {})).rejects.toMatchObject({ code: "gateway/cancelled" });
  } finally { release(); spy.mockRestore(); }
});

it("correlates approval prompts with the current browser tool node after provider id reuse", async () => {
  const id = newToolCallId();
  const step = (name: string, args: Record<string, unknown>): ModelEvent[] => [
    { type: "completed", timestamp: 0, result: { finishReason: "tool_calls", toolCalls: [{ id, name, args }] } },
  ];
  const provider = new ScriptedModelProvider([
    step("list_files", { path: "." }),
    step("write_file", { path: "confirm.txt", content: "pending" }),
    ScriptedModelProvider.text("Done"),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  await eventually(() => stack.harness.events.list(stack.id), events => events.some(event => event.type === "approval.created"));
  const controller = new AbortController();
  const stream = stack.service.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  try {
    const ready = (await stream.next()).value as { clientId: string };
    const frame = (await stream.next()).value as { event: string; eventId: string; request: { callId: string } };
    expect(frame.event).toBe("approval/request");
    const { asOfSeq } = await stack.call("session/projections", { sessionId: stack.id }) as { asOfSeq: number };
    const page = await stack.call("session/page", { address: { kind: "session", sessionId: stack.id }, throughSeq: asOfSeq }) as
      { records: Array<{ event: { type: string; data: unknown } }> };
    expect(frame.request.callId).not.toBe(id);
    expect(page.records.filter(row => row.event.type === "tool/call").map(row => row.event.data)).toMatchObject([
      { callId: id, name: "list_files" }, { callId: frame.request.callId, name: "write_file" },
    ]);
    await expect(readFile(join(stack.directory, "confirm.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await stack.service.call("$events/result", { clientId: ready.clientId, eventId: frame.eventId,
      outcome: { kind: "result", value: "allowed-once" } }, stack.signal);
    await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
    expect(await readFile(join(stack.directory, "confirm.txt"), "utf8")).toBe("pending");
    expect(stack.harness.approvalStore.listDecisions(stack.id)).toMatchObject([{ value: "allow", scope: "one_call" }]);
  } finally { controller.abort(); await stream.return?.(); }
});

it("event listener delegation and rejection do not approve an actual pending owner", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("write_file", { path: "approval.txt", content: "actual approved bytes" }), ScriptedModelProvider.text("written")]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  await eventually(async () => stack.harness.approvalStore.listPending(stack.id), rows => rows.length === 1);
  const events = createEventsService({ harness: stack.harness, answerAsk: async () => { throw new Error("unused"); }, pollDelayMs: 1 });
  const streamController = new AbortController();
  const stream = events.stream("$events", {}, streamController.signal)[Symbol.asyncIterator]();
  const ready = (await stream.next()).value as { clientId: string };
  await expect(events.call("$events/result", { clientId: ready.clientId, eventId: "invented", outcome: { kind: "next" } }, stack.signal)).rejects.toMatchObject({ code: "gateway/conflict" });
  const frame = (await stream.next()).value as { eventId: string; event: string };
  expect(frame.event).toBe("approval/request");
  await events.call("$events/result", { clientId: ready.clientId, eventId: frame.eventId, outcome: { kind: "rejected", error: { name: "UI listener error", message: "panel failed" } } }, stack.signal);
  expect(stack.harness.approvalStore.listPending(stack.id)).toHaveLength(1);
  await expect(readFile(join(stack.directory, "approval.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  streamController.abort(); await stream.return?.();
  const nextController = new AbortController();
  const next = events.stream("$events", {}, nextController.signal)[Symbol.asyncIterator]();
  const nextReady = (await next.next()).value as { clientId: string };
  const nextFrame = (await next.next()).value as { eventId: string };
  await expect(events.call("$events/result", { clientId: ready.clientId, eventId: frame.eventId, outcome: { kind: "result", value: "allowed-once" } }, stack.signal)).rejects.toMatchObject({ code: "gateway/conflict" });
  await events.call("$events/result", { clientId: nextReady.clientId, eventId: nextFrame.eventId, outcome: { kind: "result", value: "allowed-once" } }, stack.signal);
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
  expect(await readFile(join(stack.directory, "approval.txt"), "utf8")).toBe("actual approved bytes");
  expect(stack.harness.approvalStore.listDecisions(stack.id)).toMatchObject([{ value: "allow", scope: "one_call" }]);
  nextController.abort(); await next.return?.();
});

it("private failed host identities never enter session lists, control baselines or event generations", async () => {
  const stack = await setup();
  const hidden = await stack.harness.runtime.createSession({ agent: stack.harness.agents[0]!, cwd: stack.directory, initialStatus: "failed" });
  const listed = await stack.service.call("session/list", { _request: {} }, stack.signal) as { items: Array<{ sessionId: string }> };
  expect(listed.items.map(item => item.sessionId)).toEqual([stack.id]);
  expect(await stack.call("session/projections", { sessionId: hidden.id })).toBe(null);
  const controlController = new AbortController();
  const control = stack.service.stream("session/control", {}, controlController.signal)[Symbol.asyncIterator]();
  const baseline = (await control.next()).value as { value: { projections: Record<string, unknown> } };
  expect(Object.keys(baseline.value.projections)).toEqual([stack.id]);
  controlController.abort(); await control.return?.();
  const eventController = new AbortController();
  const events = stack.service.stream("$events", {}, eventController.signal)[Symbol.asyncIterator]();
  expect((await events.next()).value).toMatchObject({ type: "ready" });
  const first = (await events.next()).value as { type: string; args: Array<{ sessionId: string }> };
  expect(first).toMatchObject({ type: "emit", args: [{ sessionId: stack.id }] });
  const other = await stack.call("session/create", {}) as { sessionId: string };
  let sawNext = false;
  while (!sawNext) { const frame = (await events.next()).value as typeof first; expect(frame.args[0]!.sessionId).not.toBe(hidden.id); sawNext = frame.args[0]!.sessionId === other.sessionId; }
  eventController.abort(); await events.return?.();
});

it("adopts a blank session in its actual workspace and rejects cwd rebinding and busy adoption", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const provider = new ScriptedModelProvider([(async function* (): AsyncIterable<ModelEvent> {
    yield { type: "text_delta", text: "running", timestamp: 0 }; await gate;
    yield { type: "completed", result: { text: "running", finishReason: "stop" }, timestamp: 0 };
  })()]);
  const stack = await setup(provider);
  const otherPath = join(stack.directory, "other-workspace"); await mkdir(otherPath);
  stack.host.resolveWorkspace = async id => ({ id, path: id === "same" ? stack.directory : otherPath });
  expect(await stack.call("session/create", { sessionId: stack.id, workspaceId: "same" })).toEqual({ sessionId: stack.id });
  await expect(stack.call("session/create", { sessionId: stack.id, workspaceId: "different" })).rejects.toMatchObject({ code: "session/conflict" });
  await expect(stack.call("session/create", { sessionId: stack.id, cwd: otherPath })).rejects.toMatchObject({ code: "session/conflict" });
  expect(await stack.harness.store.listSessions()).toHaveLength(1);
  await stack.call("session/prompt", send(stack.id));
  await eventually(async () => provider.calls, calls => calls.length === 1);
  try { await expect(stack.call("session/create", { sessionId: stack.id, workspaceId: "same" })).rejects.toMatchObject({ code: "session/agent-busy" }); }
  finally { release(); }
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
});

it("cancels a running same-turn answer continuation exactly once without replaying its stale paused snapshot", async () => {
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Proceed", reason: "choice_required", options: ["yes"] }),
    (async function* (): AsyncIterable<ModelEvent> {
      yield { type: "text_delta", text: "running continuation", timestamp: 0 };
      await new Promise<void>(done => { const signal = provider.abortSignals[1]!; if (signal.aborted) done(); else signal.addEventListener("abort", () => done(), { once: true }); });
      yield { type: "completed", result: { text: "running continuation", finishReason: "stop" }, timestamp: 0 };
    })(),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  const turns = await eventually(() => stack.harness.store.listTurns(stack.id), values => values[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  await stack.service.call("userQuestions/answer", { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["yes"] }] } }, stack.signal);
  await eventually(() => stack.service.summary(stack.id), summary => summary.running);
  await stack.call("session/cancel", { sessionId: stack.id });
  expect((await stack.harness.store.getTurn(turns[0]!.id))?.status).toBe("cancelled");
  expect((await stack.harness.events.list(stack.id)).filter(event => event.type === "turn.cancelled")).toHaveLength(1);
  expect(provider.calls).toHaveLength(2);
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
});

it("domain notifications reach both live tabs with owned exact frames and no pre-connection replay", async () => {
  const stack = await setup();
  const events = createEventsService({ harness: stack.harness, answerAsk: async () => {}, pollDelayMs: 1 });
  events.publish("schedule/changed", []);
  const a = new AbortController(); const b = new AbortController();
  const first = events.stream("$events", {}, a.signal)[Symbol.asyncIterator]();
  const second = events.stream("$events", {}, b.signal)[Symbol.asyncIterator]();
  expect((await first.next()).value).toMatchObject({ type: "ready" });
  expect((await second.next()).value).toMatchObject({ type: "ready" });
  const args: unknown[] = ["ui-theme", 1];
  events.publish("settings/document-updated", args); args[1] = 100;
  const expected = { type: "emit", event: "settings/document-updated", args: ["ui-theme", 1] };
  expect((await first.next()).value).toEqual(expected);
  expect((await second.next()).value).toEqual(expected);
  a.abort(); await first.return?.();
  events.publish("credentials/reference-updated", ["provider-key"]);
  expect((await second.next()).value).toEqual({ type: "emit", event: "credentials/reference-updated", args: ["provider-key"] });
  const c = new AbortController(); const third = events.stream("$events", {}, c.signal)[Symbol.asyncIterator]();
  await third.next(); events.publish("schedule/changed", []);
  expect((await third.next()).value).toEqual({ type: "emit", event: "schedule/changed", args: [] });
  expect(() => events.publish("approval/request", [])).toThrow("Unknown forwarded notification");
  expect(() => events.publish("settings/document-updated", ["ui-theme", undefined])).toThrow("Invalid forwarded notification");
  expect(() => events.publish("plugin-manager/changed", [{ getter: undefined }])).toThrow("lossless JSON");
  b.abort(); c.abort(); await second.return?.(); await third.return?.();
});

it("bounded notification overflow terminates that stale generation for an authoritative reconnect", async () => {
  const stack = await setup();
  const events = createEventsService({ harness: stack.harness, answerAsk: async () => {}, pollDelayMs: 1 });
  const signal = new AbortController().signal;
  const stream = events.stream("$events", {}, signal)[Symbol.asyncIterator]();
  await stream.next();
  for (let i = 0; i < 257; i++) events.publish("schedule/changed", []);
  await expect(stream.next()).rejects.toThrow("queue overflow");
  const restarted = events.stream("$events", {}, signal)[Symbol.asyncIterator]();
  expect((await restarted.next()).value).toMatchObject({ type: "ready" });
  events.publish("llm/adapters-updated", []);
  expect((await restarted.next()).value).toEqual({ type: "emit", event: "llm/adapters-updated", args: [] });
  await restarted.return?.();
});

it("reconciles a real rename commit whose journal append failed before the same-title retry", async () => {
  const stack = await setup();
  const append = stack.harness.events.appendNew.bind(stack.harness.events);
  let failTitle = true;
  stack.harness.events.appendNew = async event => {
    if (failTitle && event.type === "tool.completed" && event.payload.tool === "web_session_metadata") { failTitle = false; throw new Error("title journal failure"); }
    return append(event);
  };
  await expect(stack.call("session/rename", { sessionId: stack.id, title: "Committed before journal" })).rejects.toThrow("title journal failure");
  expect((await stack.service.metadata.read(stack.id)).title).toBe("Committed before journal");
  await stack.call("session/rename", { sessionId: stack.id, title: "Committed before journal" });
  const events = await stack.harness.events.list(stack.id);
  expect(events.filter(event => event.type === "tool.completed" && event.payload.tool === "web_session_metadata")).toHaveLength(1);
  const controller = new AbortController();
  const follow = stack.service.stream("session/follow", { request: { address: { kind: "session", sessionId: stack.id } } }, controller.signal)[Symbol.asyncIterator]();
  const snapshot = (await follow.next()).value as { records: Array<{ event: { type: string; data: { title?: string } } }> };
  expect(snapshot.records.find(record => record.event.type === "session/title")?.event.data.title).toBe("Committed before journal");
  controller.abort(); await follow.return?.();
});

it("rejects forged accepted presentation receipts without starting or claiming a missing durable prompt", async () => {
  const stack = await setup();
  await stack.call("session/prompt", send(stack.id));
  await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
  // This fault affects presentation metadata, never the immutable native inbox.
  await stack.service.metadata.update(stack.id, data => { data.requests["unique-request"]!.promptId = "missing-durable-prompt"; });
  await expect(stack.call("session/prompt", send(stack.id))).rejects.toMatchObject({ code: "session/admission-uncertain" });
  expect(await stack.harness.store.listTurns(stack.id)).toHaveLength(1);
});

// A private terminal-create holds the owner lock while it awaits approval.
// Its summary cannot complete until that same approval is delivered.
it("approval waterfall stays live while a session summary is blocked on its owner", async () => {
  const provider = new ScriptedModelProvider([ScriptedModelProvider.toolCall("write_file", { path: "unblocked.txt", content: "approved bytes" }), ScriptedModelProvider.text("written")]);
  const stack = await setup(provider), controller = new AbortController();
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(done => { entered = done; });
  const gate = new Promise<void>(done => { release = done; });
  let reads = 0;
  const events = createEventsService({ harness: stack.harness, pollDelayMs: 1,
    answerAsk: async () => { throw new Error("unused"); },
    summary: async () => { reads++; entered(); await gate; return { sessionId: stack.id }; } });
  const stream = events.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  const ready = (await stream.next()).value as { clientId: string };
  const next = stream.next();
  try {
    await reading;
    await stack.call("session/prompt", send(stack.id));
    const frame = (await next).value as { event: string; eventId: string };
    expect(frame.event).toBe("approval/request"); expect(reads).toBe(1);
    await events.call("$events/result", { clientId: ready.clientId, eventId: frame.eventId, outcome: { kind: "result", value: "allowed-once" } }, stack.signal);
    release();
    await eventually(() => stack.harness.store.listTurns(stack.id), turns => turns[0]?.status === "completed");
    expect(await readFile(join(stack.directory, "unblocked.txt"), "utf8")).toBe("approved bytes");
  } finally { release(); controller.abort(); await stream.return?.(); }
});

it("closing an event generation drains its in-flight summary metadata work", async () => {
  const stack = await setup(), controller = new AbortController();
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(done => { entered = done; });
  const gate = new Promise<void>(done => { release = done; });
  let finished = false;
  const events = createEventsService({ harness: stack.harness, pollDelayMs: 1,
    answerAsk: async () => { throw new Error("unused"); },
    summary: async (_id, signal) => {
      entered(); await gate;
      // The actual metadata write represents an already-started IO operation;
      // cancelling the notification does not prove that IO has settled.
      expect(signal?.aborted).toBe(true);
      await stack.service.metadata.update(stack.id, row => { row.title = "drained summary"; });
      finished = true; return { sessionId: stack.id };
    } });
  const stream = events.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  await stream.next();
  const next = stream.next();
  try {
    await reading; controller.abort();
    let closed = false; const closing = next.then(() => { closed = true; });
    await new Promise(done => setTimeout(done, 20)); expect(closed).toBe(false);
    release(); await closing; expect(finished).toBe(true);
    expect((await stack.service.metadata.read(stack.id)).title).toBe("drained summary");
  } finally { release(); controller.abort(); await stream.return?.(); }
});

it.each(["jsonl", "sqlite"] as const)("recovers a failed question startup on the same connection without duplicate work (%s)", async dataStore => {
  const provider = new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Continue?", reason: "choice_required", options: ["a", "b"] }),
    ScriptedModelProvider.text("Resumed once"),
  ]);
  const stack = await setup(provider, dataStore);
  await stack.call("session/prompt", send(stack.id));
  const [turn] = await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  const actor = await stack.harness.sessions.load(stack.id);
  const run = vi.spyOn(actor, "runTurn").mockRejectedValueOnce(new Error("fixture: cannot start continuation"));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
  const stream = stack.service.stream("$events", {}, signal)[Symbol.asyncIterator]();
  async function nextDelivery() {
    for (;;) {
      const frame = await stream.next();
      if (frame.done) throw new Error("Event stream closed before delivery");
      const item = frame.value as { type: string; eventId: string; event?: string };
      if (item.type !== "emit") return item;
    }
  }
  try {
    const { clientId } = (await stream.next()).value as { clientId: string };
    const answer = (eventId: string, selected: string) => stack.service.call("$events/result", {
      clientId, eventId, outcome: { kind: "result", value: { answers: [{ id: ask.id, selected: [selected] }] } },
    }, stack.signal);
    const first = await nextDelivery();
    expect(first.event).toBe("user-questions/request");
    await answer(first.eventId, "a");
    await eventually(() => stack.harness.events.list(stack.id), rows => rows.some(row =>
      row.type === "runtime.degraded" && row.payload.component === "web-question-continuation"));
    expect(provider.calls).toHaveLength(1);
    expect(await nextDelivery()).toEqual({ type: "cancel", eventId: first.eventId });
    // Replaying the original HTTP acknowledgement must not schedule work.
    await answer(first.eventId, "a");
    expect(run).toHaveBeenCalledTimes(1);
    const next = await nextDelivery();
    expect(next).toMatchObject({ event: "user-questions/request", request: { wait: { callId: ask.id } } });
    expect(next.eventId).not.toBe(first.eventId);
    await expect(answer(next.eventId, "b")).rejects.toMatchObject({ code: "user-questions/conflict" });
    await Promise.all([answer(next.eventId, "a"), answer(next.eventId, "a")]);
    await expectAnswerSettled(stack, turn!.id);
    expect(await nextDelivery()).toEqual({ type: "cancel", eventId: next.eventId });
    expect(run).toHaveBeenCalledTimes(2);
    expect(provider.calls).toHaveLength(2);
    expect((await stack.harness.store.listMessages(stack.id)).filter(m => m.askId === ask.id)).toHaveLength(1);
  } finally { run.mockRestore(); controller.abort(); await stream.return?.(); }
});

it("requires runtime recovery when a failed continuation already recorded a model start", async () => {
  const stack = await setup(new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Continue?", reason: "choice_required", options: ["yes"] }),
  ]));
  await stack.call("session/prompt", send(stack.id));
  const [turn] = await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  const actor = await stack.harness.sessions.load(stack.id);
  const run = vi.spyOn(actor, "runTurn").mockImplementationOnce(async () => {
    await stack.harness.events.appendNew({ id: newEventId(), sessionId: stack.id, turnId: turn!.id,
      timestamp: Date.now(), type: "model.started", payload: { callId: "resumed" } });
    throw new Error("fixture: interrupted after model start");
  });
  const args = { agentId: stack.id, callId: ask.id, answer: { answers: [{ id: ask.id, selected: ["yes"] }] } };
  try {
    await stack.service.call("userQuestions/answer", args, stack.signal);
    await eventually(() => stack.harness.events.list(stack.id), rows => rows.some(row =>
      row.type === "runtime.degraded" && row.payload.component === "web-question-continuation"));
    await expect(stack.service.call("userQuestions/answer", args, stack.signal))
      .rejects.toMatchObject({ code: "user-questions/recovery-required" });
    expect(run).toHaveBeenCalledTimes(1);
  } finally { run.mockRestore(); }
});

it("skips a question resumed by another client while an earlier approval frame was suspended", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const stack = await setup(new ScriptedModelProvider([
    ScriptedModelProvider.toolCall("ask_user", { question: "Go?", reason: "choice_required", options: ["yes"] }),
    (async function* (): AsyncIterable<ModelEvent> {
      await gate;
      yield { type: "completed", result: { text: "Done", finishReason: "stop" }, timestamp: 0 };
    })(),
  ]));
  await stack.call("session/prompt", send(stack.id));
  const [turn] = await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "waiting_for_user");
  const ask = (await stack.harness.askUserStore!.listPending(stack.id))[0]!;
  const store = stack.harness.approvalStore;
  const { request } = store.create({ id: newApprovalId(), sessionId: stack.id, agentId: stack.harness.agents[0]!.id,
    action: "file.write", target: "notes.txt", reason: "host edit", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const controller = new AbortController();
  const stream = stack.service.stream("$events", {}, controller.signal)[Symbol.asyncIterator]();
  try {
    await stream.next();
    expect((await stream.next()).value).toMatchObject({ event: "approval/request" });
    await stack.service.call("userQuestions/answer", { agentId: stack.id, callId: ask.id,
      answer: { answers: [{ id: ask.id, selected: ["yes"] }] } }, stack.signal);
    await eventually(() => stack.service.summary(stack.id), row => row.running);
    expect((await stack.harness.store.getTurn(turn!.id))?.status).toBe("waiting_for_user");
    // This notice marks the next poll. No obsolete question may precede it.
    stack.service.publish("commands/change", []);
    expect((await stream.next()).value).toMatchObject({ event: "commands/change" });
  } finally {
    release(); controller.abort(); await stream.return?.();
    store.resolve(request.id, "deny", "cleanup");
  }
  await expectAnswerSettled(stack, turn!.id);
});

async function projectedRequestIds(stack: Awaited<ReturnType<typeof setup>>) {
  const address = { kind: "session", sessionId: stack.id };
  const stream = stack.service.stream("session/follow", { request: { address } }, stack.signal)[Symbol.asyncIterator]();
  try {
    const snapshot = (await stream.next()).value as { records: { event: { type: string; data: { source?: { rpcId?: string } } } }[] };
    return snapshot.records.filter(row => row.event.type === "user/message").map(row => row.event.data.source?.rpcId);
  } finally { await stream.return?.(); }
}

it.each(["cancel", "lost receipt"])("permits an exact retry after a pre-dispatch failure (%s)", async fault => {
  const stack = await setup();
  const controller = new AbortController();
  const execute = stack.host.executeHostTool!;
  stack.host.executeHostTool = async (...args) => {
    const result = await execute(...args);
    if (args[1].risk === "side_effect" && result.status === "success") {
      stack.host.executeHostTool = execute;
      if (fault === "cancel") controller.abort();
      else throw new Error("fixture: metadata response lost");
    }
    return result;
  };
  const request = send(stack.id);
  const failed = stack.service.call("session/prompt", { request }, controller.signal);
  if (fault === "cancel") await expect(failed).rejects.toMatchObject({ name: "AbortError" });
  else await expect(failed).rejects.toThrow("fixture: metadata response lost");
  expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(0);
  expect(await stack.call("session/prompt", request)).toEqual({ accepted: true });
  await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed");
  expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
});

it.each(["jsonl", "sqlite"] as const)("never attributes a later identical prompt to a failed admission (%s)", async dataStore => {
  const stack = await setup(undefined, dataStore);
  const actor = await stack.harness.sessions.load(stack.id);
  const enqueue = vi.spyOn(actor, "enqueueFollowup").mockRejectedValueOnce(new Error("fixture: admission failed"));
  try {
    await expect(stack.call("session/prompt", send(stack.id, "older"))).rejects.toThrow("fixture: admission failed");
    // Numeric keys enumerate first. Receipt ownership cannot depend on object order.
    await stack.call("session/prompt", send(stack.id, "2"));
    await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed");
    expect.soft(await projectedRequestIds(stack)).toEqual(["2"]);
    const restarted = createSessionService(stack.host);
    cleanup.push(() => restarted.close());
    await expect(restarted.call("session/prompt", { request: send(stack.id, "older") }, stack.signal))
      .rejects.toMatchObject({ code: "session/admission-uncertain" });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
  } finally { enqueue.mockRestore(); }
});

it("recovers a lost acknowledgement alongside a later identical accepted prompt", async () => {
  const stack = await setup(new ScriptedModelProvider([ScriptedModelProvider.text("one"), ScriptedModelProvider.text("two")]));
  const actor = await stack.harness.sessions.load(stack.id), admit = actor.enqueueFollowup.bind(actor);
  const spy = vi.spyOn(actor, "enqueueFollowup").mockImplementationOnce(async input => {
    await admit(input);
    throw new Error("fixture: acknowledgement lost");
  });
  try {
    await expect(stack.call("session/prompt", send(stack.id, "old"))).rejects.toThrow("acknowledgement lost");
    await stack.call("session/prompt", send(stack.id, "new"));
    await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows.length === 2 && rows.every(row => row.status === "completed"));
    expect.soft(await projectedRequestIds(stack)).toEqual(["old", "new"]);
    await expect(stack.call("session/prompt", send(stack.id, "old"))).resolves.toEqual({ accepted: true });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await projectedRequestIds(stack)).toEqual(["old", "new"]);
    const receipts = (await stack.service.metadata.read(stack.id)).requests;
    expect(Object.values(receipts).map(receipt => receipt.promptId)).toEqual((await stack.harness.inbox.listAll(stack.id)).map(row => row.id));
  } finally { spy.mockRestore(); }
});

it.each([
  ["jsonl", "success"], ["sqlite", "success"], ["jsonl", "lost-ack"], ["sqlite", "lost-ack"],
] as const)("correlates a durably admitted prompt across a backwards wall clock (%s, %s)", async (dataStore, outcome) => {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const provider = new ScriptedModelProvider([ScriptedModelProvider.text("one"), ScriptedModelProvider.text("two")]);
    const stack = await setup(provider, dataStore, true, () => now);
    await stack.call("session/prompt", send(stack.id, "before"));
    await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows.length === 1 && rows[0]?.status === "completed");
    const previous = (await stack.harness.inbox.listAll(stack.id))[0]!;
    now += 5_000;
    const actor = await stack.harness.sessions.load(stack.id), admit = actor.enqueueFollowup.bind(actor);
    const spy = vi.spyOn(actor, "enqueueFollowup").mockImplementationOnce(async input => {
      // Both the Web receipt clock and the actor/store clock use this clock.
      // The rollback is after reservation but before the durable admission.
      now -= 10_000;
      await admit(input);
      if (outcome === "lost-ack") throw new Error("fixture: acknowledgement lost");
    });
    try {
      const request = send(stack.id, "after");
      const submitted = stack.call("session/prompt", request);
      if (outcome === "lost-ack") await expect(submitted).rejects.toThrow("acknowledgement lost");
      else await expect.soft(submitted).resolves.toEqual({ accepted: true });
      await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows.length === 2 && rows.every(row => row.status === "completed"));
      const records = await stack.harness.inbox.listAll(stack.id);
      const admitted = records.find(row => row.id !== previous.id)!;
      expect(records).toHaveLength(2);
      expect(admitted.admittedAt).toBeLessThan(previous.admittedAt);
      expect.soft(await projectedRequestIds(stack)).toEqual(["before", "after"]);
      const restarted = createSessionService(stack.host);
      cleanup.push(() => restarted.close());
      await expect.soft(restarted.call("session/prompt", { request }, stack.signal)).resolves.toEqual({ accepted: true });
      const receipts = (await restarted.metadata.read(stack.id)).requests;
      expect.soft(receipts.after).toMatchObject({ status: "accepted", promptId: admitted.id, beforePromptIds: [] });
      expect(receipts.before?.promptId).toBe(previous.id);
      expect(provider.calls).toHaveLength(2);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(2);
    } finally { spy.mockRestore(); }
  } finally { clock.mockRestore(); }
});

it("does not use a backwards wall clock to break ties between interrupted claims with equal inbox snapshots", async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const stack = await setup(undefined, "jsonl", true, () => now);
    const actor = await stack.harness.sessions.load(stack.id), admit = actor.enqueueFollowup.bind(actor);
    const spy = vi.spyOn(actor, "enqueueFollowup").mockRejectedValueOnce(new Error("fixture: before"))
      .mockImplementationOnce(async input => { await admit(input); throw new Error("fixture: after"); });
    try {
      await expect(stack.call("session/prompt", send(stack.id, "older"))).rejects.toThrow("fixture: before");
      now -= 10_000;
      await expect(stack.call("session/prompt", send(stack.id, "newer"))).rejects.toThrow("fixture: after");
      await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed");
      expect.soft(await projectedRequestIds(stack)).toEqual([undefined]);
      const restarted = createSessionService(stack.host);
      cleanup.push(() => restarted.close());
      for (const requestId of ["older", "newer"])
        await expect.soft(restarted.call("session/prompt", { request: send(stack.id, requestId) }, stack.signal))
          .rejects.toMatchObject({ code: "session/admission-uncertain" });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(await stack.harness.inbox.listAll(stack.id)).toHaveLength(1);
    } finally { spy.mockRestore(); }
  } finally { clock.mockRestore(); }
});

it("does not guess between two interrupted claims for the same durable prompt", async () => {
  const stack = await setup();
  const actor = await stack.harness.sessions.load(stack.id), admit = actor.enqueueFollowup.bind(actor);
  const spy = vi.spyOn(actor, "enqueueFollowup").mockRejectedValueOnce(new Error("fixture: before"))
    .mockImplementationOnce(async input => { await admit(input); throw new Error("fixture: after"); });
  try {
    for (const id of ["a", "b"]) await expect(stack.call("session/prompt", send(stack.id, id))).rejects.toThrow("fixture:");
    await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed");
    expect.soft(await projectedRequestIds(stack)).toEqual([undefined]);
    for (const id of ["a", "b"]) {
      await expect(stack.call("session/prompt", send(stack.id, id))).rejects.toMatchObject({ code: "session/admission-uncertain" });
    }
    expect(spy).toHaveBeenCalledTimes(2);
  } finally { spy.mockRestore(); }
});

it("does not acknowledge a discarded steering record after its durable write rejected", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const provider = new ScriptedModelProvider([(async function* () { await gate; yield* ScriptedModelProvider.text("initial"); })()]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  await eventually(async () => provider.calls, calls => calls.length === 1);
  const inbox = stack.harness.inbox, admit = inbox.admit.bind(inbox);
  const spy = vi.spyOn(inbox, "admit").mockImplementationOnce(async row => {
    await admit(row);
    throw new Error("fixture: steer write rejected");
  });
  try {
    const request = { ...send(stack.id, "correction"), mode: "steer" };
    await expect(stack.call("session/prompt", request)).rejects.toThrow("steer write rejected");
    const steer = (await inbox.listAll(stack.id)).find(item => item.kind === "steer")!;
    expect(steer.status).toBe("consumed");
    expect((await stack.harness.store.listMessages(stack.id)).some(message => message.promptId === steer.id)).toBe(false);
    await expect(stack.call("session/prompt", request)).rejects.toMatchObject({ code: "session/admission-uncertain" });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); release(); }
  await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed");
});

it("releases the inbox snapshot after binding a request to its durable prompt", async () => {
  const stack = await setup(new ScriptedModelProvider([ScriptedModelProvider.text("one"), ScriptedModelProvider.text("two")]));
  for (const id of ["first", "second"]) await stack.call("session/prompt", send(stack.id, id));
  await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows.length === 2 && rows.every(row => row.status === "completed"));
  const receipts = Object.values((await stack.service.metadata.read(stack.id)).requests);
  expect(receipts).toHaveLength(2);
  expect(receipts.every(row => row.status === "accepted" && row.promptId && row.beforePromptIds.length === 0)).toBe(true);
});

it("recovers two interrupted submissions separated by a known inbox boundary", async () => {
  const stack = await setup(new ScriptedModelProvider([ScriptedModelProvider.text("one"), ScriptedModelProvider.text("two")]));
  const actor = await stack.harness.sessions.load(stack.id), admit = actor.enqueueFollowup.bind(actor);
  const spy = vi.spyOn(actor, "enqueueFollowup").mockImplementation(async input => {
    await admit(input);
    throw new Error("fixture: lost acknowledgement");
  });
  try {
    for (const id of ["older", "2"]) await expect(stack.call("session/prompt", send(stack.id, id))).rejects.toThrow("lost acknowledgement");
    await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows.length === 2 && rows.every(row => row.status === "completed"));
    expect.soft(await projectedRequestIds(stack)).toEqual(["older", "2"]);
    for (const id of ["older", "2"]) await expect(stack.call("session/prompt", send(stack.id, id))).resolves.toEqual({ accepted: true });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await projectedRequestIds(stack)).toEqual(["older", "2"]);
  } finally { spy.mockRestore(); }
});

it("recovers a consumed steer whose canonical user message survived a lost acknowledgement", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const provider = new ScriptedModelProvider([
    (async function* () { await gate; yield* ScriptedModelProvider.text("initial"); })(),
    ScriptedModelProvider.text("corrected"),
  ]);
  const stack = await setup(provider);
  await stack.call("session/prompt", send(stack.id));
  await eventually(async () => provider.calls, calls => calls.length === 1);
  const actor = await stack.harness.sessions.load(stack.id), steer = actor.steer.bind(actor);
  const spy = vi.spyOn(actor, "steer").mockImplementationOnce(async input => {
    await steer(input);
    throw new Error("fixture: steer ack lost");
  });
  try {
    const request = { ...send(stack.id, "correction"), mode: "steer" };
    await expect(stack.call("session/prompt", request)).rejects.toThrow("steer ack lost");
    release();
    await eventually(() => stack.harness.store.listTurns(stack.id), rows => rows[0]?.status === "completed");
    const row = (await stack.harness.inbox.listAll(stack.id)).find(item => item.kind === "steer")!;
    expect(row.status).toBe("consumed");
    expect((await stack.harness.store.listMessages(stack.id)).filter(message => message.promptId === row.id)).toHaveLength(1);
    await expect(stack.call("session/prompt", request)).resolves.toEqual({ accepted: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(provider.calls).toHaveLength(2);
  } finally { release(); spy.mockRestore(); }
});
